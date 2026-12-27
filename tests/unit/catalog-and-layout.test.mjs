import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stylizeTitle, computeStackedLayout } from "../../src/web/cover-preview.js";

const root = resolve(process.cwd());

test("catalog.json has unique album slugs, non-empty tracks, and live stats", () => {
  const catalog = JSON.parse(readFileSync(resolve(root, "data/catalog.json"), "utf8"));
  assert.equal(catalog.artist.name, "VØIDRIDE");
  assert.ok(catalog.albums.length >= 35, `Expected >=35 albums, got ${catalog.albums.length}`);

  const slugs = new Set();
  for (const alb of catalog.albums) {
    assert.ok(!slugs.has(alb.slug), `Duplicate album slug: ${alb.slug}`);
    slugs.add(alb.slug);
    assert.ok(alb.tracks.length >= 1, `Empty album found: ${alb.slug}`);
    assert.equal(alb.sponsorship.credit_prefix, "made with partial support from:");
    assert.equal(alb.sponsorship.price_usd, 65);
  }

  assert.equal(catalog.sponsorship.upcoming_usd, 185);
  assert.equal(catalog.sponsorship.previous_usd, 65);
  assert.ok(catalog.platforms.some((p) => p.id === "soundcloud" && p.status === "verified"));
  assert.ok(catalog.platforms.some((p) => p.id === "apple_music" && p.status === "verified"));
  assert.ok(catalog.platforms.some((p) => p.id === "deezer" && p.status === "verified"));
  assert.ok(catalog.platforms.some((p) => p.id === "youtube_music" && p.status === "verified"));
});

test("stats.json carries real aggregate SoundCloud counts and top tracks", () => {
  const stats = JSON.parse(readFileSync(resolve(root, "data/stats.json"), "utf8"));
  assert.ok(stats.totals.plays > 1000, `Expected >1000 plays, got ${stats.totals.plays}`);
  assert.ok(stats.totals.tracks >= 190, `Expected >=190 tracks, got ${stats.totals.tracks}`);
  assert.ok(stats.top_tracks.length >= 20);
  assert.ok(stats.platform_coverage.playable_any >= 100);
});

test("cover stacked layout enforces bottom spacing === inter-line spacing", () => {
  const layout = computeStackedLayout(["BASEMENT", "BAY"], 1000, 1000, 0.90);
  assert.equal(layout.lines.length, 2);
  const bottomMargin = 1000 - layout.lines[1].yBottom;
  const betweenGap = layout.lines[1].yTop - layout.lines[0].yBottom;
  assert.equal(bottomMargin, layout.gap);
  assert.equal(betweenGap, layout.gap);
});

test("stylizeTitle produces VØIDRIDE Unicode glyphs deterministically", () => {
  const out = stylizeTitle("PAWNSHOP ECLIPSE");
  assert.notEqual(out, "PAWNSHOP ECLIPSE");
  assert.ok(out.includes("Ø"));
  assert.ok(out.includes("Δ"));
});
