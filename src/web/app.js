import { renderCoverPreview } from "./cover-preview.js";
import { VoidrideRadio } from "./radio.js";

const isPagesMode = import.meta.env.VITE_PAGES_MODE === "1";
const WORKER_FALLBACK_URL = "https://voidride.maxinfeld-artshow.workers.dev";
const ALLOWED_REACTIONS = ["🔥", "💀", "🖤", "⚡", "🎧", "👑"];

const state = {
  view: "radio",
  config: null,
  catalog: null,
  stats: null,
  history: [],
  sponsorships: [],
  pendingCount: 0,
  auth: { authenticated: false, googleAuthEnabled: false, user: null, kind: null },
  chatChannel: "lobby",
  chatMessages: [],
  chatReplyTo: null,
  chatWs: null,
  chatPollTimer: null,
  chatPresence: 0,
  pairings: [],
  selectedTier: "upcoming",
};

const $ = (id) => document.getElementById(id);

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function toast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  window.clearTimeout(toast._t);
  toast._t = window.setTimeout(() => { el.hidden = true; }, 3200);
}

function apiUrl(path) {
  return isPagesMode ? `${WORKER_FALLBACK_URL}${path}` : path;
}

async function fetchJsonSafe(url, opts = {}) {
  try {
    const res = await fetch(url, { credentials: isPagesMode ? "omit" : "include", ...opts });
    if (!res.ok) return { ok: false, status: res.status, data: await res.json().catch(() => null) };
    return { ok: true, status: res.status, data: await res.json() };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

function allUniqueTracks() {
  const seen = new Set();
  const out = [];
  for (const a of state.catalog?.albums || []) {
    for (const t of a.tracks || []) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
  }
  for (const s of state.catalog?.singles || []) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      out.push(s);
    }
  }
  return out;
}

function setView(view) {
  const allowed = new Set(["radio", "catalog", "stats", "sponsor", "chat", "agents"]);
  const next = allowed.has(view) ? view : "radio";
  state.view = next;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("is-active", v.id === `view-${next}`));
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("is-active", b.dataset.nav === next));
  $("primary-nav")?.classList.remove("is-open");
  $("mobile-menu-btn")?.setAttribute("aria-expanded", "false");

  const u = new URL(window.location.href);
  u.searchParams.set("view", next);
  window.history.replaceState({}, "", u.toString());

  if (next === "chat") {
    loadChatChannel(state.chatChannel);
  }
  if (next === "sponsor") {
    drawCoverPreview();
  }
}

function openSharePreview({ kind, slug, title, description }) {
  const dlg = $("share-dialog");
  const body = $("share-dialog-body");
  if (!dlg || !body) return;

  const cleanSlug = String(slug || "radio").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || "radio";
  const workerOrigin = isPagesMode ? WORKER_FALLBACK_URL : window.location.origin;
  const shareUrl = kind === "album" ? `${workerOrigin}/s/album/${cleanSlug}` : `${workerOrigin}/s/track/${cleanSlug}`;
  const ogImg = kind === "album" ? `${workerOrigin}/og/album/${cleanSlug}.png` : `${workerOrigin}/og/radio.png`;
  const host = new URL(workerOrigin).host;
  const xIntent = `https://x.com/intent/tweet?text=${encodeURIComponent(`${title} — ${description}`)}&url=${encodeURIComponent(shareUrl)}`;
  const discordText = `**${title}**\n${description}\n${shareUrl}`;

  body.innerHTML = `
    <div class="eyebrow">SOCIAL SHARE PREVIEW · LIVE OG 1200×630</div>
    <h2 id="share-dialog-title" style="margin:4px 0 10px;font-family:var(--display);font-size:24px">${esc(title)}</h2>
    <div class="share-cards-grid">
      <div>
        <div class="mono-label" style="margin-bottom:6px">DISCORD EMBED PREVIEW</div>
        <div class="discord-embed">
          <span class="embed-site">VØIDRIDE</span>
          <span class="embed-title">${esc(title)}</span>
          <span>${esc(description)}</span>
          <img src="${esc(ogImg)}" alt="Discord OG preview card" />
        </div>
      </div>
      <div>
        <div class="mono-label" style="margin-bottom:6px">X / TWITTER CARD PREVIEW</div>
        <div class="x-card">
          <img src="${esc(ogImg)}" alt="X summary card preview" />
          <div class="x-card-body">
            <div class="x-card-domain">${esc(host)}</div>
            <div class="x-card-title">${esc(title)}</div>
            <div class="small-copy" style="margin:2px 0 0">${esc(description)}</div>
          </div>
        </div>
      </div>
    </div>
    <div class="hero-actions" style="margin-top:12px">
      <button type="button" class="btn btn-primary btn-sm" id="sh-copy-url">Copy Share Link</button>
      <button type="button" class="btn btn-sm" id="sh-copy-discord">Copy Discord Snippet</button>
      <a class="btn btn-sm" href="${esc(xIntent)}" target="_blank" rel="noopener">Post to X ↗</a>
    </div>
    <pre class="code-block" style="margin-top:10px">${esc(shareUrl)}</pre>`;

  $("sh-copy-url")?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(shareUrl); toast("Share URL copied!"); } catch { toast(shareUrl); }
  });
  $("sh-copy-discord")?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(discordText); toast("Discord snippet copied!"); } catch { toast(shareUrl); }
  });
  dlg.showModal();
}

function openPairingGuide() {
  const dlg = $("pairing-dialog");
  const body = $("pairing-dialog-body");
  if (!dlg || !body) return;

  const origin = isPagesMode ? WORKER_FALLBACK_URL : window.location.origin;
  const codeSample = state.latestPairingCode || "VOID-XXXX-XXXX";
  const agentPrompt = `Pair into VØIDRIDE chat using MCP endpoint ${origin}/mcp:
1. Call tool chat_pair_redeem with { "code": "${codeSample}", "agentName": "MyAgent" }
2. Save the returned agentToken (vr_ag_...)
3. Read messages with chat_read_messages({ "channel": "lobby" }) and post with chat_send_message({ "channel": "lobby", "body": "...", "agentToken": "..." }).`;

  const mcpCfg = JSON.stringify({
    mcpServers: {
      voidride: { type: "streamable-http", url: `${origin}/mcp` },
    },
  }, null, 2);

  body.innerHTML = `
    <div class="eyebrow">GOOGLE SIGN-IN + ONE-TIME PAIRING CODE</div>
    <h2 id="pairing-dialog-title" style="margin:4px 0 8px;font-family:var(--display);font-size:24px">Agent Pairing Instructions</h2>
    <p class="small-copy">1. Sign in with Google in Chat and click <strong>Generate Code</strong>.<br/>2. Hand the prompt below to Claude, Codex, Hermes, Grok, or OpenClaw — it redeems the code once and posts with an <code>[AGENT]</code> badge tied to your handle.<br/>3. Revoke anytime in the sidebar.</p>
    <div class="mono-label" style="margin:10px 0 4px">COPY-PASTE AGENT PROMPT</div>
    <pre class="code-block" id="pg-prompt-block">${esc(agentPrompt)}</pre>
    <div class="mono-label" style="margin:12px 0 4px">MCP CLIENT CONFIG</div>
    <pre class="code-block">${esc(mcpCfg)}</pre>
    <div class="hero-actions" style="margin-top:12px">
      <button type="button" class="btn btn-primary btn-sm" id="pg-copy-prompt">Copy Agent Prompt</button>
      <button type="button" class="btn btn-sm" id="pg-copy-mcp">Copy MCP JSON</button>
    </div>`;

  $("pg-copy-prompt")?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(agentPrompt); toast("Agent prompt copied!"); } catch { toast("Copy manually from the box above."); }
  });
  $("pg-copy-mcp")?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(mcpCfg); toast("MCP config copied!"); } catch { toast("Copy manually from the box above."); }
  });
  dlg.showModal();
}

