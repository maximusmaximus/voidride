import { ChatRoom } from "./durable/chatRoom";
import {
  OAUTH_STATE_COOKIE,
  buildGoogleAuthUrl,
  buildSessionCookie,
  clearSessionCookie,
  createPkceState,
  createSession,
  exchangeGoogleCode,
  getAuthContext,
  isGoogleAuthConfigured,
  revokeSession,
  upsertGoogleUser,
} from "./lib/auth";
import { loadCatalog, loadStats, refreshPublicPlatformsCron } from "./lib/catalog";
import {
  CHAT_CHANNELS,
  createPairingCode,
  isValidChannel,
  listMessages,
  postChatMessage,
  redeemPairingCode,
  toggleReaction,
} from "./lib/chat";
import { MCP_TOOLS, handleMcpJsonRpc } from "./lib/mcp";
import { buildOpenApiSpec } from "./lib/openapi";
import { renderVoidrideOgPng } from "./lib/png";
import {
  checkRateLimit,
  clientIpKey,
  corsHeaders,
  encodeBase64Json,
  errorResponse,
  escHtml,
  isSafeWebhookUrl,
  jsonResponse,
  logError,
  logInfo,
  parseCookie,
  readJsonBody,
  sanitizeCreditBrand,
  sanitizeText,
  securityHeaders,
  timingSafeEqualStr,
  validateHttpsUrl,
} from "./lib/security";
import {
  buildPaymentRequired,
  getX402RuntimeConfig,
  paymentRequiredResponse,
  readPaymentPayload,
  verifyAndSettleX402,
} from "./lib/x402";
import type { SponsorTier } from "./lib/x402";

export { ChatRoom };

const VALID_ORDER_STATUSES = new Set([
  "pending_telegram",
  "approved",
  "in_production",
  "completed",
  "rejected",
]);

function renderLlmsTxt(baseUrl: string, env: Env): string {
  const cfg = getX402RuntimeConfig(env);
  return [
    "# VØIDRIDE",
    "",
    "Complete public song catalog, live SoundCloud & cross-platform listen stats, continuous crossfading VØIDRIDE RADIO, x402 v2 album sponsorship protocol, and Google + pairing-code agentic chat.",
    "",
    `- **Portal:** ${baseUrl}`,
    `- **GitHub Catalog:** https://github.com/${env.GITHUB_REPO || "maximusmaximus/voidride"}`,
    `- **GitHub Pages:** ${env.PAGES_URL || "https://maximusmaximus.github.io/voidride/"}`,
    `- **MCP Endpoint:** ${baseUrl}/mcp (Streamable HTTP, JSON-RPC 2.0)`,
    `- **MCP Discovery:** ${baseUrl}/.well-known/mcp.json`,
    `- **OpenAPI 3.1:** ${baseUrl}/openapi.json`,
    `- **x402 v2 Pricing:** ${baseUrl}/api/x402/pricing`,
    `- **Sponsor Endpoint:** POST ${baseUrl}/api/sponsor (HTTP 402 challenge -> PAYMENT-SIGNATURE)`,
    `- **Upcoming Album Sponsorship:** $${cfg.pricing.upcoming.priceUsd} USDC (${cfg.network})`,
    `- **Previous Album Sponsorship:** $${cfg.pricing.previous.priceUsd} USDC (${cfg.network})`,
    `- **SoundCloud Credit Format:** ${cfg.creditPrefix} <Brand Name>`,
    "",
    "## Agent Pairing Chat",
    "1. Ask a Google-signed-in human to click 'Generate Pairing Code' in Chat (VOID-XXXX-XXXX).",
    `2. Call MCP \`chat_pair_redeem\` or POST ${baseUrl}/api/chat/pair/redeem with \`{ code, agentName }\`.`,
    "3. Use the returned `vr_ag_...` Bearer token to call `chat_send_message`, `chat_read_messages`, and `chat_react`.",
    "",
    "## MCP Tools",
    ...MCP_TOOLS.map((t) => `- \`${t.name}\`: ${t.description}`),
    "",
  ].join("\n");
}

function renderSimplePage(title: string, bodyHtml: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escHtml(title)} — VØIDRIDE</title>
<style>body{background:#070709;color:#f2f2f0;font-family:system-ui,-apple-system,sans-serif;max-width:740px;margin:0 auto;padding:48px 20px;line-height:1.6}a{color:#00ffe1}code{background:#15171d;padding:2px 6px;border-radius:4px}</style>
</head><body><h1>${escHtml(title)}</h1>${bodyHtml}<p><a href="/">← Back to VØIDRIDE</a></p></body></html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...securityHeaders() },
  });
}

