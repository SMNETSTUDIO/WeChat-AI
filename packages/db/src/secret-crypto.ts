/**
 * Encrypt user & bot secrets at rest (e.g. custom LLM API keys, bot tokens).
 * AES-256-GCM; key derived via scrypt with memoized SHA-256-keyed cache.
 * Supports optional AAD (`v2`) and comma-separated key rotation lists.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";

const PREFIX_V1 = "v1";
const PREFIX_V2 = "v2";
const IV_LEN = 12;
const TAG_LEN = 16;

const LEGACY_SALT = createHash("sha256").update("wechat-ai-llm-provider-v1").digest();

const keyCache = new Map<string, Buffer>();
const KEY_CACHE_MAX = 32;

function secretCandidates(secret: string): string[] {
  return String(secret || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function saltForDomain(domain?: string): Buffer {
  const d = (domain || "").trim();
  if (!d) return LEGACY_SALT;
  return createHash("sha256").update(`wechat-ai-${d}-v2`).digest();
}

function deriveKey(secret: string, domain?: string): Buffer {
  // Never keep raw secrets as Map keys.
  const d = (domain || "").trim();
  const cacheId = createHash("sha256").update(`${d}\0${secret}`).digest("hex");
  const hit = keyCache.get(cacheId);
  if (hit) {
    keyCache.delete(cacheId);
    keyCache.set(cacheId, hit);
    return hit;
  }
  const key = scryptSync(secret, saltForDomain(d), 32);
  if (keyCache.size >= KEY_CACHE_MAX) {
    const oldest = keyCache.keys().next().value;
    if (oldest) keyCache.delete(oldest);
  }
  keyCache.set(cacheId, key);
  return key;
}

export function encryptSecret(
  plain: string,
  secret: string,
  opts?: { aad?: string; domain?: string },
): string {
  const keys = secretCandidates(secret);
  const primary = keys[0] ?? "";
  if (!primary || primary.length < 8) {
    throw new Error("LLM_PROVIDER_SECRET too short (min 8)");
  }
  if (!plain) throw new Error("empty secret");
  const key = deriveKey(primary, opts?.domain);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: TAG_LEN,
  });
  const aad = opts?.aad;
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const prefix = aad ? PREFIX_V2 : PREFIX_V1;
  return [
    prefix,
    iv.toString("base64url"),
    tag.toString("base64url"),
    enc.toString("base64url"),
  ].join(".");
}

export function decryptSecret(
  encoded: string,
  secret: string,
  opts?: { aad?: string; domain?: string; requireAad?: boolean },
): string {
  const keys = secretCandidates(secret);
  if (!keys.length || keys[0]!.length < 8) {
    throw new Error("LLM_PROVIDER_SECRET too short (min 8)");
  }
  const parts = (encoded || "").split(".");
  if (
    parts.length !== 4 ||
    (parts[0] !== PREFIX_V1 && parts[0] !== PREFIX_V2)
  ) {
    throw new Error("invalid encrypted secret format");
  }
  if (opts?.requireAad && parts[0] !== PREFIX_V2) {
    throw new Error("legacy v1 secret rejected (AAD required)");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const tag = Buffer.from(parts[2]!, "base64url");
  const data = Buffer.from(parts[3]!, "base64url");
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error("invalid encrypted secret parameters");
  }

  const domains = opts?.domain ? [opts.domain, ""] : [""];
  let lastErr: unknown;
  for (const candidate of keys) {
    if (candidate.length < 8) continue;
    for (const domain of domains) {
      try {
        const key = deriveKey(candidate, domain);
        const decipher = createDecipheriv("aes-256-gcm", key, iv, {
          authTagLength: TAG_LEN,
        });
        if (parts[0] === PREFIX_V2) {
          if (!opts?.aad) throw new Error("missing AAD for v2 secret");
          decipher.setAAD(Buffer.from(opts.aad, "utf8"));
        }
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString(
          "utf8",
        );
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("secret decrypt failed");
}

export function maskApiKey(key: string): string {
  const s = (key || "").trim();
  if (s.length <= 8) return "****";
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}
