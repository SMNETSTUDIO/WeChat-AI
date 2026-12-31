import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import type { RedisStore } from "./client.js";
import { SnapshotCache, TtlCache } from "./hot-cache.js";
import { K, assertKeyPart, encodePeerKeyPart } from "./keys.js";
import {
  buildReleaseMeta,
  signReleaseMeta,
  verifyReleaseMetaSignature,
} from "./ota-repos.js";
import { blockUser } from "./p2p-repos.js";
import { MAX_PASSWORD_LEN, verifyPassword } from "./password.js";
import {
  createAppSession,
  destroyAppSession,
  getAppSession,
  getBotCredentials,
  saveBotCredentials,
} from "./repos.js";
import { decryptSecret, encryptSecret } from "./secret-crypto.js";

function createMockDb(): { db: RedisStore; kv: Map<string, string>; sets: Map<string, Set<string>> } {
  const kv = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const lists = new Map<string, string[]>();

  const execCmd = (op: string, args: unknown[]) => {
    switch (op) {
      case "get":
        return kv.get(String(args[0])) ?? null;
      case "set": {
        const key = String(args[0]);
        const val = String(args[1]);
        const hasNx = args.includes("NX");
        if (hasNx && kv.has(key)) return null;
        kv.set(key, val);
        return "OK";
      }
      case "del": {
        let n = 0;
        for (const a of args) {
          const k = String(a);
          if (kv.delete(k)) n++;
          if (sets.delete(k)) n++;
          if (lists.delete(k)) n++;
        }
        return n;
      }
      case "mget":
        return args.map((a) => kv.get(String(a)) ?? null);
      case "sadd": {
        const k = String(args[0]);
        let s = sets.get(k);
        if (!s) {
          s = new Set();
          sets.set(k, s);
        }
        let n = 0;
        for (const m of args.slice(1)) {
          const ms = String(m);
          if (!s.has(ms)) {
            s.add(ms);
            n++;
          }
        }
        return n;
      }
      case "srem": {
        const s = sets.get(String(args[0]));
        if (!s) return 0;
        let n = 0;
        for (const m of args.slice(1)) {
          if (s.delete(String(m))) n++;
        }
        return n;
      }
      case "smembers":
        return [...(sets.get(String(args[0])) ?? [])];
      case "exists": {
        const k = String(args[0]);
        return kv.has(k) || sets.has(k) || lists.has(k) ? 1 : 0;
      }
      case "expire":
        return 1;
      case "incr": {
        const k = String(args[0]);
        const n = Number(kv.get(k) ?? "0") + 1;
        kv.set(k, String(n));
        return n;
      }
      default:
        return null;
    }
  };

  const redis = {
    get: async (k: string) => execCmd("get", [k]),
    set: async (...args: unknown[]) => execCmd("set", args),
    del: async (...args: unknown[]) => execCmd("del", args),
    mget: async (...args: unknown[]) => execCmd("mget", args),
    sadd: async (...args: unknown[]) => execCmd("sadd", args),
    srem: async (...args: unknown[]) => execCmd("srem", args),
    smembers: async (k: string) => execCmd("smembers", [k]),
    exists: async (k: string) => execCmd("exists", [k]),
    expire: async (...args: unknown[]) => execCmd("expire", args),
    incr: async (k: string) => execCmd("incr", [k]),
    pipeline() {
      const ops: Array<[string, unknown[]]> = [];
      const p: Record<string, (...a: unknown[]) => unknown> = {
        exec: async () => ops.map(([op, a]) => [null, execCmd(op, a)]),
      };
      for (const op of ["get", "set", "del", "sadd", "srem", "expire", "exists", "smembers", "scard"]) {
        p[op] = (...a: unknown[]) => {
          ops.push([op, a]);
          return p;
        };
      }
      return p;
    },
  };

  const db = {
    redis,
    getJson: async <T>(k: string): Promise<T | null> => {
      const raw = kv.get(k);
      return raw ? (JSON.parse(raw) as T) : null;
    },
    setJson: async (k: string, v: unknown) => {
      kv.set(k, JSON.stringify(v));
    },
    del: async (...keys: string[]) => {
      execCmd("del", keys);
    },
    mgetStrings: async (keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    mgetJson: async <T>(keys: string[]) =>
      keys.map((k) => {
        const raw = kv.get(k);
        return raw ? (JSON.parse(raw) as T) : null;
      }),
  } as unknown as RedisStore;

  return { db, kv, sets };
}

describe("keys collision guards", () => {
  it("rejects delimiters and glob/control chars in assertKeyPart", () => {
    assert.equal(assertKeyPart("user_123", "userId"), "user_123");
    assert.throws(() => assertKeyPart("", "userId"));
    assert.throws(() => assertKeyPart("a:b", "userId"));
    assert.throws(() => assertKeyPart("a*b", "userId"));
    assert.throws(() => assertKeyPart("a\nb", "userId"));
  });

  it("encodes peer IDs only when containing : or %", () => {
    assert.equal(encodePeerKeyPart("wxid_abc@im.wechat"), "wxid_abc@im.wechat");
    assert.equal(encodePeerKeyPart("foo:bar%baz"), "foo%3Abar%25baz");
    assert.throws(() => encodePeerKeyPart(""));
  });
});

describe("hot-cache safety", () => {
  it("guards NaN TTL and performs LRU eviction", () => {
    const cache = new TtlCache<number>(Number.NaN, 32);
    for (let i = 0; i < 32; i++) cache.set(`k${i}`, i);
    // Refresh k0 so k1 becomes oldest.
    assert.equal(cache.get("k0"), 0);
    cache.set("k32", 32);
    assert.equal(cache.get("k0"), 0);
    assert.equal(cache.get("k1"), undefined);
  });

  it("prevents stale in-flight SnapshotCache load from overwriting invalidate()", async () => {
    let call = 0;
    let resolveFirst!: (v: string) => void;
    const snap = new SnapshotCache<string>(10_000);
    const p1 = snap.get(() => {
      call++;
      return new Promise<string>((resolve) => {
        resolveFirst = resolve;
      });
    });
    snap.invalidate();
    const p2 = snap.get(async () => {
      call++;
      return "fresh";
    });
    resolveFirst("stale");
    assert.equal(await p1, "stale");
    assert.equal(await p2, "fresh");
    assert.equal(await snap.get(async () => "never"), "fresh");
    assert.equal(call, 2);
  });
});

describe("secret-crypto v2 AAD and key rotation", () => {
  it("enforces AAD and supports comma-separated key rotation", () => {
    const enc = encryptSecret("tok-secret-1", "new-master-key-01", { aad: "bot:b1" });
    assert.ok(enc.startsWith("v2."));
    assert.equal(
      decryptSecret(enc, "new-master-key-01", { aad: "bot:b1" }),
      "tok-secret-1",
    );
    assert.throws(() => decryptSecret(enc, "new-master-key-01", { aad: "bot:b2" }));

    const oldEnc = encryptSecret("tok-old", "old-master-key-01", { aad: "bot:b1" });
    assert.equal(
      decryptSecret(oldEnc, "new-master-key-01,old-master-key-01", { aad: "bot:b1" }),
      "tok-old",
    );
  });
});

describe("password MAX_PASSWORD_LEN", () => {
  it("rejects passwords exceeding MAX_PASSWORD_LEN immediately", async () => {
    const huge = "a".repeat(MAX_PASSWORD_LEN + 1);
    assert.equal(await verifyPassword(huge, "scrypt$32768$8$1$AA$BB"), false);
  });
});

describe("ota-repos Ed25519 signing", () => {
  it("signs and verifies release metadata and rejects tampering", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const meta = buildReleaseMeta({
      version: "1.2.3",
      files: [{ path: "apps/api/src/a.ts", sha256: "a".repeat(64), size: 12 }],
    });
    const signature = signReleaseMeta(meta, privPem);
    const signed = { ...meta, signature };
    assert.ok(signed.signature);
    assert.equal(verifyReleaseMetaSignature(signed, pubPem), true);

    const tampered = { ...signed, packSha256: "b".repeat(64) };
    assert.equal(verifyReleaseMetaSignature(tampered, pubPem), false);
  });
});

