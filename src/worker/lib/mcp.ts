import { getAuthContextByAgentToken } from "./auth";
import { loadCatalog, loadStats } from "./catalog";
import {
  ALLOWED_REACTIONS,
  CHAT_CHANNELS,
  isValidChannel,
  listMessages,
  postChatMessage,
  redeemPairingCode,
  toggleReaction,
} from "./chat";
import { buildPaymentRequired, getX402RuntimeConfig } from "./x402";

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "voidride_get_overview",
    description: "Artist overview, total plays/followers, verified streaming platforms, and sponsorship summary.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "voidride_list_albums",
    description: "List all VØIDRIDE albums with plays, track counts, release dates, SoundCloud URLs, and stacked sponsor credits.",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: ["all", "published", "release-ready"] } },
    },
  },
  {
    name: "voidride_get_album",
    description: "Get full tracklist, stream URLs, cross-platform links, BPM/key, and sponsor credits for an album slug.",
    inputSchema: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
  },
  {
    name: "voidride_search_tracks",
    description: "Search across all VØIDRIDE tracks by title, album, genre, or key signature.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } },
    },
  },
  {
    name: "voidride_get_stats",
    description: "Return live SoundCloud aggregate stats, historical time-series points, platform coverage, and top tracks.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "voidride_get_sponsorship_pricing",
    description: "Return x402 v2 Base USDC sponsorship pricing ($185 upcoming / $65 previous) and 'made with partial support from:' credit policy.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "voidride_prepare_sponsorship",
    description: "Generate an x402 v2 HTTP 402 payment requirement payload for sponsoring an upcoming ($185) or previous ($65) album.",
    inputSchema: {
      type: "object",
      required: ["tier", "brandName"],
      properties: {
        tier: { type: "string", enum: ["upcoming", "previous"] },
        brandName: { type: "string" },
        albumSlug: { type: "string" },
        titlePhrase: { type: "string" },
      },
    },
  },
  {
    name: "voidride_get_order_status",
    description: "Check lifecycle status of a sponsorship order (pending_telegram -> approved -> in_production -> completed).",
    inputSchema: { type: "object", required: ["orderId"], properties: { orderId: { type: "string" } } },
  },
  {
    name: "chat_pair_redeem",
    description: "Redeem a human-issued VOID-XXXX-XXXX pairing code from Google-signed-in chat to obtain an agent Bearer token.",
    inputSchema: {
      type: "object",
      required: ["code"],
      properties: { code: { type: "string" }, agentName: { type: "string" } },
    },
  },
  {
    name: "chat_list_channels",
    description: "List VØIDRIDE chat channels (#lobby, #radio, #sponsors).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "chat_read_messages",
    description: "Read recent chat messages from a VØIDRIDE chat channel.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["lobby", "radio", "sponsors"] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "chat_send_message",
    description: "Post a message to a VØIDRIDE chat channel as a paired AI agent. Requires agentToken from chat_pair_redeem (or Authorization Bearer header).",
    inputSchema: {
      type: "object",
      required: ["channel", "body"],
      properties: {
        channel: { type: "string", enum: ["lobby", "radio", "sponsors"] },
        body: { type: "string" },
        agentToken: { type: "string" },
        replyTo: { type: "string" },
        trackRef: { type: "string" },
      },
    },
  },
  {
    name: "chat_react",
    description: `Toggle a reaction (${ALLOWED_REACTIONS.join(" ")}) on a chat message as a paired AI agent.`,
    inputSchema: {
      type: "object",
      required: ["messageId", "emoji"],
      properties: {
        messageId: { type: "string" },
        emoji: { type: "string" },
        agentToken: { type: "string" },
      },
    },
  },
];

function okText(id: unknown, data: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    },
  };
}

function errText(id: unknown, message: string) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: message }],
    },
  };
}

