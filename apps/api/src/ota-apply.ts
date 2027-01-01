/**
 * Local OTA apply: hash scan, signature verify, download blobs, staging,
 * atomic swap with rollback, optional install.
 * Invoked by BotWorkerManager when a Redis update job is pending.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  clearWorkerUpdateJob,
  computePackSha256,
  diffReleaseFiles,
  getBlob,
  getReleaseMeta,
  getWorkerUpdateJob,
  isAllowedOtaPath,
  isValidReleaseVersion,
  normalizeOtaPath,
  pathRequiresInstall,
  setWorkerUpdateStatus,
  sha256Buffer,
  verifyReleaseMetaSignature,
  type Db,
  type NodeUpdateJob,
  type NodeUpdateStatus,
  type ReleaseFileEntry,
  type ReleaseMeta,
} from "@wechat-ai/db";

export interface OtaApplyOptions {
  db: Db;
  workerId: string;
  repoRoot: string;
  appVersion: string;
  stagingDir: string;
  allowInstall: boolean;
  /** Ed25519 public key (PEM/DER base64/hex) required to verify releases */
  signingPubkey?: string;
  log?: (msg: string, extra?: unknown) => void;
  /** Called after files applied, before process exit */
  beforeRestart?: () => void | Promise<void>;
}

const DOWNLOAD_CONCURRENCY = 6;
const STATUS_THROTTLE_MS = 250;

function sha256File(abs: string): string | null {
  try {
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) return null;
    const h = createHash("sha256");
    h.update(fs.readFileSync(abs));
    return h.digest("hex");
  } catch {
    return null;
  }
}

/** Walk whitelist trees under repo root and return path → sha256. */
export function scanLocalOtaHashes(repoRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  const root = path.resolve(repoRoot);

  const tryFile = (relPosix: string) => {
    if (!isAllowedOtaPath(relPosix)) return;
    const abs = path.join(root, ...relPosix.split("/"));
    const hash = sha256File(abs);
    if (hash) out.set(relPosix, hash);
  };

  for (const f of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
  ]) {
    tryFile(f);
  }

  const walk = (absDir: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      if (
        name === "node_modules" ||
        name === "data" ||
        name === ".git" ||
        name === ".wa-update-staging" ||
        name === ".wa-backup"
      ) {
        continue;
      }
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const abs = path.join(absDir, name);
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        tryFile(rel.replace(/\\/g, "/"));
      }
    }
  };

  for (const dir of [
    "apps/api",
    "packages/core",
    "packages/db",
    "packages/ilink",
    "packages/llm",
    "scripts",
  ]) {
    const abs = path.join(root, ...dir.split("/"));
    if (fs.existsSync(abs)) walk(abs, dir);
  }

  return out;
}

