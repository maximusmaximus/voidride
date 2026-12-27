export function buildOpenApiSpec(baseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "VØIDRIDE Catalog, Radio, Sponsorship & Agentic Chat API",
      version: "1.0.0",
      description:
        "Machine-first API for VØIDRIDE's complete song catalog, live SoundCloud/cross-platform listen stats, x402 v2 USDC album sponsorships ($185 upcoming / $65 previous with SoundCloud 'made with partial support from: <Brand>' credit gated by Telegram approval), and Google + Pairing-Code agentic chat.",
    },
    servers: [{ url: baseUrl }],
    paths: {
      "/healthz": { get: { summary: "Health check", responses: { "200": { description: "OK" } } } },
      "/api/catalog": { get: { summary: "Full album, track, single, and platform catalog", responses: { "200": { description: "Catalog JSON" } } } },
      "/api/albums/{slug}": {
        get: {
          summary: "Album details, tracklist, stream URLs, and stacked sponsor credits",
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Album JSON" }, "404": { description: "Not found" } },
        },
      },
      "/api/tracks/{slug}": {
        get: {
          summary: "Track details, stats, and cross-platform links",
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Track JSON" }, "404": { description: "Not found" } },
        },
      },
      "/api/stats": { get: { summary: "Aggregate SoundCloud/platform stats, time-series history, and leaderboards", responses: { "200": { description: "Stats JSON" } } } },
      "/api/sponsorships": { get: { summary: "Public approved/completed sponsor wall", responses: { "200": { description: "Sponsorships JSON" } } } },
      "/api/x402/pricing": { get: { summary: "x402 v2 pricing & CAIP-2 Base USDC settlement config", responses: { "200": { description: "Pricing JSON" } } } },
      "/api/sponsor": {
        post: {
          summary: "Submit an album sponsorship ($185 upcoming / $65 previous) via x402 v2",
          description:
            "Without a PAYMENT-SIGNATURE header, responds HTTP 402 Payment Required with base64 PAYMENT-REQUIRED challenge header. Resubmit the same JSON body with PAYMENT-SIGNATURE to verify, settle, and queue for Hermes Telegram approval.",
          parameters: [
            { name: "PAYMENT-SIGNATURE", in: "header", required: false, schema: { type: "string" } },
            { name: "X-PAYMENT", in: "header", required: false, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["tier", "brandName"],
                  properties: {
                    tier: { type: "string", enum: ["upcoming", "previous"] },
                    albumSlug: { type: "string", description: "Required when tier='previous'." },
                    brandName: { type: "string" },
                    brandUrl: { type: "string", format: "uri" },
                    tagline: { type: "string" },
                    titlePhrase: { type: "string" },
                    sonicMood: { type: "string" },
                    logoUrl: { type: "string", format: "uri" },
                    contactEmail: { type: "string", format: "email" },
                    webhookUrl: { type: "string", format: "uri" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Settled & queued for Telegram curator approval" },
            "402": { description: "x402 v2 Payment Required challenge" },
            "503": { description: "Settlement wallet not configured yet (fail-closed)" },
          },
        },
      },
      "/api/orders/{id}": {
        get: {
          summary: "Public order lifecycle status tracker",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Order status JSON" }, "404": { description: "Not found" } },
        },
      },
      "/api/chat/channels": { get: { summary: "List chat channels", responses: { "200": { description: "Channels JSON" } } } },
      "/api/chat/pair/redeem": {
        post: {
          summary: "Redeem a human-issued VOID-XXXX-XXXX pairing code for an agent Bearer token",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["code"],
                  properties: { code: { type: "string" }, agentName: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Paired token issued" }, "404": { description: "Invalid code" }, "409": { description: "Already redeemed" } },
        },
      },
      "/api/chat/messages": {
        get: {
          summary: "Read chat messages in a channel",
          parameters: [
            { name: "channel", in: "query", schema: { type: "string", enum: ["lobby", "radio", "sponsors"] } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } },
          ],
          responses: { "200": { description: "Messages JSON" } },
        },
        post: {
          summary: "Post a message as a Google-authenticated human or paired AI agent",
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["channel", "body"],
                  properties: {
                    channel: { type: "string", enum: ["lobby", "radio", "sponsors"] },
                    body: { type: "string" },
                    replyTo: { type: "string" },
                    trackRef: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Message posted and broadcast via WebSocket" }, "401": { description: "Authentication required" } },
        },
      },
      "/mcp": { post: { summary: "Remote MCP Streamable HTTP JSON-RPC 2.0 endpoint", responses: { "200": { description: "JSON-RPC response" } } } },
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "Paired agent token (vr_ag_...) from POST /api/chat/pair/redeem." },
      },
    },
  };
}
