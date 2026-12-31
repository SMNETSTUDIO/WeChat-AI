import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./client.js";
import { isPlaceholderDatabaseUrl, redactDatabaseUrl } from "./pg-client.js";
import { seedPersonas } from "./seed.js";

function resolveRepoRoot(): string {
  let dir = path.resolve(process.cwd());
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
}

function loadEnvFile(file: string): void {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    const key = t.slice(0, i).trim();
    let val = t.slice(i + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

const root = resolveRepoRoot();
loadEnvFile(path.join(root, ".env"));

const databaseUrl = (process.env.DATABASE_URL ?? "").trim();
if (!databaseUrl || isPlaceholderDatabaseUrl(databaseUrl)) {
  console.error("[seed] DATABASE_URL is required (e.g. postgresql://user:pass@127.0.0.1:5432/wechat_ai)");
  process.exit(1);
}
const redisUrl = (process.env.REDIS_URL ?? "").trim();
console.log(`[pg] using ${redactDatabaseUrl(databaseUrl)}`);
console.log(
  redisUrl
    ? "[redis] optional cache configured"
    : "[redis] not configured (memory mode)",
);

const db = openDatabase({ databaseUrl, redisUrl });
try {
  const pong = await db.ping();
  console.log(`[pg] ${pong}`);
  await seedPersonas(db);
  console.log("Seeded personas into PostgreSQL");
} finally {
  await db.close();
}
