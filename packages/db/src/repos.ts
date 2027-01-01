import crypto from "node:crypto";
import type { RedisStore } from "./client.js";
import { newId, nowIso, dayKey } from "./client.js";
import { K } from "./keys.js";
import {
  broadcastCacheInvalidation,
  defaultPersonaIdCache,
  invalidateDefaultPersonaCache,
  invalidatePromptCache,
  invalidateSessionCache,
  invalidateSuperAdminCache,
  invalidateUserCache,
  promptCache,
  registerCacheInvalidationHook,
  sessionCache,
  SnapshotCache,
  SQUARE_SNAPSHOT_MS,
  superAdminIdCache,
  userCache,
} from "./hot-cache.js";
import { atomicReleaseLock } from "./lua.js";
import {
  toBuf,
  toIso,
  toIsoOrNull,
  toJsonVal,
  toNum,
} from "./pg-client.js";
import { decryptSecret, encryptSecret } from "./secret-crypto.js";
import {
  forceReleaseBotLease,
  markBotPollable,
  unmarkBotPollable,
} from "./worker-fleet.js";

/** Short content hash for CDN cache-busting (sha256 hex prefix). */
export function hashStickerBlob(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex").slice(0, 16);
}

export type AuthProvider = "linuxdo" | "local";

export interface User {
  id: string;
  username: string;
  name: string;
  avatar_url: string | null;
  trust_level: number;
  is_admin: number;
  created_at: string;
  updated_at: string;
  /** Missing on legacy rows → treat as "linuxdo" */
  auth_provider?: AuthProvider;
  /** scrypt encoded; local accounts only; never expose in API DTOs */
  password_hash?: string | null;
  invited_by?: string | null;
  invite_code_used?: string | null;
  /** 0|1; missing = not banned */
  is_banned?: number;
  banned_at?: string | null;
  banned_reason?: string | null;
  banned_by?: string | null;
}

export function isUserBanned(user: User | null | undefined): boolean {
  return Boolean(user?.is_banned);
}

export function userAuthProvider(user: User): AuthProvider {
  return user.auth_provider === "local" ? "local" : "linuxdo";
}

/** Public DTO fields (no password_hash). */
export function userPublicFields(user: User) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    avatarUrl: user.avatar_url,
    isAdmin: Boolean(user.is_admin),
    trustLevel: user.trust_level,
    authProvider: userAuthProvider(user),
    isBanned: isUserBanned(user),
    bannedAt: user.banned_at ?? null,
    bannedReason: user.banned_reason ?? null,
    createdAt: user.created_at,
  };
}

function cloneUser(u: User): User {
  return { ...u };
}

function hashSessionKeyId(sid: string): string {
  return `h_${crypto.createHash("sha256").update(sid).digest("hex")}`;
}

function ensureHashedSessionId(idHash: string): string {
  return idHash.startsWith("h_") ? idHash : hashSessionKeyId(idHash);
}

const STICKER_PROMPT_MAX_ITEMS = 80;

function sanitizeStickerText(s: string, maxLen: number): string {
  return s
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function resolveBotTokenSecret(): string | null {
  const explicit = (
    process.env.BOT_TOKEN_SECRET ||
    process.env.LLM_PROVIDER_SECRET ||
    ""
  ).trim();
  if (explicit.length >= 8) return explicit;
  return null;
}

function isPgUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string; cause?: { code?: string } } | null;
  return (
    e?.code === "23505" ||
    e?.cause?.code === "23505" ||
    /duplicate key value violates unique constraint/i.test(String(e?.message ?? ""))
  );
}

function pgUniqueConstraint(err: unknown): string {
  const e = err as { constraint?: string; message?: string; cause?: { constraint?: string } } | null;
  return String(e?.constraint ?? e?.cause?.constraint ?? e?.message ?? "");
}

function maxMessagesPerPeer(): number {
  const raw = process.env.PG_MAX_MESSAGES_PER_PEER;
  if (raw === undefined || raw.trim() === "") return 1000;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : 1000;
}

const USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{2,31}$/;
const RESERVED_USERNAMES = new Set([
  "admin",
  "system",
  "local",
  "api",
  "root",
  "me",
  "null",
  "undefined",
  "support",
  "official",
]);

export function validateLocalUsername(username: string): string {
  const u = username.trim();
  if (!USERNAME_RE.test(u)) {
    throw new Error("invalid_username");
  }
  if (RESERVED_USERNAMES.has(u.toLowerCase())) {
    throw new Error("reserved_username");
  }
  return u;
}

export async function claimUsername(
  db: RedisStore,
  username: string,
  userId: string,
): Promise<"ok" | "taken"> {
  const lower = username.trim().toLowerCase();
  if (!lower) return "taken";
  await db.ensureMigrated();
  const res = await db.pg.query<{ id: string }>(
    "SELECT id FROM users WHERE username_lower = $1",
    [lower],
  );
  if (res.rows[0]) {
    return String(res.rows[0].id) === userId ? "ok" : "taken";
  }
  const key = K.userByName(lower);
  const ok = await db.redis.set(key, userId, "EX", 300, "NX");
  if (ok === "OK") return "ok";
  const existing = await db.redis.get(key);
  if (existing === userId) return "ok";
  return "taken";
}

export async function releaseUsername(
  db: RedisStore,
  username: string,
  userId: string,
): Promise<void> {
  const lower = username.trim().toLowerCase();
  if (!lower) return;
  await atomicReleaseLock(db, K.userByName(lower), userId).catch(() => false);
}

// ── Types ──────────────────────────────────────────────

export interface BotAccount {
  id: string;
  owner_user_id: string;
  display_name: string;
  account_ref: string | null;
  base_url: string | null;
  updates_cursor: string;
  status: string;
  created_at: string;
  updated_at: string;
  proactive_enabled?: number;
  proactive_idle_hours?: number;
  proactive_min_interval_hours?: number;
  proactive_max_per_day?: number;
  proactive_quiet_hours?: string | null;
}

/** iLink credentials (sensitive) — stored encrypted in PostgreSQL `bot_credentials`. */
export interface BotCredentials {
  botId: string;
  botToken: string;
  baseUrl?: string | null;
  accountRef?: string | null;
  displayName?: string | null;
  savedAt: string;
}

export type PersonaVisibility = "public" | "private";
export type PersonaMode = "prompt" | "chatflow";

export interface Persona {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  content_policy: string;
  is_default: number;
  enabled: number;
  published_version_id: string | null;
  owner_user_id: string;
  visibility: PersonaVisibility;
  tags: string[];
  use_count: number;
  assign_count?: number;
  fork_count?: number;
  forked_from_id?: string | null;
  forked_from_slug?: string | null;
  forked_from_name?: string | null;
  system_prompt?: string;
  mode?: PersonaMode;
  llm_provider_id?: string | null;
  web_search_enabled?: number;
  created_at?: string;
  updated_at?: string;
}

/** heatScore = use*2 + assign*5 + fork*3 */
export function personaHeatScore(p: {
  use_count?: number;
  assign_count?: number;
  fork_count?: number;
}): number {
  return (
    Number(p.use_count || 0) * 2 +
    Number(p.assign_count || 0) * 5 +
    Number(p.fork_count || 0) * 3
  );
}

export interface TryChatSession {
  userId: string;
  personaId: string;
  botName: string;
  createdAt: string;
  msgCount: number;
}

export interface TryChatMessage {
  role: "user" | "assistant";
  content: string;
}

const PROMPT_MAX_CHARS = 8000;

export interface PersonaVersion {
  id: string;
  persona_id: string;
  version: number;
  system_prompt: string;
  graph_json?: string | null;
  created_at: string;
}

export interface Peer {
  id: string;
  bot_account_id: string;
  peer_id: string;
  display_name: string | null;
  approved: number;
  approved_at?: string | null;
  created_at?: string;
  proactive_enabled?: number;
  last_activity_at?: string | null;
  last_proactive_at?: string | null;
  last_proactive_attempt_at?: string | null;
}

export interface MessageRow {
  id: string;
  bot_account_id: string;
  peer_id: string;
  persona_id: string | null;
  role: string;
  content: string;
  context_token: string | null;
  created_at: string;
  user_count?: number;
}

export interface MemoryRow {
  id: string;
  bot_account_id: string;
  peer_id: string;
  persona_id: string;
  kind: string;
  content: string;
  created_at?: string;
  updated_at?: string;
}

export interface AuditRow {
  id: string;
  action: string;
  actor: string;
  meta_json: string;
  created_at: string;
}

export type StickerVisibility = "public" | "private";
export type StickerReviewStatus = "pending" | "approved" | "rejected";

/**
 * Sticker square entry. Image bytes live in PostgreSQL `sticker_blobs` BYTEA
 * with optional fail-open Redis L2 binary cache.
 */
export interface Sticker {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  tags: string[];
  mime: string;
  size_bytes: number;
  file_name: string;
  owner_user_id: string;
  visibility: StickerVisibility;
  review_status: StickerReviewStatus;
  reject_reason?: string;
  reviewed_at?: string;
  reviewed_by?: string;
  enabled: number;
  use_count: number;
  content_hash?: string;
  created_at: string;
  updated_at: string;
}

export interface StickerPromptEntry {
  slug: string;
  display_name: string;
  description: string;
  tags: string[];
}

const STICKER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export interface UsageDayStats {
  day: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  requests: number;
  by_user: Record<string, { total_tokens: number; requests: number; username?: string }>;
  by_bot: Record<string, { total_tokens: number; requests: number; display_name?: string }>;
}

// ── Row mappers ────────────────────────────────────────

function mapUserRow(r: Record<string, unknown>): User {
  return {
    id: String(r.id),
    username: String(r.username),
    name: String(r.name),
    avatar_url: r.avatar_url != null ? String(r.avatar_url) : null,
    trust_level: toNum(r.trust_level),
    is_admin: toNum(r.is_admin) ? 1 : 0,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
    auth_provider: r.auth_provider === "local" ? "local" : "linuxdo",
    password_hash: r.password_hash != null ? String(r.password_hash) : null,
    invited_by: r.invited_by != null ? String(r.invited_by) : null,
    invite_code_used: r.invite_code_used != null ? String(r.invite_code_used) : null,
    is_banned: toNum(r.is_banned) ? 1 : 0,
    banned_at: toIsoOrNull(r.banned_at),
    banned_reason: r.banned_reason != null ? String(r.banned_reason) : null,
    banned_by: r.banned_by != null ? String(r.banned_by) : null,
  };
}

function mapBotRow(r: Record<string, unknown>): BotAccount {
  return {
    id: String(r.id),
    owner_user_id: String(r.owner_user_id),
    display_name: String(r.display_name),
    account_ref: r.account_ref != null ? String(r.account_ref) : null,
    base_url: r.base_url != null ? String(r.base_url) : null,
    updates_cursor: r.updates_cursor != null ? String(r.updates_cursor) : "",
    status: r.status != null ? String(r.status) : "active",
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
    proactive_enabled: toNum(r.proactive_enabled) ? 1 : 0,
    ...(r.proactive_idle_hours != null
      ? { proactive_idle_hours: toNum(r.proactive_idle_hours) }
      : {}),
    ...(r.proactive_min_interval_hours != null
      ? { proactive_min_interval_hours: toNum(r.proactive_min_interval_hours) }
      : {}),
    ...(r.proactive_max_per_day != null
      ? { proactive_max_per_day: toNum(r.proactive_max_per_day) }
      : {}),
    proactive_quiet_hours:
      r.proactive_quiet_hours != null ? String(r.proactive_quiet_hours) : null,
  };
}

