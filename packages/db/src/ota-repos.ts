import { createHash, createPublicKey, sign, verify } from "node:crypto";
import type { RedisStore } from "./client.js";
import { nowIso } from "./client.js";
import {
  isAllowedOtaPath,
  isValidReleaseVersion,
  normalizeOtaPath,
  pathRequiresInstall,
} from "./ota-paths.js";
import { toBuf, toIso, toJsonVal } from "./pg-client.js";

/** Kept exported for callers; PostgreSQL stores whole blobs natively in BYTEA. */
export const OTA_BLOB_CHUNK_BYTES = 384 * 1024;

/** Keep last N release versions in index. */
export const OTA_RELEASE_HISTORY = 20;

/** Update job / status TTL (seconds). */
export const OTA_JOB_TTL_SEC = 30 * 60;

const SHA256_RE = /^[a-f0-9]{64}$/;
const CURRENT_CACHE_KEY = "ota:current";

export interface ReleaseFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface ReleaseMeta {
  version: string;
  createdAt: string;
  createdBy?: string | null;
  files: ReleaseFileEntry[];
  requiresInstall: boolean;
  totalBytes: number;
  packSha256: string;
  fileCount: number;
  signature?: string;
}

export interface ReleaseBlobMeta {
  sha256: string;
  size: number;
  chunks: number;
}

export type NodeUpdatePhase =
  | "pending"
  | "downloading"
  | "applying"
  | "installing"
  | "restarting"
  | "failed"
  | "done";

export interface NodeUpdateJob {
  version: string;
  requestedAt: string;
  requestedBy?: string | null;
  requestedByUsername?: string | null;
  force?: boolean;
}

export interface NodeUpdateStatus {
  workerId: string;
  version: string;
  phase: NodeUpdatePhase;
  error?: string | null;
  startedAt: string;
  updatedAt: string;
  progress?: {
    done: number;
    total: number;
    bytesDone?: number;
    bytesTotal?: number;
  };
  changedFiles?: number;
  message?: string | null;
}

