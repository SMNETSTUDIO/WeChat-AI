import { Redis } from "ioredis";
import { buildRedisOptions, isPlaceholderRedisUrl } from "./client.js";
import {
  createSqlClient,
  isPlaceholderDatabaseUrl,
  redactDatabaseUrl,
} from "./pg-client.js";
import { migrateRedisToPostgres } from "./redis-to-pg.js";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const verify = args.has("--verify") || args.has("--purge-legacy-redis");
const purgeLegacyRedis = args.has("--purge-legacy-redis");

const databaseUrl = (process.env.DATABASE_URL ?? "").trim();
const redisUrl = (process.env.REDIS_URL ?? "").trim();

if (!databaseUrl || isPlaceholderDatabaseUrl(databaseUrl)) {
  console.error("[from-redis] DATABASE_URL is required");
  process.exit(1);
}
if (!redisUrl || isPlaceholderRedisUrl(redisUrl)) {
  console.error("[from-redis] REDIS_URL is required to read legacy Redis data");
  process.exit(1);
}

console.log(`[from-redis] target PG: ${redactDatabaseUrl(databaseUrl)}`);
console.log(
  `[from-redis] mode: dryRun=${dryRun} verify=${verify} purgeLegacyRedis=${purgeLegacyRedis}`,
);

const { url, options } = buildRedisOptions(redisUrl);
const redis = new Redis(url, options);
const pg = createSqlClient(databaseUrl);

try {
  await redis.ping();
  await pg.ping();
  const report = await migrateRedisToPostgres(redis, pg, {
    dryRun,
    verify,
    purgeLegacyRedis,
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.mismatches.length > 0) {
    console.error("[from-redis] verification mismatches detected!");
    process.exitCode = 1;
  }
} finally {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
  await pg.close();
}
