import { EventEmitter } from "node:events";

type Entry =
  | { kind: "str"; value: string | Buffer; expiresAt: number | null }
  | { kind: "set"; value: Set<string>; expiresAt: number | null }
  | { kind: "hash"; value: Map<string, string>; expiresAt: number | null }
  | { kind: "list"; value: string[]; expiresAt: number | null }
  | { kind: "zset"; value: Map<string, number>; expiresAt: number | null };

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
}

function asStr(v: string | Buffer): string {
  return Buffer.isBuffer(v) ? v.toString("utf8") : v;
}

const DEFAULT_MAX_ENTRIES = 50_000;

class MemoryRedisHub {
  readonly entries = new Map<string, Entry>();
  readonly subscribers = new Map<string, Set<MemoryRedis>>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private readonly maxEntries: number;
  private refCount = 0;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = Math.max(100, maxEntries);
    this.sweepTimer = setInterval(() => this.sweepExpired(), 30_000);
    this.sweepTimer.unref?.();
  }

  retain(): void {
    this.refCount++;
  }

  release(): void {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0) {
      this.stop();
    }
  }

  ensureCapacity(key: string): void {
    if (this.entries.has(key) || this.entries.size < this.maxEntries) return;
    this.sweepExpired();
    while (this.entries.size >= this.maxEntries) {
      let victim: string | undefined;
      for (const k of this.entries.keys()) {
        if (!k.includes(":lock") && !k.includes(":lease")) {
          victim = k;
          break;
        }
      }
      if (!victim) victim = this.entries.keys().next().value;
      if (!victim) break;
      this.entries.delete(victim);
    }
  }

  getEntry(key: string): Entry | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt !== null && e.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return e;
  }

  sweepExpired(): void {
    const now = Date.now();
    for (const [k, e] of this.entries) {
      if (e.expiresAt !== null && e.expiresAt <= now) {
        this.entries.delete(k);
      }
    }
  }

  publish(channel: string, message: string): number {
    const subs = this.subscribers.get(channel);
    if (!subs || subs.size === 0) return 0;
    const targets = [...subs];
    queueMicrotask(() => {
      for (const client of targets) {
        client.emit("message", channel, message);
      }
    });
    return targets.length;
  }

  unsubscribeAll(client: MemoryRedis): void {
    for (const [ch, set] of this.subscribers) {
      set.delete(client);
      if (set.size === 0) this.subscribers.delete(ch);
    }
  }

  stop(): void {
    clearInterval(this.sweepTimer);
  }
}

/**
 * In-process TTL-aware Redis stand-in used when REDIS_URL is not configured.
 * Supports keyspace sharing and Pub/Sub across `.duplicate()` clients.
 */
export class MemoryRedis extends EventEmitter {
  readonly isMemoryRedis = true;
  status = "ready";
  private readonly hub: MemoryRedisHub;
  private readonly ownedChannels = new Set<string>();
  private released = false;

  constructor(hub?: MemoryRedisHub) {
    super();
    this.hub = hub ?? new MemoryRedisHub();
    this.hub.retain();
  }

  duplicate(): MemoryRedis {
    return new MemoryRedis(this.hub);
  }

  async ping(): Promise<string> {
    return "PONG";
  }

  async quit(): Promise<string> {
    this.disconnect();
    return "OK";
  }

  disconnect(): void {
    this.status = "end";
    this.hub.unsubscribeAll(this);
    this.ownedChannels.clear();
    if (!this.released) {
      this.released = true;
      this.hub.release();
    }
  }

  // ── Synchronous command execution (used by direct calls, pipeline, and atomic helpers) ──

