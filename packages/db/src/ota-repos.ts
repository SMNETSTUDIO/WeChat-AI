import { createHash, createPublicKey, sign, verify } from "node:crypto";
import type { RedisStore } from "./client.js";
import { nowIso } from "./client.js";
import { K } from "./keys.js";
import {
  isAllowedOtaPath,
  isValidReleaseVersion,
  normalizeOtaPath,
  pathRequiresInstall,
} from "./ota-paths.js";

/** ~384 KiB raw per chunk — safe for Upstash / pipeline sizes. */
export const OTA_BLOB_CHUNK_BYTES = 384 * 1024;
const OTA_BLOB_PIPE_BATCH = 4;

/** Keep last N release versions in index. */
export const OTA_RELEASE_HISTORY = 20;

/** Update job / status TTL (seconds). */
export const OTA_JOB_TTL_SEC = 30 * 60;

const SHA256_RE = /^[a-f0-9]{64}$/;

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
  /** Hash of sorted "path:sha256" lines for integrity */
  packSha256: string;
  fileCount: number;
  /** Optional base64url Ed25519 signature over computeReleaseSigningPayload(meta) */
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
  return db.getJson<ReleaseMeta>(K.releaseCurrent);
}

export async function getReleaseMeta(
  db: RedisStore,
  version: string,
): Promise<ReleaseMeta | null> {
  const v = version.trim();
  if (!v || !isValidReleaseVersion(v)) return null;
  return db.getJson<ReleaseMeta>(K.releaseMeta(v));
}

export async function listReleaseVersions(
  db: RedisStore,
  limit = 20,
): Promise<Array<{ version: string; createdAt: string }>> {
  const lim = Math.max(1, Math.min(100, limit));
  const members = (await db.redis.zrevrange(
    K.releaseVersions,
    0,
    lim - 1,
  )) as string[];
  if (!members.length) return [];
  const metas = await db.mgetJson<ReleaseMeta>(
    members.map((v) => K.releaseMeta(v)),
  );
  const out: Array<{ version: string; createdAt: string }> = [];
  members.forEach((v, i) => {
    const m = metas[i];
    out.push({
      version: v,
      createdAt: m?.createdAt ?? "",
    });
  });
  return out;
}

export async function blobExists(
  db: RedisStore,
  sha256: string,
): Promise<boolean> {
  const h = (sha256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(h)) return false;
  return (await db.redis.exists(K.releaseBlobMeta(h))) === 1;
}

export async function putBlobChunks(
  db: RedisStore,
  sha256: string,
  data: Buffer,
): Promise<ReleaseBlobMeta> {
  const hash = assertSha256(sha256);
  if (sha256Buffer(data) !== hash) {
    throw new Error("blob_sha256_mismatch");
  }
  if (await blobExists(db, hash)) {
    const existing = await db.getJson<ReleaseBlobMeta>(K.releaseBlobMeta(hash));
    if (existing) return existing;
  }
  const n =
    data.length === 0
      ? 1
      : Math.ceil(data.length / OTA_BLOB_CHUNK_BYTES);
  // Write chunks in small bounded pipeline batches to stay well within Upstash payload limits.
  for (let startIdx = 0; startIdx < n; startIdx += OTA_BLOB_PIPE_BATCH) {
    const pipe = db.redis.pipeline();
    const endIdx = Math.min(n, startIdx + OTA_BLOB_PIPE_BATCH);
    for (let i = startIdx; i < endIdx; i++) {
      const start = i * OTA_BLOB_CHUNK_BYTES;
      const slice =
        data.length === 0
          ? Buffer.alloc(0)
          : data.subarray(start, start + OTA_BLOB_CHUNK_BYTES);
      pipe.set(K.releaseBlobChunk(hash, i), slice);
    }
    await pipe.exec();
  }
  const meta: ReleaseBlobMeta = {
    sha256: hash,
    size: data.length,
    chunks: n,
  };
  await db.setJson(K.releaseBlobMeta(hash), meta);
  return meta;
}

export async function getBlob(
  db: RedisStore,
  sha256: string,
): Promise<Buffer | null> {
  const hash = (sha256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(hash)) return null;
  const meta = await db.getJson<ReleaseBlobMeta>(K.releaseBlobMeta(hash));
  if (!meta || meta.chunks < 1) return null;
  const parts: Buffer[] = new Array(meta.chunks);
  for (let startIdx = 0; startIdx < meta.chunks; startIdx += OTA_BLOB_PIPE_BATCH) {
    const pipe = db.redis.pipeline();
    const endIdx = Math.min(meta.chunks, startIdx + OTA_BLOB_PIPE_BATCH);
    for (let i = startIdx; i < endIdx; i++) {
      pipe.getBuffer(K.releaseBlobChunk(hash, i));
    }
    const res = await pipe.exec();
    for (let i = 0; i < endIdx - startIdx; i++) {
      const row = res?.[i];
      if (!row || row[0] || row[1] == null) return null;
      const buf = row[1];
      parts[startIdx + i] = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
    }
  }
  const data = Buffer.concat(parts, meta.size);
  if (data.length !== meta.size) return null;
  if (sha256Buffer(data) !== hash) return null;
  return data;
}