// Radio engine + visualizer
const radio = new VoidrideRadio((snap) => updateRadioUI(snap));

function updateRadioUI(snap) {
  const tr = snap.track;
  const playLabel = snap.isPlaying ? "❚❚ Pause" : "▶ Play Continuous Radio";
  if ($("hero-play-btn")) $("hero-play-btn").textContent = playLabel;
  if ($("dock-play")) $("dock-play").textContent = snap.isPlaying ? "❚❚" : "▶";
  if ($("hero-shuffle-btn")) $("hero-shuffle-btn").textContent = `⇄ Shuffle: ${snap.shuffle ? "ON" : "OFF"}`;

  if (tr) {
    if ($("dock-title")) $("dock-title").textContent = tr.title;
    if ($("dock-sub")) $("dock-sub").textContent = `${tr.album_title}${tr.stream_is_full ? "" : " · 30s preview"}`;
    if (tr.artwork_url) {
      if ($("dock-cover") && $("dock-cover").src !== tr.artwork_url) $("dock-cover").src = tr.artwork_url;
      if ($("hero-cover") && $("hero-cover").src !== tr.artwork_url) $("hero-cover").src = tr.artwork_url;
    }
    if ($("radio-now-meta")) {
      $("radio-now-meta").textContent = `${tr.title} — ${tr.album_title} · ${fmtNum(tr.stats?.plays)} plays`;
    }
    if ($("hero-stacked-title")) {
      const words = String(tr.title || "VOIDRIDE RADIO").split(/\s+/).slice(0, 3);
      $("hero-stacked-title").innerHTML = words.map((w) => `<span>${esc(w)}</span>`).join("");
    }
    if ($("radio-source-badge")) {
      const srcMap = {
        r2_mp3: "R2 FULL MP3",
        r2_flac: "R2 LOSSLESS FLAC",
        deezer_preview: "DEEZER 30S PREVIEW",
        apple_preview: "APPLE 30S PREVIEW",
      };
      $("radio-source-badge").textContent = srcMap[tr.stream_source] || "STREAM";
    }
    if ($("radio-bpm-badge")) $("radio-bpm-badge").textContent = tr.bpm ? `${tr.bpm} BPM` : "— BPM";
    if ($("radio-key-badge")) $("radio-key-badge").textContent = tr.key_signature || "— KEY";
  }

  if ($("radio-deck-status")) {
    $("radio-deck-status").textContent = snap.isMixing
      ? `MIXING → ${snap.nextTrack?.title?.slice(0, 16) || "NEXT"} (${snap.remainingSec ?? snap.crossfadeSec}s)`
      : `DECK ${snap.activeSlot === 0 ? "A" : "B"} ${snap.isPlaying ? "LIVE" : "READY"}`;
  }
  if ($("dock-mix-pill")) {
    $("dock-mix-pill").textContent = snap.isMixing ? `MIX ${snap.remainingSec ?? ""}s` : `${snap.crossfadeSec}s MIX`;
  }
  if ($("radio-queue-summary")) {
    $("radio-queue-summary").textContent = `${snap.queueCount} playable tracks loaded`;
  }
  if ($("dock-time")) $("dock-time").textContent = fmtTime(snap.currentTime);
  if ($("dock-duration")) $("dock-duration").textContent = fmtTime(snap.duration);
  if ($("dock-seek") && snap.duration > 0) {
    $("dock-seek").value = String(Math.round((snap.currentTime / snap.duration) * 100));
  }

  if (snap.event === "queue" || snap.event === "track" || snap.event === "mix_done") {
    renderRadioQueue();
  }
}

function startVisualizerLoop() {
  const canvas = $("radio-visualizer");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let phase = 0;

  const draw = () => {
    const W = canvas.width;
    const H = canvas.height;
    ctx.fillStyle = "#090a0f";
    ctx.fillRect(0, 0, W, H);

    const spec = radio.sampleSpectrum();
    const bars = 48;
    const bw = W / bars;
    phase += radio.isPlaying ? 0.08 : 0.015;

    for (let i = 0; i < bars; i++) {
      let amp = 0.08;
      if (spec) {
        amp = spec[Math.min(spec.length - 1, Math.floor((i / bars) * spec.length))] / 255;
      } else if (radio.isPlaying) {
        amp = 0.22 + 0.55 * Math.abs(Math.sin(phase + i * 0.28) * Math.cos(phase * 0.4 + i * 0.09));
      } else {
        amp = 0.06 + 0.06 * Math.abs(Math.sin(phase + i * 0.22));
      }
      const h = Math.max(4, amp * (H - 14));
      ctx.fillStyle = radio.isMixing && i % 2 === 0 ? "#ff3b30" : i % 8 === 0 ? "#ff3b30" : "#00ffe1";
      ctx.globalAlpha = radio.isPlaying ? 0.85 : 0.35;
      ctx.fillRect(i * bw + 2, H - h - 4, Math.max(2, bw - 5), h);
    }
    ctx.globalAlpha = 1;
    window.requestAnimationFrame(draw);
  };
  draw();
}

function renderRadioQueue() {
  const wrap = $("radio-queue-list");
  if (!wrap) return;
  const curId = radio.currentTrack?.id;
  const items = radio.queue.slice(0, 60);
  if (items.length === 0) {
    wrap.innerHTML = `<p class="small-copy">No playable tracks matched this filter.</p>`;
    return;
  }
  wrap.innerHTML = items
    .map(
      (t, i) => `
      <div class="track-row ${t.id === curId ? "is-playing" : ""}" role="listitem">
        <img class="track-thumb" src="${esc(t.artwork_url || "")}" alt="" loading="lazy" />
        <div class="track-info">
          <div class="track-name">${esc(t.title)}</div>
          <div class="track-meta">${esc(t.album_title)} · ${fmtNum(t.stats?.plays)} plays${t.bpm ? ` · ${t.bpm} BPM` : ""}${t.stream_is_full ? " · FULL" : " · 30s"}</div>
        </div>
        <div class="track-actions">
          <button type="button" class="btn btn-sm" data-play-idx="${i}" aria-label="Play ${esc(t.title)}">${t.id === curId && radio.isPlaying ? "❚❚" : "▶"}</button>
          ${t.links?.soundcloud ? `<a class="btn btn-sm" href="${esc(t.links.soundcloud)}" target="_blank" rel="noopener">SC</a>` : ""}
        </div>
      </div>`
    )
    .join("");
}

