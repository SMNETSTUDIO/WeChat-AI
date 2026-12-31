import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approvePeer,
  listMemories,
  listRecentMessages,
  openDatabase,
  replaceMemories,
  seedPersonas,
  setAssignment,
  setPeerProactiveEnabled,
  getPersonaBySlug,
  upsertBotAccount,
} from "@wechat-ai/db";
import type { LlmClient } from "@wechat-ai/llm";
import { ChatService } from "./chat-service.js";

const databaseUrl = process.env.DATABASE_URL ?? "pglite://memory";
const redisUrl = process.env.REDIS_URL ?? "";

class FakeLlm implements Pick<LlmClient, "chat" | "chatWithUsage"> {
  calls = 0;
  constructor(private reply: string | string[]) {}
  private next(): string {
    this.calls++;
    if (typeof this.reply === "string") return this.reply;
    const i = Math.min(this.calls - 1, this.reply.length - 1);
    return this.reply[i] ?? "";
  }
  async chat(): Promise<string> {
    return this.next();
  }
  async chatWithUsage(_messages?: unknown, _opts?: unknown) {
    return {
      text: this.next(),
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      model: "fake",
    };
  }
}

function asLlm(fake: FakeLlm): LlmClient {
  return fake as unknown as LlmClient;
}

describe("ChatService multi-user isolation (Redis)", () => {
  it("keeps separate memories per peer", async (t) => {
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
    await seedPersonas(db);
    const cat = (await getPersonaBySlug(db, "catgirl"))!;
    const botId = `bot_test_${Date.now()}`;
    await upsertBotAccount(db, {
      id: botId,
      ownerUserId: "u_test",
      displayName: "test",
      botToken: "test-token",
    });

    await approvePeer(db, botId, "user_a@im.wechat");
    await approvePeer(db, botId, "user_b@im.wechat");
    await setAssignment(db, botId, "user_a@im.wechat", cat.id);
    await setAssignment(db, botId, "user_b@im.wechat", cat.id);
    await replaceMemories(db, botId, "user_a@im.wechat", cat.id, ["A 喜欢草莓"]);
    await replaceMemories(db, botId, "user_b@im.wechat", cat.id, ["B 喜欢蓝莓"]);

    const memA = await listMemories(db, botId, "user_a@im.wechat", cat.id);
    const memB = await listMemories(db, botId, "user_b@im.wechat", cat.id);
    assert.equal(memA[0]?.content, "A 喜欢草莓");
    assert.equal(memB[0]?.content, "B 喜欢蓝莓");

    const chat = new ChatService(db, asLlm(new FakeLlm("喵～你好")), {
      allowUnapproved: false,
      memoryExtractEveryN: 999,
      // Keep isolation test free of second-pass filter coupling
      replyFilterEnabled: false,
    });
    const r1 = await chat.handleInbound({
      botAccountId: botId,
      peerId: "user_a@im.wechat",
      text: "嗨",
      contextToken: "tok-a",
    });
    assert.equal(r1.kind, "reply");
    await db.close();
  });

  it("handleInbound uses reply filter second LLM pass", async (t) => {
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
    await seedPersonas(db);
    const cat = (await getPersonaBySlug(db, "catgirl"))!;
    const botId = `bot_filter_${Date.now()}`;
    await upsertBotAccount(db, {
      id: botId,
      ownerUserId: "u_test",
      displayName: "test",
      botToken: "test-token",
    });
    await approvePeer(db, botId, "user_f@im.wechat");
    await setAssignment(db, botId, "user_f@im.wechat", cat.id);

    const fake = new FakeLlm([
      "好呀～想你了 下次见哦",
      JSON.stringify({ messages: ["好呀～", "想你了", "下次见哦"] }),
    ]);
    const chat = new ChatService(db, asLlm(fake), {
      allowUnapproved: false,
      memoryExtractEveryN: 999,
      replyFilterEnabled: true,
      stickersEnabled: false,
    });
    const r = await chat.handleInbound({
      botAccountId: botId,
      peerId: "user_f@im.wechat",
      text: "嗨",
      contextToken: "tok-f",
    });
    assert.equal(r.kind, "reply");
    assert.equal(fake.calls, 2, "primary + filter LLM");
    assert.ok(r.parts && r.parts.length >= 2, JSON.stringify(r.parts));
    assert.equal(r.bubblesFromJson, true);
    await db.close();
  });

  it("handleProactive skips without writing user message", async (t) => {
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
    await seedPersonas(db);
    const cat = (await getPersonaBySlug(db, "catgirl"))!;
    const botId = `bot_proactive_${Date.now()}`;
    await upsertBotAccount(db, {
      id: botId,
      ownerUserId: "u_test",
      displayName: "test",
      botToken: "test-token",
    });
    await approvePeer(db, botId, "user_p@im.wechat");
    await setAssignment(db, botId, "user_p@im.wechat", cat.id);
    await setPeerProactiveEnabled(db, botId, "user_p@im.wechat", true);

    const chat = new ChatService(
      db,
      asLlm(new FakeLlm('{"skip":true,"reason":"quiet"}')),
      {
        allowUnapproved: false,
        memoryExtractEveryN: 999,
        replyFilterEnabled: true,
      },
    );
    const r = await chat.handleProactive({
      botAccountId: botId,
      peerId: "user_p@im.wechat",
      contextToken: "tok-p",
      idleHours: 14,
    });
    assert.equal(r.kind, "skip");
    const hist = await listRecentMessages(db, botId, "user_p@im.wechat", 20);
    assert.equal(hist.length, 0);
    await db.close();
  });

  it("handleProactive stores assistant reply", async (t) => {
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
    await seedPersonas(db);
    const cat = (await getPersonaBySlug(db, "catgirl"))!;
    const botId = `bot_proactive2_${Date.now()}`;
    await upsertBotAccount(db, {
      id: botId,
      ownerUserId: "u_test",
      displayName: "test",
      botToken: "test-token",
    });
    await approvePeer(db, botId, "user_q@im.wechat");
    await setAssignment(db, botId, "user_q@im.wechat", cat.id);
    await setPeerProactiveEnabled(db, botId, "user_q@im.wechat", true);

    const fake = new FakeLlm([
      "想你啦 在干嘛喵",
      JSON.stringify({ messages: ["想你啦", "在干嘛喵"] }),
    ]);
    const chat = new ChatService(db, asLlm(fake), {
      allowUnapproved: false,
      memoryExtractEveryN: 999,
      replyFilterEnabled: true,
      stickersEnabled: false,
    });
    const r = await chat.handleProactive({
      botAccountId: botId,
      peerId: "user_q@im.wechat",
      contextToken: "tok-q",
      idleHours: 15,
    });
    assert.equal(r.kind, "reply");
    assert.equal(fake.calls, 2);
    assert.ok(r.parts && r.parts.length >= 1);
    const hist = await listRecentMessages(db, botId, "user_q@im.wechat", 20);
    assert.equal(hist.length, 1);
    assert.equal(hist[0]?.role, "assistant");
    await db.close();
  });

  it("handleInbound single-pass parses primary multi-bubble JSON (filter off)", async (t) => {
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
    await seedPersonas(db);
    const cat = (await getPersonaBySlug(db, "catgirl"))!;
    const botId = `bot_single_${Date.now()}`;
    await upsertBotAccount(db, {
      id: botId,
      ownerUserId: "u_test",
      displayName: "test",
      botToken: "test-token",
    });
    await approvePeer(db, botId, "user_s@im.wechat");
    await setAssignment(db, botId, "user_s@im.wechat", cat.id);

    const fake = new FakeLlm(
      JSON.stringify({
        messages: [
          "给你看～",
          { type: "sticker", slug: "wave" },
          "喜欢吗",
        ],
      }),
    );
    const chat = new ChatService(db, asLlm(fake), {
      allowUnapproved: false,
      memoryExtractEveryN: 999,
      // default path: no second-pass filter
      replyFilterEnabled: false,
      stickersEnabled: false,
    });
    const r = await chat.handleInbound({
      botAccountId: botId,
      peerId: "user_s@im.wechat",
      text: "嗨",
      contextToken: "tok-s",
    });
    assert.equal(r.kind, "reply");
    assert.equal(fake.calls, 1, "primary LLM only");
    assert.equal(r.bubblesFromJson, true);
    // stickersEnabled false → no catalog; dropDisallowedStickers drops unknown stickers
    assert.ok(r.parts && r.parts.length >= 2, JSON.stringify(r.parts));
    assert.ok(
      r.parts!.every((p) => p.kind === "text"),
      "without sticker catalog, stickers must be dropped",
    );
    assert.ok(
      !JSON.stringify(r.parts).includes('"type":"sticker"') ||
        r.parts!.some((p) => p.kind === "text" && p.text.includes("给你看")),
    );
    await db.close();
  });
});