export async function publishRelease(
  db: RedisStore,
  meta: ReleaseMeta,
  opts?: { setCurrent?: boolean },
): Promise<void> {
  if (!isValidReleaseVersion(meta.version)) {
    throw new Error("invalid_version");
  }
  const setCurrent = opts?.setCurrent !== false;
  // Batch existence verification in 1-2 RTTs instead of N sequential calls.
  const flags = await db.existsMany(
    meta.files.map((f) => K.releaseBlobMeta(assertSha256(f.sha256))),
  );
  const missing: string[] = [];
  for (let i = 0; i < meta.files.length; i++) {
    if (!flags[i]) {
      missing.push(meta.files[i]!.path);
      if (missing.length >= 10) break;
    }
  }
  if (missing.length) {
    throw new Error(`missing_blobs:${missing.join(",")}`);
  }
  await db.setJson(K.releaseMeta(meta.version), meta);
  const score = Date.parse(meta.createdAt) || Date.now();
  await db.redis.zadd(K.releaseVersions, score, meta.version);
  if (setCurrent) {
    await db.setJson(K.releaseCurrent, meta);
  }
  // Trim history and GC evicted release metas + unreferenced blob chunks.
  const card = await db.redis.zcard(K.releaseVersions);
  if (card > OTA_RELEASE_HISTORY) {
    const trimEnd = card - OTA_RELEASE_HISTORY - 1;
    const evicted = (await db.redis.zrange(K.releaseVersions, 0, trimEnd)) as string[];
    await db.redis.zremrangebyrank(K.releaseVersions, 0, trimEnd);
    if (evicted.length) {
      const keptVersions = (await db.redis.zrange(K.releaseVersions, 0, -1)) as string[];
      const [evictedMetas, keptMetas] = await Promise.all([
        db.mgetJson<ReleaseMeta>(evicted.map((v) => K.releaseMeta(v))),
        db.mgetJson<ReleaseMeta>(keptVersions.map((v) => K.releaseMeta(v))),
      ]);
      const referenced = new Set<string>();
      for (const km of keptMetas) {
        if (!km) continue;
        for (const f of km.files) referenced.add(f.sha256.toLowerCase());
      }
      const orphanHashes = new Set<string>();
      for (const em of evictedMetas) {
        if (!em) continue;
        for (const f of em.files) {
          const h = f.sha256.toLowerCase();
          if (!referenced.has(h) && SHA256_RE.test(h)) orphanHashes.add(h);
        }
      }
      await db.del(...evicted.map((v) => K.releaseMeta(v)));
      if (orphanHashes.size) {
        const list = [...orphanHashes];
        const bmetas = await db.mgetJson<ReleaseBlobMeta>(list.map((h) => K.releaseBlobMeta(h)));
        const keysToDel: string[] = [];
        list.forEach((h, i) => {
          keysToDel.push(K.releaseBlobMeta(h));
          const chunks = bmetas[i]?.chunks ?? 0;
          for (let c = 0; c < chunks; c++) keysToDel.push(K.releaseBlobChunk(h, c));
        });
        await db.del(...keysToDel);
      }
    }
  }
}

export async function setCurrentRelease(
  db: RedisStore,
  version: string,
): Promise<ReleaseMeta> {
  const meta = await getReleaseMeta(db, version);
  if (!meta) throw new Error("release_not_found");
  await db.setJson(K.releaseCurrent, meta);
  return meta;
}

export async function getWorkerUpdateJob(
  db: RedisStore,
  workerId: string,
): Promise<NodeUpdateJob | null> {
  return db.getJson<NodeUpdateJob>(K.workerUpdate(workerId));
}

export async function getWorkerUpdateStatus(
  db: RedisStore,
  workerId: string,
): Promise<NodeUpdateStatus | null> {
  return db.getJson<NodeUpdateStatus>(K.workerUpdateStatus(workerId));
}

export async function getWorkerUpdateStatuses(
  db: RedisStore,
  workerIds: string[],
): Promise<Map<string, NodeUpdateStatus>> {
  const map = new Map<string, NodeUpdateStatus>();
  if (!workerIds.length) return map;
  const rows = await db.mgetJson<NodeUpdateStatus>(
    workerIds.map((id) => K.workerUpdateStatus(id)),
  );
  workerIds.forEach((id, i) => {
    const row = rows[i];
    if (row) map.set(id, row);
  });
  return map;
}

export async function enqueueWorkerUpdate(
  db: RedisStore,
  workerId: string,
  job: NodeUpdateJob,
): Promise<NodeUpdateStatus> {
  const id = workerId.trim();
  if (!id) throw new Error("workerId required");
  if (!isValidReleaseVersion(job.version)) throw new Error("invalid_version");
  const meta = await getReleaseMeta(db, job.version);
  if (!meta) {
    // also accept current pointer version only if meta stored
    const cur = await getCurrentRelease(db);
    if (!cur || cur.version !== job.version) {
      throw new Error("release_not_found");
    }
  }
  const now = nowIso();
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
  await db.setJson(K.workerUpdate(id), job, OTA_JOB_TTL_SEC);
  await db.setJson(K.workerUpdateStatus(id), status, OTA_JOB_TTL_SEC);
  return status;
}

export async function setWorkerUpdateStatus(
  db: RedisStore,
  status: NodeUpdateStatus,
  ttlSec: number = OTA_JOB_TTL_SEC,
): Promise<void> {
  const next = { ...status, updatedAt: nowIso() };
  await db.setJson(
    K.workerUpdateStatus(status.workerId),
    next,
    Math.max(60, ttlSec),
  );
}

export async function clearWorkerUpdateJob(
  db: RedisStore,
  workerId: string,
): Promise<void> {
  await db.del(K.workerUpdate(workerId));
}

/** Diff local hashes against release; returns files that need download. */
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
