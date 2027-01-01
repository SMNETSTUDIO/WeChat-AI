import crypto from "node:crypto";
import type { Redis } from "ioredis";
import { nowIso } from "./client.js";
import { runMigrations } from "./migrations.js";
import { toNum, type SqlClient } from "./pg-client.js";

export interface RedisToPgOptions {
  dryRun?: boolean;
  verify?: boolean;
  purgeLegacyRedis?: boolean;
  scanCount?: number;
  defaultTtlSec?: number;
}

export interface RedisToPgReport {
  scannedKeys: number;
  counts: Record<string, number>;
  pgCounts: Record<string, number>;
  mismatches: string[];
  purgedKeys: number;
  warnings: string[];
}

function decodePeerKeyPart(raw: string): string {
  return raw.replace(/%(3A|25)/gi, (m) => (m.toUpperCase() === "%3A" ? ":" : "%"));
}

function hashSessionKeyId(sid: string): string {
  return `h_${crypto.createHash("sha256").update(sid).digest("hex")}`;
}

function safeJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function scanAllKeys(redis: Redis, pattern: string, count = 200): Promise<string[]> {
  const keys: string[] = [];
  let cursor = "0";
  const seen = new Set<string>();
  do {
    const res = await redis.scan(cursor, "MATCH", pattern, "COUNT", count);
    cursor = String(res[0]);
    for (const k of res[1]) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  } while (cursor !== "0");
  return keys;
}

async function pttlToExpiresIso(redis: Redis, key: string, fallbackSec: number): Promise<string> {
  try {
    const ms = await redis.pttl(key);
    if (typeof ms === "number" && ms > 0) {
      return new Date(Date.now() + ms).toISOString();
    }
  } catch {
    /* ignore */
  }
  return new Date(Date.now() + Math.max(60, fallbackSec) * 1000).toISOString();
}

async function readBuffer(redis: Redis, key: string): Promise<Buffer | null> {
  const fn = (redis as unknown as { getBuffer?: (k: string) => Promise<Buffer | null> }).getBuffer;
  if (typeof fn === "function") {
    const b = await fn.call(redis, key);
    return b ? (Buffer.isBuffer(b) ? b : Buffer.from(b)) : null;
  }
  const s = await redis.get(key);
  return s ? Buffer.from(s, "utf8") : null;
}

function splitBotPeer(rest: string): { botId: string; peerId: string } | null {
  const idx = rest.indexOf(":");
  if (idx <= 0 || idx >= rest.length - 1) return null;
  return {
    botId: rest.slice(0, idx),
    peerId: decodePeerKeyPart(rest.slice(idx + 1)),
  };
}

function isLegacyPersistentKey(key: string): boolean {
  if (
    key.startsWith("wa:cache:") ||
    key.startsWith("wa:stream:") ||
    key.startsWith("wa:worker:") && !key.includes(":update") ||
    key.startsWith("wa:workers:reg") ||
    key.startsWith("wa:workers:fenced") ||
    key === "wa:bots:pollable" ||
    key === "wa:inbox" ||
    key.startsWith("wa:inbound:seen:") ||
    key.endsWith(":lease") ||
    key.endsWith(":paused") ||
    key.startsWith("wa:proactive:lock:") ||
    key === "wa:settings:runtime:lock" ||
    /^wa:broadcast:[^:]+:lock$/.test(key)
  ) {
    return false;
  }
  return key.startsWith("wa:");
}

/**
 * Non-blocking, idempotent migration from legacy Redis `wa:*` keys into PostgreSQL.
 * Safe to re-run; uses `ON CONFLICT DO UPDATE` / `DO NOTHING` throughout.
 */
