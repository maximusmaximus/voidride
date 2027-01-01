import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";
import { mergeSavedStoreLinks, normStoreKey } from "../../src/worker/lib/store-links.mjs";

const root = resolve(process.cwd());
const read = (base, file) => JSON.parse(readFileSync(resolve(base, file), "utf8"));
const tracks = (catalog) => [
  ...(catalog.albums || []).flatMap((a) => a.tracks || []),
  ...(catalog.singles || []),
];
const ENTRYWOUND_APPLE = "https://music.apple.com/us/album/entrywound/6804968503?i=6804968506";

function assertSavedLinks(catalog, base = root) {
  const list = tracks(catalog);
  const expected = read(base, "data/spotify-links.json").tracks;
  for (const saved of expected) {
    const matches = list.filter((t) => normStoreKey(t.title) === normStoreKey(saved.catalogTitle || saved.title));
    assert.ok(matches.length > 0, "Missing track: " + saved.title);
    for (const t of matches) assert.equal(t.links.spotify, saved.url, saved.title);
  }
  const ew = list.find((t) => t.title === "ENTRYWOUND");
  assert.ok(ew, "Missing ENTRYWOUND");
  assert.equal(ew.links.apple_music, ENTRYWOUND_APPLE);
}

test("committed catalog retains saved Spotify links and ENTRYWOUND Apple link", () => {
  assertSavedLinks(read(root, "data/catalog.json"));
});

test("published catalog merges saved links and excludes unrelated artist profiles", () => {
  const catalog = read(root, "data/catalog.json");
  for (const t of tracks(catalog)) {
    t.links.spotify = null;
    t.links.apple_music = null;
    t.links.deezer = null;
  }
  const platforms = read(root, "data/platforms.json");
  const ledger = read(root, "data/distribution-ledger.json");
  const spotify = read(root, "data/spotify-links.json");

  const unrelated = { id: "test", title: "Unrelated test track", links: {} };
  catalog.singles.push(unrelated);
  ledger.releases.push({
    title: unrelated.title,
    stores: {
      apple_music: { artistId: "1896434577", url: "https://music.apple.com/us/album/unrelated/1" },
      spotify: { artistId: "0KUBEdvgNANvuKSLffE1oQ", url: "https://open.spotify.com/track/unrelated" },
    },
  });

  mergeSavedStoreLinks(catalog, platforms, ledger, spotify);
  assertSavedLinks(catalog);
  assert.equal(unrelated.links.apple_music, undefined);
  assert.equal(unrelated.links.spotify, undefined);
  const once = JSON.stringify(catalog);
  mergeSavedStoreLinks(catalog, platforms, ledger, spotify);
  assert.equal(JSON.stringify(catalog), once);

  const ew = tracks(catalog).find((t) => t.title === "ENTRYWOUND");
  ew.links.apple_music = "https://music.apple.com/us/album/entrywound-canonical/1";
  mergeSavedStoreLinks(catalog, platforms, ledger, spotify);
  assert.equal(ew.links.apple_music, "https://music.apple.com/us/album/entrywound-canonical/1");
});

