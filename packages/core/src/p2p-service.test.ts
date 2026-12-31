import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approvePeer,
  createBindCode,
  openDatabase,
  saveBotCredentials,
  setPrimaryBind,
  upsertBotAccount,
  upsertContextToken,
  upsertUser,
  nowIso,
} from "@wechat-ai/db";
import { P2PService, isP2PCommand, parseAtUsername } from "./p2p-service.js";

const databaseUrl = process.env.DATABASE_URL ?? "pglite://memory";
const redisUrl = process.env.REDIS_URL ?? "";

describe("P2P parse helpers", () => {
  it("parses whole-message @username only", () => {
    assert.equal(parseAtUsername("@alice"), "alice");
    assert.equal(parseAtUsername("  @Bob_1  "), "Bob_1");
    assert.equal(parseAtUsername("hello @alice"), null);
    assert.equal(parseAtUsername("@alice hi"), null);
  });

  it("detects p2p commands", () => {
    assert.equal(isP2PCommand("/绑定 ABC123"), true);
    assert.equal(isP2PCommand("/同意"), true);
    assert.equal(isP2PCommand("@user"), true);
    assert.equal(isP2PCommand("普通聊天"), false);
  });
});

describe("P2PService (Redis)", () => {
  async function withDb(
    t: { skip: (msg?: string) => void },
    fn: (db: ReturnType<typeof openDatabase>) => Promise<void>,
  ) {
    let db;
    try {
      db = openDatabase({ databaseUrl, redisUrl });
      await Promise.race([
        db.ping(),
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error("timeout")), 15000),
        ),
      ]);
    } catch {
      try {
        await db?.close();
      } catch {
        /* ignore */
      }
      t.skip("Redis not available");
      return;
    }
    try {
      await fn(db);
    } finally {
      await db.close();
    }
  }

  it("bind code once + whoami + unbind", async (t) => {
    await withDb(t, async (db) => {
      const suffix = Date.now().toString(36);
      const userId = `u_p2p_${suffix}`;
      const botId = `bot_p2p_${suffix}`;
      const peerId = `peer_a@im.wechat_${suffix}`;

      await upsertUser(
        db,
        { id: userId, username: `alice_${suffix}` },
        new Set(),
      );
      await upsertBotAccount(db, {
        id: botId,
        ownerUserId: userId,
        displayName: "p2p-bot",
        botToken: "tok",
      });
      await saveBotCredentials(db, {
        botId,
        botToken: "tok-secret",
        savedAt: nowIso(),
      });
      await approvePeer(db, botId, peerId);

      const codeRec = await createBindCode(db, userId, `alice_${suffix}`, 600);
      const svc = new P2PService(db);

      const bad = await svc.handleInbound({
        botId,
        peerId,
        text: "/绑定 WRONG1",
      });
      assert.equal(bad.handled, true);
      assert.match(bad.localReplies[0]!, /无效|过期/);

      const ok = await svc.handleInbound({
        botId,
        peerId,
        text: `/绑定 ${codeRec.code}`,
      });
      assert.equal(ok.handled, true);
      assert.match(ok.localReplies[0]!, /已绑定/);

      const again = await svc.handleInbound({
        botId,
        peerId,
        text: `/绑定 ${codeRec.code}`,
      });
      assert.match(again.localReplies[0]!, /无效|过期/);

      const who = await svc.handleInbound({
        botId,
        peerId,
        text: "/我的身份",
      });
      assert.match(who.localReplies[0]!, new RegExp(`alice_${suffix}`));

      const un = await svc.handleInbound({
        botId,
        peerId,
        text: "/解绑",
      });
      assert.match(un.localReplies[0]!, /解除/);
    });
  });

  it("request → accept → relay prefix → disconnect", async (t) => {
    await withDb(t, async (db) => {
      const suffix = Date.now().toString(36);
      const aliceId = `u_a_${suffix}`;
      const bobId = `u_b_${suffix}`;
      const botA = `bot_a_${suffix}`;
      const botB = `bot_b_${suffix}`;
      const peerA = `peer_a_${suffix}@im.wechat`;
      const peerB = `peer_b_${suffix}@im.wechat`;

      await upsertUser(db, { id: aliceId, username: `Alice_${suffix}` }, new Set());
      await upsertUser(db, { id: bobId, username: `Bob_${suffix}` }, new Set());

      for (const [botId, owner] of [
        [botA, aliceId],
        [botB, bobId],
      ] as const) {
        await upsertBotAccount(db, {
          id: botId,
          ownerUserId: owner,
          displayName: botId,
          botToken: "t",
        });
        await saveBotCredentials(db, {
          botId,
          botToken: `token-${botId}`,
          savedAt: nowIso(),
        });
      }

      await approvePeer(db, botA, peerA);
      await approvePeer(db, botB, peerB);
      await setPrimaryBind(db, {
        userId: aliceId,
        username: `Alice_${suffix}`,
        botId: botA,
        peerId: peerA,
        boundAt: nowIso(),
      });
      await setPrimaryBind(db, {
        userId: bobId,
        username: `Bob_${suffix}`,
        botId: botB,
        peerId: peerB,
        boundAt: nowIso(),
      });
      await upsertContextToken(db, botB, peerB, "ctx-bob");
      await upsertContextToken(db, botA, peerA, "ctx-alice");

      const svc = new P2PService(db, { maxRequestsPerDay: 50 });

      // fallthrough when unbound style message
      const fall = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: "你好呀",
      });
      assert.equal(fall.handled, false);

      // hello @user is NOT connect
      const notAt = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: `hello @Bob_${suffix}`,
      });
      assert.equal(notAt.handled, false);

      const req = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: `@Bob_${suffix}`,
      });
      assert.equal(req.handled, true);
      assert.match(req.localReplies[0]!, /对话请求/);
      assert.equal(req.remoteSends.length, 1);
      assert.equal(req.remoteSends[0]!.botId, botB);
      assert.match(req.remoteSends[0]!.text, /对话请求/);

      const accept = await svc.handleInbound({
        botId: botB,
        peerId: peerB,
        text: "/同意",
      });
      assert.equal(accept.handled, true);
      assert.match(accept.localReplies[0]!, /建立对话/);
      assert.equal(accept.remoteSends.length, 1);
      assert.equal(accept.remoteSends[0]!.botId, botA);

      const relay = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: "在吗朋友",
      });
      assert.equal(relay.handled, true);
      assert.equal(relay.localReplies.length, 0);
      assert.equal(relay.remoteSends.length, 1);
      assert.equal(
        relay.remoteSends[0]!.text,
        `[Alice_${suffix}] 在吗朋友`,
      );
      assert.equal(relay.remoteSends[0]!.botId, botB);

      const disc = await svc.handleInbound({
        botId: botB,
        peerId: peerB,
        text: "/断开",
      });
      assert.equal(disc.handled, true);
      assert.match(disc.localReplies[0]!, /断开/);
      assert.equal(disc.remoteSends[0]!.botId, botA);

      const after = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: "又回到角色扮演",
      });
      assert.equal(after.handled, false);
    });
  });

  it("rejects @ self and unreachable without context", async (t) => {
    await withDb(t, async (db) => {
      const suffix = Date.now().toString(36);
      const aliceId = `u_a2_${suffix}`;
      const bobId = `u_b2_${suffix}`;
      const botA = `bot_a2_${suffix}`;
      const botB = `bot_b2_${suffix}`;
      const peerA = `peer_a2_${suffix}`;
      const peerB = `peer_b2_${suffix}`;

      await upsertUser(db, { id: aliceId, username: `aa_${suffix}` }, new Set());
      await upsertUser(db, { id: bobId, username: `bb_${suffix}` }, new Set());
      await upsertBotAccount(db, {
        id: botA,
        ownerUserId: aliceId,
        displayName: "a",
        botToken: "t",
      });
      await upsertBotAccount(db, {
        id: botB,
        ownerUserId: bobId,
        displayName: "b",
        botToken: "t",
      });
      await saveBotCredentials(db, {
        botId: botA,
        botToken: "tokA",
        savedAt: nowIso(),
      });
      await saveBotCredentials(db, {
        botId: botB,
        botToken: "tokB",
        savedAt: nowIso(),
      });
      await approvePeer(db, botA, peerA);
      await approvePeer(db, botB, peerB);
      await setPrimaryBind(db, {
        userId: aliceId,
        username: `aa_${suffix}`,
        botId: botA,
        peerId: peerA,
        boundAt: nowIso(),
      });
      await setPrimaryBind(db, {
        userId: bobId,
        username: `bb_${suffix}`,
        botId: botB,
        peerId: peerB,
        boundAt: nowIso(),
      });
      // no context_token for bob → unreachable
      await upsertContextToken(db, botA, peerA, "ctx-a");

      const svc = new P2PService(db);
      const self = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: `@aa_${suffix}`,
      });
      assert.match(self.localReplies[0]!, /自己/);

      const unreach = await svc.handleInbound({
        botId: botA,
        peerId: peerA,
        text: `@bb_${suffix}`,
      });
      assert.match(unreach.localReplies[0]!, /暂时无法/);
    });
  });
});
