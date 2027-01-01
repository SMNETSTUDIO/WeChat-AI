/**
 * Versioned PostgreSQL migrations embedded in TypeScript so OTA packs remain
 * self-contained under packages/db/src/.
 */

export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    id: "001_pg_init",
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  avatar_url TEXT,
  trust_level INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
  is_super_admin BOOLEAN NOT NULL DEFAULT FALSE,
  auth_provider TEXT NOT NULL DEFAULT 'linuxdo',
  password_hash TEXT,
  invited_by TEXT,
  invite_code_used TEXT,
  is_banned INTEGER NOT NULL DEFAULT 0,
  banned_at TIMESTAMPTZ,
  banned_reason TEXT,
  banned_by TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_admin ON users(is_admin) WHERE is_admin = 1;
CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_super_admin ON users ((1)) WHERE is_super_admin = TRUE;

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  payload_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_expires ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  inviter_user_id TEXT NOT NULL,
  inviter_username TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_by_user_id TEXT,
  used_by_username TEXT,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_invites_inviter ON invites(inviter_user_id);

CREATE TABLE IF NOT EXISTS invite_gen_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invite_gen_user_time ON invite_gen_events(user_id, created_at);

CREATE TABLE IF NOT EXISTS user_llm_providers (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  model TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_llmp_owner ON user_llm_providers(owner_user_id);

CREATE TABLE IF NOT EXISTS bot_accounts (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  account_ref TEXT,
  base_url TEXT,
  updates_cursor TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  proactive_enabled INTEGER NOT NULL DEFAULT 0,
  proactive_idle_hours DOUBLE PRECISION,
  proactive_min_interval_hours DOUBLE PRECISION,
  proactive_max_per_day INTEGER,
  proactive_quiet_hours TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bots_owner ON bot_accounts(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_bots_status ON bot_accounts(status);

CREATE TABLE IF NOT EXISTS bot_credentials (
  bot_id TEXT PRIMARY KEY,
  bot_token_enc TEXT NOT NULL,
  base_url TEXT,
  account_ref TEXT,
  display_name TEXT,
  saved_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_login_sessions (
  session_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_botlogin_owner ON bot_login_sessions(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_botlogin_expires ON bot_login_sessions(expires_at);

CREATE TABLE IF NOT EXISTS personas (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content_policy TEXT NOT NULL DEFAULT 'standard',
  is_default INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  published_version_id TEXT,
  owner_user_id TEXT NOT NULL DEFAULT 'system',
  visibility TEXT NOT NULL DEFAULT 'public',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  use_count INTEGER NOT NULL DEFAULT 0,
  assign_count INTEGER NOT NULL DEFAULT 0,
  fork_count INTEGER NOT NULL DEFAULT 0,
  forked_from_id TEXT,
  forked_from_slug TEXT,
  forked_from_name TEXT,
  system_prompt TEXT,
  mode TEXT NOT NULL DEFAULT 'prompt',
  llm_provider_id TEXT,
  web_search_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_personas_owner ON personas(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_personas_square ON personas(visibility, enabled);

CREATE TABLE IF NOT EXISTS persona_versions (
  id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  system_prompt TEXT NOT NULL,
  graph_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE(persona_id, version)
);

CREATE TABLE IF NOT EXISTS user_persona_library (
  user_id TEXT NOT NULL,
  persona_id TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, persona_id)
);

CREATE TABLE IF NOT EXISTS peers (
  id TEXT PRIMARY KEY,
  bot_account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  display_name TEXT,
  approved INTEGER NOT NULL DEFAULT 0,
  approved_at TIMESTAMPTZ,
  proactive_enabled INTEGER NOT NULL DEFAULT 0,
  last_activity_at TIMESTAMPTZ,
  last_proactive_at TIMESTAMPTZ,
  last_proactive_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE(bot_account_id, peer_id)
);

CREATE INDEX IF NOT EXISTS idx_peers_bot ON peers(bot_account_id);
CREATE INDEX IF NOT EXISTS idx_peers_approved ON peers(approved, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_peers_proactive ON peers(bot_account_id) WHERE proactive_enabled = 1;

CREATE TABLE IF NOT EXISTS peer_assignments (
  bot_account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  persona_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_account_id, peer_id)
);

CREATE TABLE IF NOT EXISTS peer_context_tokens (
  bot_account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  context_token TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_account_id, peer_id)
);

CREATE TABLE IF NOT EXISTS peer_message_counts (
  bot_account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  user_msg_count BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (bot_account_id, peer_id)
);

CREATE TABLE IF NOT EXISTS messages (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  bot_account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  persona_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  context_token TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(bot_account_id, peer_id, seq DESC);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  bot_account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  persona_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(bot_account_id, peer_id, persona_id);

CREATE TABLE IF NOT EXISTS stickers (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  review_status TEXT NOT NULL DEFAULT 'approved',
  reject_reason TEXT,
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stickers_owner ON stickers(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_stickers_review ON stickers(review_status);
CREATE INDEX IF NOT EXISTS idx_stickers_square ON stickers(visibility, review_status, enabled);

CREATE TABLE IF NOT EXISTS sticker_blobs (
  sticker_id TEXT PRIMARY KEY,
  data BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_sticker_library (
  user_id TEXT NOT NULL,
  sticker_id TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, sticker_id)
);

CREATE TABLE IF NOT EXISTS wechat_bind_codes (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS wechat_binds (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  bound_at TIMESTAMPTZ NOT NULL,
  UNIQUE(bot_id, peer_id)
);

CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_user_id TEXT NOT NULL,
  blocked_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (blocker_user_id, blocked_user_id)
);

CREATE TABLE IF NOT EXISTS p2p_connect_requests (
  id TEXT PRIMARY KEY,
  from_bot_id TEXT NOT NULL,
  from_peer_id TEXT NOT NULL,
  from_user_id TEXT NOT NULL,
  from_username TEXT NOT NULL,
  to_bot_id TEXT NOT NULL,
  to_peer_id TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  to_username TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_p2p_req_from ON p2p_connect_requests(from_bot_id, from_peer_id);
CREATE INDEX IF NOT EXISTS idx_p2p_req_to ON p2p_connect_requests(to_bot_id, to_peer_id);

CREATE TABLE IF NOT EXISTS p2p_sessions (
  id TEXT PRIMARY KEY,
  a_bot_id TEXT NOT NULL,
  a_peer_id TEXT NOT NULL,
  a_user_id TEXT NOT NULL,
  a_username TEXT NOT NULL,
  b_bot_id TEXT NOT NULL,
  b_peer_id TEXT NOT NULL,
  b_user_id TEXT NOT NULL,
  b_username TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  last_activity_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_p2p_sess_a ON p2p_sessions(a_bot_id, a_peer_id);
CREATE INDEX IF NOT EXISTS idx_p2p_sess_b ON p2p_sessions(b_bot_id, b_peer_id);

CREATE TABLE IF NOT EXISTS try_chat_sessions (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  persona_id TEXT NOT NULL,
  bot_name TEXT NOT NULL,
  msg_count INTEGER NOT NULL DEFAULT 0,
  messages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trychat_user_exp ON try_chat_sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS ephemeral_counters (
  key TEXT PRIMARY KEY,
  val BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ephemeral_exp ON ephemeral_counters(expires_at);

CREATE TABLE IF NOT EXISTS broadcast_jobs (
  id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  text TEXT NOT NULL,
  scope TEXT NOT NULL,
  bot_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  targets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  recipients_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  stats_json JSONB NOT NULL,
  failures_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  cursor_idx INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_broadcast_created ON broadcast_jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_broadcast_status ON broadcast_jobs(status);

CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT PRIMARY KEY,
  prompt_tokens BIGINT NOT NULL DEFAULT 0,
  completion_tokens BIGINT NOT NULL DEFAULT 0,
  total_tokens BIGINT NOT NULL DEFAULT 0,
  requests BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS usage_daily_users (
  day TEXT NOT NULL,
  user_id TEXT NOT NULL,
  total_tokens BIGINT NOT NULL DEFAULT 0,
  requests BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);

CREATE TABLE IF NOT EXISTS usage_daily_bots (
  day TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  total_tokens BIGINT NOT NULL DEFAULT 0,
  requests BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bot_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_seq ON audit_logs(seq DESC);

CREATE TABLE IF NOT EXISTS ota_releases (
  version TEXT PRIMARY KEY,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  meta_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS ota_blobs (
  sha256 TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ota_worker_jobs (
  worker_id TEXT PRIMARY KEY,
  job_json JSONB,
  status_json JSONB,
  job_expires_at TIMESTAMPTZ,
  status_expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS worker_weights (
  worker_id TEXT PRIMARY KEY,
  percent INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  by_user_id TEXT,
  by_username TEXT,
  last_seen_at TIMESTAMPTZ
);
`,
  },
  {
    id: "002_security_hardening",
    sql: `
WITH ranked AS (
  SELECT version,
         ROW_NUMBER() OVER (ORDER BY created_at DESC, version DESC) AS rn
    FROM ota_releases
   WHERE is_current = TRUE
)
UPDATE ota_releases
   SET is_current = FALSE
 WHERE version IN (SELECT version FROM ranked WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ota_releases_current
  ON ota_releases ((1))
  WHERE is_current = TRUE;
`,
  },
];

export const SCHEMA_SQL = MIGRATIONS[0]!.sql;
