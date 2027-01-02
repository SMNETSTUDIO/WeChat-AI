/**
 * Offline acceptance gate: typecheck + unit tests + CF worker sync/tests + structural checks.
 * Live PostgreSQL seed/diag runs automatically only when DATABASE_URL is configured.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args, env = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
    shell: false,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error) {
    console.error(`ERROR: ${cmd}: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error(`FAILED: ${cmd} ${args.join(" ")} (exit ${r.status})`);
    process.exit(r.status ?? 1);
  }
}

console.log("=== WeChat-AI offline acceptance ===");
console.log("root:", root);

run("pnpm", ["typecheck"]);
run("pnpm", ["test"]);
run(process.execPath, ["scripts/sync-cf-worker.mjs", "--check"]);
run(process.execPath, ["scripts/sync-site-docs.mjs", "--check"]);
run("pnpm", [
  "--filter",
  "@wechat-ai/api",
  "exec",
  "node",
  "--import",
  "tsx",
  "--test",
  "../../cloudflare-worker/src/worker.test.ts",
]);

if (
  process.env.DATABASE_URL &&
  !/YOUR_PG|YOUR_POSTGRES|YOUR_DB_PASSWORD|USER:PASSWORD@HOST/i.test(process.env.DATABASE_URL)
) {
  run("pnpm", ["db:seed"]);
  run("pnpm", ["diag"]);
} else {
  console.log("\n(skipping live db:seed/diag — DATABASE_URL not set)");
}

// structural checks
const required = [
  "apps/api/public/index.html",
  "apps/api/public/docs.html",
  "apps/api/public/app.html",
  "apps/api/public/admin.html",
  "apps/api/public/chatflow.html",
  "site/index.html",
  "site/docs.html",
  "site/docs-data.js",
  "docs/runbook.md",
  "docs/e2e-checklist.md",
  "docs/admin-api.md",
  "docs/ai-gateway.md",
  "docs/chatflow.md",
  "docs/adr/0001-ilink-direct.md",
  "packages/ilink/src/client.ts",
  "packages/core/src/chat-service.ts",
  "packages/core/src/chatflow/engine.ts",
  "packages/db/src/llm-provider-repos.ts",
  "cloudflare-worker/worker.js",
  "huggingface/wechat-ai-tools/app.py",
  "huggingface/wechat-ai-tools/Dockerfile",
];
for (const rel of required) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) {
    console.error("MISSING file:", rel);
    process.exit(1);
  }
  console.log("  ✓ file", rel);
}

console.log("\n=== OFFLINE ACCEPTANCE: PASS ===");
