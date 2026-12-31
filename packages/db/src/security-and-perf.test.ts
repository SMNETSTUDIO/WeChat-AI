import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import type { Redis } from "ioredis";
import { openDatabase, purgeExpiredRows } from "./client.js";
import { CacheLayer } from "./cache.js";
import { SnapshotCache, TtlCache } from "./hot-cache.js";
import { assertKeyPart, encodePeerKeyPart } from "./keys.js";
import { MemoryRedis } from "./memory-redis.js";
import {
  buildReleaseMeta,
  signReleaseMeta,
  verifyReleaseMetaSignature,
} from "./ota-repos.js";
import {
  acceptConnectRequest,
  blockUser,
  createConnectRequest,
  createP2PSession,
  getP2PSession,
  incrP2PRequestDay,
  setPrimaryBind,
} from "./p2p-repos.js";
import { MAX_PASSWORD_LEN, verifyPassword } from "./password.js";
import {
  countAdmins,
  createAppSession,
  createPersona,
  createSticker,
  destroyAppSession,
  getAppSession,
  getBotAccount,
  getBotCredentials,
  getBotCursor,
  getStickerBlob,
  insertMessage,
  listProactivePeersForBots,
  listRecentMessages,
  saveBotCredentials,
  setBotCursor,
  setPeerProactiveEnabled,
  approvePeer,
  ensurePeer,
  upsertBotAccount,
  upsertUser,
  deleteUserAccount,
} from "./repos.js";
import { decryptSecret, encryptSecret } from "./secret-crypto.js";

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

describe("PostgreSQL storage without Redis (MemoryRedis fallback)", () => {
  it("hashes session IDs, encrypts bot credentials, persists cursors, messages, stickers, and proactive peers", async () => {
    const prev = process.env.BOT_TOKEN_SECRET;
    process.env.BOT_TOKEN_SECRET = "test-bot-token-master-key";
    const db = openDatabase({ databaseUrl: "pglite://memory", redisUrl: "" });
    try {
      assert.equal(db.hasRedis, false);
      const health = await db.pingHealth();
      assert.equal(health.dbOk, true);
      assert.equal(health.redisConfigured, false);
      assert.equal(health.redisOk, true);

      // Users & single admin count
      const u1 = await upsertUser(
        db,
        { id: "u1", username: "alice", name: "Alice" },
        new Set(),
        { firstUserIsAdmin: true },
      );
      assert.equal(u1.is_admin, 1);
      assert.equal(await countAdmins(db, { excludeBanned: true }), 1);

      // Sessions stored hashed in PG
      const sid = await createAppSession(db, "u1", 3600);
      const rawSess = await db.pg.query<{ id_hash: string }>("SELECT id_hash FROM sessions");
      assert.equal(rawSess.rows.length, 1);
      assert.ok(rawSess.rows[0]!.id_hash.startsWith("h_"));
      assert.notEqual(rawSess.rows[0]!.id_hash, sid);
      assert.equal((await getAppSession(db, sid))?.userId, "u1");
      await destroyAppSession(db, sid);
      assert.equal(await getAppSession(db, sid), null);

      // Bot credentials encrypted at rest in PG
      const bot = await upsertBotAccount(db, {
        id: "b1",
        ownerUserId: "u1",
        displayName: "Test Bot",
      });
      assert.equal(bot.id, "b1");
      await saveBotCredentials(db, {
        botId: "b1",
        botToken: "plain-ilink-token-xyz",
        savedAt: new Date().toISOString(),
      });
      const rawCred = await db.pg.query<{ bot_token_enc: string }>(
        "SELECT bot_token_enc FROM bot_credentials WHERE bot_id = 'b1'",
      );
      assert.equal(rawCred.rows[0]!.bot_token_enc.includes("plain-ilink-token-xyz"), false);
      assert.equal(rawCred.rows[0]!.bot_token_enc.startsWith("enc:v2."), true);
      assert.equal((await getBotCredentials(db, "b1"))?.botToken, "plain-ilink-token-xyz");

      // Cursor flush persists to PG
      await setBotCursor(db, "b1", "cur_42");
      assert.equal(await getBotCursor(db, "b1"), "cur_42");
      await db.cursors.flush();
      db.cursors.forget("b1");
      assert.equal((await getBotAccount(db, "b1"))?.updates_cursor, "cur_42");

      // Peers & proactive query
      await ensurePeer(db, "b1", "p1", "Friend");
      await approvePeer(db, "b1", "p1");
      await setPeerProactiveEnabled(db, "b1", "p1", true);
      const proactiveMap = await listProactivePeersForBots(db, ["b1"]);
      assert.equal(proactiveMap.get("b1")?.length, 1);

      // Messages & monotonic user_count
      const m1 = await insertMessage(db, {
        botAccountId: "b1",
        peerId: "p1",
        role: "user",
        content: "hello",
      });
      assert.equal(m1.user_count, 1);
      const recent = await listRecentMessages(db, "b1", "p1", 10);
      assert.equal(recent.length, 1);
      assert.equal(recent[0]!.content, "hello");

      // Sticker binary BYTEA round-trip
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const sticker = await createSticker(db, {
        slug: "test-png",
        displayName: "Test PNG",
        mime: "image/png",
        ownerUserId: "u1",
        data: bytes,
      });
      const gotBlob = await getStickerBlob(db, sticker.id);
      assert.ok(gotBlob);
      assert.deepEqual(gotBlob, bytes);

      // Persona + cascade delete
      const persona = await createPersona(db, {
        slug: "p-u1-test",
        displayName: "P1",
        systemPrompt: "You are helpful.",
        ownerUserId: "u1",
        visibility: "private",
      });
      assert.ok(persona.published_version_id);
      assert.equal(await deleteUserAccount(db, "u1"), true);
      const remainingVers = await db.pg.query(
        "SELECT COUNT(*)::text AS cnt FROM persona_versions WHERE persona_id = $1",
        [persona.id],
      );
      assert.equal(Number(remainingVers.rows[0]!.cnt), 0);

      // purgeExpiredRows executes cleanly
      await purgeExpiredRows(db);
    } finally {
      await db.close();
      if (prev === undefined) delete process.env.BOT_TOKEN_SECRET;
      else process.env.BOT_TOKEN_SECRET = prev;
    }
  });
});

