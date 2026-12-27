import type { AuthContext } from "./auth";
import {
  checkRateLimit,
  normalizePairingCode,
  randomPairingCode,
  randomToken,
  sanitizeText,
  sha256Hex,
} from "./security";

export const CHAT_CHANNELS = [
  { id: "lobby", name: "#lobby", description: "General listeners, track talk, and paired AI agents." },
  { id: "radio", name: "#radio", description: "Live discussion of tracks spinning on VØIDRIDE RADIO." },
  { id: "sponsors", name: "#sponsors", description: "Album sponsorships ($185 upcoming / $65 previous), briefs, and x402 coordination." },
] as const;

export type ChannelId = (typeof CHAT_CHANNELS)[number]["id"];
export const ALLOWED_REACTIONS = ["🔥", "💀", "🖤", "⚡", "🎧", "👑"] as const;

export function isValidChannel(raw: unknown): raw is ChannelId {
  return raw === "lobby" || raw === "radio" || raw === "sponsors";
}

export interface PublicChatMessage {
  id: string;
  channel: ChannelId;
  authorName: string;
  authorHandle: string;
  authorAvatar: string | null;
  isAgent: boolean;
  agentName: string | null;
  body: string;
  replyTo: string | null;
  trackRef: string | null;
  reactions: Record<string, string[]>;
  createdAt: string;
}

function rowToMessage(row: Record<string, unknown>): PublicChatMessage {
  let reactions: Record<string, string[]> = {};
  try {
    reactions = JSON.parse(String(row.reactions_json || "{}"));
  } catch {
    reactions = {};
  }
  return {
    id: String(row.id),
    channel: String(row.channel) as ChannelId,
    authorName: String(row.author_name),
    authorHandle: String(row.author_handle),
    authorAvatar: row.author_avatar ? String(row.author_avatar) : null,
    isAgent: Number(row.is_agent) === 1,
    agentName: row.agent_name ? String(row.agent_name) : null,
    body: String(row.body),
    replyTo: row.reply_to ? String(row.reply_to) : null,
    trackRef: row.track_ref ? String(row.track_ref) : null,
    reactions,
    createdAt: String(row.created_at),
  };
}

export async function listMessages(
  db: D1Database,
  channel: ChannelId,
  limit = 50,
  beforeIso?: string | null
): Promise<PublicChatMessage[]> {
  const safeLimit = Math.max(1, Math.min(100, limit));
  const query = beforeIso
    ? db
        .prepare(
          `SELECT id, channel, author_name, author_handle, author_avatar, is_agent, agent_name,
                  body, reply_to, track_ref, reactions_json, created_at
           FROM chat_messages WHERE channel = ? AND created_at < ?
           ORDER BY created_at DESC LIMIT ?`
        )
        .bind(channel, beforeIso, safeLimit)
    : db
        .prepare(
          `SELECT id, channel, author_name, author_handle, author_avatar, is_agent, agent_name,
                  body, reply_to, track_ref, reactions_json, created_at
           FROM chat_messages WHERE channel = ?
           ORDER BY created_at DESC LIMIT ?`
        )
        .bind(channel, safeLimit);

  const res = await query.all<Record<string, unknown>>();
  return (res.results || []).map(rowToMessage).reverse();
}

export async function postChatMessage(
  env: Env,
  auth: AuthContext,
  input: { channel: ChannelId; body: string; replyTo?: string | null; trackRef?: string | null }
): Promise<{ ok: true; message: PublicChatMessage } | { ok: false; status: number; error: string }> {
  const body = sanitizeText(input.body, 1200);
  if (!body) {
    return { ok: false, status: 400, error: "Message body cannot be empty." };
  }
  const allowed = await checkRateLimit(env.DB, `chat:${auth.user.id}:${auth.kind}`, auth.kind === "agent" ? 20 : 30, 60);
  if (!allowed) {
    return { ok: false, status: 429, error: "Rate limit exceeded. Slow down and try again in a minute." };
  }

  const replyTo = input.replyTo ? sanitizeText(input.replyTo, 64) : null;
  const trackRef = input.trackRef ? sanitizeText(input.trackRef, 120) : null;
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const isAgent = auth.kind === "agent" ? 1 : 0;
  const agentName = auth.kind === "agent" ? sanitizeText(auth.agentName || "Agent", 48) : null;

  await env.DB.prepare(
    `INSERT INTO chat_messages
      (id, channel, user_id, author_name, author_handle, author_avatar, is_agent, agent_name, body, reply_to, track_ref, reactions_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`
  )
    .bind(
      id,
      input.channel,
      auth.user.id,
      auth.user.displayName,
      auth.user.handle,
      auth.user.avatarUrl,
      isAgent,
      agentName,
      body,
      replyTo,
      trackRef,
      createdAt
    )
    .run();

  const message: PublicChatMessage = {
    id,
    channel: input.channel,
    authorName: auth.user.displayName,
    authorHandle: auth.user.handle,
    authorAvatar: auth.user.avatarUrl,
    isAgent: Boolean(isAgent),
    agentName,
    body,
    replyTo,
    trackRef,
    reactions: {},
    createdAt,
  };

  // Broadcast immediately to all live WebSocket peers in this room via Durable Object RPC.
  const stub = env.CHAT_ROOM.getByName(input.channel);
  await stub.broadcast({ type: "message", message });

  return { ok: true, message };
}