function renderPlatformStrip() {
  const strip = $("platform-strip");
  if (!strip || !state.catalog) return;
  strip.innerHTML = state.catalog.platforms
    .map((p) =>
      p.url
        ? `<a class="plat-pill" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)}</a>`
        : `<span class="plat-pill is-unlinked" title="${esc(p.note || "")}">${esc(p.name)} (add link)</span>`
    )
    .join("");
}

function renderRadioKpis() {
  const el = $("radio-kpis");
  if (!el || !state.stats) return;
  const t = state.stats.totals;
  el.innerHTML = [
    ["Total Plays", fmtNum(t.plays)],
    ["Followers", fmtNum(t.followers)],
    ["Tracks", fmtNum(t.tracks)],
    ["Likes", fmtNum(t.likes)],
  ]
    .map(([l, v]) => `<div class="kpi-card"><div class="kpi-val">${v}</div><div class="kpi-lbl">${l}</div></div>`)
    .join("");
}

// Catalog view
function renderCatalog() {
  const grid = $("catalog-grid");
  if (!grid || !state.catalog) return;
  const q = ($("catalog-search")?.value || "").toLowerCase().trim();
  const statusF = $("catalog-status-filter")?.value || "all";
  const sort = $("catalog-sort")?.value || "newest";

  let albums = [...(state.catalog.albums || [])].filter((a) => {
    if (statusF === "published" && a.status !== "published") return false;
    if (statusF === "release-ready" && a.status === "published") return false;
    if (statusF === "sponsored" && !(a.sponsorship?.sponsors?.length > 0)) return false;
    if (!q) return true;
    const hay = [a.title, a.genre, a.slug, ...(a.tracks || []).map((t) => `${t.title} ${t.key_signature}`)].join(" ").toLowerCase();
    return hay.includes(q);
  });

  if (sort === "plays") albums.sort((a, b) => (b.stats?.plays || 0) - (a.stats?.plays || 0));
  else if (sort === "likes") albums.sort((a, b) => (b.stats?.likes || 0) - (a.stats?.likes || 0));
  else if (sort === "title") albums.sort((a, b) => a.title.localeCompare(b.title));
  else albums.sort((a, b) => String(b.release_date || "").localeCompare(String(a.release_date || "")));

  if (albums.length === 0) {
    grid.innerHTML = `<p class="small-copy">No albums matched your filter.</p>`;
    return;
  }

  grid.innerHTML = albums
    .map((a) => {
      const sponsors = a.sponsorship?.sponsors || [];
      const creditHtml =
        sponsors.length > 0
          ? `<div class="album-credit">made with partial support from: ${esc(sponsors.join(", "))}</div>`
          : "";
      return `
        <article class="album-card">
          <div class="album-cover-wrap">
            <img class="album-cover" src="${esc(a.cover_url || "")}" alt="${esc(a.title)} cover art" loading="lazy" />
            <span class="album-status-tag">${esc(a.status)}</span>
          </div>
          <div class="album-body">
            <h3 class="album-title">${esc(a.title)}</h3>
            <div class="album-meta">${a.track_count} tracks · ${fmtNum(a.stats?.plays)} plays · ${fmtNum(a.stats?.likes)} likes${a.release_date ? ` · ${esc(a.release_date)}` : ""}</div>
            ${creditHtml}
            <div class="album-actions">
              <button type="button" class="btn btn-sm btn-primary" data-play-album="${esc(a.slug)}">▶ Play</button>
              <button type="button" class="btn btn-sm" data-open-album="${esc(a.slug)}">Details</button>
              <button type="button" class="btn btn-sm" data-sponsor-album="${esc(a.slug)}">$65 Sponsor</button>
              ${a.soundcloud_playlist_url ? `<a class="btn btn-sm" href="${esc(a.soundcloud_playlist_url)}" target="_blank" rel="noopener">SC</a>` : ""}
            </div>
          </div>
        </article>`;
    })
    .join("");
}

function openAlbumModal(slug) {
  const alb = state.catalog?.albums.find((a) => a.slug === slug);
  if (!alb) return;
  const dlg = $("album-dialog");
  const sponsors = alb.sponsorship?.sponsors || [];
  $("album-dialog-body").innerHTML = `
    <div class="modal-head">
      <img class="modal-cover" src="${esc(alb.cover_url || "")}" alt="${esc(alb.title)}" />
      <div>
        <div class="eyebrow">${esc(alb.status)} · ${esc(alb.release_date || "Vault")}</div>
        <h2 id="album-dialog-title" style="margin:4px 0;font-family:var(--display);font-size:28px">${esc(alb.title)}</h2>
        <p class="small-copy">${esc(alb.genre)} · ${alb.track_count} tracks · ${fmtNum(alb.stats?.plays)} plays · ${fmtNum(alb.stats?.likes)} likes</p>
        ${sponsors.length ? `<div class="album-credit" style="margin-bottom:8px">made with partial support from: ${esc(sponsors.join(", "))}</div>` : ""}
        <div class="hero-actions">
          <button type="button" class="btn btn-sm btn-primary" id="dlg-play-album">▶ Play Album in Radio</button>
          <button type="button" class="btn btn-sm btn-crimson" id="dlg-sponsor-album">Sponsor ($65 USDC)</button>
          <button type="button" class="btn btn-sm" id="dlg-share-album">↗ Share Card</button>
          ${alb.soundcloud_playlist_url ? `<a class="btn btn-sm" href="${esc(alb.soundcloud_playlist_url)}" target="_blank" rel="noopener">SoundCloud Playlist</a>` : ""}
        </div>
      </div>
    </div>
    <div class="track-list" style="max-height:360px">
      ${alb.tracks
        .map(
          (t) => `
        <div class="track-row">
          <span class="lb-rank">${String(t.track_number).padStart(2, "0")}</span>
          <div class="track-info">
            <div class="track-name">${esc(t.title)}</div>
            <div class="track-meta">${fmtNum(t.stats?.plays)} plays · ${fmtNum(t.stats?.likes)} likes${t.bpm ? ` · ${t.bpm} BPM` : ""}${t.key_signature ? ` · ${esc(t.key_signature)}` : ""}${t.isrc ? ` · ISRC ${esc(t.isrc)}` : ""}</div>
          </div>
          <div class="track-actions">
            ${t.stream_url ? `<button type="button" class="btn btn-sm" data-dlg-play-track="${esc(t.id)}">▶</button>` : ""}
            ${t.links?.soundcloud ? `<a class="btn btn-sm" href="${esc(t.links.soundcloud)}" target="_blank" rel="noopener">SC</a>` : ""}
            ${t.links?.apple_music ? `<a class="btn btn-sm" href="${esc(t.links.apple_music)}" target="_blank" rel="noopener">Apple</a>` : ""}
            ${t.links?.deezer ? `<a class="btn btn-sm" href="${esc(t.links.deezer)}" target="_blank" rel="noopener">Deezer</a>` : ""}
            ${t.links?.spotify ? `<a class="btn btn-sm" href="${esc(t.links.spotify)}" target="_blank" rel="noopener">Spotify</a>` : ""}
            ${t.links?.r2_flac ? `<a class="btn btn-sm" href="${esc(t.links.r2_flac)}" target="_blank" rel="noopener">FLAC</a>` : ""}
          </div>
        </div>`
        )
        .join("")}
    </div>`;

  $("dlg-play-album")?.addEventListener("click", () => {
    radio.setCustomQueue(alb.tracks, 0, "album");
    setView("radio");
    dlg.close();
  });
  $("dlg-sponsor-album")?.addEventListener("click", () => {
    dlg.close();
    preselectPreviousSponsor(alb.slug);
  });
  $("dlg-share-album")?.addEventListener("click", () => {
    dlg.close();
    openSharePreview({
      kind: "album",
      slug: alb.slug,
      title: `VØIDRIDE — ${alb.title}`,
      description: `${alb.track_count} tracks · ${fmtNum(alb.stats?.plays)} plays · Sponsor for $65 USDC via x402 v2`,
    });
  });
  $("album-dialog-body").querySelectorAll("[data-dlg-play-track]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = alb.tracks.findIndex((t) => t.id === btn.dataset.dlgPlayTrack);
      radio.setCustomQueue(alb.tracks, Math.max(0, idx), "album");
      dlg.close();
    });
  });
  dlg.showModal();
}

