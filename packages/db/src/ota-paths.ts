/**
 * OTA path whitelist / validation shared by pack CLI and node apply.
 * Paths are POSIX-style relative to monorepo root (no leading slash).
 */

export const OTA_ROOT_FILES = [
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
] as const;

export const OTA_DIR_PREFIXES = [
  "apps/api/",
  "packages/core/",
  "packages/db/",
  "packages/ilink/",
  "packages/llm/",
  "scripts/",
] as const;

const DENY_SEGMENT = new Set([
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

const DENY_BASENAME = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".ds_store",
  ".npmrc",
]);

const DENY_EXT = new Set([
  ".db",
  ".db-wal",
  ".db-shm",
  ".sqlite",
  ".log",
  ".bak",
  ".pem",
  ".key",
  ".p12",
]);

export const OTA_INSTALL_TRIGGER_FILES = new Set([
  "pnpm-lock.yaml",
  "package.json",
  "pnpm-workspace.yaml",
  "apps/api/package.json",
  "packages/core/package.json",
  "packages/db/package.json",
  "packages/ilink/package.json",
  "packages/llm/package.json",
]);

/**
 * Normalize to POSIX relative path without leading `./` or `/`.
 * Returns null if path escapes, contains control chars, or is empty.
 */
export function normalizeOtaPath(input: string): string | null {
  if (!input || typeof input !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(input)) return null;
  const p = input.replace(/\\/g, "/").trim();
  if (!p || p.startsWith("/") || /^[a-zA-Z]:/.test(p)) return null;
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  if (!parts.length) return null;
  return parts.join("/");
}

export function isDeniedOtaPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const segs = lower.split("/");
  const base = segs[segs.length - 1] || "";
  if (DENY_BASENAME.has(base)) return true;
  if (base.startsWith(".")) return true;
  if (/\.test\.(ts|tsx|js|mjs|cjs)$/i.test(base)) return true;
  for (const ext of DENY_EXT) {
    if (lower.endsWith(ext)) return true;
  }
  for (const s of segs) {
    if (DENY_SEGMENT.has(s) || (s.startsWith(".") && s !== ".")) return true;
  }
  return false;
}

export function isAllowedOtaPath(relPath: string): boolean {
  const n = normalizeOtaPath(relPath);
  if (!n) return false;
  if (isDeniedOtaPath(n)) return false;

  if ((OTA_ROOT_FILES as readonly string[]).includes(n)) return true;

  for (const prefix of OTA_DIR_PREFIXES) {
    if (!n.startsWith(prefix)) continue;
    if (prefix.startsWith("packages/")) {
      const rest = n.slice(prefix.length);
      if (rest === "package.json" || rest === "tsconfig.json") return true;
      if (rest.startsWith("src/")) return true;
      return false;
    }
    return true;
  }
  return false;
}

export function pathRequiresInstall(relPath: string): boolean {
  const n = normalizeOtaPath(relPath);
  if (!n) return false;
  return OTA_INSTALL_TRIGGER_FILES.has(n);
}

export function isValidReleaseVersion(v: string): boolean {
  if (!v || v.length > 64) return false;
  return /^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(v);
}