function mapPersonaRow(r: Record<string, unknown>): Persona {
  const tags = toJsonVal<unknown[]>(r.tags_json, []);
  return {
    id: String(r.id),
    slug: String(r.slug),
    display_name: String(r.display_name),
    description: r.description != null ? String(r.description) : "",
    content_policy: r.content_policy != null ? String(r.content_policy) : "standard",
    is_default: toNum(r.is_default) ? 1 : 0,
    enabled: toNum(r.enabled, 1) === 0 ? 0 : 1,
    published_version_id:
      r.published_version_id != null ? String(r.published_version_id) : null,
    owner_user_id: r.owner_user_id != null ? String(r.owner_user_id) : "system",
    visibility: r.visibility === "private" ? "private" : "public",
    tags: Array.isArray(tags) ? tags.map((t) => String(t)).filter(Boolean) : [],
    use_count: toNum(r.use_count),
    assign_count: toNum(r.assign_count),
    fork_count: toNum(r.fork_count),
    forked_from_id: r.forked_from_id != null ? String(r.forked_from_id) : null,
    forked_from_slug: r.forked_from_slug != null ? String(r.forked_from_slug) : null,
    forked_from_name: r.forked_from_name != null ? String(r.forked_from_name) : null,
    ...(r.system_prompt != null ? { system_prompt: String(r.system_prompt) } : {}),
    mode: r.mode === "chatflow" ? "chatflow" : "prompt",
    llm_provider_id: r.llm_provider_id != null ? String(r.llm_provider_id) : null,
    web_search_enabled: toNum(r.web_search_enabled) ? 1 : 0,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapPeerRow(r: Record<string, unknown>): Peer {
  return {
    id: String(r.id),
    bot_account_id: String(r.bot_account_id),
    peer_id: String(r.peer_id),
    display_name: r.display_name != null ? String(r.display_name) : null,
    approved: toNum(r.approved) ? 1 : 0,
    approved_at: toIsoOrNull(r.approved_at),
    created_at: toIso(r.created_at),
    proactive_enabled: toNum(r.proactive_enabled) ? 1 : 0,
    last_activity_at: toIsoOrNull(r.last_activity_at),
    last_proactive_at: toIsoOrNull(r.last_proactive_at),
    last_proactive_attempt_at: toIsoOrNull(r.last_proactive_attempt_at),
  };
}

function mapMessageRow(r: Record<string, unknown>): MessageRow {
  return {
    id: String(r.id),
    bot_account_id: String(r.bot_account_id),
    peer_id: String(r.peer_id),
    persona_id: r.persona_id != null ? String(r.persona_id) : null,
    role: String(r.role),
    content: String(r.content),
    context_token: r.context_token != null ? String(r.context_token) : null,
    created_at: toIso(r.created_at),
  };
}

function mapMemoryRow(r: Record<string, unknown>): MemoryRow {
  return {
    id: String(r.id),
    bot_account_id: String(r.bot_account_id),
    peer_id: String(r.peer_id),
    persona_id: String(r.persona_id),
    kind: r.kind != null ? String(r.kind) : "fact",
    content: String(r.content),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapStickerRow(r: Record<string, unknown>): Sticker {
  const tags = toJsonVal<unknown[]>(r.tags_json, []);
  const rev = String(r.review_status ?? "approved");
  const review_status: StickerReviewStatus =
    rev === "pending" || rev === "rejected" || rev === "approved"
      ? rev
      : "approved";
  return {
    id: String(r.id),
    slug: String(r.slug),
    display_name: r.display_name != null ? String(r.display_name) : String(r.slug),
    description: r.description != null ? String(r.description) : "",
    tags: Array.isArray(tags) ? tags.map((t) => String(t)).filter(Boolean) : [],
    mime: r.mime != null ? String(r.mime) : "image/png",
    size_bytes: toNum(r.size_bytes),
    file_name: r.file_name != null ? String(r.file_name) : `${String(r.id)}.bin`,
    owner_user_id: r.owner_user_id != null ? String(r.owner_user_id) : "system",
    visibility: r.visibility === "private" ? "private" : "public",
    review_status,
    ...(r.reject_reason != null ? { reject_reason: String(r.reject_reason) } : {}),
    ...(r.reviewed_at != null ? { reviewed_at: toIso(r.reviewed_at) } : {}),
    ...(r.reviewed_by != null ? { reviewed_by: String(r.reviewed_by) } : {}),
    enabled: toNum(r.enabled, 1) ? 1 : 0,
    use_count: toNum(r.use_count),
    ...(r.content_hash != null && r.content_hash !== ""
      ? { content_hash: String(r.content_hash) }
      : {}),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapPersonaVersionRow(r: Record<string, unknown>): PersonaVersion {
  return {
    id: String(r.id),
    persona_id: String(r.persona_id),
    version: toNum(r.version),
    system_prompt: String(r.system_prompt),
    graph_json: r.graph_json != null ? String(r.graph_json) : null,
    created_at: toIso(r.created_at),
  };
}

async function incrEphemeralCounter(
  db: RedisStore,
  key: string,
  ttlSec: number,
): Promise<number> {
  await db.ensureMigrated();
  const now = new Date();
  const nowStr = now.toISOString();
  const expiresAt = new Date(now.getTime() + Math.max(60, ttlSec) * 1000).toISOString();
  const res = await db.pg.query<{ val: string | number | bigint }>(
    `INSERT INTO ephemeral_counters (key, val, expires_at)
     VALUES ($1, 1, $2)
     ON CONFLICT (key) DO UPDATE
       SET val = CASE WHEN ephemeral_counters.expires_at <= $3 THEN 1 ELSE ephemeral_counters.val + 1 END,
           expires_at = CASE WHEN ephemeral_counters.expires_at <= $3 THEN EXCLUDED.expires_at ELSE ephemeral_counters.expires_at END
     RETURNING val`,
    [key, expiresAt, nowStr],
  );
  return toNum(res.rows[0]?.val);
}

async function getEphemeralCounter(
  db: RedisStore,
  key: string,
): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ val: string | number | bigint }>(
    "SELECT val FROM ephemeral_counters WHERE key = $1 AND expires_at > $2",
    [key, nowIso()],
  );
  return toNum(res.rows[0]?.val);
}

// ── Users ──────────────────────────────────────────────

export async function countUsers(db: RedisStore): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM users");
  return toNum(res.rows[0]?.cnt);
}

export async function countAdmins(
  db: RedisStore,
  opts?: { excludeBanned?: boolean },
): Promise<number> {
  await db.ensureMigrated();
  const sql = opts?.excludeBanned
    ? "SELECT COUNT(*)::text AS cnt FROM users WHERE is_admin = 1 AND is_banned = 0"
    : "SELECT COUNT(*)::text AS cnt FROM users WHERE is_admin = 1";
  const res = await db.pg.query<{ cnt: string }>(sql);
  return toNum(res.rows[0]?.cnt);
}

export async function upsertUser(
  db: RedisStore,
  input: {
    id: string;
    username: string;
    name?: string;
    avatarUrl?: string | null;
    trustLevel?: number;
    forceAdmin?: boolean;
    authProvider?: AuthProvider;
    inviteCodeUsed?: string | null;
    invitedBy?: string | null;
  },
  adminIds: Set<string>,
  opts?: { firstUserIsAdmin?: boolean },
): Promise<User> {
  await db.ensureMigrated();

  const attempt = async (allowBootstrap: boolean): Promise<User> =>
    db.pg.withTransaction(async (tx) => {
      const existingRes = await tx.query("SELECT * FROM users WHERE id = $1", [input.id]);
      const existing = existingRes.rows[0] ? mapUserRow(existingRes.rows[0]) : undefined;
      const countRes = await tx.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM users",
      );
      const totalUsers = toNum(countRes.rows[0]?.cnt);
      let bootstrapAdmin = false;
      if (
        allowBootstrap &&
        Boolean(opts?.firstUserIsAdmin) &&
        !existing &&
        totalUsers === 0
      ) {
        const superCheck = await tx.query(
          "SELECT 1 FROM users WHERE is_super_admin = TRUE LIMIT 1",
        );
        bootstrapAdmin = superCheck.rows.length === 0;
      }

      const isAdmin =
        input.forceAdmin ||
        bootstrapAdmin ||
        adminIds.has(input.id) ||
        adminIds.has(input.username) ||
        Boolean(existing?.is_admin);

      let isSuperAdminFlag = bootstrapAdmin;
      if (!existing && isAdmin && !isSuperAdminFlag) {
        const superCheck = await tx.query(
          "SELECT 1 FROM users WHERE is_super_admin = TRUE LIMIT 1",
        );
        isSuperAdminFlag = superCheck.rows.length === 0;
      }

      let username = (input.username || "").trim() || input.id;
      if (existing?.username) {
        const wantLower = username.toLowerCase();
        const oldLower = existing.username.trim().toLowerCase();
        if (wantLower !== oldLower) {
          const taken = await tx.query<{ id: string }>(
            "SELECT id FROM users WHERE username_lower = $1",
            [wantLower],
          );
          if (taken.rows[0] && String(taken.rows[0].id) !== input.id) {
            username = existing.username;
          }
        }
      } else {
        const wantLower = username.toLowerCase();
        const taken = await tx.query<{ id: string }>(
          "SELECT id FROM users WHERE username_lower = $1",
          [wantLower],
        );
        if (taken.rows[0] && String(taken.rows[0].id) !== input.id) {
          username = `ld_${input.id}`.slice(0, 32);
        }
      }

      const now = nowIso();
      const user: User = {
        id: input.id,
        username,
        name: input.name || username,
        avatar_url: input.avatarUrl ?? existing?.avatar_url ?? null,
        trust_level: input.trustLevel ?? existing?.trust_level ?? 0,
        is_admin: isAdmin ? 1 : 0,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        auth_provider: existing?.auth_provider ?? input.authProvider ?? "linuxdo",
        password_hash: existing?.password_hash ?? null,
        invited_by: existing?.invited_by ?? input.invitedBy ?? null,
        invite_code_used: existing?.invite_code_used ?? input.inviteCodeUsed ?? null,
        is_banned: existing?.is_banned ?? 0,
        banned_at: existing?.banned_at ?? null,
        banned_reason: existing?.banned_reason ?? null,
        banned_by: existing?.banned_by ?? null,
      };
      const lower = user.username.trim().toLowerCase();
      if (existing) {
        await tx.query(
          `UPDATE users
              SET username = $2,
                  username_lower = $3,
                  name = $4,
                  avatar_url = $5,
                  trust_level = $6,
                  is_admin = $7,
                  updated_at = $8
            WHERE id = $1`,
          [
            user.id,
            user.username,
            lower,
            user.name,
            user.avatar_url,
            user.trust_level,
            user.is_admin,
            user.updated_at,
          ],
        );
      } else {
        await tx.query(
          `INSERT INTO users (
             id, username, username_lower, name, avatar_url, trust_level,
             is_admin, is_super_admin, auth_provider, password_hash,
             invited_by, invite_code_used, is_banned, banned_at, banned_reason, banned_by,
             created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            user.id,
            user.username,
            lower,
            user.name,
            user.avatar_url,
            user.trust_level,
            user.is_admin,
            isSuperAdminFlag,
            user.auth_provider ?? "linuxdo",
            user.password_hash ?? null,
            user.invited_by ?? null,
            user.invite_code_used ?? null,
            user.is_banned ?? 0,
            user.banned_at ?? null,
            user.banned_reason ?? null,
            user.banned_by ?? null,
            user.created_at,
            user.updated_at,
          ],
        );
      }
      return user;
    });

  let user: User;
  try {
    user = await attempt(true);
  } catch (err) {
    if (isPgUniqueViolation(err) && /uq_users_super_admin/i.test(pgUniqueConstraint(err))) {
      user = await attempt(false);
    } else {
      throw err;
    }
  }

  userCache.set(user.id, cloneUser(user));
  await db.cache.del(`user:${user.id}`);
  if (user.is_admin) invalidateSuperAdminCache();
  return user;
}

/**
 * Create a local password user. Enforces `UNIQUE(username_lower)` and single
 * `is_super_admin` atomically in PostgreSQL.
 */
export async function createLocalUser(
  db: RedisStore,
  input: {
    username: string;
    passwordHash: string;
    name?: string;
    invitedBy?: string | null;
    inviteCodeUsed?: string | null;
    forceAdmin?: boolean;
  },
  adminIds: Set<string>,
  opts?: { firstUserIsAdmin?: boolean; requireBootstrap?: boolean },
): Promise<User> {
  await db.ensureMigrated();
  const username = validateLocalUsername(input.username);
  const lower = username.toLowerCase();
  for (const aid of adminIds) {
    if (aid.trim().toLowerCase() === lower) {
      throw new Error("username_reserved");
    }
  }
  const id = newId("loc");

  const attempt = async (allowBootstrap: boolean): Promise<User> =>
    db.pg.withTransaction(async (tx) => {
      const countRes = await tx.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM users",
      );
      const totalUsers = toNum(countRes.rows[0]?.cnt);
      let bootstrapAdmin = false;
      if (
        allowBootstrap &&
        Boolean(opts?.firstUserIsAdmin) &&
        totalUsers === 0 &&
        adminIds.size === 0
      ) {
        const superCheck = await tx.query(
          "SELECT 1 FROM users WHERE is_super_admin = TRUE LIMIT 1",
        );
        bootstrapAdmin = superCheck.rows.length === 0;
      }
      if (opts?.requireBootstrap && !bootstrapAdmin) {
        throw new Error("bootstrap_completed");
      }
      const isAdmin = Boolean(input.forceAdmin || bootstrapAdmin);

      const now = nowIso();
      const user: User = {
        id,
        username,
        name: (input.name || username).trim().slice(0, 64) || username,
        avatar_url: null,
        trust_level: 0,
        is_admin: isAdmin ? 1 : 0,
        created_at: now,
        updated_at: now,
        auth_provider: "local",
        password_hash: input.passwordHash,
        invited_by: input.invitedBy ?? null,
        invite_code_used: input.inviteCodeUsed ?? null,
        is_banned: 0,
      };
      await tx.query(
        `INSERT INTO users (
           id, username, username_lower, name, avatar_url, trust_level,
           is_admin, is_super_admin, auth_provider, password_hash,
           invited_by, invite_code_used, is_banned, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,NULL,0,$5,$6,'local',$7,$8,$9,0,$10,$10)`,
        [
          user.id,
          user.username,
          lower,
          user.name,
          user.is_admin,
          bootstrapAdmin,
          user.password_hash,
          user.invited_by,
          user.invite_code_used,
          now,
        ],
      );
      return user;
    });

  let user: User;
  try {
    user = await attempt(true);
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      if (/uq_users_super_admin/i.test(pgUniqueConstraint(err))) {
        if (opts?.requireBootstrap) {
          throw new Error("bootstrap_completed");
        }
        try {
          user = await attempt(false);
        } catch (err2) {
          if (isPgUniqueViolation(err2)) throw new Error("username_taken");
          throw err2;
        }
      } else {
        throw new Error("username_taken");
      }
    } else {
      throw err;
    }
  }

  await releaseUsername(db, username, id);
  userCache.set(user.id, cloneUser(user));
  await db.cache.del(`user:${user.id}`);
  if (user.is_admin) invalidateSuperAdminCache();
  return user;
}

export async function getUser(
  db: RedisStore,
  id: string,
): Promise<User | undefined> {
  const cached = userCache.get(id) as User | undefined;
  if (cached) return cloneUser(cached);
  await db.ensureMigrated();
  const user = await db.cache.getOrLoad<User | null>(
    `user:${id}`,
    60,
    async () => {
      const res = await db.pg.query("SELECT * FROM users WHERE id = $1", [id]);
      return res.rows[0] ? mapUserRow(res.rows[0]) : null;
    },
  );
  if (user) {
    userCache.set(id, cloneUser(user));
    return cloneUser(user);
  }
  return undefined;
}

/** Lookup user by username (case-insensitive). */
export async function getUserByUsername(
  db: RedisStore,
  username: string,
): Promise<User | undefined> {
  const name = username.trim().toLowerCase();
  if (!name) return undefined;
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM users WHERE username_lower = $1",
    [name],
  );
  if (!res.rows[0]) return undefined;
  const user = mapUserRow(res.rows[0]);
  userCache.set(user.id, cloneUser(user));
  return cloneUser(user);
}

export async function listUsers(db: RedisStore): Promise<User[]> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM users ORDER BY created_at DESC");
  return res.rows.map(mapUserRow);
}

/**
 * System super-admin: explicit `is_super_admin` row or earliest-created admin.
 */
export async function resolveSuperAdminId(
  db: RedisStore,
): Promise<string | null> {
  return superAdminIdCache.getOrLoad("id", async () => {
    await db.ensureMigrated();
    const res = await db.pg.query<{ id: string }>(
      `SELECT id FROM users
        WHERE is_admin = 1
        ORDER BY is_super_admin DESC, created_at ASC, id ASC
        LIMIT 1`,
    );
    return res.rows[0] ? String(res.rows[0].id) : null;
  });
}

export async function isSuperAdmin(
  db: RedisStore,
  userId: string,
): Promise<boolean> {
  if (!userId) return false;
  const sid = await resolveSuperAdminId(db);
  return Boolean(sid && sid === userId);
}

export async function countBotsByOwners(
  db: RedisStore,
  userIds: string[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const id of userIds) out[id] = 0;
  const uniq = [...new Set(userIds.filter(Boolean))];
  if (!uniq.length) return out;
  await db.ensureMigrated();
  const res = await db.pg.query<{ owner_user_id: string; cnt: string }>(
    `SELECT owner_user_id, COUNT(*)::text AS cnt
       FROM bot_accounts
      WHERE owner_user_id = ANY($1::text[])
      GROUP BY owner_user_id`,
    [uniq],
  );
  for (const r of res.rows) {
    out[String(r.owner_user_id)] = toNum(r.cnt);
  }
  return out;
}

export async function getUsersByIds(
  db: RedisStore,
  userIds: string[],
): Promise<Map<string, User>> {
  const uniq = [...new Set(userIds.filter(Boolean))];
  const map = new Map<string, User>();
  if (!uniq.length) return map;
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM users WHERE id = ANY($1::text[])",
    [uniq],
  );
  for (const r of res.rows) {
    const u = mapUserRow(r);
    map.set(u.id, u);
  }
  return map;
}

export async function setUserAdmin(
  db: RedisStore,
  userId: string,
  isAdmin: boolean,
): Promise<User> {
  await db.ensureMigrated();
  const next = await db.pg.withTransaction(async (tx) => {
    const now = nowIso();
    if (isAdmin) {
      const hasSuper = await tx.query(
        "SELECT 1 FROM users WHERE is_super_admin = TRUE LIMIT 1",
      );
      if (hasSuper.rows.length === 0) {
        const oldestAdmin = await tx.query<{ id: string }>(
          `SELECT id FROM users
            WHERE is_admin = 1
            ORDER BY created_at ASC, id ASC
            LIMIT 1`,
        );
        if (oldestAdmin.rows[0]) {
          await tx.query(
            "UPDATE users SET is_super_admin = TRUE WHERE id = $1",
            [String(oldestAdmin.rows[0].id)],
          );
        } else {
          const promoted = await tx.query(
            `UPDATE users
                SET is_admin = 1,
                    is_super_admin = TRUE,
                    updated_at = $2
              WHERE id = $1
              RETURNING *`,
            [userId, now],
          );
          if (!promoted.rows[0]) throw new Error("user not found");
          return mapUserRow(promoted.rows[0]);
        }
      }
    }
    const res = await tx.query(
      `UPDATE users
          SET is_admin = $2,
              is_super_admin = CASE WHEN $2 = 0 THEN FALSE ELSE is_super_admin END,
              updated_at = $3
        WHERE id = $1
        RETURNING *`,
      [userId, isAdmin ? 1 : 0, now],
    );
    if (!res.rows[0]) throw new Error("user not found");
    return mapUserRow(res.rows[0]);
  });
  await db.cache.del(`user:${userId}`);
  invalidateUserCache(userId);
  invalidateSuperAdminCache();
  return next;
}

export async function setUserBanned(
  db: RedisStore,
  userId: string,
  banned: boolean,
  opts?: { reason?: string | null; actorId?: string | null },
): Promise<User> {
  await db.ensureMigrated();
  const now = nowIso();
  const res = banned
    ? await db.pg.query(
        `UPDATE users
            SET is_banned = 1,
                banned_at = $2,
                banned_reason = $3,
                banned_by = $4,
                updated_at = $2
          WHERE id = $1
          RETURNING *`,
        [userId, now, opts?.reason?.trim() || null, opts?.actorId ?? null],
      )
    : await db.pg.query(
        `UPDATE users
            SET is_banned = 0,
                banned_at = NULL,
                banned_reason = NULL,
                banned_by = NULL,
                updated_at = $2
          WHERE id = $1
          RETURNING *`,
        [userId, now],
      );
  if (!res.rows[0]) throw new Error("user not found");
  const next = mapUserRow(res.rows[0]);
  await db.cache.del(`user:${userId}`);
  invalidateUserCache(userId);
  return next;
}

/**
 * Delete user account and cascade all owned aggregates atomically.
 */
export async function deleteUserAccount(
  db: RedisStore,
  userId: string,
): Promise<boolean> {
  const user = await getUser(db, userId);
  if (!user) return false;

  const botRows = await db.pg.query<{ id: string }>(
    "SELECT id FROM bot_accounts WHERE owner_user_id = $1",
    [userId],
  );
  for (const b of botRows.rows) {
    await deleteBotAccount(db, String(b.id));
  }

  const stickerRows = await db.pg.query<{ id: string }>(
    "SELECT id FROM stickers WHERE owner_user_id = $1",
    [userId],
  );
  for (const s of stickerRows.rows) {
    await deleteSticker(db, String(s.id));
  }

  let deletedSids: string[] = [];
  let deletedPersonaIds: string[] = [];
  let deletedLlmIds: string[] = [];
  let deletedLoginSids: string[] = [];

  await db.pg.withTransaction(async (tx) => {
    const sessRes = await tx.query<{ id_hash: string }>(
      "DELETE FROM sessions WHERE user_id = $1 RETURNING id_hash",
      [userId],
    );
    deletedSids = sessRes.rows.map((r) => String(r.id_hash));

    await tx.query("DELETE FROM invites WHERE inviter_user_id = $1", [userId]);
    await tx.query("DELETE FROM invite_gen_events WHERE user_id = $1", [userId]);

    const llmpRes = await tx.query<{ id: string }>(
      "DELETE FROM user_llm_providers WHERE owner_user_id = $1 RETURNING id",
      [userId],
    );
    deletedLlmIds = llmpRes.rows.map((r) => String(r.id));

    const loginRes = await tx.query<{ session_id: string }>(
      "DELETE FROM bot_login_sessions WHERE owner_user_id = $1 RETURNING session_id",
      [userId],
    );
    deletedLoginSids = loginRes.rows.map((r) => String(r.session_id));

    await tx.query("DELETE FROM try_chat_sessions WHERE user_id = $1", [userId]);
    await tx.query("DELETE FROM wechat_bind_codes WHERE user_id = $1", [userId]);
    await tx.query("DELETE FROM wechat_binds WHERE user_id = $1", [userId]);
    await tx.query(
      "DELETE FROM user_blocks WHERE blocker_user_id = $1 OR blocked_user_id = $1",
      [userId],
    );
    await tx.query(
      "DELETE FROM p2p_sessions WHERE a_user_id = $1 OR b_user_id = $1",
      [userId],
    );
    await tx.query(
      "DELETE FROM p2p_connect_requests WHERE from_user_id = $1 OR to_user_id = $1",
      [userId],
    );
    await tx.query("DELETE FROM user_persona_library WHERE user_id = $1", [userId]);
    await tx.query("DELETE FROM user_sticker_library WHERE user_id = $1", [userId]);

    const pRes = await tx.query<{ id: string }>(
      "DELETE FROM personas WHERE owner_user_id = $1 RETURNING id",
      [userId],
    );
    deletedPersonaIds = pRes.rows.map((r) => String(r.id));
    if (deletedPersonaIds.length) {
      await tx.query(
        "DELETE FROM user_persona_library WHERE persona_id = ANY($1::text[])",
        [deletedPersonaIds],
      );
      await tx.query(
        "DELETE FROM peer_assignments WHERE persona_id = ANY($1::text[])",
        [deletedPersonaIds],
      );
      await tx.query(
        "DELETE FROM memories WHERE persona_id = ANY($1::text[])",
        [deletedPersonaIds],
      );
    }

    await tx.query("DELETE FROM users WHERE id = $1", [userId]);
  });

  if (user.username) {
    await releaseUsername(db, user.username, userId);
  }
  const cacheKeys = [
    `user:${userId}`,
    `llmp:owner:${userId}`,
    ...deletedSids.flatMap((h) =>
      h.startsWith("h_") ? [`sess:${h}`] : [`sess:${h}`, `sess:${hashSessionKeyId(h)}`],
    ),
    ...deletedLlmIds.map((id) => `llmp:${id}`),
    ...deletedLoginSids.map((sid) => `botlogin:${sid}`),
    ...(deletedPersonaIds.length ? ["square:personas"] : []),
  ];
  await db.cache.del(...cacheKeys);
  for (const h of deletedSids) {
    invalidateSessionCache(h);
    if (!h.startsWith("h_")) invalidateSessionCache(hashSessionKeyId(h));
  }
  for (const pid of deletedPersonaIds) invalidatePromptCache(pid);
  if (deletedPersonaIds.length) invalidatePublicPersonasSnapshot();
  invalidateUserCache(userId);
  invalidateSuperAdminCache();
  return true;
}

// ── Sessions (app login) ───────────────────────────────

export async function createAppSession(
  db: RedisStore,
  userId: string,
  ttlSec = 7 * 24 * 3600,
): Promise<string> {
  await db.ensureMigrated();
  const sid = newId("sess");
  const hSid = hashSessionKeyId(sid);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAtMs = now.getTime() + Math.max(60, ttlSec) * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  await db.pg.query(
    `INSERT INTO sessions (id_hash, user_id, created_at, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [hSid, userId, createdAt, expiresAt],
  );
  const sess = { userId, createdAt, expiresAt: expiresAtMs };
  sessionCache.set(hSid, sess);
  await db.cache.setJson(`sess:${hSid}`, { userId, createdAt, expiresAt }, Math.min(ttlSec, 300));
  return sid;
}

export async function getAppSession(
  db: RedisStore,
  sid: string,
): Promise<{ userId: string } | null> {
  if (!sid) return null;
  const hSid = hashSessionKeyId(sid);
  const cached = sessionCache.get(hSid);
  if (cached) {
    if (cached.expiresAt && cached.expiresAt <= Date.now()) {
      invalidateSessionCache(hSid);
    } else {
      return cached;
    }
  }
  await db.ensureMigrated();
  const allowLegacyRaw = !sid.startsWith("h_");
  const loaded = await db.cache.getOrLoad<{ userId: string; createdAt?: string; expiresAt?: string } | null>(
    `sess:${hSid}`,
    300,
    async () => {
      const now = nowIso();
      let res = await db.pg.query<{ user_id: string; created_at: unknown; expires_at: unknown }>(
        "SELECT user_id, created_at, expires_at FROM sessions WHERE id_hash = $1 AND expires_at > $2",
        [hSid, now],
      );
      if (!res.rows[0] && allowLegacyRaw) {
        res = await db.pg.query<{ user_id: string; created_at: unknown; expires_at: unknown }>(
          "SELECT user_id, created_at, expires_at FROM sessions WHERE id_hash = $1 AND expires_at > $2",
          [sid, now],
        );
      }
      const r = res.rows[0];
      if (!r) return null;
      return {
        userId: String(r.user_id),
        createdAt: toIso(r.created_at),
        expiresAt: toIso(r.expires_at),
      };
    },
  );
  if (!loaded?.userId) return null;
  const expMs = loaded.expiresAt ? Date.parse(loaded.expiresAt) : NaN;
  if (Number.isFinite(expMs) && expMs <= Date.now()) {
    invalidateSessionCache(hSid);
    await db.cache.del(`sess:${hSid}`);
    return null;
  }
  const sess = {
    userId: loaded.userId,
    createdAt: loaded.createdAt,
    ...(Number.isFinite(expMs) ? { expiresAt: expMs } : {}),
  };
  sessionCache.set(hSid, sess);
  return sess;
}

export async function destroyAppSession(
  db: RedisStore,
  sid: string,
): Promise<void> {
  if (!sid) return;
  const hSid = hashSessionKeyId(sid);
  const allowLegacyRaw = !sid.startsWith("h_");
  await db.ensureMigrated();
  if (allowLegacyRaw) {
    await db.pg.query("DELETE FROM sessions WHERE id_hash = $1 OR id_hash = $2", [hSid, sid]);
  } else {
    await db.pg.query("DELETE FROM sessions WHERE id_hash = $1", [hSid]);
  }
  await db.cache.del(`sess:${hSid}`, ...(allowLegacyRaw ? [`sess:${sid}`] : []));
  invalidateSessionCache(hSid);
  if (allowLegacyRaw) invalidateSessionCache(sid);
}

/** Destroy every session for a user (ban / password revoke). */
export async function destroyAllSessionsForUser(
  db: RedisStore,
  userId: string,
): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ id_hash: string }>(
    "DELETE FROM sessions WHERE user_id = $1 RETURNING id_hash",
    [userId],
  );
  const hashes = res.rows.map((r) => String(r.id_hash));
  if (hashes.length) {
    const cacheKeys = hashes.flatMap((h) => {
      const normalized = ensureHashedSessionId(h);
      return normalized !== h ? [`sess:${h}`, `sess:${normalized}`] : [`sess:${h}`];
    });
    await db.cache.del(...cacheKeys);
    for (const h of hashes) {
      invalidateSessionCache(h);
      const normalized = ensureHashedSessionId(h);
      if (normalized !== h) invalidateSessionCache(normalized);
    }
  }
  return hashes.length;
}

export interface OauthStatePayload {
  redirect?: string;
  codeVerifier?: string;
  browserNonce?: string;
}

export async function saveOauthState(
  db: RedisStore,
  state: string,
  payload: OauthStatePayload,
  ttlSec = 600,
): Promise<void> {
  await db.ensureMigrated();
  const expiresAt = new Date(Date.now() + Math.max(30, ttlSec) * 1000).toISOString();
  await db.pg.query(
    `INSERT INTO oauth_states (state, payload_json, expires_at)
     VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (state) DO UPDATE
       SET payload_json = EXCLUDED.payload_json,
           expires_at = EXCLUDED.expires_at`,
    [state, JSON.stringify(payload), expiresAt],
  );
}

export async function takeOauthState(
  db: RedisStore,
  state: string,
): Promise<OauthStatePayload | null> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ payload_json: unknown }>(
    `DELETE FROM oauth_states
      WHERE state = $1 AND expires_at > $2
      RETURNING payload_json`,
    [state, nowIso()],
  );
  if (!res.rows[0]) return null;
  return toJsonVal<OauthStatePayload | null>(res.rows[0].payload_json, null);
}

// ── Bots ───────────────────────────────────────────────

export async function saveBotCredentials(
  db: RedisStore,
  creds: BotCredentials,
): Promise<void> {
  const token = (creds.botToken || "").trim();
  if (!token) throw new Error("botToken required");
  await db.ensureMigrated();
  const secret = resolveBotTokenSecret();
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error(
      "BOT_TOKEN_SECRET (or LLM_PROVIDER_SECRET, min 8 chars) is required in production to encrypt bot credentials",
    );
  }
  const storedToken = secret
    ? `enc:${encryptSecret(token, secret, { aad: `bot:${creds.botId}`, domain: "bot-credentials" })}`
    : token;
  const savedAt = creds.savedAt || nowIso();
  await db.pg.query(
    `INSERT INTO bot_credentials (bot_id, bot_token_enc, base_url, account_ref, display_name, saved_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (bot_id) DO UPDATE
       SET bot_token_enc = EXCLUDED.bot_token_enc,
           base_url = EXCLUDED.base_url,
           account_ref = EXCLUDED.account_ref,
           display_name = EXCLUDED.display_name,
           saved_at = EXCLUDED.saved_at`,
    [
      creds.botId,
      storedToken,
      creds.baseUrl ?? null,
      creds.accountRef ?? null,
      creds.displayName ?? null,
      savedAt,
    ],
  );
}

export async function getBotCredentials(
  db: RedisStore,
  botId: string,
): Promise<BotCredentials | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT bot_id, bot_token_enc, base_url, account_ref, display_name, saved_at FROM bot_credentials WHERE bot_id = $1",
    [botId],
  );
  const r = res.rows[0];
  if (!r) return null;
  const rawEnc = String(r.bot_token_enc ?? "").trim();
  if (!rawEnc) return null;
  let token = rawEnc;
  if (rawEnc.startsWith("enc:")) {
    const cipher = rawEnc.slice(4);
    const secret = resolveBotTokenSecret();
    if (!secret) return null;
    try {
      token = decryptSecret(cipher, secret, {
        aad: `bot:${botId}`,
        domain: "bot-credentials",
        requireAad: true,
      }).trim();
    } catch {
      return null;
    }
  }
  if (!token) return null;
  return {
    botId: String(r.bot_id),
    botToken: token,
    baseUrl: r.base_url != null ? String(r.base_url) : null,
    accountRef: r.account_ref != null ? String(r.account_ref) : null,
    displayName: r.display_name != null ? String(r.display_name) : null,
    savedAt: toIso(r.saved_at),
  };
}

