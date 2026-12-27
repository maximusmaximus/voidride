#!/usr/bin/env node
// Comprehensive live smoke test against a running Cloudflare Worker (`wrangler dev` or deployed URL).
// Usage: node scripts/smoke-worker.mjs [baseUrl] [--test-pairing-local]
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

const baseUrl = (process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "http://127.0.0.1:8787").replace(/\/$/, "");
const testLocalPairing = process.argv.includes("--test-pairing-local");

async function req(path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, opts);
  return res;
}

async function mcp(method, params = {}, headers = {}) {
  const res = await req("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, json: await res.json() };
}

console.log(`Smoking Worker at ${baseUrl}...`);

// 1. Health & Discovery
let r = await req("/healthz");
assert.equal(r.status, 200);
assert.equal((await r.json()).ok, true);

r = await req("/llms.txt");
assert.equal(r.status, 200);
const llms = await r.text();
assert.ok(llms.includes("$185") && llms.includes("$65") && llms.includes("made with partial support from:"));

r = await req("/.well-known/mcp.json");
assert.equal(r.status, 200);
const mcpMeta = await r.json();
assert.equal(mcpMeta.tools.length, 13);

r = await req("/openapi.json");
assert.equal(r.status, 200);
assert.equal((await r.json()).openapi, "3.1.0");

// 2. Real PNG OG image
r = await req("/og/radio.png");
assert.equal(r.status, 200);
assert.equal(r.headers.get("content-type"), "image/png");
const pngBuf = new Uint8Array(await r.arrayBuffer());
assert.deepEqual([...pngBuf.slice(0, 4)], [137, 80, 78, 71]);

// 3. Catalog & Stats
r = await req("/api/catalog");
assert.equal(r.status, 200);
const cat = await r.json();
assert.ok(cat.albums.length >= 35);

r = await req("/api/stats");
assert.equal(r.status, 200);
const st = await r.json();
assert.ok(st.latest.totals.plays > 1000);

// 4. x402 v2 Pricing & HTTP 402 Challenges
r = await req("/api/x402/pricing");
assert.equal(r.status, 200);
const pricing = await r.json();
assert.equal(pricing.x402Version, 2);
assert.equal(pricing.tiers.upcoming.priceUsd, 185);
assert.equal(pricing.tiers.previous.priceUsd, 65);

r = await req("/api/sponsor", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tier: "upcoming", brandName: "TEST BRAND", titlePhrase: "CYBER NIGHT" }),
});
assert.equal(r.status, 402);
const prHeader = r.headers.get("PAYMENT-REQUIRED");
assert.ok(prHeader, "Missing PAYMENT-REQUIRED header on 402");
const decodedUp = JSON.parse(Buffer.from(prHeader, "base64").toString("utf8"));
assert.equal(decodedUp.x402Version, 2);
assert.equal(decodedUp.accepts[0].amount, "185000000");

r = await req("/api/sponsor", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tier: "previous", albumSlug: "basement-bay", brandName: "TEST BRAND" }),
});
assert.equal(r.status, 402);
const decodedPrev = JSON.parse(Buffer.from(r.headers.get("PAYMENT-REQUIRED"), "base64").toString("utf8"));
assert.equal(decodedPrev.accepts[0].amount, "65000000");

// 5. Fail-closed security checks
r = await req("/api/sponsor", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tier: "upcoming", brandName: "BAD", webhookUrl: "http://127.0.0.1:9999/hook" }),
});
assert.equal(r.status, 400, "SSRF loopback webhook must be rejected");

r = await req("/api/admin/orders/pending");
assert.equal(r.status, 401, "Admin endpoint must fail closed without token");

r = await req("/api/chat/messages", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ channel: "lobby", body: "unauth test" }),
});
assert.equal(r.status, 401, "Unauthenticated chat post must be rejected");

// 6. MCP Streamable HTTP
const init = await mcp("initialize");
assert.equal(init.status, 200);
assert.equal(init.json.result.serverInfo.name, "voidride-mcp");

const list = await mcp("tools/list");
assert.equal(list.json.result.tools.length, 13);

const ov = await mcp("tools/call", { name: "voidride_get_overview", arguments: {} });
assert.ok(!ov.json.result.isError);

