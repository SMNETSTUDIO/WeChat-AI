import type { RedisStore } from "./client.js";
import { newId, nowIso } from "./client.js";
import { K } from "./keys.js";
import {
  getBotAccount,
  listPeers,
  listPeersForBots,
} from "./repos.js";

export type BroadcastScope = "all_bots" | "bots" | "targets";

export type BroadcastStatus =
  | "pending"
  | "running"
  | "completed"
  | "cancelled"
  | "failed";

export interface BroadcastTarget {
  botId: string;
  peerId: string;
}

export interface BroadcastStats {
  total: number;
  sent: number;
  skipped: number;
  failed: number;
}

export interface BroadcastFailure {
  botId: string;
  peerId: string;
  error: string;
}

export interface BroadcastJob {
  id: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  status: BroadcastStatus;
  text: string;
  scope: BroadcastScope;
  botIds: string[];
  targets: BroadcastTarget[];
  /** Snapshot of deliverable (bot, peer) pairs at create time */
  recipients: BroadcastTarget[];
  stats: BroadcastStats;
  error?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  failures?: BroadcastFailure[];
  /** Cursor into recipients for resume after crash (optional) */
  cursor?: number;
}

export interface ExpandResult {
  recipients: BroadcastTarget[];
  /** Peers considered but missing context_token (not enqueued) */
  skippedNoToken: number;
  /** Requested bots that do not exist */
  missingBots: string[];
}

const DEFAULT_HISTORY = 100;
const MAX_FAILURES = 20;

function emptyStats(total = 0): BroadcastStats {
  return { total, sent: 0, skipped: 0, failed: 0 };
}

/**
 * Expand a broadcast request into (botId, peerId) pairs that currently have
 * a context_token. Does not filter by approved — only token reachability.
 */