export async function hasBotCredentials(
  db: RedisStore,
  botId: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT 1 FROM bot_credentials WHERE bot_id = $1 LIMIT 1",
    [botId],
  );
  return res.rows.length > 0;
}

export async function hasBotCredentialsMany(
  db: RedisStore,
  botIds: string[],
): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const id of botIds) out[id] = false;
  const uniq = [...new Set(botIds.filter(Boolean))];
  if (!uniq.length) return out;
  await db.ensureMigrated();
  const res = await db.pg.query<{ bot_id: string }>(
    "SELECT bot_id FROM bot_credentials WHERE bot_id = ANY($1::text[])",
    [uniq],
  );
  for (const r of res.rows) out[String(r.bot_id)] = true;
  return out;
}

export async function deleteBotCredentials(
  db: RedisStore,
  botId: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM bot_credentials WHERE bot_id = $1", [botId]);
}

function overlayBotCursor(db: RedisStore, bot: BotAccount): BotAccount {
  const cached = db.cursors.getCached(bot.id);
  return cached !== undefined ? { ...bot, updates_cursor: cached } : bot;
}

export async function upsertBotAccount(
  db: RedisStore,
  row: {
    id?: string;
    ownerUserId: string;
    displayName: string;
    accountRef?: string;
    baseUrl?: string;
    botToken?: string;
  },
): Promise<BotAccount> {
  await db.ensureMigrated();
  const id = row.id ?? newId("bot");
  const now = nowIso();
  const res = await db.pg.query(
    `INSERT INTO bot_accounts (
       id, owner_user_id, display_name, account_ref, base_url,
       updates_cursor, status, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, '', 'active', $6, $6)
     ON CONFLICT (id) DO UPDATE
       SET owner_user_id = CASE WHEN EXCLUDED.owner_user_id <> '' THEN EXCLUDED.owner_user_id ELSE bot_accounts.owner_user_id END,
           display_name = EXCLUDED.display_name,
           account_ref = COALESCE(EXCLUDED.account_ref, bot_accounts.account_ref),
           base_url = COALESCE(EXCLUDED.base_url, bot_accounts.base_url),
           updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [
      id,
      row.ownerUserId || "",
      row.displayName,
      row.accountRef ?? null,
      row.baseUrl ?? null,
      now,
    ],
  );
  const bot = overlayBotCursor(db, mapBotRow(res.rows[0]!));

  const hasNewToken = Boolean(row.botToken != null && row.botToken.trim());
  if (hasNewToken) {
    await saveBotCredentials(db, {
      botId: id,
      botToken: row.botToken!,
      baseUrl: row.baseUrl ?? bot.base_url,
      accountRef: row.accountRef ?? bot.account_ref,
      displayName: row.displayName,
      savedAt: nowIso(),
    });
    await db.del(K.botPaused(id));
  }
  if (bot.status === "active") {
    const hasTok = hasNewToken || (await hasBotCredentials(db, id));
    if (hasTok) {
      const paused =
        !hasNewToken && (await db.redis.exists(K.botPaused(id))) === 1;
      if (!paused) await markBotPollable(db, id);
    }
  }
  return bot;
}

export async function deleteBotAccount(
  db: RedisStore,
  botId: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const exists = await db.pg.query("SELECT 1 FROM bot_accounts WHERE id = $1", [botId]);
  if (!exists.rows[0]) return false;

  await unmarkBotPollable(db, botId);
  await forceReleaseBotLease(db, botId);
  db.cursors.forget(botId);

  await db.pg.withTransaction(async (tx) => {
    await tx.query("DELETE FROM memories WHERE bot_account_id = $1", [botId]);
    await tx.query("DELETE FROM messages WHERE bot_account_id = $1", [botId]);
    await tx.query("DELETE FROM peer_message_counts WHERE bot_account_id = $1", [botId]);
    await tx.query("DELETE FROM peer_context_tokens WHERE bot_account_id = $1", [botId]);
    await tx.query("DELETE FROM peer_assignments WHERE bot_account_id = $1", [botId]);
    await tx.query("DELETE FROM peers WHERE bot_account_id = $1", [botId]);
    await tx.query(
      "DELETE FROM p2p_sessions WHERE a_bot_id = $1 OR b_bot_id = $1",
      [botId],
    );
    await tx.query(
      "DELETE FROM p2p_connect_requests WHERE from_bot_id = $1 OR to_bot_id = $1",
      [botId],
    );
    await tx.query("DELETE FROM wechat_binds WHERE bot_id = $1", [botId]);
    await tx.query("DELETE FROM bot_credentials WHERE bot_id = $1", [botId]);
    await tx.query("DELETE FROM bot_accounts WHERE id = $1", [botId]);
  });

  await db.del(K.botPaused(botId), K.botCursor(botId)).catch(() => undefined);
  return true;
}

export async function listBotAccounts(db: RedisStore): Promise<BotAccount[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM bot_accounts ORDER BY created_at ASC",
  );
  return res.rows.map((r) => overlayBotCursor(db, mapBotRow(r)));
}

export async function listBotsByOwner(
  db: RedisStore,
  userId: string,
): Promise<BotAccount[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM bot_accounts WHERE owner_user_id = $1 ORDER BY created_at ASC",
    [userId],
  );
  return res.rows.map((r) => overlayBotCursor(db, mapBotRow(r)));
}

export async function peerStatsByBots(
  db: RedisStore,
  botIds: string[],
): Promise<Record<string, { peerCount: number; unapprovedPeerCount: number }>> {
  const out: Record<string, { peerCount: number; unapprovedPeerCount: number }> = {};
  for (const id of botIds) {
    out[id] = { peerCount: 0, unapprovedPeerCount: 0 };
  }
  const uniq = [...new Set(botIds.filter(Boolean))];
  if (!uniq.length) return out;
  await db.ensureMigrated();
  const res = await db.pg.query<{
    bot_account_id: string;
    total: string;
    unapproved: string;
  }>(
    `SELECT bot_account_id,
            COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE approved = 0)::text AS unapproved
       FROM peers
      WHERE bot_account_id = ANY($1::text[])
      GROUP BY bot_account_id`,
    [uniq],
  );
  for (const r of res.rows) {
    out[String(r.bot_account_id)] = {
      peerCount: toNum(r.total),
      unapprovedPeerCount: toNum(r.unapproved),
    };
  }
  return out;
}

export async function getBotAccount(
  db: RedisStore,
  id: string,
): Promise<BotAccount | undefined> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM bot_accounts WHERE id = $1", [id]);
  if (!res.rows[0]) return undefined;
  return overlayBotCursor(db, mapBotRow(res.rows[0]));
}

export async function getBotAccountsByIds(
  db: RedisStore,
  botIds: string[],
): Promise<Map<string, BotAccount>> {
  const uniq = [...new Set(botIds.filter(Boolean))];
  const map = new Map<string, BotAccount>();
  if (!uniq.length) return map;
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM bot_accounts WHERE id = ANY($1::text[])",
    [uniq],
  );
  for (const r of res.rows) {
    const b = overlayBotCursor(db, mapBotRow(r));
    map.set(b.id, b);
  }
  return map;
}

export async function getBotCursor(
  db: RedisStore,
  botId: string,
): Promise<string> {
  const local = db.cursors.getCached(botId);
  if (local !== undefined) return local;
  if (db.hasRedis) {
    try {
      const r = await db.redis.get(K.botCursor(botId));
      if (r != null) return r;
    } catch {
      /* fail open to PG */
    }
  }
  await db.ensureMigrated();
  const res = await db.pg.query<{ updates_cursor: string }>(
    "SELECT updates_cursor FROM bot_accounts WHERE id = $1",
    [botId],
  );
  return res.rows[0]?.updates_cursor != null ? String(res.rows[0].updates_cursor) : "";
}

export async function setBotCursor(
  db: RedisStore,
  botId: string,
  cursor: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.cursors.set(botId, cursor);
}

export async function setBotStatus(
  db: RedisStore,
  botId: string,
  status: "active" | "inactive",
): Promise<BotAccount> {
  await db.ensureMigrated();
  const nextStatus = status === "inactive" ? "inactive" : "active";
  const res = await db.pg.query(
    `UPDATE bot_accounts
        SET status = $2,
            updated_at = $3
      WHERE id = $1
      RETURNING *`,
    [botId, nextStatus, nowIso()],
  );
  if (!res.rows[0]) throw new Error("bot not found");
  const bot = overlayBotCursor(db, mapBotRow(res.rows[0]));
  if (bot.status === "active" && (await hasBotCredentials(db, botId))) {
    await db.del(K.botPaused(botId));
    await markBotPollable(db, botId);
  } else {
    await unmarkBotPollable(db, botId);
    await forceReleaseBotLease(db, botId);
  }
  return bot;
}

export async function updateBotDisplayName(
  db: RedisStore,
  botId: string,
  displayName: string,
): Promise<BotAccount> {
  const name = displayName.trim();
  if (!name) throw new Error("displayName required");
  if (name.length > 32) throw new Error("displayName too long (max 32)");
  await db.ensureMigrated();
  const res = await db.pg.query(
    `UPDATE bot_accounts
        SET display_name = $2,
            updated_at = $3
      WHERE id = $1
      RETURNING *`,
    [botId, name, nowIso()],
  );
  if (!res.rows[0]) throw new Error("bot not found");
  return overlayBotCursor(db, mapBotRow(res.rows[0]));
}

export interface BotProactivePatch {
  proactiveEnabled?: boolean;
  proactiveIdleHours?: number;
  proactiveMinIntervalHours?: number;
  proactiveMaxPerDay?: number;
  proactiveQuietHours?: string | null;
}

export async function updateBotProactiveSettings(
  db: RedisStore,
  botId: string,
  patch: BotProactivePatch,
): Promise<BotAccount> {
  const cur = await getBotAccount(db, botId);
  if (!cur) throw new Error("bot not found");

  let proactive_enabled = cur.proactive_enabled ? 1 : 0;
  let proactive_idle_hours = cur.proactive_idle_hours ?? null;
  let proactive_min_interval_hours = cur.proactive_min_interval_hours ?? null;
  let proactive_max_per_day = cur.proactive_max_per_day ?? null;
  let proactive_quiet_hours = cur.proactive_quiet_hours ?? null;

  if (patch.proactiveEnabled !== undefined) {
    proactive_enabled = patch.proactiveEnabled ? 1 : 0;
  }
  if (patch.proactiveIdleHours !== undefined) {
    const h = Number(patch.proactiveIdleHours);
    if (!Number.isFinite(h) || h < 0.25 || h > 24 * 30) {
      throw new Error("空闲小时须在 0.25～720 之间（0.25 = 15 分钟）");
    }
    proactive_idle_hours = h;
  }
  if (patch.proactiveMinIntervalHours !== undefined) {
    const h = Number(patch.proactiveMinIntervalHours);
    if (!Number.isFinite(h) || h < 0 || h > 24 * 30) {
      throw new Error("最小间隔须在 0～720 小时（0 = 不限制）");
    }
    proactive_min_interval_hours = h;
  }
  if (patch.proactiveMaxPerDay !== undefined) {
    const n = Math.floor(Number(patch.proactiveMaxPerDay));
    if (!Number.isFinite(n) || n < 0 || n > 9999) {
      throw new Error("每日上限须在 0～9999（0 = 不限制）");
    }
    proactive_max_per_day = n;
  }
  if (patch.proactiveQuietHours !== undefined) {
    const raw = patch.proactiveQuietHours;
    if (raw == null || String(raw).trim() === "") {
      proactive_quiet_hours = null;
    } else {
      const s = String(raw).trim();
      if (!/^\d{1,2}-\d{1,2}$/.test(s)) {
        throw new Error('proactiveQuietHours must look like "0-8"');
      }
      proactive_quiet_hours = s;
    }
  }
  const res = await db.pg.query(
    `UPDATE bot_accounts
        SET proactive_enabled = $2,
            proactive_idle_hours = $3,
            proactive_min_interval_hours = $4,
            proactive_max_per_day = $5,
            proactive_quiet_hours = $6,
            updated_at = $7
      WHERE id = $1
      RETURNING *`,
    [
      botId,
      proactive_enabled,
      proactive_idle_hours,
      proactive_min_interval_hours,
      proactive_max_per_day,
      proactive_quiet_hours,
      nowIso(),
    ],
  );
  if (!res.rows[0]) throw new Error("bot not found");
  return overlayBotCursor(db, mapBotRow(res.rows[0]));
}

// ── Personas / Square ──────────────────────────────────

export function generatePersonaSlug(ownerUserId: string, title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const shortOwner = ownerUserId.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "u";
  const rand = Math.random().toString(36).slice(2, 8);
  return `p-${shortOwner}-${base || "persona"}-${rand}`.slice(0, 64);
}

export async function createPersona(
  db: RedisStore,
  input: {
    slug?: string;
    displayName: string;
    description?: string;
    contentPolicy?: string;
    systemPrompt: string;
    isDefault?: boolean;
    ownerUserId?: string;
    visibility?: PersonaVisibility;
    tags?: string[];
    mode?: PersonaMode;
    llmProviderId?: string | null;
    webSearchEnabled?: boolean;
    graphJson?: string | object | null;
  },
): Promise<Persona> {
  const prompt = input.systemPrompt.trim();
  if (!prompt) throw new Error("systemPrompt required");
  if (prompt.length > PROMPT_MAX_CHARS) {
    throw new Error(`systemPrompt too long (max ${PROMPT_MAX_CHARS})`);
  }
  await db.ensureMigrated();
  const owner = input.ownerUserId || "system";
  const visibility: PersonaVisibility =
    input.visibility === "private" ? "private" : "public";
  const slug =
    input.slug?.trim() || generatePersonaSlug(owner, input.displayName);

  let graph_json: string | null = null;
  if (input.graphJson != null && input.graphJson !== "") {
    graph_json =
      typeof input.graphJson === "string"
        ? input.graphJson
        : JSON.stringify(input.graphJson);
  }
  const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 12);
  const personaId = newId("persona");
  const versionId = newId("pver");
  const now = nowIso();

  let persona: Persona;
  try {
    persona = await db.pg.withTransaction(async (tx) => {
      if (input.isDefault) {
        await tx.query("UPDATE personas SET is_default = 0, updated_at = $1 WHERE is_default = 1", [now]);
      }
      const pRes = await tx.query(
        `INSERT INTO personas (
           id, slug, display_name, description, content_policy,
           is_default, enabled, published_version_id, owner_user_id, visibility,
           tags_json, use_count, assign_count, fork_count,
           mode, llm_provider_id, web_search_enabled, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10::jsonb,0,0,0,$11,$12,$13,$14,$14)
         RETURNING *`,
        [
          personaId,
          slug,
          input.displayName.trim(),
          (input.description ?? "").trim(),
          input.contentPolicy ?? "standard",
          input.isDefault ? 1 : 0,
          versionId,
          owner,
          visibility,
          JSON.stringify(tags),
          input.mode === "chatflow" ? "chatflow" : "prompt",
          input.llmProviderId?.trim() || null,
          input.webSearchEnabled ? 1 : 0,
          now,
        ],
      );
      await tx.query(
        `INSERT INTO persona_versions (id, persona_id, version, system_prompt, graph_json, created_at)
         VALUES ($1, $2, 1, $3, $4, $5)`,
        [versionId, personaId, prompt, graph_json, now],
      );
      if (owner !== "system") {
        await tx.query(
          `INSERT INTO user_persona_library (user_id, persona_id, added_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, persona_id) DO NOTHING`,
          [owner, personaId, now],
        );
      }
      return mapPersonaRow(pRes.rows[0]!);
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) throw new Error("slug exists");
    throw err;
  }

  if (persona.is_default) {
    defaultPersonaIdCache.set("id", personaId);
    invalidateDefaultPersonaCache();
    defaultPersonaIdCache.set("id", personaId);
  }
  promptCache.set(personaId, prompt);
  await db.cache.del("square:personas");
  invalidatePublicPersonasSnapshot();
  return persona;
}

export async function listPersonas(db: RedisStore): Promise<Persona[]> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM personas ORDER BY slug ASC");
  return res.rows.map(mapPersonaRow);
}

export async function getPersona(
  db: RedisStore,
  id: string,
): Promise<Persona | undefined> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM personas WHERE id = $1", [id]);
  return res.rows[0] ? mapPersonaRow(res.rows[0]) : undefined;
}

export async function getPersonasByIds(
  db: RedisStore,
  personaIds: string[],
): Promise<Map<string, Persona>> {
  const uniq = [...new Set(personaIds.filter(Boolean))];
  const map = new Map<string, Persona>();
  if (!uniq.length) return map;
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM personas WHERE id = ANY($1::text[])",
    [uniq],
  );
  for (const r of res.rows) {
    const p = mapPersonaRow(r);
    map.set(p.id, p);
  }
  return map;
}

export async function getPersonaBySlug(
  db: RedisStore,
  slug: string,
): Promise<Persona | undefined> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM personas WHERE slug = $1", [slug]);
  return res.rows[0] ? mapPersonaRow(res.rows[0]) : undefined;
}

export async function getPublishedPromptFromPersona(
  db: RedisStore,
  persona: Persona,
): Promise<string | null> {
  const cached = promptCache.get(persona.id);
  if (cached !== undefined) return cached;
  if (!persona.published_version_id) {
    promptCache.set(persona.id, null);
    return null;
  }
  await db.ensureMigrated();
  const prompt = await db.cache.getOrLoad<string | null>(
    `prompt:${persona.id}:${persona.published_version_id}`,
    300,
    async () => {
      const res = await db.pg.query<{ system_prompt: string }>(
        "SELECT system_prompt FROM persona_versions WHERE id = $1",
        [persona.published_version_id],
      );
      return res.rows[0] ? String(res.rows[0].system_prompt) : null;
    },
  );
  promptCache.set(persona.id, prompt);
  return prompt;
}

export async function getPublishedPromptsMany(
  db: RedisStore,
  personas: Persona[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!personas.length) return map;

  const needFetch: Persona[] = [];
  for (const p of personas) {
    const cached = promptCache.get(p.id);
    if (cached !== undefined) {
      if (cached) map.set(p.id, cached);
      continue;
    }
    if (!p.published_version_id) {
      promptCache.set(p.id, null);
      continue;
    }
    needFetch.push(p);
  }

  if (needFetch.length) {
    await db.ensureMigrated();
    const versionIds = needFetch.map((p) => p.published_version_id!);
    const res = await db.pg.query<{ id: string; system_prompt: string }>(
      "SELECT id, system_prompt FROM persona_versions WHERE id = ANY($1::text[])",
      [versionIds],
    );
    const byVer = new Map<string, string>();
    for (const r of res.rows) {
      byVer.set(String(r.id), String(r.system_prompt));
    }
    for (const p of needFetch) {
      const prompt = byVer.get(p.published_version_id!) ?? null;
      promptCache.set(p.id, prompt);
      if (prompt) map.set(p.id, prompt);
    }
  }
  return map;
}

export async function getPublishedPrompt(
  db: RedisStore,
  personaId: string,
): Promise<string | null> {
  const cached = promptCache.get(personaId);
  if (cached !== undefined) return cached;
  const p = await getPersona(db, personaId);
  if (!p) {
    promptCache.set(personaId, null);
    return null;
  }
  return getPublishedPromptFromPersona(db, p);
}

export async function publishPersonaVersion(
  db: RedisStore,
  personaId: string,
  systemPrompt: string,
  graphJson?: string | null,
): Promise<PersonaVersion> {
  const prompt = systemPrompt.trim();
  if (!prompt) throw new Error("systemPrompt required");
  if (prompt.length > PROMPT_MAX_CHARS) {
    throw new Error(`systemPrompt too long (max ${PROMPT_MAX_CHARS})`);
  }
  await db.ensureMigrated();
  const MAX_VERSIONS = 50;
  const now = nowIso();
  const versionId = newId("pver");

  const version = await db.pg.withTransaction(async (tx) => {
    const pRes = await tx.query("SELECT * FROM personas WHERE id = $1 FOR UPDATE", [personaId]);
    if (!pRes.rows[0]) throw new Error("persona not found");
    const p = mapPersonaRow(pRes.rows[0]);

    const seqRes = await tx.query<{ max_v: string | number }>(
      "SELECT COALESCE(MAX(version), 0) AS max_v FROM persona_versions WHERE persona_id = $1",
      [personaId],
    );
    const verNum = toNum(seqRes.rows[0]?.max_v) + 1;

    let graph_json: string | null = null;
    if (graphJson === undefined) {
      if (p.published_version_id) {
        const prev = await tx.query<{ graph_json: string | null }>(
          "SELECT graph_json FROM persona_versions WHERE id = $1",
          [p.published_version_id],
        );
        graph_json = prev.rows[0]?.graph_json != null ? String(prev.rows[0].graph_json) : null;
      }
    } else if (graphJson !== null && graphJson !== "") {
      graph_json = graphJson;
    }

    const vRes = await tx.query(
      `INSERT INTO persona_versions (id, persona_id, version, system_prompt, graph_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [versionId, personaId, verNum, prompt, graph_json, now],
    );
    await tx.query(
      "UPDATE personas SET published_version_id = $2, updated_at = $3 WHERE id = $1",
      [personaId, versionId, now],
    );
    await tx.query(
      `DELETE FROM persona_versions
        WHERE persona_id = $1
          AND id <> $2
          AND id NOT IN (
            SELECT id FROM persona_versions
             WHERE persona_id = $1
             ORDER BY version DESC
             LIMIT $3
          )`,
      [personaId, versionId, MAX_VERSIONS],
    );
    return mapPersonaVersionRow(vRes.rows[0]!);
  });

  invalidatePromptCache(personaId);
  promptCache.set(personaId, prompt);
  return version;
}