async function isAdminAuthorized(request: Request, env: Env): Promise<boolean> {
  const expected = (env.ADMIN_SYNC_TOKEN || "").trim();
  if (!expected) return false;
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const provided = auth.slice("Bearer ".length).trim();
  if (!provided) return false;
  return timingSafeEqualStr(provided, expected);
}

async function sendTelegramNotice(env: Env, text: string): Promise<string | null> {
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = (env.TELEGRAM_CHAT_ID || "").trim();
  if (!token || !chatId) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: { message_id?: number } };
    return data.result?.message_id ? String(data.result.message_id) : null;
  } catch (err) {
    logError("telegram notice failed", err);
    return null;
  }
}

async function notifyAgentWebhook(webhookUrl: string, payload: Record<string, unknown>): Promise<void> {
  const safe = isSafeWebhookUrl(webhookUrl);
  if (!safe) return;
  try {
    await fetch(safe, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "VOIDRIDE-Webhook/1.0" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    logError("agent webhook failed", err, { webhook: safe });
  }
}

interface SponsorInput {
  tier?: unknown;
  albumSlug?: unknown;
  brandName?: unknown;
  brandUrl?: unknown;
  tagline?: unknown;
  titlePhrase?: unknown;
  sonicMood?: unknown;
  logoUrl?: unknown;
  contactEmail?: unknown;
  webhookUrl?: unknown;
}

async function handleSponsorPost(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  baseUrl: string,
  origin: string | null
): Promise<Response> {
  const allowed = await checkRateLimit(env.DB, `sponsor:${clientIpKey(request)}`, 20, 60);
  if (!allowed) return errorResponse("Too many sponsorship requests. Retry in a minute.", 429, origin);

  const body = await readJsonBody<SponsorInput>(request, 32 * 1024);
  if (!body) return errorResponse("Invalid JSON body.", 400, origin);

  const tierRaw = String(body.tier || "").trim().toLowerCase();
  if (tierRaw !== "upcoming" && tierRaw !== "previous") {
    return errorResponse("Field 'tier' must be 'upcoming' ($185) or 'previous' ($65).", 400, origin);
  }
  const tier: SponsorTier = tierRaw;

  const brandName = sanitizeCreditBrand(body.brandName);
  if (!brandName || brandName.length < 2) {
    return errorResponse("Field 'brandName' is required (2-80 chars).", 400, origin);
  }

  let albumSlug: string | null = null;
  let albumTitle: string | null = null;
  if (tier === "previous") {
    albumSlug = sanitizeText(body.albumSlug, 80).toLowerCase();
    if (!albumSlug) {
      return errorResponse("Field 'albumSlug' is required when tier is 'previous'.", 400, origin);
    }
    const catalog = await loadCatalog(env, baseUrl);
    const matched = catalog?.albums.find((a) => a.slug === albumSlug);
    if (!matched) {
      return errorResponse(`Album '${albumSlug}' not found in catalog.`, 404, origin);
    }
    albumTitle = matched.title;
  }

  const brandUrl = body.brandUrl ? validateHttpsUrl(body.brandUrl) : null;
  if (body.brandUrl && !brandUrl) return errorResponse("brandUrl must be a valid https:// URL.", 400, origin);

  const logoUrl = body.logoUrl ? validateHttpsUrl(body.logoUrl) : null;
  if (body.logoUrl && !logoUrl) return errorResponse("logoUrl must be a valid https:// URL.", 400, origin);

  const webhookUrl = body.webhookUrl ? isSafeWebhookUrl(body.webhookUrl) : null;
  if (body.webhookUrl && !webhookUrl) {
    return errorResponse("webhookUrl must be a public https:// URL (no localhost or private IPs).", 400, origin);
  }

  const tagline = sanitizeText(body.tagline, 180) || null;
  const titlePhrase = sanitizeText(body.titlePhrase, 80) || null;
  const sonicMood = sanitizeText(body.sonicMood, 80) || null;
  const contactEmail = sanitizeText(body.contactEmail, 160) || null;

  const cfg = getX402RuntimeConfig(env);
  const creditText = `${cfg.creditPrefix} ${brandName}`;
  const description =
    tier === "upcoming"
      ? `VØIDRIDE upcoming album sponsorship — ${creditText}`
      : `VØIDRIDE back-catalog sponsorship for ${albumTitle} — ${creditText}`;

  const resourceUrl = `${baseUrl}/api/sponsor`;
  const requirementBody = buildPaymentRequired(env, { tier, resourceUrl, description });
  const { payload: paymentPayload, version: x402Version } = readPaymentPayload(request);

  if (!paymentPayload) {
    return paymentRequiredResponse(requirementBody, origin);
  }

  const settlement = await verifyAndSettleX402(env, paymentPayload, requirementBody.accepts[0]);
  if (!settlement.success) {
    if (settlement.notConfigured) {
      return jsonResponse(
        {
          error: settlement.errorReason,
          x402Configured: false,
          paymentRequired: requirementBody,
        },
        { status: 503, origin }
      );
    }
    return paymentRequiredResponse(
      buildPaymentRequired(env, { tier, resourceUrl, description, error: settlement.errorReason }),
      origin
    );
  }

  const orderId = crypto.randomUUID();
  const now = new Date().toISOString();
  const tierInfo = cfg.pricing[tier];

  await env.DB.prepare(
    `INSERT INTO sponsorships (
       id, tier, price_usd, price_atomic, album_slug, album_title,
       brand_name, brand_url, tagline, title_phrase, sonic_mood, logo_url, contact_email,
       credit_text, webhook_url, payer_wallet, payment_network, payment_tx, x402_version,
       status, sc_credit_applied, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_telegram', 0, ?, ?)`
  )
    .bind(
      orderId,
      tier,
      tierInfo.priceUsd,
      tierInfo.amountAtomic,
      albumSlug,
      albumTitle,
      brandName,
      brandUrl,
      tagline,
      titlePhrase,
      sonicMood,
      logoUrl,
      contactEmail,
      creditText,
      webhookUrl,
      settlement.payer || "unknown",
      settlement.network || cfg.network,
      settlement.transaction || "unknown",
      x402Version,
      now,
      now
    )
    .run();

  const tgText = [
    `💸 <b>New VØIDRIDE Sponsorship ($${tierInfo.priceUsd} USDC)</b>`,
    `• Tier: <b>${escHtml(tier)}</b>${albumTitle ? ` — ${escHtml(albumTitle)}` : ""}`,
    `• Brand: <b>${escHtml(brandName)}</b>`,
    `• SoundCloud Credit: <code>${escHtml(creditText)}</code>`,
    titlePhrase ? `• Title Phrase: ${escHtml(titlePhrase)}` : "",
    sonicMood ? `• Mood: ${escHtml(sonicMood)}` : "",
    `• Order ID: <code>${orderId}</code>`,
    `• Tx: <code>${escHtml(settlement.transaction)}</code>`,
    `<i>Queued for curator approval in sp2 Telegram bridge before editing SoundCloud or starting production.</i>`,
  ]
    .filter(Boolean)
    .join("\n");

  ctx.waitUntil(
    (async () => {
      const msgId = await sendTelegramNotice(env, tgText);
      if (msgId) {
        await env.DB.prepare("UPDATE sponsorships SET telegram_message_id = ? WHERE id = ?")
          .bind(msgId, orderId)
          .run();
      }
    })()
  );

  const paymentResponseHeader = encodeBase64Json({
    success: true,
    transactionHash: settlement.transaction,
    network: settlement.network,
    payer: settlement.payer,
  });

  logInfo("sponsorship order created", { orderId, tier, priceUsd: tierInfo.priceUsd, albumSlug });

  return jsonResponse(
    {
      ok: true,
      orderId,
      status: "pending_telegram",
      tier,
      priceUsd: tierInfo.priceUsd,
      albumSlug,
      albumTitle,
      brandName,
      creditText,
      payment: {
        network: settlement.network,
        transaction: settlement.transaction,
        payer: settlement.payer,
        x402Version,
      },
      trackerUrl: `${baseUrl}/api/orders/${orderId}`,
      nextStep: "Awaiting Hermes Telegram curator approval before applying SoundCloud credit or queuing album production.",
    },
    {
      status: 201,
      origin,
      extraHeaders: {
        "PAYMENT-RESPONSE": paymentResponseHeader,
        "X-PAYMENT-RESPONSE": paymentResponseHeader,
      },
    }
  );
}

async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = request.headers.get("Origin");
  const baseUrl = `${url.protocol}//${url.host}`;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...corsHeaders(origin), ...securityHeaders() } });
  }

  // Health
  if (path === "/healthz") {
    return jsonResponse({ ok: true, service: "voidride", ts: new Date().toISOString() }, { origin });
  }

  // Agent discovery
  if (path === "/llms.txt") {
    return new Response(renderLlmsTxt(baseUrl, env), {
      headers: { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders(origin), ...securityHeaders() },
    });
  }
  if (path === "/.well-known/mcp.json") {
    return jsonResponse(
      {
        name: "voidride-mcp",
        version: "1.0.0",
        description: "VØIDRIDE public song catalog, listen stats, x402 v2 album sponsorship, and pairing-code agentic chat.",
        transport: "streamable-http",
        endpoint: `${baseUrl}/mcp`,
        openapi: `${baseUrl}/openapi.json`,
        llms: `${baseUrl}/llms.txt`,
        tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
      },
      { origin }
    );
  }
  if (path === "/openapi.json") {
    return jsonResponse(buildOpenApiSpec(baseUrl), { origin });
  }

  // Remote MCP endpoint (Streamable HTTP JSON-RPC 2.0)
  if (path === "/mcp") {
    if (request.method === "GET") {
      return jsonResponse({ name: "voidride-mcp", version: "1.0.0", endpoint: `${baseUrl}/mcp`, tools: MCP_TOOLS.length }, { origin });
    }
    if (request.method !== "POST") return errorResponse("Method not allowed", 405, origin);
    const body = await readJsonBody<{ jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> }>(
      request,
      64 * 1024
    );
    if (!body || body.jsonrpc !== "2.0") {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON-RPC 2.0 payload" } }, { status: 400, origin });
    }
    const rpcRes = await handleMcpJsonRpc(body, request, env, baseUrl);
    if (rpcRes === null) return new Response(null, { status: 202, headers: { ...corsHeaders(origin), ...securityHeaders() } });
    return jsonResponse(rpcRes, { origin });
  }

  // Dynamic 1200x630 PNG OG images
  if (path === "/og/radio.png") {
    const png = await renderVoidrideOgPng("voidride-radio", [0, 255, 225]);
    return new Response(png, {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600", ...securityHeaders() },
    });
  }
  const ogAlbumMatch = /^\/og\/album\/([a-z0-9-]+)\.png$/.exec(path);
  if (ogAlbumMatch) {
    const png = await renderVoidrideOgPng(ogAlbumMatch[1], [255, 45, 32]);
    return new Response(png, {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600", ...securityHeaders() },
    });
  }

  // Shareable social card landing redirect (/s/track/<slug> or /s/album/<slug>)
  const shareMatch = /^\/s\/(track|album)\/([a-z0-9-]+)$/.exec(path);
  if (shareMatch) {
    const [, kind, slug] = shareMatch;
    const label = slug.replaceAll("-", " ").toUpperCase();
    const ogImg = kind === "album" ? `${baseUrl}/og/album/${slug}.png` : `${baseUrl}/og/radio.png`;
    const canonical = `${baseUrl}/s/${kind}/${slug}`;
    const target = kind === "album" ? `${baseUrl}/?view=catalog&album=${encodeURIComponent(slug)}` : `${baseUrl}/?view=radio&track=${encodeURIComponent(slug)}`;
    const desc =
      kind === "album"
        ? `Stream ${label} by VØIDRIDE, inspect listen stats, or sponsor this album for $65 USDC via x402 v2.`
        : `Listen to ${label} on VØIDRIDE RADIO — mixed continuously across the entire catalog.`;
    const ogType = kind === "album" ? "music.album" : "music.song";
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta property="og:site_name" content="VØIDRIDE" />
<meta property="og:type" content="${ogType}" />
<meta property="og:url" content="${escHtml(canonical)}" />
<meta property="og:title" content="VØIDRIDE — ${escHtml(label)}" />
<meta property="og:description" content="${escHtml(desc)}" />
<meta property="og:image" content="${escHtml(ogImg)}" />
<meta property="og:image:type" content="image/png" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="VØIDRIDE — ${escHtml(label)}" />
<meta name="twitter:description" content="${escHtml(desc)}" />
<meta name="twitter:image" content="${escHtml(ogImg)}" />
<meta name="theme-color" content="#00ffe1" />
<meta http-equiv="refresh" content="0;url=${escHtml(target)}" />
<title>VØIDRIDE — ${escHtml(label)}</title></head><body><a href="${escHtml(target)}">Opening VØIDRIDE…</a></body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...securityHeaders() } });
  }

  if (path === "/privacy") {
    return renderSimplePage(
      "Privacy",
      "<p>VØIDRIDE stores only minimal data required for Google-authenticated chat (display name, avatar URL, public handle, and a SHA-256 hash of email — raw emails are never exposed publicly). Agent pairing codes and tokens are stored strictly as SHA-256 hashes and may be revoked at any time. Sponsorship contact emails are never exposed on public endpoints.</p>"
    );
  }
  if (path === "/terms") {
    return renderSimplePage(
      "Terms",
      "<p>Sponsorships ($185 USDC upcoming / $65 USDC previous) settle via x402 v2 on Base and enter a Hermes Telegram curator review gate. Approved credits appear as <code>made with partial support from: &lt;Brand Name&gt;</code> on SoundCloud and the portal. Rejected sponsorships are flagged for manual curator resolution.</p>"
    );
  }

  // Public runtime config
  if (path === "/api/config" && request.method === "GET") {
    const x402 = getX402RuntimeConfig(env);
    return jsonResponse(
      {
        app: env.APP_TITLE || "VØIDRIDE",
        githubRepo: env.GITHUB_REPO || "maximusmaximus/voidride",
        pagesUrl: env.PAGES_URL || "https://maximusmaximus.github.io/voidride/",
        x402Configured: x402.configured,
        x402Network: x402.network,
        x402Testnet: x402.isTestnet,
        googleAuthEnabled: isGoogleAuthConfigured(env),
        creditPrefix: x402.creditPrefix,
        pricing: x402.pricing,
      },
      { origin }
    );
  }

  // Catalog & stats
  if (path === "/api/catalog" && request.method === "GET") {
    const catalog = await loadCatalog(env, baseUrl);
    if (!catalog) return errorResponse("Catalog unavailable", 404, origin);
    return jsonResponse(catalog, { origin, extraHeaders: { "Cache-Control": "public, max-age=120" } });
  }

  const albumMatch = /^\/api\/albums\/([a-z0-9-]+)$/.exec(path);
  if (albumMatch && request.method === "GET") {
    const catalog = await loadCatalog(env, baseUrl);
    const alb = catalog?.albums.find((a) => a.slug === albumMatch[1]);
    if (!alb) return errorResponse("Album not found", 404, origin);
    return jsonResponse(alb, { origin });
  }

  const trackMatch = /^\/api\/tracks\/([a-z0-9-]+)$/.exec(path);
  if (trackMatch && request.method === "GET") {
    const catalog = await loadCatalog(env, baseUrl);
    const needle = trackMatch[1];
    for (const a of catalog?.albums || []) {
      const tr = a.tracks.find((t) => t.id === needle || t.slug === needle);
      if (tr) return jsonResponse(tr, { origin });
    }
    const sg = (catalog?.singles || []).find((s) => s.id === needle || s.slug === needle);
    if (sg) return jsonResponse(sg, { origin });
    return errorResponse("Track not found", 404, origin);
  }

  if (path === "/api/stats" && request.method === "GET") {
    const stats = await loadStats(env, baseUrl);
    return jsonResponse(stats, { origin, extraHeaders: { "Cache-Control": "public, max-age=120" } });
  }

  // x402 pricing & sponsorship
  if (path === "/api/x402/pricing" && request.method === "GET") {
    const cfg = getX402RuntimeConfig(env);
    return jsonResponse(
      {
        x402Version: 2,
        configured: cfg.configured,
        network: cfg.network,
        asset: cfg.asset,
        facilitator: cfg.facilitatorUrl,
        creditPrefix: cfg.creditPrefix,
        tiers: cfg.pricing,
        endpoint: `${baseUrl}/api/sponsor`,
      },
      { origin }
    );
  }

  if ((path === "/api/sponsor" || path === "/api/v1/albums/sponsor") && request.method === "POST") {
    return handleSponsorPost(request, env, ctx, baseUrl, origin);
  }

  if (path === "/api/sponsorships" && request.method === "GET") {
    try {
      const rows = await env.DB.prepare(
        `SELECT id, tier, price_usd, album_slug, album_title, brand_name, brand_url,
                tagline, logo_url, credit_text, status, sc_credit_applied, payment_network, created_at
         FROM sponsorships WHERE status IN ('approved', 'in_production', 'completed')
         ORDER BY created_at DESC LIMIT 100`
      ).all();
      const pending = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM sponsorships WHERE status = 'pending_telegram'"
      ).first<{ cnt: number }>();
      return jsonResponse(
        {
          creditPrefix: env.CREDIT_PREFIX || "made with partial support from:",
          pendingCuratorReviewCount: pending?.cnt ?? 0,
          sponsorships: rows.results || [],
        },
        { origin }
      );
    } catch {
      return jsonResponse(
        {
          creditPrefix: env.CREDIT_PREFIX || "made with partial support from:",
          pendingCuratorReviewCount: 0,
          sponsorships: [],
        },
        { origin }
      );
    }
  }

  const orderMatch = /^\/api\/orders\/([a-f0-9-]+)$/i.exec(path);
  if (orderMatch && request.method === "GET") {
    const row = await env.DB.prepare(
      `SELECT id, tier, price_usd, album_slug, album_title, brand_name, brand_url, tagline,
              title_phrase, sonic_mood, credit_text, status, sc_credit_applied, payment_network,
              curator_note, created_at, updated_at
       FROM sponsorships WHERE id = ?`
    )
      .bind(orderMatch[1])
      .first();
    if (!row) return errorResponse("Order not found", 404, origin);
    return jsonResponse(row, { origin });
  }

  // Google Sign-In OAuth 2.0 + PKCE
  if (path === "/api/auth/google/start" && request.method === "GET") {
    if (!isGoogleAuthConfigured(env)) {
      return errorResponse(
        "Google Sign-In is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET Worker secrets to enable login.",
        503,
        origin
      );
    }
    const { state, verifier, challenge } = await createPkceState();
    const redirectUri = `${baseUrl}/api/auth/google/callback`;
    const authUrl = buildGoogleAuthUrl(env, redirectUri, state, challenge);
    const cookieVal = encodeBase64Json({ state, verifier });
    const isHttps = baseUrl.startsWith("https://");
    return new Response(null, {
      status: 302,
      headers: {
        Location: authUrl,
        "Set-Cookie": `${OAUTH_STATE_COOKIE}=${encodeURIComponent(cookieVal)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=600${isHttps ? "; Secure" : ""}`,
        ...securityHeaders(),
      },
    });
  }

  if (path === "/api/auth/google/callback" && request.method === "GET") {
    if (!isGoogleAuthConfigured(env)) {
      return errorResponse("Google Sign-In is not configured.", 503, origin);
    }
    const code = url.searchParams.get("code");
    const stateParam = url.searchParams.get("state");
    const stateCookieRaw = parseCookie(request, OAUTH_STATE_COOKIE);
    if (!code || !stateParam || !stateCookieRaw) {
      return renderSimplePage("Sign-In Failed", "<p>Missing OAuth state or authorization code. Please retry signing in from Chat.</p>");
    }
    let stored: { state?: string; verifier?: string } | null = null;
    try {
      stored = JSON.parse(atob(stateCookieRaw)) as { state?: string; verifier?: string };
    } catch {
      stored = null;
    }
    if (!stored?.state || !stored.verifier || !(await timingSafeEqualStr(stateParam, stored.state))) {
      return renderSimplePage("Sign-In Failed", "<p>Invalid OAuth state. Please retry signing in.</p>");
    }
    try {
      const profile = await exchangeGoogleCode(env, code, `${baseUrl}/api/auth/google/callback`, stored.verifier);
      const user = await upsertGoogleUser(env.DB, profile);
      const sessionToken = await createSession(env.DB, user.id);
      const headers = new Headers({
        Location: "/?view=chat",
        ...securityHeaders(),
      });
      headers.append("Set-Cookie", buildSessionCookie(sessionToken, baseUrl));
      headers.append("Set-Cookie", `${OAUTH_STATE_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
      return new Response(null, { status: 302, headers });
    } catch (err) {
      logError("google oauth callback failed", err);
      return renderSimplePage("Sign-In Failed", "<p>Could not complete Google Sign-In. Please try again.</p>");
    }
  }

  if (path === "/api/auth/me" && request.method === "GET") {
    const auth = await getAuthContext(request, env);
    return jsonResponse(
      {
        authenticated: Boolean(auth),
        googleAuthEnabled: isGoogleAuthConfigured(env),
        kind: auth?.kind ?? null,
        user: auth?.user ?? null,
        agentName: auth?.agentName ?? null,
      },
      { origin }
    );
  }

  if (path === "/api/auth/logout" && request.method === "POST") {
    const tok = parseCookie(request, "vr_session");
    if (tok) await revokeSession(env.DB, tok);
    return jsonResponse(
      { ok: true },
      { origin, extraHeaders: { "Set-Cookie": clearSessionCookie(baseUrl) } }
    );
  }

  // Chat & Agent Pairing
  if (path === "/api/chat/channels" && request.method === "GET") {
    const withPresence = await Promise.all(
      CHAT_CHANNELS.map(async (c) => {
        let presence = 0;
        try {
          const stub = env.CHAT_ROOM.getByName(c.id);
          presence = await stub.getPresence();
        } catch {
          presence = 0;
        }
        return { ...c, presence };
      })
    );
    return jsonResponse({ channels: withPresence }, { origin });
  }

  if (path === "/api/chat/pair" && request.method === "POST") {
    const auth = await getAuthContext(request, env);
    if (!auth || auth.kind !== "human") {
      return errorResponse("Sign in with Google to generate an AI agent pairing code.", 401, origin);
    }
    const allowed = await checkRateLimit(env.DB, `pair:${auth.user.id}`, 10, 3600);
    if (!allowed) return errorResponse("Pairing code limit reached. Try again later.", 429, origin);
    const body = await readJsonBody<{ label?: string }>(request, 4096);
    const created = await createPairingCode(env, auth.user.id, body?.label);
    return jsonResponse(created, { status: 201, origin });
  }

  if (path === "/api/chat/pairings" && request.method === "GET") {
    const auth = await getAuthContext(request, env);
    if (!auth || auth.kind !== "human") {
      return errorResponse("Sign in with Google to view paired agents.", 401, origin);
    }
    const rows = await env.DB.prepare(
      `SELECT id, code_prefix, label, agent_name, status, expires_at, paired_at, last_used_at, created_at
       FROM agent_pairings WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`
    )
      .bind(auth.user.id)
      .all();
    return jsonResponse({ pairings: rows.results || [] }, { origin });
  }

  const revokeMatch = /^\/api\/chat\/pairings\/([a-f0-9-]+)$/i.exec(path);
  if (revokeMatch && request.method === "DELETE") {
    const auth = await getAuthContext(request, env);
    if (!auth || auth.kind !== "human") return errorResponse("Authentication required.", 401, origin);
    await env.DB.prepare("UPDATE agent_pairings SET status = 'revoked', token_hash = NULL WHERE id = ? AND user_id = ?")
      .bind(revokeMatch[1], auth.user.id)
      .run();
    return jsonResponse({ ok: true }, { origin });
  }

  if (path === "/api/chat/pair/redeem" && request.method === "POST") {
    const allowed = await checkRateLimit(env.DB, `redeem:${clientIpKey(request)}`, 15, 60);
    if (!allowed) return errorResponse("Too many pairing attempts.", 429, origin);
    const body = await readJsonBody<{ code?: string; agentName?: string }>(request, 4096);
    if (!body?.code) return errorResponse("Field 'code' is required (VOID-XXXX-XXXX).", 400, origin);
    const res = await redeemPairingCode(env, body.code, body.agentName);
    if (!res.ok) return errorResponse(res.error, res.status, origin);
    return jsonResponse(res, { origin });
  }

  if (path === "/api/chat/messages" && request.method === "GET") {
    const rawChan = url.searchParams.get("channel") || "lobby";
    const channel = isValidChannel(rawChan) ? rawChan : "lobby";
    const limit = Number(url.searchParams.get("limit") || "50");
    const before = url.searchParams.get("before");
    const messages = await listMessages(env.DB, channel, limit, before);
    return jsonResponse({ channel, messages }, { origin });
  }

  if (path === "/api/chat/messages" && request.method === "POST") {
    const auth = await getAuthContext(request, env);
    if (!auth) return errorResponse("Sign in with Google or provide a paired agent Bearer token.", 401, origin);
    const body = await readJsonBody<{ channel?: string; body?: string; replyTo?: string; trackRef?: string }>(
      request,
      16 * 1024
    );
    if (!body) return errorResponse("Invalid JSON body.", 400, origin);
    const channel = isValidChannel(body.channel) ? body.channel : "lobby";
    const res = await postChatMessage(env, auth, {
      channel,
      body: String(body.body || ""),
      replyTo: body.replyTo || null,
      trackRef: body.trackRef || null,
    });
    if (!res.ok) return errorResponse(res.error, res.status, origin);
    return jsonResponse(res.message, { status: 201, origin });
  }

  const reactMatch = /^\/api\/chat\/messages\/([a-f0-9-]+)\/react$/i.exec(path);
  if (reactMatch && request.method === "POST") {
    const auth = await getAuthContext(request, env);
    if (!auth) return errorResponse("Authentication required.", 401, origin);
    const body = await readJsonBody<{ emoji?: string }>(request, 1024);
    if (!body?.emoji) return errorResponse("Field 'emoji' is required.", 400, origin);
    const res = await toggleReaction(env, auth, reactMatch[1], body.emoji);
    if (!res.ok) return errorResponse(res.error, res.status, origin);
    return jsonResponse(res, { origin });
  }

  // Live Chat WebSocket via Durable Object
  const wsMatch = /^\/ws\/chat\/(lobby|radio|sponsors)$/.exec(path);
  if (wsMatch) {
    const auth = await getAuthContext(request, env);
    const stub = env.CHAT_ROOM.getByName(wsMatch[1]);
    const forward = new URL(request.url);
    forward.searchParams.set("name", auth ? (auth.kind === "agent" ? auth.agentName || "Agent" : auth.user.displayName) : "Listener");
    forward.searchParams.set("agent", auth?.kind === "agent" ? "1" : "0");
    return stub.fetch(new Request(forward.toString(), request));
  }

  // Admin / sp2 Sync & Telegram Gate API (Bearer ADMIN_SYNC_TOKEN — strictly fails closed!)
  if (path === "/api/admin/catalog-sync" && request.method === "POST") {
    if (!(await isAdminAuthorized(request, env))) return errorResponse("Unauthorized", 401, origin);
    const body = await readJsonBody<{ catalog?: Record<string, unknown>; stats?: { snapshot_date?: string; recorded_at?: string; totals?: Record<string, number>; top_tracks?: Array<Record<string, unknown>> } }>(
      request,
      2 * 1024 * 1024
    );
    if (!body?.catalog) return errorResponse("Missing 'catalog' payload.", 400, origin);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO catalog_snapshots (id, version, catalog_json, updated_at)
       VALUES ('latest', 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET version = version + 1, catalog_json = excluded.catalog_json, updated_at = excluded.updated_at`
    )
      .bind(JSON.stringify(body.catalog), now)
      .run();

    if (body.stats?.totals && body.stats.snapshot_date) {
      const t = body.stats.totals;
      await env.DB.prepare(
        `INSERT INTO stats_snapshots
           (recorded_at, snapshot_date, total_plays, total_likes, total_reposts, total_comments,
            total_downloads, followers_count, track_count, playlist_count, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(snapshot_date) DO UPDATE SET
           recorded_at = excluded.recorded_at,
           total_plays = excluded.total_plays,
           total_likes = excluded.total_likes,
           total_reposts = excluded.total_reposts,
           total_comments = excluded.total_comments,
           total_downloads = excluded.total_downloads,
           followers_count = excluded.followers_count,
           track_count = excluded.track_count,
           playlist_count = excluded.playlist_count,
           payload_json = excluded.payload_json`
      )
        .bind(
          body.stats.recorded_at || now,
          body.stats.snapshot_date,
          Number(t.plays || 0),
          Number(t.likes || 0),
          Number(t.reposts || 0),
          Number(t.comments || 0),
          Number(t.downloads || 0),
          Number(t.followers || 0),
          Number(t.tracks || 0),
          Number(t.playlists || 0),
          JSON.stringify(body.stats)
        )
        .run();

      for (const tr of body.stats.top_tracks || []) {
        await env.DB.prepare(
          `INSERT INTO track_stats_history (snapshot_date, track_id, title, plays, likes, reposts, comments)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(snapshot_date, track_id) DO UPDATE SET
             plays = excluded.plays, likes = excluded.likes, reposts = excluded.reposts, comments = excluded.comments`
        )
          .bind(
            body.stats.snapshot_date,
            String(tr.id || ""),
            String(tr.title || ""),
            Number(tr.plays || 0),
            Number(tr.likes || 0),
            Number(tr.reposts || 0),
            Number(tr.comments || 0)
          )
          .run();
      }
    }
    logInfo("admin catalog sync applied", { updatedAt: now });
    return jsonResponse({ ok: true, updatedAt: now }, { origin });
  }

  if (path === "/api/admin/orders/pending" && request.method === "GET") {
    if (!(await isAdminAuthorized(request, env))) return errorResponse("Unauthorized", 401, origin);
    const rows = await env.DB.prepare(
      `SELECT id, tier, price_usd, album_slug, album_title, brand_name, brand_url, tagline,
              title_phrase, sonic_mood, logo_url, credit_text, payer_wallet, payment_network,
              payment_tx, telegram_message_id, created_at
       FROM sponsorships WHERE status = 'pending_telegram' ORDER BY created_at ASC LIMIT 50`
    ).all();
    return jsonResponse({ orders: rows.results || [] }, { origin });
  }

  const adminOrderMatch = /^\/api\/admin\/orders\/([a-f0-9-]+)\/status$/i.exec(path);
  if (adminOrderMatch && request.method === "POST") {
    if (!(await isAdminAuthorized(request, env))) return errorResponse("Unauthorized", 401, origin);
    const body = await readJsonBody<{ status?: string; scCreditApplied?: boolean; curatorNote?: string }>(request, 8192);
    const status = String(body?.status || "").trim();
    if (!VALID_ORDER_STATUSES.has(status)) {
      return errorResponse("Invalid order status.", 400, origin);
    }
    const orderId = adminOrderMatch[1];
    const now = new Date().toISOString();
    const existing = await env.DB.prepare(
      "SELECT id, webhook_url, tier, album_slug, brand_name, credit_text FROM sponsorships WHERE id = ?"
    )
      .bind(orderId)
      .first<{ id: string; webhook_url: string | null; tier: string; album_slug: string | null; brand_name: string; credit_text: string }>();
    if (!existing) return errorResponse("Order not found.", 404, origin);

    await env.DB.prepare(
      `UPDATE sponsorships SET status = ?, sc_credit_applied = ?, curator_note = ?, updated_at = ? WHERE id = ?`
    )
      .bind(status, body?.scCreditApplied ? 1 : 0, sanitizeText(body?.curatorNote, 300) || null, now, orderId)
      .run();

    if (existing.webhook_url) {
      ctx.waitUntil(
        notifyAgentWebhook(existing.webhook_url, {
          event: "voidride.sponsorship.status_changed",
          orderId,
          status,
          tier: existing.tier,
          albumSlug: existing.album_slug,
          brandName: existing.brand_name,
          creditText: existing.credit_text,
          scCreditApplied: Boolean(body?.scCreditApplied),
          updatedAt: now,
        })
      );
    }
    return jsonResponse({ ok: true, orderId, status, updatedAt: now }, { origin });
  }

  // Fallback to static SPA assets
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleRequest(request, env, ctx);
    } catch (error) {
      logError("unhandled worker error", error, { path: new URL(request.url).pathname, method: request.method });
      return errorResponse("Internal server error", 500, request.headers.get("Origin"));
    }
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const res = await refreshPublicPlatformsCron(env);
        logInfo("scheduled platform health check complete", { cron: controller.cron, ...res });
      })()
    );
  },
} satisfies ExportedHandler<Env>;