export async function migrateRedisToPostgres(
  redis: Redis,
  pg: SqlClient,
  opts: RedisToPgOptions = {},
): Promise<RedisToPgReport> {
  const dryRun = Boolean(opts.dryRun);
  const scanCount = Math.max(50, opts.scanCount ?? 200);
  const defaultTtlSec = Math.max(60, opts.defaultTtlSec ?? 7 * 24 * 3600);
  const counts: Record<string, number> = {};
  const pgCounts: Record<string, number> = {};
  const mismatches: string[] = [];
  const warnings: string[] = [];
  const bump = (name: string, delta = 1) => {
    counts[name] = (counts[name] ?? 0) + delta;
  };

  if (!dryRun) {
    await runMigrations(pg);
  }

  const allKeys = await scanAllKeys(redis, "wa:*", scanCount);
  const keySet = new Set(allKeys);
  const persistentKeysToPurge: string[] = [];
  const trackPurge = (k: string) => {
    if (isLegacyPersistentKey(k)) persistentKeysToPurge.push(k);
  };

  // Classify keys for topological import.
  const userKeys: string[] = [];
  const personaLibKeys: string[] = [];
  const stickerLibKeys: string[] = [];
  const sessionKeys: string[] = [];
  const oauthKeys: string[] = [];
  const inviteKeys: string[] = [];
  const inviteGenKeys: string[] = [];
  const llmpKeys: string[] = [];
  const botKeys: string[] = [];
  const botCredKeys: string[] = [];
  const botLoginKeys: string[] = [];
  const personaKeys: string[] = [];
  const pverKeys: string[] = [];
  const peerKeys: string[] = [];
  const asgKeys: string[] = [];
  const ctxKeys: string[] = [];
  const msgCountKeys: string[] = [];
  const msgListKeys: string[] = [];
  const memListKeys: string[] = [];
  const stickerKeys: string[] = [];
  const stickerBlobKeys: string[] = [];
  const bindCodeKeys: string[] = [];
  const bindUserKeys: string[] = [];
  const blockKeys: string[] = [];
  const connectReqKeys: string[] = [];
  const p2pSessKeys: string[] = [];
  const trySessKeys: string[] = [];
  const broadcastKeys: string[] = [];
  const usageDayKeys: string[] = [];
  const usageUserKeys: string[] = [];
  const usageBotKeys: string[] = [];
  const releaseMetaKeys: string[] = [];
  const releaseBlobMetaKeys: string[] = [];
  const workerUpdateKeys: string[] = [];

  for (const k of allKeys) {
    if (k.startsWith("wa:user:name:")) {
      trackPurge(k);
    } else if (/^wa:user:[^:]+:persona_lib$/.test(k)) {
      personaLibKeys.push(k);
    } else if (/^wa:user:[^:]+:sticker_lib$/.test(k)) {
      stickerLibKeys.push(k);
    } else if (/^wa:user:[^:]+$/.test(k)) {
      userKeys.push(k);
    } else if (k.startsWith("wa:session:")) {
      sessionKeys.push(k);
    } else if (k.startsWith("wa:oauth:state:")) {
      oauthKeys.push(k);
    } else if (k.startsWith("wa:invite:genlog:")) {
      inviteGenKeys.push(k);
    } else if (k.startsWith("wa:invite:")) {
      inviteKeys.push(k);
    } else if (k.startsWith("wa:llmp:") && !k.startsWith("wa:llmp:owner:")) {
      llmpKeys.push(k);
    } else if (/^wa:bot:[^:]+:creds$/.test(k)) {
      botCredKeys.push(k);
    } else if (/^wa:bot:[^:]+$/.test(k)) {
      botKeys.push(k);
    } else if (k.startsWith("wa:botlogin:") && !k.startsWith("wa:botlogin:owner:")) {
      botLoginKeys.push(k);
    } else if (k.startsWith("wa:pver:")) {
      pverKeys.push(k);
    } else if (/^wa:persona:[^:]+$/.test(k) && k !== "wa:persona:default") {
      personaKeys.push(k);
    } else if (k.startsWith("wa:peer:")) {
      peerKeys.push(k);
    } else if (k.startsWith("wa:asg:")) {
      asgKeys.push(k);
    } else if (k.startsWith("wa:ctx:")) {
      ctxKeys.push(k);
    } else if (k.startsWith("wa:msgcount:")) {
      msgCountKeys.push(k);
    } else if (k.startsWith("wa:msgs:")) {
      msgListKeys.push(k);
    } else if (k.startsWith("wa:mem:") && !k.startsWith("wa:mem:personas:")) {
      memListKeys.push(k);
    } else if (/^wa:sticker:[^:]+:blob$/.test(k)) {
      stickerBlobKeys.push(k);
    } else if (/^wa:sticker:[^:]+$/.test(k)) {
      stickerKeys.push(k);
    } else if (k.startsWith("wa:bind:code:")) {
      bindCodeKeys.push(k);
    } else if (k.startsWith("wa:bind:user:")) {
      bindUserKeys.push(k);
    } else if (k.startsWith("wa:block:")) {
      blockKeys.push(k);
    } else if (k.startsWith("wa:connect:req:")) {
      connectReqKeys.push(k);
    } else if (
      k.startsWith("wa:p2p:") &&
      !k.startsWith("wa:p2p:peer:") &&
      !k.startsWith("wa:p2p:reqday:")
    ) {
      p2pSessKeys.push(k);
    } else if (
      k.startsWith("wa:try:") &&
      !k.startsWith("wa:try:by:") &&
      !k.startsWith("wa:try:day:") &&
      !k.endsWith(":msgs") &&
      !k.endsWith(":cnt")
    ) {
      trySessKeys.push(k);
    } else if (
      k.startsWith("wa:broadcast:") &&
      !k.endsWith(":recipients") &&
      !k.endsWith(":lock")
    ) {
      broadcastKeys.push(k);
    } else if (/^wa:usage:day:\d{4}-\d{2}-\d{2}:user:/.test(k)) {
      usageUserKeys.push(k);
    } else if (/^wa:usage:day:\d{4}-\d{2}-\d{2}:bot:/.test(k)) {
      usageBotKeys.push(k);
    } else if (/^wa:usage:day:\d{4}-\d{2}-\d{2}$/.test(k)) {
      usageDayKeys.push(k);
    } else if (k.startsWith("wa:release:meta:")) {
      releaseMetaKeys.push(k);
    } else if (/^wa:release:blob:[^:]+$/.test(k)) {
      releaseBlobMetaKeys.push(k);
    } else if (/^wa:worker:[^:]+:update$/.test(k)) {
      workerUpdateKeys.push(k);
    }
  }

  // 1. system_settings
  for (const [redisKey, settingKey] of [
    ["wa:settings:invites", "invites"],
    ["wa:settings:runtime", "runtime"],
  ] as const) {
    if (!keySet.has(redisKey)) continue;
    const val = safeJson(await redis.get(redisKey));
    if (val === null) continue;
    bump("system_settings");
    trackPurge(redisKey);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO system_settings (key, value_json, updated_by, updated_at)
         VALUES ($1, $2::jsonb, 'redis-migration', NOW())
         ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
        [settingKey, JSON.stringify(val)],
      );
    }
  }

  // 2. users (earliest admin gets is_super_admin = TRUE)
  const parsedUsers: Array<Record<string, unknown>> = [];
  for (const k of userKeys) {
    const u = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!u || !u.id) continue;
    parsedUsers.push(u);
    trackPurge(k);
  }
  const adminsSorted = parsedUsers
    .filter((u) => Boolean(u.is_admin))
    .sort((a, b) =>
      String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) ||
      String(a.id).localeCompare(String(b.id)),
    );
  const superAdminId = adminsSorted[0] ? String(adminsSorted[0].id) : null;
  for (const u of parsedUsers) {
    const id = String(u.id);
    const username = String(u.username || id);
    const lower = username.trim().toLowerCase();
    bump("users");
    if (!dryRun) {
      const existingSuper = superAdminId === id;
      try {
        await pg.query(
          `INSERT INTO users (
             id, username, username_lower, name, avatar_url, trust_level,
             is_admin, is_super_admin, auth_provider, password_hash,
             invited_by, invite_code_used, is_banned, banned_at, banned_reason, banned_by,
             created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           ON CONFLICT (id) DO UPDATE
             SET username = EXCLUDED.username,
                 username_lower = EXCLUDED.username_lower,
                 name = EXCLUDED.name,
                 avatar_url = EXCLUDED.avatar_url,
                 trust_level = EXCLUDED.trust_level,
                 is_admin = EXCLUDED.is_admin,
                 auth_provider = EXCLUDED.auth_provider,
                 password_hash = EXCLUDED.password_hash,
                 invited_by = EXCLUDED.invited_by,
                 invite_code_used = EXCLUDED.invite_code_used,
                 is_banned = EXCLUDED.is_banned,
                 banned_at = EXCLUDED.banned_at,
                 banned_reason = EXCLUDED.banned_reason,
                 banned_by = EXCLUDED.banned_by,
                 updated_at = EXCLUDED.updated_at`,
          [
            id,
            username,
            lower,
            String(u.name || username),
            u.avatar_url ?? null,
            Number(u.trust_level ?? 0) || 0,
            u.is_admin ? 1 : 0,
            existingSuper,
            u.auth_provider === "local" ? "local" : "linuxdo",
            u.password_hash ?? null,
            u.invited_by ?? null,
            u.invite_code_used ?? null,
            u.is_banned ? 1 : 0,
            u.banned_at ?? null,
            u.banned_reason ?? null,
            u.banned_by ?? null,
            String(u.created_at || nowIso()),
            String(u.updated_at || nowIso()),
          ],
        );
      } catch (err) {
        warnings.push(`user ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 3. sessions & oauth_states
  for (const k of sessionKeys) {
    const s = safeJson<{ userId?: string; createdAt?: string }>(await redis.get(k));
    if (!s?.userId) continue;
    const rawSid = k.slice("wa:session:".length);
    const idHash = hashSessionKeyId(rawSid);
    const expiresAt = await pttlToExpiresIso(redis, k, defaultTtlSec);
    bump("sessions");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO sessions (id_hash, user_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id_hash) DO UPDATE
           SET user_id = EXCLUDED.user_id, expires_at = EXCLUDED.expires_at`,
        [idHash, s.userId, s.createdAt || nowIso(), expiresAt],
      );
    }
  }
  for (const k of oauthKeys) {
    const payload = safeJson(await redis.get(k));
    if (!payload) continue;
    const state = k.slice("wa:oauth:state:".length);
    const expiresAt = await pttlToExpiresIso(redis, k, 600);
    bump("oauth_states");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO oauth_states (state, payload_json, expires_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (state) DO UPDATE
           SET payload_json = EXCLUDED.payload_json, expires_at = EXCLUDED.expires_at`,
        [state, JSON.stringify(payload), expiresAt],
      );
    }
  }

  // 4. invites & genlog
  for (const k of inviteKeys) {
    const inv = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!inv?.code || !inv.inviterUserId) continue;
    bump("invites");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO invites (
           code, inviter_user_id, inviter_username, created_at, expires_at,
           used_by_user_id, used_by_username, used_at, revoked_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (code) DO UPDATE
           SET expires_at = EXCLUDED.expires_at,
               used_by_user_id = EXCLUDED.used_by_user_id,
               used_at = EXCLUDED.used_at,
               revoked_at = EXCLUDED.revoked_at`,
        [
          String(inv.code),
          String(inv.inviterUserId),
          String(inv.inviterUsername || inv.inviterUserId),
          String(inv.createdAt || nowIso()),
          String(inv.expiresAt || new Date(Date.now() + 7 * 86400_000).toISOString()),
          inv.usedByUserId ?? null,
          inv.usedByUsername ?? null,
          inv.usedAt ?? null,
          inv.status === "revoked" ? nowIso() : null,
        ],
      );
    }
  }
  for (const k of inviteGenKeys) {
    const userId = k.slice("wa:invite:genlog:".length);
    const entries = await redis.zrange(k, 0, -1, "WITHSCORES").catch(() => [] as string[]);
    trackPurge(k);
    for (let i = 0; i + 1 < entries.length; i += 2) {
      const member = entries[i]!;
      const ms = Number(entries[i + 1]);
      if (!Number.isFinite(ms)) continue;
      bump("invite_gen_events");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO invite_gen_events (id, user_id, created_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO NOTHING`,
          [`mig_${userId}_${member}`, userId, new Date(ms).toISOString()],
        );
      }
    }
  }

  // 5. user_llm_providers
  for (const k of llmpKeys) {
    const row = safeJson<Record<string, unknown>>(await redis.get(k));
    const ownerUserId = String(row?.ownerUserId || row?.owner_user_id || "");
    if (!row?.id || !ownerUserId) continue;
    const enc = String(row.apiKeyEnc || row.api_key_enc || row.apiKey || "");
    if (!enc) continue;
    bump("user_llm_providers");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO user_llm_providers (
           id, owner_user_id, name, base_url, api_key_enc, model, enabled, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name,
               base_url = EXCLUDED.base_url,
               api_key_enc = EXCLUDED.api_key_enc,
               model = EXCLUDED.model,
               enabled = EXCLUDED.enabled,
               updated_at = EXCLUDED.updated_at`,
        [
          String(row.id),
          ownerUserId,
          String(row.name || ""),
          String(row.baseUrl || row.base_url || ""),
          enc,
          String(row.model || row.default_model || row.defaultModel || ""),
          row.enabled === false || row.enabled === 0 ? false : true,
          String(row.createdAt || row.created_at || nowIso()),
          String(row.updatedAt || row.updated_at || nowIso()),
        ],
      );
    }
  }

  // 6. bot_accounts, bot_credentials, bot_login_sessions
  for (const k of botKeys) {
    const b = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!b?.id) continue;
    const id = String(b.id);
    const cursorKey = `wa:bot:${id}:cursor`;
    const cursor = (await redis.get(cursorKey)) ?? String(b.updates_cursor ?? "");
    bump("bot_accounts");
    trackPurge(k);
    if (keySet.has(cursorKey)) trackPurge(cursorKey);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO bot_accounts (
           id, owner_user_id, display_name, account_ref, base_url, updates_cursor,
           status, proactive_enabled, proactive_idle_hours, proactive_min_interval_hours,
           proactive_max_per_day, proactive_quiet_hours, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE
           SET owner_user_id = EXCLUDED.owner_user_id,
               display_name = EXCLUDED.display_name,
               account_ref = EXCLUDED.account_ref,
               base_url = EXCLUDED.base_url,
               updates_cursor = EXCLUDED.updates_cursor,
               status = EXCLUDED.status,
               proactive_enabled = EXCLUDED.proactive_enabled,
               proactive_idle_hours = EXCLUDED.proactive_idle_hours,
               proactive_min_interval_hours = EXCLUDED.proactive_min_interval_hours,
               proactive_max_per_day = EXCLUDED.proactive_max_per_day,
               proactive_quiet_hours = EXCLUDED.proactive_quiet_hours,
               updated_at = EXCLUDED.updated_at`,
        [
          id,
          String(b.owner_user_id ?? ""),
          String(b.display_name ?? id),
          b.account_ref ?? null,
          b.base_url ?? null,
          cursor,
          String(b.status ?? "active"),
          b.proactive_enabled ? 1 : 0,
          b.proactive_idle_hours ?? null,
          b.proactive_min_interval_hours ?? null,
          b.proactive_max_per_day ?? null,
          b.proactive_quiet_hours ?? null,
          String(b.created_at || nowIso()),
          String(b.updated_at || nowIso()),
        ],
      );
    }
  }
  for (const k of botCredKeys) {
    const c = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!c?.botId) continue;
    const storedToken = c.botTokenEnc
      ? `enc:${String(c.botTokenEnc)}`
      : String(c.botToken ?? "");
    if (!storedToken) continue;
    bump("bot_credentials");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO bot_credentials (bot_id, bot_token_enc, base_url, account_ref, display_name, saved_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (bot_id) DO UPDATE
           SET bot_token_enc = EXCLUDED.bot_token_enc,
               base_url = EXCLUDED.base_url,
               account_ref = EXCLUDED.account_ref,
               display_name = EXCLUDED.display_name,
               saved_at = EXCLUDED.saved_at`,
        [
          String(c.botId),
          storedToken,
          c.baseUrl ?? null,
          c.accountRef ?? null,
          c.displayName ?? null,
          String(c.savedAt || nowIso()),
        ],
      );
    }
  }
  for (const k of botLoginKeys) {
    const payload = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!payload) continue;
    const sessionId = k.slice("wa:botlogin:".length);
    const expiresAt = await pttlToExpiresIso(redis, k, 600);
    bump("bot_login_sessions");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO bot_login_sessions (session_id, owner_user_id, payload_json, expires_at)
         VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (session_id) DO UPDATE
           SET owner_user_id = EXCLUDED.owner_user_id,
               payload_json = EXCLUDED.payload_json,
               expires_at = EXCLUDED.expires_at`,
        [
          sessionId,
          String(payload.ownerUserId ?? ""),
          JSON.stringify(payload),
          expiresAt,
        ],
      );
    }
  }

  // 7. personas -> persona_versions -> user_persona_library
  const personaIdsPresent = new Set<string>();
  for (const k of personaKeys) {
    const p = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!p?.id || !p.slug) continue;
    const id = String(p.id);
    personaIdsPresent.add(id);
    bump("personas");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO personas (
           id, slug, display_name, description, content_policy, is_default, enabled,
           published_version_id, owner_user_id, visibility, tags_json,
           use_count, assign_count, fork_count,
           forked_from_id, forked_from_slug, forked_from_name,
           system_prompt, mode, llm_provider_id, web_search_enabled, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
         ON CONFLICT (id) DO UPDATE
           SET slug = EXCLUDED.slug,
               display_name = EXCLUDED.display_name,
               description = EXCLUDED.description,
               is_default = EXCLUDED.is_default,
               enabled = EXCLUDED.enabled,
               published_version_id = EXCLUDED.published_version_id,
               visibility = EXCLUDED.visibility,
               tags_json = EXCLUDED.tags_json,
               use_count = EXCLUDED.use_count,
               assign_count = EXCLUDED.assign_count,
               fork_count = EXCLUDED.fork_count,
               mode = EXCLUDED.mode,
               llm_provider_id = EXCLUDED.llm_provider_id,
               web_search_enabled = EXCLUDED.web_search_enabled,
               updated_at = EXCLUDED.updated_at`,
        [
          id,
          String(p.slug),
          String(p.display_name ?? p.slug),
          String(p.description ?? ""),
          String(p.content_policy ?? "standard"),
          p.is_default ? 1 : 0,
          p.enabled === 0 ? 0 : 1,
          p.published_version_id ?? null,
          String(p.owner_user_id ?? "system"),
          p.visibility === "private" ? "private" : "public",
          JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
          Number(p.use_count ?? 0) || 0,
          Number(p.assign_count ?? 0) || 0,
          Number(p.fork_count ?? 0) || 0,
          p.forked_from_id ?? null,
          p.forked_from_slug ?? null,
          p.forked_from_name ?? null,
          p.system_prompt ?? null,
          p.mode === "chatflow" ? "chatflow" : "prompt",
          p.llm_provider_id ?? null,
          p.web_search_enabled ? 1 : 0,
          String(p.created_at || nowIso()),
          String(p.updated_at || nowIso()),
        ],
      );
    }
  }
  for (const k of pverKeys) {
    const v = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!v?.id || !v.persona_id) continue;
    const pid = String(v.persona_id);
    if (!personaIdsPresent.has(pid)) {
      warnings.push(`orphan persona_version ${String(v.id)} for missing persona ${pid}`);
      continue;
    }
    bump("persona_versions");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO persona_versions (id, persona_id, version, system_prompt, graph_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE
           SET system_prompt = EXCLUDED.system_prompt,
               graph_json = EXCLUDED.graph_json`,
        [
          String(v.id),
          pid,
          Number(v.version ?? 1) || 1,
          String(v.system_prompt ?? ""),
          v.graph_json ?? null,
          String(v.created_at || nowIso()),
        ],
      );
    }
  }
  for (const k of personaLibKeys) {
    const userId = k.slice("wa:user:".length, -":persona_lib".length);
    const ids = await redis.smembers(k);
    trackPurge(k);
    for (const pid of ids) {
      bump("user_persona_library");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO user_persona_library (user_id, persona_id, added_at)
           VALUES ($1,$2,$3) ON CONFLICT (user_id, persona_id) DO NOTHING`,
          [userId, pid, nowIso()],
        );
      }
    }
  }

  // 8. peers, assignments, context tokens, message counts, messages, memories
  for (const k of peerKeys) {
    const p = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!p?.bot_account_id || !p.peer_id) continue;
    bump("peers");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO peers (
           id, bot_account_id, peer_id, display_name, approved, approved_at,
           proactive_enabled, last_activity_at, last_proactive_at, last_proactive_attempt_at, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (bot_account_id, peer_id) DO UPDATE
           SET display_name = EXCLUDED.display_name,
               approved = EXCLUDED.approved,
               approved_at = EXCLUDED.approved_at,
               proactive_enabled = EXCLUDED.proactive_enabled,
               last_activity_at = EXCLUDED.last_activity_at,
               last_proactive_at = EXCLUDED.last_proactive_at,
               last_proactive_attempt_at = EXCLUDED.last_proactive_attempt_at`,
        [
          String(p.id || `peer_${crypto.randomUUID().replace(/-/g, "")}`),
          String(p.bot_account_id),
          String(p.peer_id),
          p.display_name ?? null,
          p.approved ? 1 : 0,
          p.approved_at ?? null,
          p.proactive_enabled ? 1 : 0,
          p.last_activity_at ?? null,
          p.last_proactive_at ?? null,
          p.last_proactive_attempt_at ?? null,
          String(p.created_at || nowIso()),
        ],
      );
    }
  }
  for (const k of asgKeys) {
    const pair = splitBotPeer(k.slice("wa:asg:".length));
    const personaId = await redis.get(k);
    if (!pair || !personaId) continue;
    bump("peer_assignments");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO peer_assignments (bot_account_id, peer_id, persona_id, updated_at)
         VALUES ($1,$2,$3,NOW())
         ON CONFLICT (bot_account_id, peer_id) DO UPDATE
           SET persona_id = EXCLUDED.persona_id, updated_at = NOW()`,
        [pair.botId, pair.peerId, personaId],
      );
    }
  }
  for (const k of ctxKeys) {
    const pair = splitBotPeer(k.slice("wa:ctx:".length));
    const token = await redis.get(k);
    if (!pair || !token) continue;
    bump("peer_context_tokens");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO peer_context_tokens (bot_account_id, peer_id, context_token, updated_at)
         VALUES ($1,$2,$3,NOW())
         ON CONFLICT (bot_account_id, peer_id) DO UPDATE
           SET context_token = EXCLUDED.context_token, updated_at = NOW()`,
        [pair.botId, pair.peerId, token],
      );
    }
  }
  for (const k of msgCountKeys) {
    const pair = splitBotPeer(k.slice("wa:msgcount:".length));
    const cnt = Number((await redis.get(k)) ?? 0);
    if (!pair || !Number.isFinite(cnt) || cnt <= 0) continue;
    bump("peer_message_counts");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO peer_message_counts (bot_account_id, peer_id, user_msg_count)
         VALUES ($1,$2,$3)
         ON CONFLICT (bot_account_id, peer_id) DO UPDATE
           SET user_msg_count = GREATEST(peer_message_counts.user_msg_count, EXCLUDED.user_msg_count)`,
        [pair.botId, pair.peerId, Math.floor(cnt)],
      );
    }
  }
  for (const k of msgListKeys) {
    const items = await redis.lrange(k, 0, -1);
    trackPurge(k);
    for (const raw of items) {
      const m = safeJson<Record<string, unknown>>(raw);
      if (!m?.id || !m.bot_account_id || !m.peer_id) continue;
      bump("messages");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO messages (id, bot_account_id, peer_id, persona_id, role, content, context_token, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(m.id),
            String(m.bot_account_id),
            String(m.peer_id),
            m.persona_id ?? null,
            String(m.role ?? "user"),
            String(m.content ?? ""),
            m.context_token ?? null,
            String(m.created_at || nowIso()),
          ],
        );
      }
    }
  }
  for (const k of memListKeys) {
    const items = await redis.lrange(k, 0, -1);
    trackPurge(k);
    for (const raw of items) {
      const m = safeJson<Record<string, unknown>>(raw);
      if (!m?.id || !m.bot_account_id || !m.peer_id || !m.persona_id) continue;
      bump("memories");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO memories (id, bot_account_id, peer_id, persona_id, kind, content, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE
             SET content = EXCLUDED.content, updated_at = EXCLUDED.updated_at`,
          [
            String(m.id),
            String(m.bot_account_id),
            String(m.peer_id),
            String(m.persona_id),
            String(m.kind ?? "fact"),
            String(m.content ?? ""),
            String(m.created_at || nowIso()),
            String(m.updated_at || m.created_at || nowIso()),
          ],
        );
      }
    }
  }

  // 9. stickers, sticker_blobs, user_sticker_library
  for (const k of stickerKeys) {
    const s = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!s?.id || !s.slug) continue;
    bump("stickers");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO stickers (
           id, slug, display_name, description, tags_json, mime, size_bytes, file_name,
           owner_user_id, visibility, review_status, reject_reason, reviewed_at, reviewed_by,
           enabled, use_count, content_hash, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         ON CONFLICT (id) DO UPDATE
           SET slug = EXCLUDED.slug,
               display_name = EXCLUDED.display_name,
               description = EXCLUDED.description,
               tags_json = EXCLUDED.tags_json,
               visibility = EXCLUDED.visibility,
               review_status = EXCLUDED.review_status,
               enabled = EXCLUDED.enabled,
               use_count = EXCLUDED.use_count,
               content_hash = EXCLUDED.content_hash,
               updated_at = EXCLUDED.updated_at`,
        [
          String(s.id),
          String(s.slug),
          String(s.display_name ?? s.slug),
          String(s.description ?? ""),
          JSON.stringify(Array.isArray(s.tags) ? s.tags : []),
          String(s.mime ?? "image/png"),
          Number(s.size_bytes ?? 0) || 0,
          String(s.file_name ?? `${String(s.id)}.bin`),
          String(s.owner_user_id ?? "system"),
          s.visibility === "private" ? "private" : "public",
          s.review_status === "pending" || s.review_status === "rejected"
            ? s.review_status
            : "approved",
          s.reject_reason ?? null,
          s.reviewed_at ?? null,
          s.reviewed_by ?? null,
          s.enabled === 0 ? 0 : 1,
          Number(s.use_count ?? 0) || 0,
          s.content_hash ?? null,
          String(s.created_at || nowIso()),
          String(s.updated_at || nowIso()),
        ],
      );
    }
  }
  for (const k of stickerBlobKeys) {
    const stickerId = k.slice("wa:sticker:".length, -":blob".length);
    const buf = await readBuffer(redis, k);
    if (!buf?.length) continue;
    bump("sticker_blobs");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO sticker_blobs (sticker_id, data, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (sticker_id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        [stickerId, buf],
      );
    }
  }
  for (const k of stickerLibKeys) {
    const userId = k.slice("wa:user:".length, -":sticker_lib".length);
    const ids = await redis.smembers(k);
    trackPurge(k);
    for (const sid of ids) {
      bump("user_sticker_library");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO user_sticker_library (user_id, sticker_id, added_at)
           VALUES ($1,$2,$3) ON CONFLICT (user_id, sticker_id) DO NOTHING`,
          [userId, sid, nowIso()],
        );
      }
    }
  }

  // 10. p2p / binds / blocks / try-chat / broadcast
  for (const k of bindCodeKeys) {
    const bc = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!bc?.code || !bc.userId) continue;
    const expiresAt = await pttlToExpiresIso(redis, k, 600);
    bump("wechat_bind_codes");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO wechat_bind_codes (code, user_id, username, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (code) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [
          String(bc.code),
          String(bc.userId),
          String(bc.username ?? bc.userId),
          String(bc.createdAt || nowIso()),
          expiresAt,
        ],
      );
    }
  }
  for (const k of bindUserKeys) {
    const b = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!b?.userId || !b.botId || !b.peerId) continue;
    bump("wechat_binds");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO wechat_binds (user_id, username, bot_id, peer_id, bound_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id) DO UPDATE
           SET username = EXCLUDED.username,
               bot_id = EXCLUDED.bot_id,
               peer_id = EXCLUDED.peer_id,
               bound_at = EXCLUDED.bound_at`,
        [
          String(b.userId),
          String(b.username ?? b.userId),
          String(b.botId),
          String(b.peerId),
          String(b.boundAt || nowIso()),
        ],
      );
    }
  }
  for (const k of blockKeys) {
    const blocker = k.slice("wa:block:".length);
    const blockedIds = await redis.smembers(k);
    trackPurge(k);
    for (const blocked of blockedIds) {
      bump("user_blocks");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, created_at)
           VALUES ($1,$2,$3) ON CONFLICT (blocker_user_id, blocked_user_id) DO NOTHING`,
          [blocker, blocked, nowIso()],
        );
      }
    }
  }
  for (const k of connectReqKeys) {
    const r = safeJson<{
      id?: string;
      from?: Record<string, string>;
      to?: Record<string, string>;
      createdAt?: string;
    }>(await redis.get(k));
    if (!r?.id || !r.from?.botId || !r.to?.botId) continue;
    const expiresAt = await pttlToExpiresIso(redis, k, 600);
    bump("p2p_connect_requests");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO p2p_connect_requests (
           id, from_bot_id, from_peer_id, from_user_id, from_username,
           to_bot_id, to_peer_id, to_user_id, to_username, created_at, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO NOTHING`,
        [
          r.id,
          r.from.botId,
          r.from.peerId,
          r.from.userId,
          r.from.username,
          r.to.botId,
          r.to.peerId,
          r.to.userId,
          r.to.username,
          r.createdAt || nowIso(),
          expiresAt,
        ],
      );
    }
  }
  for (const k of p2pSessKeys) {
    const s = safeJson<{
      id?: string;
      a?: Record<string, string>;
      b?: Record<string, string>;
      createdAt?: string;
      lastActivityAt?: string;
    }>(await redis.get(k));
    if (!s?.id || !s.a?.botId || !s.b?.botId) continue;
    const expiresAt = await pttlToExpiresIso(redis, k, 3600);
    bump("p2p_sessions");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO p2p_sessions (
           id, a_bot_id, a_peer_id, a_user_id, a_username,
           b_bot_id, b_peer_id, b_user_id, b_username, created_at, last_activity_at, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE
           SET last_activity_at = EXCLUDED.last_activity_at, expires_at = EXCLUDED.expires_at`,
        [
          s.id,
          s.a.botId,
          s.a.peerId,
          s.a.userId,
          s.a.username,
          s.b.botId,
          s.b.peerId,
          s.b.userId,
          s.b.username,
          s.createdAt || nowIso(),
          s.lastActivityAt || s.createdAt || nowIso(),
          expiresAt,
        ],
      );
    }
  }
  for (const k of trySessKeys) {
    const t = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!t?.userId || !t.personaId) continue;
    const sid = k.slice("wa:try:".length);
    const msgsKey = `wa:try:${sid}:msgs`;
    const cntKey = `wa:try:${sid}:cnt`;
    const msgsRaw = await redis.lrange(msgsKey, 0, -1).catch(() => [] as string[]);
    const msgs = msgsRaw.map((m) => safeJson(m)).filter(Boolean);
    const cnt = Number((await redis.get(cntKey)) ?? t.msgCount ?? 0) || 0;
    const expiresAt = await pttlToExpiresIso(redis, k, 3600);
    bump("try_chat_sessions");
    trackPurge(k);
    if (keySet.has(msgsKey)) trackPurge(msgsKey);
    if (keySet.has(cntKey)) trackPurge(cntKey);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO try_chat_sessions (
           session_id, user_id, persona_id, bot_name, msg_count, messages_json, created_at, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
         ON CONFLICT (session_id) DO UPDATE
           SET msg_count = EXCLUDED.msg_count,
               messages_json = EXCLUDED.messages_json,
               expires_at = EXCLUDED.expires_at`,
        [
          sid,
          String(t.userId),
          String(t.personaId),
          String(t.botName ?? "助手"),
          cnt,
          JSON.stringify(msgs),
          String(t.createdAt || nowIso()),
          expiresAt,
        ],
      );
    }
  }
  for (const k of broadcastKeys) {
    const job = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!job?.id) continue;
    const recKey = `wa:broadcast:${String(job.id)}:recipients`;
    const recs = safeJson<unknown[]>(await redis.get(recKey)) ?? job.recipients ?? [];
    bump("broadcast_jobs");
    trackPurge(k);
    if (keySet.has(recKey)) trackPurge(recKey);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO broadcast_jobs (
           id, created_by, created_at, updated_at, status, text, scope,
           bot_ids_json, targets_json, recipients_json, stats_json, failures_json,
           cursor_idx, error, started_at, finished_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16)
         ON CONFLICT (id) DO UPDATE
           SET status = EXCLUDED.status,
               stats_json = EXCLUDED.stats_json,
               failures_json = EXCLUDED.failures_json,
               cursor_idx = EXCLUDED.cursor_idx,
               updated_at = EXCLUDED.updated_at`,
        [
          String(job.id),
          String(job.createdBy ?? "system"),
          String(job.createdAt || nowIso()),
          String(job.updatedAt || nowIso()),
          String(job.status ?? "pending"),
          String(job.text ?? ""),
          String(job.scope ?? "all"),
          JSON.stringify(Array.isArray(job.botIds) ? job.botIds : []),
          JSON.stringify(Array.isArray(job.targets) ? job.targets : []),
          JSON.stringify(Array.isArray(recs) ? recs : []),
          JSON.stringify(job.stats ?? { total: 0, sent: 0, failed: 0, skipped: 0 }),
          JSON.stringify(Array.isArray(job.failures) ? job.failures : []),
          Number(job.cursor ?? 0) || 0,
          job.error ?? null,
          job.startedAt ?? null,
          job.finishedAt ?? null,
        ],
      );
    }
  }

  // 11. usage_daily, usage_daily_users, usage_daily_bots
  for (const k of usageDayKeys) {
    const day = k.slice("wa:usage:day:".length);
    const h = await redis.hgetall(k);
    if (!Object.keys(h).length) continue;
    bump("usage_daily");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO usage_daily (day, prompt_tokens, completion_tokens, total_tokens, requests)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (day) DO UPDATE
           SET prompt_tokens = GREATEST(usage_daily.prompt_tokens, EXCLUDED.prompt_tokens),
               completion_tokens = GREATEST(usage_daily.completion_tokens, EXCLUDED.completion_tokens),
               total_tokens = GREATEST(usage_daily.total_tokens, EXCLUDED.total_tokens),
               requests = GREATEST(usage_daily.requests, EXCLUDED.requests)`,
        [
          day,
          Number(h.prompt_tokens || 0),
          Number(h.completion_tokens || 0),
          Number(h.total_tokens || 0),
          Number(h.requests || 0),
        ],
      );
    }
  }
  for (const k of usageUserKeys) {
    const m = /^wa:usage:day:(\d{4}-\d{2}-\d{2}):user:(.+)$/.exec(k);
    if (!m) continue;
    const h = await redis.hgetall(k);
    if (!Object.keys(h).length) continue;
    bump("usage_daily_users");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO usage_daily_users (day, user_id, total_tokens, requests)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (day, user_id) DO UPDATE
           SET total_tokens = GREATEST(usage_daily_users.total_tokens, EXCLUDED.total_tokens),
               requests = GREATEST(usage_daily_users.requests, EXCLUDED.requests)`,
        [m[1]!, m[2]!, Number(h.total_tokens || 0), Number(h.requests || 0)],
      );
    }
  }
  for (const k of usageBotKeys) {
    const m = /^wa:usage:day:(\d{4}-\d{2}-\d{2}):bot:(.+)$/.exec(k);
    if (!m) continue;
    const h = await redis.hgetall(k);
    if (!Object.keys(h).length) continue;
    bump("usage_daily_bots");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO usage_daily_bots (day, bot_id, total_tokens, requests)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (day, bot_id) DO UPDATE
           SET total_tokens = GREATEST(usage_daily_bots.total_tokens, EXCLUDED.total_tokens),
               requests = GREATEST(usage_daily_bots.requests, EXCLUDED.requests)`,
        [m[1]!, m[2]!, Number(h.total_tokens || 0), Number(h.requests || 0)],
      );
    }
  }

  // 12. audit_logs (reverse LPUSH list so seq reflects chronological order)
  if (keySet.has("wa:audit")) {
    const rawLogs = await redis.lrange("wa:audit", 0, -1);
    trackPurge("wa:audit");
    for (let i = rawLogs.length - 1; i >= 0; i--) {
      const a = safeJson<Record<string, unknown>>(rawLogs[i]);
      if (!a?.id) continue;
      bump("audit_logs");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO audit_logs (id, action, actor, meta_json, created_at)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(a.id),
            String(a.action ?? ""),
            String(a.actor ?? "system"),
            String(a.meta_json ?? "{}"),
            String(a.created_at || nowIso()),
          ],
        );
      }
    }
  }

  // 13. ota_releases, ota_blobs, ota_worker_jobs, worker_weights
  const rawCurrentRelease = ((await redis.get("wa:release:current")) ?? "").trim();
  let currentRelease = rawCurrentRelease;
  if (rawCurrentRelease.startsWith("{")) {
    const parsedCur = safeJson<{ version?: unknown }>(rawCurrentRelease);
    currentRelease = parsedCur?.version ? String(parsedCur.version) : "";
  }
  if (keySet.has("wa:release:current")) trackPurge("wa:release:current");
  for (const k of releaseMetaKeys) {
    const meta = safeJson<Record<string, unknown>>(await redis.get(k));
    if (!meta?.version) continue;
    const version = String(meta.version);
    bump("ota_releases");
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO ota_releases (version, is_current, meta_json, created_at)
         VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (version) DO UPDATE
           SET is_current = EXCLUDED.is_current, meta_json = EXCLUDED.meta_json`,
        [version, version === currentRelease, JSON.stringify(meta), String(meta.createdAt || nowIso())],
      );
    }
  }
  for (const k of releaseBlobMetaKeys) {
    const meta = safeJson<{ chunks?: number; size?: number }>(await redis.get(k));
    const sha = k.slice("wa:release:blob:".length).toLowerCase();
    const chunkCount = Math.max(0, Number(meta?.chunks ?? 0) || 0);
    if (!chunkCount) continue;
    const parts: Buffer[] = [];
    const chunkKeys: string[] = [];
    let ok = true;
    for (let i = 0; i < chunkCount; i++) {
      const ck = `wa:release:blob:${sha}:${i}`;
      const buf = await readBuffer(redis, ck);
      if (!buf) {
        ok = false;
        warnings.push(`missing OTA blob chunk ${ck}`);
        break;
      }
      parts.push(buf);
      chunkKeys.push(ck);
    }
    if (!ok) continue;
    const data = Buffer.concat(parts);
    const actualSha = crypto.createHash("sha256").update(data).digest("hex");
    if (actualSha !== sha) {
      warnings.push(`OTA blob sha256 mismatch for ${sha} (got ${actualSha})`);
      continue;
    }
    bump("ota_blobs");
    for (const ck of chunkKeys) trackPurge(ck);
    trackPurge(k);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO ota_blobs (sha256, size_bytes, data, created_at)
         VALUES ($1,$2,$3,NOW())
         ON CONFLICT (sha256) DO NOTHING`,
        [sha, data.length, data],
      );
    }
  }
  for (const k of workerUpdateKeys) {
    const workerId = k.slice("wa:worker:".length, -":update".length);
    const statusKey = `wa:worker:${workerId}:update:status`;
    const job = safeJson(await redis.get(k));
    const status = safeJson(await redis.get(statusKey));
    const jobExp = await pttlToExpiresIso(redis, k, 3600);
    const statusExp = status ? await pttlToExpiresIso(redis, statusKey, 86400) : null;
    bump("ota_worker_jobs");
    trackPurge(k);
    if (keySet.has(statusKey)) trackPurge(statusKey);
    if (!dryRun) {
      await pg.query(
        `INSERT INTO ota_worker_jobs (worker_id, job_json, status_json, job_expires_at, status_expires_at, updated_at)
         VALUES ($1,$2::jsonb,$3::jsonb,$4,$5,NOW())
         ON CONFLICT (worker_id) DO UPDATE
           SET job_json = EXCLUDED.job_json,
               status_json = EXCLUDED.status_json,
               job_expires_at = EXCLUDED.job_expires_at,
               status_expires_at = EXCLUDED.status_expires_at,
               updated_at = NOW()`,
        [
          workerId,
          job ? JSON.stringify(job) : null,
          status ? JSON.stringify(status) : null,
          jobExp,
          statusExp,
        ],
      );
    }
  }
  if (keySet.has("wa:workers:weights")) {
    const weights = await redis.hgetall("wa:workers:weights");
    const seen = await redis.hgetall("wa:workers:weights:seen").catch(() => ({} as Record<string, string>));
    trackPurge("wa:workers:weights");
    if (keySet.has("wa:workers:weights:seen")) trackPurge("wa:workers:weights:seen");
    for (const [wid, raw] of Object.entries(weights)) {
      const parsed = safeJson<{
        percent?: number;
        updatedAt?: string;
        byUserId?: string | null;
        byUsername?: string | null;
      }>(raw);
      const pct = parsed?.percent ?? Number(raw);
      if (!Number.isFinite(pct)) continue;
      bump("worker_weights");
      if (!dryRun) {
        await pg.query(
          `INSERT INTO worker_weights (worker_id, percent, updated_at, by_user_id, by_username, last_seen_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (worker_id) DO UPDATE
             SET percent = EXCLUDED.percent,
                 updated_at = EXCLUDED.updated_at,
                 by_user_id = EXCLUDED.by_user_id,
                 by_username = EXCLUDED.by_username,
                 last_seen_at = EXCLUDED.last_seen_at`,
          [
            wid,
            Math.round(pct),
            parsed?.updatedAt || nowIso(),
            parsed?.byUserId ?? null,
            parsed?.byUsername ?? null,
            seen[wid] ?? parsed?.updatedAt ?? nowIso(),
          ],
        );
      }
    }
  }

  // Verify row counts in PostgreSQL.
  if (opts.verify && !dryRun) {
    const tables = [
      "system_settings",
      "users",
      "sessions",
      "oauth_states",
      "invites",
      "invite_gen_events",
      "user_llm_providers",
      "bot_accounts",
      "bot_credentials",
      "bot_login_sessions",
      "personas",
      "persona_versions",
      "user_persona_library",
      "peers",
      "peer_assignments",
      "peer_context_tokens",
      "peer_message_counts",
      "messages",
      "memories",
      "stickers",
      "sticker_blobs",
      "user_sticker_library",
      "wechat_bind_codes",
      "wechat_binds",
      "user_blocks",
      "p2p_connect_requests",
      "p2p_sessions",
      "try_chat_sessions",
      "broadcast_jobs",
      "usage_daily",
      "usage_daily_users",
      "usage_daily_bots",
      "audit_logs",
      "ota_releases",
      "ota_blobs",
      "ota_worker_jobs",
      "worker_weights",
    ];
    for (const tbl of tables) {
      const r = await pg.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
      const pgCount = toNum(r.rows[0]?.cnt);
      pgCounts[tbl] = pgCount;
      const expected = counts[tbl] ?? 0;
      if (pgCount < expected) {
        mismatches.push(`${tbl}: redis=${expected} > pg=${pgCount}`);
      }
    }
  }

  // Purge ONLY after explicit opt-in AND zero verification mismatches.
  let purgedKeys = 0;
  if (opts.purgeLegacyRedis && !dryRun) {
    if (!opts.verify) {
      warnings.push("Skipping purgeLegacyRedis because verify=true is required before purge");
    } else if (mismatches.length > 0) {
      warnings.push("Skipping purgeLegacyRedis due to verification mismatches");
    } else {
      const uniq = [...new Set(persistentKeysToPurge)];
      for (let i = 0; i < uniq.length; i += 200) {
        const chunk = uniq.slice(i, i + 200);
        purgedKeys += await redis.del(...chunk);
      }
    }
  }

  return {
    scannedKeys: allKeys.length,
    counts,
    pgCounts,
    mismatches,
    purgedKeys,
    warnings,
  };
}