export async function getPublishedGraph(
  db: RedisStore,
  personaId: string,
): Promise<unknown | null> {
  const p = await getPersona(db, personaId);
  if (!p?.published_version_id) return null;
  return getPublishedGraphFromPersona(db, p);
}

export async function getPublishedGraphFromPersona(
  db: RedisStore,
  persona: Persona,
): Promise<unknown | null> {
  if (!persona.published_version_id) return null;
  await db.ensureMigrated();
  const res = await db.pg.query<{ graph_json: string | null }>(
    "SELECT graph_json FROM persona_versions WHERE id = $1",
    [persona.published_version_id],
  );
  const raw = res.rows[0]?.graph_json;
  if (!raw) return null;
  try {
    return JSON.parse(String(raw)) as unknown;
  } catch {
    return null;
  }
}

export async function updatePersonaMeta(
  db: RedisStore,
  personaId: string,
  patch: {
    displayName?: string;
    description?: string;
    tags?: string[];
    visibility?: PersonaVisibility;
    systemPrompt?: string;
    graphJson?: string | object | null;
    mode?: PersonaMode;
    llmProviderId?: string | null;
    webSearchEnabled?: boolean;
  },
): Promise<Persona> {
  const p = await getPersona(db, personaId);
  if (!p) throw new Error("persona not found");
  const displayName = patch.displayName != null ? patch.displayName.trim() : p.display_name;
  const description = patch.description != null ? patch.description.trim() : p.description;
  const tags = patch.tags
    ? patch.tags.map((t) => t.trim()).filter(Boolean).slice(0, 12)
    : p.tags;
  const visibility = patch.visibility ?? p.visibility;
  const mode =
    patch.mode != null ? (patch.mode === "chatflow" ? "chatflow" : "prompt") : p.mode ?? "prompt";
  const llmProviderId =
    patch.llmProviderId !== undefined
      ? patch.llmProviderId?.trim() || null
      : p.llm_provider_id ?? null;
  const webSearchEnabled =
    patch.webSearchEnabled !== undefined
      ? patch.webSearchEnabled
        ? 1
        : 0
      : p.web_search_enabled
        ? 1
        : 0;

  await db.pg.query(
    `UPDATE personas
        SET display_name = $2,
            description = $3,
            tags_json = $4::jsonb,
            visibility = $5,
            mode = $6,
            llm_provider_id = $7,
            web_search_enabled = $8,
            updated_at = $9
      WHERE id = $1`,
    [
      personaId,
      displayName,
      description,
      JSON.stringify(tags),
      visibility,
      mode,
      llmProviderId,
      webSearchEnabled,
      nowIso(),
    ],
  );
  await db.cache.del("square:personas");
  invalidatePublicPersonasSnapshot();

  const hasPrompt = patch.systemPrompt != null;
  const hasGraph = patch.graphJson !== undefined;
  if (hasPrompt || hasGraph) {
    let prompt = patch.systemPrompt;
    if (prompt == null) {
      prompt = (await getPublishedPrompt(db, personaId)) || "";
    }
    let graphStr: string | null | undefined;
    if (hasGraph) {
      if (patch.graphJson === null || patch.graphJson === "") {
        graphStr = null;
      } else if (typeof patch.graphJson === "string") {
        graphStr = patch.graphJson;
      } else {
        graphStr = JSON.stringify(patch.graphJson);
      }
    }
    await publishPersonaVersion(db, personaId, prompt, graphStr);
  }
  return (await getPersona(db, personaId))!;
}

