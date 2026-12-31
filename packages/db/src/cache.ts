import type { Redis } from "ioredis";
import type { SqlClient } from "./pg-client.js";

const NULL_SENTINEL = "__WA_NULL__";
const NEGATIVE_TTL_SEC = 15;

function withJitter(ttlSec: number): number {
  const base = Math.max(1, Math.floor(ttlSec));
  if (base < 10) return base;
  const delta = Math.floor(base * 0.1);
  return Math.max(1, base + Math.floor(Math.random() * (delta * 2 + 1)) - delta);
}

/**
 * Fail-open Redis L2 cache (`wa:cache:*`).
 * When `hasRedis` is false, all calls pass straight through to PostgreSQL
 * with zero redundant serialization. When Redis errors or times out, reads
 * fall back to the loader and writes are silently skipped.
 */
export class CacheLayer {
  private lastWarnAt = 0;

  constructor(
    private readonly redis: Redis,
    readonly enabled: boolean,
  ) {}

  private warn(err: unknown): void {
    const now = Date.now();
    if (process.env.LOG_LEVEL === "debug" || now - this.lastWarnAt >= 15_000) {
      this.lastWarnAt = now;
      console.warn(
        "[cache]",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private k(key: string): string {
    return key.startsWith("wa:cache:") ? key : `wa:cache:${key}`;
  }

  async getJson<T>(key: string): Promise<{ hit: true; value: T | null } | { hit: false }> {
    if (!this.enabled) return { hit: false };
    try {
      const raw = await this.redis.get(this.k(key));
      if (raw === null || raw === undefined) return { hit: false };
      if (raw === NULL_SENTINEL) return { hit: true, value: null };
      return { hit: true, value: JSON.parse(raw) as T };
    } catch (err) {
      this.warn(err);
      return { hit: false };
    }
  }

  async setJson(key: string, value: unknown, ttlSec = 300): Promise<void> {
    if (!this.enabled) return;
    try {
      if (value === null || value === undefined) {
        await this.redis.set(this.k(key), NULL_SENTINEL, "EX", NEGATIVE_TTL_SEC);
      } else {
        await this.redis.set(
          this.k(key),
          JSON.stringify(value),
          "EX",
          withJitter(ttlSec),
        );
      }
    } catch (err) {
      this.warn(err);
    }
  }

  async getOrLoad<T>(
    key: string,
    ttlSec: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    if (!this.enabled) return loader();
    const cached = await this.getJson<T>(key);
    if (cached.hit) return cached.value as T;
    const loaded = await loader();
    void this.setJson(key, loaded, ttlSec);
    return loaded;
  }

  async getBuffer(key: string): Promise<Buffer | null> {
    if (!this.enabled) return null;
    try {
      const fn = (this.redis as unknown as { getBuffer?: (k: string) => Promise<Buffer | null> }).getBuffer;
      if (typeof fn === "function") {
        const buf = await fn.call(this.redis, this.k(key));
        return buf ? Buffer.from(buf) : null;
      }
      const raw = await this.redis.get(this.k(key));
      return raw ? Buffer.from(raw, "base64") : null;
    } catch (err) {
      this.warn(err);
      return null;
    }
  }

  async setBuffer(key: string, buf: Buffer, ttlSec = 1800): Promise<void> {
    if (!this.enabled) return;
    try {
      const ttl = withJitter(ttlSec);
      const hasGetBuffer =
        typeof (this.redis as unknown as { getBuffer?: unknown }).getBuffer === "function";
      if (hasGetBuffer) {
        await this.redis.set(this.k(key), buf, "EX", ttl);
      } else {
        await this.redis.set(this.k(key), buf.toString("base64"), "EX", ttl);
      }
    } catch (err) {
      this.warn(err);
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (!this.enabled || !keys.length) return;
    try {
      await this.redis.del(...keys.map((k) => this.k(k)));
    } catch (err) {
      this.warn(err);
    }
  }
}

/**
 * Buffers high-frequency iLink `updates_cursor` updates in memory (+ optional Redis)
 * and flushes dirty cursors to PostgreSQL in batches every 5s and on close().
 */
export class CursorFlusher {
  private readonly latest = new Map<string, string>();
  private readonly dirty = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly pg: SqlClient,
    private readonly redis: Redis,
    private readonly hasRedis: boolean,
    private readonly intervalMs = 5_000,
  ) {}

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush().catch(() => {
        /* logged inside flush */
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  getCached(botId: string): string | undefined {
    return this.latest.get(botId);
  }

  async set(botId: string, cursor: string): Promise<void> {
    const val = String(cursor ?? "");
    this.latest.set(botId, val);
    this.dirty.set(botId, val);
    this.ensureTimer();
    if (this.hasRedis) {
      try {
        await this.redis.set(`wa:bot:${botId}:cursor`, val, "EX", 86_400);
      } catch {
        /* Redis cache is optional; PG flush handles durability */
      }
    }
  }

  forget(botId: string): void {
    this.latest.delete(botId);
    this.dirty.delete(botId);
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.dirty.size) return;
    const batch = [...this.dirty.entries()];
    this.dirty.clear();
    this.flushing = (async () => {
      try {
        const ids = batch.map(([id]) => id);
        const cursors = batch.map(([, c]) => c);
        await this.pg.query(
          `UPDATE bot_accounts AS b
              SET updates_cursor = v.cursor,
                  updated_at = NOW()
             FROM UNNEST($1::text[], $2::text[]) AS v(id, cursor)
            WHERE b.id = v.id`,
          [ids, cursors],
        );
      } catch (err) {
        // Re-queue failed dirty entries unless superseded by a newer cursor.
        for (const [id, c] of batch) {
          if (!this.dirty.has(id)) this.dirty.set(id, c);
        }
        console.warn(
          "[cursor-flush] failed:",
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