export async function expandBroadcastRecipients(
  db: RedisStore,
  input: {
    scope: BroadcastScope;
    botIds?: string[];
    targets?: BroadcastTarget[];
  },
): Promise<ExpandResult> {
  const missingBots: string[] = [];
  let skippedNoToken = 0;
  const recipients: BroadcastTarget[] = [];

  if (input.scope === "targets") {
    const raw = (input.targets ?? []).filter(
      (t) => t?.botId?.trim() && t?.peerId?.trim(),
    );
    const seen = new Set<string>();
    const pairs: BroadcastTarget[] = [];
    for (const t of raw) {
      const botId = t.botId.trim();
      const peerId = t.peerId.trim();
      const key = `${botId}|${peerId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ botId, peerId });
    }
    const toks = await db.mgetStrings(
      pairs.map((t) => K.contextToken(t.botId, t.peerId)),
    );
    pairs.forEach((t, i) => {
      if (!toks[i]) {
        skippedNoToken++;
        return;
      }
      recipients.push(t);
    });
    return { recipients, skippedNoToken, missingBots };
  }

  let botIds: string[];
  if (input.scope === "all_bots") {
    botIds = (await db.redis.smembers(K.botsAll)) as string[];
  } else {
    const requested = [
      ...new Set((input.botIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ];
    const flags = requested.length
      ? await db.existsMany(requested.map((id) => K.bot(id)))
      : [];
    botIds = [];
    for (let i = 0; i < requested.length; i++) {
      if (flags[i]) botIds.push(requested[i]!);
      else missingBots.push(requested[i]!);
    }
  }

  if (!botIds.length) {
    return { recipients, skippedNoToken, missingBots };
  }

  const peers = await listPeersForBots(db, botIds);
  if (!peers.length) {
    return { recipients, skippedNoToken, missingBots };
  }

  const ctxKeys = peers.map((p) =>
    K.contextToken(p.bot_account_id, p.peer_id),
  );
  const tokens = await db.mgetStrings(ctxKeys);
  for (let i = 0; i < peers.length; i++) {
    const p = peers[i]!;
    const tok = tokens[i];
    if (!tok?.trim()) {
      skippedNoToken++;
      continue;
    }
    recipients.push({ botId: p.bot_account_id, peerId: p.peer_id });
  }

  return { recipients, skippedNoToken, missingBots };
}

const BROADCAST_TTL_SEC = 30 * 24 * 3600;

export async function createBroadcastJob(
  db: RedisStore,
  input: {
    createdBy: string;
    text: string;
    scope: BroadcastScope;
    botIds?: string[];
    targets?: BroadcastTarget[];
    historyLimit?: number;
  },
): Promise<BroadcastJob> {
  const text = input.text.trim();
  if (!text) throw new Error("text required");

  const expanded = await expandBroadcastRecipients(db, {
    scope: input.scope,
    botIds: input.botIds,
    targets: input.targets,
  });

  if (input.scope === "bots" && expanded.missingBots.length) {
    throw new Error(`bots not found: ${expanded.missingBots.join(", ")}`);
  }

  const now = nowIso();
  const job: BroadcastJob = {
    id: newId("bc"),
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
    status: "pending",
    text,
    scope: input.scope,
    botIds:
      input.scope === "bots"
        ? [...new Set((input.botIds ?? []).map((x) => x.trim()).filter(Boolean))]
        : [],
    targets:
      input.scope === "targets"
        ? (input.targets ?? [])
            .filter((t) => t?.botId?.trim() && t?.peerId?.trim())
            .map((t) => ({
              botId: t.botId.trim(),
              peerId: t.peerId.trim(),
            }))
        : [],
    // Stored separately in K.broadcastRecipients(id) so listing/polling jobs stays tiny.
    recipients: [],
    stats: emptyStats(expanded.recipients.length),
    error: null,
    startedAt: null,
    finishedAt: null,
    failures: [],
    cursor: 0,
  };

  if (input.scope === "targets" && expanded.skippedNoToken > 0) {
    job.stats.skipped = expanded.skippedNoToken;
    job.stats.total = expanded.recipients.length + expanded.skippedNoToken;
  }

  const history = Math.max(10, input.historyLimit ?? DEFAULT_HISTORY);
  await Promise.all([
    db.setJson(K.broadcast(job.id), job, BROADCAST_TTL_SEC),
    db.setJson(
      K.broadcastRecipients(job.id),
      expanded.recipients,
      BROADCAST_TTL_SEC,
    ),
  ]);
  const pipe = db.redis.pipeline();
  pipe.lpush(K.broadcastsAll, job.id);
  pipe.rpush(K.broadcastsPending, job.id);
  await pipe.exec();

  // Delete evicted historical jobs instead of leaving them orphaned in Redis.
  const len = await db.redis.llen(K.broadcastsAll);
  if (len > history) {
    const evicted = (await db.redis.lrange(
      K.broadcastsAll,
      history,
      -1,
    )) as string[];
    await db.redis.ltrim(K.broadcastsAll, 0, history - 1);
    if (evicted.length) {
      await db.del(
        ...evicted.flatMap((id) => [
          K.broadcast(id),
          K.broadcastRecipients(id),
        ]),
      );
    }
  }
  return { ...job, recipients: expanded.recipients };
}

export async function getBroadcastJob(
  db: RedisStore,
  id: string,
  includeRecipients = true,
): Promise<BroadcastJob | null> {
  const job = await db.getJson<BroadcastJob>(K.broadcast(id));
  if (!job) return null;
  if (includeRecipients && (!job.recipients || job.recipients.length === 0)) {
    const recs = await db.getJson<BroadcastTarget[]>(K.broadcastRecipients(id));
    if (Array.isArray(recs)) job.recipients = recs;
  }
  return job;
}

export async function saveBroadcastJob(
  db: RedisStore,
  job: BroadcastJob,
): Promise<void> {
  job.updatedAt = nowIso();
  const hasSeparateRecs =
    Array.isArray(job.recipients) && job.recipients.length > 0;
  const metaToSave = hasSeparateRecs ? { ...job, recipients: [] } : job;
  await db.setJson(K.broadcast(job.id), metaToSave, BROADCAST_TTL_SEC);
  if (job.status !== "pending") {
    await db.redis.lrem(K.broadcastsPending, 0, job.id);
  }
}

export async function listBroadcastJobs(
  db: RedisStore,
  limit = 50,
): Promise<BroadcastJob[]> {
  const n = Math.max(1, Math.min(200, limit));
  const ids = (await db.redis.lrange(K.broadcastsAll, 0, n - 1)) as string[];
  if (!ids.length) return [];
  const rows = await db.mgetJson<BroadcastJob>(
    ids.map((id) => K.broadcast(id)),
  );
  return rows.filter((j): j is BroadcastJob => Boolean(j));
}

/**
 * Lightweight poll: only reads active pointer + pending queue (2 tiny commands when idle),
 * never downloading 100 historical recipient snapshots every 2s.
 */
export async function findNextPendingBroadcast(
  db: RedisStore,
): Promise<BroadcastJob | null> {
  const activeId = (await db.redis.get(K.broadcastActive)) as string | null;
  if (activeId) {
    const active = await getBroadcastJob(db, activeId, true);
    if (
      active &&
      (active.status === "running" || active.status === "pending") &&
      (active.cursor ?? 0) < (active.recipients?.length ?? 0)
    ) {
      return active;
    }
    if (!active || active.status !== "running") {
      await db.del(K.broadcastActive);
    }
  }

  for (let i = 0; i < 10; i++) {
    const nextId = (await db.redis.lindex(
      K.broadcastsPending,
      0,
    )) as string | null;
    if (!nextId) return null;
    const job = await getBroadcastJob(db, nextId, true);
    if (!job || job.status !== "pending") {
      await db.redis.lrem(K.broadcastsPending, 0, nextId);
      continue;
    }
    return job;
  }
  return null;
}

export async function hasRunningBroadcast(db: RedisStore): Promise<boolean> {
  const activeId = (await db.redis.get(K.broadcastActive)) as string | null;
  if (!activeId) return false;
  const active = await db.getJson<BroadcastJob>(K.broadcast(activeId));
  return active?.status === "running";
}

export async function tryAcquireBroadcastLock(
  db: RedisStore,
  jobId: string,
  workerId: string,
  ttlSec = 60,
): Promise<boolean> {
  const ok = await db.redis.set(
    K.broadcastLock(jobId),
    workerId,
    "EX",
    Math.max(15, ttlSec),
    "NX",
  );
  return ok === "OK";
}

export async function renewBroadcastLock(
  db: RedisStore,
  jobId: string,
  workerId: string,
  ttlSec = 60,
): Promise<boolean> {
  const { atomicRenewLock } = await import("./lua.js");
  return atomicRenewLock(
    db,
    K.broadcastLock(jobId),
    workerId,
    Math.max(15, ttlSec),
  );
}

export async function releaseBroadcastLock(
  db: RedisStore,
  jobId: string,
  workerId?: string,
): Promise<void> {
  if (workerId) {
    const { atomicReleaseLock } = await import("./lua.js");
    await atomicReleaseLock(db, K.broadcastLock(jobId), workerId);
    return;
  }
  await db.del(K.broadcastLock(jobId));
}

export async function setBroadcastActive(
  db: RedisStore,
  jobId: string | null,
): Promise<void> {
  if (!jobId) {
    await db.del(K.broadcastActive);
    return;
  }
  await db.redis.set(K.broadcastActive, jobId);
}

export async function cancelBroadcastJob(
  db: RedisStore,
  jobId: string,
): Promise<BroadcastJob | null> {
  const job = await getBroadcastJob(db, jobId, false);
  if (!job) return null;
  if (job.status !== "pending" && job.status !== "running") {
    throw new Error(`cannot cancel job in status ${job.status}`);
  }
  job.status = "cancelled";
  job.finishedAt = nowIso();
  await saveBroadcastJob(db, job);
  const active = await db.redis.get(K.broadcastActive);
  if (active === jobId) {
    await setBroadcastActive(db, null);
  }
  return job;
}

export function pushBroadcastFailure(
  job: BroadcastJob,
  fail: BroadcastFailure,
): void {
  const list = job.failures ?? [];
  list.push(fail);
  if (list.length > MAX_FAILURES) {
    job.failures = list.slice(list.length - MAX_FAILURES);
  } else {
    job.failures = list;
  }
}

/** Peers for a bot with hasContextToken flag (admin send-targets UI). */
export async function listBotSendTargets(
  db: RedisStore,
  botId: string,
): Promise<
  Array<{
    peerId: string;
    displayName: string | null;
    approved: boolean;
    hasContextToken: boolean;
    lastActivityAt: string | null;
  }>
> {
  const bot = await getBotAccount(db, botId);
  if (!bot) return [];
  const peers = await listPeers(db, botId);
  if (!peers.length) return [];
  const tokens = await db.mgetStrings(
    peers.map((p) => K.contextToken(botId, p.peer_id)),
  );
  return peers.map((p, i) => ({
    peerId: p.peer_id,
    displayName: p.display_name,
    approved: Boolean(p.approved),
    hasContextToken: Boolean(tokens[i]?.trim()),
    lastActivityAt: p.last_activity_at ?? null,
  }));
}

/** Public preview for UI before create (does not write). */
export async function previewBroadcast(
  db: RedisStore,
  input: {
    scope: BroadcastScope;
    botIds?: string[];
    targets?: BroadcastTarget[];
  },
): Promise<{
  deliverable: number;
  skippedNoToken: number;
  missingBots: string[];
}> {
  const r = await expandBroadcastRecipients(db, input);
  return {
    deliverable: r.recipients.length,
    skippedNoToken: r.skippedNoToken,
    missingBots: r.missingBots,
  };
}
