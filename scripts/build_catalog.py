#!/usr/bin/env python3
"""
VØIDRIDE Public Catalog & Listen-Stats Builder (stdlib only).

Combines:
  1. SoundCloud export (tracks, playlists, live plays/likes/reposts/comments/followers)
  2. Cloudflare R2 media index (from Mcmusic/artists/voidride/catalog.json)
  3. Apple Music Lookup API (canonical artist ID 6804787579, plus confirmed
     Max-owned split profiles listed in data/platforms.json until merged)
  4. Deezer API (artist ID 340490111, filtered strictly to canonical VØIDRIDE tracks!)
  5. Verified platforms registry (data/platforms.json)
  6. Verified Spotify track links on canonical artist 5TbtdWFW8NTWVX7JEVmDH3
     (data/spotify-links.json)

Writes:
  - data/catalog.json
  - data/stats.json
  - data/stats_history.json (append-only daily series)
  - catalog/README.md
  - catalog/STATS.md
  - catalog/albums/<slug>/README.md
  - data/distribution-ledger.json (per-release, per-store canonical placement)
"""

import argparse
import concurrent.futures
import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = REPO_ROOT / "data"
CATALOG_MD_DIR = REPO_ROOT / "catalog"

DEFAULT_R2_CATALOG_URL = (
    "https://raw.githubusercontent.com/maximusmaximus/Mcmusic/main/artists/voidride/catalog.json"
)
APPLE_ARTIST_ID = "6804787579"
SPOTIFY_ARTIST_ID = "5TbtdWFW8NTWVX7JEVmDH3"
SOUNDCLOUD_USER_ID = "1729466396"
SPOTIFY_LINKS_PATH = DATA_DIR / "spotify-links.json"
LEDGER_PATH = DATA_DIR / "distribution-ledger.json"
DEEZER_ARTIST_ID = "340490111"
# Deezer merges an older unrelated artist under the same name; only match canonical VØIDRIDE window/titles
CANONICAL_MIN_DATE = "2026-08-01"

# Map Unicode-stylized SoundCloud playlist names -> canonical ASCII slug/title
UNICODE_PLAYLIST_MAP = {
    "2297627823": ("orbital-scrapline", "ORBITAL SCRAPLINE"),
    "2294366724": ("ashfall-corridor", "ASHFALL CORRIDOR"),
    "2293776141": ("pacific-cyclone-drift", "PACIFIC CYCLONE DRIFT"),
    "2293363773": ("positron-bleed", "POSITRON BLEED"),
    "2292847554": ("blackout-torrent", "BLACKOUT TORRENT"),
    "2292072339": ("cherenkov-horizon", "CHERENKOV HORIZON"),
    "2291670987": ("synapse-necropolis", "SYNAPSE NECROPOLIS"),
    "2291631786": ("sigil-engine", "SIGIL ENGINE"),
    "2291611095": ("nocturne-overpass", "NOCTURNE OVERPASS"),
    "2291597784": ("kinetic-overdrive", "KINETIC OVERDRIVE"),
    "2287833177": ("desert-void-ii", "DESERT VOID II"),
    "2287519329": ("interiorrence", "INTERIORRENCE"),
    "2285528526": ("sounddesign", "SOUNDDESIGN"),
    "2281113839": ("underpass", "UNDERPASS"),
    "2280808658": ("neon-sub-singles", "NEON SUB SINGLES"),
    "2280808649": ("seance-stereo", "SEANCE STEREO"),
    "2280808643": ("voidlines", "VOIDLINES"),
    "2280808634": ("black-mass", "BLACK MASS"),
}

UNICODE_TO_ASCII = {
    "Δ": "A", "฿": "B", "Ͼ": "C", "Đ": "D", "Ɇ": "E", "ɇ": "E", "₣": "F", "Ǥ": "G",
    "Ⱨ": "H", "ł": "I", "Ҟ": "K", "Ⱡ": "L", "ӎ": "M", "Ӎ": "M", "₦": "N", "Ø": "O",
    "Ƥ": "P", "ɋ": "Q", "Ʀ": "R", "₴": "S", "₤": "S", "†": "T", "Ʉ": "U", "ⱴ": "V",
    "₩": "W", "Ӿ": "X", "Ɏ": "Y", "ɀ": "Z", "Ξ": "E", "Ⱡ": "L", "ⱱ": "V", "◊": "S",
    "É": "E", "₴": "S", "₦": "N", "$": "S", "Ʉ": "U",
}


def norm_key(text: str) -> str:
    s = str(text or "")
    for u, a in UNICODE_TO_ASCII.items():
        s = s.replace(u, a)
    s = re.sub(r"\s*[-–—]\s*(single|ep|master)\s*$", "", s, flags=re.IGNORECASE)
    return re.sub(r"[^a-z0-9]+", "", s.lower())


def slugify(text: str) -> str:
    s = str(text or "")
    for u, a in UNICODE_TO_ASCII.items():
        s = s.replace(u, a)
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-") or "untitled"


def strip_utm(url: str) -> str:
    u = str(url or "").strip()
    return u.split("?utm_", 1)[0] if "?utm_" in u else u