test("repeated catalog syncs keep saved store links when upstream stores are unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "voidride-store-links-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "data"));
    copyFileSync(resolve(root, "scripts/build_catalog.py"), join(dir, "scripts/build_catalog.py"));
    for (const file of ["platforms.json", "distribution-ledger.json", "spotify-links.json"]) {
      copyFileSync(resolve(root, "data", file), join(dir, "data", file));
    }
    const ledger = read(dir, "data/distribution-ledger.json");
    const inputTracks = ledger.releases.map((r, i) => ({
      id: i + 1,
      title: r.title,
      permalink_url: r.soundcloud_url,
      created_at: "2026-09-01T00:00:00Z",
    }));
    const write = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const sc = write("sc.json", {
      tracks: inputTracks,
      playlists: [{ id: 1, title: "Test album", track_ids: inputTracks.map((t) => t.id) }],
    });
    const r2 = write("r2.json", { albums: [], singles: [] });
    const apple = write("apple.json", { results: [] });
    const deezer = write("deezer.json", { data: [] });

    // Apple split-profile lookups are mocked so this test makes no network requests.
    const runner = [
      "import sys, runpy",
      "sys.path.insert(0, sys.argv[1])",
      "import build_catalog",
      "build_catalog.fetch_json = lambda *args, **kwargs: None",
      "sys.argv = ['build_catalog.py'] + sys.argv[2:]",
      "build_catalog.main()",
    ].join("\n");
    const args = ["-c", runner, join(dir, "scripts"), "--soundcloud-json", sc,
      "--r2-catalog-json", r2, "--apple-json", apple, "--deezer-json", deezer, "--skip-r2-head"];

    for (let i = 0; i < 2; i++) {
      execFileSync("python3", args, { cwd: dir, stdio: "pipe" });
      assertSavedLinks(read(dir, "data/catalog.json"), dir);
      const current = read(dir, "data/distribution-ledger.json");
      assert.equal(current.summary.spotify_canonical, ledger.summary.spotify_canonical);
      const ew = current.releases.find((r) => r.title === "ENTRYWOUND");
      assert.deepEqual(ew.stores.apple_music, ledger.releases.find((r) => r.title === "ENTRYWOUND").stores.apple_music);
      assert.equal(ew.upc, "885975984827");
      assert.equal(ew.isrc, "QZMHK2632559");
    }

    // A release omitted by one upstream snapshot remains saved for later syncs.
    write("sc.json", { tracks: [], playlists: [] });
    execFileSync("python3", args, { cwd: dir, stdio: "pipe" });
    assert.equal(read(dir, "data/distribution-ledger.json").releases.length, ledger.releases.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore-links puts saved links back after an external sync wipes them and tracks new albums in the ledger", () => {
  const dir = mkdtempSync(join(tmpdir(), "voidride-restore-links-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "data"));
    mkdirSync(join(dir, "catalog"));
    copyFileSync(resolve(root, "scripts/build_catalog.py"), join(dir, "scripts/build_catalog.py"));
    for (const file of ["catalog.json", "stats.json", "platforms.json", "distribution-ledger.json", "spotify-links.json"]) {
      copyFileSync(resolve(root, "data", file), join(dir, "data", file));
    }
    // Simulate the external sync output: no Spotify links, no store_profiles, ENTRYWOUND Apple link removed.
    const wiped = read(dir, "data/catalog.json");
    for (const t of tracks(wiped)) {
      t.links.spotify = null;
      if (t.title === "ENTRYWOUND") t.links.apple_music = null;
      delete t.store_profiles;
    }
    writeFileSync(join(dir, "data/catalog.json"), JSON.stringify(wiped));
    // Simulate a ledger that predates SAKURA STRIP.
    const ledger = read(dir, "data/distribution-ledger.json");
    ledger.releases = ledger.releases.filter((r) => r.album !== "SAKURA STRIP");
    writeFileSync(join(dir, "data/distribution-ledger.json"), JSON.stringify(ledger));

    execFileSync("python3", [join(dir, "scripts/build_catalog.py"), "--restore-links"], { cwd: dir, stdio: "pipe" });
    const restored = read(dir, "data/catalog.json");
    assertSavedLinks(restored);
    for (const t of tracks(restored)) assert.ok(t.store_profiles && typeof t.store_profiles === "object", t.title);
    const ew = tracks(restored).find((t) => t.title === "ENTRYWOUND");
    assert.equal(ew.store_profiles.apple_music, "6804968309");

    const sakura = tracks(restored).filter((t) => t.album_title === "SAKURA STRIP");
    assert.ok(sakura.length > 0, "SAKURA STRIP missing from catalog");
    const after = read(dir, "data/distribution-ledger.json");
    for (const t of sakura) {
      const row = after.releases.find((r) => r.title === t.title);
      assert.ok(row, "Ledger missing " + t.title);
      assert.equal(row.stores.spotify.url, null);
      assert.equal(row.stores.apple_music.url, null);
    }
    const ewRow = after.releases.find((r) => r.title === "ENTRYWOUND");
    assert.equal(ewRow.stores.apple_music.artistId, "6804968309");
    assert.equal(ewRow.upc, "885975984827");

    const snapshot = () => ["catalog.json", "stats.json", "distribution-ledger.json"].map((f) => readFileSync(join(dir, "data", f), "utf8")).join("\n");
    const once = snapshot();
    execFileSync("python3", [join(dir, "scripts/build_catalog.py"), "--restore-links"], { cwd: dir, stdio: "pipe" });
    assert.equal(snapshot(), once);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