export async function softDeletePersona(
  db: RedisStore,
  personaId: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.withTransaction(async (tx) => {
    const res = await tx.query<{ owner_user_id: string }>(
      "UPDATE personas SET enabled = 0, updated_at = $2 WHERE id = $1 RETURNING owner_user_id",
      [personaId, nowIso()],
    );
    if (!res.rows[0]) throw new Error("persona not found");
    const owner = String(res.rows[0].owner_user_id);
    if (owner && owner !== "system") {
      await tx.query(
        "DELETE FROM user_persona_library WHERE user_id = $1 AND persona_id = $2",
        [owner, personaId],
      );
    }
  });
  await db.cache.del("square:personas");
  invalidatePublicPersonasSnapshot();
}

export async function restorePersona(
  db: RedisStore,
  personaId: string,
): Promise<Persona> {
  await db.ensureMigrated();
  const persona = await db.pg.withTransaction(async (tx) => {
    const res = await tx.query(
      "UPDATE personas SET enabled = 1, updated_at = $2 WHERE id = $1 RETURNING *",
      [personaId, nowIso()],
    );
    if (!res.rows[0]) throw new Error("persona not found");
    const p = mapPersonaRow(res.rows[0]);
    if (p.owner_user_id && p.owner_user_id !== "system") {
      await tx.query(
        `INSERT INTO user_persona_library (user_id, persona_id, added_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, persona_id) DO NOTHING`,
        [p.owner_user_id, personaId, nowIso()],
      );
    }
    return p;
  });
  await db.cache.del("square:personas");
  invalidatePublicPersonasSnapshot();
  return persona;
}

export async function setDefaultPersona(
  db: RedisStore,
  personaId: string,
): Promise<Persona> {
  await db.ensureMigrated();
  const now = nowIso();
  const p = await db.pg.withTransaction(async (tx) => {
    const cur = await tx.query("SELECT * FROM personas WHERE id = $1", [personaId]);
    if (!cur.rows[0]) throw new Error("persona not found");
    if (!toNum(cur.rows[0].enabled, 1)) {
      throw new Error("cannot set disabled persona as default");
    }
    await tx.query("UPDATE personas SET is_default = 0, updated_at = $1 WHERE is_default = 1", [now]);
    const upd = await tx.query(
      "UPDATE personas SET is_default = 1, updated_at = $2 WHERE id = $1 RETURNING *",
      [personaId, now],
    );
    return mapPersonaRow(upd.rows[0]!);
  });
  await db.cache.del("square:personas");
  invalidateDefaultPersonaCache();
  defaultPersonaIdCache.set("id", personaId);
  invalidatePublicPersonasSnapshot();
  return p;
}

const publicPersonasSnapshot = new SnapshotCache<readonly Persona[]>(
  SQUARE_SNAPSHOT_MS,
);

registerCacheInvalidationHook((ev) => {
  if (ev.kind === "square") publicPersonasSnapshot.invalidate();
});

export function invalidatePublicPersonasSnapshot(): void {
  broadcastCacheInvalidation({ kind: "square" });
}

export async function listPublicPersonasCached(
  db: RedisStore,
): Promise<readonly Persona[]> {
  return publicPersonasSnapshot.get(async () => {
    await db.ensureMigrated();
    const rows = await db.cache.getOrLoad<Persona[]>(
      "square:personas",
      30,
      async () => {
        const res = await db.pg.query(
          "SELECT * FROM personas WHERE enabled = 1 AND visibility = 'public'",
        );
        return res.rows.map(mapPersonaRow);
      },
    );
    return Object.freeze(rows);
  });
}

export type PublicPersonaSort = "heat" | "use" | "recent" | "name";

export async function searchPublicPersonas(
  db: RedisStore,
  opts: {
    q?: string;
    limit?: number;
    offset?: number;
    sort?: PublicPersonaSort;
  } = {},
): Promise<{ items: Persona[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  const q = (opts.q ?? "").trim().toLowerCase();
  const sort: PublicPersonaSort =
    opts.sort === "recent" ||
    opts.sort === "name" ||
    opts.sort === "use" ||
    opts.sort === "heat"
      ? opts.sort
      : "heat";
  const all = await listPublicPersonasCached(db);
  const items: Persona[] = [];
  for (const p of all) {
    if (q) {
      const hay = [
        p.display_name,
        p.description,
        p.slug,
        ...(p.tags || []),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    items.push(p);
  }
  items.sort((a, b) => {
    if (sort === "name") {
      return a.display_name.localeCompare(b.display_name, "zh");
    }
    if (sort === "recent") {
      return (b.updated_at || "").localeCompare(a.updated_at || "");
    }
    if (sort === "use") {
      return (
        (b.use_count || 0) - (a.use_count || 0) ||
        (b.updated_at || "").localeCompare(a.updated_at || "")
      );
    }
    return (
      personaHeatScore(b) - personaHeatScore(a) ||
      (b.updated_at || "").localeCompare(a.updated_at || "")
    );
  });
  return {
    total: items.length,
    items: items.slice(offset, offset + limit),
  };
}

export async function listPersonasByOwner(
  db: RedisStore,
  userId: string,
  opts: { includeDisabled?: boolean } = {},
): Promise<Persona[]> {
  await db.ensureMigrated();
  const sql = opts.includeDisabled
    ? "SELECT * FROM personas WHERE owner_user_id = $1 ORDER BY updated_at DESC"
    : "SELECT * FROM personas WHERE owner_user_id = $1 AND enabled = 1 ORDER BY updated_at DESC";
  const res = await db.pg.query(sql, [userId]);
  return res.rows.map(mapPersonaRow);
}

export async function listUserPersonaLibrary(
  db: RedisStore,
  userId: string,
): Promise<Persona[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT p.*
       FROM personas p
      WHERE p.enabled = 1
        AND (
          (p.owner_user_id = 'system' AND p.visibility = 'public')
          OR p.owner_user_id = $1
          OR (
            p.visibility = 'public'
            AND EXISTS (
              SELECT 1 FROM user_persona_library l
               WHERE l.user_id = $1 AND l.persona_id = p.id
            )
          )
        )`,
    [userId],
  );
  return res.rows
    .map(mapPersonaRow)
    .sort((a, b) => a.display_name.localeCompare(b.display_name, "zh"));
}

export async function getPersonaLibraryIdSet(
  db: RedisStore,
  userId: string,
): Promise<Set<string>> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ persona_id: string }>(
    "SELECT persona_id FROM user_persona_library WHERE user_id = $1",
    [userId],
  );
  return new Set(res.rows.map((r) => String(r.persona_id)));
}

export function isInPersonaLibraryLocal(
  p: Persona,
  userId: string,
  libIds: Set<string>,
): boolean {
  if (p.owner_user_id === "system" && p.visibility === "public") return true;
  if (p.owner_user_id === userId) return true;
  return libIds.has(p.id);
}

export async function getStickerLibraryIdSet(
  db: RedisStore,
  userId: string,
): Promise<Set<string>> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ sticker_id: string }>(
    "SELECT sticker_id FROM user_sticker_library WHERE user_id = $1",
    [userId],
  );
  return new Set(res.rows.map((r) => String(r.sticker_id)));
}

export async function userCanUsePersona(
  db: RedisStore,
  userId: string,
  personaId: string,
): Promise<boolean> {
  const p = await getPersona(db, personaId);
  if (!p || !p.enabled) return false;
  if (p.owner_user_id === "system" && p.visibility === "public") return true;
  if (p.owner_user_id === userId) return true;
  if (p.visibility === "private") return false;
  const res = await db.pg.query(
    "SELECT 1 FROM user_persona_library WHERE user_id = $1 AND persona_id = $2 LIMIT 1",
    [userId, personaId],
  );
  return res.rows.length > 0;
}

export async function addPersonaToLibrary(
  db: RedisStore,
  userId: string,
  personaId: string,
): Promise<Persona> {
  await db.ensureMigrated();
  const { persona, changed } = await db.pg.withTransaction(async (tx) => {
    const pRes = await tx.query("SELECT * FROM personas WHERE id = $1", [personaId]);
    if (!pRes.rows[0]) throw new Error("persona not found");
    const p = mapPersonaRow(pRes.rows[0]);
    if (!p.enabled) throw new Error("persona not found");
    if (p.visibility === "private" && p.owner_user_id !== userId) {
      throw new Error("persona is private");
    }
    const ins = await tx.query(
      `INSERT INTO user_persona_library (user_id, persona_id, added_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, persona_id) DO NOTHING`,
      [userId, personaId, nowIso()],
    );
    if (ins.rowCount > 0 && p.owner_user_id !== userId) {
      const upd = await tx.query(
        "UPDATE personas SET use_count = use_count + 1 WHERE id = $1 RETURNING *",
        [personaId],
      );
      return { persona: mapPersonaRow(upd.rows[0]!), changed: true };
    }
    return { persona: p, changed: false };
  });
  if (changed) {
    await db.cache.del("square:personas");
    invalidatePublicPersonasSnapshot();
  }
  return persona;
}

export async function removePersonaFromLibrary(
  db: RedisStore,
  userId: string,
  personaId: string,
): Promise<void> {
  await db.ensureMigrated();
  const changed = await db.pg.withTransaction(async (tx) => {
    const del = await tx.query(
      "DELETE FROM user_persona_library WHERE user_id = $1 AND persona_id = $2",
      [userId, personaId],
    );
    if (del.rowCount === 0) return false;
    const upd = await tx.query(
      `UPDATE personas
          SET use_count = GREATEST(0, use_count - 1)
        WHERE id = $1 AND owner_user_id <> $2 AND use_count > 0`,
      [personaId, userId],
    );
    return upd.rowCount > 0;
  });
  if (changed) {
    await db.cache.del("square:personas");
    invalidatePublicPersonasSnapshot();
  }
}

export async function isInPersonaLibrary(
  db: RedisStore,
  userId: string,
  personaId: string,
): Promise<boolean> {
  const p = await getPersona(db, personaId);
  if (!p) return false;
  if (p.owner_user_id === "system" && p.visibility === "public") return true;
  if (p.owner_user_id === userId) return true;
  const res = await db.pg.query(
    "SELECT 1 FROM user_persona_library WHERE user_id = $1 AND persona_id = $2 LIMIT 1",
    [userId, personaId],
  );
  return res.rows.length > 0;
}

export async function forkPersona(
  db: RedisStore,
  input: {
    sourceId: string;
    ownerUserId: string;
    displayName?: string;
    allowPrivateSource?: boolean;
  },
): Promise<{ persona: Persona; systemPrompt: string }> {
  const source = await getPersona(db, input.sourceId);
  if (!source || !source.enabled) {
    throw new Error("persona not found");
  }
  if (source.visibility === "private") {
    const ok =
      source.owner_user_id === input.ownerUserId || input.allowPrivateSource;
    if (!ok) throw new Error("persona is private");
  }
  const systemPrompt = await getPublishedPrompt(db, source.id);
  if (!systemPrompt?.trim()) {
    throw new Error("persona has no published prompt");
  }
  const sourceGraph = await getPublishedGraph(db, source.id);
  const displayName = (
    input.displayName?.trim() || `${source.display_name} 的改编`
  ).slice(0, 64);
  const tags = [...(source.tags || [])];
  if (!tags.includes("fork")) tags.push("fork");

  const persona = await createPersona(db, {
    displayName,
    description: source.description,
    contentPolicy: source.content_policy,
    systemPrompt,
    ownerUserId: input.ownerUserId,
    visibility: "private",
    tags: tags.slice(0, 12),
    mode: source.mode === "chatflow" ? "chatflow" : "prompt",
    llmProviderId: null,
    webSearchEnabled: Boolean(source.web_search_enabled),
    ...(sourceGraph ? { graphJson: JSON.stringify(sourceGraph) } : {}),
  });

  const now = nowIso();
  const updated = await db.pg.withTransaction(async (tx) => {
    const pRes = await tx.query(
      `UPDATE personas
          SET forked_from_id = $2,
              forked_from_slug = $3,
              forked_from_name = $4,
              updated_at = $5
        WHERE id = $1
        RETURNING *`,
      [persona.id, source.id, source.slug, source.display_name, now],
    );
    await tx.query(
      "UPDATE personas SET fork_count = fork_count + 1, updated_at = $2 WHERE id = $1",
      [source.id, now],
    );
    return mapPersonaRow(pRes.rows[0]!);
  });

  await db.cache.del("square:personas");
  invalidatePublicPersonasSnapshot();
  return { persona: updated, systemPrompt };
}

// ── Peers / assignments ────────────────────────────────

export async function getPeer(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<Peer | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM peers WHERE bot_account_id = $1 AND peer_id = $2",
    [botAccountId, peerId],
  );
  return res.rows[0] ? mapPeerRow(res.rows[0]) : null;
}

export async function ensurePeer(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  displayName?: string,
): Promise<Peer> {
  await db.ensureMigrated();
  const id = newId("peer");
  const now = nowIso();
  const res = await db.pg.query(
    `INSERT INTO peers (id, bot_account_id, peer_id, display_name, approved, created_at)
     VALUES ($1, $2, $3, $4, 0, $5)
     ON CONFLICT (bot_account_id, peer_id) DO UPDATE
       SET display_name = COALESCE(NULLIF(peers.display_name, ''), EXCLUDED.display_name)
     RETURNING *`,
    [id, botAccountId, peerId, displayName ?? null, now],
  );
  return mapPeerRow(res.rows[0]!);
}

export async function approvePeer(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<Peer> {
  await ensurePeer(db, botAccountId, peerId);
  const res = await db.pg.query(
    `UPDATE peers
        SET approved = 1,
            approved_at = $3
      WHERE bot_account_id = $1 AND peer_id = $2
      RETURNING *`,
    [botAccountId, peerId, nowIso()],
  );
  return mapPeerRow(res.rows[0]!);
}

export async function touchPeerActivity(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  at: string = nowIso(),
): Promise<void> {
  await ensurePeer(db, botAccountId, peerId);
  await db.pg.query(
    `UPDATE peers
        SET last_activity_at = $3
      WHERE bot_account_id = $1 AND peer_id = $2`,
    [botAccountId, peerId, at],
  );
}

export async function touchPeerActivityFrom(
  db: RedisStore,
  peer: Peer,
  at: string = nowIso(),
): Promise<void> {
  peer.last_activity_at = at;
  await db.ensureMigrated();
  await db.pg.query(
    `UPDATE peers
        SET last_activity_at = $3
      WHERE bot_account_id = $1 AND peer_id = $2`,
    [peer.bot_account_id, peer.peer_id, at],
  );
}

export async function setPeerProactiveEnabled(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  enabled: boolean,
): Promise<Peer> {
  const peer = await ensurePeer(db, botAccountId, peerId);
  if (enabled && !peer.approved) {
    throw new Error("peer must be approved before enabling proactive");
  }
  const res = await db.pg.query(
    `UPDATE peers
        SET proactive_enabled = $3
      WHERE bot_account_id = $1 AND peer_id = $2
      RETURNING *`,
    [botAccountId, peerId, enabled ? 1 : 0],
  );
  return mapPeerRow(res.rows[0]!);
}

export async function listProactivePeerIds(
  db: RedisStore,
  botAccountId: string,
): Promise<string[]> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ peer_id: string }>(
    "SELECT peer_id FROM peers WHERE bot_account_id = $1 AND proactive_enabled = 1",
    [botAccountId],
  );
  return res.rows.map((r) => String(r.peer_id));
}

export async function listProactivePeersForBots(
  db: RedisStore,
  botIds: string[],
): Promise<Map<string, Peer[]>> {
  const map = new Map<string, Peer[]>();
  const uniq = [...new Set(botIds.filter(Boolean))];
  if (!uniq.length) return map;
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM peers
      WHERE bot_account_id = ANY($1::text[])
        AND approved = 1
        AND proactive_enabled = 1`,
    [uniq],
  );
  for (const r of res.rows) {
    const p = mapPeerRow(r);
    const list = map.get(p.bot_account_id) ?? [];
    list.push(p);
    map.set(p.bot_account_id, list);
  }
  return map;
}

export async function getContextToken(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<string | null> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ context_token: string }>(
    "SELECT context_token FROM peer_context_tokens WHERE bot_account_id = $1 AND peer_id = $2",
    [botAccountId, peerId],
  );
  const v = res.rows[0]?.context_token;
  return typeof v === "string" && v.trim() ? v : null;
}

const proactiveLockTokens = new Map<string, string>();

export async function tryAcquireProactiveLock(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  ttlSec: number,
  token?: string,
): Promise<boolean> {
  const key = K.proactiveLock(botAccountId, peerId);
  const tok = token ?? newId("plock");
  const ok = await db.redis.set(
    key,
    tok,
    "EX",
    Math.max(30, ttlSec),
    "NX",
  );
  if (ok === "OK") {
    proactiveLockTokens.set(key, tok);
    return true;
  }
  return false;
}

export async function releaseProactiveLock(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  token?: string,
): Promise<void> {
  const key = K.proactiveLock(botAccountId, peerId);
  const tok = token ?? proactiveLockTokens.get(key);
  if (!tok) return;
  proactiveLockTokens.delete(key);
  await atomicReleaseLock(db, key, tok);
}

export async function getProactiveDayCount(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  day: string = dayKey(),
): Promise<number> {
  return getEphemeralCounter(db, `proactive:day:${botAccountId}|${peerId}|${day}`);
}

export async function incrProactiveDayCount(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  day: string = dayKey(),
): Promise<number> {
  return incrEphemeralCounter(
    db,
    `proactive:day:${botAccountId}|${peerId}|${day}`,
    60 * 60 * 48,
  );
}

export async function markPeerProactive(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  opts: { sent: boolean; at?: string },
): Promise<Peer> {
  await ensurePeer(db, botAccountId, peerId);
  const at = opts.at ?? nowIso();
  const res = opts.sent
    ? await db.pg.query(
        `UPDATE peers
            SET last_proactive_attempt_at = $3,
                last_proactive_at = $3,
                last_activity_at = $3
          WHERE bot_account_id = $1 AND peer_id = $2
          RETURNING *`,
        [botAccountId, peerId, at],
      )
    : await db.pg.query(
        `UPDATE peers
            SET last_proactive_attempt_at = $3
          WHERE bot_account_id = $1 AND peer_id = $2
          RETURNING *`,
        [botAccountId, peerId, at],
      );
  return mapPeerRow(res.rows[0]!);
}

export async function listPeers(
  db: RedisStore,
  botAccountId?: string,
): Promise<Peer[]> {
  await db.ensureMigrated();
  const res = botAccountId
    ? await db.pg.query("SELECT * FROM peers WHERE bot_account_id = $1", [botAccountId])
    : await db.pg.query("SELECT * FROM peers");
  return res.rows.map(mapPeerRow);
}

export async function listPeersForBots(
  db: RedisStore,
  botIds: string[],
): Promise<Peer[]> {
  const uniq = [...new Set(botIds.filter(Boolean))];
  if (!uniq.length) return [];
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM peers WHERE bot_account_id = ANY($1::text[])",
    [uniq],
  );
  return res.rows.map(mapPeerRow);
}

