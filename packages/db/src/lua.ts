import type { RedisStore } from "./client.js";

/** Atomic GET + DEL (uses Redis Lua so single-use tokens never double-spend). */
const LUA_GET_DEL = `
local v = redis.call("GET", KEYS[1])
if not v then return nil end
redis.call("DEL", KEYS[1])
return v
`;

/** Atomic compare-and-EXPIRE (returns 1 if renewed, 0 if ownership lost). */
const LUA_RENEW_LOCK = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

/** Atomic compare-and-DEL (returns 1 if deleted, 0 if ownership lost). */
const LUA_RELEASE_LOCK = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

/** Atomic INCR + EXPIRE-if-no-TTL (prevents immortal counter keys on crash). */
const LUA_INCR_WITH_TTL = `
local n = redis.call("INCR", KEYS[1])
if n == 1 or redis.call("TTL", KEYS[1]) < 0 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
return n
`;

/** Atomic batch lease renewal: KEYS = lease keys, ARGV = [workerId, ttlSec]. Returns array of 1/0. */
const LUA_RENEW_LEASES = `
local out = {}
local owner = ARGV[1]
local ttl = tonumber(ARGV[2])
for i = 1, #KEYS do
  if redis.call("GET", KEYS[i]) == owner then
    redis.call("EXPIRE", KEYS[i], ttl)
    out[i] = 1
  else
    out[i] = 0
  end
end
return out
`;

/** Atomic batch lease release: KEYS = lease keys, ARGV = [workerId]. Returns array of 1/0. */
const LUA_RELEASE_LEASES = `
local out = {}
local owner = ARGV[1]
for i = 1, #KEYS do
  if redis.call("GET", KEYS[i]) == owner then
    redis.call("DEL", KEYS[i])
    out[i] = 1
  else
    out[i] = 0
  end
end
return out
`;

/** Atomic single-use invite consume + index SREM. */
const LUA_CONSUME_INVITE = `
local raw = redis.call("GET", KEYS[1])
if not raw then return nil end
redis.call("DEL", KEYS[1])
local ok, rec = pcall(cjson.decode, raw)
if ok and rec and rec.inviterUserId then
  redis.call("SREM", "wa:invites:by:" .. tostring(rec.inviterUserId), ARGV[1])
end
return raw
`;

/** Atomic invite creation with pending cap + sliding-window quota enforcement. */
const LUA_CREATE_INVITE = `
local pending = redis.call("SCARD", KEYS[2])
local maxPending = tonumber(ARGV[4])
if maxPending > 0 and pending >= maxPending then
  return {"ERR_PENDING", tostring(pending)}
end
local quotaMax = tonumber(ARGV[5])
local windowMs = tonumber(ARGV[6])
local nowMs = tonumber(ARGV[7])
if quotaMax > 0 and windowMs > 0 then
  redis.call("ZREMRANGEBYSCORE", KEYS[3], 0, nowMs - windowMs)
  local used = redis.call("ZCARD", KEYS[3])
  if used >= quotaMax then
    return {"ERR_QUOTA", tostring(used)}
  end
end
local ok = redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2]), "NX")
if not ok then
  return {"ERR_COLLISION", "0"}
end
redis.call("SADD", KEYS[2], ARGV[3])
if quotaMax > 0 and windowMs > 0 then
  redis.call("ZADD", KEYS[3], nowMs, ARGV[8])
  redis.call("PEXPIRE", KEYS[3], windowMs + 3600000)
end
return {"OK", ARGV[3]}
`;

interface MemoryAtomicRedis {
  isMemoryRedis: true;
  atomicCompareExpire(key: string, owner: string, ttlSec: number): boolean;
  atomicCompareDel(key: string, owner: string): boolean;
  atomicIncrWithTtl(key: string, ttlSec: number): number;
}

function asMemoryAtomic(db: RedisStore): MemoryAtomicRedis | null {
  const r = db.redis as unknown as Partial<MemoryAtomicRedis>;
  return r && r.isMemoryRedis === true && typeof r.atomicCompareDel === "function"
    ? (r as MemoryAtomicRedis)
    : null;
}

function hasEval(db: RedisStore): boolean {
  return typeof (db.redis as unknown as { eval?: unknown }).eval === "function";
}

export async function atomicGetDel(
  db: RedisStore,
  key: string,
): Promise<string | null> {
  if (hasEval(db)) {
    const res = await db.redis.eval(LUA_GET_DEL, 1, key);
    return typeof res === "string" ? res : null;
  }
  const getdel = (db.redis as unknown as { getdel?: (k: string) => Promise<string | null> }).getdel;
  if (typeof getdel === "function") return getdel.call(db.redis, key);
  const raw = await db.redis.get(key);
  if (raw != null) await db.redis.del(key);
  return raw;
}