const prep = await mcp("tools/call", {
  name: "voidride_prepare_sponsorship",
  arguments: { tier: "previous", brandName: "SMOKE CORP", albumSlug: "basement-bay" },
});
assert.ok(!prep.json.result.isError);
assert.ok(prep.json.result.structuredContent.paymentRequired.accepts[0].amount === "65000000");

// 7. Full Local D1 Agentic Chat Pairing Flow (only on local wrangler dev)
if (testLocalPairing) {
  const uid = randomUUID();
  const sid = randomUUID();
  const sessionToken = `vr_s_smoke_${randomUUID().replaceAll("-", "")}`;
  const tokenHash = createHash("sha256").update(sessionToken).digest("hex");
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 3600_000).toISOString();

  const sql = `INSERT INTO users (id, google_sub, email_hash, display_name, handle, role, created_at, last_seen_at) VALUES ('${uid}', 'sub_${uid}', 'eh_${uid}', 'Smoke User', 'smoke-${uid.slice(0, 6)}', 'member', '${now}', '${now}'); INSERT INTO sessions (id, token_hash, user_id, expires_at, created_at) VALUES ('${sid}', '${tokenHash}', '${uid}', '${exp}', '${now}');`;
  execSync(`npx wrangler d1 execute voidride-db --local --command "${sql}"`, { stdio: "pipe" });

  // Human mints pairing code
  const pairRes = await req("/api/chat/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify({ label: "SmokeBot" }),
  });
  assert.equal(pairRes.status, 201);
  const { id: pairingId, code } = await pairRes.json();
  assert.match(code, /^VOID-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  // Agent redeems via MCP
  const redeem = await mcp("tools/call", {
    name: "chat_pair_redeem",
    arguments: { code, agentName: "SmokeAgent" },
  });
  assert.ok(!redeem.json.result.isError, `Redeem failed: ${JSON.stringify(redeem.json)}`);
  const { agentToken } = redeem.json.result.structuredContent;
  assert.ok(agentToken.startsWith("vr_ag_"));

  // Re-redeeming same code must fail (one-time!)
  const reRedeem = await mcp("tools/call", { name: "chat_pair_redeem", arguments: { code } });
  assert.equal(reRedeem.json.result.isError, true);

  // Agent posts via MCP
  const sent = await mcp("tools/call", {
    name: "chat_send_message",
    arguments: { channel: "lobby", body: "Hello from paired agent smoke test!", agentToken },
  });
  assert.ok(!sent.json.result.isError);
  const msg = sent.json.result.structuredContent;
  assert.equal(msg.isAgent, true);
  assert.equal(msg.agentName, "SmokeAgent");

  // Agent reacts via MCP
  const react = await mcp("tools/call", {
    name: "chat_react",
    arguments: { messageId: msg.id, emoji: "🔥", agentToken },
  });
  assert.ok(!react.json.result.isError);
  assert.equal(react.json.result.structuredContent.reactions["🔥"].length, 1);

  // Human reads message & revokes pairing
  const listMsg = await (await req("/api/chat/messages?channel=lobby&limit=10")).json();
  assert.ok(listMsg.messages.some((m) => m.id === msg.id && m.isAgent === true));

  const rev = await req(`/api/chat/pairings/${pairingId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(rev.status, 200);

  // Revoked agent token must now fail
  const afterRevoke = await mcp("tools/call", {
    name: "chat_send_message",
    arguments: { channel: "lobby", body: "should fail", agentToken },
  });
  assert.equal(afterRevoke.json.result.isError, true);

  // Cleanup synthetic smoke rows
  const cleanupSql = `DELETE FROM chat_messages WHERE user_id = '${uid}'; DELETE FROM agent_pairings WHERE user_id = '${uid}'; DELETE FROM sessions WHERE user_id = '${uid}'; DELETE FROM users WHERE id = '${uid}';`;
  execSync(`npx wrangler d1 execute voidride-db --local --command "${cleanupSql}"`, { stdio: "pipe" });
  console.log("Local D1 agentic chat pairing E2E passed & cleaned up!");
}

console.log("ALL Worker smoke tests PASSED!");
