import { openDatabase } from "./client.js";
import { isPlaceholderDatabaseUrl, redactDatabaseUrl } from "./pg-client.js";
import { seedPersonas } from "./seed.js";

const databaseUrl = (process.env.DATABASE_URL ?? "").trim();
if (!databaseUrl || isPlaceholderDatabaseUrl(databaseUrl)) {
  console.error("[migrate] DATABASE_URL is required (e.g. postgresql://user:pass@127.0.0.1:5432/wechat_ai)");
  process.exit(1);
}
const redisUrl = (process.env.REDIS_URL ?? "").trim();

console.log(`[pg] migrating ${redactDatabaseUrl(databaseUrl)}`);
console.log(
  redisUrl
    ? "[redis] optional cache configured"
    : "[redis] not configured (memory mode)",
);

const db = openDatabase({ databaseUrl, redisUrl });
try {
  await db.ping();
  await seedPersonas(db);
  console.log("Migrated PostgreSQL schema and seeded personas");
} finally {
  await db.close();
}
