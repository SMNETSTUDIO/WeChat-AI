import type { RedisStore } from "./client.js";
import { newId, nowIso } from "./client.js";
import { K } from "./keys.js";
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

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function isDisallowedLiteralIp(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "::1" || h === "::" || h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb") || h.startsWith("fec") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:")) {
    return true;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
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
  return db.getJson<UserLlmProvider>(K.llmProvider(id));
}

export async function listLlmProvidersByOwner(
  db: RedisStore,
  ownerUserId: string,
): Promise<UserLlmProvider[]> {
  const ids = await db.redis.smembers(K.llmProvidersByOwner(ownerUserId));
  if (!ids.length) return [];
  const rows = await db.mgetJson<UserLlmProvider>(
    ids.map((id) => K.llmProvider(id)),
  );
  return rows
    .filter((r): r is UserLlmProvider => Boolean(r))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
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
  const name = input.name.trim().slice(0, 64);
  if (!name) throw new Error("name required");
  const baseUrl = assertSafeBaseUrl(input.baseUrl);
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error("api_key required");
  const model = input.defaultModel.trim().slice(0, 128);
  if (!model) throw new Error("default_model required");

  const id = newId("llmp");
  const now = nowIso();
  const row: UserLlmProvider = {
    id,
    owner_user_id: input.ownerUserId,
    name,
    base_url: baseUrl,
    api_key_enc: encryptSecret(apiKey, input.secret, {
      aad: providerAad(input.ownerUserId, id),
    }),
    default_model: model,
    enabled: 1,
    created_at: now,
    updated_at: now,
  };
  await db.setJson(K.llmProvider(id), row);
  await db.redis.sadd(K.llmProvidersByOwner(input.ownerUserId), id);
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
  const row = await getLlmProvider(db, id);
  if (!row || row.owner_user_id !== ownerUserId) {
    throw new Error("not_found");
  }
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
  await db.setJson(K.llmProvider(id), row);
  return row;
}

export async function deleteLlmProvider(
  db: RedisStore,
  id: string,
  ownerUserId: string,
): Promise<boolean> {
  const row = await getLlmProvider(db, id);
  if (!row || row.owner_user_id !== ownerUserId) return false;
  await db.redis.del(K.llmProvider(id));
  await db.redis.srem(K.llmProvidersByOwner(ownerUserId), id);
  return true;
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
