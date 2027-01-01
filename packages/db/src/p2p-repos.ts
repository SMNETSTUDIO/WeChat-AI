import { randomBytes } from "node:crypto";
import type { RedisStore } from "./client.js";
import { dayKey, newId, nowIso } from "./client.js";
import { toIso, toNum, type SqlExecutor } from "./pg-client.js";
import { getBotCredentials, getContextToken, getUser } from "./repos.js";

// ── Types ──────────────────────────────────────────────

export interface PeerEndpoint {
  botId: string;
  peerId: string;
}

export interface PeerIdentity extends PeerEndpoint {
  userId: string;
  username: string;
}

export interface UserWechatBind {
  userId: string;
  username: string;
  botId: string;
  peerId: string;
  boundAt: string;
}

export interface BindCodeRecord {
  code: string;
  userId: string;
  username: string;
  createdAt: string;
}

export interface ConnectRequest {
  id: string;
  from: PeerIdentity;
  to: PeerIdentity;
  createdAt: string;
}

export interface P2PSession {
  id: string;
  a: PeerIdentity;
  b: PeerIdentity;
  createdAt: string;
  lastActivityAt: string;
}

// ── Helpers ────────────────────────────────────────────

const BIND_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no O/0/I/1

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

export function peerKey(ep: PeerEndpoint): string {
  return `${ep.botId}|${ep.peerId}`;
}

export function generateBindCode(length = 6): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += BIND_CODE_ALPHABET[bytes[i]! % BIND_CODE_ALPHABET.length]!;
  }
  return out;
}

function sameEndpoint(a: PeerEndpoint, b: PeerEndpoint): boolean {
  return a.botId === b.botId && a.peerId === b.peerId;
}

function mapBindRow(r: Record<string, unknown>): UserWechatBind {
  return {
    userId: String(r.user_id),
    username: String(r.username),
    botId: String(r.bot_id),
    peerId: String(r.peer_id),
    boundAt: toIso(r.bound_at),
  };
}

function mapConnectRequestRow(r: Record<string, unknown>): ConnectRequest {
  return {
    id: String(r.id),
    from: {
      botId: String(r.from_bot_id),
      peerId: String(r.from_peer_id),
      userId: String(r.from_user_id),
      username: String(r.from_username),
    },
    to: {
      botId: String(r.to_bot_id),
      peerId: String(r.to_peer_id),
      userId: String(r.to_user_id),
      username: String(r.to_username),
    },
    createdAt: toIso(r.created_at),
  };
}

function mapSessionRow(r: Record<string, unknown>): P2PSession {
  return {
    id: String(r.id),
    a: {
      botId: String(r.a_bot_id),
      peerId: String(r.a_peer_id),
      userId: String(r.a_user_id),
      username: String(r.a_username),
    },
    b: {
      botId: String(r.b_bot_id),
      peerId: String(r.b_peer_id),
      userId: String(r.b_user_id),
      username: String(r.b_username),
    },
    createdAt: toIso(r.created_at),
    lastActivityAt: toIso(r.last_activity_at),
  };
}

