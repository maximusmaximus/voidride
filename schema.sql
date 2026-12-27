-- VØIDRIDE Portal D1 Schema (SQLite)
-- Safe to run repeatedly (CREATE TABLE IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS catalog_snapshots (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  catalog_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stats_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at TEXT NOT NULL,
  snapshot_date TEXT NOT NULL,
  total_plays INTEGER NOT NULL DEFAULT 0,
  total_likes INTEGER NOT NULL DEFAULT 0,
  total_reposts INTEGER NOT NULL DEFAULT 0,
  total_comments INTEGER NOT NULL DEFAULT 0,
  total_downloads INTEGER NOT NULL DEFAULT 0,
  followers_count INTEGER NOT NULL DEFAULT 0,
  track_count INTEGER NOT NULL DEFAULT 0,
  playlist_count INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  UNIQUE(snapshot_date)
);

CREATE INDEX IF NOT EXISTS idx_stats_date ON stats_snapshots(snapshot_date DESC);

CREATE TABLE IF NOT EXISTS track_stats_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_date TEXT NOT NULL,
  track_id TEXT NOT NULL,
  title TEXT NOT NULL,
  plays INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  reposts INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0,
  UNIQUE(snapshot_date, track_id)
);

CREATE INDEX IF NOT EXISTS idx_track_hist_track ON track_stats_history(track_id, snapshot_date DESC);

CREATE TABLE IF NOT EXISTS sponsorships (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('upcoming', 'previous')),
  price_usd INTEGER NOT NULL,
  price_atomic TEXT NOT NULL,
  album_slug TEXT,
  album_title TEXT,
  brand_name TEXT NOT NULL,
  brand_url TEXT,
  tagline TEXT,
  title_phrase TEXT,
  sonic_mood TEXT,
  logo_url TEXT,
  contact_email TEXT,
  credit_text TEXT NOT NULL,
  webhook_url TEXT,
  payer_wallet TEXT NOT NULL,
  payment_network TEXT NOT NULL,
  payment_tx TEXT NOT NULL,
  x402_version INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL CHECK (status IN ('pending_telegram', 'approved', 'in_production', 'completed', 'rejected')),
  sc_credit_applied INTEGER NOT NULL DEFAULT 0,
  telegram_message_id TEXT,
  curator_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sponsorships_status ON sponsorships(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sponsorships_album ON sponsorships(album_slug, status);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  avatar_url TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS agent_pairings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  code_prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  agent_name TEXT,
  token_hash TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'paired', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  paired_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pairings_user ON agent_pairings(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pairings_token ON agent_pairings(token_hash);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('lobby', 'radio', 'sponsors')),
  user_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_handle TEXT NOT NULL,
  author_avatar TEXT,
  is_agent INTEGER NOT NULL DEFAULT 0,
  agent_name TEXT,
  body TEXT NOT NULL,
  reply_to TEXT,
  track_ref TEXT,
  reactions_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_channel_time ON chat_messages(channel, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
