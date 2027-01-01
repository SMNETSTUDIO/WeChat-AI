import { randomBytes } from "node:crypto";
import type { RedisStore } from "./client.js";
import { newId, nowIso } from "./client.js";
import { toIso, toIsoOrNull, toJsonVal, toNum } from "./pg-client.js";

const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no O/0/I/1

export interface InviteCode {
  code: string;
  inviterUserId: string;
  inviterUsername: string;
  createdAt: string;
  expiresAt: string;
  status: "pending" | "used" | "revoked";
  usedByUserId?: string;
  usedAt?: string;
}

export interface InviteSettings {
  quotaWindowHours: number;
  quotaMax: number;
  codeTtlSec: number;
  maxPendingPerUser: number;
  codeLength: number;
}

export const DEFAULT_INVITE_SETTINGS: InviteSettings = {
  quotaWindowHours: 24,
  quotaMax: 3,
  codeTtlSec: 7 * 24 * 3600,
  maxPendingPerUser: 20,
  codeLength: 10,
};

export function generateInviteCode(length = 10): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += INVITE_ALPHABET[bytes[i]! % INVITE_ALPHABET.length]!;
  }
  return out;
}

export function normalizeInviteCode(code: string): string {
  return code.trim().toUpperCase();
}

// ── Shared system_settings helpers (used by invites & runtime-config) ──

const SETTING_CACHE_TTL_SEC = 30;
const settingCacheKey = (key: string) => `setting:${key}`;

export async function getSystemSetting<T>(
  db: RedisStore,
  key: string,
): Promise<T | null> {
  await db.ensureMigrated();
  return db.cache.getOrLoad<T | null>(
    settingCacheKey(key),
    SETTING_CACHE_TTL_SEC,
    async () => {
      const res = await db.pg.query<{ value_json: unknown }>(
        "SELECT value_json FROM system_settings WHERE key = $1",
        [key],
      );
      if (!res.rows[0]) return null;
      return toJsonVal<T | null>(res.rows[0].value_json, null);
    },
  );
}

/** Uncached read directly from PostgreSQL (for read-modify-write paths). */
export async function getSystemSettingRaw<T>(
  db: RedisStore,
  key: string,
): Promise<T | null> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ value_json: unknown }>(
    "SELECT value_json FROM system_settings WHERE key = $1",
    [key],
  );
  if (!res.rows[0]) return null;
  return toJsonVal<T | null>(res.rows[0].value_json, null);
}