export function computePackSha256(files: ReleaseFileEntry[]): string {
  const lines = [...files]
    .map((f) => `${f.path}:${f.sha256}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(lines, "utf8").digest("hex");
}

export function computeReleaseSigningPayload(meta: ReleaseMeta): Buffer {
  const fileLines = [...meta.files]
    .map((f) => `${f.path}:${f.sha256}:${f.size}`)
    .sort()
    .join("\n");
  return Buffer.from(
    [
      `version:${meta.version}`,
      `createdAt:${meta.createdAt}`,
      `requiresInstall:${meta.requiresInstall ? "1" : "0"}`,
      `packSha256:${meta.packSha256}`,
      fileLines,
    ].join("\n"),
    "utf8",
  );
}

export function signReleaseMeta(meta: ReleaseMeta, privateKeyPem: string): string {
  return sign(null, computeReleaseSigningPayload(meta), privateKeyPem).toString("base64url");
}

export function verifyReleaseMetaSignature(
  meta: ReleaseMeta,
  publicKeyRaw: string,
): boolean {
  const sigB64 = (meta.signature || "").trim();
  const raw = (publicKeyRaw || "").trim();
  if (!sigB64 || !raw) return false;
  try {
    const key = raw.includes("BEGIN PUBLIC KEY")
      ? createPublicKey(raw)
      : createPublicKey({
          key: Buffer.from(raw, "base64url"),
          format: "der",
          type: "spki",
        });
    return verify(
      null,
      computeReleaseSigningPayload(meta),
      key,
      Buffer.from(sigB64, "base64url"),
    );
  } catch {
    return false;
  }
}

export function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function assertSha256(raw: string): string {
  const h = (raw || "").trim().toLowerCase();
  if (!SHA256_RE.test(h)) throw new Error("invalid_sha256");
  return h;
}

export function buildReleaseMeta(input: {
  version: string;
  files: ReleaseFileEntry[];
  createdBy?: string | null;
  createdAt?: string;
  signature?: string;
}): ReleaseMeta {
  const version = input.version.trim();
  if (!isValidReleaseVersion(version)) {
    throw new Error("invalid_version");
  }
  const files: ReleaseFileEntry[] = [];
  for (const f of input.files) {
    const p = normalizeOtaPath(f.path);
    if (!p || !isAllowedOtaPath(p)) {
      throw new Error(`path_not_allowed:${f.path}`);
    }
    if (!SHA256_RE.test(f.sha256.toLowerCase())) {
      throw new Error(`invalid_sha256:${f.path}`);
    }
    if (!Number.isFinite(f.size) || f.size < 0) {
      throw new Error(`invalid_size:${f.path}`);
    }
    files.push({
      path: p,
      sha256: f.sha256.toLowerCase(),
      size: Math.floor(f.size),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  for (let i = 1; i < files.length; i++) {
    if (files[i]!.path === files[i - 1]!.path) {
      throw new Error(`duplicate_path:${files[i]!.path}`);
    }
  }
  const requiresInstall = files.some((f) => pathRequiresInstall(f.path));
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  return {
    version,
    createdAt: input.createdAt ?? nowIso(),
    createdBy: input.createdBy ?? null,
    files,
    requiresInstall,
    totalBytes,
    packSha256: computePackSha256(files),
    fileCount: files.length,
    ...(input.signature ? { signature: input.signature } : {}),
  };
}

export async function getCurrentRelease(
  db: RedisStore,
): Promise<ReleaseMeta | null> {
  await db.ensureMigrated();
  return db.cache.getOrLoad<ReleaseMeta | null>(
    CURRENT_CACHE_KEY,
    30,
    async () => {
      const res = await db.pg.query<{ meta_json: unknown }>(
        "SELECT meta_json FROM ota_releases WHERE is_current = TRUE ORDER BY created_at DESC LIMIT 1",
      );
      return res.rows[0] ? toJsonVal<ReleaseMeta | null>(res.rows[0].meta_json, null) : null;
    },
  );
}

export async function getReleaseMeta(
  db: RedisStore,
  version: string,
): Promise<ReleaseMeta | null> {
  await db.ensureMigrated();
  const v = version.trim();
  if (!v || !isValidReleaseVersion(v)) return null;
  const res = await db.pg.query<{ meta_json: unknown }>(
    "SELECT meta_json FROM ota_releases WHERE version = $1",
    [v],
  );
  return res.rows[0] ? toJsonVal<ReleaseMeta | null>(res.rows[0].meta_json, null) : null;
}

export async function listReleaseVersions(
  db: RedisStore,
  limit = 20,
): Promise<Array<{ version: string; createdAt: string }>> {
  await db.ensureMigrated();
  const lim = Math.max(1, Math.min(100, limit));
  const res = await db.pg.query<{ version: string; created_at: unknown }>(
    "SELECT version, created_at FROM ota_releases ORDER BY created_at DESC LIMIT $1",
    [lim],
  );
  return res.rows.map((r) => ({
    version: String(r.version),
    createdAt: toIso(r.created_at),
  }));
}

export async function blobExists(
  db: RedisStore,
  sha256: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const h = (sha256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(h)) return false;
  const res = await db.pg.query("SELECT 1 FROM ota_blobs WHERE sha256 = $1", [h]);
  return res.rowCount > 0;
}

export async function putBlobChunks(
  db: RedisStore,
  sha256: string,
  data: Buffer,
): Promise<ReleaseBlobMeta> {
  await db.ensureMigrated();
  const hash = assertSha256(sha256);
  if (sha256Buffer(data) !== hash) {
    throw new Error("blob_sha256_mismatch");
  }
  await db.pg.query(
    `INSERT INTO ota_blobs (sha256, size_bytes, data, created_at)
     VALUES ($1,$2,$3,NOW())
     ON CONFLICT (sha256) DO NOTHING`,
    [hash, data.length, data],
  );
  return {
    sha256: hash,
    size: data.length,
    chunks: 1,
  };
}

export async function getBlob(
  db: RedisStore,
  sha256: string,
): Promise<Buffer | null> {
  await db.ensureMigrated();
  const hash = (sha256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(hash)) return null;
  const res = await db.pg.query<{ data: unknown; size_bytes: unknown }>(
    "SELECT data, size_bytes FROM ota_blobs WHERE sha256 = $1",
    [hash],
  );
  if (!res.rows[0]) return null;
  const buf = toBuf(res.rows[0].data);
  if (sha256Buffer(buf) !== hash) return null;
  return buf;
}

export async function publishRelease(
  db: RedisStore,
  meta: ReleaseMeta,
  opts?: { setCurrent?: boolean },
): Promise<void> {
  await db.ensureMigrated();
  if (!isValidReleaseVersion(meta.version)) {
    throw new Error("invalid_version");
  }
  for (const f of meta.files) {
    const p = normalizeOtaPath(f.path);
    if (!p || p !== f.path || !isAllowedOtaPath(p)) {
      throw new Error(`path_not_allowed:${f.path}`);
    }
    assertSha256(f.sha256);
  }
  const expectedPack = computePackSha256(meta.files);
  if ((meta.packSha256 || "").toLowerCase() !== expectedPack) {
    throw new Error("pack_sha256_mismatch");
  }
  const setCurrent = opts?.setCurrent !== false;
  const hashes = [...new Set(meta.files.map((f) => assertSha256(f.sha256)))];

  await db.pg.withTransaction(async (tx) => {
    if (hashes.length) {
      const res = await tx.query<{ sha256: string }>(
        "SELECT sha256 FROM ota_blobs WHERE sha256 = ANY($1::text[])",
        [hashes],
      );
      const present = new Set(res.rows.map((r) => String(r.sha256)));
      const missing = meta.files
        .filter((f) => !present.has(f.sha256.toLowerCase()))
        .slice(0, 10)
        .map((f) => f.path);
      if (missing.length) {
        throw new Error(`missing_blobs:${missing.join(",")}`);
      }
    }
    if (setCurrent) {
      await tx.query("UPDATE ota_releases SET is_current = FALSE WHERE is_current = TRUE");
    }
    await tx.query(
      `INSERT INTO ota_releases (version, is_current, meta_json, created_at)
       VALUES ($1,$2,$3::jsonb,$4)
       ON CONFLICT (version) DO UPDATE
         SET is_current = CASE WHEN $2 THEN TRUE ELSE ota_releases.is_current END,
             meta_json = EXCLUDED.meta_json,
             created_at = EXCLUDED.created_at`,
      [meta.version, setCurrent, JSON.stringify(meta), meta.createdAt],
    );

    const allRes = await tx.query<{ version: string; meta_json: unknown }>(
      "SELECT version, meta_json FROM ota_releases ORDER BY created_at DESC",
    );
    if (allRes.rows.length > OTA_RELEASE_HISTORY) {
      const kept = allRes.rows.slice(0, OTA_RELEASE_HISTORY);
      const evicted = allRes.rows.slice(OTA_RELEASE_HISTORY);
      const keptHashes = new Set<string>();
      for (const row of kept) {
        const m = toJsonVal<ReleaseMeta | null>(row.meta_json, null);
        if (!m) continue;
        for (const f of m.files) keptHashes.add(f.sha256.toLowerCase());
      }
      const evictedVersions = evicted.map((r) => String(r.version));
      await tx.query("DELETE FROM ota_releases WHERE version = ANY($1::text[])", [
        evictedVersions,
      ]);
      const orphanHashes: string[] = [];
      for (const row of evicted) {
        const m = toJsonVal<ReleaseMeta | null>(row.meta_json, null);
        if (!m) continue;
        for (const f of m.files) {
          const h = f.sha256.toLowerCase();
          if (!keptHashes.has(h) && SHA256_RE.test(h)) orphanHashes.push(h);
        }
      }
      if (orphanHashes.length) {
        await tx.query("DELETE FROM ota_blobs WHERE sha256 = ANY($1::text[])", [
          [...new Set(orphanHashes)],
        ]);
      }
    }
  });
  await db.cache.del(CURRENT_CACHE_KEY);
}

export async function setCurrentRelease(
  db: RedisStore,
  version: string,
): Promise<ReleaseMeta> {
  await db.ensureMigrated();
  const meta = await getReleaseMeta(db, version);
  if (!meta) throw new Error("release_not_found");
  await db.pg.withTransaction(async (tx) => {
    await tx.query("UPDATE ota_releases SET is_current = FALSE WHERE is_current = TRUE");
    await tx.query("UPDATE ota_releases SET is_current = TRUE WHERE version = $1", [
      version.trim(),
    ]);
  });
  await db.cache.del(CURRENT_CACHE_KEY);
  return meta;
}

export async function getWorkerUpdateJob(
  db: RedisStore,
  workerId: string,
): Promise<NodeUpdateJob | null> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ job_json: unknown }>(
    "SELECT job_json FROM ota_worker_jobs WHERE worker_id = $1 AND job_json IS NOT NULL AND job_expires_at > $2",
    [workerId, nowIso()],
  );
  return res.rows[0] ? toJsonVal<NodeUpdateJob | null>(res.rows[0].job_json, null) : null;
}

export async function getWorkerUpdateStatus(
  db: RedisStore,
  workerId: string,
): Promise<NodeUpdateStatus | null> {
  await db.ensureMigrated();
  const res = await db.pg.query<{ status_json: unknown }>(
    "SELECT status_json FROM ota_worker_jobs WHERE worker_id = $1 AND status_json IS NOT NULL AND status_expires_at > $2",
    [workerId, nowIso()],
  );
  return res.rows[0]
    ? toJsonVal<NodeUpdateStatus | null>(res.rows[0].status_json, null)
    : null;
}

export async function getWorkerUpdateStatuses(
  db: RedisStore,
  workerIds: string[],
): Promise<Map<string, NodeUpdateStatus>> {
  const map = new Map<string, NodeUpdateStatus>();
  if (!workerIds.length) return map;
  await db.ensureMigrated();
  const res = await db.pg.query<{ worker_id: string; status_json: unknown }>(
    "SELECT worker_id, status_json FROM ota_worker_jobs WHERE worker_id = ANY($1::text[]) AND status_json IS NOT NULL AND status_expires_at > $2",
    [workerIds, nowIso()],
  );
  for (const row of res.rows) {
    const status = toJsonVal<NodeUpdateStatus | null>(row.status_json, null);
    if (status) map.set(String(row.worker_id), status);
  }
  return map;
}

export async function enqueueWorkerUpdate(
  db: RedisStore,
  workerId: string,
  job: NodeUpdateJob,
): Promise<NodeUpdateStatus> {
  await db.ensureMigrated();
  const id = workerId.trim();
  if (!id) throw new Error("workerId required");
  if (!isValidReleaseVersion(job.version)) throw new Error("invalid_version");
  const meta = await getReleaseMeta(db, job.version);
  if (!meta) {
    const cur = await getCurrentRelease(db);
    if (!cur || cur.version !== job.version) {
      throw new Error("release_not_found");
    }
  }
  const now = nowIso();
  const exp = new Date(Date.now() + OTA_JOB_TTL_SEC * 1000).toISOString();
  const status: NodeUpdateStatus = {
    workerId: id,
    version: job.version,
    phase: "pending",
    error: null,
    startedAt: now,
    updatedAt: now,
    progress: { done: 0, total: 0 },
    message: "queued",
  };
  await db.pg.query(
    `INSERT INTO ota_worker_jobs (worker_id, job_json, status_json, job_expires_at, status_expires_at, updated_at)
     VALUES ($1,$2::jsonb,$3::jsonb,$4,$4,NOW())
     ON CONFLICT (worker_id) DO UPDATE
       SET job_json = EXCLUDED.job_json,
           status_json = EXCLUDED.status_json,
           job_expires_at = EXCLUDED.job_expires_at,
           status_expires_at = EXCLUDED.status_expires_at,
           updated_at = NOW()`,
    [id, JSON.stringify(job), JSON.stringify(status), exp],
  );
  return status;
}

export async function setWorkerUpdateStatus(
  db: RedisStore,
  status: NodeUpdateStatus,
  ttlSec: number = OTA_JOB_TTL_SEC,
): Promise<void> {
  await db.ensureMigrated();
  const next = { ...status, updatedAt: nowIso() };
  const exp = new Date(Date.now() + Math.max(60, ttlSec) * 1000).toISOString();
  await db.pg.query(
    `INSERT INTO ota_worker_jobs (worker_id, status_json, status_expires_at, updated_at)
     VALUES ($1,$2::jsonb,$3,NOW())
     ON CONFLICT (worker_id) DO UPDATE
       SET status_json = EXCLUDED.status_json,
           status_expires_at = EXCLUDED.status_expires_at,
           updated_at = NOW()`,
    [status.workerId, JSON.stringify(next), exp],
  );
}

export async function clearWorkerUpdateJob(
  db: RedisStore,
  workerId: string,
): Promise<void> {
  await db.ensureMigrated();
  await db.pg.query(
    "UPDATE ota_worker_jobs SET job_json = NULL, job_expires_at = NULL, updated_at = NOW() WHERE worker_id = $1",
    [workerId],
  );
}

export function diffReleaseFiles(
  release: ReleaseMeta,
  localHashes: Map<string, string>,
): ReleaseFileEntry[] {
  const needed: ReleaseFileEntry[] = [];
  for (const f of release.files) {
    if (localHashes.get(f.path) !== f.sha256) {
      needed.push(f);
    }
  }
  return needed;
}

export function releaseSummary(meta: ReleaseMeta | null): {
  version: string | null;
  fileCount: number;
  totalBytes: number;
  requiresInstall: boolean;
  createdAt: string | null;
  createdBy: string | null;
} {
  if (!meta) {
    return {
      version: null,
      fileCount: 0,
      totalBytes: 0,
      requiresInstall: false,
      createdAt: null,
      createdBy: null,
    };
  }
  return {
    version: meta.version,
    fileCount: meta.fileCount,
    totalBytes: meta.totalBytes,
    requiresInstall: meta.requiresInstall,
    createdAt: meta.createdAt,
    createdBy: meta.createdBy ?? null,
  };
}