def parse_sc_date(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    m = re.match(r"(\d{4})[/\-](\d{2})[/\-](\d{2})", s)
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else s[:10]


def fetch_json(url: str, timeout: int = 20) -> Optional[Any]:
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "VOIDRIDE-CatalogBuilder/1.0"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        print(f"[warn] fetch failed for {url}: {exc}", file=sys.stderr)
        return None


def head_ok(url: str, timeout: int = 8) -> bool:
    if not url:
        return False
    try:
        req = urllib.request.Request(
            url,
            method="HEAD",
            headers={"User-Agent": "VOIDRIDE-CatalogBuilder/1.0"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def verify_r2_urls(urls: List[str], workers: int = 12) -> Dict[str, bool]:
    unique = sorted({u for u in urls if u})
    if not unique:
        return {}
    results: Dict[str, bool] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        fut_map = {ex.submit(head_ok, u): u for u in unique}
        for fut in concurrent.futures.as_completed(fut_map):
            u = fut_map[fut]
            try:
                results[u] = bool(fut.result())
            except Exception:
                results[u] = False
    ok_count = sum(1 for v in results.values() if v)
    print(f"[r2] Verified {ok_count}/{len(results)} media URLs return HTTP 200")
    return results


def parse_existing_credits(description: str) -> List[str]:
    credits: List[str] = []
    if not description:
        return credits
    for m in re.finditer(r"made with partial support from:\s*([^\n\r|]+)", description, re.IGNORECASE):
        brand = m.group(1).strip()
        if brand and brand not in credits:
            credits.append(brand)
    return credits


def load_apple_map(raw_apple: Optional[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    out: Dict[str, Dict[str, Any]] = {}
    if not raw_apple:
        return out
    for item in raw_apple.get("results", []):
        if item.get("wrapperType") != "track":
            continue
        title = item.get("trackName") or ""
        k = norm_key(title)
        if not k:
            continue
        rel = str(item.get("releaseDate") or "")[:10]
        art = str(item.get("artworkUrl100") or "").replace("100x100bb.jpg", "600x600bb.jpg")
        out[k] = {
            "id": str(item.get("trackId") or ""),
            "title": title,
            "url": strip_utm(str(item.get("trackViewUrl") or "").replace("&uo=4", "").replace("?uo=4", "")),
            "collection_url": strip_utm(str(item.get("collectionViewUrl") or "").replace("&uo=4", "").replace("?uo=4", "")),
            "preview_url": item.get("previewUrl") or "",
            "artwork_url": art,
            "release_date": rel,
            "duration_ms": int(item.get("trackTimeMillis") or 0),
            "artist_id": str(item.get("artistId") or ""),
        }
    return out


def apple_split_profile_ids(platforms_cfg: Dict[str, Any]) -> List[str]:
    """Confirmed Max-owned Apple split profiles (data/platforms.json -> apple_music.splitProfiles).

    Only profiles explicitly marked max_split_pending_merge are used, so unrelated
    VOIDRIDE-named profiles (excludedProfiles) are never linked.
    """
    ids: List[str] = []
    for p in platforms_cfg.get("platforms", []):
        if p.get("id") != "apple_music":
            continue
        for sp in p.get("splitProfiles", []) or []:
            if sp.get("status") == "max_split_pending_merge" and sp.get("artistId"):
                ids.append(str(sp["artistId"]))
    return ids


def merge_apple_split_maps(
    apple_map: Dict[str, Dict[str, Any]],
    split_raws: Dict[str, Optional[Dict[str, Any]]],
) -> Dict[str, Dict[str, Any]]:
    """Add tracks from confirmed split profiles that are not already on the canonical profile."""
    for aid, raw in split_raws.items():
        split_map = load_apple_map(raw)
        for k, entry in split_map.items():
            if entry.get("artist_id") and entry["artist_id"] != str(aid):
                continue
            if k in apple_map:
                continue
            entry = dict(entry)
            entry["artist_id"] = str(aid)
            entry["split_profile"] = True
            apple_map[k] = entry
        if split_map:
            print(f"[apple] split profile {aid}: {len(split_map)} track(s) checked")
    return apple_map


def load_spotify_links(path: Path = SPOTIFY_LINKS_PATH) -> Dict[str, Dict[str, Any]]:
    """Verified Spotify track links keyed by normalized title (canonical artist only)."""
    out: Dict[str, Dict[str, Any]] = {}
    if not path.is_file():
        return out
    data = json.loads(path.read_text(encoding="utf-8"))
    canonical = str(data.get("canonicalArtistId") or SPOTIFY_ARTIST_ID)
    for t in data.get("tracks", []):
        if str(t.get("artistId") or "") != canonical or canonical != SPOTIFY_ARTIST_ID:
            continue
        url = str(t.get("url") or "")
        if not url.startswith("https://open.spotify.com/track/"):
            continue
        for title in (t.get("catalogTitle"), t.get("title")):
            k = norm_key(title or "")
            if k and k not in out:
                out[k] = t
    return out


def load_distribution_ledger() -> Dict[str, Any]:
    if LEDGER_PATH.is_file():
        return json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
    return {}


class SavedStoreLinks:
    """Verified store links saved independently of the SoundCloud export."""

    def __init__(
        self,
        platforms_cfg: Dict[str, Any],
        ledger: Optional[Dict[str, Any]] = None,
        spotify_links: Optional[Dict[str, Dict[str, Any]]] = None,
    ) -> None:
        self.rows = (ledger or {}).get("releases", []) or []
        self.by_title: Dict[str, Dict[str, Any]] = {}
        self.by_sc: Dict[str, Dict[str, Any]] = {}
        self.by_isrc: Dict[str, Dict[str, Any]] = {}
        for row in self.rows:
            k = norm_key(row.get("title", ""))
            if k:
                self.by_title.setdefault(k, row)
            sc = row.get("soundcloud_url")
            if sc:
                self.by_sc.setdefault(sc, row)
            if row.get("isrc"):
                self.by_isrc.setdefault(str(row["isrc"]), row)
        self.spotify = load_spotify_links() if spotify_links is None else spotify_links
        self.allowed = {
            "apple_music": {APPLE_ARTIST_ID, *apple_split_profile_ids(platforms_cfg)},
            "spotify": {SPOTIFY_ARTIST_ID},
            "deezer": {DEEZER_ARTIST_ID},
        }

    def find(self, t: Dict[str, Any]) -> Dict[str, Any]:
        k = norm_key(t.get("title", ""))
        if k and k in self.by_title:
            return self.by_title[k]
        sc = (t.get("links") or {}).get("soundcloud")
        if sc and sc in self.by_sc:
            return self.by_sc[sc]
        if t.get("isrc") and str(t["isrc"]) in self.by_isrc:
            return self.by_isrc[str(t["isrc"])]
        return {}

    def valid(self, store: str, saved: Dict[str, Any]) -> bool:
        url = str(saved.get("url") or "")
        artist = str(saved.get("artistId") or "")
        if artist not in self.allowed[store]:
            return False
        prefixes = {
            "apple_music": ("https://music.apple.com/",),
            "spotify": ("https://open.spotify.com/track/",),
            "deezer": ("https://www.deezer.com/",),
        }
        return url.startswith(prefixes[store])

    def apply(self, t: Dict[str, Any]) -> Dict[str, Any]:
        row = self.find(t)
        links = t.setdefault("links", {})
        if links is None:
            links = t["links"] = {}
        stores = row.get("stores") or {}
        sp = self.spotify.get(norm_key(t.get("title", "")))
        if not sp and row:
            sp = self.spotify.get(norm_key(row.get("title", "")))
        for store in ("apple_music", "spotify", "deezer"):
            saved = stores.get(store) or {}
            if store == "spotify" and sp:
                candidate = {"url": sp.get("url"), "artistId": sp.get("artistId")}
                if self.valid(store, candidate):
                    saved = candidate
            if not self.valid(store, saved):
                continue
            # Verified Spotify links are authoritative; Apple and Deezer keep new
            # upstream links (for example after a split Apple profile is merged).
            if not links.get(store) or store == "spotify":
                links[store] = saved["url"]
        if not isinstance(t.get("store_profiles"), dict):
            t["store_profiles"] = {"apple_music": None, "spotify": None, "deezer": None}
        profiles = t["store_profiles"]
        for store, canonical_id in (
            ("apple_music", APPLE_ARTIST_ID),
            ("spotify", SPOTIFY_ARTIST_ID),
            ("deezer", DEEZER_ARTIST_ID),
        ):
            if not links.get(store):
                profiles[store] = None
                continue
            saved = stores.get(store) or {}
            if store == "spotify" and sp:
                saved = sp
            if self.valid(store, saved):
                profiles[store] = str(saved["artistId"])
            elif not profiles.get(store):
                profiles[store] = canonical_id
        return t


def catalog_tracks(catalog: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [
        t for alb in catalog.get("albums", []) or [] for t in alb.get("tracks", []) or []
    ] + list(catalog.get("singles", []) or [])


def fetch_deezer_canonical(
    raw_albums: Optional[Dict[str, Any]],
    known_keys: set,
    fetch_track_details: bool = True,
) -> Dict[str, Dict[str, Any]]:
    """Return Deezer track metadata keyed by normalized title, filtered strictly to canonical VØIDRIDE."""
    out: Dict[str, Dict[str, Any]] = {}
    if not raw_albums:
        return out
    candidates = []
    for alb in raw_albums.get("data", []):
        rel = str(alb.get("release_date") or "")
        k = norm_key(alb.get("title") or "")
        # Require either post-canonical date OR exact title match with known SC/Apple catalog
        if rel >= CANONICAL_MIN_DATE or k in known_keys:
            if k:
                candidates.append((alb, k, rel))

    def _resolve_album(item: Tuple[Dict[str, Any], str, str]):
        alb, k, rel = item
        alb_id = alb.get("id")
        entry: Dict[str, Any] = {
            "album_id": str(alb_id or ""),
            "title": alb.get("title") or "",
            "album_url": alb.get("link") or "",
            "release_date": rel,
            "artwork_url": alb.get("cover_big") or alb.get("cover_medium") or "",
            "track_id": "",
            "url": alb.get("link") or "",
            "preview_url": "",
            "isrc": "",
            "duration_ms": 0,
            "rank": 0,
        }
        if fetch_track_details and alb_id:
            tr_data = fetch_json(f"https://api.deezer.com/album/{alb_id}/tracks", timeout=15)
            if isinstance(tr_data, dict) and tr_data.get("data"):
                tr = tr_data["data"][0]
                entry["track_id"] = str(tr.get("id") or "")
                entry["url"] = tr.get("link") or entry["album_url"]
                entry["preview_url"] = tr.get("preview") or ""
                entry["duration_ms"] = int(tr.get("duration") or 0) * 1000
                entry["rank"] = int(tr.get("rank") or 0)
                if entry["track_id"]:
                    full_tr = fetch_json(f"https://api.deezer.com/track/{entry['track_id']}", timeout=15)
                    if isinstance(full_tr, dict):
                        entry["isrc"] = full_tr.get("isrc") or ""
                        if full_tr.get("preview"):
                            entry["preview_url"] = full_tr["preview"]
        return k, entry

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for k, entry in ex.map(_resolve_album, candidates):
            if k:
                out[k] = entry
    return out


def build_catalog(
    sc_data: Dict[str, Any],
    r2_data: Optional[Dict[str, Any]],
    apple_raw: Optional[Dict[str, Any]],
    deezer_raw: Optional[Dict[str, Any]],
    platforms_cfg: Dict[str, Any],
    check_r2: bool = True,
    apple_split_raws: Optional[Dict[str, Optional[Dict[str, Any]]]] = None,
    spotify_links: Optional[Dict[str, Dict[str, Any]]] = None,
    ledger: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    today = now_iso[:10]

    sc_tracks_by_id: Dict[int, Dict[str, Any]] = {}
    sc_tracks_by_key: Dict[str, Dict[str, Any]] = {}
    for t in sc_data.get("tracks", []):
        tid = int(t["id"])
        sc_tracks_by_id[tid] = t
        k = norm_key(t.get("title", ""))
        if k and k not in sc_tracks_by_key:
            sc_tracks_by_key[k] = t

    apple_map = load_apple_map(apple_raw)
    if apple_split_raws:
        apple_map = merge_apple_split_maps(apple_map, apple_split_raws)
    if spotify_links is None:
        spotify_links = load_spotify_links()
    known_keys = set(sc_tracks_by_key.keys()) | set(apple_map.keys())
    if r2_data:
        for alb in r2_data.get("albums", []):
            for tr in alb.get("tracks", []):
                known_keys.add(norm_key(tr.get("title", "")))

    deezer_map = fetch_deezer_canonical(deezer_raw, known_keys=known_keys, fetch_track_details=True)

    # Index R2 albums & tracks
    r2_albums_by_slug: Dict[str, Dict[str, Any]] = {}
    r2_tracks_by_key: Dict[str, Dict[str, Any]] = {}
    r2_media_urls: List[str] = []
    if r2_data:
        for alb in r2_data.get("albums", []):
            s = slugify(alb.get("slug") or alb.get("title") or "")
            r2_albums_by_slug[s] = alb
            cov = (alb.get("album_cover") or {}).get("url")
            if cov:
                r2_media_urls.append(cov)
            for tr in alb.get("tracks", []):
                tk = norm_key(tr.get("title", ""))
                if tk:
                    r2_tracks_by_key[tk] = tr
                for fld in ("mp3", "flac", "artwork"):
                    u = (tr.get(fld) or {}).get("url")
                    if u:
                        r2_media_urls.append(u)
        for sg in r2_data.get("singles", []):
            for fld in ("mp3", "flac", "artwork"):
                u = (sg.get(fld) or {}).get("url")
                if u:
                    r2_media_urls.append(u)

    r2_ok = verify_r2_urls(r2_media_urls) if check_r2 else {}

    def ok_url(u: Optional[str]) -> Optional[str]:
        if not u:
            return None
        if not check_r2:
            return u
        return u if r2_ok.get(u, False) else None

    def pick_stream(
        r2_mp3: Optional[str],
        r2_flac: Optional[str],
        deezer_prev: Optional[str],
        apple_prev: Optional[str],
    ) -> Tuple[Optional[str], Optional[str], bool]:
        """Returns (stream_url, source_kind, is_full_track)."""
        if r2_mp3:
            return r2_mp3, "r2_mp3", True
        if r2_flac:
            return r2_flac, "r2_flac", True
        if deezer_prev:
            return deezer_prev, "deezer_preview", False
        if apple_prev:
            return apple_prev, "apple_preview", False
        return None, None, False

    used_sc_ids = set()
    used_r2_slugs = set()
    albums_out: List[Dict[str, Any]] = []
    all_tracks_flat: List[Dict[str, Any]] = []

    def make_track_obj(
        sc_t: Optional[Dict[str, Any]],
        r2_t: Optional[Dict[str, Any]],
        fallback_title: str,
        album_slug: str,
        album_title: str,
        track_number: int,
        album_cover: str,
    ) -> Dict[str, Any]:
        title = (
            (sc_t.get("title") if sc_t else "")
            or (r2_t.get("title") if r2_t else "")
            or fallback_title
        ).strip()
        tk = norm_key(title)
        ap = apple_map.get(tk)
        dz = deezer_map.get(tk)
        sp = spotify_links.get(tk)
        if not r2_t:
            r2_t = r2_tracks_by_key.get(tk)

        r2_mp3 = ok_url((r2_t.get("mp3") or {}).get("url") if r2_t else None)
        r2_flac = ok_url((r2_t.get("flac") or {}).get("url") if r2_t else None)
        r2_art = ok_url((r2_t.get("artwork") or {}).get("url") if r2_t else None)
        sc_art = (sc_t.get("artwork_url") if sc_t else "") or ""
        artwork = r2_art or sc_art or (ap["artwork_url"] if ap else "") or (dz["artwork_url"] if dz else "") or album_cover

        stream_url, stream_source, is_full = pick_stream(
            r2_mp3,
            r2_flac,
            dz["preview_url"] if dz else None,
            ap["preview_url"] if ap else None,
        )

        sc_url = strip_utm(sc_t.get("permalink_url", "")) if sc_t else (strip_utm(r2_t.get("soundcloud_url", "")) if r2_t else "")
        sc_id = str(sc_t["id"]) if sc_t else None
        if sc_t:
            used_sc_ids.add(int(sc_t["id"]))

        plays = int(sc_t.get("playback_count") or 0) if sc_t else 0
        likes = int(sc_t.get("likes_count") or 0) if sc_t else 0
        reposts = int(sc_t.get("reposts_count") or 0) if sc_t else 0
        comments = int(sc_t.get("comment_count") or 0) if sc_t else 0
        downloads = int(sc_t.get("download_count") or 0) if sc_t else 0
        dur_ms = int((sc_t.get("duration_ms") if sc_t else 0) or (ap["duration_ms"] if ap else 0) or (dz["duration_ms"] if dz else 0))
        created = parse_sc_date(sc_t.get("created_at", "")) if sc_t else (ap["release_date"] if ap else (dz["release_date"] if dz else ""))

        track_id = f"sc-{sc_id}" if sc_id else f"{album_slug}-{track_number:02d}-{slugify(title)}"
        links: Dict[str, Optional[str]] = {
            "soundcloud": sc_url or None,
            "apple_music": ap["url"] if ap else None,
            "deezer": dz["url"] if dz else None,
            "youtube_music": "https://music.youtube.com/channel/UCjaN7on-RO-AwzxnFB-UFbQ" if (ap or dz) else None,
            "r2_mp3": r2_mp3,
            "r2_flac": r2_flac,
            "spotify": sp["url"] if sp else None,
        }
        store_profiles: Dict[str, Optional[str]] = {
            "apple_music": (ap.get("artist_id") or APPLE_ARTIST_ID) if ap else None,
            "spotify": SPOTIFY_ARTIST_ID if sp else None,
            "deezer": DEEZER_ARTIST_ID if dz else None,
        }
        obj = {
            "id": track_id,
            "soundcloud_id": sc_id,
            "track_number": track_number,
            "title": title,
            "slug": slugify(title),
            "album_slug": album_slug,
            "album_title": album_title,
            "duration_ms": dur_ms,
            "bpm": sc_t.get("bpm") if sc_t else None,
            "key_signature": sc_t.get("key_signature", "") if sc_t else "",
            "genre": sc_t.get("genre", "") if sc_t else "",
            "isrc": dz["isrc"] if dz and dz.get("isrc") else None,
            "release_date": created,
            "artwork_url": artwork,
            "waveform_url": sc_t.get("waveform_url", "") if sc_t else "",
            "stream_url": stream_url,
            "stream_source": stream_source,
            "stream_is_full": is_full,
            "stats": {
                "plays": plays,
                "likes": likes,
                "reposts": reposts,
                "comments": comments,
                "downloads": downloads,
            },
            "links": links,
            "store_profiles": store_profiles,
        }
        return obj

    # 1. Process all SoundCloud playlists (canonical published albums!)
    for pl in sc_data.get("playlists", []):
        pid = str(pl.get("id") or "")
        raw_title = (pl.get("title") or "").strip()
        if pid in UNICODE_PLAYLIST_MAP:
            alb_slug, alb_title = UNICODE_PLAYLIST_MAP[pid]
        else:
            alb_slug = slugify(raw_title)
            alb_title = raw_title.upper() if raw_title else alb_slug.upper()

        r2_alb = r2_albums_by_slug.get(alb_slug)
        if r2_alb:
            used_r2_slugs.add(alb_slug)

        r2_cov = ok_url((r2_alb.get("album_cover") or {}).get("url") if r2_alb else None)
        sc_cov = pl.get("artwork_url") or ""
        cover_url = r2_cov or sc_cov

        r2_tracks_by_tkey = {}
        if r2_alb:
            for rt in r2_alb.get("tracks", []):
                r2_tracks_by_tkey[norm_key(rt.get("title", ""))] = rt

        tracks_list: List[Dict[str, Any]] = []
        for idx, tid in enumerate(pl.get("track_ids", []), 1):
            sc_t = sc_tracks_by_id.get(int(tid))
            if not sc_t:
                continue
            r2_t = r2_tracks_by_tkey.get(norm_key(sc_t.get("title", "")))
            t_obj = make_track_obj(sc_t, r2_t, sc_t.get("title", ""), alb_slug, alb_title, idx, cover_url)
            tracks_list.append(t_obj)
            all_tracks_flat.append(t_obj)

        total_plays = sum(t["stats"]["plays"] for t in tracks_list)
        total_likes = sum(t["stats"]["likes"] for t in tracks_list)
        total_reposts = sum(t["stats"]["reposts"] for t in tracks_list)
        total_comments = sum(t["stats"]["comments"] for t in tracks_list)

        existing_credits = parse_existing_credits(pl.get("description", ""))
        alb_date = parse_sc_date(pl.get("created_at", "")) or (r2_alb.get("date", "") if r2_alb else "")
        alb_obj = {
            "slug": alb_slug,
            "title": alb_title,
            "display_title": raw_title,
            "status": "published",
            "release_date": alb_date,
            "genre": (r2_alb.get("genre") if r2_alb else "") or pl.get("genre") or "Dark Witch-House Bass",
            "cover_url": cover_url,
            "soundcloud_playlist_id": pid,
            "soundcloud_playlist_url": strip_utm(pl.get("permalink_url", "")),
            "description": pl.get("description", ""),
            "track_count": len(tracks_list),
            "duration_ms": sum(t["duration_ms"] for t in tracks_list) or int(pl.get("duration_ms") or 0),
            "stats": {
                "plays": total_plays,
                "likes": total_likes,
                "reposts": total_reposts,
                "comments": total_comments,
                "playlist_likes": int(pl.get("likes_count") or 0),
            },
            "sponsorship": {
                "tier": "previous",
                "price_usd": 65,
                "credit_prefix": "made with partial support from:",
                "sponsors": existing_credits,
            },
            "tracks": tracks_list,
        }
        albums_out.append(alb_obj)

    # 2. Add R2-only albums not yet on a SoundCloud playlist (release-ready / archive)
    for r2_slug, r2_alb in sorted(r2_albums_by_slug.items()):
        if r2_slug in used_r2_slugs:
            continue
        alb_title = str(r2_alb.get("title") or r2_slug.replace("-", " ")).replace("-", " ").upper()
        if not r2_alb.get("tracks"):
            continue
        cover_url = ok_url((r2_alb.get("album_cover") or {}).get("url")) or ""
        tracks_list = []
        for idx, rt in enumerate(r2_alb.get("tracks", []), 1):
            sc_t = sc_tracks_by_key.get(norm_key(rt.get("title", "")))
            t_obj = make_track_obj(sc_t, rt, rt.get("title", ""), r2_slug, alb_title, idx, cover_url)
            tracks_list.append(t_obj)
            if not sc_t or int(sc_t["id"]) not in used_sc_ids:
                all_tracks_flat.append(t_obj)
        alb_obj = {
            "slug": r2_slug,
            "title": alb_title,
            "display_title": alb_title,
            "status": str(r2_alb.get("status") or "release-ready"),
            "release_date": str(r2_alb.get("date") or ""),
            "genre": str(r2_alb.get("genre") or "Dark Witch-House Bass"),
            "cover_url": cover_url,
            "soundcloud_playlist_id": None,
            "soundcloud_playlist_url": strip_utm(r2_alb.get("soundcloud_playlist_url", "")) or None,
            "description": "",
            "track_count": len(tracks_list),
            "duration_ms": sum(t["duration_ms"] for t in tracks_list),
            "stats": {
                "plays": sum(t["stats"]["plays"] for t in tracks_list),
                "likes": sum(t["stats"]["likes"] for t in tracks_list),
                "reposts": sum(t["stats"]["reposts"] for t in tracks_list),
                "comments": sum(t["stats"]["comments"] for t in tracks_list),
                "playlist_likes": 0,
            },
            "sponsorship": {
                "tier": "previous",
                "price_usd": 65,
                "credit_prefix": "made with partial support from:",
                "sponsors": [],
            },
            "tracks": tracks_list,
        }
        albums_out.append(alb_obj)

    # 3. Remaining un-playlisted SoundCloud tracks -> Standalone / Loose Cuts album bucket
    loose_sc_tracks = [t for tid, t in sc_tracks_by_id.items() if tid not in used_sc_ids]
    loose_out = []
    for idx, sc_t in enumerate(sorted(loose_sc_tracks, key=lambda x: x.get("created_at", ""), reverse=True), 1):
        t_obj = make_track_obj(sc_t, None, sc_t.get("title", ""), "singles-archive", "SINGLES & LOOSE CUTS", idx, sc_t.get("artwork_url", ""))
        loose_out.append(t_obj)
        all_tracks_flat.append(t_obj)

    # 4. Also R2 standalone singles (not matched to any SC track)
    r2_singles_out = []
    if r2_data:
        seen_keys = {norm_key(t["title"]) for t in all_tracks_flat}
        for idx, sg in enumerate(r2_data.get("singles", []), 1):
            sg_title = str(sg.get("title") or "").strip()
            k = norm_key(sg_title)
            if not k or k in seen_keys:
                continue
            r2_mp3 = ok_url((sg.get("mp3") or {}).get("url"))
            r2_flac = ok_url((sg.get("flac") or {}).get("url"))
            r2_art = ok_url((sg.get("artwork") or {}).get("url"))
            stream_url, stream_source, is_full = pick_stream(r2_mp3, r2_flac, None, None)
            r2_singles_out.append({
                "id": f"r2-single-{slugify(sg_title)}",
                "soundcloud_id": None,
                "track_number": idx,
                "title": sg_title,
                "slug": slugify(sg_title),
                "album_slug": "r2-singles",
                "album_title": "R2 VAULT SINGLES",
                "duration_ms": 0,
                "bpm": None,
                "key_signature": "",
                "genre": "Dark Witch-House Bass",
                "isrc": None,
                "release_date": "",
                "artwork_url": r2_art or "",
                "waveform_url": "",
                "stream_url": stream_url,
                "stream_source": stream_source,
                "stream_is_full": is_full,
                "stats": {"plays": 0, "likes": 0, "reposts": 0, "comments": 0, "downloads": 0},
                "links": {"soundcloud": None, "apple_music": None, "deezer": None, "youtube_music": None, "r2_mp3": r2_mp3, "r2_flac": r2_flac, "spotify": (spotify_links.get(k) or {}).get("url")},
            })

    # Merge saved store links before computing coverage or writing any output.
    saved_store_links = SavedStoreLinks(
        platforms_cfg,
        load_distribution_ledger() if ledger is None else ledger,
        spotify_links,
    )
    for alb in albums_out:
        for tr in alb["tracks"]:
            saved_store_links.apply(tr)
    for tr in loose_out + r2_singles_out:
        saved_store_links.apply(tr)

    # Sort albums newest first, then plays
    albums_out.sort(key=lambda a: (a["status"] == "published", a["release_date"] or "", a["stats"]["plays"]), reverse=True)

    # Deduplicate radio tracks by SoundCloud ID or slug, preferring full R2 streams
    dedup_tracks: Dict[str, Dict[str, Any]] = {}
    for tr in all_tracks_flat + r2_singles_out:
        key = tr["soundcloud_id"] or tr["id"]
        if key not in dedup_tracks or (tr["stream_is_full"] and not dedup_tracks[key]["stream_is_full"]):
            dedup_tracks[key] = tr
    unique_tracks = list(dedup_tracks.values())

    # Aggregate TRUE totals directly across all unique SoundCloud tracks
    sc_all = sc_data.get("tracks", [])
    total_plays = sum(int(t.get("playback_count") or 0) for t in sc_all)
    total_likes = sum(int(t.get("likes_count") or 0) for t in sc_all)
    total_reposts = sum(int(t.get("reposts_count") or 0) for t in sc_all)
    total_comments = sum(int(t.get("comment_count") or 0) for t in sc_all)
    total_downloads = sum(int(t.get("download_count") or 0) for t in sc_all)
    profile = sc_data.get("profile", {})

    platform_coverage = {
        "soundcloud": len(sc_all),
        "apple_music": sum(1 for t in unique_tracks if t["links"].get("apple_music")),
        "deezer": sum(1 for t in unique_tracks if t["links"].get("deezer")),
        "spotify": sum(1 for t in unique_tracks if t["links"].get("spotify")),
        "r2_mp3": sum(1 for t in unique_tracks if t["links"].get("r2_mp3")),
        "r2_flac": sum(1 for t in unique_tracks if t["links"].get("r2_flac")),
        "playable_full": sum(1 for t in unique_tracks if t["stream_is_full"]),
        "playable_any": sum(1 for t in unique_tracks if t["stream_url"]),
    }

    top_tracks = sorted(
        [t for t in unique_tracks if t["soundcloud_id"]],
        key=lambda t: (t["stats"]["plays"], t["stats"]["likes"]),
        reverse=True,
    )[:30]
    top_albums = sorted(albums_out, key=lambda a: a["stats"]["plays"], reverse=True)[:20]

    catalog_json = {
        "schema_version": "1.0.0",
        "generated_at": now_iso,
        "artist": {
            "name": "VØIDRIDE",
            "slug": "voidride",
            "label": "XEROGRAPHERMEDIA",
            "soundcloud_url": profile.get("permalink_url") or "https://soundcloud.com/ridethevoid",
            "avatar_url": profile.get("avatar_url") or "",
            "bio": profile.get("description") or "Dark Witch-House Bass / Heavy West Coast 808 / Nocturnal Nightride Trap",
            "followers_count": int(profile.get("followers_count") or 0),
        },
        "sponsorship": {
            "upcoming_usd": 185,
            "previous_usd": 65,
            "currency": "USDC",
            "network": "eip155:8453",
            "credit_prefix": "made with partial support from:",
        },
        "counts": {
            "albums": len(albums_out),
            "published_albums": sum(1 for a in albums_out if a["status"] == "published"),
            "tracks": len(unique_tracks),
            "soundcloud_tracks": len(sc_all),
            "soundcloud_playlists": len(sc_data.get("playlists", [])),
            "singles": len(loose_out) + len(r2_singles_out),
            "apple_music_singles": len(apple_map),
            "deezer_matched": len(deezer_map),
            "spotify_matched": len({norm_key(t.get("catalogTitle") or t.get("title") or "") for t in spotify_links.values()}),
        },
        "platforms": platforms_cfg.get("platforms", []),
        "albums": albums_out,
        "singles": loose_out + r2_singles_out,
    }

    stats_json = {
        "schema_version": "1.0.0",
        "recorded_at": now_iso,
        "snapshot_date": today,
        "totals": {
            "plays": total_plays,
            "likes": total_likes,
            "reposts": total_reposts,
            "comments": total_comments,
            "downloads": total_downloads,
            "followers": int(profile.get("followers_count") or 0),
            "tracks": len(sc_all),
            "playlists": len(sc_data.get("playlists", [])),
        },
        "platform_coverage": platform_coverage,
        "top_tracks": [
            {
                "id": t["id"],
                "title": t["title"],
                "album_title": t["album_title"],
                "album_slug": t["album_slug"],
                "plays": t["stats"]["plays"],
                "likes": t["stats"]["likes"],
                "reposts": t["stats"]["reposts"],
                "comments": t["stats"]["comments"],
                "bpm": t["bpm"],
                "key_signature": t["key_signature"],
                "artwork_url": t["artwork_url"],
                "stream_url": t["stream_url"],
                "soundcloud_url": t["links"].get("soundcloud"),
            }
            for t in top_tracks
        ],
        "top_albums": [
            {
                "slug": a["slug"],
                "title": a["title"],
                "plays": a["stats"]["plays"],
                "likes": a["stats"]["likes"],
                "track_count": a["track_count"],
                "cover_url": a["cover_url"],
                "soundcloud_playlist_url": a["soundcloud_playlist_url"],
            }
            for a in top_albums
        ],
    }

    return catalog_json, stats_json


def update_history(stats_json: Dict[str, Any]) -> Dict[str, Any]:
    hist_path = DATA_DIR / "stats_history.json"
    if hist_path.is_file():
        history = json.loads(hist_path.read_text(encoding="utf-8"))
    else:
        history = {"schema_version": "1.0.0", "points": []}
    points: List[Dict[str, Any]] = history.get("points", [])
    pt = {
        "date": stats_json["snapshot_date"],
        "recorded_at": stats_json["recorded_at"],
        **stats_json["totals"],
    }
    replaced = False
    for i, existing in enumerate(points):
        if existing.get("date") == pt["date"]:
            points[i] = pt
            replaced = True
            break
    if not replaced:
        points.append(pt)
    points.sort(key=lambda x: x["date"])
    history["points"] = points[-365:]
    return history


def _write_lf(path: Path, text: str) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def build_distribution_ledger(
    catalog: Dict[str, Any],
    platforms_cfg: Dict[str, Any],
    previous: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Per-release record of confirmed per-store presence on the canonical VOIDRIDE profiles.

    One row per unique release title that is live on at least one external store
    (Apple Music, Deezer, Spotify) or was already tracked in the previous ledger.
    Manual fields from a previous ledger (upc, notes, amazon_music status) are preserved.
    canonical_confirmed is true only when Apple Music and Spotify are both confirmed on
    their canonical profiles and Amazon Music is confirmed (once claimed).
    """
    prev_rows: Dict[str, Dict[str, Any]] = {}
    for row in (previous or {}).get("releases", []) or []:
        prev_rows[norm_key(row.get("title", ""))] = row
    saved_store_links = SavedStoreLinks(platforms_cfg, previous or {})

    split_ids = set(apple_split_profile_ids(platforms_cfg))
    split_collections: Dict[str, str] = {}
    for p in platforms_cfg.get("platforms", []):
        if p.get("id") == "apple_music":
            for sp in p.get("splitProfiles", []) or []:
                if str(sp.get("artistId")) in split_ids:
                    for cid in sp.get("collectionIds", []) or []:
                        split_collections[str(cid)] = str(sp["artistId"])
    amazon_cfg = next((p for p in platforms_cfg.get("platforms", []) if p.get("id") == "amazon_music"), {})
    amazon_claimed = bool(amazon_cfg.get("artistId"))
    verified_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    rows: Dict[str, Dict[str, Any]] = {}
    used_previous = set()
    for alb in catalog.get("albums", []):
        for t in alb.get("tracks", []):
            k = norm_key(t.get("title", ""))
            if not k or k in rows:
                continue
            prev = prev_rows.get(k) or saved_store_links.find(t)
            merged = dict(t)
            merged["links"] = dict(t.get("links") or {})
            merged["store_profiles"] = dict(t.get("store_profiles") or {})
            saved_store_links.apply(merged)
            links = merged["links"]
            profiles = merged["store_profiles"]
            if prev:
                prev_rows.pop(norm_key(prev.get("title", "")), None)
                used_previous.add(id(prev))
            live_any = any(links.get(x) for x in ("apple_music", "deezer", "spotify"))
            if not live_any and not prev:
                continue

            apple_artist = profiles.get("apple_music")
            if links.get("apple_music") and not apple_artist:
                # Catalog snapshots without store_profiles: identify split releases by Apple collection ID.
                for spl in split_collections:
                    if f"/{spl}/" in links["apple_music"] or f"id={spl}" in links["apple_music"]:
                        apple_artist = split_collections[spl]
                        break
            if links.get("apple_music"):
                if apple_artist in split_ids:
                    apple_status = "split_pending_merge"
                elif apple_artist in (None, "", APPLE_ARTIST_ID):
                    apple_status = "canonical"
                    apple_artist = apple_artist or APPLE_ARTIST_ID
                else:
                    apple_status = "non_canonical"
            else:
                apple_status = "not_linked"
            spotify_status = "canonical" if links.get("spotify") else "not_verified"
            deezer_status = "live" if links.get("deezer") else "not_linked"

            prev_amazon = ((prev.get("stores") or {}).get("amazon_music") or {})
            if prev_amazon.get("status") in ("canonical", "split", "non_canonical"):
                amazon = prev_amazon
            else:
                amazon = {
                    "artistId": amazon_cfg.get("artistId"),
                    "url": None,
                    "status": "pending_verification" if amazon_claimed else "unclaimed",
                }

            canonical_confirmed = (
                apple_status == "canonical"
                and spotify_status == "canonical"
                and (not amazon_claimed or amazon.get("status") == "canonical")
            )
            rows[k] = {
                "title": t.get("title"),
                "album": alb.get("title"),
                "album_slug": alb.get("slug"),
                "soundcloud_url": links.get("soundcloud"),
                "upc": prev.get("upc"),
                "isrc": t.get("isrc") or prev.get("isrc"),
                "release_date": t.get("release_date") or None,
                "stores": {
                    "soundcloud": {
                        "userId": SOUNDCLOUD_USER_ID,
                        "url": links.get("soundcloud"),
                        "status": "live" if links.get("soundcloud") else "not_linked",
                    },
                    "apple_music": {
                        "artistId": apple_artist if links.get("apple_music") else None,
                        "url": links.get("apple_music"),
                        "status": apple_status,
                    },
                    "spotify": {
                        "artistId": SPOTIFY_ARTIST_ID if links.get("spotify") else None,
                        "url": links.get("spotify"),
                        "status": spotify_status,
                    },
                    "deezer": {
                        "artistId": DEEZER_ARTIST_ID if links.get("deezer") else None,
                        "url": links.get("deezer"),
                        "status": deezer_status,
                    },
                    "amazon_music": amazon,
                },
                "canonical_confirmed": canonical_confirmed,
            }
            if prev.get("notes"):
                rows[k]["notes"] = prev["notes"]
            if prev.get("store_date"):
                rows[k]["store_date"] = prev["store_date"]
            if not live_any and prev.get("distribution_status"):
                rows[k]["distribution_status"] = prev["distribution_status"]
                for store in ("apple_music", "spotify", "deezer"):
                    if rows[k]["stores"][store]["status"] in ("not_linked", "not_verified"):
                        rows[k]["stores"][store]["status"] = "pending"

    # Keep saved releases even if an upstream snapshot temporarily omits them.
    for k, prev in prev_rows.items():
        if k not in rows and id(prev) not in used_previous:
            rows[k] = json.loads(json.dumps(prev))

    # Albums published on SoundCloud after ledger tracking began are processed releases even
    # before any store link is confirmed. Track them as pending, without inventing store links.
    tracking_since = str((previous or {}).get("tracking_since") or (previous or {}).get("generated_at") or "")[:10]
    if previous is not None and tracking_since:
        for alb in catalog.get("albums", []):
            album_date = str(alb.get("release_date") or "")[:10]
            if not album_date or album_date < tracking_since:
                continue
            for t in alb.get("tracks", []):
                k = norm_key(t.get("title", ""))
                if not k or k in rows:
                    continue
                links = t.get("links") or {}
                rows[k] = {
                    "title": t.get("title"),
                    "album": alb.get("title"),
                    "album_slug": alb.get("slug"),
                    "soundcloud_url": links.get("soundcloud"),
                    "upc": None,
                    "isrc": t.get("isrc") or None,
                    "release_date": t.get("release_date") or None,
                    "stores": {
                        "soundcloud": {
                            "userId": SOUNDCLOUD_USER_ID,
                            "url": links.get("soundcloud"),
                            "status": "live" if links.get("soundcloud") else "not_linked",
                        },
                        "apple_music": {"artistId": None, "url": None, "status": "pending"},
                        "spotify": {"artistId": None, "url": None, "status": "pending"},
                        "deezer": {"artistId": None, "url": None, "status": "pending"},
                        "amazon_music": {
                            "artistId": amazon_cfg.get("artistId"),
                            "url": None,
                            "status": "pending_verification" if amazon_claimed else "unclaimed",
                        },
                    },
                    "canonical_confirmed": False,
                    "distribution_status": "Published on SoundCloud; no store link confirmed yet",
                }

    releases = sorted(rows.values(), key=lambda r: (r.get("release_date") or "", r.get("title") or ""))
    summary = {
        "releases": len(releases),
        "apple_canonical": sum(1 for r in releases if r["stores"]["apple_music"]["status"] == "canonical"),
        "apple_split_pending_merge": sum(1 for r in releases if r["stores"]["apple_music"]["status"] == "split_pending_merge"),
        "spotify_canonical": sum(1 for r in releases if r["stores"]["spotify"]["status"] == "canonical"),
        "deezer_live": sum(1 for r in releases if r["stores"]["deezer"]["status"] == "live"),
        "canonical_confirmed": sum(1 for r in releases if r["canonical_confirmed"]),
    }
    if "pending_not_yet_live" in ((previous or {}).get("summary") or {}):
        summary["pending_not_yet_live"] = sum(
            1 for r in releases
            if not any((r.get("stores", {}).get(store) or {}).get("url") for store in ("apple_music", "spotify", "deezer"))
            and r.get("distribution_status")
        )
    ledger = {
        "schema_version": "1.0.0",
        "generated_at": verified_at,
        "description": (
            "VOIDRIDE per-release distribution ledger. Records where each processed release is confirmed "
            "on the canonical store profiles. Spotify links come only from data/spotify-links.json "
            "(verified on canonical artist 5TbtdWFW8NTWVX7JEVmDH3); 'not_verified' means no verified "
            "Spotify link is recorded yet, not that the release is absent from Spotify."
        ),
        "canonical_profiles": platforms_cfg.get("canonicalProfiles", {}),
        "summary": summary,
        "releases": releases,
    }
    if previous is not None and tracking_since:
        ledger["tracking_since"] = tracking_since
    return ledger


def _stable_ledger_text(ledger: Dict[str, Any]) -> str:
    comparable = {k: v for k, v in ledger.items() if k != "generated_at"}
    return json.dumps(comparable, sort_keys=True, ensure_ascii=False)


def keep_ledger_timestamp_if_unchanged(ledger: Dict[str, Any], previous: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    # Avoid timestamp-only ledger churn when a sync changes nothing in the ledger.
    if previous and previous.get("generated_at") and _stable_ledger_text(previous) == _stable_ledger_text(ledger):
        ledger["generated_at"] = previous["generated_at"]
    return ledger


def write_markdown_catalog(catalog: Dict[str, Any], stats: Dict[str, Any]) -> None:
    CATALOG_MD_DIR.mkdir(parents=True, exist_ok=True)
    albums_md_dir = CATALOG_MD_DIR / "albums"
    albums_md_dir.mkdir(parents=True, exist_ok=True)

    t = stats["totals"]
    lines = [
        "# VØIDRIDE — Complete Public Song Catalog",
        "",
        f"> Last synced: `{catalog['generated_at']}`  ",
        f"> Total Plays: **{t['plays']:,}** · Likes: **{t['likes']:,}** · Reposts: **{t['reposts']:,}** · Followers: **{t['followers']:,}** · Tracks: **{t['tracks']}** · Playlists: **{t['playlists']}**",
        "",
        "## Verified Streaming Platforms",
        "",
        "| Platform | Status | Link |",
        "| --- | --- | --- |",
    ]
    for p in catalog["platforms"]:
        link = f"[{p['name']}]({p['url']})" if p.get("url") else "*(Pending link)*"
        lines.append(f"| **{p['name']}** | `{p['status']}` | {link} |")

    lines.extend([
        "",
        "## Sponsorships (x402 v2 · Base USDC)",
        "",
        "- **Upcoming Album**: **$185 USDC** — custom concept, title phrase, branding, Hermes Telegram review gates, SoundCloud credit `made with partial support from: <Brand>`",
        "- **Previous Album**: **$65 USDC** — stacked brand credit `made with partial support from: <Brand>` on SoundCloud playlist, track descriptions, and portal badge wall",
        "",
        "## Albums & Playlists",
        "",
        "| Album | Status | Tracks | Plays | Likes | Released | Links |",
        "| --- | --- | ---: | ---: | ---: | --- | --- |",
    ])

    for alb in catalog["albums"]:
        sc_link = f"[SoundCloud]({alb['soundcloud_playlist_url']})" if alb.get("soundcloud_playlist_url") else "—"
        page_link = f"[Tracklist](albums/{alb['slug']}/README.md)"
        lines.append(
            f"| **{alb['title']}** | `{alb['status']}` | {alb['track_count']} | {alb['stats']['plays']:,} | {alb['stats']['likes']:,} | {alb['release_date'] or '—'} | {page_link} · {sc_link} |"
        )

        # Write album README
        ad = albums_md_dir / alb["slug"]
        ad.mkdir(parents=True, exist_ok=True)
        alines = [
            f"# {alb['title']}",
            "",
            f"- **Status**: `{alb['status']}`",
            f"- **Genre**: {alb['genre']}",
            f"- **Released**: {alb['release_date'] or '—'}",
            f"- **Plays**: **{alb['stats']['plays']:,}** · **Likes**: **{alb['stats']['likes']:,}**",
        ]
        if alb.get("soundcloud_playlist_url"):
            alines.append(f"- **SoundCloud Playlist**: {alb['soundcloud_playlist_url']}")
        if alb["sponsorship"]["sponsors"]:
            alines.append(f"- **made with partial support from:** {', '.join(alb['sponsorship']['sponsors'])}")
        else:
            alines.append("- **Sponsorship**: Open ($65 USDC via x402 v2 — credited as `made with partial support from: <Brand>`)")
        alines.extend([
            "",
            "| # | Track | Plays | Likes | BPM | Key | Links |",
            "| ---: | --- | ---: | ---: | ---: | --- | --- |",
        ])
        for tr in alb["tracks"]:
            lk = []
            if tr["links"].get("soundcloud"):
                lk.append(f"[SC]({tr['links']['soundcloud']})")
            if tr["links"].get("apple_music"):
                lk.append(f"[Apple]({tr['links']['apple_music']})")
            if tr["links"].get("deezer"):
                lk.append(f"[Deezer]({tr['links']['deezer']})")
            if tr["links"].get("spotify"):
                lk.append(f"[Spotify]({tr['links']['spotify']})")
            if tr["links"].get("r2_flac"):
                lk.append(f"[FLAC]({tr['links']['r2_flac']})")
            if tr["links"].get("r2_mp3"):
                lk.append(f"[MP3]({tr['links']['r2_mp3']})")
            alines.append(
                f"| {tr['track_number']:02d} | **{tr['title']}** | {tr['stats']['plays']:,} | {tr['stats']['likes']:,} | {tr['bpm'] or '—'} | {tr['key_signature'] or '—'} | {' · '.join(lk) or '—'} |"
            )
        _write_lf(ad / "README.md", "\n".join(alines) + "\n")

    _write_lf(CATALOG_MD_DIR / "README.md", "\n".join(lines) + "\n")

    # STATS.md leaderboard
    slines = [
        "# VØIDRIDE — Listen Stats & Leaderboard",
        "",
        f"Snapshot date: `{stats['snapshot_date']}` (`{stats['recorded_at']}`)",
        "",
        "## Totals (SoundCloud Live)",
        "",
        f"- **Plays**: **{t['plays']:,}**",
        f"- **Likes**: **{t['likes']:,}**",
        f"- **Reposts**: **{t['reposts']:,}**",
        f"- **Comments**: **{t['comments']:,}**",
        f"- **Downloads**: **{t['downloads']:,}**",
        f"- **Followers**: **{t['followers']:,}**",
        f"- **Tracks**: **{t['tracks']}** across **{t['playlists']}** playlists",
        "",
        "## Top 30 Tracks by Plays",
        "",
        "| Rank | Track | Album | Plays | Likes | Reposts | BPM | Link |",
        "| ---: | --- | --- | ---: | ---: | ---: | ---: | --- |",
    ]
    for i, tr in enumerate(stats["top_tracks"], 1):
        sc = f"[Listen]({tr['soundcloud_url']})" if tr.get("soundcloud_url") else "—"
        slines.append(
            f"| {i} | **{tr['title']}** | {tr['album_title']} | {tr['plays']:,} | {tr['likes']:,} | {tr['reposts']:,} | {tr['bpm'] or '—'} | {sc} |"
        )
    _write_lf(CATALOG_MD_DIR / "STATS.md", "\n".join(slines) + "\n")


def report_store_links(catalog: Dict[str, Any], dry_run: bool) -> None:
    tracks = catalog_tracks(catalog)
    counts = {
        store: sum(1 for t in tracks if (t.get("links") or {}).get(store))
        for store in ("spotify", "apple_music", "deezer")
    }
    print(
        f"[{'dry-run' if dry_run else 'links'}] spotify={counts['spotify']} "
        f"apple={counts['apple_music']} deezer={counts['deezer']}"
    )


def main():
    parser = argparse.ArgumentParser(description="Build VØIDRIDE public catalog, stats, and Markdown views.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--soundcloud-json", help="Path to SoundCloud export JSON")
    source.add_argument(
        "--restore-links",
        action="store_true",
        help="Offline: restore saved store links in the current catalog and Markdown pages",
    )
    parser.add_argument("--dry-run", action="store_true", help="Build and report links without writing repository files")
    parser.add_argument("--r2-catalog-json", default=None, help="Optional local path to Mcmusic voidride catalog.json")
    parser.add_argument("--apple-json", default=None, help="Optional local path to Apple Music lookup JSON")
    parser.add_argument("--deezer-json", default=None, help="Optional local path to Deezer albums JSON")
    parser.add_argument("--skip-r2-head", action="store_true", help="Skip HEAD verification of R2 URLs")
    args = parser.parse_args()

    if args.restore_links:
        read_json = lambda path: json.loads(path.read_text(encoding="utf-8"))
        catalog_path = DATA_DIR / "catalog.json"
        catalog = read_json(catalog_path)
        stats = read_json(DATA_DIR / "stats.json")
        platforms_cfg = read_json(DATA_DIR / "platforms.json")
        saved = SavedStoreLinks(platforms_cfg, load_distribution_ledger(), load_spotify_links())
        before = {
            id(t): dict(t.get("links") or {})
            for t in catalog_tracks(catalog)
        }
        tracks = catalog_tracks(catalog)
        for t in tracks:
            saved.apply(t)
        if "platforms" in platforms_cfg:
            catalog["platforms"] = platforms_cfg["platforms"]

        # Update only the coverage counts affected by restored links.
        unique = {}
        for t in tracks:
            key = t.get("soundcloud_id") or t.get("id")
            unique.setdefault(key, t)
        coverage = stats.setdefault("platform_coverage", {})
        for store in ("apple_music", "spotify", "deezer"):
            added = sum(
                1 for t in unique.values()
                if t["links"].get(store) and not before[id(t)].get(store)
            )
            if added:
                coverage[store] = coverage.get(store, 0) + added
        previous_ledger = load_distribution_ledger() or None
        ledger = build_distribution_ledger(catalog, platforms_cfg, previous_ledger)
        ledger = keep_ledger_timestamp_if_unchanged(ledger, previous_ledger)
        if not args.dry_run:
            _write_lf(catalog_path, json.dumps(catalog, indent=2, ensure_ascii=False) + "\n")
            _write_lf(DATA_DIR / "stats.json", json.dumps(stats, indent=2, ensure_ascii=False) + "\n")
            _write_lf(LEDGER_PATH, json.dumps(ledger, indent=2, ensure_ascii=False) + "\n")
            write_markdown_catalog(catalog, stats)
        report_store_links(catalog, args.dry_run)
        sakura = sum(1 for r in ledger.get("releases", []) if r.get("album") == "SAKURA STRIP")
        print(f"[ledger] releases={len(ledger.get('releases', []))} sakura_strip_rows={sakura}")
        return

    sc_data = json.loads(Path(args.soundcloud_json).read_text(encoding="utf-8"))
    r2_data = (
        json.loads(Path(args.r2_catalog_json).read_text(encoding="utf-8"))
        if args.r2_catalog_json
        else fetch_json(DEFAULT_R2_CATALOG_URL)
    )
    apple_raw = (
        json.loads(Path(args.apple_json).read_text(encoding="utf-8"))
        if args.apple_json
        else fetch_json(f"https://itunes.apple.com/lookup?id={APPLE_ARTIST_ID}&entity=song&limit=200")
    )
    deezer_raw = (
        json.loads(Path(args.deezer_json).read_text(encoding="utf-8"))
        if args.deezer_json
        else fetch_json(f"https://api.deezer.com/artist/{DEEZER_ARTIST_ID}/albums?limit=100")
    )
    platforms_cfg = json.loads((DATA_DIR / "platforms.json").read_text(encoding="utf-8"))
    apple_split_raws: Dict[str, Optional[Dict[str, Any]]] = {}
    for split_id in apple_split_profile_ids(platforms_cfg):
        apple_split_raws[split_id] = fetch_json(
            f"https://itunes.apple.com/lookup?id={split_id}&entity=song&limit=200"
        )
    spotify_links = load_spotify_links()

    catalog, stats = build_catalog(
        sc_data=sc_data,
        r2_data=r2_data,
        apple_raw=apple_raw,
        deezer_raw=deezer_raw,
        platforms_cfg=platforms_cfg,
        check_r2=not args.skip_r2_head,
        apple_split_raws=apple_split_raws,
        spotify_links=spotify_links,
    )
    previous_ledger = (
        json.loads(LEDGER_PATH.read_text(encoding="utf-8")) if LEDGER_PATH.is_file() else None
    )
    ledger = build_distribution_ledger(catalog, platforms_cfg, previous_ledger)
    ledger = keep_ledger_timestamp_if_unchanged(ledger, previous_ledger)
    if args.dry_run:
        report_store_links(catalog, True)
        return
    history = update_history(stats)

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    _write_lf(DATA_DIR / "catalog.json", json.dumps(catalog, indent=2, ensure_ascii=False) + "\n")
    _write_lf(DATA_DIR / "stats.json", json.dumps(stats, indent=2, ensure_ascii=False) + "\n")
    _write_lf(DATA_DIR / "stats_history.json", json.dumps(history, indent=2, ensure_ascii=False) + "\n")
    _write_lf(LEDGER_PATH, json.dumps(ledger, indent=2, ensure_ascii=False) + "\n")
    write_markdown_catalog(catalog, stats)

    print(
        f"[done] albums={catalog['counts']['albums']} tracks={catalog['counts']['tracks']} "
        f"plays={stats['totals']['plays']} likes={stats['totals']['likes']} "
        f"r2_mp3={stats['platform_coverage']['r2_mp3']} apple={stats['platform_coverage']['apple_music']} "
        f"deezer={stats['platform_coverage']['deezer']} spotify={stats['platform_coverage'].get('spotify', 0)} "
        f"playable={stats['platform_coverage']['playable_any']}"
    )


if __name__ == "__main__":
    main()
