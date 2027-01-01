import type { RedisStore } from "./client.js";
import { newId, nowIso } from "./client.js";
import { toIso } from "./pg-client.js";
import {
  decryptSecret,
  encryptSecret,
  maskApiKey,
} from "./secret-crypto.js";

export interface UserLlmProvider {
  id: string;
  owner_user_id: string;
  name: string;
  base_url: string;
  /** AES-GCM ciphertext; never expose via public API */
  api_key_enc: string;
  default_model: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface UserLlmProviderPublic {
  id: string;
  name: string;
  baseUrl: string;
  defaultModel: string;
  enabled: boolean;
  apiKeyMasked: string;
  createdAt: string;
  updatedAt: string;
}

const CACHE_TTL_SEC = 300;
const cacheKey = (id: string) => `llmp:${id}`;

function mapRow(r: Record<string, unknown>): UserLlmProvider {
  return {
    id: String(r.id),
    owner_user_id: String(r.owner_user_id),
    name: String(r.name),
    base_url: String(r.base_url),
    api_key_enc: String(r.api_key_enc),
    default_model: String(r.model),
    enabled: r.enabled === true || r.enabled === 1 ? 1 : 0,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

const MAX_LLM_PROVIDERS_PER_USER = 10;
const MAX_LLM_API_KEY_LEN = 512;

function isDisallowedLiteralIp(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    h === "::1" ||
    h === "::" ||
    h === "0:0:0:0:0:0:0:1" ||
    h === "0:0:0:0:0:0:0:0" ||
    /^fe[89ab][0-9a-f]?:/i.test(h) ||
    /^f[cd][0-9a-f]{2}:/i.test(h) ||
    h.startsWith("ff") ||
    h.startsWith("::ffff:") ||
    h.startsWith("64:ff9b:") ||
    h.startsWith("2002:") ||
    h.startsWith("2001:db8:")
  ) {
    return true;
  }
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  const parts = h.split(".");
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(0x[0-9a-f]+|0\d+|\d+)$/i.test(p))) {
    if (parts.length < 4) return true;
    const octets = parts.map((p) => Number(p));
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = octets as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
  }
  return false;
}

function assertSafeBaseUrl(url: string): string {
  const u = normalizeBaseUrl(url);
  if (!u) throw new Error("base_url required");
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw new Error("base_url invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("base_url must be http(s)");
  }
  if (parsed.username || parsed.password) {
    throw new Error("base_url must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("base_url must not contain query or fragment");
  }
  const host = (parsed.hostname || "").toLowerCase().replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa") ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "metadata.tencentyun.com" ||
    isDisallowedLiteralIp(host)
  ) {
    throw new Error("base_url host not allowed");
  }
  return u;
}

function providerAad(ownerUserId: string, id: string): string {
  return `llm:${ownerUserId}:${id}`;
}

function decryptProviderKey(p: UserLlmProvider, secret: string): string {
  if (p.api_key_enc.startsWith("v2.")) {
    return decryptSecret(p.api_key_enc, secret, {
      aad: providerAad(p.owner_user_id, p.id),
    });
  }
  return decryptSecret(p.api_key_enc, secret);
}

export function toPublicProvider(
  p: UserLlmProvider,
  secret: string,
): UserLlmProviderPublic {
  let masked = "****";
  try {
    masked = maskApiKey(decryptProviderKey(p, secret));
  } catch {
    masked = "****";
  }
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.base_url,
    defaultModel: p.default_model,
    enabled: Boolean(p.enabled),
    apiKeyMasked: masked,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

export async function getLlmProvider(
  db: RedisStore,
  id: string,
): Promise<UserLlmProvider | null> {
  await db.ensureMigrated();
  return db.cache.getOrLoad<UserLlmProvider | null>(
    cacheKey(id),
    CACHE_TTL_SEC,
    async () => {
      const res = await db.pg.query(
        "SELECT * FROM user_llm_providers WHERE id = $1",
        [id],
      );
      return res.rows[0] ? mapRow(res.rows[0]) : null;
    },
  );
}

export async function listLlmProvidersByOwner(
  db: RedisStore,
  ownerUserId: string,
): Promise<UserLlmProvider[]> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM user_llm_providers WHERE owner_user_id = $1 ORDER BY created_at DESC",
    [ownerUserId],
  );
  return res.rows.map(mapRow);
}