  private execGet(key: string): string | null {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "str") return null;
    return asStr(e.value);
  }

  private execGetBuffer(key: string): Buffer | null {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "str") return null;
    return Buffer.isBuffer(e.value) ? Buffer.from(e.value) : Buffer.from(e.value, "utf8");
  }

  private execSet(key: string, value: string | Buffer, args: unknown[]): "OK" | null {
    let nx = false;
    let xx = false;
    let keepTtl = false;
    let expiresAt: number | null = null;
    let hasTtl = false;
    let expireImmediately = false;
    for (let i = 0; i < args.length; i++) {
      const flag = String(args[i] ?? "").toUpperCase();
      if (flag === "NX") nx = true;
      else if (flag === "XX") xx = true;
      else if (flag === "KEEPTTL") keepTtl = true;
      else if (flag === "EX" && i + 1 < args.length) {
        const sec = Number(args[++i]);
        hasTtl = true;
        if (Number.isFinite(sec) && sec > 0) {
          expiresAt = Date.now() + sec * 1000;
        } else {
          expireImmediately = true;
        }
      } else if (flag === "PX" && i + 1 < args.length) {
        const ms = Number(args[++i]);
        hasTtl = true;
        if (Number.isFinite(ms) && ms > 0) {
          expiresAt = Date.now() + ms;
        } else {
          expireImmediately = true;
        }
      }
    }
    const existing = this.hub.getEntry(key);
    if (nx && existing) return null;
    if (xx && !existing) return null;
    if (expireImmediately) {
      this.hub.entries.delete(key);
      return "OK";
    }
    this.hub.ensureCapacity(key);
    const finalExpiry = keepTtl && !hasTtl && existing ? existing.expiresAt : expiresAt;
    const stored = Buffer.isBuffer(value) ? Buffer.from(value) : String(value);
    this.hub.entries.set(key, { kind: "str", value: stored, expiresAt: finalExpiry });
    return "OK";
  }

  private execDel(keys: string[]): number {
    let removed = 0;
    for (const k of keys) {
      if (this.hub.entries.delete(k)) removed++;
    }
    return removed;
  }

  private execExists(keys: string[]): number {
    let count = 0;
    for (const k of keys) {
      if (this.hub.getEntry(k)) count++;
    }
    return count;
  }

  private execExpire(key: string, sec: number): number {
    const e = this.hub.getEntry(key);
    if (!e) return 0;
    if (!Number.isFinite(sec) || sec <= 0) {
      this.hub.entries.delete(key);
      return 1;
    }
    e.expiresAt = Date.now() + sec * 1000;
    return 1;
  }

  private execPexpire(key: string, ms: number): number {
    const e = this.hub.getEntry(key);
    if (!e) return 0;
    if (!Number.isFinite(ms) || ms <= 0) {
      this.hub.entries.delete(key);
      return 1;
    }
    e.expiresAt = Date.now() + ms;
    return 1;
  }

  private execPttl(key: string): number {
    const e = this.hub.getEntry(key);
    if (!e) return -2;
    if (e.expiresAt === null) return -1;
    return Math.max(0, e.expiresAt - Date.now());
  }

  private execTtl(key: string): number {
    const pt = this.execPttl(key);
    if (pt < 0) return pt;
    return Math.ceil(pt / 1000);
  }

  private execPersist(key: string): number {
    const e = this.hub.getEntry(key);
    if (!e || e.expiresAt === null) return 0;
    e.expiresAt = null;
    return 1;
  }

  private execIncrBy(key: string, delta: number): number {
    const e = this.hub.getEntry(key);
    const cur = e && e.kind === "str" ? Number(asStr(e.value)) : 0;
    const base = Number.isFinite(cur) ? cur : 0;
    const next = base + delta;
    this.hub.entries.set(key, {
      kind: "str",
      value: String(next),
      expiresAt: e ? e.expiresAt : null,
    });
    return next;
  }

  private ensureSet(key: string): Set<string> {
    const e = this.hub.getEntry(key);
    if (e && e.kind === "set") return e.value;
    const s = new Set<string>();
    this.hub.entries.set(key, { kind: "set", value: s, expiresAt: null });
    return s;
  }

  private ensureHash(key: string): Map<string, string> {
    const e = this.hub.getEntry(key);
    if (e && e.kind === "hash") return e.value;
    const m = new Map<string, string>();
    this.hub.entries.set(key, { kind: "hash", value: m, expiresAt: null });
    return m;
  }

  private ensureList(key: string): string[] {
    const e = this.hub.getEntry(key);
    if (e && e.kind === "list") return e.value;
    const l: string[] = [];
    this.hub.entries.set(key, { kind: "list", value: l, expiresAt: null });
    return l;
  }

  private ensureZset(key: string): Map<string, number> {
    const e = this.hub.getEntry(key);
    if (e && e.kind === "zset") return e.value;
    const z = new Map<string, number>();
    this.hub.entries.set(key, { kind: "zset", value: z, expiresAt: null });
    return z;
  }

  private execSadd(key: string, members: string[]): number {
    const s = this.ensureSet(key);
    let added = 0;
    for (const m of members) {
      const ms = String(m);
      if (!s.has(ms)) {
        s.add(ms);
        added++;
      }
    }
    return added;
  }

  private execSrem(key: string, members: string[]): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "set") return 0;
    let removed = 0;
    for (const m of members) {
      if (e.value.delete(String(m))) removed++;
    }
    if (e.value.size === 0) this.hub.entries.delete(key);
    return removed;
  }

  private execSmembers(key: string): string[] {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "set") return [];
    return [...e.value];
  }

  private execScard(key: string): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "set") return 0;
    return e.value.size;
  }

  private execSismember(key: string, member: string): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "set") return 0;
    return e.value.has(String(member)) ? 1 : 0;
  }

  private execHset(key: string, args: unknown[]): number {
    const h = this.ensureHash(key);
    let added = 0;
    if (args.length === 1 && typeof args[0] === "object" && args[0] !== null) {
      for (const [f, v] of Object.entries(args[0] as Record<string, unknown>)) {
        if (!h.has(f)) added++;
        h.set(f, String(v));
      }
      return added;
    }
    for (let i = 0; i + 1 < args.length; i += 2) {
      const f = String(args[i]);
      const v = String(args[i + 1]);
      if (!h.has(f)) added++;
      h.set(f, v);
    }
    return added;
  }

  private execHget(key: string, field: string): string | null {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "hash") return null;
    return e.value.get(String(field)) ?? null;
  }

  private execHmget(key: string, fields: string[]): (string | null)[] {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "hash") return fields.map(() => null);
    return fields.map((f) => e.value.get(String(f)) ?? null);
  }

  private execHgetall(key: string): Record<string, string> {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "hash") return {};
    const out: Record<string, string> = {};
    for (const [f, v] of e.value) out[f] = v;
    return out;
  }

  private execHdel(key: string, fields: string[]): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "hash") return 0;
    let removed = 0;
    for (const f of fields) {
      if (e.value.delete(String(f))) removed++;
    }
    if (e.value.size === 0) this.hub.entries.delete(key);
    return removed;
  }

  private execHlen(key: string): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "hash") return 0;
    return e.value.size;
  }

  private execLpush(key: string, vals: string[]): number {
    const l = this.ensureList(key);
    for (const v of vals) l.unshift(String(v));
    return l.length;
  }

  private execRpush(key: string, vals: string[]): number {
    const l = this.ensureList(key);
    for (const v of vals) l.push(String(v));
    return l.length;
  }

  private execLpop(key: string): string | null {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "list" || e.value.length === 0) return null;
    const v = e.value.shift() ?? null;
    if (e.value.length === 0) this.hub.entries.delete(key);
    return v;
  }

  private execRpop(key: string): string | null {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "list" || e.value.length === 0) return null;
    const v = e.value.pop() ?? null;
    if (e.value.length === 0) this.hub.entries.delete(key);
    return v;
  }

  private normalizeRange(len: number, start: number, stop: number): [number, number] {
    let s = start < 0 ? len + start : start;
    let e = stop < 0 ? len + stop : stop;
    if (s < 0) s = 0;
    if (e >= len) e = len - 1;
    return [s, e];
  }

  private execLrange(key: string, start: number, stop: number): string[] {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "list" || e.value.length === 0) return [];
    const [s, end] = this.normalizeRange(e.value.length, start, stop);
    if (s > end) return [];
    return e.value.slice(s, end + 1);
  }

  private execLtrim(key: string, start: number, stop: number): "OK" {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "list") return "OK";
    const [s, end] = this.normalizeRange(e.value.length, start, stop);
    if (s > end || e.value.length === 0) {
      this.hub.entries.delete(key);
    } else {
      e.value = e.value.slice(s, end + 1);
    }
    return "OK";
  }

  private execLlen(key: string): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "list") return 0;
    return e.value.length;
  }

  private execZadd(key: string, args: unknown[]): number {
    const z = this.ensureZset(key);
    let added = 0;
    for (let i = 0; i + 1 < args.length; i += 2) {
      const score = Number(args[i]);
      const member = String(args[i + 1]);
      if (!z.has(member)) added++;
      z.set(member, score);
    }
    return added;
  }

  private execZrem(key: string, members: string[]): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "zset") return 0;
    let removed = 0;
    for (const m of members) {
      if (e.value.delete(String(m))) removed++;
    }
    if (e.value.size === 0) this.hub.entries.delete(key);
    return removed;
  }

  private execZcard(key: string): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "zset") return 0;
    return e.value.size;
  }

  private sortedZ(key: string): Array<[string, number]> {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "zset") return [];
    return [...e.value.entries()].sort((a, b) => (a[1] - b[1]) || a[0].localeCompare(b[0]));
  }

  private execZrange(key: string, start: number, stop: number): string[] {
    const items = this.sortedZ(key);
    if (!items.length) return [];
    const [s, end] = this.normalizeRange(items.length, start, stop);
    if (s > end) return [];
    return items.slice(s, end + 1).map(([m]) => m);
  }

  private parseScoreBound(raw: string | number): { value: number; exclusive: boolean } {
    if (typeof raw === "number") return { value: raw, exclusive: false };
    const s = String(raw).trim();
    if (s === "-inf") return { value: -Infinity, exclusive: false };
    if (s === "+inf" || s === "inf") return { value: Infinity, exclusive: false };
    if (s.startsWith("(")) return { value: Number(s.slice(1)), exclusive: true };
    return { value: Number(s), exclusive: false };
  }

  private execZrangeByScore(
    key: string,
    minRaw: string | number,
    maxRaw: string | number,
  ): string[] {
    const min = this.parseScoreBound(minRaw);
    const max = this.parseScoreBound(maxRaw);
    return this.sortedZ(key)
      .filter(([, score]) => {
        const ge = min.exclusive ? score > min.value : score >= min.value;
        const le = max.exclusive ? score < max.value : score <= max.value;
        return ge && le;
      })
      .map(([m]) => m);
  }

  private execZremRangeByScore(
    key: string,
    minRaw: string | number,
    maxRaw: string | number,
  ): number {
    const e = this.hub.getEntry(key);
    if (!e || e.kind !== "zset") return 0;
    const min = this.parseScoreBound(minRaw);
    const max = this.parseScoreBound(maxRaw);
    let removed = 0;
    for (const [m, score] of [...e.value.entries()]) {
      const ge = min.exclusive ? score > min.value : score >= min.value;
      const le = max.exclusive ? score < max.value : score <= max.value;
      if (ge && le) {
        e.value.delete(m);
        removed++;
      }
    }
    if (e.value.size === 0) this.hub.entries.delete(key);
    return removed;
  }

  // ── Synchronous atomic helpers for single-process Lua parity ──

  atomicCompareExpire(key: string, owner: string, ttlSec: number): boolean {
    if (this.execGet(key) !== owner) return false;
    return this.execExpire(key, ttlSec) === 1;
  }

  atomicCompareDel(key: string, owner: string): boolean {
    if (this.execGet(key) !== owner) return false;
    return this.execDel([key]) > 0;
  }

  atomicIncrWithTtl(key: string, ttlSec: number): number {
    const n = this.execIncrBy(key, 1);
    if (n === 1 || this.execTtl(key) < 0) {
      this.execExpire(key, ttlSec);
    }
    return n;
  }

  // ── Async Redis API surface ──

  async get(key: string): Promise<string | null> {
    return this.execGet(key);
  }

  async getBuffer(key: string): Promise<Buffer | null> {
    return this.execGetBuffer(key);
  }

  async getdel(key: string): Promise<string | null> {
    const v = this.execGet(key);
    if (v !== null) this.execDel([key]);
    return v;
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.execGet(k));
  }

  async set(key: string, value: string | Buffer, ...args: unknown[]): Promise<"OK" | null> {
    return this.execSet(key, value, args);
  }

  async del(...keys: string[]): Promise<number> {
    return this.execDel(keys);
  }

  async exists(...keys: string[]): Promise<number> {
    return this.execExists(keys);
  }

  async expire(key: string, sec: number): Promise<number> {
    return this.execExpire(key, sec);
  }

  async pexpire(key: string, ms: number): Promise<number> {
    return this.execPexpire(key, ms);
  }

  async ttl(key: string): Promise<number> {
    return this.execTtl(key);
  }

  async pttl(key: string): Promise<number> {
    return this.execPttl(key);
  }

  async persist(key: string): Promise<number> {
    return this.execPersist(key);
  }

  async incr(key: string): Promise<number> {
    return this.execIncrBy(key, 1);
  }

  async incrby(key: string, delta: number): Promise<number> {
    return this.execIncrBy(key, delta);
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    return this.execSadd(key, members);
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    return this.execSrem(key, members);
  }

  async smembers(key: string): Promise<string[]> {
    return this.execSmembers(key);
  }

  async scard(key: string): Promise<number> {
    return this.execScard(key);
  }

  async sismember(key: string, member: string): Promise<number> {
    return this.execSismember(key, member);
  }

  async hset(key: string, ...args: unknown[]): Promise<number> {
    return this.execHset(key, args);
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.execHget(key, field);
  }

  async hmget(key: string, ...fields: string[]): Promise<(string | null)[]> {
    return this.execHmget(key, fields);
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.execHgetall(key);
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    return this.execHdel(key, fields);
  }

  async hlen(key: string): Promise<number> {
    return this.execHlen(key);
  }

  async lpush(key: string, ...vals: string[]): Promise<number> {
    return this.execLpush(key, vals);
  }

  async rpush(key: string, ...vals: string[]): Promise<number> {
    return this.execRpush(key, vals);
  }

  async lpop(key: string): Promise<string | null> {
    return this.execLpop(key);
  }

  async rpop(key: string): Promise<string | null> {
    return this.execRpop(key);
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.execLrange(key, start, stop);
  }

  async ltrim(key: string, start: number, stop: number): Promise<"OK"> {
    return this.execLtrim(key, start, stop);
  }

  async llen(key: string): Promise<number> {
    return this.execLlen(key);
  }

  async zadd(key: string, ...args: unknown[]): Promise<number> {
    return this.execZadd(key, args);
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    return this.execZrem(key, members);
  }

  async zcard(key: string): Promise<number> {
    return this.execZcard(key);
  }

  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.execZrange(key, start, stop);
  }

  async zrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
  ): Promise<string[]> {
    return this.execZrangeByScore(key, min, max);
  }

  async zremrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
  ): Promise<number> {
    return this.execZremRangeByScore(key, min, max);
  }

  async scan(cursor: string | number, ...args: unknown[]): Promise<[string, string[]]> {
    this.hub.sweepExpired();
    let matchPattern: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const flag = String(args[i] ?? "").toUpperCase();
      if (flag === "MATCH" && i + 1 < args.length) {
        matchPattern = String(args[++i]);
      } else if (flag === "COUNT" && i + 1 < args.length) {
        i++;
      }
    }
    const re = matchPattern ? globToRegex(matchPattern) : null;
    const allKeys = [...this.hub.entries.keys()].filter((k) => {
      if (!this.hub.getEntry(k)) return false;
      return re ? re.test(k) : true;
    });
    const startIdx = Number(cursor) || 0;
    if (startIdx > 0) return ["0", []];
    return ["0", allKeys];
  }

  async subscribe(...channels: string[]): Promise<number> {
    for (const ch of channels) {
      let set = this.hub.subscribers.get(ch);
      if (!set) {
        set = new Set();
        this.hub.subscribers.set(ch, set);
      }
      set.add(this);
      this.ownedChannels.add(ch);
    }
    return this.ownedChannels.size;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    const targets = channels.length ? channels : [...this.ownedChannels];
    for (const ch of targets) {
      const set = this.hub.subscribers.get(ch);
      if (set) {
        set.delete(this);
        if (set.size === 0) this.hub.subscribers.delete(ch);
      }
      this.ownedChannels.delete(ch);
    }
    return this.ownedChannels.size;
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.hub.publish(channel, String(message));
  }

  private createPipeline(): Record<string, unknown> {
    const ops: Array<() => unknown> = [];
    const self = this;
    const pipe: Record<string, unknown> = {
      get: (k: string) => { ops.push(() => self.execGet(k)); return pipe; },
      getBuffer: (k: string) => { ops.push(() => self.execGetBuffer(k)); return pipe; },
      getdel: (k: string) => { ops.push(() => { const v = self.execGet(k); if (v !== null) self.execDel([k]); return v; }); return pipe; },
      mget: (...keys: string[]) => { ops.push(() => keys.map((k) => self.execGet(k))); return pipe; },
      set: (k: string, v: string | Buffer, ...args: unknown[]) => { ops.push(() => self.execSet(k, v, args)); return pipe; },
      del: (...keys: string[]) => { ops.push(() => self.execDel(keys)); return pipe; },
      exists: (...keys: string[]) => { ops.push(() => self.execExists(keys)); return pipe; },
      expire: (k: string, s: number) => { ops.push(() => self.execExpire(k, s)); return pipe; },
      pexpire: (k: string, ms: number) => { ops.push(() => self.execPexpire(k, ms)); return pipe; },
      ttl: (k: string) => { ops.push(() => self.execTtl(k)); return pipe; },
      pttl: (k: string) => { ops.push(() => self.execPttl(k)); return pipe; },
      persist: (k: string) => { ops.push(() => self.execPersist(k)); return pipe; },
      incr: (k: string) => { ops.push(() => self.execIncrBy(k, 1)); return pipe; },
      incrby: (k: string, d: number) => { ops.push(() => self.execIncrBy(k, d)); return pipe; },
      sadd: (k: string, ...m: string[]) => { ops.push(() => self.execSadd(k, m)); return pipe; },
      srem: (k: string, ...m: string[]) => { ops.push(() => self.execSrem(k, m)); return pipe; },
      smembers: (k: string) => { ops.push(() => self.execSmembers(k)); return pipe; },
      scard: (k: string) => { ops.push(() => self.execScard(k)); return pipe; },
      sismember: (k: string, m: string) => { ops.push(() => self.execSismember(k, m)); return pipe; },
      hset: (k: string, ...a: unknown[]) => { ops.push(() => self.execHset(k, a)); return pipe; },
      hget: (k: string, f: string) => { ops.push(() => self.execHget(k, f)); return pipe; },
      hmget: (k: string, ...f: string[]) => { ops.push(() => self.execHmget(k, f)); return pipe; },
      hgetall: (k: string) => { ops.push(() => self.execHgetall(k)); return pipe; },
      hdel: (k: string, ...f: string[]) => { ops.push(() => self.execHdel(k, f)); return pipe; },
      hlen: (k: string) => { ops.push(() => self.execHlen(k)); return pipe; },
      lpush: (k: string, ...v: string[]) => { ops.push(() => self.execLpush(k, v)); return pipe; },
      rpush: (k: string, ...v: string[]) => { ops.push(() => self.execRpush(k, v)); return pipe; },
      lpop: (k: string) => { ops.push(() => self.execLpop(k)); return pipe; },
      rpop: (k: string) => { ops.push(() => self.execRpop(k)); return pipe; },
      lrange: (k: string, s: number, e: number) => { ops.push(() => self.execLrange(k, s, e)); return pipe; },
      ltrim: (k: string, s: number, e: number) => { ops.push(() => self.execLtrim(k, s, e)); return pipe; },
      llen: (k: string) => { ops.push(() => self.execLlen(k)); return pipe; },
      zadd: (k: string, ...a: unknown[]) => { ops.push(() => self.execZadd(k, a)); return pipe; },
      zrem: (k: string, ...m: string[]) => { ops.push(() => self.execZrem(k, m)); return pipe; },
      zcard: (k: string) => { ops.push(() => self.execZcard(k)); return pipe; },
      zrange: (k: string, s: number, e: number) => { ops.push(() => self.execZrange(k, s, e)); return pipe; },
      zrangebyscore: (k: string, a: string | number, b: string | number) => { ops.push(() => self.execZrangeByScore(k, a, b)); return pipe; },
      zremrangebyscore: (k: string, a: string | number, b: string | number) => { ops.push(() => self.execZremRangeByScore(k, a, b)); return pipe; },
      publish: (ch: string, msg: string) => { ops.push(() => self.hub.publish(ch, String(msg))); return pipe; },
      exec: async (): Promise<Array<[Error | null, unknown]>> => {
        const out: Array<[Error | null, unknown]> = [];
        for (const fn of ops) {
          try {
            out.push([null, fn()]);
          } catch (err) {
            out.push([err instanceof Error ? err : new Error(String(err)), null]);
          }
        }
        return out;
      },
    };
    return pipe;
  }

  pipeline(): Record<string, unknown> {
    return this.createPipeline();
  }

  multi(): Record<string, unknown> {
    return this.createPipeline();
  }
}