async function endSessionsAndRequestsForPeerTx(
  tx: SqlExecutor,
  botId: string,
  peerId: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM p2p_sessions
      WHERE (a_bot_id = $1 AND a_peer_id = $2)
         OR (b_bot_id = $1 AND b_peer_id = $2)`,
    [botId, peerId],
  );
  await tx.query(
    `DELETE FROM p2p_connect_requests
      WHERE (from_bot_id = $1 AND from_peer_id = $2)
         OR (to_bot_id = $1 AND to_peer_id = $2)`,
    [botId, peerId],
  );
}

// ── Bind codes ─────────────────────────────────────────

export async function createBindCode(
  db: RedisStore,
  userId: string,
  username: string,
  ttlSec: number,
): Promise<BindCodeRecord> {
  await db.ensureMigrated();
  const ttl = Math.max(30, ttlSec);
  for (let i = 0; i < 8; i++) {
    const code = generateBindCode(6);
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();
    const res = await db.pg.query(
      `INSERT INTO wechat_bind_codes (code, user_id, username, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (code) DO UPDATE
         SET user_id = EXCLUDED.user_id,
             username = EXCLUDED.username,
             created_at = EXCLUDED.created_at,
             expires_at = EXCLUDED.expires_at
         WHERE wechat_bind_codes.expires_at <= $4
       RETURNING code`,
      [code, userId, username, createdAt, expiresAt],
    );
    if (res.rowCount > 0) {
      return { code, userId, username, createdAt };
    }
  }
  throw new Error("failed to allocate bind code");
}

/**
 * Atomically consume a bind code (DELETE ... RETURNING). Returns null if missing/expired.
 */
export async function consumeBindCode(
  db: RedisStore,
  code: string,
): Promise<BindCodeRecord | null> {
  await db.ensureMigrated();
  const rawCode = code.trim().toUpperCase();
  if (!rawCode) return null;
  const res = await db.pg.query(
    `DELETE FROM wechat_bind_codes
      WHERE code = $1 AND expires_at > $2
      RETURNING code, user_id, username, created_at`,
    [rawCode, nowIso()],
  );
  const r = res.rows[0];
  if (!r) return null;
  return {
    code: String(r.code),
    userId: String(r.user_id),
    username: String(r.username),
    createdAt: toIso(r.created_at),
  };
}

// ── Primary bind ───────────────────────────────────────

export async function getBindByUser(
  db: RedisStore,
  userId: string,
): Promise<UserWechatBind | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT user_id, username, bot_id, peer_id, bound_at FROM wechat_binds WHERE user_id = $1",
    [userId],
  );
  return res.rows[0] ? mapBindRow(res.rows[0]) : null;
}

export async function getBindByPeer(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<UserWechatBind | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT user_id, username, bot_id, peer_id, bound_at FROM wechat_binds WHERE bot_id = $1 AND peer_id = $2",
    [botId, peerId],
  );
  return res.rows[0] ? mapBindRow(res.rows[0]) : null;
}

/**
 * Set primary WeChat bind for a user atomically in a PostgreSQL transaction.
 * Replaces previous bind for that user and any previous owner of the target peer.
 * Also ends any connect request / p2p session for both old and new endpoints.
 */
export async function setPrimaryBind(
  db: RedisStore,
  bind: UserWechatBind,
): Promise<{ previous: UserWechatBind | null }> {
  await db.ensureMigrated();
  return db.pg.withTransaction(async (tx) => {
    const prevRes = await tx.query(
      "SELECT user_id, username, bot_id, peer_id, bound_at FROM wechat_binds WHERE user_id = $1",
      [bind.userId],
    );
    const previous = prevRes.rows[0] ? mapBindRow(prevRes.rows[0]) : null;

    const peerRes = await tx.query(
      "SELECT user_id, username, bot_id, peer_id, bound_at FROM wechat_binds WHERE bot_id = $1 AND peer_id = $2",
      [bind.botId, bind.peerId],
    );
    const other = peerRes.rows[0] ? mapBindRow(peerRes.rows[0]) : null;

    if (other && other.userId !== bind.userId) {
      await tx.query("DELETE FROM wechat_binds WHERE user_id = $1", [other.userId]);
      await endSessionsAndRequestsForPeerTx(tx, other.botId, other.peerId);
    }

    if (previous) {
      await tx.query("DELETE FROM wechat_binds WHERE user_id = $1", [previous.userId]);
      await endSessionsAndRequestsForPeerTx(tx, previous.botId, previous.peerId);
    }

    await endSessionsAndRequestsForPeerTx(tx, bind.botId, bind.peerId);

    await tx.query(
      `INSERT INTO wechat_binds (user_id, username, bot_id, peer_id, bound_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [bind.userId, bind.username, bind.botId, bind.peerId, bind.boundAt || nowIso()],
    );
    return { previous };
  });
}

export async function clearPrimaryBind(
  db: RedisStore,
  userId: string,
): Promise<UserWechatBind | null> {
  await db.ensureMigrated();
  return db.pg.withTransaction(async (tx) => {
    const res = await tx.query(
      `DELETE FROM wechat_binds
        WHERE user_id = $1
        RETURNING user_id, username, bot_id, peer_id, bound_at`,
      [userId],
    );
    if (!res.rows[0]) return null;
    const bind = mapBindRow(res.rows[0]);
    await endSessionsAndRequestsForPeerTx(tx, bind.botId, bind.peerId);
    return bind;
  });
}