export async function setAssignment(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  personaId: string,
): Promise<void> {
  await db.ensureMigrated();
  const now = nowIso();
  const changed = await db.pg.withTransaction(async (tx) => {
    const prevRes = await tx.query<{ persona_id: string }>(
      "SELECT persona_id FROM peer_assignments WHERE bot_account_id = $1 AND peer_id = $2",
      [botAccountId, peerId],
    );
    const prev = prevRes.rows[0] ? String(prevRes.rows[0].persona_id) : null;
    await tx.query(
      `INSERT INTO peer_assignments (bot_account_id, peer_id, persona_id, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (bot_account_id, peer_id) DO UPDATE
         SET persona_id = EXCLUDED.persona_id,
             updated_at = EXCLUDED.updated_at`,
      [botAccountId, peerId, personaId, now],
    );
    if (prev !== personaId) {
      const upd = await tx.query(
        "UPDATE personas SET assign_count = assign_count + 1, updated_at = $2 WHERE id = $1",
        [personaId, now],
      );
      return upd.rowCount > 0;
    }
    return false;
  });
  if (changed) {
    await db.cache.del("square:personas");
    invalidatePublicPersonasSnapshot();
  }
}

export async function getAssignment(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<{ persona_id: string } | undefined> {
  const personaId = await getAssignmentPersonaId(db, botAccountId, peerId);
  return personaId ? { persona_id: personaId } : undefined;
}

export async function getAssignmentPersonaId(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<string | null> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ persona_id: string }>(
    "SELECT persona_id FROM peer_assignments WHERE bot_account_id = $1 AND peer_id = $2",
    [botAccountId, peerId],
  );
  return res.rows[0] ? String(res.rows[0].persona_id) : null;
}

export async function getAssignmentsMany(
  db: RedisStore,
  pairs: Array<{ botAccountId: string; peerId: string }>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!pairs.length) return map;
  await db.ensureMigrated();
  const botIds = pairs.map((p) => p.botAccountId);
  const peerIds = pairs.map((p) => p.peerId);
  const res = await db.pg.query<{
    bot_account_id: string;
    peer_id: string;
    persona_id: string;
  }>(
    `SELECT a.bot_account_id, a.peer_id, a.persona_id
       FROM peer_assignments a
       JOIN UNNEST($1::text[], $2::text[]) AS p(bot_id, peer_id)
         ON a.bot_account_id = p.bot_id AND a.peer_id = p.peer_id`,
    [botIds, peerIds],
  );
  for (const r of res.rows) {
    map.set(`${String(r.bot_account_id)}|${String(r.peer_id)}`, String(r.persona_id));
  }
  return map;
}

export async function getDefaultPersona(
  db: RedisStore,
): Promise<Persona | undefined> {
  const cachedId = defaultPersonaIdCache.get("id");
  if (cachedId) {
    const p = await getPersona(db, cachedId);
    if (p?.enabled) return p;
  }
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM personas
      WHERE enabled = 1
      ORDER BY is_default DESC, (visibility = 'public') DESC, slug ASC
      LIMIT 1`,
  );
  const def = res.rows[0] ? mapPersonaRow(res.rows[0]) : undefined;
  if (def) defaultPersonaIdCache.set("id", def.id);
  return def;
}

export async function resolvePersonaForPeer(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  ownerUserId?: string,
): Promise<Persona | undefined> {
  const assigned = await getAssignmentPersonaId(db, botAccountId, peerId);
  if (assigned) {
    const p = await getPersona(db, assigned);
    if (p?.enabled) {
      if (p.owner_user_id === "system" && p.visibility === "public") return p;
      if (p.visibility === "public") return p;
      const owner =
        ownerUserId ?? (await getBotAccount(db, botAccountId))?.owner_user_id;
      if (owner && (await userCanUsePersona(db, owner, assigned))) return p;
    }
  }
  return getDefaultPersona(db);
}

// ── Messages / memories ────────────────────────────────

export async function insertMessage(
  db: RedisStore,
  row: {
    botAccountId: string;
    peerId: string;
    personaId?: string | null;
    role: "user" | "assistant" | "system";
    content: string;
    contextToken?: string | null;
  },
): Promise<MessageRow> {
  await db.ensureMigrated();
  const maxMsgs = maxMessagesPerPeer();
  const msg: MessageRow = {
    id: newId("msg"),
    bot_account_id: row.botAccountId,
    peer_id: row.peerId,
    persona_id: row.personaId ?? null,
    role: row.role,
    content: row.content,
    context_token: row.contextToken ?? null,
    created_at: nowIso(),
  };
  await db.pg.withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO messages (
         id, bot_account_id, peer_id, persona_id, role, content, context_token, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        msg.id,
        msg.bot_account_id,
        msg.peer_id,
        msg.persona_id,
        msg.role,
        msg.content,
        msg.context_token,
        msg.created_at,
      ],
    );
    if (maxMsgs > 0) {
      await tx.query(
        `DELETE FROM messages
          WHERE bot_account_id = $1 AND peer_id = $2
            AND seq <= COALESCE((
              SELECT seq FROM messages
               WHERE bot_account_id = $1 AND peer_id = $2
               ORDER BY seq DESC
               OFFSET $3 LIMIT 1
            ), -1)`,
        [msg.bot_account_id, msg.peer_id, maxMsgs],
      );
    }
    if (row.role === "user") {
      const cntRes = await tx.query<{ user_msg_count: string | number | bigint }>(
        `INSERT INTO peer_message_counts (bot_account_id, peer_id, user_msg_count)
         VALUES ($1, $2, 1)
         ON CONFLICT (bot_account_id, peer_id) DO UPDATE
           SET user_msg_count = peer_message_counts.user_msg_count + 1
         RETURNING user_msg_count`,
        [msg.bot_account_id, msg.peer_id],
      );
      const n = toNum(cntRes.rows[0]?.user_msg_count);
      if (n > 0) msg.user_count = n;
    }
  });
  return msg;
}

export async function listRecentMessages(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  limit: number,
  personaId?: string | null,
): Promise<MessageRow[]> {
  await db.ensureMigrated();
  const safeLimit = Math.max(0, Math.floor(limit));
  if (!safeLimit) return [];
  const res = personaId
    ? await db.pg.query(
        `SELECT * FROM messages
          WHERE bot_account_id = $1 AND peer_id = $2
            AND (persona_id IS NULL OR persona_id = $3)
          ORDER BY seq DESC
          LIMIT $4`,
        [botAccountId, peerId, personaId, safeLimit],
      )
    : await db.pg.query(
        `SELECT * FROM messages
          WHERE bot_account_id = $1 AND peer_id = $2
          ORDER BY seq DESC
          LIMIT $3`,
        [botAccountId, peerId, safeLimit],
      );
  return res.rows.map(mapMessageRow).reverse();
}

export async function countUserMessages(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ user_msg_count: string | number | bigint }>(
    "SELECT user_msg_count FROM peer_message_counts WHERE bot_account_id = $1 AND peer_id = $2",
    [botAccountId, peerId],
  );
  return toNum(res.rows[0]?.user_msg_count);
}

export async function clearMessages(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.withTransaction(async (tx) => {
    await tx.query(
      "DELETE FROM messages WHERE bot_account_id = $1 AND peer_id = $2",
      [botAccountId, peerId],
    );
    await tx.query(
      "DELETE FROM peer_message_counts WHERE bot_account_id = $1 AND peer_id = $2",
      [botAccountId, peerId],
    );
  });
}

export async function upsertContextToken(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  contextToken: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query(
    `INSERT INTO peer_context_tokens (bot_account_id, peer_id, context_token, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (bot_account_id, peer_id) DO UPDATE
       SET context_token = EXCLUDED.context_token,
           updated_at = EXCLUDED.updated_at`,
    [botAccountId, peerId, contextToken, nowIso()],
  );
}

export async function listMemories(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  personaId: string,
): Promise<MemoryRow[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM memories
      WHERE bot_account_id = $1 AND peer_id = $2 AND persona_id = $3
      ORDER BY created_at ASC, id ASC`,
    [botAccountId, peerId, personaId],
  );
  return res.rows.map(mapMemoryRow);
}

export async function listMemoryPersonaIds(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
): Promise<string[]> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ persona_id: string }>(
    `SELECT DISTINCT persona_id FROM memories
      WHERE bot_account_id = $1 AND peer_id = $2`,
    [botAccountId, peerId],
  );
  return res.rows.map((r) => String(r.persona_id));
}

export async function replaceMemories(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  personaId: string,
  facts: string[],
  opts?: { maxItems?: number },
): Promise<void> {
  await db.ensureMigrated();
  const maxItems = Math.max(1, opts?.maxItems ?? 100);
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const f of facts) {
    const t = (f ?? "").trim();
    if (!t) continue;
    const low = t.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    cleaned.push(t);
  }
  const capped = cleaned.length > maxItems ? cleaned.slice(-maxItems) : cleaned;
  const at = nowIso();
  await db.pg.withTransaction(async (tx) => {
    await tx.query(
      "DELETE FROM memories WHERE bot_account_id = $1 AND peer_id = $2 AND persona_id = $3",
      [botAccountId, peerId, personaId],
    );
    if (capped.length) {
      const ids = capped.map(() => newId("mem"));
      await tx.query(
        `INSERT INTO memories (
           id, bot_account_id, peer_id, persona_id, kind, content, created_at, updated_at
         )
         SELECT id, $2, $3, $4, 'fact', content, $5, $5
           FROM UNNEST($1::text[], $6::text[]) AS t(id, content)`,
        [ids, botAccountId, peerId, personaId, at, capped],
      );
    }
  });
}

export async function deleteMemory(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  personaId: string,
  memoryId: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `DELETE FROM memories
      WHERE bot_account_id = $1 AND peer_id = $2 AND persona_id = $3 AND id = $4`,
    [botAccountId, peerId, personaId, memoryId],
  );
  return res.rowCount > 0;
}

export async function clearMemories(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  personaId?: string,
): Promise<void> {
  await db.ensureMigrated();
  if (personaId) {
    await db.pg.query(
      "DELETE FROM memories WHERE bot_account_id = $1 AND peer_id = $2 AND persona_id = $3",
      [botAccountId, peerId, personaId],
    );
    return;
  }
  await db.pg.query(
    "DELETE FROM memories WHERE bot_account_id = $1 AND peer_id = $2",
    [botAccountId, peerId],
  );
}

export async function listMemoriesMany(
  db: RedisStore,
  botAccountId: string,
  peerId: string,
  personaIds: string[],
): Promise<Map<string, MemoryRow[]>> {
  const out = new Map<string, MemoryRow[]>();
  const uniq = [...new Set(personaIds.filter(Boolean))];
  if (!uniq.length) return out;
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM memories
      WHERE bot_account_id = $1 AND peer_id = $2 AND persona_id = ANY($3::text[])
      ORDER BY created_at ASC, id ASC`,
    [botAccountId, peerId, uniq],
  );
  for (const r of res.rows) {
    const m = mapMemoryRow(r);
    const list = out.get(m.persona_id) ?? [];
    list.push(m);
    out.set(m.persona_id, list);
  }
  return out;
}

// ── Audit / doctor / usage ─────────────────────────────

export async function writeAudit(
  db: RedisStore,
  action: string,
  actor = "system",
  meta: Record<string, unknown> = {},
): Promise<void> {
  await db.ensureMigrated();
  const maxRows = Math.max(100, Number(process.env.PG_AUDIT_MAX_ROWS ?? "5000") || 5000);
  await db.pg.query(
    `INSERT INTO audit_logs (id, action, actor, meta_json, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [newId("audit"), action, actor, JSON.stringify(meta), nowIso()],
  );
  await db.pg.query(
    `DELETE FROM audit_logs
      WHERE seq <= COALESCE((
        SELECT seq FROM audit_logs ORDER BY seq DESC OFFSET $1 LIMIT 1
      ), -1)`,
    [maxRows],
  );
}

export async function listAuditLogs(
  db: RedisStore,
  limit = 50,
): Promise<AuditRow[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT id, action, actor, meta_json, created_at FROM audit_logs ORDER BY seq DESC LIMIT $1",
    [Math.max(0, Math.floor(limit))],
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    action: String(r.action),
    actor: String(r.actor),
    meta_json: String(r.meta_json),
    created_at: toIso(r.created_at),
  }));
}