describe("p2p PostgreSQL transactions and blockUser third-party safety", () => {
  it("ends only relations between A and B without touching third-party sessions", async () => {
    const db = openDatabase({ databaseUrl: "pglite://memory", redisUrl: "" });
    try {
      await setPrimaryBind(db, {
        userId: "uA",
        username: "alice",
        botId: "bot1",
        peerId: "peerA",
        boundAt: "2026-01-01T00:00:00.000Z",
      });
      await setPrimaryBind(db, {
        userId: "uB",
        username: "bob",
        botId: "bot1",
        peerId: "peerB",
        boundAt: "2026-01-01T00:00:00.000Z",
      });
      const sessAC = await createP2PSession(
        db,
        { botId: "bot1", peerId: "peerA", userId: "uA", username: "alice" },
        { botId: "bot1", peerId: "peerC", userId: "uC", username: "carol" },
        3600,
      );
      const sessAB = await createP2PSession(
        db,
        { botId: "bot1", peerId: "peerA", userId: "uA", username: "alice" },
        { botId: "bot1", peerId: "peerB", userId: "uB", username: "bob" },
        3600,
      );

      const res = await blockUser(db, "uA", "uB");
      assert.deepEqual(res, { ok: true });
      assert.ok(await getP2PSession(db, sessAC.id));
      assert.equal(await getP2PSession(db, sessAB.id), null);

      // Atomic connect request + accept + daily counter
      const req = await createConnectRequest(
        db,
        { botId: "bot2", peerId: "p1", userId: "u1", username: "one" },
        { botId: "bot2", peerId: "p2", userId: "u2", username: "two" },
        600,
      );
      assert.equal(req.ok, true);
      const acc = await acceptConnectRequest(db, "bot2", "p2", 3600);
      assert.equal(acc.ok, true);
      assert.equal(await incrP2PRequestDay(db, "bot2", "p1"), 1);
      assert.equal(await incrP2PRequestDay(db, "bot2", "p1"), 2);
    } finally {
      await db.close();
    }
  });
});

describe("CacheLayer L2 behavior and fail-open", () => {
  it("supports JSON/negative/binary cache and fails open when Redis throws", async () => {
    const mem = new MemoryRedis() as unknown as Redis;
    const cache = new CacheLayer(mem, true);

    let loads = 0;
    const first = await cache.getOrLoad("k:1", 60, async () => ({ n: ++loads }));
    const second = await cache.getOrLoad("k:1", 60, async () => ({ n: ++loads }));
    assert.deepEqual(first, { n: 1 });
    assert.deepEqual(second, { n: 1 });
    assert.equal(loads, 1);

    // Negative cache sentinel
    assert.equal(await cache.getOrLoad("k:null", 60, async () => null), null);
    assert.equal((await cache.getJson("k:null")).hit, true);

    // Binary Buffer round-trip
    const bin = Buffer.from([0, 1, 2, 255, 128]);
    await cache.setBuffer("bin:1", bin, 60);
    assert.deepEqual(await cache.getBuffer("bin:1"), bin);

    // Fail-open when Redis throws
    const broken = {
      get: async () => {
        throw new Error("ECONNREFUSED");
      },
      set: async () => {
        throw new Error("ECONNREFUSED");
      },
      del: async () => {
        throw new Error("ECONNREFUSED");
      },
      getBuffer: async () => {
        throw new Error("ECONNREFUSED");
      },
    } as unknown as Redis;
    const failOpen = new CacheLayer(broken, true);
    assert.equal(await failOpen.getOrLoad("x", 60, async () => "pg-value"), "pg-value");
    assert.equal(await failOpen.getBuffer("x"), null);
    await failOpen.setJson("x", { a: 1 }, 60);
    await failOpen.del("x");
  });
});