export async function atomicRenewLock(
  db: RedisStore,
  key: string,
  owner: string,
  ttlSec: number,
): Promise<boolean> {
  const ttl = Math.max(1, Math.floor(ttlSec));
  const mem = asMemoryAtomic(db);
  if (mem) return mem.atomicCompareExpire(key, owner, ttl);
  if (hasEval(db)) {
    const res = await db.redis.eval(LUA_RENEW_LOCK, 1, key, owner, String(ttl));
    return Number(res) === 1;
  }
  const cur = await db.redis.get(key);
  if (cur !== owner) return false;
  await db.redis.set(key, owner, "EX", ttl);
  return true;
}

export async function atomicReleaseLock(
  db: RedisStore,
  key: string,
  owner: string,
): Promise<boolean> {
  const mem = asMemoryAtomic(db);
  if (mem) return mem.atomicCompareDel(key, owner);
  if (hasEval(db)) {
    const res = await db.redis.eval(LUA_RELEASE_LOCK, 1, key, owner);
    return Number(res) === 1;
  }
  const cur = await db.redis.get(key);
  if (cur !== owner) return false;
  await db.redis.del(key);
  return true;
}

export async function atomicIncrWithTtl(
  db: RedisStore,
  key: string,
  ttlSec: number,
): Promise<number> {
  const ttl = Math.max(1, Math.floor(ttlSec));
  const mem = asMemoryAtomic(db);
  if (mem) return mem.atomicIncrWithTtl(key, ttl);
  if (hasEval(db)) {
    const res = await db.redis.eval(LUA_INCR_WITH_TTL, 1, key, String(ttl));
    return Number(res);
  }
  const n = await db.redis.incr(key);
  if (n === 1) await db.redis.expire(key, ttl);
  return n;
}

export async function atomicRenewLeasesBatch(
  db: RedisStore,
  keys: string[],
  owner: string,
  ttlSec: number,
): Promise<boolean[]> {
  if (!keys.length) return [];
  const ttl = Math.max(1, Math.floor(ttlSec));
  const mem = asMemoryAtomic(db);
  if (mem) return keys.map((k) => mem.atomicCompareExpire(k, owner, ttl));
  if (hasEval(db)) {
    const res = (await db.redis.eval(
      LUA_RENEW_LEASES,
      keys.length,
      ...keys,
      owner,
      String(ttl),
    )) as number[];
    return keys.map((_, i) => Number(res?.[i] ?? 0) === 1);
  }
  const owners = await db.mgetStrings(keys);
  const ok: boolean[] = new Array(keys.length);
  const pipe = db.redis.pipeline();
  let queued = 0;
  for (let i = 0; i < keys.length; i++) {
    if (owners[i] === owner) {
      pipe.set(keys[i]!, owner, "EX", ttl);
      ok[i] = true;
      queued++;
    } else {
      ok[i] = false;
    }
  }
  if (queued) await pipe.exec();
  return ok;
}

export async function atomicReleaseLeasesBatch(
  db: RedisStore,
  keys: string[],
  owner: string,
): Promise<boolean[]> {
  if (!keys.length) return [];
  const mem = asMemoryAtomic(db);
  if (mem) return keys.map((k) => mem.atomicCompareDel(k, owner));
  if (hasEval(db)) {
    const res = (await db.redis.eval(
      LUA_RELEASE_LEASES,
      keys.length,
      ...keys,
      owner,
    )) as number[];
    return keys.map((_, i) => Number(res?.[i] ?? 0) === 1);
  }
  const owners = await db.mgetStrings(keys);
  const toDel: string[] = [];
  const ok = owners.map((cur, i) => {
    if (cur === owner) {
      toDel.push(keys[i]!);
      return true;
    }
    return false;
  });
  if (toDel.length) await db.del(...toDel);
  return ok;
}

export async function atomicConsumeInvite(
  db: RedisStore,
  inviteKey: string,
  code: string,
): Promise<string | null> {
  if (hasEval(db)) {
    const res = await db.redis.eval(LUA_CONSUME_INVITE, 1, inviteKey, code);
    return typeof res === "string" ? res : null;
  }
  return atomicGetDel(db, inviteKey);
}