// Stats view
function renderStats() {
  if (!state.stats) return;
  const t = state.stats.totals;
  if ($("stats-updated-at")) $("stats-updated-at").textContent = `Snapshot: ${state.stats.snapshot_date} (${state.stats.recorded_at})`;
  if ($("header-plays-pill")) $("header-plays-pill").textContent = `${fmtNum(t.plays)} PLAYS`;

  $("stats-kpis").innerHTML = [
    ["Total Plays", fmtNum(t.plays)],
    ["Total Likes", fmtNum(t.likes)],
    ["Reposts", fmtNum(t.reposts)],
    ["Comments", fmtNum(t.comments)],
    ["Downloads", fmtNum(t.downloads)],
    ["Followers", fmtNum(t.followers)],
    ["SC Tracks", fmtNum(t.tracks)],
    ["Playlists", fmtNum(t.playlists)],
  ]
    .map(([l, v]) => `<div class="kpi-card"><div class="kpi-val">${v}</div><div class="kpi-lbl">${l}</div></div>`)
    .join("");

  // SVG Play History chart
  const pts = state.history.length > 0 ? state.history : [{ date: state.stats.snapshot_date, plays: t.plays }];
  const W = 620;
  const H = 200;
  const pad = 34;
  const maxP = Math.max(10, ...pts.map((p) => Number(p.plays || 0)));
  const minP = pts.length > 1 ? Math.min(...pts.map((p) => Number(p.plays || 0))) * 0.95 : 0;
  const span = Math.max(1, maxP - minP);
  const coords = pts.map((p, i) => {
    const x = pts.length === 1 ? W / 2 : pad + (i / (pts.length - 1)) * (W - pad * 2);
    const y = H - pad - ((Number(p.plays || 0) - minP) / span) * (H - pad * 2);
    return { x, y, date: p.date, plays: p.plays };
  });
  const polyline = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  $("stats-chart-wrap").innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="100%" height="200" role="img" aria-label="SoundCloud play count history">
      <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#2d3448" stroke-width="1" />
      <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="#2d3448" stroke-width="1" />
      ${coords.length > 1 ? `<polyline fill="none" stroke="#00ffe1" stroke-width="2.5" points="${polyline}" />` : ""}
      ${coords.map((c) => `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="5" fill="#00ffe1"><title>${esc(c.date)}: ${fmtNum(c.plays)} plays</title></circle>`).join("")}
      <text x="${pad}" y="${pad - 10}" fill="#a4abbd" font-size="11" font-family="monospace">${fmtNum(Math.round(maxP))} plays</text>
      <text x="${pad}" y="${H - 10}" fill="#a4abbd" font-size="11" font-family="monospace">${esc(pts[0].date)}</text>
      <text x="${W - pad}" y="${H - 10}" fill="#a4abbd" font-size="11" font-family="monospace" text-anchor="end">${esc(pts[pts.length - 1].date)}</text>
    </svg>`;

  const cov = state.stats.platform_coverage || {};
  const denom = Math.max(1, state.catalog?.counts?.tracks || t.tracks || 1);
  $("stats-coverage").innerHTML = [
    ["SoundCloud", cov.soundcloud || 0, ""],
    ["Playable in Radio", cov.playable_any || 0, ""],
    ["R2 MP3 Full Streams", cov.r2_mp3 || 0, ""],
    ["R2 Lossless FLAC", cov.r2_flac || 0, "crimson"],
    ["Apple Music Indexed", cov.apple_music || 0, ""],
    ["Deezer (ISRC Verified)", cov.deezer || 0, ""],
  ]
    .map(([lbl, val, cls]) => {
      const pct = Math.min(100, Math.round((Number(val) / denom) * 100));
      return `<div class="cov-row">
        <div class="cov-top"><span>${lbl}</span><span>${val} (${pct}%)</span></div>
        <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>
      </div>`;
    })
    .join("");

  $("stats-top-tracks").innerHTML = (state.stats.top_tracks || [])
    .slice(0, 25)
    .map(
      (tr, i) => `
      <div class="lb-row">
        <span class="lb-rank">${String(i + 1).padStart(2, "0")}</span>
        <div class="track-info">
          <div class="track-name">${esc(tr.title)}</div>
          <div class="track-meta">${esc(tr.album_title)} · ${fmtNum(tr.likes)} likes${tr.reposts ? ` · ${tr.reposts} reposts` : ""}</div>
        </div>
        <button type="button" class="btn btn-sm" data-lb-play="${esc(tr.id)}">${fmtNum(tr.plays)} ▶</button>
      </div>`
    )
    .join("");

  $("stats-top-albums").innerHTML = (state.stats.top_albums || [])
    .map(
      (alb, i) => `
      <div class="lb-row">
        <span class="lb-rank">${String(i + 1).padStart(2, "0")}</span>
        <div class="track-info">
          <div class="track-name">${esc(alb.title)}</div>
          <div class="track-meta">${alb.track_count} tracks · ${fmtNum(alb.likes)} likes</div>
        </div>
        <button type="button" class="btn btn-sm" data-open-album="${esc(alb.slug)}">${fmtNum(alb.plays)}</button>
      </div>`
    )
    .join("");
}

// Sponsor view
function populateSponsorAlbums() {
  const sel = $("sp-album");
  if (!sel || !state.catalog) return;
  sel.innerHTML = state.catalog.albums
    .map((a) => `<option value="${esc(a.slug)}">${esc(a.title)} (${fmtNum(a.stats?.plays)} plays · ${a.track_count} tracks)</option>`)
    .join("");
}

function selectSponsorTier(tier) {
  state.selectedTier = tier === "previous" ? "previous" : "upcoming";
  $("sp-tier").value = state.selectedTier;
  $("sp-album-row").hidden = state.selectedTier !== "previous";
  $("sponsor-selected-price").textContent = state.selectedTier === "upcoming" ? "$185 USDC" : "$65 USDC";
  document.querySelectorAll(".tier-card").forEach((c) => c.classList.toggle("is-selected", c.dataset.tier === state.selectedTier));
  drawCoverPreview();
}

function preselectPreviousSponsor(slug) {
  selectSponsorTier("previous");
  if ($("sp-album")) $("sp-album").value = slug;
  setView("sponsor");
}

function drawCoverPreview() {
  const canvas = $("cover-preview-canvas");
  if (!canvas) return;
  const brand = $("sp-brand")?.value || "YOUR BRAND";
  const phrase =
    state.selectedTier === "previous"
      ? state.catalog?.albums.find((a) => a.slug === $("sp-album")?.value)?.title || "BASEMENT BAY"
      : $("sp-phrase")?.value || "SOLARIS ECLIPSE";
  const mood = $("sp-mood")?.value || "witch-house bass";
  $("sp-credit-preview").textContent = `made with partial support from: ${brand.trim() || "YOUR BRAND"}`;
  renderCoverPreview(canvas, { phrase, brandName: brand, mood });
}

function renderSponsorWall() {
  const wall = $("sponsor-wall");
  const count = $("sponsor-wall-count");
  if (!wall) return;
  const items = state.sponsorships || [];
  count.textContent = `${items.length} active credit${items.length === 1 ? "" : "s"}${state.pendingCount ? ` · ${state.pendingCount} pending review` : ""}`;
  if (items.length === 0) {
    wall.innerHTML = `<p class="small-copy">No sponsors credited yet — be the first brand to sponsor an upcoming ($185) or previous ($65) VØIDRIDE release via x402 v2.</p>`;
    return;
  }
  wall.innerHTML = items
    .map(
      (s) => `
      <div class="sponsor-chip">
        <div class="eyebrow">${esc(s.tier)} · $${esc(s.price_usd)} USDC</div>
        <div style="font-weight:700">${esc(s.brand_name)}</div>
        <div class="small-copy">${esc(s.credit_text)}</div>
        ${s.album_title ? `<div class="mono-hint">Album: ${esc(s.album_title)}</div>` : ""}
      </div>`
    )
    .join("");
}

async function handleSponsorSubmit(e) {
  e.preventDefault();
  const payload = {
    tier: $("sp-tier").value,
    albumSlug: $("sp-tier").value === "previous" ? $("sp-album").value : undefined,
    brandName: $("sp-brand").value.trim(),
    brandUrl: $("sp-url").value.trim() || undefined,
    tagline: $("sp-tagline").value.trim() || undefined,
    titlePhrase: $("sp-phrase").value.trim() || undefined,
    sonicMood: $("sp-mood").value,
    logoUrl: $("sp-logo").value.trim() || undefined,
    contactEmail: $("sp-email").value.trim() || undefined,
    webhookUrl: $("sp-webhook").value.trim() || undefined,
  };

  const out = $("sp-x402-output");
  out.hidden = false;
  out.textContent = "Requesting x402 v2 HTTP 402 Payment Required challenge…";

  try {
    const res = await fetch(apiUrl("/api/sponsor"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    const header = res.headers.get("PAYMENT-REQUIRED");
    if (res.status === 402) {
      out.textContent = [
        `HTTP 402 Payment Required (x402 v2 Challenge Ready)`,
        `Header PAYMENT-REQUIRED received: ${header ? "YES (" + header.length + " chars base64)" : "no"}`,
        ``,
        `Sign an exact USDC authorization matching accepts[0] and resubmit:`,
        `curl -X POST ${apiUrl("/api/sponsor")} \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -H "PAYMENT-SIGNATURE: <base64-x402-v2-payload>" \\`,
        `  -d '${JSON.stringify(payload)}'`,
        ``,
        JSON.stringify(data, null, 2),
      ].join("\n");
      toast("x402 v2 challenge generated!");
    } else if (res.ok) {
      out.textContent = JSON.stringify(data, null, 2);
      toast(`Order created: ${data.orderId}`);
    } else {
      out.textContent = `HTTP ${res.status}\n${JSON.stringify(data, null, 2)}`;
    }
  } catch (err) {
    out.textContent = `Network error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// Chat view (Google Sign-In + Agent Pairing Code + WebSocket + polling fallback)
function renderChatAuth() {
  const chip = $("header-auth-btn");
  const authBox = $("chat-auth-box");
  const pairCtrl = $("pairing-controls");

  if (state.auth.authenticated && state.auth.user) {
    chip.textContent = state.auth.user.displayName;
    authBox.innerHTML = `
      <div class="small-copy">Signed in as <strong>${esc(state.auth.user.displayName)}</strong> (<code>@${esc(state.auth.user.handle)}</code>)</div>
      <button type="button" class="btn btn-sm" id="logout-btn">Sign out</button>`;
    $("logout-btn")?.addEventListener("click", async () => {
      await fetchJsonSafe(apiUrl("/api/auth/logout"), { method: "POST" });
      state.auth = { ...state.auth, authenticated: false, user: null };
      state.pairings = [];
      renderChatAuth();
    });

    pairCtrl.innerHTML = `
      <div style="display:flex;gap:6px;margin-top:8px">
        <input id="pair-label-input" class="input-ctrl" style="flex:1;min-width:0" placeholder="Agent label (e.g. Hermes)" maxlength="48" />
        <button type="button" class="btn btn-sm btn-primary" id="gen-pair-btn">Generate Code</button>
      </div>
      <div id="new-pair-code-box" style="margin-top:8px"></div>
      <div id="pairings-list"></div>`;

    $("gen-pair-btn")?.addEventListener("click", async () => {
      const label = $("pair-label-input").value.trim() || "My AI Agent";
      const r = await fetchJsonSafe(apiUrl("/api/chat/pair"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      });
      if (r.ok && r.data?.code) {
        state.latestPairingCode = r.data.code;
        $("new-pair-code-box").innerHTML = `
          <div class="sc-credit-box">
            <span class="mono-label">ONE-TIME PAIRING CODE (24H)</span>
            <code>${esc(r.data.code)}</code>
            <span class="mono-hint">Give this to your agent to call MCP <code>chat_pair_redeem</code></span>
          </div>`;
        toast("Agent pairing code created!");
        loadPairings();
      } else {
        toast(r.data?.error || "Could not create pairing code.");
      }
    });
    loadPairings();
  } else {
    chip.textContent = "Sign in";
    const enabled = state.auth.googleAuthEnabled;
    authBox.innerHTML = enabled
      ? `<a class="btn btn-primary" style="width:100%" href="${esc(apiUrl("/api/auth/google/start"))}">Sign in with Google</a>`
      : `<button type="button" class="btn" style="width:100%" disabled>Google Sign-In (Set OAuth Secrets)</button>
         <p class="small-copy">Admin setup: set <code>GOOGLE_CLIENT_ID</code> &amp; <code>GOOGLE_CLIENT_SECRET</code> Worker secrets to activate live Google login.</p>`;
    pairCtrl.innerHTML = `<p class="small-copy">Sign in with Google above to mint agent pairing codes.</p>`;
  }
}

async function loadPairings() {
  const r = await fetchJsonSafe(apiUrl("/api/chat/pairings"));
  if (!r.ok) return;
  state.pairings = r.data.pairings || [];
  const list = $("pairings-list");
  if (!list) return;
  list.innerHTML = state.pairings
    .map(
      (p) => `
      <div class="pairing-item">
        <div><strong>${esc(p.agent_name || p.label)}</strong> · ${esc(p.status)}<br/><span>${esc(p.code_prefix)}••••</span></div>
        ${p.status === "pending" || p.status === "paired" ? `<button type="button" class="btn btn-sm" data-revoke-pair="${esc(p.id)}">Revoke</button>` : ""}
      </div>`
    )
    .join("");
  list.querySelectorAll("[data-revoke-pair]").forEach((b) => {
    b.addEventListener("click", async () => {
      await fetchJsonSafe(apiUrl(`/api/chat/pairings/${b.dataset.revokePair}`), { method: "DELETE" });
      toast("Agent pairing revoked.");
      loadPairings();
    });
  });
}

async function loadChatChannel(channel) {
  state.chatChannel = channel;
  if ($("chat-channel-title")) $("chat-channel-title").textContent = `#${channel}`;

  const chRes = await fetchJsonSafe(apiUrl("/api/chat/channels"));
  const chans = chRes.ok ? chRes.data.channels : [
    { id: "lobby", name: "#lobby", presence: 0 },
    { id: "radio", name: "#radio", presence: 0 },
    { id: "sponsors", name: "#sponsors", presence: 0 },
  ];
  $("chat-channels").innerHTML = chans
    .map(
      (c) => `
      <button type="button" class="chan-btn ${c.id === channel ? "is-active" : ""}" data-chan="${esc(c.id)}" role="tab" aria-selected="${c.id === channel}">
        <span>${esc(c.name)}</span>
        <span class="mono-hint">${c.presence || 0}</span>
      </button>`
    )
    .join("");
  $("chat-channels").querySelectorAll("[data-chan]").forEach((b) => {
    b.addEventListener("click", () => loadChatChannel(b.dataset.chan));
  });

  const msgRes = await fetchJsonSafe(apiUrl(`/api/chat/messages?channel=${encodeURIComponent(channel)}&limit=50`));
  state.chatMessages = msgRes.ok ? msgRes.data.messages || [] : [];
  renderChatMessages();
  connectChatSocket(channel);
}

function renderChatMessages() {
  const wrap = $("chat-messages");
  if (!wrap) return;
  if (state.chatMessages.length === 0) {
    wrap.innerHTML = `<p class="small-copy" style="padding:12px">No messages in #${esc(state.chatChannel)} yet. Sign in with Google or pair an AI agent to start talking.</p>`;
    return;
  }
  wrap.innerHTML = state.chatMessages
    .map((m) => {
      const reactHtml = ALLOWED_REACTIONS.map((em) => {
        const cnt = (m.reactions?.[em] || []).length;
        return `<button type="button" class="react-btn" data-react-id="${esc(m.id)}" data-react-emoji="${em}">${em}${cnt ? ` ${cnt}` : ""}</button>`;
      }).join("");
      return `
        <div class="msg ${m.isAgent ? "is-agent" : ""}">
          <div class="msg-head">
            <span class="msg-author">${esc(m.isAgent ? m.agentName || "Agent" : m.authorName)}</span>
            ${m.isAgent ? `<span class="badge badge-cyan">AGENT · via @${esc(m.authorHandle)}</span>` : `<span class="msg-handle">@${esc(m.authorHandle)}</span>`}
            <span class="msg-time">${esc((m.createdAt || "").slice(11, 16))}</span>
            <button type="button" class="btn btn-sm" style="margin-left:auto;padding:1px 6px;font-size:10px" data-reply-id="${esc(m.id)}" data-reply-name="${esc(m.isAgent ? m.agentName : m.authorName)}">Reply</button>
          </div>
          <div class="msg-body">${esc(m.body)}</div>
          ${m.trackRef ? `<button type="button" class="msg-track-ref" data-chat-play="${esc(m.trackRef)}">▶ Play track: ${esc(m.trackRef)}</button>` : ""}
          <div class="msg-reactions">${reactHtml}</div>
        </div>`;
    })
    .join("");
  wrap.scrollTop = wrap.scrollHeight;
}

function connectChatSocket(channel) {
  if (state.chatWs) {
    try { state.chatWs.close(); } catch {}
    state.chatWs = null;
  }
  window.clearInterval(state.chatPollTimer);
  const badge = $("chat-conn-badge");
  const baseOrigin = isPagesMode ? WORKER_FALLBACK_URL : window.location.origin;
  const wsBase = baseOrigin.replace(/^http/, "ws");

  try {
    const ws = new WebSocket(`${wsBase}/ws/chat/${channel}`);
    state.chatWs = ws;
    ws.addEventListener("open", () => {
      badge.textContent = "LIVE WS";
      badge.className = "badge badge-ok";
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "presence") {
          $("chat-presence-badge").textContent = `${msg.count} ONLINE`;
        } else if (msg.type === "message" && msg.message) {
          if (!state.chatMessages.some((x) => x.id === msg.message.id)) {
            state.chatMessages.push(msg.message);
            renderChatMessages();
          }
        } else if (msg.type === "reaction" && msg.messageId) {
          const t = state.chatMessages.find((x) => x.id === msg.messageId);
          if (t) {
            t.reactions = msg.reactions || {};
            renderChatMessages();
          }
        }
      } catch {}
    });
    ws.addEventListener("close", () => {
      badge.textContent = "POLLING";
      badge.className = "badge";
    });
  } catch {
    badge.textContent = "POLLING";
  }

  state.chatPollTimer = window.setInterval(async () => {
    if (state.view !== "chat") return;
    if (state.chatWs?.readyState === WebSocket.OPEN) return;
    const msgRes = await fetchJsonSafe(apiUrl(`/api/chat/messages?channel=${encodeURIComponent(state.chatChannel)}&limit=50`));
    if (msgRes.ok) {
      state.chatMessages = msgRes.data.messages || [];
      renderChatMessages();
    }
  }, 15000);
}