export async function createLlmProvider(
  db: RedisStore,
  input: {
    ownerUserId: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    defaultModel: string;
    secret: string;
  },
): Promise<UserLlmProvider> {
  await db.ensureMigrated();
  const name = input.name.trim().slice(0, 64);
  if (!name) throw new Error("name required");
  const baseUrl = assertSafeBaseUrl(input.baseUrl);
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error("api_key required");
  if (apiKey.length > MAX_LLM_API_KEY_LEN) {
    throw new Error(`api_key too long (max ${MAX_LLM_API_KEY_LEN})`);
  }
  const model = input.defaultModel.trim().slice(0, 128);
  if (!model) throw new Error("default_model required");

  const id = newId("llmp");
  const now = nowIso();
  const apiKeyEnc = encryptSecret(apiKey, input.secret, {
    aad: providerAad(input.ownerUserId, id),
  });
  await db.pg.withTransaction(async (tx) => {
    await tx.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [input.ownerUserId]);
    const cntRes = await tx.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM user_llm_providers WHERE owner_user_id = $1",
      [input.ownerUserId],
    );
    if (Number(cntRes.rows[0]?.cnt ?? 0) >= MAX_LLM_PROVIDERS_PER_USER) {
      throw new Error(`provider limit reached (max ${MAX_LLM_PROVIDERS_PER_USER})`);
    }
    await tx.query(
      `INSERT INTO user_llm_providers
         (id, owner_user_id, name, base_url, api_key_enc, model, enabled, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, input.ownerUserId, name, baseUrl, apiKeyEnc, model, true, now, now],
    );
  });
  const row: UserLlmProvider = {
    id,
    owner_user_id: input.ownerUserId,
    name,
    base_url: baseUrl,
    api_key_enc: apiKeyEnc,
    default_model: model,
    enabled: 1,
    created_at: now,
    updated_at: now,
  };
  await db.cache.del(cacheKey(id));
  return row;
}

export async function updateLlmProvider(
  db: RedisStore,
  id: string,
  ownerUserId: string,
  patch: {
    name?: string;
    baseUrl?: string;
    apiKey?: string;
    defaultModel?: string;
    enabled?: boolean;
    secret: string;
  },
): Promise<UserLlmProvider> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "SELECT * FROM user_llm_providers WHERE id = $1 AND owner_user_id = $2",
    [id, ownerUserId],
  );
  if (!res.rows[0]) throw new Error("not_found");
  const row = mapRow(res.rows[0]);
  if (patch.name !== undefined) {
    const name = patch.name.trim().slice(0, 64);
    if (!name) throw new Error("name required");
    row.name = name;
  }
  if (patch.baseUrl !== undefined) {
    row.base_url = assertSafeBaseUrl(patch.baseUrl);
  }
  if (patch.apiKey !== undefined && patch.apiKey.trim()) {
    row.api_key_enc = encryptSecret(patch.apiKey.trim(), patch.secret, {
      aad: providerAad(ownerUserId, id),
    });
  }
  if (patch.defaultModel !== undefined) {
    const model = patch.defaultModel.trim().slice(0, 128);
    if (!model) throw new Error("default_model required");
    row.default_model = model;
  }
  if (patch.enabled !== undefined) {
    row.enabled = patch.enabled ? 1 : 0;
  }
  row.updated_at = nowIso();
  await db.pg.query(
    `UPDATE user_llm_providers
        SET name = $1, base_url = $2, api_key_enc = $3, model = $4, enabled = $5, updated_at = $6
      WHERE id = $7 AND owner_user_id = $8`,
    [
      row.name,
      row.base_url,
      row.api_key_enc,
      row.default_model,
      Boolean(row.enabled),
      row.updated_at,
      id,
      ownerUserId,
    ],
  );
  await db.cache.del(cacheKey(id));
  return row;
}

export async function deleteLlmProvider(
  db: RedisStore,
  id: string,
  ownerUserId: string,
): Promise<boolean> {
  await db.ensureMigrated();
  const res = await db.pg.query(
    "DELETE FROM user_llm_providers WHERE id = $1 AND owner_user_id = $2",
    [id, ownerUserId],
  );
  await db.cache.del(cacheKey(id));
  return res.rowCount > 0;
}

export interface ResolvedUpstream {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId: string;
}

export async function resolvePersonaUpstream(
  db: RedisStore,
  opts: {
    llmProviderId: string | null | undefined;
    ownerUserId: string | null | undefined;
    secret: string;
  },
): Promise<ResolvedUpstream | null> {
  const pid = (opts.llmProviderId || "").trim();
  if (!pid || !opts.ownerUserId) return null;
  const row = await getLlmProvider(db, pid);
  if (!row || !row.enabled) return null;
  if (row.owner_user_id !== opts.ownerUserId) return null;
  let apiKey: string;
  try {
    apiKey = decryptProviderKey(row, opts.secret);
  } catch {
    return null;
  }
  return {
    baseUrl: row.base_url,
    apiKey,
    model: row.default_model,
    providerId: row.id,
  };
}
