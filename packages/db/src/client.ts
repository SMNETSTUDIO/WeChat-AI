import { randomUUID } from "node:crypto";
import { Redis, type RedisOptions } from "ioredis";
import { CacheLayer, CursorFlusher } from "./cache.js";
import { MemoryRedis } from "./memory-redis.js";
import { runMigrations } from "./migrations.js";
import { createSqlClient, type SqlClient } from "./pg-client.js";

export type Db = RedisStore;

export interface OpenDatabaseOptions {
  /** PostgreSQL URL (postgresql://...) or embedded PGlite URL (pglite://memory). */
  databaseUrl?: string;
  /** Optional Redis URL for L2 caching and multi-node fleet coordination. */
  redisUrl?: string;
  /** Optional pre-built SqlClient (mainly for unit tests). */
  pg?: SqlClient;
}

export interface DbHealthStatus {
  dbOk: boolean;
  redisConfigured: boolean;
  redisOk: boolean;
}

export function isPlaceholderRedisUrl(url: string | undefined | null): boolean {
  const s = (url ?? "").trim();
  if (!s) return true;
  return /YOUR_ENDPOINT|YOUR_UPSTASH|YOUR_REDIS_PASSWORD/i.test(s);
}

/**
 * Build ioredis options for any Redis/Valkey-compatible server (local,
 * self-hosted, or managed TLS via rediss://; auto-upgrades upstash.io URLs to
 * TLS/IPv4 for convenience).
 */
export function buildRedisOptions(redisUrl: string): {
  url: string;
  options: RedisOptions;
} {
  const url = redisUrl.trim();
  const isTls =
    url.startsWith("rediss://") ||
    /upstash\.io/i.test(url) ||
    process.env.REDIS_TLS === "true";

  const connectTimeout = Number(
    process.env.REDIS_CONNECT_TIMEOUT_MS ?? "10000",
  );
  const isUpstash = /upstash\.io/i.test(url);

  const options: RedisOptions = {
    maxRetriesPerRequest: Number(process.env.REDIS_MAX_RETRIES ?? "2"),
    enableReadyCheck: true,
    lazyConnect: false,
    enableOfflineQueue: true,
    connectTimeout,
    enableAutoPipelining: process.env.REDIS_AUTO_PIPELINE !== "false",
    keepAlive: Number(process.env.REDIS_KEEPALIVE_MS ?? "10000"),
    ...(process.env.REDIS_FAMILY
      ? { family: Number(process.env.REDIS_FAMILY) as 0 | 4 | 6 }
      : isUpstash
        ? { family: 4 as const }
        : {}),
    retryStrategy(times) {
      const base = Math.min(250 * 2 ** Math.min(times, 6), 15_000);
      return base + Math.floor(Math.random() * 250);
    },
    ...(isTls && !url.startsWith("rediss://")
      ? { tls: { rejectUnauthorized: true } }
      : {}),
  };

  let finalUrl = url;
  if (/upstash\.io/i.test(url) && url.startsWith("redis://")) {
    finalUrl = "rediss://" + url.slice("redis://".length);
  }

  return { url: finalUrl, options };
}

/** Optional sampled command hook for admin activity stream (apps/api). */
export type RedisCommandHook = (info: {
  op: string;
  key?: string;
  keys?: number;
  ms?: number;
  ok?: boolean;
}) => void;

let globalCommandHook: RedisCommandHook | null = null;

/** Register process-wide command observer (sampled by caller). */
export function setRedisCommandHook(hook: RedisCommandHook | null): void {
  globalCommandHook = hook;
}

export function getRedisCommandHook(): RedisCommandHook | null {
  return globalCommandHook;
}

function isPgUrl(s: string): boolean {
  return /^(postgres(ql)?|pglite):\/\//i.test(s.trim());
}

/**
 * Hybrid database handle:
 * - PostgreSQL (`pg`) is the sole durable source of truth.
 * - Redis (`redis`) is an optional L2 cache and multi-node coordination layer;
 *   when `REDIS_URL` is omitted or empty, an in-process `MemoryRedis` is used
 *   so single-node deployments require zero Redis configuration.
 */
export class RedisStore {
  readonly pg: SqlClient;
  readonly redis: Redis;
  readonly hasRedis: boolean;
  readonly cache: CacheLayer;
  readonly cursors: CursorFlusher;