export async function setSystemSetting(
  db: RedisStore,
  key: string,
  value: unknown,
  updatedBy = "system",
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query(
    `INSERT INTO system_settings (key, value_json, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
    [key, JSON.stringify(value), updatedBy],
  );
  await db.cache.del(settingCacheKey(key));
}

export async function deleteSystemSetting(
  db: RedisStore,
  key: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM system_settings WHERE key = $1", [key]);
  await db.cache.del(settingCacheKey(key));
}

function mapInviteRow(r: Record<string, unknown>): InviteCode {
  const usedAt = toIsoOrNull(r.used_at);
  const revokedAt = toIsoOrNull(r.revoked_at);
  const status: InviteCode["status"] = usedAt
    ? "used"
    : revokedAt
      ? "revoked"
      : "pending";
  return {
    code: String(r.code),
    inviterUserId: String(r.inviter_user_id),
    inviterUsername: String(r.inviter_username),
    createdAt: toIso(r.created_at),
    expiresAt: toIso(r.expires_at),
    status,
    ...(r.used_by_user_id ? { usedByUserId: String(r.used_by_user_id) } : {}),
    ...(usedAt ? { usedAt } : {}),
  };
}

export async function getInviteSettings(
  db: RedisStore,
  defaults: Partial<InviteSettings> = {},
): Promise<InviteSettings> {
  const base: InviteSettings = {
    ...DEFAULT_INVITE_SETTINGS,
    ...defaults,
  };
  const stored = await getSystemSetting<Partial<InviteSettings>>(db, "invites");
  if (!stored) return base;
  return {
    quotaWindowHours:
      typeof stored.quotaWindowHours === "number" && stored.quotaWindowHours >= 0
        ? stored.quotaWindowHours
        : base.quotaWindowHours,
    quotaMax:
      typeof stored.quotaMax === "number" && stored.quotaMax >= 0
        ? Math.floor(stored.quotaMax)
        : base.quotaMax,
    codeTtlSec:
      typeof stored.codeTtlSec === "number" && stored.codeTtlSec >= 60
        ? Math.floor(stored.codeTtlSec)
        : base.codeTtlSec,
    maxPendingPerUser:
      typeof stored.maxPendingPerUser === "number" &&
      stored.maxPendingPerUser >= 1
        ? Math.floor(stored.maxPendingPerUser)
        : base.maxPendingPerUser,
    codeLength:
      typeof stored.codeLength === "number" && stored.codeLength >= 6
        ? Math.min(32, Math.floor(stored.codeLength))
        : base.codeLength,
  };
}

export async function setInviteSettings(
  db: RedisStore,
  patch: Partial<InviteSettings>,
  defaults: Partial<InviteSettings> = {},
): Promise<InviteSettings> {
  const cur = await getInviteSettings(db, defaults);
  const next: InviteSettings = {
    quotaWindowHours:
      patch.quotaWindowHours !== undefined
        ? Math.max(0, Number(patch.quotaWindowHours) || 0)
        : cur.quotaWindowHours,
    quotaMax:
      patch.quotaMax !== undefined
        ? Math.max(0, Math.floor(Number(patch.quotaMax) || 0))
        : cur.quotaMax,
    codeTtlSec:
      patch.codeTtlSec !== undefined
        ? Math.max(60, Math.floor(Number(patch.codeTtlSec) || 60))
        : cur.codeTtlSec,
    maxPendingPerUser:
      patch.maxPendingPerUser !== undefined
        ? Math.max(1, Math.floor(Number(patch.maxPendingPerUser) || 1))
        : cur.maxPendingPerUser,
    codeLength:
      patch.codeLength !== undefined
        ? Math.min(32, Math.max(6, Math.floor(Number(patch.codeLength) || 10)))
        : cur.codeLength,
  };
  await setSystemSetting(db, "invites", next, "admin");
  return next;
}

export interface InviteQuotaStatus {
  used: number;
  max: number;
  windowHours: number;
  remaining: number;
  retryAfterSec: number;
}

export async function getInviteQuotaStatus(
  db: RedisStore,
  userId: string,
  settings: InviteSettings,
): Promise<InviteQuotaStatus> {
  await db.ensureMigrated();
  const windowMs = Math.max(0, settings.quotaWindowHours) * 3600 * 1000;
  const max = settings.quotaMax;
  if (max <= 0 || windowMs <= 0) {
    return {
      used: 0,
      max: max <= 0 ? Number.POSITIVE_INFINITY : max,
      windowHours: settings.quotaWindowHours,
      remaining: max <= 0 ? Number.POSITIVE_INFINITY : max,
      retryAfterSec: 0,
    };
  }
  const now = Date.now();
  const cutoffIso = new Date(now - windowMs).toISOString();
  await db.pg.query(
    "DELETE FROM invite_gen_events WHERE user_id = $1 AND created_at <= $2",
    [userId, cutoffIso],
  );
  const res = await db.pg.query<{ cnt: string; oldest: unknown }>(
    `SELECT COUNT(*)::text AS cnt, MIN(created_at) AS oldest
       FROM invite_gen_events
      WHERE user_id = $1 AND created_at > $2`,
    [userId, cutoffIso],
  );
  const used = toNum(res.rows[0]?.cnt);
  let retryAfterSec = 0;
  if (used >= max) {
    const oldestIso = toIsoOrNull(res.rows[0]?.oldest);
    if (oldestIso) {
      retryAfterSec = Math.max(
        1,
        Math.ceil((Date.parse(oldestIso) + windowMs - now) / 1000),
      );
    } else {
      retryAfterSec = Math.ceil(windowMs / 1000);
    }
  }
  return {
    used,
    max,
    windowHours: settings.quotaWindowHours,
    remaining: Math.max(0, max - used),
    retryAfterSec,
  };
}

export async function countPendingInvites(
  db: RedisStore,
  userId: string,
): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
       FROM invites
      WHERE inviter_user_id = $1
        AND used_by_user_id IS NULL
        AND revoked_at IS NULL
        AND expires_at > $2`,
    [userId, nowIso()],
  );
  return toNum(res.rows[0]?.cnt);
}

export async function peekInviteCode(
  db: RedisStore,
  code: string,
): Promise<InviteCode | null> {
  await db.ensureMigrated();
  const c = normalizeInviteCode(code);
  if (!c) return null;
  const res = await db.pg.query(
    `SELECT * FROM invites
      WHERE code = $1
        AND used_by_user_id IS NULL
        AND revoked_at IS NULL
        AND expires_at > $2`,
    [c, nowIso()],
  );
  return res.rows[0] ? mapInviteRow(res.rows[0]) : null;
}

/**
 * Atomically consume a pending invite in PostgreSQL with a single UPDATE ... RETURNING.
 */
export async function consumeInviteCode(
  db: RedisStore,
  code: string,
  usedByUserId: string,
): Promise<InviteCode | null> {
  await db.ensureMigrated();
  const c = normalizeInviteCode(code);
  if (!c) return null;
  const now = nowIso();
  const res = await db.pg.query(
    `UPDATE invites
        SET used_by_user_id = $2,
            used_at = $3
      WHERE code = $1
        AND used_by_user_id IS NULL
        AND revoked_at IS NULL
        AND expires_at > $3
      RETURNING *`,
    [c, usedByUserId, now],
  );
  return res.rows[0] ? mapInviteRow(res.rows[0]) : null;
}

