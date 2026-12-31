/**
 * Build an OTA release pack from the monorepo (file list + sha256 + optional Ed25519 signature).
 *
 *   pnpm release:pack
 *   node scripts/release-pack.mjs --sign-key ./ota-private.pem
 */
import { createHash, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyRootVersion, parseVersionArgs, repoRoot } from "./lib/version.mjs";

const root = repoRoot;

const ROOT_FILES = [
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
];

const DIR_PREFIXES = [
  "apps/api",
  "packages/core",
  "packages/db",
  "packages/ilink",
  "packages/llm",
  "scripts",
];

const DENY_SEG = new Set([
  "node_modules",
  "data",
  ".git",
  ".wa-update-staging",
  ".wa-backup",
  "dist",
  "coverage",
  ".ilink",
  "tokens",
  "ui-shots",
]);

const INSTALL_TRIGGERS = new Set([
  "pnpm-lock.yaml",
  "package.json",
  "pnpm-workspace.yaml",
  "apps/api/package.json",
  "packages/core/package.json",
  "packages/db/package.json",
  "packages/ilink/package.json",
  "packages/llm/package.json",
]);

function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseVersionArgs(argv, 2);
  } catch (e) {
    console.error(String(e?.message || e));
    process.exit(1);
  }

  const out = {
    version: parsed.version,
    bump: parsed.bump,
    write: parsed.write,
    outDir: path.join(root, "dist", "release"),
    signKeyFile: process.env.OTA_SIGNING_PRIVKEY_FILE || "",
    help: parsed.help,
  };

  for (let i = 0; i < parsed.rest.length; i++) {
    const a = parsed.rest[i];
    if (a === "--out" || a === "-o") {
      const next = parsed.rest[++i];
      if (!next) {
        console.error(`missing value for ${a}`);
        process.exit(1);
      }
      out.outDir = path.resolve(next);
    } else if (a === "--sign-key") {
      const next = parsed.rest[++i];
      if (!next) {
        console.error("missing value for --sign-key");
        process.exit(1);
      }
      out.signKeyFile = path.resolve(next);
    } else {
      console.error("unknown argument:", a);
      process.exit(1);
    }
  }

  if (out.help) {
    console.log(`Usage: node scripts/release-pack.mjs [options]

  (default)           bump patch on root package.json, write, then pack
  --bump patch|minor|major|none
  --no-bump           keep current package.json version
  --version X         set exact version (implies no auto-bump)
  --no-write          do not write package.json (pack only)
  --out dir           output root (default dist/release)
  --sign-key pem      sign manifest with Ed25519 private key PEM
`);
    process.exit(0);
  }

  return out;
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function isDenied(relPosix) {
  const lower = relPosix.toLowerCase();
  const segs = lower.split("/");
  const base = segs[segs.length - 1] || "";
  if (base.startsWith(".")) return true;
  if (/\.test\.(ts|tsx|js|mjs|cjs)$/i.test(base)) return true;
  if (/\.(db|db-wal|db-shm|sqlite|log|bak|pem|key|p12)$/i.test(base)) return true;
  for (const s of segs) {
    if (DENY_SEG.has(s) || (s.startsWith(".") && s !== ".")) return true;
  }
  return false;
}

function isAllowed(relPosix) {
  if (!relPosix || isDenied(relPosix)) return false;
  if (ROOT_FILES.includes(relPosix)) return true;
  for (const dir of DIR_PREFIXES) {
    if (relPosix !== dir && !relPosix.startsWith(dir + "/")) continue;
    if (dir.startsWith("packages/")) {
      const rest = relPosix.slice(dir.length + 1);
      if (rest === "package.json" || rest === "tsconfig.json") return true;
      if (rest.startsWith("src/")) return true;
      return false;
    }
    return true;
  }
  return false;
}

function walk(absDir, relPrefix, list) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const name = ent.name;
    if (DENY_SEG.has(name.toLowerCase()) || name.startsWith(".")) continue;
    const rel = (relPrefix ? `${relPrefix}/${name}` : name).replace(/\\/g, "/");
    const abs = path.join(absDir, name);
    if (ent.isDirectory()) walk(abs, rel, list);
    else if (ent.isFile() && isAllowed(rel)) list.push(rel);
  }
}

function computeSigningPayload(meta) {
  const fileLines = meta.files
    .map((f) => `${f.path}:${f.sha256}:${f.size}`)
    .sort()
    .join("\n");
  return Buffer.from(
    [
      `version:${meta.version}`,
      `createdAt:${meta.createdAt}`,
      `requiresInstall:${meta.requiresInstall ? "1" : "0"}`,
      `packSha256:${meta.packSha256}`,
      fileLines,
    ].join("\n"),
    "utf8",
  );
}

function main() {
  const args = parseArgs(process.argv);

  let version;
  try {
    ({ version } = applyRootVersion({
      version: args.version,
      bump: args.bump,
      write: args.write,
    }));
  } catch (e) {
    console.error(String(e?.message || e));
    process.exit(1);
  }

  const list = [];
  for (const f of ROOT_FILES) {
    const abs = path.join(root, f);
    if (fs.existsSync(abs) && isAllowed(f)) list.push(f);
  }
  for (const dir of DIR_PREFIXES) {
    const abs = path.join(root, ...dir.split("/"));
    if (fs.existsSync(abs)) walk(abs, dir, list);
  }
  list.sort();

  const files = [];
  let totalBytes = 0;
  let requiresInstall = false;

  for (const rel of list) {
    const abs = path.join(root, ...rel.split("/"));
    const buf = fs.readFileSync(abs);
    const hash = sha256(buf);
    files.push({
      path: rel,
      sha256: hash,
      size: buf.length,
      dataBase64: buf.toString("base64"),
    });
    totalBytes += buf.length;
    if (INSTALL_TRIGGERS.has(rel)) requiresInstall = true;
  }

  const packLines = files
    .map((f) => `${f.path}:${f.sha256}`)
    .sort()
    .join("\n");
  const packSha256 = sha256(Buffer.from(packLines, "utf8"));

  const manifest = {
    version,
    createdAt: new Date().toISOString(),
    files: files.map(({ path: p, sha256: h, size }) => ({
      path: p,
      sha256: h,
      size,
    })),
    requiresInstall,
    totalBytes,
    packSha256,
    fileCount: files.length,
  };

  if (args.signKeyFile) {
    const pem = fs.readFileSync(args.signKeyFile, "utf8");
    const sig = sign(null, computeSigningPayload(manifest), pem);
    manifest.signature = sig.toString("base64url");
  }

  const outDir = path.join(args.outDir, version);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
  fs.writeFileSync(
    path.join(outDir, "files.json"),
    JSON.stringify({
      version,
      createdAt: manifest.createdAt,
      signature: manifest.signature,
      files: files.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        size: f.size,
        dataBase64: f.dataBase64,
      })),
    }),
  );

  console.log(`Packed ${files.length} files (${totalBytes} bytes) → ${outDir}`);
  console.log(`version=${version} packSha256=${packSha256.slice(0, 12)}… signed=${Boolean(manifest.signature)}`);
  console.log(`requiresInstall=${requiresInstall}`);
}

main();