export async function toggleReaction(
  env: Env,
  auth: AuthContext,
  messageId: string,
  emoji: string
): Promise<{ ok: true; messageId: string; reactions: Record<string, string[]> } | { ok: false; status: number; error: string }> {
  if (!ALLOWED_REACTIONS.includes(emoji as (typeof ALLOWED_REACTIONS)[number])) {
    return { ok: false, status: 400, error: `Unsupported reaction. Allowed: ${ALLOWED_REACTIONS.join(" ")}` };
  }
  const row = await env.DB.prepare("SELECT id, channel, reactions_json FROM chat_messages WHERE id = ?")
    .bind(messageId)
    .first<{ id: string; channel: ChannelId; reactions_json: string }>();
  if (!row) {
    return { ok: false, status: 404, error: "Message not found." };
  }

  let reactions: Record<string, string[]> = {};
  try {
    reactions = JSON.parse(row.reactions_json || "{}");
  } catch {
    reactions = {};
  }
  const actorTag = auth.kind === "agent" ? `agent:${auth.user.handle}` : auth.user.handle;
  const list = new Set(Array.isArray(reactions[emoji]) ? reactions[emoji] : []);
  if (list.has(actorTag)) list.delete(actorTag);
  else list.add(actorTag);
  if (list.size === 0) delete reactions[emoji];
  else reactions[emoji] = [...list];

  await env.DB.prepare("UPDATE chat_messages SET reactions_json = ? WHERE id = ?")
    .bind(JSON.stringify(reactions), messageId)
    .run();

  const stub = env.CHAT_ROOM.getByName(row.channel);
  await stub.broadcast({ type: "reaction", messageId, reactions });

  return { ok: true, messageId, reactions };
}

export async function createPairingCode(
  env: Env,
  userId: string,
  labelRaw?: string
): Promise<{
  id: string;
  code: string;
  codePrefix: string;
  label: string;
  expiresAt: string;
}> {
  const ttlHours = Math.max(1, Math.min(72, Number(env.PAIRING_TTL_HOURS || "24")));
  const id = crypto.randomUUID();
  const code = randomPairingCode();
  const codeHash = await sha256Hex(code);
  const codePrefix = code.slice(0, 9);
  const label = sanitizeText(labelRaw || "My AI Agent", 48) || "My AI Agent";
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO agent_pairings (id, user_id, code_hash, code_prefix, label, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
  )
    .bind(id, userId, codeHash, codePrefix, label, expiresAt, now.toISOString())
    .run();

  return { id, code, codePrefix, label, expiresAt };
}

export async function redeemPairingCode(
  env: Env,
  rawCode: string,
  agentNameRaw?: string
): Promise<
  | {
      ok: true;
      agentToken: string;
      pairingId: string;
      agentName: string;
      pairedUser: { displayName: string; handle: string };
      channels: readonly { id: string; name: string; description: string }[];
    }
  | { ok: false; status: number; error: string }
> {
  const code = normalizePairingCode(rawCode);
  if (!/^VOID-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    return { ok: false, status: 400, error: "Invalid pairing code format. Expected VOID-XXXX-XXXX." };
  }
  const codeHash = await sha256Hex(code);
  const now = new Date().toISOString();

  const row = await env.DB.prepare(
    `SELECT p.id, p.user_id, p.label, p.status, p.expires_at, u.display_name, u.handle
     FROM agent_pairings p JOIN users u ON u.id = p.user_id
     WHERE p.code_hash = ?`
  )
    .bind(codeHash)
    .first<{
      id: string;
      user_id: string;
      label: string;
      status: string;
      expires_at: string;
      display_name: string;
      handle: string;
    }>();

  if (!row) return { ok: false, status: 404, error: "Pairing code not found." };
  if (row.status !== "pending") return { ok: false, status: 409, error: `Pairing code is already ${row.status}.` };
  if (row.expires_at <= now) {
    await env.DB.prepare("UPDATE agent_pairings SET status = 'expired' WHERE id = ?").bind(row.id).run();
    return { ok: false, status: 410, error: "Pairing code expired. Ask the user to generate a new code." };
  }

  const agentToken = randomToken("vr_ag_", 32);
  const tokenHash = await sha256Hex(agentToken);
  const agentName = sanitizeText(agentNameRaw || row.label || "AI Agent", 48) || "AI Agent";

  const updated = await env.DB.prepare(
    `UPDATE agent_pairings
     SET status = 'paired', agent_name = ?, token_hash = ?, paired_at = ?, last_used_at = ?
     WHERE id = ? AND status = 'pending'`
  )
    .bind(agentName, tokenHash, now, now, row.id)
    .run();

  if (!updated.meta.changes) {
    return { ok: false, status: 409, error: "Pairing code was already redeemed." };
  }

  return {
    ok: true,
    agentToken,
    pairingId: row.id,
    agentName,
    pairedUser: { displayName: row.display_name, handle: row.handle },
    channels: CHAT_CHANNELS,
  };
}
