// Shared by the static website build and the Worker.
const SPOTIFY_ARTIST_ID = "5TbtdWFW8NTWVX7JEVmDH3";
const APPLE_ARTIST_ID = "6804787579";
const DEEZER_ARTIST_ID = "340490111";
const UNICODE_TO_ASCII = {"Δ": "A", "฿": "B", "Ͼ": "C", "Đ": "D", "Ɇ": "E", "ɇ": "E", "₣": "F", "Ǥ": "G", "Ⱨ": "H", "ł": "I", "Ҟ": "K", "Ⱡ": "L", "ӎ": "M", "Ӎ": "M", "₦": "N", "Ø": "O", "Ƥ": "P", "ɋ": "Q", "Ʀ": "R", "₴": "S", "₤": "S", "†": "T", "Ʉ": "U", "ⱴ": "V", "₩": "W", "Ӿ": "X", "Ɏ": "Y", "ɀ": "Z", "Ξ": "E", "ⱱ": "V", "◊": "S", "É": "E", "$": "S"};

export function normStoreKey(text) {
  let s = String(text || "");
  for (const [u, a] of Object.entries(UNICODE_TO_ASCII)) s = s.split(u).join(a);
  s = s.replace(/\s*[-–—]\s*(single|ep|master)\s*$/i, "");
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const CANONICAL_IDS = {
  apple_music: APPLE_ARTIST_ID,
  spotify: SPOTIFY_ARTIST_ID,
  deezer: DEEZER_ARTIST_ID,
};

const PREFIXES = {
  apple_music: "https://music.apple.com/",
  spotify: "https://open.spotify.com/track/",
  deezer: "https://www.deezer.com/",
};

export function mergeSavedStoreLinks(catalog, platformsCfg, ledger, spotifyData) {
  const splitIds = [];
  for (const p of platformsCfg?.platforms || []) {
    if (p.id !== "apple_music") continue;
    for (const sp of p.splitProfiles || []) {
      if (sp.status === "max_split_pending_merge" && sp.artistId) splitIds.push(String(sp.artistId));
    }
  }
  const allowed = {
    apple_music: new Set([APPLE_ARTIST_ID, ...splitIds]),
    spotify: new Set([SPOTIFY_ARTIST_ID]),
    deezer: new Set([DEEZER_ARTIST_ID]),
  };
  const valid = (store, saved) =>
    !!saved &&
    allowed[store].has(String(saved.artistId || "")) &&
    String(saved.url || "").startsWith(PREFIXES[store]);

  const byTitle = new Map();
  const bySc = new Map();
  const byIsrc = new Map();
  for (const row of ledger?.releases || []) {
    const k = normStoreKey(row.title);
    if (k && !byTitle.has(k)) byTitle.set(k, row);
    if (row.soundcloud_url && !bySc.has(row.soundcloud_url)) bySc.set(row.soundcloud_url, row);
    if (row.isrc && !byIsrc.has(String(row.isrc))) byIsrc.set(String(row.isrc), row);
  }

  const spotify = new Map();
  const canonical = String(spotifyData?.canonicalArtistId || SPOTIFY_ARTIST_ID);
  if (canonical === SPOTIFY_ARTIST_ID) {
    for (const t of spotifyData?.tracks || []) {
      if (!valid("spotify", t)) continue;
      for (const title of [t.catalogTitle, t.title]) {
        const k = normStoreKey(title);
        if (k && !spotify.has(k)) spotify.set(k, t);
      }
    }
  }

  const tracks = [
    ...(catalog.albums || []).flatMap((a) => a.tracks || []),
    ...(catalog.singles || []),
  ];
  for (const t of tracks) {
    if (!t.links) t.links = {};
    const k = normStoreKey(t.title);
    const row =
      (k && byTitle.get(k)) ||
      (t.links.soundcloud && bySc.get(t.links.soundcloud)) ||
      (t.isrc && byIsrc.get(String(t.isrc))) ||
      null;
    const sp = spotify.get(k) || (row ? spotify.get(normStoreKey(row.title)) : null);
    for (const store of ["apple_music", "spotify", "deezer"]) {
      const saved = store === "spotify" && sp ? sp : row?.stores?.[store];
      if (!valid(store, saved)) continue;
      if (!t.links[store] || store === "spotify") {
        t.links[store] = saved.url;
      }
    }
    // Record which store profile each link belongs to (e.g. ENTRYWOUND -> Apple split 6804968309).
    if (!t.store_profiles || typeof t.store_profiles !== "object") {
      t.store_profiles = { apple_music: null, spotify: null, deezer: null };
    }
    for (const store of ["apple_music", "spotify", "deezer"]) {
      if (!t.links[store]) {
        t.store_profiles[store] = null;
        continue;
      }
      const saved = store === "spotify" && sp ? sp : row?.stores?.[store];
      if (valid(store, saved)) {
        t.store_profiles[store] = String(saved.artistId);
      } else if (!t.store_profiles[store]) {
        t.store_profiles[store] = CANONICAL_IDS[store];
      }
    }
  }
  if (platformsCfg?.platforms) catalog.platforms = platformsCfg.platforms;
  return catalog;
}
