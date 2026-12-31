import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number },
) => Promise<Buffer>;

const DEFAULT_N = 32768;
const DEFAULT_R = 8;
const DEFAULT_P = 1;
const KEYLEN = 32;
const SALT_LEN = 16;
export const MAX_PASSWORD_LEN = 128;

const MAX_SCRYPT_N = 131072;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;

/** Encoded: scrypt$N$r$p$saltB64url$hashB64url */
export function assertPasswordPolicy(
  plain: string,
  minLength = 8,
): void {
  if (typeof plain !== "string" || !plain) {
    throw new Error("weak_password");
  }
  if (plain.length < minLength) {
    throw new Error("weak_password");
  }
  if (plain.length > MAX_PASSWORD_LEN) {
    throw new Error("weak_password");
  }
  if (!plain.trim()) {
    throw new Error("weak_password");
  }
}

function b64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromB64url(s: string): Buffer {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  return Buffer.from(b64, "base64");
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export async function hashPassword(plain: string): Promise<string> {
  assertPasswordPolicy(plain, 1);
  const salt = randomBytes(SALT_LEN);
  const hash = await scryptAsync(plain, salt, KEYLEN, {
    N: DEFAULT_N,
    r: DEFAULT_R,
    p: DEFAULT_P,
    maxmem: 256 * DEFAULT_N * DEFAULT_R,
  });
  return `scrypt$${DEFAULT_N}$${DEFAULT_R}$${DEFAULT_P}$${b64url(salt)}$${b64url(hash)}`;
}

/**
 * Constant-time verify with strict scrypt parameter bounds and password cap.
 */
export async function verifyPassword(
  plain: string,
  encoded: string | null | undefined,
): Promise<boolean> {
  if (
    !plain ||
    typeof plain !== "string" ||
    plain.length > MAX_PASSWORD_LEN ||
    !encoded ||
    typeof encoded !== "string"
  ) {
    return false;
  }
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    !isPowerOfTwo(N)
  ) {
    return false;
  }
  if (
    N < 1024 ||
    N > MAX_SCRYPT_N ||
    r < 1 ||
    r > MAX_SCRYPT_R ||
    p < 1 ||
    p > MAX_SCRYPT_P
  ) {
    return false;
  }
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = fromB64url(parts[4]!);
    expected = fromB64url(parts[5]!);
  } catch {
    return false;
  }
  if (!salt.length || expected.length !== KEYLEN) return false;
  try {
    const actual = await scryptAsync(plain, salt, expected.length, {
      N,
      r,
      p,
      maxmem: 256 * N * r,
    });
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

let cachedDummyHash: Promise<string> | null = null;

/** Memoized dummy hash for constant-time path when user missing. */
export async function dummyPasswordHash(): Promise<string> {
  if (!cachedDummyHash) {
    cachedDummyHash = hashPassword("dummy-password-for-timing-" + "x".repeat(16));
  }
  return cachedDummyHash;
}