export async function recordTokenUsage(
  db: RedisStore,
  input: {
    userId?: string | null;
    botId?: string | null;
    promptTokens: number;
    completionTokens: number;
    username?: string;
    botName?: string;
  },
): Promise<void> {
  await db.ensureMigrated();
  const day = dayKey();
  const pt = Number.isFinite(input.promptTokens) ? Math.max(0, Math.floor(input.promptTokens)) : 0;
  const ct = Number.isFinite(input.completionTokens) ? Math.max(0, Math.floor(input.completionTokens)) : 0;
  const total = pt + ct;
  await db.pg.withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO usage_daily (day, prompt_tokens, completion_tokens, total_tokens, requests)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (day) DO UPDATE
         SET prompt_tokens = usage_daily.prompt_tokens + EXCLUDED.prompt_tokens,
             completion_tokens = usage_daily.completion_tokens + EXCLUDED.completion_tokens,
             total_tokens = usage_daily.total_tokens + EXCLUDED.total_tokens,
             requests = usage_daily.requests + 1`,
      [day, pt, ct, total],
    );
    if (input.userId) {
      await tx.query(
        `INSERT INTO usage_daily_users (day, user_id, total_tokens, requests)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (day, user_id) DO UPDATE
           SET total_tokens = usage_daily_users.total_tokens + EXCLUDED.total_tokens,
               requests = usage_daily_users.requests + 1`,
        [day, input.userId, total],
      );
    }
    if (input.botId) {
      await tx.query(
        `INSERT INTO usage_daily_bots (day, bot_id, total_tokens, requests)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (day, bot_id) DO UPDATE
           SET total_tokens = usage_daily_bots.total_tokens + EXCLUDED.total_tokens,
               requests = usage_daily_bots.requests + 1`,
        [day, input.botId, total],
      );
    }
  });
}

export async function getUsageDayStats(
  db: RedisStore,
  day = dayKey(),
): Promise<UsageDayStats> {
  await db.ensureMigrated();
  const [dayRes, userRes, botRes] = await Promise.all([
    db.pg.query("SELECT * FROM usage_daily WHERE day = $1", [day]),
    db.pg.query(
      `SELECT u.user_id, u.total_tokens, u.requests, usr.username
         FROM usage_daily_users u
         LEFT JOIN users usr ON usr.id = u.user_id
        WHERE u.day = $1`,
      [day],
    ),
    db.pg.query(
      `SELECT b.bot_id, b.total_tokens, b.requests, bot.display_name
         FROM usage_daily_bots b
         LEFT JOIN bot_accounts bot ON bot.id = b.bot_id
        WHERE b.day = $1`,
      [day],
    ),
  ]);
  const d = dayRes.rows[0];
  const by_user: UsageDayStats["by_user"] = {};
  for (const r of userRes.rows) {
    by_user[String(r.user_id)] = {
      total_tokens: toNum(r.total_tokens),
      requests: toNum(r.requests),
      ...(r.username != null ? { username: String(r.username) } : {}),
    };
  }
  const by_bot: UsageDayStats["by_bot"] = {};
  for (const r of botRes.rows) {
    by_bot[String(r.bot_id)] = {
      total_tokens: toNum(r.total_tokens),
      requests: toNum(r.requests),
      ...(r.display_name != null ? { display_name: String(r.display_name) } : {}),
    };
  }
  return {
    day,
    prompt_tokens: toNum(d?.prompt_tokens),
    completion_tokens: toNum(d?.completion_tokens),
    total_tokens: toNum(d?.total_tokens),
    requests: toNum(d?.requests),
    by_user,
    by_bot,
  };
}

export interface DoctorSnapshot {
  bots: number;
  activeBots: number;
  personas: number;
  defaultPersona: string | null;
  peers: number;
  approvedPeers: number;
  unapprovedPeers: number;
  assignments: number;
  messages: number;
  memories: number;
  users: number;
  deepStats: boolean;
}

const doctorSnapshotCache = new SnapshotCache<DoctorSnapshot>(
  Number(process.env.REDIS_L1_DOCTOR_MS ?? "15000"),
);

export async function doctorSnapshot(
  db: RedisStore,
): Promise<DoctorSnapshot> {
  return doctorSnapshotCache.get(async () => {
    await db.ensureMigrated();
    return db.cache.getOrLoad<DoctorSnapshot>("doctor", 30, async () => {
      const [botsR, personasR, defR, peersR, asgR, msgR, memR, usersR] =
        await Promise.all([
          db.pg.query<{ total: string; active: string }>(
            `SELECT COUNT(*)::text AS total,
                    COUNT(*) FILTER (WHERE status = 'active')::text AS active
               FROM bot_accounts`,
          ),
          db.pg.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM personas WHERE enabled = 1",
          ),
          db.pg.query<{ slug: string }>(
            "SELECT slug FROM personas WHERE is_default = 1 ORDER BY slug ASC LIMIT 1",
          ),
          db.pg.query<{ total: string; approved: string; unapproved: string }>(
            `SELECT COUNT(*)::text AS total,
                    COUNT(*) FILTER (WHERE approved = 1)::text AS approved,
                    COUNT(*) FILTER (WHERE approved = 0)::text AS unapproved
               FROM peers`,
          ),
          db.pg.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM peer_assignments",
          ),
          db.pg.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM messages",
          ),
          db.pg.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM memories",
          ),
          db.pg.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM users",
          ),
        ]);
      return {
        bots: toNum(botsR.rows[0]?.total),
        activeBots: toNum(botsR.rows[0]?.active),
        personas: toNum(personasR.rows[0]?.cnt),
        defaultPersona: defR.rows[0]?.slug != null ? String(defR.rows[0].slug) : null,
        peers: toNum(peersR.rows[0]?.total),
        approvedPeers: toNum(peersR.rows[0]?.approved),
        unapprovedPeers: toNum(peersR.rows[0]?.unapproved),
        assignments: toNum(asgR.rows[0]?.cnt),
        messages: toNum(msgR.rows[0]?.cnt),
        memories: toNum(memR.rows[0]?.cnt),
        users: toNum(usersR.rows[0]?.cnt),
        deepStats: true,
      };
    });
  });
}

// ── Stickers (square + review; BYTEA blob in PostgreSQL) ──

export function isValidStickerSlug(slug: string): boolean {
  return STICKER_SLUG_RE.test(slug);
}

export function generateStickerSlug(ownerUserId: string, name: string): string {
  const shortOwner =
    ownerUserId.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "u";
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const rand = Math.random().toString(36).slice(2, 8);
  return `s-${shortOwner}-${base || "sticker"}-${rand}`.slice(0, 64);
}

const MAX_CACHED_STICKER_BYTES = 2 * 1024 * 1024;

export async function putStickerBlob(
  db: RedisStore,
  id: string,
  data: Buffer,
): Promise<void> {
  if (!data?.length) throw new Error("empty blob");
  await db.ensureMigrated();
  await db.pg.query(
    `INSERT INTO sticker_blobs (sticker_id, data, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (sticker_id) DO UPDATE
       SET data = EXCLUDED.data,
           updated_at = EXCLUDED.updated_at`,
    [id, data, nowIso()],
  );
  if (data.length <= MAX_CACHED_STICKER_BYTES) {
    await db.cache.setBuffer(`sticker:blob:${id}`, data, 1800);
  } else {
    await db.cache.del(`sticker:blob:${id}`);
  }
}

export async function getStickerBlob(
  db: RedisStore,
  id: string,
): Promise<Buffer | null> {
  const cached = await db.cache.getBuffer(`sticker:blob:${id}`);
  if (cached && cached.length) return cached;
  await db.ensureMigrated();
  const res = await db.pg.query<{ data: unknown }>(
    "SELECT data FROM sticker_blobs WHERE sticker_id = $1",
    [id],
  );
  if (!res.rows[0]) return null;
  const buf = toBuf(res.rows[0].data);
  if (!buf.length) return null;
  if (buf.length <= MAX_CACHED_STICKER_BYTES) {
    void db.cache.setBuffer(`sticker:blob:${id}`, buf, 1800);
  }
  return buf;
}

export async function deleteStickerBlob(
  db: RedisStore,
  id: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM sticker_blobs WHERE sticker_id = $1", [id]);
  await db.cache.del(`sticker:blob:${id}`);
}

export async function createSticker(
  db: RedisStore,
  input: {
    slug?: string;
    displayName: string;
    description?: string;
    tags?: string[];
    mime: string;
    sizeBytes?: number;
    fileName?: string;
    enabled?: boolean;
    ownerUserId?: string;
    visibility?: StickerVisibility;
    autoApprove?: boolean;
    data: Buffer;
  },
): Promise<Sticker> {
  if (!input.data?.length) throw new Error("empty blob");
  const owner = input.ownerUserId || "system";
  const visibility: StickerVisibility =
    input.visibility === "private" ? "private" : "public";
  let slug = (input.slug || "").trim().toLowerCase();
  if (!slug) slug = generateStickerSlug(owner, input.displayName);
  if (!isValidStickerSlug(slug)) throw new Error("invalid slug");

  await db.ensureMigrated();
  const id = newId("sticker");
  const autoApprove =
    input.autoApprove === true ||
    (input.autoApprove !== false && owner === "system");
  let review_status: StickerReviewStatus;
  if (visibility === "private") {
    review_status = "approved";
  } else if (autoApprove) {
    review_status = "approved";
  } else {
    review_status = "pending";
  }
  const ext = (input.mime.split("/")[1] || "bin").replace("jpeg", "jpg");
  const fileName = input.fileName?.trim() || `${id}.${ext}`;
  const now = nowIso();
  const content_hash = hashStickerBlob(input.data);
  const tags = (input.tags ?? [])
    .map((t) => sanitizeStickerText(String(t ?? ""), 32))
    .filter(Boolean)
    .slice(0, 16);
  const displayName = sanitizeStickerText(input.displayName || slug, 64) || slug;
  const description = sanitizeStickerText(input.description ?? "", 240);

  let row: Sticker;
  try {
    row = await db.pg.withTransaction(async (tx) => {
      const ins = await tx.query(
        `INSERT INTO stickers (
           id, slug, display_name, description, tags_json, mime, size_bytes,
           file_name, owner_user_id, visibility, review_status,
           reviewed_at, reviewed_by, enabled, use_count, content_hash,
           created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14,0,$15,$16,$16)
         RETURNING *`,
        [
          id,
          slug,
          displayName,
          description,
          JSON.stringify(tags),
          input.mime,
          input.sizeBytes || input.data.length,
          fileName,
          owner,
          visibility,
          review_status,
          review_status === "approved" ? now : null,
          review_status === "approved" && autoApprove ? owner : null,
          input.enabled === false ? 0 : 1,
          content_hash,
          now,
        ],
      );
      await tx.query(
        `INSERT INTO sticker_blobs (sticker_id, data, updated_at)
         VALUES ($1, $2, $3)`,
        [id, input.data, now],
      );
      if (owner !== "system") {
        await tx.query(
          `INSERT INTO user_sticker_library (user_id, sticker_id, added_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, sticker_id) DO NOTHING`,
          [owner, id, now],
        );
      }
      return mapStickerRow(ins.rows[0]!);
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) throw new Error("slug exists");
    throw err;
  }

  if (input.data.length <= MAX_CACHED_STICKER_BYTES) {
    await db.cache.setBuffer(`sticker:blob:${id}`, input.data, 1800);
  }
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return row;
}

export async function getSticker(
  db: RedisStore,
  id: string,
): Promise<Sticker | undefined> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM stickers WHERE id = $1", [id]);
  return res.rows[0] ? mapStickerRow(res.rows[0]) : undefined;
}

export async function getStickerBySlug(
  db: RedisStore,
  slug: string,
): Promise<Sticker | undefined> {
  await db.ensureMigrated();
  const res = await db.pg.query("SELECT * FROM stickers WHERE slug = $1", [
    slug.trim().toLowerCase(),
  ]);
  return res.rows[0] ? mapStickerRow(res.rows[0]) : undefined;
}

export async function listStickers(
  db: RedisStore,
  opts?: {
    enabledOnly?: boolean;
    q?: string;
    reviewStatus?: StickerReviewStatus | "all";
    ownerUserId?: string;
  },
): Promise<Sticker[]> {
  await db.ensureMigrated();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts?.enabledOnly) clauses.push("enabled = 1");
  if (opts?.ownerUserId) {
    params.push(opts.ownerUserId);
    clauses.push(`owner_user_id = $${params.length}`);
  }
  if (opts?.reviewStatus && opts.reviewStatus !== "all") {
    params.push(opts.reviewStatus);
    clauses.push(`review_status = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const res = await db.pg.query(
    `SELECT * FROM stickers ${where} ORDER BY updated_at DESC`,
    params,
  );
  let out = res.rows.map(mapStickerRow);
  const q = opts?.q?.trim().toLowerCase();
  if (q) {
    out = out.filter(
      (s) =>
        s.slug.includes(q) ||
        s.display_name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q)) ||
        s.owner_user_id.includes(q),
    );
  }
  return out;
}

const publicStickersSnapshot = new SnapshotCache<readonly Sticker[]>(
  SQUARE_SNAPSHOT_MS,
);

registerCacheInvalidationHook((ev) => {
  if (ev.kind === "sticker_square") publicStickersSnapshot.invalidate();
});

export function invalidatePublicStickersSnapshot(): void {
  broadcastCacheInvalidation({ kind: "sticker_square" });
}

export async function listPublicStickersCached(
  db: RedisStore,
): Promise<readonly Sticker[]> {
  return publicStickersSnapshot.get(async () => {
    await db.ensureMigrated();
    const rows = await db.cache.getOrLoad<Sticker[]>(
      "square:stickers",
      30,
      async () => {
        const res = await db.pg.query(
          `SELECT * FROM stickers
            WHERE enabled = 1 AND visibility = 'public' AND review_status = 'approved'`,
        );
        return res.rows.map(mapStickerRow);
      },
    );
    return Object.freeze(rows);
  });
}

export type PublicStickerSort = "use" | "recent" | "name";

