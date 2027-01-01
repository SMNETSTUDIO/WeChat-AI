import type { RedisStore } from "./client.js";
import { newId, nowIso } from "./client.js";
import { K } from "./keys.js";
import { toIso, toIsoOrNull, toJsonVal, toNum } from "./pg-client.js";
import { getBotAccount, listPeers } from "./repos.js";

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
  recipients: BroadcastTarget[];
  stats: BroadcastStats;
  error?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  failures?: BroadcastFailure[];
  cursor?: number;
}

export interface ExpandResult {
  recipients: BroadcastTarget[];
  skippedNoToken: number;
  missingBots: string[];
}

const DEFAULT_HISTORY = 100;
const MAX_FAILURES = 20;

function emptyStats(total = 0): BroadcastStats {
  return { total, sent: 0, skipped: 0, failed: 0 };
}

function mapJobRow(r: Record<string, unknown>, includeRecipients: boolean): BroadcastJob {
  return {
    id: String(r.id),
    createdBy: String(r.created_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    status: String(r.status) as BroadcastStatus,
    text: String(r.text),
    scope: String(r.scope) as BroadcastScope,
    botIds: toJsonVal<string[]>(r.bot_ids_json, []),
    targets: toJsonVal<BroadcastTarget[]>(r.targets_json, []),
    recipients: includeRecipients ? toJsonVal<BroadcastTarget[]>(r.recipients_json, []) : [],
    stats: toJsonVal<BroadcastStats>(r.stats_json, emptyStats()),
    error: r.error != null ? String(r.error) : null,
    startedAt: toIsoOrNull(r.started_at),
    finishedAt: toIsoOrNull(r.finished_at),
    failures: toJsonVal<BroadcastFailure[]>(r.failures_json, []),
    cursor: toNum(r.cursor_idx, 0),
  };
}

export async function expandBroadcastRecipients(
  db: RedisStore,
  input: {
    scope: BroadcastScope;
    botIds?: string[];
    targets?: BroadcastTarget[];
  },
): Promise<ExpandResult> {
  await db.ensureMigrated();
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
    if (!pairs.length) return { recipients, skippedNoToken, missingBots };
    const botIds = pairs.map((p) => p.botId);
    const peerIds = pairs.map((p) => p.peerId);
    const res = await db.pg.query<{ bot_account_id: string; peer_id: string; context_token: string }>(
      `SELECT t.bot_account_id, t.peer_id, t.context_token
         FROM peer_context_tokens t
         JOIN UNNEST($1::text[], $2::text[]) AS p(bot_id, peer_id)
           ON t.bot_account_id = p.bot_id AND t.peer_id = p.peer_id`,
      [botIds, peerIds],
    );
    const present = new Set(
      res.rows
        .filter((r) => String(r.context_token || "").trim())
        .map((r) => `${r.bot_account_id}|${r.peer_id}`),
    );
    for (const p of pairs) {
      if (present.has(`${p.botId}|${p.peerId}`)) recipients.push(p);
      else skippedNoToken++;
    }
    return { recipients, skippedNoToken, missingBots };
  }

  let botIds: string[];
  if (input.scope === "all_bots") {
    const res = await db.pg.query<{ id: string }>("SELECT id FROM bot_accounts");
    botIds = res.rows.map((r) => String(r.id));
  } else {
    const requested = [
      ...new Set((input.botIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ];
    if (!requested.length) return { recipients, skippedNoToken, missingBots };
    const res = await db.pg.query<{ id: string }>(
      "SELECT id FROM bot_accounts WHERE id = ANY($1::text[])",
      [requested],
    );
    const found = new Set(res.rows.map((r) => String(r.id)));
    botIds = [];
    for (const id of requested) {
      if (found.has(id)) botIds.push(id);
      else missingBots.push(id);
    }
  }

  if (!botIds.length) {
    return { recipients, skippedNoToken, missingBots };
  }

  const res = await db.pg.query<{
    bot_account_id: string;
    peer_id: string;
    context_token: string | null;
  }>(
    `SELECT p.bot_account_id, p.peer_id, c.context_token
       FROM peers p
       LEFT JOIN peer_context_tokens c
         ON c.bot_account_id = p.bot_account_id AND c.peer_id = p.peer_id
      WHERE p.bot_account_id = ANY($1::text[])`,
    [botIds],
  );
  for (const r of res.rows) {
    if (!r.context_token || !String(r.context_token).trim()) {
      skippedNoToken++;
      continue;
    }
    recipients.push({
      botId: String(r.bot_account_id),
      peerId: String(r.peer_id),
    });
  }

  return { recipients, skippedNoToken, missingBots };
}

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
  await db.ensureMigrated();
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
    recipients: expanded.recipients,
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
  await db.pg.withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO broadcast_jobs
         (id, created_by, created_at, updated_at, status, text, scope, bot_ids_json, targets_json, recipients_json, stats_json, failures_json, cursor_idx, error, started_at, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16)`,
      [
        job.id,
        job.createdBy,
        job.createdAt,
        job.updatedAt,
        job.status,
        job.text,
        job.scope,
        JSON.stringify(job.botIds),
        JSON.stringify(job.targets),
        JSON.stringify(job.recipients),
        JSON.stringify(job.stats),
        JSON.stringify(job.failures ?? []),
        job.cursor ?? 0,
        job.error ?? null,
        job.startedAt ?? null,
        job.finishedAt ?? null,
      ],
    );
    await tx.query(
      `DELETE FROM broadcast_jobs
        WHERE id IN (
          SELECT id FROM broadcast_jobs
           WHERE status NOT IN ('pending','running')
           ORDER BY created_at DESC
           OFFSET $1
        )`,
      [history],
    );
  });
  return job;
}

export async function getBroadcastJob(
  db: RedisStore,
  id: string,
  includeRecipients = true,
): Promise<BroadcastJob | null> {
  await db.ensureMigrated();
  const cols = includeRecipients
    ? "*"
    : "id, created_by, created_at, updated_at, status, text, scope, bot_ids_json, targets_json, stats_json, failures_json, cursor_idx, error, started_at, finished_at";
  const res = await db.pg.query(
    `SELECT ${cols} FROM broadcast_jobs WHERE id = $1`,
    [id],
  );
  return res.rows[0] ? mapJobRow(res.rows[0], includeRecipients) : null;
}

export async function saveBroadcastJob(
  db: RedisStore,
  job: BroadcastJob,
): Promise<void> {
  await db.ensureMigrated();
  job.updatedAt = nowIso();
  const res = await db.pg.query(
    `UPDATE broadcast_jobs
        SET updated_at = $2,
            status = $3,
            stats_json = $4::jsonb,
            failures_json = $5::jsonb,
            cursor_idx = $6,
            error = $7,
            started_at = $8,
            finished_at = $9
      WHERE id = $1
        AND ($3::text <> 'running' OR status IN ('pending', 'running'))`,
    [
      job.id,
      job.updatedAt,
      job.status,
      JSON.stringify(job.stats),
      JSON.stringify(job.failures ?? []),
      job.cursor ?? 0,
      job.error ?? null,
      job.startedAt ?? null,
      job.finishedAt ?? null,
    ],
  );
  if (job.status === "running" && res.rowCount === 0) {
    const latest = await getBroadcastJob(db, job.id, false);
    if (latest) job.status = latest.status;
  }
}

export async function listBroadcastJobs(
  db: RedisStore,
  limit = 50,
): Promise<BroadcastJob[]> {
  await db.ensureMigrated();
  const n = Math.max(1, Math.min(200, limit));
  const res = await db.pg.query(
    `SELECT id, created_by, created_at, updated_at, status, text, scope, bot_ids_json, targets_json, stats_json, failures_json, cursor_idx, error, started_at, finished_at
       FROM broadcast_jobs
      ORDER BY created_at DESC
      LIMIT $1`,
    [n],
  );
  return res.rows.map((r) => mapJobRow(r, false));
}

export async function findNextPendingBroadcast(
  db: RedisStore,
): Promise<BroadcastJob | null> {
  await db.ensureMigrated();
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
  const res = await db.pg.query(
    `SELECT * FROM broadcast_jobs
      WHERE status IN ('running', 'pending')
      ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, created_at ASC
      LIMIT 1`,
  );
  return res.rows[0] ? mapJobRow(res.rows[0], true) : null;
}

export async function hasRunningBroadcast(db: RedisStore): Promise<boolean> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT 1 FROM broadcast_jobs WHERE status = 'running' LIMIT 1",
  );
  return res.rowCount > 0;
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
  await db.ensureMigrated();
  const now = nowIso();
  const res = await db.pg.query(
    `UPDATE broadcast_jobs
        SET status = 'cancelled',
            finished_at = $2,
            updated_at = $2
      WHERE id = $1
        AND status IN ('pending', 'running')
      RETURNING id, created_by, created_at, updated_at, status, text, scope, bot_ids_json, targets_json, stats_json, failures_json, cursor_idx, error, started_at, finished_at`,
    [jobId, now],
  );
  if (!res.rows[0]) {
    const existing = await getBroadcastJob(db, jobId, false);
    if (!existing) return null;
    throw new Error(`cannot cancel job in status ${existing.status}`);
  }
  const job = mapJobRow(res.rows[0], false);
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
  await db.ensureMigrated();
  const bot = await getBotAccount(db, botId);
  if (!bot) return [];
  const peers = await listPeers(db, botId);
  if (!peers.length) return [];
  const res = await db.pg.query<{ peer_id: string; context_token: string }>(
    "SELECT peer_id, context_token FROM peer_context_tokens WHERE bot_account_id = $1",
    [botId],
  );
  const tokSet = new Set(
    res.rows
      .filter((r) => String(r.context_token || "").trim())
      .map((r) => String(r.peer_id)),
  );
  return peers.map((p) => ({
    peerId: p.peer_id,
    displayName: p.display_name,
    approved: Boolean(p.approved),
    hasContextToken: tokSet.has(p.peer_id),
    lastActivityAt: p.last_activity_at ?? null,
  }));
}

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