export async function atomicCreateInvite(
  db: RedisStore,
  args: {
    inviteKey: string;
    byUserKey: string;
    genLogKey: string;
    recJson: string;
    ttlSec: number;
    code: string;
    maxPending: number;
    quotaMax: number;
    windowMs: number;
    nowMs: number;
    member: string;
  },
): Promise<"OK" | "ERR_PENDING" | "ERR_QUOTA" | "ERR_COLLISION"> {
  if (hasEval(db)) {
    const res = (await db.redis.eval(
      LUA_CREATE_INVITE,
      3,
      args.inviteKey,
      args.byUserKey,
      args.genLogKey,
      args.recJson,
      String(args.ttlSec),
      args.code,
      String(args.maxPending),
      String(args.quotaMax),
      String(args.windowMs),
      String(args.nowMs),
      args.member,
    )) as [string, string];
    const tag = res?.[0];
    if (tag === "OK" || tag === "ERR_PENDING" || tag === "ERR_QUOTA") return tag;
    return "ERR_COLLISION";
  }
  const ok = await db.redis.set(args.inviteKey, args.recJson, "EX", args.ttlSec, "NX");
  if (ok !== "OK") return "ERR_COLLISION";
  await db.redis.sadd(args.byUserKey, args.code);
  if (args.quotaMax > 0 && args.windowMs > 0) {
    await db.redis.zadd(args.genLogKey, args.nowMs, args.member);
    await db.redis.zremrangebyscore(args.genLogKey, 0, args.nowMs - args.windowMs);
    await db.redis.pexpire(args.genLogKey, args.windowMs + 3600_000);
  }
  return "OK";
}

/** Atomically remove one memory row matching JSON id, returning remaining count (-1 if not found). */
const LUA_DELETE_MEMORY = `
local items = redis.call("LRANGE", KEYS[1], 0, -1)
local kept = {}
local found = 0
for i = 1, #items do
  local raw = items[i]
  local ok, row = pcall(cjson.decode, raw)
  if ok and row and tostring(row.id) == ARGV[1] then
    found = 1
  else
    kept[#kept + 1] = raw
  end
end
if found == 0 then return -1 end
redis.call("DEL", KEYS[1])
if #kept > 0 then
  local chunk = 200
  for i = 1, #kept, chunk do
    local last = math.min(i + chunk - 1, #kept)
    redis.call("RPUSH", KEYS[1], unpack(kept, i, last))
  end
end
return #kept
`;

export async function atomicDeleteMemory(
  db: RedisStore,
  key: string,
  memoryId: string,
): Promise<{ found: boolean; remaining: number }> {
  if (hasEval(db)) {
    const res = Number(await db.redis.eval(LUA_DELETE_MEMORY, 1, key, memoryId));
    if (res < 0) return { found: false, remaining: 0 };
    return { found: true, remaining: res };
  }
  const raw = await db.redis.lrange(key, 0, -1);
  if (!raw.length) return { found: false, remaining: 0 };
  const kept: string[] = [];
  let found = false;
  for (const r of raw) {
    try {
      const row = JSON.parse(r) as { id?: string };
      if (row.id === memoryId) {
        found = true;
        continue;
      }
      kept.push(r);
    } catch {
      kept.push(r);
    }
  }
  if (!found) return { found: false, remaining: raw.length };
  const pipe = db.redis.pipeline();
  pipe.del(key);
  if (kept.length) pipe.rpush(key, ...kept);
  await pipe.exec();
  return { found: true, remaining: kept.length };
}

/** Atomic read-owner, delete lease, and remove botId from previous owner's bot set. */
const LUA_FORCE_RELEASE_LEASE = `
local owner = redis.call("GET", KEYS[1])
redis.call("DEL", KEYS[1])
if owner and owner ~= "" then
  redis.call("SREM", ARGV[1] .. owner .. ARGV[2], ARGV[3])
end
return owner
`;

export async function atomicForceReleaseLease(
  db: RedisStore,
  leaseKey: string,
  workerBotsPrefix: string,
  workerBotsSuffix: string,
  botId: string,
): Promise<string | null> {
  if (hasEval(db)) {
    const res = await db.redis.eval(
      LUA_FORCE_RELEASE_LEASE,
      1,
      leaseKey,
      workerBotsPrefix,
      workerBotsSuffix,
      botId,
    );
    return typeof res === "string" ? res : null;
  }
  const owner = await db.redis.get(leaseKey);
  await db.redis.del(leaseKey);
  if (owner) {
    await db.redis.srem(`${workerBotsPrefix}${owner}${workerBotsSuffix}`, botId);
  }
  return owner;
}