  private lastErrLogAt = 0;
  private cacheSub: Redis | null = null;
  private cacheSubStarted = false;
  private migratePromise: Promise<void> | null = null;

  constructor(opts: OpenDatabaseOptions | string, maybeRedisUrl?: string) {
    let databaseUrl: string;
    let redisUrl: string;
    let customPg: SqlClient | undefined;

    if (typeof opts === "string") {
      const trimmed = opts.trim();
      if (isPgUrl(trimmed)) {
        databaseUrl = trimmed;
        redisUrl = (maybeRedisUrl ?? process.env.REDIS_URL ?? "").trim();
      } else {
        // Legacy call shape: openDatabase(redisUrl)
        databaseUrl = (process.env.DATABASE_URL ?? "pglite://memory").trim();
        redisUrl = trimmed;
      }
    } else {
      databaseUrl = (
        opts.databaseUrl ??
        process.env.DATABASE_URL ??
        "pglite://memory"
      ).trim();
      redisUrl = (opts.redisUrl ?? "").trim();
      customPg = opts.pg;
    }

    this.pg = customPg ?? createSqlClient(databaseUrl);

    if (redisUrl && !isPlaceholderRedisUrl(redisUrl)) {
      const { url, options } = buildRedisOptions(redisUrl);
      this.redis = new Redis(url, options);
      this.hasRedis = true;
      this.redis.on("error", (err: Error) => {
        const now = Date.now();
        if (
          process.env.LOG_LEVEL === "debug" ||
          now - this.lastErrLogAt >= 10_000
        ) {
          this.lastErrLogAt = now;
          console.error("[redis]", err.message);
        }
      });
    } else {
      this.redis = new MemoryRedis() as unknown as Redis;
      this.hasRedis = false;
    }

    this.cache = new CacheLayer(this.redis, this.hasRedis);
    this.cursors = new CursorFlusher(this.pg, this.redis, this.hasRedis);
  }

  /** Idempotently run PostgreSQL schema migrations (cached per store instance). */
  async ensureMigrated(): Promise<void> {
    if (!this.migratePromise) {
      this.migratePromise = runMigrations(this.pg)
        .then(() => undefined)
        .catch((err) => {
          this.migratePromise = null;
          throw err;
        });
    }
    return this.migratePromise;
  }

  /**
   * Lazily attach a Redis Pub/Sub subscriber for cross-node L1 cache invalidation.
   * No-op when running without external Redis.
   */
  enableCacheInvalidation(
    channel: string,
    onEvent: (raw: string) => void,
  ): void {
    if (!this.hasRedis || this.cacheSubStarted) return;
    this.cacheSubStarted = true;
    try {
      const sub = this.redis.duplicate();
      this.cacheSub = sub;
      sub.on("error", () => {
        /* logged via reconnect backoff */
      });
      sub.on("message", (_ch: string, msg: string) => {
        try {
          onEvent(msg);
        } catch {
          /* ignore */
        }
      });
      void sub.subscribe(channel).catch(() => {
        /* optional in standalone/mock contexts */
      });
    } catch {
      /* ignore */
    }
  }

  private note(
    op: string,
    t0: number,
    ok: boolean,
    key?: string,
    keys?: number,
  ): void {
    const hook = globalCommandHook;
    if (!hook) return;
    try {
      hook({ op, key, keys, ms: Date.now() - t0, ok });
    } catch {
      /* never break db path */
    }
  }

  async ping(): Promise<string> {
    const t0 = Date.now();
    try {
      await this.pg.ping();
      await this.ensureMigrated();
      this.note("pg_ping", t0, true);
      return "PONG";
    } catch (e) {
      this.note("pg_ping", t0, false);
      throw e;
    }
  }

