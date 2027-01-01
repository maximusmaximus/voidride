import platformsCfg from "../../../data/platforms.json";
import distributionLedger from "../../../data/distribution-ledger.json";
import spotifyLinks from "../../../data/spotify-links.json";
import { mergeSavedStoreLinks } from "./store-links.mjs";

export interface CatalogTrack {
  id: string;
  soundcloud_id: string | null;
  track_number: number;
  title: string;
  slug: string;
  album_slug: string;
  album_title: string;
  duration_ms: number;
  bpm: number | null;
  key_signature: string;
  genre: string;
  isrc: string | null;
  release_date: string;
  artwork_url: string;
  waveform_url: string;
  stream_url: string | null;
  stream_source: string | null;
  stream_is_full: boolean;
  stats: { plays: number; likes: number; reposts: number; comments: number; downloads: number };
  links: Record<string, string | null>;
}

export interface CatalogAlbum {
  slug: string;
  title: string;
  display_title: string;
  status: string;
  release_date: string;
  genre: string;
  cover_url: string;
  soundcloud_playlist_id: string | null;
  soundcloud_playlist_url: string | null;
  description: string;
  track_count: number;
  duration_ms: number;
  stats: { plays: number; likes: number; reposts: number; comments: number; playlist_likes: number };
  sponsorship: {
    tier: string;
    price_usd: number;
    credit_prefix: string;
    sponsors: string[];
  };
  tracks: CatalogTrack[];
}

export interface CatalogPayload {
  schema_version: string;
  generated_at: string;
  artist: {
    name: string;
    slug: string;
    label: string;
    soundcloud_url: string;
    avatar_url: string;
    bio: string;
    followers_count: number;
  };
  sponsorship: {
    upcoming_usd: number;
    previous_usd: number;
    currency: string;
    network: string;
    credit_prefix: string;
  };
  counts: Record<string, number>;
  platforms: Array<{
    id: string;
    name: string;
    url: string | null;
    status: string;
    color?: string;
    note?: string;
  }>;
  albums: CatalogAlbum[];
  singles: CatalogTrack[];
}

export interface StatsPayload {
  schema_version: string;
  recorded_at: string;
  snapshot_date: string;
  totals: {
    plays: number;
    likes: number;
    reposts: number;
    comments: number;
    downloads: number;
    followers: number;
    tracks: number;
    playlists: number;
  };
  platform_coverage: Record<string, number>;
  top_tracks: Array<Record<string, unknown>>;
  top_albums: Array<Record<string, unknown>>;
}

