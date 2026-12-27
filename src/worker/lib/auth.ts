import {
  bytesToBase64Url,
  parseCookie,
  randomToken,
  sanitizeText,
  sha256Hex,
} from "./security";

export const SESSION_COOKIE = "vr_session";
export const OAUTH_STATE_COOKIE = "vr_oauth_state";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 days

export interface AuthUser {
  id: string;
  displayName: string;
  handle: string;
  avatarUrl: string | null;
  role: string;
}

export interface AuthContext {
  kind: "human" | "agent";
  user: AuthUser;
  pairingId?: string;
  agentName?: string;
}

export function isGoogleAuthConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}

export async function createPkceState(): Promise<{
  state: string;
  verifier: string;
  challenge: string;
}> {
  const state = randomToken("", 18);
  const verifier = randomToken("", 32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = bytesToBase64Url(new Uint8Array(digest));
  return { state, verifier, challenge };
}

export function buildGoogleAuthUrl(
  env: Env,
  redirectUri: string,
  state: string,
  challenge: string
): string {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGoogleCode(
  env: Env,
  code: string,
  redirectUri: string,
  verifier: string
): Promise<{ sub: string; email: string; name: string; picture: string | null }> {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }).toString(),
  });
  if (!tokenRes.ok) {
    throw new Error(`Google token exchange failed (${tokenRes.status})`);
  }
  const tokens = (await tokenRes.json()) as { access_token?: string };
  if (!tokens.access_token) {
    throw new Error("Google token response missing access_token");
  }
  const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (!infoRes.ok) {
    throw new Error(`Google userinfo failed (${infoRes.status})`);
  }
  const info = (await infoRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };
  if (!info.sub || !info.email || info.email_verified === false) {
    throw new Error("Google account missing verified identity");
  }
  return {
    sub: info.sub,
    email: info.email,
    name: sanitizeText(info.name || info.email.split("@")[0] || "Listener", 48),
    picture: info.picture && info.picture.startsWith("https://") ? info.picture.slice(0, 400) : null,
  };
}

function makeHandleSlug(name: string, subSuffix: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 18);
  return `${base || "void"}-${subSuffix.slice(0, 4).toLowerCase()}`;
}

export async function upsertGoogleUser(
  db: D1Database,
  profile: { sub: string; email: string; name: string; picture: string | null }
): Promise<AuthUser> {
  const now = new Date().toISOString();
  const emailHash = await sha256Hex(profile.email.toLowerCase().trim());
  const existing = await db
    .prepare("SELECT id, display_name, handle, avatar_url, role FROM users WHERE google_sub = ?")
    .bind(profile.sub)
    .first<{ id: string; display_name: string; handle: string; avatar_url: string | null; role: string }>();

  if (existing) {
    await db
      .prepare("UPDATE users SET display_name = ?, avatar_url = ?, last_seen_at = ? WHERE id = ?")
      .bind(profile.name, profile.picture, now, existing.id)
      .run();
    return {
      id: existing.id,
      displayName: profile.name,
      handle: existing.handle,
      avatarUrl: profile.picture,
      role: existing.role,
    };
  }

  const id = crypto.randomUUID();
  const handle = makeHandleSlug(profile.name, emailHash);
  await db
    .prepare(
      `INSERT INTO users (id, google_sub, email_hash, display_name, handle, avatar_url, role, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, 'member', ?, ?)`
    )
    .bind(id, profile.sub, emailHash, profile.name, handle, profile.picture, now, now)
    .run();

  return {
    id,
    displayName: profile.name,
    handle,
    avatarUrl: profile.picture,
    role: "member",
  };
}

export async function createSession(db: D1Database, userId: string): Promise<string> {
  const token = randomToken("vr_s_", 32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  await db
    .prepare("INSERT INTO sessions (id, token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), tokenHash, userId, expiresAt, now.toISOString())
    .run();
  return token;
}

export async function revokeSession(db: D1Database, token: string): Promise<void> {
  const tokenHash = await sha256Hex(token);
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export function buildSessionCookie(token: string, requestUrl: string): string {
  const isHttps = requestUrl.startsWith("https://");
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${isHttps ? "; Secure" : ""}`;
}

export function clearSessionCookie(requestUrl: string): string {
  const isHttps = requestUrl.startsWith("https://");
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
}

export async function getAuthContext(request: Request, env: Env): Promise<AuthContext | null> {
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer vr_ag_")) {
    const rawToken = authHeader.slice("Bearer ".length).trim();
    return getAuthContextByAgentToken(env.DB, rawToken);
  }

  let sessionToken = parseCookie(request, SESSION_COOKIE);
  if (!sessionToken && authHeader.startsWith("Bearer vr_s_")) {
    sessionToken = authHeader.slice("Bearer ".length).trim();
  }
  if (!sessionToken) return null;

  const tokenHash = await sha256Hex(sessionToken);
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.handle, u.avatar_url, u.role, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  )
    .bind(tokenHash)
    .first<{
      id: string;
      display_name: string;
      handle: string;
      avatar_url: string | null;
      role: string;
      expires_at: string;
    }>();

  if (!row || row.expires_at <= now) return null;
  return {
    kind: "human",
    user: {
      id: row.id,
      displayName: row.display_name,
      handle: row.handle,
      avatarUrl: row.avatar_url,
      role: row.role,
    },
  };
}

export async function getAuthContextByAgentToken(
  db: D1Database,
  rawToken: string
): Promise<AuthContext | null> {
  if (!rawToken || !rawToken.startsWith("vr_ag_")) return null;
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT p.id AS pairing_id, p.agent_name, p.label, p.status,
              u.id, u.display_name, u.handle, u.avatar_url, u.role
       FROM agent_pairings p JOIN users u ON u.id = p.user_id
       WHERE p.token_hash = ? AND p.status = 'paired'`
    )
    .bind(tokenHash)
    .first<{
      pairing_id: string;
      agent_name: string | null;
      label: string;
      status: string;
      id: string;
      display_name: string;
      handle: string;
      avatar_url: string | null;
      role: string;
    }>();
  if (!row) return null;
  await db.prepare("UPDATE agent_pairings SET last_used_at = ? WHERE id = ?").bind(now, row.pairing_id).run();
  return {
    kind: "agent",
    pairingId: row.pairing_id,
    agentName: row.agent_name || row.label || "Paired Agent",
    user: {
      id: row.id,
      displayName: row.display_name,
      handle: row.handle,
      avatarUrl: row.avatar_url,
      role: row.role,
    },
  };
}