export async function searchPublicStickers(
  db: RedisStore,
  opts: {
    q?: string;
    limit?: number;
    offset?: number;
    sort?: PublicStickerSort;
  } = {},
): Promise<{ items: Sticker[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  const q = (opts.q ?? "").trim().toLowerCase();
  const sort: PublicStickerSort =
    opts.sort === "recent" || opts.sort === "name" || opts.sort === "use"
      ? opts.sort
      : "use";
  const all = await listPublicStickersCached(db);
  const items: Sticker[] = [];
  for (const s of all) {
    if (q) {
      const hay = [s.display_name, s.description, s.slug, ...(s.tags || [])]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    items.push(s);
  }
  items.sort((a, b) => {
    if (sort === "name") {
      return a.display_name.localeCompare(b.display_name, "zh");
    }
    if (sort === "recent") {
      return (b.updated_at || "").localeCompare(a.updated_at || "");
    }
    return (
      (b.use_count || 0) - (a.use_count || 0) ||
      (b.updated_at || "").localeCompare(a.updated_at || "")
    );
  });
  return { total: items.length, items: items.slice(offset, offset + limit) };
}

export async function listStickersByOwner(
  db: RedisStore,
  userId: string,
): Promise<Sticker[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM stickers WHERE owner_user_id = $1 ORDER BY updated_at DESC",
    [userId],
  );
  return res.rows.map(mapStickerRow);
}

export function stickerUsableByUser(s: Sticker, userId: string): boolean {
  if (!s.enabled) return false;
  if (s.owner_user_id === userId) {
    return s.review_status !== "rejected";
  }
  return s.visibility === "public" && s.review_status === "approved";
}

export async function listUserStickerLibrary(
  db: RedisStore,
  userId: string,
): Promise<Sticker[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT s.*
       FROM stickers s
      WHERE s.enabled = 1
        AND (
          (s.owner_user_id = 'system' AND s.visibility = 'public' AND s.review_status = 'approved')
          OR (s.owner_user_id = $1 AND s.review_status <> 'rejected')
          OR (
            s.visibility = 'public'
            AND s.review_status = 'approved'
            AND EXISTS (
              SELECT 1 FROM user_sticker_library l
               WHERE l.user_id = $1 AND l.sticker_id = s.id
            )
          )
        )`,
    [userId],
  );
  return res.rows
    .map(mapStickerRow)
    .sort((a, b) => a.display_name.localeCompare(b.display_name, "zh"));
}

export async function listStickersForOwnerPrompt(
  db: RedisStore,
  ownerUserId: string,
): Promise<StickerPromptEntry[]> {
  if (!ownerUserId) return [];
  const lib = await listUserStickerLibrary(db, ownerUserId);
  return lib
    .filter((s) => stickerUsableByUser(s, ownerUserId))
    .slice(0, STICKER_PROMPT_MAX_ITEMS)
    .map((s) => ({
      slug: s.slug,
      display_name: sanitizeStickerText(s.display_name, 64),
      description: sanitizeStickerText(s.description, 240),
      tags: s.tags.slice(0, 16).map((t) => sanitizeStickerText(t, 32)).filter(Boolean),
    }));
}

export async function listEnabledStickersForPrompt(
  db: RedisStore,
): Promise<StickerPromptEntry[]> {
  const all = await listStickers(db, {
    enabledOnly: true,
    reviewStatus: "approved",
  });
  return all
    .filter((s) => s.visibility === "public" || s.owner_user_id === "system")
    .slice(0, STICKER_PROMPT_MAX_ITEMS)
    .map((s) => ({
      slug: s.slug,
      display_name: sanitizeStickerText(s.display_name, 64),
      description: sanitizeStickerText(s.description, 240),
      tags: s.tags.slice(0, 16).map((t) => sanitizeStickerText(t, 32)).filter(Boolean),
    }));
}

export async function userCanUseSticker(
  db: RedisStore,
  userId: string,
  stickerId: string,
): Promise<boolean> {
  const s = await getSticker(db, stickerId);
  if (!s) return false;
  return userCanUseStickerRow(db, userId, s);
}

export async function userCanUseStickerRow(
  db: RedisStore,
  userId: string,
  s: Sticker,
): Promise<boolean> {
  if (!stickerUsableByUser(s, userId)) return false;
  if (s.owner_user_id === userId) return true;
  if (s.owner_user_id === "system" && s.review_status === "approved") {
    return true;
  }
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT 1 FROM user_sticker_library WHERE user_id = $1 AND sticker_id = $2 LIMIT 1",
    [userId, s.id],
  );
  return res.rows.length > 0;
}

export async function userCanUseStickerSlug(
  db: RedisStore,
  userId: string,
  slug: string,
): Promise<Sticker | null> {
  const s = await getStickerBySlug(db, slug);
  if (!s) return null;
  if (!(await userCanUseStickerRow(db, userId, s))) return null;
  return s;
}

export async function addStickerToLibrary(
  db: RedisStore,
  userId: string,
  stickerId: string,
): Promise<Sticker> {
  await db.ensureMigrated();
  const { sticker, changed } = await db.pg.withTransaction(async (tx) => {
    const sRes = await tx.query("SELECT * FROM stickers WHERE id = $1", [stickerId]);
    if (!sRes.rows[0]) throw new Error("sticker not found");
    const s = mapStickerRow(sRes.rows[0]);
    if (!s.enabled) throw new Error("sticker not found");
    if (s.visibility === "private" && s.owner_user_id !== userId) {
      throw new Error("sticker is private");
    }
    if (
      s.owner_user_id !== userId &&
      (s.review_status !== "approved" || s.visibility !== "public")
    ) {
      throw new Error("sticker not available");
    }
    const ins = await tx.query(
      `INSERT INTO user_sticker_library (user_id, sticker_id, added_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, sticker_id) DO NOTHING`,
      [userId, stickerId, nowIso()],
    );
    if (ins.rowCount > 0 && s.owner_user_id !== userId) {
      const upd = await tx.query(
        "UPDATE stickers SET use_count = use_count + 1, updated_at = $2 WHERE id = $1 RETURNING *",
        [stickerId, nowIso()],
      );
      return { sticker: mapStickerRow(upd.rows[0]!), changed: true };
    }
    return { sticker: s, changed: false };
  });
  if (changed) {
    await db.cache.del("square:stickers");
    invalidatePublicStickersSnapshot();
  }
  return sticker;
}

export async function removeStickerFromLibrary(
  db: RedisStore,
  userId: string,
  stickerId: string,
): Promise<void> {
  await db.ensureMigrated();
  const changed = await db.pg.withTransaction(async (tx) => {
    const del = await tx.query(
      "DELETE FROM user_sticker_library WHERE user_id = $1 AND sticker_id = $2",
      [userId, stickerId],
    );
    if (del.rowCount === 0) return false;
    const upd = await tx.query(
      `UPDATE stickers
          SET use_count = GREATEST(0, use_count - 1),
              updated_at = $3
        WHERE id = $1 AND owner_user_id <> $2 AND use_count > 0`,
      [stickerId, userId, nowIso()],
    );
    return upd.rowCount > 0;
  });
  if (changed) {
    await db.cache.del("square:stickers");
    invalidatePublicStickersSnapshot();
  }
}

export async function isInStickerLibrary(
  db: RedisStore,
  userId: string,
  stickerId: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT 1 FROM user_sticker_library WHERE user_id = $1 AND sticker_id = $2 LIMIT 1",
    [userId, stickerId],
  );
  return res.rows.length > 0;
}

export async function approveSticker(
  db: RedisStore,
  id: string,
  reviewerId: string,
): Promise<Sticker> {
  await db.ensureMigrated();
  const now = nowIso();
  const res = await db.pg.query(
    `UPDATE stickers
        SET review_status = 'approved',
            reject_reason = NULL,
            reviewed_at = $2,
            reviewed_by = $3,
            updated_at = $2
      WHERE id = $1
      RETURNING *`,
    [id, now, reviewerId],
  );
  if (!res.rows[0]) throw new Error("not found");
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return mapStickerRow(res.rows[0]);
}

export async function rejectSticker(
  db: RedisStore,
  id: string,
  reviewerId: string,
  reason?: string,
): Promise<Sticker> {
  await db.ensureMigrated();
  const now = nowIso();
  const res = await db.pg.query(
    `UPDATE stickers
        SET review_status = 'rejected',
            reject_reason = $2,
            reviewed_at = $3,
            reviewed_by = $4,
            updated_at = $3
      WHERE id = $1
      RETURNING *`,
    [id, (reason || "").trim() || null, now, reviewerId],
  );
  if (!res.rows[0]) throw new Error("not found");
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return mapStickerRow(res.rows[0]);
}

export async function softDeleteSticker(
  db: RedisStore,
  id: string,
): Promise<Sticker> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "UPDATE stickers SET enabled = 0, updated_at = $2 WHERE id = $1 RETURNING *",
    [id, nowIso()],
  );
  if (!res.rows[0]) throw new Error("not found");
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return mapStickerRow(res.rows[0]);
}

export async function restoreSticker(
  db: RedisStore,
  id: string,
): Promise<Sticker> {
  await db.ensureMigrated();
  const cur = await getSticker(db, id);
  if (!cur) throw new Error("not found");
  const nextReview =
    cur.visibility === "public" &&
    cur.owner_user_id !== "system" &&
    cur.review_status === "rejected"
      ? "pending"
      : cur.review_status;
  const res = await db.pg.query(
    `UPDATE stickers
        SET enabled = 1,
            review_status = $2,
            updated_at = $3
      WHERE id = $1
      RETURNING *`,
    [id, nextReview, nowIso()],
  );
  if (!res.rows[0]) throw new Error("not found");
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return mapStickerRow(res.rows[0]);
}

export async function countPendingStickers(db: RedisStore): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ cnt: string }>(
    "SELECT COUNT(*)::text AS cnt FROM stickers WHERE enabled = 1 AND review_status = 'pending'",
  );
  return toNum(res.rows[0]?.cnt);
}

export async function updateStickerMeta(
  db: RedisStore,
  id: string,
  patch: {
    displayName?: string;
    description?: string;
    tags?: string[];
    enabled?: boolean;
    mime?: string;
    sizeBytes?: number;
    fileName?: string;
    slug?: string;
    visibility?: StickerVisibility;
    contentHash?: string;
    rePending?: boolean;
  },
): Promise<Sticker> {
  const cur = await getSticker(db, id);
  if (!cur) throw new Error("not found");

  let slug = cur.slug;
  if (patch.slug !== undefined) {
    const nextSlug = patch.slug.trim().toLowerCase();
    if (!isValidStickerSlug(nextSlug)) throw new Error("invalid slug");
    slug = nextSlug;
  }
  const displayName =
    patch.displayName !== undefined
      ? sanitizeStickerText(patch.displayName, 64) || slug
      : cur.display_name;
  const description =
    patch.description !== undefined
      ? sanitizeStickerText(patch.description, 240)
      : cur.description;
  const tags =
    patch.tags !== undefined
      ? patch.tags
          .map((t) => sanitizeStickerText(String(t ?? ""), 32))
          .filter(Boolean)
          .slice(0, 16)
      : cur.tags;
  const enabled =
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled;
  const mime = patch.mime !== undefined ? patch.mime : cur.mime;
  const sizeBytes = patch.sizeBytes !== undefined ? patch.sizeBytes : cur.size_bytes;
  const fileName = patch.fileName !== undefined ? patch.fileName : cur.file_name;
  const contentHash =
    patch.contentHash !== undefined ? patch.contentHash : cur.content_hash ?? null;
  const visibility: StickerVisibility =
    patch.visibility !== undefined
      ? patch.visibility === "private"
        ? "private"
        : "public"
      : cur.visibility;

  const needsReReview =
    patch.rePending === true ||
    (visibility === "public" &&
      cur.owner_user_id !== "system" &&
      patch.rePending !== false &&
      (patch.displayName !== undefined ||
        patch.description !== undefined ||
        patch.tags !== undefined ||
        patch.visibility === "public" ||
        patch.mime !== undefined ||
        patch.sizeBytes !== undefined ||
        patch.contentHash !== undefined));

  let reviewStatus = cur.review_status;
  let rejectReason: string | null = cur.reject_reason ?? null;
  if (needsReReview && visibility === "public" && cur.owner_user_id !== "system") {
    reviewStatus = "pending";
    rejectReason = null;
  }
  if (visibility === "private" && reviewStatus === "pending") {
    reviewStatus = "approved";
  }

  let res;
  try {
    res = await db.pg.query(
      `UPDATE stickers
          SET slug = $2,
              display_name = $3,
              description = $4,
              tags_json = $5::jsonb,
              enabled = $6,
              mime = $7,
              size_bytes = $8,
              file_name = $9,
              visibility = $10,
              review_status = $11,
              reject_reason = $12,
              content_hash = $13,
              updated_at = $14
        WHERE id = $1
        RETURNING *`,
      [
        id,
        slug,
        displayName,
        description,
        JSON.stringify(tags),
        enabled,
        mime,
        sizeBytes,
        fileName,
        visibility,
        reviewStatus,
        rejectReason,
        contentHash,
        nowIso(),
      ],
    );
  } catch (err) {
    if (isPgUniqueViolation(err)) throw new Error("slug exists");
    throw err;
  }
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return mapStickerRow(res.rows[0]!);
}

export async function deleteSticker(
  db: RedisStore,
  id: string,
): Promise<Sticker | undefined> {
  await db.ensureMigrated();
  const cur = await db.pg.withTransaction(async (tx) => {
    const res = await tx.query("DELETE FROM stickers WHERE id = $1 RETURNING *", [id]);
    if (!res.rows[0]) return undefined;
    await tx.query("DELETE FROM sticker_blobs WHERE sticker_id = $1", [id]);
    await tx.query("DELETE FROM user_sticker_library WHERE sticker_id = $1", [id]);
    return mapStickerRow(res.rows[0]);
  });
  if (!cur) return undefined;
  await db.cache.del(`sticker:blob:${id}`, "square:stickers");
  invalidatePublicStickersSnapshot();
  return cur;
}

export async function replaceStickerBlob(
  db: RedisStore,
  id: string,
  data: Buffer,
  patch?: { mime?: string; fileName?: string },
): Promise<Sticker> {
  const cur = await getSticker(db, id);
  if (!cur) throw new Error("not found");
  if (!data?.length) throw new Error("empty blob");
  await putStickerBlob(db, id, data);
  const content_hash = hashStickerBlob(data);
  return updateStickerMeta(db, id, {
    mime: patch?.mime ?? cur.mime,
    sizeBytes: data.length,
    fileName: patch?.fileName ?? cur.file_name,
    contentHash: content_hash,
    rePending: true,
  });
}

export async function ensureStickerContentHash(
  db: RedisStore,
  sticker: Sticker,
): Promise<Sticker | null> {
  if (sticker.content_hash) return sticker;
  const buf = await getStickerBlob(db, sticker.id);
  if (!buf) return null;
  const content_hash = hashStickerBlob(buf);
  const size_bytes = sticker.size_bytes || buf.length;
  const res = await db.pg.query(
    `UPDATE stickers
        SET content_hash = $2,
            size_bytes = $3,
            updated_at = $4
      WHERE id = $1
      RETURNING *`,
    [sticker.id, content_hash, size_bytes, nowIso()],
  );
  await db.cache.del("square:stickers");
  invalidatePublicStickersSnapshot();
  return res.rows[0] ? mapStickerRow(res.rows[0]) : null;
}

// ── Web try-chat (ephemeral, PG-backed) ────────────────

export async function createTryChatSession(
  db: RedisStore,
  input: {
    userId: string;
    personaId: string;
    botName?: string;
    ttlSec?: number;
  },
): Promise<{ sessionId: string; session: TryChatSession; ttlSec: number }> {
  await db.ensureMigrated();
  const ttlSec = Math.max(60, input.ttlSec ?? 3600);
  const sessionId = newId("try");
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();
  const session: TryChatSession = {
    userId: input.userId,
    personaId: input.personaId,
    botName: (input.botName?.trim() || "助手").slice(0, 32),
    createdAt,
    msgCount: 0,
  };
  await db.pg.query(
    `INSERT INTO try_chat_sessions (
       session_id, user_id, persona_id, bot_name, msg_count, messages_json, created_at, expires_at
     ) VALUES ($1, $2, $3, $4, 0, '[]'::jsonb, $5, $6)`,
    [sessionId, session.userId, session.personaId, session.botName, createdAt, expiresAt],
  );
  return { sessionId, session, ttlSec };
}

export async function countActiveTryChatSessions(
  db: RedisStore,
  userId: string,
): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
       FROM try_chat_sessions
      WHERE user_id = $1 AND expires_at > $2`,
    [userId, nowIso()],
  );
  return toNum(res.rows[0]?.cnt);
}

export async function incrTryChatSessionMsgCount(
  db: RedisStore,
  sessionId: string,
  ttlSec = 3600,
): Promise<number> {
  await db.ensureMigrated();
  const expiresAt = new Date(Date.now() + Math.max(60, ttlSec) * 1000).toISOString();
  const res = await db.pg.query<{ msg_count: number }>(
    `UPDATE try_chat_sessions
        SET msg_count = msg_count + 1,
            expires_at = GREATEST(expires_at, $2)
      WHERE session_id = $1
      RETURNING msg_count`,
    [sessionId, expiresAt],
  );
  return res.rows[0] ? toNum(res.rows[0].msg_count) : 0;
}

export async function getTryChatSession(
  db: RedisStore,
  sessionId: string,
): Promise<TryChatSession | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT user_id, persona_id, bot_name, created_at, msg_count
       FROM try_chat_sessions
      WHERE session_id = $1 AND expires_at > $2`,
    [sessionId, nowIso()],
  );
  const r = res.rows[0];
  if (!r) return null;
  return {
    userId: String(r.user_id),
    personaId: String(r.persona_id),
    botName: String(r.bot_name),
    createdAt: toIso(r.created_at),
    msgCount: toNum(r.msg_count),
  };
}

export async function saveTryChatSession(
  db: RedisStore,
  sessionId: string,
  session: TryChatSession,
  ttlSec: number,
): Promise<void> {
  await db.ensureMigrated();
  const expiresAt = new Date(Date.now() + Math.max(60, ttlSec) * 1000).toISOString();
  await db.pg.query(
    `INSERT INTO try_chat_sessions (
       session_id, user_id, persona_id, bot_name, msg_count, messages_json, created_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, $6, $7)
     ON CONFLICT (session_id) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           persona_id = EXCLUDED.persona_id,
           bot_name = EXCLUDED.bot_name,
           msg_count = EXCLUDED.msg_count,
           expires_at = EXCLUDED.expires_at`,
    [
      sessionId,
      session.userId,
      session.personaId,
      session.botName,
      session.msgCount,
      session.createdAt || nowIso(),
      expiresAt,
    ],
  );
}

export async function deleteTryChatSession(
  db: RedisStore,
  sessionId: string,
  _userId?: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM try_chat_sessions WHERE session_id = $1", [sessionId]);
}

export async function listTryChatMessages(
  db: RedisStore,
  sessionId: string,
  max = 40,
): Promise<TryChatMessage[]> {
  await db.ensureMigrated();
  const n = Math.max(1, Math.min(max, 100));
  const res = await db.pg.query<{ messages_json: unknown }>(
    `SELECT messages_json FROM try_chat_sessions
      WHERE session_id = $1 AND expires_at > $2`,
    [sessionId, nowIso()],
  );
  if (!res.rows[0]) return [];
  const raw = toJsonVal<unknown[]>(res.rows[0].messages_json, []);
  if (!Array.isArray(raw)) return [];
  const out: TryChatMessage[] = [];
  for (const item of raw) {
    const m = item as Partial<TryChatMessage>;
    if ((m?.role === "user" || m?.role === "assistant") && m.content != null) {
      out.push({ role: m.role, content: String(m.content) });
    }
  }
  return out.slice(-n);
}

export async function appendTryChatMessages(
  db: RedisStore,
  sessionId: string,
  messages: TryChatMessage[],
  opts: { maxHistory?: number; ttlSec?: number } = {},
): Promise<void> {
  if (!messages.length) return;
  await db.ensureMigrated();
  const maxHistory = Math.max(4, opts.maxHistory ?? 40);
  const expiresAt = new Date(
    Date.now() + Math.max(60, opts.ttlSec ?? 3600) * 1000,
  ).toISOString();
  await db.pg.withTransaction(async (tx) => {
    const res = await tx.query<{ messages_json: unknown }>(
      "SELECT messages_json FROM try_chat_sessions WHERE session_id = $1 FOR UPDATE",
      [sessionId],
    );
    if (!res.rows[0]) return;
    const prev = toJsonVal<TryChatMessage[]>(res.rows[0].messages_json, []);
    const next = [...(Array.isArray(prev) ? prev : []), ...messages].slice(-maxHistory);
    await tx.query(
      `UPDATE try_chat_sessions
          SET messages_json = $2::jsonb,
              expires_at = $3
        WHERE session_id = $1`,
      [sessionId, JSON.stringify(next), expiresAt],
    );
  });
}

export async function incrTryChatDayCount(
  db: RedisStore,
  userId: string,
  day?: string,
): Promise<number> {
  return incrEphemeralCounter(db, `try:day:${userId}|${day || dayKey()}`, 2 * 24 * 3600);
}

export async function getTryChatDayCount(
  db: RedisStore,
  userId: string,
  day?: string,
): Promise<number> {
  return getEphemeralCounter(db, `try:day:${userId}|${day || dayKey()}`);
}