describe("repos hashed sessions and encrypted bot credentials", () => {
  it("hashes session IDs in Redis while returning raw sid", async () => {
    const { db, kv } = createMockDb();
    const sid = await createAppSession(db, "u1", 3600);
    assert.equal(kv.has(K.session(sid)), false);
    const sess = await getAppSession(db, sid);
    assert.equal(sess?.userId, "u1");
    await destroyAppSession(db, sid);
    assert.equal(await getAppSession(db, sid), null);
  });

  it("encrypts botToken at rest when BOT_TOKEN_SECRET is configured", async () => {
    const prev = process.env.BOT_TOKEN_SECRET;
    process.env.BOT_TOKEN_SECRET = "test-bot-token-master-key";
    try {
      const { db, kv } = createMockDb();
      await saveBotCredentials(db, {
        botId: "b1",
        botToken: "plain-ilink-token-xyz",
        savedAt: new Date().toISOString(),
      });
      const raw = kv.get(K.botCreds("b1")) ?? "";
      assert.equal(raw.includes("plain-ilink-token-xyz"), false);
      assert.equal(raw.includes("botTokenEnc"), true);
      const loaded = await getBotCredentials(db, "b1");
      assert.equal(loaded?.botToken, "plain-ilink-token-xyz");
    } finally {
      if (prev === undefined) delete process.env.BOT_TOKEN_SECRET;
      else process.env.BOT_TOKEN_SECRET = prev;
    }
  });
});

describe("p2p blockUser third-party safety", () => {
  it("ends only relations between A and B without touching third-party sessions", async () => {
    const { db, kv } = createMockDb();
    await db.setJson(K.bindUser("uA"), {
      userId: "uA",
      botId: "bot1",
      peerId: "peerA",
      boundAt: "2026-01-01T00:00:00Z",
    });
    await db.setJson(K.bindUser("uB"), {
      userId: "uB",
      botId: "bot1",
      peerId: "peerB",
      boundAt: "2026-01-01T00:00:00Z",
    });
    // Session between uA and uC (third party) must NOT be deleted!
    await db.setJson(K.p2pSession("sessAC"), {
      id: "sessAC",
      a: { botId: "bot1", peerId: "peerA", userId: "uA" },
      b: { botId: "bot1", peerId: "peerC", userId: "uC" },
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
      lastMessageAt: "2026-01-01T00:00:00Z",
    });
    kv.set(K.p2pPeer("bot1", "peerA"), "sessAC");
    kv.set(K.p2pPeer("bot1", "peerC"), "sessAC");

    await blockUser(db, "uA", "uB");

    const stillActive = await db.getJson<{ status: string }>(K.p2pSession("sessAC"));
    assert.equal(stillActive?.status, "active");
    assert.equal(kv.get(K.p2pPeer("bot1", "peerA")), "sessAC");
  });
});
