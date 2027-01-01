/**
 * Process-local TTL cache for hot Redis keys (session / user / prompt).
 * Cuts 1–2 remote RTTs from almost every authenticated API call.
 *
 * Cross-node invalidation is propagated via Redis Pub/Sub (`wa:cache:inv`)
 * whenever a RedisStore registers the subscriber.
 * Disable with REDIS_L1_CACHE=false.
 */

const enabled = process.env.REDIS_L1_CACHE !== "false";

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

interface Entry<T> {
  value: T;
  exp: number;
}

export class TtlCache<T> {
  private map = new Map<string, Entry<T>>();
  private inflight = new Map<string, Promise<T>>();
  private keyGen = new Map<string, number>();
  private globalGen = 0;
  private readonly ttlMs: number;
  private readonly max: number;

  constructor(ttlMs: number, max = 4000) {
    const safeTtl = Number.isFinite(ttlMs) ? ttlMs : 0;
    this.ttlMs = Math.max(100, safeTtl);
    this.max = Math.max(32, Number.isFinite(max) ? max : 4000);
  }

  get(key: string): T | undefined {
    if (!enabled) return undefined;
    const e = this.map.get(key);
    if (!e) return undefined;
    if (Date.now() > e.exp) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency for true LRU eviction
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  set(key: string, value: T): void {
    if (!enabled) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.max) {
      const now = Date.now();
      for (const [k, v] of this.map) {
        if (now > v.exp) this.map.delete(k);
      }
      if (this.map.size >= this.max) {
        const n = Math.ceil(this.max * 0.1);
        let i = 0;
        for (const k of this.map.keys()) {
          this.map.delete(k);
          if (++i >= n) break;
        }
      }
    }
    this.map.set(key, { value, exp: Date.now() + this.ttlMs });
  }

  /** Single-flight read-through helper guarded against concurrent del()/clear(). */
  async getOrLoad(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    if (!enabled) return load();
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const myGlobal = this.globalGen;
    const myKey = this.keyGen.get(key) ?? 0;
    const p = load()
      .then((val) => {
        if (this.globalGen === myGlobal && (this.keyGen.get(key) ?? 0) === myKey) {
          this.set(key, val);
        }
        return val;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  del(key: string): void {
    const nextGen = (this.keyGen.get(key) ?? 0) + 1;
    if (this.keyGen.size >= this.max * 2) this.keyGen.clear();
    this.keyGen.set(key, nextGen);
    this.map.delete(key);
    this.inflight.delete(key);
  }

  clear(): void {
    this.globalGen += 1;
    this.keyGen.clear();
    this.map.clear();
    this.inflight.clear();
  }
}

export const sessionCache = new TtlCache<{
  userId: string;
  createdAt?: string;
  expiresAt?: number;
}>(envMs("REDIS_L1_SESSION_MS", 45_000), 8000);

export const userCache = new TtlCache<unknown>(
  envMs("REDIS_L1_USER_MS", 30_000),
  4000,
);

export const defaultPersonaIdCache = new TtlCache<string | null>(
  envMs("REDIS_L1_DEFAULT_PERSONA_MS", 60_000),
  4,
);

export const promptCache = new TtlCache<string | null>(
  envMs("REDIS_L1_PROMPT_MS", 60_000),
  500,
);

/**
 * Single-flight TTL snapshot for whole-collection reads with generation guard
 * so invalidate() prevents stale in-flight loads from overwriting fresh state.
 */
export class SnapshotCache<T> {
  private value: T | undefined;
  private exp = 0;
  private gen = 0;
  private inflight: Promise<T> | null = null;
  private readonly ttlMs: number;

  constructor(ttlMs: number) {
    this.ttlMs = Number.isFinite(ttlMs) ? Math.max(0, ttlMs) : 0;
  }

  async get(load: () => Promise<T>): Promise<T> {
    if (!enabled || this.ttlMs === 0) return load();
    if (this.value !== undefined && Date.now() < this.exp) return this.value;
    if (this.inflight) return this.inflight;
    const myGen = this.gen;
    const p = load()
      .then((v) => {
        if (this.gen === myGen) {
          this.value = v;
          this.exp = Date.now() + this.ttlMs;
        }
        return v;
      })
      .finally(() => {
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  invalidate(): void {
    this.gen += 1;
    this.value = undefined;
    this.exp = 0;
    this.inflight = null;
  }
}

export const SQUARE_SNAPSHOT_MS = envMs("REDIS_L1_SQUARE_MS", 10_000);

export const superAdminIdCache = new TtlCache<string | null>(
  envMs("REDIS_L1_SUPERADMIN_MS", 120_000),
  4,
);

export type CacheInvalidationEvent =
  | { kind: "session"; id: string }
  | { kind: "user"; id: string }
  | { kind: "superadmin" }
  | { kind: "prompt"; id: string }
  | { kind: "default_persona" }
  | { kind: "square" }
  | { kind: "sticker_square" };

type InvalidationHook = (ev: CacheInvalidationEvent) => void;
const externalHooks = new Set<InvalidationHook>();
let publisherFn: ((ev: CacheInvalidationEvent) => void) | null = null;

export function registerCacheInvalidationHook(fn: InvalidationHook): () => void {
  externalHooks.add(fn);
  return () => externalHooks.delete(fn);
}

export function setCacheInvalidationPublisher(
  fn: ((ev: CacheInvalidationEvent) => void) | null,
): void {
  publisherFn = fn;
}

export function applyCacheInvalidation(ev: CacheInvalidationEvent): void {
  switch (ev.kind) {
    case "session":
      sessionCache.del(ev.id);
      break;
    case "user":
      userCache.del(ev.id);
      break;
    case "superadmin":
      superAdminIdCache.clear();
      break;
    case "prompt":
      promptCache.del(ev.id);
      break;
    case "default_persona":
      defaultPersonaIdCache.clear();
      break;
    default:
      break;
  }
  for (const h of externalHooks) {
    try {
      h(ev);
    } catch {
      /* ignore */
    }
  }
}

export function broadcastCacheInvalidation(ev: CacheInvalidationEvent): void {
  applyCacheInvalidation(ev);
  try {
    publisherFn?.(ev);
  } catch {
    /* best effort */
  }
}

export function invalidateSuperAdminCache(): void {
  broadcastCacheInvalidation({ kind: "superadmin" });
}

export function invalidateUserCache(userId: string): void {
  broadcastCacheInvalidation({ kind: "user", id: userId });
}

export function invalidateSessionCache(sid: string): void {
  broadcastCacheInvalidation({ kind: "session", id: sid });
}

export function invalidatePromptCache(personaId: string): void {
  broadcastCacheInvalidation({ kind: "prompt", id: personaId });
}

export function invalidateDefaultPersonaCache(): void {
  broadcastCacheInvalidation({ kind: "default_persona" });
}
