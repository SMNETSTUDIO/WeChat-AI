import type { RedisStore } from "./client.js";
import { toJsonVal } from "./pg-client.js";

/** Default QR login session TTL (seconds). Matches UI ~10min window. */
export const BOT_LOGIN_TTL_SEC = 10 * 60;

export type BotLoginSessionStatus =
  | "pending"
  | "wait_scan"
  | "scanned"
  | "confirmed"
  | "expired"
  | "error"
  | "cancelled";

export type BotLoginMode = "create" | "rebind";

/** Serializable view shared across nodes for QR bot login. */
export interface BotLoginSessionRecord {
  sessionId: string;
  displayName: string;
  ownerUserId: string;
  status: BotLoginSessionStatus;
  mode: BotLoginMode;
  rebindBotId?: string;
  qrcode?: string;
  openUrl?: string;
  message?: string;
  botId?: string;
  createdAt: string;
  updatedAt: string;
}

const cacheKey = (id: string) => `botlogin:${id}`;

export async function saveBotLoginSession(
  db: RedisStore,
  record: BotLoginSessionRecord,
  ttlSec: number = BOT_LOGIN_TTL_SEC,
): Promise<void> {
  await db.ensureMigrated();
  const ttl = Math.max(10, Math.floor(ttlSec));
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  await db.pg.query(
    `INSERT INTO bot_login_sessions (session_id, owner_user_id, payload_json, expires_at)
     VALUES ($1,$2,$3::jsonb,$4)
     ON CONFLICT (session_id) DO UPDATE
       SET owner_user_id = EXCLUDED.owner_user_id,
           payload_json = EXCLUDED.payload_json,
           expires_at = EXCLUDED.expires_at`,
    [record.sessionId, record.ownerUserId, JSON.stringify(record), expiresAt],
  );
  await db.cache.setJson(cacheKey(record.sessionId), record, Math.min(ttl, 300));
}

export async function getBotLoginSession(
  db: RedisStore,
  sessionId: string,
): Promise<BotLoginSessionRecord | null> {
  await db.ensureMigrated();
  const hit = await db.cache.getJson<BotLoginSessionRecord>(cacheKey(sessionId));
  if (hit.hit) return hit.value;
  const res = await db.pg.query<{ payload_json: unknown }>(
    "SELECT payload_json FROM bot_login_sessions WHERE session_id = $1 AND expires_at > $2",
    [sessionId, new Date().toISOString()],
  );
  if (!res.rows[0]) return null;
  const rec = toJsonVal<BotLoginSessionRecord | null>(res.rows[0].payload_json, null);
  if (rec) await db.cache.setJson(cacheKey(sessionId), rec, 60);
  return rec;
}

export async function deleteBotLoginSession(
  db: RedisStore,
  sessionId: string,
  _ownerUserId?: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM bot_login_sessions WHERE session_id = $1", [
    sessionId,
  ]);
  await db.cache.del(cacheKey(sessionId));
}

/**
 * Mark session cancelled for cross-node cancel; poller checks status each tick.
 */
export async function markBotLoginCancelled(
  db: RedisStore,
  sessionId: string,
  ownerUserId: string,
  message = "已取消",
): Promise<BotLoginSessionRecord | null> {
  const cur = await getBotLoginSession(db, sessionId);
  if (!cur) return null;
  if (cur.ownerUserId !== ownerUserId) return null;
  if (
    cur.status === "confirmed" ||
    cur.status === "expired" ||
    cur.status === "error" ||
    cur.status === "cancelled"
  ) {
    return cur;
  }
  const next: BotLoginSessionRecord = {
    ...cur,
    status: "cancelled",
    message,
    updatedAt: new Date().toISOString(),
  };
  await saveBotLoginSession(db, next, 120);
  return next;
}