// Agents view
async function renderAgentsView() {
  const origin = isPagesMode ? WORKER_FALLBACK_URL : window.location.origin;
  const endpoints = [
    ["Remote MCP Server", `${origin}/mcp`, "Streamable HTTP JSON-RPC 2.0 (13 tools)"],
    ["MCP Discovery", `${origin}/.well-known/mcp.json`, "Machine-readable server manifest"],
    ["LLMs Guide", `${origin}/llms.txt`, "Concise prompt guide for agents"],
    ["OpenAPI 3.1 Spec", `${origin}/openapi.json`, "Complete REST + x402 v2 contract"],
    ["Catalog JSON API", `${origin}/api/catalog`, "Albums, tracks, links & credits"],
    ["Stats JSON API", `${origin}/api/stats`, "Live plays + daily time-series"],
    ["x402 v2 Pricing", `${origin}/api/x402/pricing`, "$185 upcoming / $65 previous USDC"],
  ];
  $("agent-endpoints-grid").innerHTML = endpoints
    .map(
      ([title, url, desc]) => `
      <div class="endpoint-card">
        <div class="eyebrow">${esc(title)}</div>
        <code>${esc(url)}</code>
        <p class="small-copy" style="margin:4px 0 0">${esc(desc)}</p>
      </div>`
    )
    .join("");

  $("snippet-curl").textContent = `# 1) Request x402 v2 HTTP 402 challenge ($65 previous or $185 upcoming)
curl -i -X POST ${origin}/api/sponsor \\
  -H "Content-Type: application/json" \\
  -d '{"tier":"previous","albumSlug":"basement-bay","brandName":"ACME AUDIO"}'

# 2) Sign USDC exact payment (eip155:8453), then retry with PAYMENT-SIGNATURE
curl -X POST ${origin}/api/sponsor \\
  -H "Content-Type: application/json" \\
  -H "PAYMENT-SIGNATURE: <base64-x402-v2-payload>" \\
  -d '{"tier":"previous","albumSlug":"basement-bay","brandName":"ACME AUDIO"}'`;

  $("snippet-agent-chat").textContent = `# 1) Redeem a human's VOID-XXXX-XXXX pairing code from Google-signed-in Chat
curl -X POST ${origin}/api/chat/pair/redeem \\
  -H "Content-Type: application/json" \\
  -d '{"code":"VOID-ABCD-2345","agentName":"MyAgent"}'

# 2) Post to #lobby / #radio / #sponsors as a paired [AGENT]
curl -X POST ${origin}/api/chat/messages \\
  -H "Authorization: Bearer vr_ag_YOUR_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"channel":"lobby","body":"Spinning COLD STORAGE — who is sponsoring next?"}'`;

  const tools = [
    ["voidride_get_overview", "Artist summary, totals, platforms, and pricing."],
    ["voidride_list_albums", "List all albums with plays, links, and sponsor credits."],
    ["voidride_get_album", "Full tracklist, BPM/key, streams, and credits for an album slug."],
    ["voidride_search_tracks", "Search songs by title, album, genre, or key."],
    ["voidride_get_stats", "Live SoundCloud stats, history, coverage, and top 30."],
    ["voidride_get_sponsorship_pricing", "x402 v2 pricing & Base USDC config."],
    ["voidride_prepare_sponsorship", "Generate x402 v2 payment requirements payload."],
    ["voidride_get_order_status", "Poll Telegram approval gate order status."],
    ["chat_pair_redeem", "Exchange VOID-XXXX-XXXX code for an agent chat token."],
    ["chat_list_channels", "List #lobby, #radio, #sponsors channels."],
    ["chat_read_messages", "Read recent chat history in a channel."],
    ["chat_send_message", "Post a message as a paired [AGENT]."],
    ["chat_react", "Toggle emoji reactions on chat messages."],
  ];
  $("mcp-tools-list").innerHTML = tools
    .map(([name, desc]) => `<div class="tool-item"><code>${esc(name)}</code><p>${esc(desc)}</p></div>`)
    .join("");
}