// ── Reachability ───────────────────────────────────────

/** Target can receive pushes if bind exists, context_token exists, bot has credentials. */
export async function isPeerReachable(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<boolean> {
  const [token, creds] = await Promise.all([
    getContextToken(db, botId, peerId),
    getBotCredentials(db, botId),
  ]);
  return Boolean(token && creds?.botToken);
}

// ── Connect requests ───────────────────────────────────

export async function getConnectRequest(
  db: RedisStore,
  requestId: string,
): Promise<ConnectRequest | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM p2p_connect_requests WHERE id = $1 AND expires_at > $2",
    [requestId, nowIso()],
  );
  return res.rows[0] ? mapConnectRequestRow(res.rows[0]) : null;
}

export async function getOutboundRequestId(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<string | null> {
  const req = await getOutboundRequest(db, botId, peerId);
  return req?.id ?? null;
}

export async function getInboundRequestId(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<string | null> {
  const req = await getInboundRequest(db, botId, peerId);
  return req?.id ?? null;
}

export async function getOutboundRequest(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<ConnectRequest | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM p2p_connect_requests
      WHERE from_bot_id = $1 AND from_peer_id = $2 AND expires_at > $3
      ORDER BY created_at DESC
      LIMIT 1`,
    [botId, peerId, nowIso()],
  );
  return res.rows[0] ? mapConnectRequestRow(res.rows[0]) : null;
}

export async function getInboundRequest(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<ConnectRequest | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM p2p_connect_requests
      WHERE to_bot_id = $1 AND to_peer_id = $2 AND expires_at > $3
      ORDER BY created_at DESC
      LIMIT 1`,
    [botId, peerId, nowIso()],
  );
  return res.rows[0] ? mapConnectRequestRow(res.rows[0]) : null;
}

/**
 * Create a connect request atomically inside a transaction.
 * Fails if either side already has a pending request or active session.
 */
export async function createConnectRequest(
  db: RedisStore,
  from: PeerIdentity,
  to: PeerIdentity,
  ttlSec: number,
): Promise<
  | { ok: true; request: ConnectRequest }
  | { ok: false; reason: "from_busy" | "to_busy" | "race" }
> {
  await db.ensureMigrated();
  const ttl = Math.max(30, ttlSec);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();

  return db.pg.withTransaction(async (tx) => {
    const lockIds = [...new Set([from.userId, to.userId].filter(Boolean))].sort();
    if (lockIds.length) {
      await tx.query(
        "SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id ASC FOR UPDATE",
        [lockIds],
      );
    }
    // Drop expired requests/sessions for either endpoint before checking busy state.
    await tx.query("DELETE FROM p2p_connect_requests WHERE expires_at <= $1", [createdAt]);
    await tx.query("DELETE FROM p2p_sessions WHERE expires_at <= $1", [createdAt]);

    const fromBusy = await tx.query(
      `SELECT 1 FROM p2p_connect_requests
        WHERE (from_bot_id = $1 AND from_peer_id = $2)
           OR (to_bot_id = $1 AND to_peer_id = $2)
       UNION ALL
       SELECT 1 FROM p2p_sessions
        WHERE (a_bot_id = $1 AND a_peer_id = $2)
           OR (b_bot_id = $1 AND b_peer_id = $2)
       LIMIT 1`,
      [from.botId, from.peerId],
    );
    if (fromBusy.rows.length > 0) return { ok: false as const, reason: "from_busy" as const };

    const toBusy = await tx.query(
      `SELECT 1 FROM p2p_connect_requests
        WHERE (from_bot_id = $1 AND from_peer_id = $2)
           OR (to_bot_id = $1 AND to_peer_id = $2)
       UNION ALL
       SELECT 1 FROM p2p_sessions
        WHERE (a_bot_id = $1 AND a_peer_id = $2)
           OR (b_bot_id = $1 AND b_peer_id = $2)
       LIMIT 1`,
      [to.botId, to.peerId],
    );
    if (toBusy.rows.length > 0) return { ok: false as const, reason: "to_busy" as const };

    const request: ConnectRequest = {
      id: newId("creq"),
      from,
      to,
      createdAt,
    };
    await tx.query(
      `INSERT INTO p2p_connect_requests (
         id, from_bot_id, from_peer_id, from_user_id, from_username,
         to_bot_id, to_peer_id, to_user_id, to_username,
         created_at, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        request.id,
        from.botId,
        from.peerId,
        from.userId,
        from.username,
        to.botId,
        to.peerId,
        to.userId,
        to.username,
        createdAt,
        expiresAt,
      ],
    );
    return { ok: true as const, request };
  });
}

export async function deleteConnectRequest(
  db: RedisStore,
  request: ConnectRequest,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM p2p_connect_requests WHERE id = $1", [request.id]);
}

// ── Sessions ───────────────────────────────────────────

export async function getP2PSessionId(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<string | null> {
  const sess = await getP2PSessionForPeer(db, botId, peerId);
  return sess?.id ?? null;
}

export async function getP2PSession(
  db: RedisStore,
  sessionId: string,
): Promise<P2PSession | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM p2p_sessions WHERE id = $1 AND expires_at > $2",
    [sessionId, nowIso()],
  );
  return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
}

export async function getP2PSessionForPeer(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<P2PSession | null> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT * FROM p2p_sessions
      WHERE ((a_bot_id = $1 AND a_peer_id = $2)
          OR (b_bot_id = $1 AND b_peer_id = $2))
        AND expires_at > $3
      ORDER BY last_activity_at DESC
      LIMIT 1`,
    [botId, peerId, nowIso()],
  );
  return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
}

export async function createP2PSession(
  db: RedisStore,
  a: PeerIdentity,
  b: PeerIdentity,
  idleTtlSec: number,
): Promise<P2PSession> {
  await db.ensureMigrated();
  const now = new Date();
  const nowStr = now.toISOString();
  const ttl = Math.max(60, idleTtlSec);
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();
  const session: P2PSession = {
    id: newId("p2p"),
    a,
    b,
    createdAt: nowStr,
    lastActivityAt: nowStr,
  };
  await db.pg.query(
    `INSERT INTO p2p_sessions (
       id, a_bot_id, a_peer_id, a_user_id, a_username,
       b_bot_id, b_peer_id, b_user_id, b_username,
       created_at, last_activity_at, expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11)`,
    [
      session.id,
      a.botId,
      a.peerId,
      a.userId,
      a.username,
      b.botId,
      b.peerId,
      b.userId,
      b.username,
      nowStr,
      expiresAt,
    ],
  );
  return session;
}

export async function touchP2PSession(
  db: RedisStore,
  session: P2PSession,
  idleTtlSec: number,
): Promise<P2PSession> {
  await db.ensureMigrated();
  const ttl = Math.max(60, idleTtlSec);
  const now = new Date();
  const lastActivityAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();
  await db.pg.query(
    `UPDATE p2p_sessions
        SET last_activity_at = $2,
            expires_at = $3
      WHERE id = $1`,
    [session.id, lastActivityAt, expiresAt],
  );
  return {
    ...session,
    lastActivityAt,
  };
}

export async function deleteP2PSession(
  db: RedisStore,
  session: P2PSession,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query("DELETE FROM p2p_sessions WHERE id = $1", [session.id]);
}

export function otherParty(
  session: P2PSession,
  botId: string,
  peerId: string,
): PeerIdentity | null {
  if (sameEndpoint(session.a, { botId, peerId })) return session.b;
  if (sameEndpoint(session.b, { botId, peerId })) return session.a;
  return null;
}

export function selfParty(
  session: P2PSession,
  botId: string,
  peerId: string,
): PeerIdentity | null {
  if (sameEndpoint(session.a, { botId, peerId })) return session.a;
  if (sameEndpoint(session.b, { botId, peerId })) return session.b;
  return null;
}

// ── Daily request rate ─────────────────────────────────

function p2pRequestDayKey(botId: string, peerId: string, day: string): string {
  return `p2p:reqday:${botId}|${peerId}|${day}`;
}

export async function incrP2PRequestDay(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<number> {
  await db.ensureMigrated();
  const now = new Date();
  const nowStr = now.toISOString();
  const expiresAt = new Date(now.getTime() + 48 * 3600 * 1000).toISOString();
  const key = p2pRequestDayKey(botId, peerId, dayKey(now));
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

export async function getP2PRequestDayCount(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<number> {
  await db.ensureMigrated();
  const now = new Date();
  const res = await db.pg.query<{ val: string | number | bigint }>(
    "SELECT val FROM ephemeral_counters WHERE key = $1 AND expires_at > $2",
    [p2pRequestDayKey(botId, peerId, dayKey(now)), now.toISOString()],
  );
  return toNum(res.rows[0]?.val);
}

// ── Block list (userId → blocked userIds) ──────────────

/** True if either side has blocked the other. */
export async function isBlockedEitherWay(
  db: RedisStore,
  userIdA: string,
  userIdB: string,
): Promise<boolean> {
  if (!userIdA || !userIdB || userIdA === userIdB) return false;
  await db.ensureMigrated();
  const res = await db.pg.query(
    `SELECT 1 FROM user_blocks
      WHERE (blocker_user_id = $1 AND blocked_user_id = $2)
         OR (blocker_user_id = $2 AND blocked_user_id = $1)
      LIMIT 1`,
    [userIdA, userIdB],
  );
  return res.rows.length > 0;
}

export async function blockUser(
  db: RedisStore,
  blockerUserId: string,
  blockedUserId: string,
): Promise<{ ok: true } | { ok: false; reason: "self" | "already" }> {
  if (!blockerUserId || !blockedUserId || blockerUserId === blockedUserId) {
    return { ok: false, reason: "self" };
  }
  await db.ensureMigrated();
  return db.pg.withTransaction(async (tx) => {
    const ins = await tx.query(
      `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (blocker_user_id, blocked_user_id) DO NOTHING`,
      [blockerUserId, blockedUserId, nowIso()],
    );
    await endRelationsBetweenUsersTx(tx, blockerUserId, blockedUserId);
    if (ins.rowCount === 0) return { ok: false as const, reason: "already" as const };
    return { ok: true as const };
  });
}

export async function unblockUser(
  db: RedisStore,
  blockerUserId: string,
  blockedUserId: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "DELETE FROM user_blocks WHERE blocker_user_id = $1 AND blocked_user_id = $2",
    [blockerUserId, blockedUserId],
  );
  return res.rowCount > 0;
}

export async function listBlockedUserIds(
  db: RedisStore,
  userId: string,
): Promise<string[]> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ blocked_user_id: string }>(
    "SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = $1 ORDER BY created_at ASC",
    [userId],
  );
  return res.rows.map((r) => String(r.blocked_user_id));
}

/**
 * End P2P sessions / requests ONLY between userIdA and userIdB — never touch
 * either user's active chats or requests with unrelated third parties.
 */
async function endRelationsBetweenUsersTx(
  tx: SqlExecutor,
  userIdA: string,
  userIdB: string,
): Promise<void> {
  const bindsRes = await tx.query(
    "SELECT user_id, username, bot_id, peer_id, bound_at FROM wechat_binds WHERE user_id = $1 OR user_id = $2",
    [userIdA, userIdB],
  );
  const bindA = bindsRes.rows.find((r) => r.user_id === userIdA);
  const bindB = bindsRes.rows.find((r) => r.user_id === userIdB);

  await tx.query(
    `DELETE FROM p2p_sessions
      WHERE (a_user_id = $1 AND b_user_id = $2)
         OR (a_user_id = $2 AND b_user_id = $1)`,
    [userIdA, userIdB],
  );
  await tx.query(
    `DELETE FROM p2p_connect_requests
      WHERE (from_user_id = $1 AND to_user_id = $2)
         OR (from_user_id = $2 AND to_user_id = $1)`,
    [userIdA, userIdB],
  );
  if (bindA && bindB) {
    await tx.query(
      `DELETE FROM p2p_sessions
        WHERE (a_bot_id = $1 AND a_peer_id = $2 AND b_bot_id = $3 AND b_peer_id = $4)
           OR (a_bot_id = $3 AND a_peer_id = $4 AND b_bot_id = $1 AND b_peer_id = $2)`,
      [String(bindA.bot_id), String(bindA.peer_id), String(bindB.bot_id), String(bindB.peer_id)],
    );
    await tx.query(
      `DELETE FROM p2p_connect_requests
        WHERE (from_bot_id = $1 AND from_peer_id = $2 AND to_bot_id = $3 AND to_peer_id = $4)
           OR (from_bot_id = $3 AND from_peer_id = $4 AND to_bot_id = $1 AND to_peer_id = $2)`,
      [String(bindA.bot_id), String(bindA.peer_id), String(bindB.bot_id), String(bindB.peer_id)],
    );
  }
}

// ── Accept helper ──────────────────────────────────────

/**
 * Atomically consume inbound request and create session.
 */
export async function acceptConnectRequest(
  db: RedisStore,
  botId: string,
  peerId: string,
  idleTtlSec: number,
): Promise<
  | { ok: true; session: P2PSession; request: ConnectRequest }
  | { ok: false; reason: "no_request" | "not_target" | "blocked" }
> {
  await db.ensureMigrated();
  const now = new Date();
  const nowStr = now.toISOString();
  const ttl = Math.max(60, idleTtlSec);
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();

  return db.pg.withTransaction(async (tx) => {
    const reqRes = await tx.query(
      `DELETE FROM p2p_connect_requests
        WHERE id IN (
          SELECT id FROM p2p_connect_requests
           WHERE to_bot_id = $1 AND to_peer_id = $2 AND expires_at > $3
           ORDER BY created_at DESC
           LIMIT 1
        )
        RETURNING *`,
      [botId, peerId, nowStr],
    );
    if (!reqRes.rows[0]) return { ok: false as const, reason: "no_request" as const };
    const request = mapConnectRequestRow(reqRes.rows[0]);
    if (request.to.botId !== botId || request.to.peerId !== peerId) {
      return { ok: false as const, reason: "not_target" as const };
    }

    const lockIds = [...new Set([request.from.userId, request.to.userId].filter(Boolean))].sort();
    if (lockIds.length) {
      await tx.query(
        "SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id ASC FOR UPDATE",
        [lockIds],
      );
    }

    if (request.from.userId && request.to.userId && request.from.userId !== request.to.userId) {
      const blocked = await tx.query(
        `SELECT 1 FROM user_blocks
          WHERE (blocker_user_id = $1 AND blocked_user_id = $2)
             OR (blocker_user_id = $2 AND blocked_user_id = $1)
          LIMIT 1`,
        [request.from.userId, request.to.userId],
      );
      if (blocked.rows.length > 0) {
        return { ok: false as const, reason: "blocked" as const };
      }
    }

    await endSessionsAndRequestsForPeerTx(tx, request.from.botId, request.from.peerId);
    await endSessionsAndRequestsForPeerTx(tx, request.to.botId, request.to.peerId);

    const session: P2PSession = {
      id: newId("p2p"),
      a: request.from,
      b: request.to,
      createdAt: nowStr,
      lastActivityAt: nowStr,
    };
    await tx.query(
      `INSERT INTO p2p_sessions (
         id, a_bot_id, a_peer_id, a_user_id, a_username,
         b_bot_id, b_peer_id, b_user_id, b_username,
         created_at, last_activity_at, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11)`,
      [
        session.id,
        session.a.botId,
        session.a.peerId,
        session.a.userId,
        session.a.username,
        session.b.botId,
        session.b.peerId,
        session.b.userId,
        session.b.username,
        nowStr,
        expiresAt,
      ],
    );
    return { ok: true as const, session, request };
  });
}

/** Resolve bind + username for display if user still exists. */
export async function resolveBindIdentity(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<PeerIdentity | null> {
  const bind = await getBindByPeer(db, botId, peerId);
  if (!bind) return null;
  const user = await getUser(db, bind.userId);
  const username = user?.username || bind.username;
  return {
    botId: bind.botId,
    peerId: bind.peerId,
    userId: bind.userId,
    username,
  };
}