async function readAssetJson<T>(env: Env, path: string, requestUrl: string): Promise<T | null> {
  try {
    const assetUrl = new URL(path, requestUrl);
    const res = await env.ASSETS.fetch(new Request(assetUrl.toString()));
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function loadCatalog(env: Env, requestUrl: string): Promise<CatalogPayload | null> {
  let catalog: CatalogPayload | null = null;
  try {
    const row = await env.DB.prepare("SELECT catalog_json FROM catalog_snapshots WHERE id = 'latest'")
      .first<{ catalog_json: string }>();
    if (row?.catalog_json) {
      catalog = JSON.parse(row.catalog_json) as CatalogPayload;
    }
  } catch {
    // Table may not yet have a synced snapshot; fall back to bundled static JSON.
  }
  if (!catalog) {
    catalog = await readAssetJson<CatalogPayload>(env, "/data/catalog.json", requestUrl);
  }
  if (!catalog) return null;

  // D1 snapshots can be written by the external sync without saved store links.
  mergeSavedStoreLinks(catalog, platformsCfg, distributionLedger, spotifyLinks);

  // Merge live approved/completed sponsor credits from D1 onto album cards.
  try {
    const sponsorRows = await env.DB.prepare(
      `SELECT album_slug, brand_name FROM sponsorships
       WHERE tier = 'previous' AND status IN ('approved', 'completed') AND album_slug IS NOT NULL
       ORDER BY created_at ASC`
    ).all<{ album_slug: string; brand_name: string }>();

    const byAlbum = new Map<string, string[]>();
    for (const r of sponsorRows.results || []) {
      const list = byAlbum.get(r.album_slug) ?? [];
      if (!list.includes(r.brand_name)) list.push(r.brand_name);
      byAlbum.set(r.album_slug, list);
    }
    for (const alb of catalog.albums) {
      const extra = byAlbum.get(alb.slug) ?? [];
      const merged = new Set([...(alb.sponsorship?.sponsors || []), ...extra]);
      alb.sponsorship = {
        ...alb.sponsorship,
        tier: "previous",
        price_usd: Number(env.SPONSOR_PRICE_PREVIOUS_USD || "65"),
        credit_prefix: env.CREDIT_PREFIX || "made with partial support from:",
        sponsors: [...merged],
      };
    }
  } catch {
    // Non-fatal fallback if D1 unavailable in local preview.
  }
  return catalog;
}

export async function loadStats(env: Env, requestUrl: string): Promise<{
  latest: StatsPayload | null;
  history: Array<Record<string, unknown>>;
}> {
  let latest: StatsPayload | null = null;
  const history: Array<Record<string, unknown>> = [];

  try {
    const rows = await env.DB.prepare(
      `SELECT snapshot_date, recorded_at, total_plays, total_likes, total_reposts, total_comments,
              total_downloads, followers_count, track_count, playlist_count, payload_json
       FROM stats_snapshots ORDER BY snapshot_date DESC LIMIT 180`
    ).all<{
      snapshot_date: string;
      recorded_at: string;
      total_plays: number;
      total_likes: number;
      total_reposts: number;
      total_comments: number;
      total_downloads: number;
      followers_count: number;
      track_count: number;
      playlist_count: number;
      payload_json: string;
    }>();

    const list = rows.results || [];
    if (list.length > 0) {
      latest = JSON.parse(list[0].payload_json) as StatsPayload;
      for (const r of list.slice().reverse()) {
        history.push({
          date: r.snapshot_date,
          recorded_at: r.recorded_at,
          plays: r.total_plays,
          likes: r.total_likes,
          reposts: r.total_reposts,
          comments: r.total_comments,
          downloads: r.total_downloads,
          followers: r.followers_count,
          tracks: r.track_count,
          playlists: r.playlist_count,
        });
      }
    }
  } catch {
    // Fallback to static snapshot.
  }

  if (!latest) {
    latest = await readAssetJson<StatsPayload>(env, "/data/stats.json", requestUrl);
  }
  if (history.length === 0) {
    const staticHist = await readAssetJson<{ points?: Array<Record<string, unknown>> }>(
      env,
      "/data/stats_history.json",
      requestUrl
    );
    if (staticHist?.points) history.push(...staticHist.points);
  }
  return { latest, history };
}

export async function refreshPublicPlatformsCron(env: Env): Promise<{ appleCount: number; deezerCount: number }> {
  const appleId = env.APPLE_MUSIC_ARTIST_ID || "6804787579";
  const deezerId = env.DEEZER_ARTIST_ID || "340490111";

  const [appleRes, deezerRes] = await Promise.allSettled([
    fetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(appleId)}&entity=song&limit=200`, {
      headers: { "User-Agent": "VOIDRIDE-Worker/1.0" },
    }),
    fetch(`https://api.deezer.com/artist/${encodeURIComponent(deezerId)}/albums?limit=100`, {
      headers: { "User-Agent": "VOIDRIDE-Worker/1.0" },
    }),
  ]);

  let appleCount = 0;
  let deezerCount = 0;

  if (appleRes.status === "fulfilled" && appleRes.value.ok) {
    const d = (await appleRes.value.json()) as { results?: Array<{ wrapperType?: string }> };
    appleCount = (d.results || []).filter((x) => x.wrapperType === "track").length;
  }
  if (deezerRes.status === "fulfilled" && deezerRes.value.ok) {
    const d = (await deezerRes.value.json()) as { data?: Array<{ release_date?: string }> };
    deezerCount = (d.data || []).filter((x) => (x.release_date || "") >= "2026-08-01").length;
  }
  return { appleCount, deezerCount };
}