  /** Non-throwing health probe for PostgreSQL and optional Redis cache. */
  async pingHealth(): Promise<DbHealthStatus> {
    const dbOk = await this.pg.ping().then(
      () => true,
      () => false,
    );
    if (!this.hasRedis) {
      return { dbOk, redisConfigured: false, redisOk: true };
    }
    const redisOk = await Promise.race([
      this.redis.ping().then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 1500);
        t.unref?.();
      }),
    ]);
    return { dbOk, redisConfigured: true, redisOk };
  }

  async close(): Promise<void> {
    await this.cursors.close().catch(() => undefined);
    if (this.cacheSub) {
      try {
        this.cacheSub.disconnect();
      } catch {
        /* ignore */
      }
      this.cacheSub = null;
    }
    try {
      if (this.hasRedis && this.redis.status === "ready") {
        await this.redis.quit();
      } else {
        this.redis.disconnect();
      }
    } catch {
      try {
        this.redis.disconnect();
      } catch {
        /* ignore */
      }
    }
    await this.pg.close();
  }

  async getJson<T>(key: string): Promise<T | null> {
    const t0 = Date.now();
    try {
      const raw = await this.redis.get(key);
      this.note("get", t0, true, key);
      if (!raw) return null;
      return JSON.parse(raw) as T;
    } catch (e) {
      this.note("get", t0, false, key);
      throw e;
    }
  }

  private static readonly CHUNK = 200;
  private static readonly MAX_IN_FLIGHT_CHUNKS = 8;

  private async forEachChunk(
    keys: string[],
    task: (slice: string[], offset: number) => Promise<void>,
  ): Promise<void> {
    const { CHUNK, MAX_IN_FLIGHT_CHUNKS } = RedisStore;
    const offsets: number[] = [];
    for (let off = 0; off < keys.length; off += CHUNK) offsets.push(off);
    for (let i = 0; i < offsets.length; i += MAX_IN_FLIGHT_CHUNKS) {
      const wave = offsets.slice(i, i + MAX_IN_FLIGHT_CHUNKS);
      await Promise.all(
        wave.map((off) => task(keys.slice(off, off + CHUNK), off)),
      );
    }
  }

  async mgetJson<T>(keys: string[]): Promise<(T | null)[]> {
    if (!keys.length) return [];
    const out: (T | null)[] = new Array(keys.length);
    await this.forEachChunk(keys, async (slice, off) => {
      const t0 = Date.now();
      try {
        const raws = (await this.redis.mget(...slice)) as (string | null)[];
        this.note("mget", t0, true, slice[0], slice.length);
        for (let i = 0; i < slice.length; i++) {
          const raw = raws[i];
          if (!raw) {
            out[off + i] = null;
            continue;
          }
          try {
            out[off + i] = JSON.parse(raw) as T;
          } catch {
            out[off + i] = null;
          }
        }
      } catch (e) {
        this.note("mget", t0, false, slice[0], slice.length);
        throw e;
      }
    });
    return out;
  }

  async mgetStrings(keys: string[]): Promise<(string | null)[]> {
    if (!keys.length) return [];
    const out: (string | null)[] = new Array(keys.length);
    await this.forEachChunk(keys, async (slice, off) => {
      const t0 = Date.now();
      try {
        const raws = (await this.redis.mget(...slice)) as (string | null)[];
        this.note("mget", t0, true, slice[0], slice.length);
        for (let i = 0; i < slice.length; i++) {
          out[off + i] = raws[i] ?? null;
        }
      } catch (e) {
        this.note("mget", t0, false, slice[0], slice.length);
        throw e;
      }
    });
    return out;
  }

  async setJson(key: string, value: unknown, ttlSec?: number): Promise<void> {
    const raw = JSON.stringify(value);
    const t0 = Date.now();
    try {
      if (ttlSec && ttlSec > 0) {
        await this.redis.set(key, raw, "EX", ttlSec);
      } else {
        await this.redis.set(key, raw);
      }
      this.note("set", t0, true, key);
    } catch (e) {
      this.note("set", t0, false, key);
      throw e;
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (!keys.length) return;
    const t0 = Date.now();
    try {
      await this.forEachChunk(keys, async (slice) => {
        await this.redis.del(...slice);
      });
      this.note("del", t0, true, keys[0], keys.length);
    } catch (e) {
      this.note("del", t0, false, keys[0], keys.length);
      throw e;
    }
  }

  private async pipelineChunked(
    keys: string[],
    add: (pipe: ReturnType<Redis["pipeline"]>, key: string) => void,
  ): Promise<Array<[Error | null, unknown] | null>> {
    if (!keys.length) return [];
    const out: Array<[Error | null, unknown] | null> = new Array(keys.length);
    await this.forEachChunk(keys, async (slice, off) => {
      const pipe = this.redis.pipeline();
      for (const k of slice) add(pipe, k);
      const res = await pipe.exec();
      for (let i = 0; i < slice.length; i++) {
        const row = res?.[i] ?? null;
        if (row?.[0]) throw row[0];
        out[off + i] = row;
      }
    });
    return out;
  }

  async existsMany(keys: string[]): Promise<boolean[]> {
    const res = await this.pipelineChunked(keys, (pipe, k) => pipe.exists(k));
    return res.map((row) => Number(row?.[1] ?? 0) > 0);
  }

  async scardMany(keys: string[]): Promise<number[]> {
    const res = await this.pipelineChunked(keys, (pipe, k) => pipe.scard(k));
    return res.map((row) => Number(row?.[1] ?? 0));
  }

  async smembersMany(keys: string[]): Promise<string[][]> {
    const res = await this.pipelineChunked(keys, (pipe, k) => pipe.smembers(k));
    return res.map((row) => {
      const v = row?.[1];
      return Array.isArray(v) ? (v as string[]) : [];
    });
  }

  async getMany(keys: string[]): Promise<(string | null)[]> {
    return this.mgetStrings(keys);
  }
}