function isWithinDir(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function assertNoSymlinkAncestors(
  rootReal: string,
  targetAbs: string,
): Promise<void> {
  const rel = path.relative(rootReal, targetAbs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path_escape:${targetAbs}`);
  }
  let cur = rootReal;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === ".") continue;
    cur = path.join(cur, seg);
    try {
      const st = await fsp.lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink_not_allowed:${rel}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Remaining segments do not exist yet — safe to create
        break;
      }
      throw err;
    }
  }
}

async function resolveContainedDir(
  rootReal: string,
  dir: string,
  label: string,
): Promise<string> {
  const resolved = path.isAbsolute(dir)
    ? path.resolve(dir)
    : path.resolve(rootReal, dir);
  if (!isWithinDir(rootReal, resolved)) {
    throw new Error(`${label}_outside_repo`);
  }
  await assertNoSymlinkAncestors(rootReal, resolved);
  return resolved;
}

async function safeWriteFile(abs: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, abs);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

function buildMinimalPnpmEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "NODE_ENV",
    "PNPM_HOME",
    "XDG_CACHE_HOME",
    "COREPACK_HOME",
  ]) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("NPM_CONFIG_") || k.startsWith("npm_config_")) {
      out[k] = v;
    }
  }
  return out;
}

async function runPnpmInstall(
  repoRoot: string,
  log?: OtaApplyOptions["log"],
): Promise<void> {
  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(pnpmBin, ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: repoRoot,
      env: buildMinimalPnpmEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let err = "";
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString();
      if (err.length > 4000) err = err.slice(-4000);
    });
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else {
        log?.(`[ota] pnpm install exit ${code}: ${err.slice(0, 500)}`);
        reject(new Error(`pnpm_install_failed:${code}`));
      }
    });
  });
}

async function downloadNeeded(
  db: Db,
  needed: ReleaseFileEntry[],
  onProgress: (done: number, bytesDone: number) => Promise<void>,
): Promise<Map<string, Buffer>> {
  const map = new Map<string, Buffer>();
  let done = 0;
  let bytesDone = 0;
  let nextIdx = 0;
  let lastReportAt = 0;
  const workers = Math.min(DOWNLOAD_CONCURRENCY, needed.length);

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const i = nextIdx++;
        if (i >= needed.length) break;
        const f = needed[i]!;
        const buf = await getBlob(db, f.sha256);
        if (!buf) throw new Error(`blob_missing:${f.path}`);
        if (buf.length !== f.size) {
          throw new Error(`blob_size_mismatch:${f.path}`);
        }
        const gotHash = sha256Buffer(buf);
        if (gotHash !== f.sha256) {
          throw new Error(`blob_hash_mismatch:${f.path}`);
        }
        map.set(f.path, buf);
        done++;
        bytesDone += buf.length;
        const now = Date.now();
        if (done === needed.length || now - lastReportAt >= STATUS_THROTTLE_MS) {
          lastReportAt = now;
          await onProgress(done, bytesDone);
        }
      }
    }),
  );
  return map;
}

/**
 * Apply one OTA job if present. Returns:
 * - `null` if no job
 * - `"applied"` if files written and caller should restart
 * - `"noop"` if already on version / skipped
 * - `"failed"` if error recorded
 */
export async function tryApplyOtaUpdate(
  opts: OtaApplyOptions,
): Promise<"applied" | "noop" | "failed" | null> {
  const job = await getWorkerUpdateJob(opts.db, opts.workerId);
  if (!job) return null;

  return applyOtaJob(opts, job);
}

export async function applyOtaJob(
  opts: OtaApplyOptions,
  job: NodeUpdateJob,
): Promise<"applied" | "noop" | "failed"> {
  const log = opts.log;
  const workerId = opts.workerId;
  const now = () => new Date().toISOString();
  const startedAt = now();

  const patchStatus = async (
    phase: NodeUpdateStatus["phase"],
    extra?: Partial<NodeUpdateStatus>,
  ) => {
    const st: NodeUpdateStatus = {
      workerId,
      version: job.version,
      phase,
      error: null,
      startedAt: extra?.startedAt ?? startedAt,
      updatedAt: now(),
      progress: extra?.progress,
      changedFiles: extra?.changedFiles,
      message: extra?.message ?? null,
    };
    await setWorkerUpdateStatus(opts.db, st);
  };

  try {
    if (!isValidReleaseVersion(job.version)) {
      throw new Error(`invalid_release_version:${job.version}`);
    }

    // Idempotent: already running this version
    if (!job.force && opts.appVersion === job.version) {
      await patchStatus("done", {
        startedAt,
        message: "already_on_version",
        progress: { done: 0, total: 0 },
      });
      await clearWorkerUpdateJob(opts.db, workerId);
      log?.(`[ota] skip already on version ${job.version}`);
      return "noop";
    }

    const release = (await getReleaseMeta(opts.db, job.version)) ?? null;
    if (!release) {
      throw new Error("release_not_found");
    }

    // Verify manifest digest + Ed25519 signature (mandatory when pubkey configured or missing)
    const computedPack = computePackSha256(release.files);
    if (!release.packSha256 || release.packSha256 !== computedPack) {
      throw new Error("release_pack_sha256_mismatch");
    }
    const pubkey = (opts.signingPubkey ?? "").trim();
    if (!pubkey) {
      throw new Error("ota_signing_pubkey_missing");
    }
    if (!verifyReleaseMetaSignature(release, pubkey)) {
      throw new Error("release_signature_invalid");
    }

    await patchStatus("downloading", {
      message: "scanning_local",
      progress: { done: 0, total: 0 },
    });

    const rootReal = await fsp.realpath(path.resolve(opts.repoRoot));
    const local = scanLocalOtaHashes(rootReal);
    const needed = diffReleaseFiles(release, local);
    const bytesTotal = needed.reduce((a, f) => a + f.size, 0);

    log?.(
      `[ota] update ${opts.appVersion} → ${job.version}: ${needed.length}/${release.fileCount} file(s) changed (${bytesTotal} bytes)`,
    );

    await patchStatus("downloading", {
      message: "downloading",
      changedFiles: needed.length,
      progress: {
        done: 0,
        total: needed.length,
        bytesDone: 0,
        bytesTotal,
      },
    });

    const blobs =
      needed.length === 0
        ? new Map<string, Buffer>()
        : await downloadNeeded(opts.db, needed, async (done, bytesDone) => {
            await patchStatus("downloading", {
              message: "downloading",
              changedFiles: needed.length,
              progress: {
                done,
                total: needed.length,
                bytesDone,
                bytesTotal,
              },
            });
          });

    await patchStatus("applying", {
      message: "staging",
      changedFiles: needed.length,
      progress: {
        done: 0,
        total: needed.length,
        bytesDone: bytesTotal,
        bytesTotal,
      },
    });

    const staging = await resolveContainedDir(
      rootReal,
      opts.stagingDir,
      "staging_dir",
    );
    const backupBase = await resolveContainedDir(
      rootReal,
      ".wa-backup",
      "backup_dir",
    );
    const backupRoot = path.join(backupBase, job.version);
    if (!isWithinDir(backupBase, backupRoot)) {
      throw new Error("backup_path_escape");
    }

    await fsp.rm(staging, { recursive: true, force: true });
    await fsp.mkdir(staging, { recursive: true });
    await fsp.rm(backupRoot, { recursive: true, force: true });

    const normalizedEntries: Array<{ n: string; data: Buffer }> = [];
    let applied = 0;
    let lastStageReport = 0;
    for (const f of needed) {
      const n = normalizeOtaPath(f.path);
      if (!n || !isAllowedOtaPath(n)) {
        throw new Error(`path_not_allowed:${f.path}`);
      }
      const data = blobs.get(f.path);
      if (!data) throw new Error(`blob_missing:${f.path}`);
      const stageAbs = path.join(staging, ...n.split("/"));
      if (!isWithinDir(staging, stageAbs)) {
        throw new Error(`stage_path_escape:${n}`);
      }
      await safeWriteFile(stageAbs, data);
      normalizedEntries.push({ n, data });
      applied++;
      const ts = Date.now();
      if (applied === needed.length || ts - lastStageReport >= STATUS_THROTTLE_MS) {
        lastStageReport = ts;
        await patchStatus("applying", {
          message: "staging",
          changedFiles: needed.length,
          progress: {
            done: applied,
            total: needed.length,
            bytesDone: bytesTotal,
            bytesTotal,
          },
        });
      }
    }

    const needsInstall =
      release.requiresInstall || needsInstallFromNeeded(needed, release);
    if (needsInstall && !opts.allowInstall) {
      throw new Error("install_required_but_ota_allow_install_false");
    }

    // Atomic swap with rollback tracking
    const swapped: Array<{ dest: string; bak: string | null }> = [];
    const rollbackSwapped = async () => {
      log?.(`[ota] rolling back ${swapped.length} file(s)`);
      for (let i = swapped.length - 1; i >= 0; i--) {
        const entry = swapped[i]!;
        try {
          if (entry.bak) {
            const old = await fsp.readFile(entry.bak);
            await safeWriteFile(entry.dest, old);
          } else {
            await fsp.unlink(entry.dest).catch(() => {});
          }
        } catch {
          /* best effort rollback */
        }
      }
    };
    try {
      for (const { n, data } of normalizedEntries) {
        const dest = path.join(rootReal, ...n.split("/"));
        if (!isWithinDir(rootReal, dest)) {
          throw new Error(`dest_path_escape:${n}`);
        }
        await assertNoSymlinkAncestors(rootReal, dest);

        let bakPath: string | null = null;
        try {
          const st = await fsp.lstat(dest);
          if (st.isFile()) {
            const bak = path.join(backupRoot, ...n.split("/"));
            if (!isWithinDir(backupRoot, bak)) {
              throw new Error(`backup_path_escape:${n}`);
            }
            await fsp.mkdir(path.dirname(bak), { recursive: true });
            await fsp.copyFile(dest, bak);
            bakPath = bak;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }

        await safeWriteFile(dest, data);
        swapped.push({ dest, bak: bakPath });
      }

      if (needsInstall) {
        await patchStatus("installing", {
          message: "pnpm_install",
          changedFiles: needed.length,
          progress: {
            done: needed.length,
            total: needed.length,
            bytesDone: bytesTotal,
            bytesTotal,
          },
        });
        log?.(`[ota] running pnpm install --frozen-lockfile --ignore-scripts`);
        await runPnpmInstall(rootReal, log);
      }

      // Write version stamp (read before APP_VERSION env on next boot)
      await safeWriteFile(
        path.join(rootReal, ".wa-version"),
        Buffer.from(`${job.version}\n`, "utf8"),
      );
    } catch (swapErr) {
      await rollbackSwapped();
      throw swapErr;
    }

    await patchStatus("restarting", {
      message: "restarting",
      changedFiles: needed.length,
      progress: {
        done: needed.length,
        total: needed.length,
        bytesDone: bytesTotal,
        bytesTotal,
      },
    });

    // Clear job so reboot doesn't re-apply immediately
    await clearWorkerUpdateJob(opts.db, workerId);
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});

    log?.(`[ota] applied ${job.version}, restarting process`);
    await opts.beforeRestart?.();
    return "applied";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log?.(`[ota] failed: ${message}`);
    try {
      await setWorkerUpdateStatus(opts.db, {
        workerId,
        version: job.version,
        phase: "failed",
        error: message.slice(0, 500),
        startedAt,
        updatedAt: now(),
        message: "failed",
      });
    } catch {
      /* */
    }
    try {
      await clearWorkerUpdateJob(opts.db, workerId);
    } catch {
      /* allow retry via new enqueue */
    }
    return "failed";
  }
}

function needsInstallFromNeeded(
  needed: ReleaseFileEntry[],
  _release: ReleaseMeta,
): boolean {
  return needed.some((f) => {
    const n = normalizeOtaPath(f.path);
    return n ? pathRequiresInstall(n) : false;
  });
}