export async function createInviteCode(
  db: RedisStore,
  input: {
    inviterUserId: string;
    inviterUsername: string;
    settings: InviteSettings;
  },
): Promise<
  | { ok: true; invite: InviteCode; quota: InviteQuotaStatus }
  | {
      ok: false;
      error: "invite_quota" | "invite_pending_limit";
      quota?: InviteQuotaStatus;
      maxPending?: number;
    }
> {
  await db.ensureMigrated();
  const { inviterUserId, inviterUsername, settings } = input;
  const ttl = Math.max(60, settings.codeTtlSec);
  const len = settings.codeLength || 10;
  const windowMs =
    settings.quotaMax > 0 && settings.quotaWindowHours > 0
      ? settings.quotaWindowHours * 3600 * 1000
      : 0;

  for (let i = 0; i < 12; i++) {
    const code = generateInviteCode(len);
    const now = new Date();
    const nowStr = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();

    const outcome = await db.pg.withTransaction(async (tx) => {
      // Serialize concurrent invite generation per user to enforce pending & window quotas.
      await tx.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [inviterUserId]);
      await tx.query(
        "DELETE FROM invites WHERE inviter_user_id = $1 AND used_by_user_id IS NULL AND expires_at <= $2",
        [inviterUserId, nowStr],
      );
      if (settings.maxPendingPerUser > 0) {
        const pRes = await tx.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM invites
            WHERE inviter_user_id = $1 AND used_by_user_id IS NULL AND revoked_at IS NULL AND expires_at > $2`,
          [inviterUserId, nowStr],
        );
        if (toNum(pRes.rows[0]?.cnt) >= settings.maxPendingPerUser) {
          return { kind: "ERR_PENDING" as const };
        }
      }
      if (windowMs > 0 && settings.quotaMax > 0) {
        const cutoffIso = new Date(now.getTime() - windowMs).toISOString();
        await tx.query(
          "DELETE FROM invite_gen_events WHERE user_id = $1 AND created_at <= $2",
          [inviterUserId, cutoffIso],
        );
        const qRes = await tx.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM invite_gen_events WHERE user_id = $1 AND created_at > $2",
          [inviterUserId, cutoffIso],
        );
        if (toNum(qRes.rows[0]?.cnt) >= settings.quotaMax) {
          return { kind: "ERR_QUOTA" as const };
        }
      }
      const ins = await tx.query(
        `INSERT INTO invites (code, inviter_user_id, inviter_username, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (code) DO NOTHING`,
        [code, inviterUserId, inviterUsername, nowStr, expiresAt],
      );
      if (ins.rowCount === 0) {
        return { kind: "ERR_COLLISION" as const };
      }
      if (windowMs > 0 && settings.quotaMax > 0) {
        await tx.query(
          "INSERT INTO invite_gen_events (id, user_id, created_at) VALUES ($1,$2,$3)",
          [newId("ig"), inviterUserId, nowStr],
        );
      }
      return {
        kind: "OK" as const,
        invite: {
          code,
          inviterUserId,
          inviterUsername,
          createdAt: nowStr,
          expiresAt,
          status: "pending" as const,
        },
      };
    });

    if (outcome.kind === "ERR_PENDING") {
      return {
        ok: false,
        error: "invite_pending_limit",
        maxPending: settings.maxPendingPerUser,
      };
    }
    if (outcome.kind === "ERR_QUOTA") {
      const quota = await getInviteQuotaStatus(db, inviterUserId, settings);
      return { ok: false, error: "invite_quota", quota };
    }
    if (outcome.kind === "ERR_COLLISION") continue;

    const nextQuota = await getInviteQuotaStatus(db, inviterUserId, settings);
    return { ok: true, invite: outcome.invite, quota: nextQuota };
  }
  throw new Error("failed to allocate invite code");
}

export async function listPendingInvites(
  db: RedisStore,
  userId: string,
): Promise<InviteCode[]> {
  await db.ensureMigrated();
  const now = nowIso();
  await db.pg.query(
    "DELETE FROM invites WHERE inviter_user_id = $1 AND used_by_user_id IS NULL AND expires_at <= $2",
    [userId, now],
  );
  const res = await db.pg.query(
    `SELECT * FROM invites
      WHERE inviter_user_id = $1
        AND used_by_user_id IS NULL
        AND revoked_at IS NULL
        AND expires_at > $2
      ORDER BY created_at DESC`,
    [userId, now],
  );
  return res.rows.map(mapInviteRow);
}

export async function revokeInviteCode(
  db: RedisStore,
  userId: string,
  code: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const c = normalizeInviteCode(code);
  if (!c) return false;
  const res = await db.pg.query(
    "DELETE FROM invites WHERE code = $1 AND inviter_user_id = $2 AND used_by_user_id IS NULL",
    [c, userId],
  );
  return res.rowCount > 0;
}

export async function revokeAllInvitesForUser(
  db: RedisStore,
  userId: string,
): Promise<number> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "DELETE FROM invites WHERE inviter_user_id = $1 AND used_by_user_id IS NULL",
    [userId],
  );
  return res.rowCount;
}