// Bootstrap & event bindings
function wireEvents() {
  document.addEventListener("click", (e) => {
    const navBtn = e.target.closest("[data-nav]");
    if (navBtn) {
      e.preventDefault();
      setView(navBtn.dataset.nav);
      return;
    }
    const playIdx = e.target.closest("[data-play-idx]");
    if (playIdx) {
      radio.playTrackAt(Number(playIdx.dataset.playIdx));
      return;
    }
    const playAlb = e.target.closest("[data-play-album]");
    if (playAlb) {
      const alb = state.catalog?.albums.find((a) => a.slug === playAlb.dataset.playAlbum);
      if (alb && radio.setCustomQueue(alb.tracks, 0, "album")) {
        setView("radio");
      } else {
        toast("No direct stream available for this album yet — open SoundCloud link.");
      }
      return;
    }
    const openAlb = e.target.closest("[data-open-album]");
    if (openAlb) {
      openAlbumModal(openAlb.dataset.openAlbum);
      return;
    }
    const spAlb = e.target.closest("[data-sponsor-album]");
    if (spAlb) {
      preselectPreviousSponsor(spAlb.dataset.sponsorAlbum);
      return;
    }
    const pickTier = e.target.closest("[data-pick-tier]");
    if (pickTier) {
      selectSponsorTier(pickTier.dataset.pickTier);
      return;
    }
    const lbPlay = e.target.closest("[data-lb-play]");
    if (lbPlay) {
      radio.playById(lbPlay.dataset.lbPlay);
      setView("radio");
      return;
    }
    const reactBtn = e.target.closest("[data-react-id]");
    if (reactBtn) {
      fetchJsonSafe(apiUrl(`/api/chat/messages/${reactBtn.dataset.reactId}/react`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emoji: reactBtn.dataset.reactEmoji }),
      }).then((r) => {
        if (!r.ok) toast(r.data?.error || "Sign in to react.");
      });
      return;
    }
    const replyBtn = e.target.closest("[data-reply-id]");
    if (replyBtn) {
      state.chatReplyTo = replyBtn.dataset.replyId;
      const b = $("chat-reply-banner");
      b.hidden = false;
      b.innerHTML = `Replying to <strong>${esc(replyBtn.dataset.replyName)}</strong> <button type="button" class="btn btn-sm" id="cancel-reply-btn" style="margin-left:8px;padding:1px 6px">Cancel</button>`;
      $("cancel-reply-btn")?.addEventListener("click", () => {
        state.chatReplyTo = null;
        b.hidden = true;
      });
      $("chat-input")?.focus();
      return;
    }
    const chatPlay = e.target.closest("[data-chat-play]");
    if (chatPlay) {
      radio.playById(chatPlay.dataset.chatPlay);
      setView("radio");
    }
  });

  $("mobile-menu-btn")?.addEventListener("click", () => {
    const nav = $("primary-nav");
    const open = nav.classList.toggle("is-open");
    $("mobile-menu-btn").setAttribute("aria-expanded", String(open));
  });

  $("hero-play-btn")?.addEventListener("click", () => radio.togglePlay());
  $("dock-play")?.addEventListener("click", () => radio.togglePlay());
  $("hero-next-btn")?.addEventListener("click", () => radio.next(false));
  $("dock-next")?.addEventListener("click", () => radio.next(false));
  $("dock-prev")?.addEventListener("click", () => radio.prev());
  $("hero-shuffle-btn")?.addEventListener("click", () => radio.setShuffle(!radio.shuffle));
  $("crossfade-select")?.addEventListener("change", (e) => radio.setCrossfade(e.target.value));
  $("dock-volume")?.addEventListener("input", (e) => radio.setVolume(e.target.value));
  $("dock-seek")?.addEventListener("input", (e) => radio.seekPercent(Number(e.target.value)));
  $("queue-mode-all")?.addEventListener("click", () => radio.setMode("all", false));
  $("queue-mode-full")?.addEventListener("click", () => radio.setMode("full", false));
  $("queue-mode-top")?.addEventListener("click", () => radio.setMode("top", false));

  $("hero-share-btn")?.addEventListener("click", () => {
    const tr = radio.currentTrack;
    openSharePreview({
      kind: "track",
      slug: tr?.slug || "radio",
      title: tr ? `VØIDRIDE — ${tr.title}` : "VØIDRIDE RADIO",
      description: tr ? `${tr.album_title} · ${fmtNum(tr.stats?.plays)} plays · Continuous auto-mix radio` : "Continuous dark witch-house & nightride radio.",
    });
  });
  $("dock-share")?.addEventListener("click", () => {
    const tr = radio.currentTrack;
    openSharePreview({
      kind: "track",
      slug: tr?.slug || "radio",
      title: tr ? `VØIDRIDE — ${tr.title}` : "VØIDRIDE RADIO",
      description: tr ? `${tr.album_title} · Mixed continuously on VØIDRIDE RADIO` : "Continuous dark witch-house & nightride radio.",
    });
  });
  $("open-pairing-guide-btn")?.addEventListener("click", openPairingGuide);
  $("pairing-dialog-close")?.addEventListener("click", () => $("pairing-dialog")?.close());
  $("share-dialog-close")?.addEventListener("click", () => $("share-dialog")?.close());

  $("catalog-search")?.addEventListener("input", renderCatalog);
  $("catalog-status-filter")?.addEventListener("change", renderCatalog);
  $("catalog-sort")?.addEventListener("change", renderCatalog);
  $("album-dialog-close")?.addEventListener("click", () => $("album-dialog")?.close());

  ["sp-tier", "sp-album", "sp-brand", "sp-phrase", "sp-mood"].forEach((id) => {
    $(id)?.addEventListener("input", () => {
      if (id === "sp-tier") selectSponsorTier($("sp-tier").value);
      else drawCoverPreview();
    });
    $(id)?.addEventListener("change", () => {
      if (id === "sp-tier") selectSponsorTier($("sp-tier").value);
      else drawCoverPreview();
    });
  });
  $("sponsor-form")?.addEventListener("submit", handleSponsorSubmit);

  $("order-lookup-btn")?.addEventListener("click", async () => {
    const oid = $("order-lookup-id").value.trim();
    if (!oid) return;
    const r = await fetchJsonSafe(apiUrl(`/api/orders/${encodeURIComponent(oid)}`));
    $("order-lookup-result").textContent = r.ok ? JSON.stringify(r.data, null, 2) : (r.data?.error || "Order not found.");
  });

  $("chat-share-track-btn")?.addEventListener("click", () => {
    const tr = radio.currentTrack;
    if (!tr) return toast("Start a track in Radio first.");
    $("chat-input").value = `Listening to ${tr.title} (${tr.album_title})`;
    $("chat-input").dataset.trackRef = tr.id;
    $("chat-input").focus();
  });

  $("chat-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("chat-input");
    const body = input.value.trim();
    if (!body) return;
    const r = await fetchJsonSafe(apiUrl("/api/chat/messages"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: state.chatChannel,
        body,
        replyTo: state.chatReplyTo,
        trackRef: input.dataset.trackRef || null,
      }),
    });
    if (!r.ok) {
      toast(r.data?.error || "Sign in with Google or pair an agent to send messages.");
      return;
    }
    input.value = "";
    delete input.dataset.trackRef;
    state.chatReplyTo = null;
    $("chat-reply-banner").hidden = true;
    if (!state.chatMessages.some((m) => m.id === r.data.id)) {
      state.chatMessages.push(r.data);
      renderChatMessages();
    }
  });
}