export type HybridStore = RedisStore;

export function openDatabase(
  optsOrUrl: OpenDatabaseOptions | string,
  maybeRedisUrl?: string,
): RedisStore {
  return new RedisStore(optsOrUrl, maybeRedisUrl);
}

export async function migrate(db: RedisStore): Promise<void> {
  await db.ensureMigrated();
}

/** Delete expired ephemeral rows from PostgreSQL tables. */
export async function purgeExpiredRows(db: RedisStore): Promise<number> {
  await db.ensureMigrated();
  const now = new Date().toISOString();
  let total = 0;
  const statements: Array<[string, readonly unknown[]]> = [
    ["DELETE FROM sessions WHERE expires_at <= $1", [now]],
    ["DELETE FROM oauth_states WHERE expires_at <= $1", [now]],
    ["DELETE FROM wechat_bind_codes WHERE expires_at <= $1", [now]],
    ["DELETE FROM bot_login_sessions WHERE expires_at <= $1", [now]],
    ["DELETE FROM p2p_connect_requests WHERE expires_at <= $1", [now]],
    ["DELETE FROM p2p_sessions WHERE expires_at <= $1", [now]],
    ["DELETE FROM try_chat_sessions WHERE expires_at <= $1", [now]],
    ["DELETE FROM ephemeral_counters WHERE expires_at <= $1", [now]],
    [
      "DELETE FROM invites WHERE expires_at <= $1 AND used_by_user_id IS NULL",
      [now],
    ],
  ];
  for (const [sql, params] of statements) {
    const res = await db.pg.query(sql, params);
    total += res.rowCount;
  }
  return total;
}

export function newId(prefix = ""): string {
  const id = randomUUID().replace(/-/g, "");
  return prefix ? `${prefix}_${id}` : id;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Calendar day keys (usage, proactive caps, p2p daily limits) use China local date. */
export const DEFAULT_DAY_TZ = "Asia/Shanghai";

const dayFmtCache = new Map<string, Intl.DateTimeFormat>();
const DAY_FMT_CACHE_MAX = 32;

function getDayFormatter(timeZone: string): Intl.DateTimeFormat {
  const tz = timeZone?.trim() || DEFAULT_DAY_TZ;
  const hit = dayFmtCache.get(tz);
  if (hit) return hit;
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  if (dayFmtCache.size >= DAY_FMT_CACHE_MAX) {
    const first = dayFmtCache.keys().next().value;
    if (first) dayFmtCache.delete(first);
  }
  dayFmtCache.set(tz, fmt);
  return fmt;
}

export function dayKey(d: Date = new Date(), timeZone = DEFAULT_DAY_TZ): string {
  try {
    return getDayFormatter(timeZone).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export function dayKeyOffset(
  n: number,
  from: Date = new Date(),
  timeZone = DEFAULT_DAY_TZ,
): string {
  const tz = timeZone?.trim() || DEFAULT_DAY_TZ;
  let y: number;
  let m: number;
  let day: number;
  try {
    const parts = getDayFormatter(tz).formatToParts(from);
    y = Number(parts.find((p) => p.type === "year")?.value);
    m = Number(parts.find((p) => p.type === "month")?.value);
    day = Number(parts.find((p) => p.type === "day")?.value);
  } catch {
    y = from.getUTCFullYear();
    m = from.getUTCMonth() + 1;
    day = from.getUTCDate();
  }
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(day)) {
    return dayKey(new Date(from.getTime() + n * 86400000), tz);
  }
  const shifted = new Date(Date.UTC(y, m - 1, day + n, 12, 0, 0));
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}
