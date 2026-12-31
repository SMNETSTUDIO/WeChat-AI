import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Redis } from "ioredis";
import { openDatabase } from "./client.js";
import { MemoryRedis } from "./memory-redis.js";
import { migrateRedisToPostgres } from "./redis-to-pg.js";
import {
  getAppSession,
  getBotAccount,
  getBotCredentials,
  getPersonaBySlug,
  getPublishedPrompt,
  getStickerBlob,
  getStickerBySlug,
  getUserByUsername,
  listAuditLogs,
  listMemories,
  listRecentMessages,
  getUsageDayStats,
} from "./repos.js";
import { listWorkerWeights } from "./worker-fleet.js";

describe("migrateRedisToPostgres", () => {
  it("migrates legacy wa:* keys idempotently, verifies counts, and purges only persistent keys", async () => {
    const legacy = new MemoryRedis() as unknown as Redis;
    const now = "2026-12-01T00:00:00.000Z";

    // Seed legacy Redis keys
    await legacy.set(
      "wa:user:u1",
      JSON.stringify({
        id: "u1",
        username: "LegacyAdmin",
        name: "Admin",
        trust_level: 2,
        is_admin: 1,
        created_at: now,
        updated_at: now,
      }),
    );
    await legacy.set("wa:user:name:legacyadmin", "u1");
    await legacy.set(
      "wa:session:sess_raw_1",
      JSON.stringify({ userId: "u1", createdAt: now }),
      "EX",
      3600,
    );
    await legacy.set(
      "wa:bot:b1",
      JSON.stringify({
        id: "b1",
        owner_user_id: "u1",
        display_name: "Legacy Bot",
        status: "active",
        created_at: now,
        updated_at: now,
      }),
    );
    await legacy.set("wa:bot:b1:cursor", "cur_99");
    await legacy.set(
      "wa:bot:b1:creds",
      JSON.stringify({ botId: "b1", botToken: "tok_plain", savedAt: now }),
    );
    await legacy.set(
      "wa:persona:p1",
      JSON.stringify({
        id: "p1",
        slug: "legacy-cat",
        display_name: "Legacy Cat",
        description: "desc",
        is_default: 1,
        enabled: 1,
        published_version_id: "v1",
        owner_user_id: "system",
        visibility: "public",
        tags: ["cat"],
        use_count: 3,
        created_at: now,
        updated_at: now,
      }),
    );
    await legacy.set(
      "wa:pver:v1",
      JSON.stringify({
        id: "v1",
        persona_id: "p1",
        version: 1,
        system_prompt: "Meow!",
        created_at: now,
      }),
    );
    await legacy.set(
      "wa:peer:b1:wxid%3A1",
      JSON.stringify({
        id: "peer1",
        bot_account_id: "b1",
        peer_id: "wxid:1",
        display_name: "Alice",
        approved: 1,
        created_at: now,
      }),
    );
    await legacy.set("wa:asg:b1:wxid%3A1", "p1");
    await legacy.set("wa:ctx:b1:wxid%3A1", "ctx_abc");
    await legacy.set("wa:msgcount:b1:wxid%3A1", "5");
    await legacy.rpush(
      "wa:msgs:b1:wxid%3A1",
      JSON.stringify({
        id: "m1",
        bot_account_id: "b1",
        peer_id: "wxid:1",
        persona_id: "p1",
        role: "user",
        content: "hi",
        created_at: now,
      }),
    );
    await legacy.rpush(
      "wa:mem:b1:wxid%3A1:p1",
      JSON.stringify({
        id: "mem1",
        bot_account_id: "b1",
        peer_id: "wxid:1",
        persona_id: "p1",
        kind: "fact",
        content: "likes tea",
        created_at: now,
        updated_at: now,
      }),
    );
    const pngBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
    await legacy.set(
      "wa:sticker:s1",
      JSON.stringify({
        id: "s1",
        slug: "wave",
        display_name: "Wave",
        mime: "image/png",
        size_bytes: pngBytes.length,
        file_name: "s1.png",
        owner_user_id: "system",
        visibility: "public",
        review_status: "approved",
        enabled: 1,
        use_count: 1,
        created_at: now,
        updated_at: now,
      }),
    );
    await legacy.set("wa:sticker:s1:blob", pngBytes);
    await legacy.hset(
      "wa:usage:day:2026-12-01",
      "prompt_tokens",
      "10",
      "completion_tokens",
      "20",
      "total_tokens",
      "30",
      "requests",
      "1",
    );
    await legacy.lpush(
      "wa:audit",
      JSON.stringify({
        id: "a1",
        action: "test",
        actor: "u1",
        meta_json: "{}",
        created_at: now,
      }),
    );
    await legacy.hset(
      "wa:workers:weights",
      "w1",
      JSON.stringify({ workerId: "w1", percent: 200, updatedAt: now }),
    );
    // Ephemeral fleet key MUST survive purge
    await legacy.sadd("wa:workers:reg", "w1");
    await legacy.set("wa:bot:b1:lease", "w1");

    const db = openDatabase({ databaseUrl: "pglite://memory", redisUrl: "" });
    try {
      const dry = await migrateRedisToPostgres(legacy, db.pg, { dryRun: true });
      assert.equal(dry.counts.users, 1);
      assert.equal(dry.purgedKeys, 0);

      // Run twice for idempotency
      const first = await migrateRedisToPostgres(legacy, db.pg, { verify: true });
      assert.deepEqual(first.mismatches, []);
      const second = await migrateRedisToPostgres(legacy, db.pg, {
        verify: true,
        purgeLegacyRedis: true,
      });
      assert.deepEqual(second.mismatches, []);
      assert.ok(second.purgedKeys > 0);

      // Verify data in PG via normal repos
      assert.equal((await getUserByUsername(db, "legacyadmin"))?.id, "u1");
      assert.equal((await getAppSession(db, "sess_raw_1"))?.userId, "u1");
      assert.equal((await getBotAccount(db, "b1"))?.updates_cursor, "cur_99");
      assert.equal((await getBotCredentials(db, "b1"))?.botToken, "tok_plain");
      const persona = await getPersonaBySlug(db, "legacy-cat");
      assert.ok(persona);
      assert.equal(await getPublishedPrompt(db, persona.id), "Meow!");
      assert.equal((await listRecentMessages(db, "b1", "wxid:1", 10))[0]?.content, "hi");
      assert.equal((await listMemories(db, "b1", "wxid:1", "p1"))[0]?.content, "likes tea");
      const sticker = await getStickerBySlug(db, "wave");
      assert.ok(sticker);
      assert.deepEqual(await getStickerBlob(db, sticker.id), pngBytes);
      assert.equal((await getUsageDayStats(db, "2026-12-01")).total_tokens, 30);
      assert.equal((await listAuditLogs(db, 10))[0]?.id, "a1");
      assert.equal((await listWorkerWeights(db)).w1?.percent, 200);

      // Fleet keys preserved
      assert.deepEqual(await legacy.smembers("wa:workers:reg"), ["w1"]);
      assert.equal(await legacy.get("wa:bot:b1:lease"), "w1");
      // Legacy persistent user key purged
      assert.equal(await legacy.get("wa:user:u1"), null);
    } finally {
      await db.close();
    }
  });
});