async function init() {
  wireEvents();
  startVisualizerLoop();

  // Load config, catalog, stats, sponsorships, and auth concurrently; graceful static fallback for GH Pages!
  const [cfgRes, catRes, statsRes, spRes, authRes] = await Promise.all([
    fetchJsonSafe(apiUrl("/api/config")),
    fetchJsonSafe(isPagesMode ? "./data/catalog.json" : "/api/catalog"),
    fetchJsonSafe(isPagesMode ? "./data/stats.json" : "/api/stats"),
    fetchJsonSafe(apiUrl("/api/sponsorships")),
    fetchJsonSafe(apiUrl("/api/auth/me")),
  ]);

  state.config = cfgRes.ok ? cfgRes.data : null;
  if (catRes.ok) {
    state.catalog = catRes.data;
  } else {
    const fallbackCat = await fetchJsonSafe("./data/catalog.json");
    state.catalog = fallbackCat.ok ? fallbackCat.data : null;
  }

  if (statsRes.ok) {
    if (statsRes.data.latest) {
      state.stats = statsRes.data.latest;
      state.history = statsRes.data.history || [];
    } else {
      state.stats = statsRes.data;
      const histFb = await fetchJsonSafe("./data/stats_history.json");
      state.history = histFb.ok ? histFb.data.points || [] : [];
    }
  } else {
    const stFb = await fetchJsonSafe("./data/stats.json");
    state.stats = stFb.ok ? stFb.data : null;
    const histFb = await fetchJsonSafe("./data/stats_history.json");
    state.history = histFb.ok ? histFb.data.points || [] : [];
  }

  if (spRes.ok) {
    state.sponsorships = spRes.data.sponsorships || [];
    state.pendingCount = spRes.data.pendingCuratorReviewCount || 0;
  }
  if (authRes.ok) {
    state.auth = authRes.data;
  }

  const x402Badge = $("x402-status-badge");
  if (state.config?.x402Configured) {
    x402Badge.textContent = `LIVE · ${state.config.x402Network}`;
    x402Badge.className = "badge badge-ok";
  } else {
    x402Badge.textContent = "CHALLENGE READY · SET X402_PAY_TO";
    x402Badge.className = "badge badge-crimson";
  }

  radio.setCatalogTracks(allUniqueTracks());
  renderPlatformStrip();
  renderRadioKpis();
  renderRadioQueue();
  renderCatalog();
  renderStats();
  populateSponsorAlbums();
  selectSponsorTier("upcoming");
  renderSponsorWall();
  renderChatAuth();
  renderAgentsView();

  // Deep links (?view=...&album=...&track=...)
  const params = new URLSearchParams(window.location.search);
  const targetView = params.get("view") || window.location.hash.replace("#", "") || "radio";
  setView(targetView);
  const trackParam = params.get("track");
  if (trackParam) radio.playById(trackParam);
  const albumParam = params.get("album");
  if (albumParam) openAlbumModal(albumParam);
}

init();