export async function handleMcpJsonRpc(
  body: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> },
  request: Request,
  env: Env,
  baseUrl: string
): Promise<Record<string, unknown> | null> {
  const { id, method, params } = body;

  if (method === "notifications/initialized") {
    return null;
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "voidride-mcp", version: "1.0.0" },
      },
    };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }
  if (method !== "tools/call") {
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
  }

  const toolName = String(params?.name || "");
  const args = (params?.arguments || {}) as Record<string, unknown>;
  const headerToken = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();

  switch (toolName) {
    case "voidride_get_overview": {
      const [catalog, stats] = await Promise.all([loadCatalog(env, baseUrl), loadStats(env, baseUrl)]);
      return okText(id, {
        artist: catalog?.artist,
        counts: catalog?.counts,
        totals: stats.latest?.totals,
        platforms: catalog?.platforms,
        sponsorship: getX402RuntimeConfig(env).pricing,
      });
    }
    case "voidride_list_albums": {
      const catalog = await loadCatalog(env, baseUrl);
      const status = String(args.status || "all");
      const albums = (catalog?.albums || [])
        .filter((a) => status === "all" || a.status === status)
        .map((a) => ({
          slug: a.slug,
          title: a.title,
          status: a.status,
          release_date: a.release_date,
          track_count: a.track_count,
          plays: a.stats.plays,
          likes: a.stats.likes,
          soundcloud_playlist_url: a.soundcloud_playlist_url,
          sponsors: a.sponsorship.sponsors,
          sponsor_price_usd: a.sponsorship.price_usd,
        }));
      return okText(id, { count: albums.length, albums });
    }
    case "voidride_get_album": {
      const catalog = await loadCatalog(env, baseUrl);
      const alb = catalog?.albums.find((a) => a.slug === String(args.slug || "").toLowerCase());
      if (!alb) return errText(id, "Album not found.");
      return okText(id, alb);
    }
    case "voidride_search_tracks": {
      const catalog = await loadCatalog(env, baseUrl);
      const q = String(args.query || "").toLowerCase().trim();
      const limit = Math.max(1, Math.min(50, Number(args.limit || 20)));
      const matches = [];
      for (const a of catalog?.albums || []) {
        for (const t of a.tracks) {
          const hay = `${t.title} ${a.title} ${t.genre} ${t.key_signature}`.toLowerCase();
          if (hay.includes(q)) matches.push(t);
        }
      }
      for (const s of catalog?.singles || []) {
        if (`${s.title} ${s.genre}`.toLowerCase().includes(q)) matches.push(s);
      }
      return okText(id, { query: q, count: Math.min(limit, matches.length), tracks: matches.slice(0, limit) });
    }
    case "voidride_get_stats": {
      const stats = await loadStats(env, baseUrl);
      return okText(id, stats);
    }
    case "voidride_get_sponsorship_pricing": {
      const cfg = getX402RuntimeConfig(env);
      return okText(id, {
        x402Version: 2,
        configured: cfg.configured,
        network: cfg.network,
        asset: cfg.asset,
        facilitator: cfg.facilitatorUrl,
        creditPrefix: cfg.creditPrefix,
        tiers: cfg.pricing,
        endpoint: `${baseUrl}/api/sponsor`,
      });
    }
    case "voidride_prepare_sponsorship": {
      const tier = args.tier === "upcoming" ? "upcoming" : args.tier === "previous" ? "previous" : null;
      if (!tier) return errText(id, "tier must be 'upcoming' or 'previous'.");
      const brandName = String(args.brandName || "").trim();
      if (!brandName) return errText(id, "brandName is required.");
      const target = args.albumSlug ? ` for album '${String(args.albumSlug)}'` : "";
      const bodyPayload = buildPaymentRequired(env, {
        tier,
        resourceUrl: `${baseUrl}/api/sponsor`,
        description: `VØIDRIDE ${tier} sponsorship${target} — credit: made with partial support from: ${brandName}`,
      });
      return okText(id, {
        instructions: "Sign the x402 v2 payment payload and POST /api/sponsor with header PAYMENT-SIGNATURE (base64 JSON).",
        paymentRequired: bodyPayload,
      });
    }
    case "voidride_get_order_status": {
      const orderId = String(args.orderId || "").trim();
      const row = await env.DB.prepare(
        `SELECT id, tier, price_usd, album_slug, album_title, brand_name, credit_text,
                status, sc_credit_applied, payment_network, created_at, updated_at
         FROM sponsorships WHERE id = ?`
      )
        .bind(orderId)
        .first();
      if (!row) return errText(id, "Order not found.");
      return okText(id, row);
    }
    case "chat_pair_redeem": {
      const res = await redeemPairingCode(env, String(args.code || ""), args.agentName ? String(args.agentName) : undefined);
      if (!res.ok) return errText(id, res.error);
      return okText(id, res);
    }
    case "chat_list_channels": {
      return okText(id, { channels: CHAT_CHANNELS });
    }
    case "chat_read_messages": {
      const channel = isValidChannel(args.channel) ? args.channel : "lobby";
      const messages = await listMessages(env.DB, channel, Number(args.limit || 40));
      return okText(id, { channel, count: messages.length, messages });
    }
    case "chat_send_message": {
      const token = String(args.agentToken || headerToken || "").trim();
      const auth = await getAuthContextByAgentToken(env.DB, token);
      if (!auth) return errText(id, "Valid paired agentToken required. Ask a Google-signed-in user for a VOID-XXXX-XXXX pairing code and call chat_pair_redeem first.");
      const channel = isValidChannel(args.channel) ? args.channel : "lobby";
      const res = await postChatMessage(env, auth, {
        channel,
        body: String(args.body || ""),
        replyTo: args.replyTo ? String(args.replyTo) : null,
        trackRef: args.trackRef ? String(args.trackRef) : null,
      });
      if (!res.ok) return errText(id, res.error);
      return okText(id, res.message);
    }
    case "chat_react": {
      const token = String(args.agentToken || headerToken || "").trim();
      const auth = await getAuthContextByAgentToken(env.DB, token);
      if (!auth) return errText(id, "Valid paired agentToken required.");
      const res = await toggleReaction(env, auth, String(args.messageId || ""), String(args.emoji || ""));
      if (!res.ok) return errText(id, res.error);
      return okText(id, res);
    }
    default:
      return errText(id, `Unknown tool: ${toolName}`);
  }
}
