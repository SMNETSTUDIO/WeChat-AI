/**
 * Bundle cloudflare-worker/src/index.ts into cloudflare-worker/worker.js so the
 * single-file Dashboard bundle never drifts from the modular TypeScript source.
 *
 * Usage:
 *   node scripts/sync-cf-worker.mjs          # regenerate worker.js
 *   node scripts/sync-cf-worker.mjs --check  # exit 1 if worker.js is out of sync
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const entry = path.join(root, "cloudflare-worker", "src", "index.ts");
const outFile = path.join(root, "cloudflare-worker", "worker.js");
const checkOnly = process.argv.includes("--check");

async function loadEsbuild() {
  const candidates = [
    path.join(root, "node_modules", ".pnpm", "node_modules", "esbuild", "lib", "main.js"),
    path.join(root, "node_modules", "esbuild", "lib", "main.js"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return await import(pathToFileURL(c).href);
    }
  }
  return await import("esbuild");
}

async function main() {
  const esbuild = await loadEsbuild();
  const banner = [
    "// GENERATED FILE — DO NOT EDIT DIRECTLY.",
    "// Built from cloudflare-worker/src/index.ts via: node scripts/sync-cf-worker.mjs",
  ].join("\n");
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    write: false,
    banner: { js: banner },
    legalComments: "none",
  });
  const built = result.outputFiles[0].text;
  if (checkOnly) {
    const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
    if (existing !== built) {
      console.error(
        "cloudflare-worker/worker.js is out of sync with cloudflare-worker/src/*.ts.\n" +
          "Run: node scripts/sync-cf-worker.mjs",
      );
      process.exit(1);
    }
    console.log("OK: cloudflare-worker/worker.js is in sync");
    return;
  }
  fs.writeFileSync(outFile, built, "utf8");
  console.log(`Wrote ${path.relative(root, outFile)} (${built.length} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
