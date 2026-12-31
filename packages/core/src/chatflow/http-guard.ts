import { lookup as dnsLookupCallback } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";

/**
 * Egress guard for chatflow `http` nodes.
 *
 * Split out of engine.ts because this is the only thing standing between a
 * user-authored URL and a server-side fetch: chatflow graphs are written by
 * persona owners (any registered user — see the PUT graph route in
 * apps/api/src/routes.ts), and the http node's response body is fed back into
 * the flow's vars, so an unguarded fetch is a *readable* SSRF primitive, not a
 * blind one. Worth unit-testing on its own.
 */

export const ALLOW_ANY_HOST = "*";

const INTERNAL_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
  ".private",
  ".svc",
];

const METADATA_HOSTS = new Set([
  "metadata.tencentyun.com",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

export function normalizeHost(raw: string): string {
  let h = (raw ?? "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

function canonicalizeHost(host: string): string | null {
  if (!host) return null;
  try {
    const probe = new URL(`http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}/`);
    return normalizeHost(probe.hostname);
  } catch {
    return null;
  }
}

function parseIpv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return parts.some((n) => n > 255) ? null : parts;
}

function parseIpv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  if (host.includes("%")) return null;

  const halves = host.split("::");
  if (halves.length > 2) return null;

  const toGroups = (s: string): number[] | null => {
    if (!s) return [];
    const out: number[] = [];
    for (const part of s.split(":")) {
      if (part === "") return null;
      if (part.includes(".")) {
        const v4 = parseIpv4(part);
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };

  const head = toGroups(halves[0] ?? "");
  const tail = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  if (!head || !tail) return null;

  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  return bytes;
}

function ipv4Reason(b: number[]): string | null {
  const [a, c, d] = [b[0]!, b[1]!, b[2]!];
  if (a === 127) return "loopback";
  if (a === 10) return "private range 10/8";
  if (a === 172 && c >= 16 && c <= 31) return "private range 172.16/12";
  if (a === 192 && c === 168) return "private range 192.168/16";
  if (a === 169 && c === 254) return "link-local / cloud metadata";
  if (a === 100 && c >= 64 && c <= 127) return "carrier-grade NAT / cloud metadata";
  if (a === 0) return "unspecified range 0/8";
  if (a === 192 && c === 0) return "IETF reserved 192.0/16";
  if (a === 192 && c === 88 && d === 99) return "6to4 relay anycast 192.88.99/24";
  if (a === 198 && (c === 18 || c === 19)) return "benchmarking range";
  if (a === 198 && c === 51 && d === 100) return "documentation range 198.51.100/24";
  if (a === 203 && c === 0 && d === 113) return "documentation range 203.0.113/24";
  if (a >= 224) return "multicast / reserved";
  return null;
}

function ipv6Reason(b: number[]): string | null {
  const zeros = (upTo: number) => b.slice(0, upTo).every((x) => x === 0);

  // ::ffff:a.b.c.d
  if (zeros(10) && b[10] === 0xff && b[11] === 0xff) {
    return ipv4Reason(b.slice(12)) ?? null;
  }
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (b.slice(4, 12).every((x) => x === 0)) {
      return ipv4Reason(b.slice(12)) ?? null;
    }
    if (b[4] === 0x00 && b[5] === 0x01) {
      return "NAT64 local-use 64:ff9b:1::/48";
    }
  }
  // 6to4 2002::/16
  if (b[0] === 0x20 && b[1] === 0x02) return "6to4 transition prefix 2002::/16";
  // Teredo 2001::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) {
    return "Teredo transition prefix 2001::/32";
  }
  // Benchmarking 2001:2::/48
  if (
    b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x02 &&
    b[4] === 0x00 && b[5] === 0x00
  ) {
    return "IPv6 benchmarking prefix 2001:2::/48";
  }
  // Documentation 2001:db8::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) {
    return "documentation prefix 2001:db8::/32";
  }
  if (zeros(12)) {
    const last = b.slice(12);
    if (last.every((x) => x === 0)) return "unspecified address";
    if (last[0] === 0 && last[1] === 0 && last[2] === 0 && last[3] === 1) {
      return "loopback";
    }
    return ipv4Reason(last) ?? null;
  }
  if ((b[0]! & 0xfe) === 0xfc) return "unique-local fc00::/7";
  if (b[0] === 0xfe) return "link-local / site-local fe00::/8";
  if (b[0] === 0xff) return "multicast ff00::/8";
  if ((b[0]! & 0xe0) !== 0x20) return "outside global unicast 2000::/3";
  return null;
}

export function ipReason(addr: string): string | null {
  const host = normalizeHost(addr);
  if (host.includes("%")) return "IPv6 zone index is not allowed";
  const v4 = parseIpv4(host);
  if (v4) return ipv4Reason(v4);
  const v6 = parseIpv6(host);
  if (v6) return ipv6Reason(v6);
  return null;
}

/**
 * Why this host must not be fetched, or null when it looks publicly routable.
 *
 * Lexical only, and deliberately so: it stays synchronous and cheap, and it
 * refuses every *direct* attempt at loopback, RFC1918 and the metadata
 * endpoints in each encoding the URL parser can produce. Names that merely
 * resolve somewhere internal are not its job — pair it with
 * blockedResolvedReason, which does the looking.
 */
export function blockedHostReason(rawHost: string): string | null {
  const host = canonicalizeHost(normalizeHost(rawHost));
  if (!host) return "unparseable host";

  const v4 = parseIpv4(host);
  if (v4) return ipv4Reason(v4);

  const v6 = parseIpv6(host);
  if (v6) return ipv6Reason(v6);

  if (host === "localhost") return "loopback";
  if (METADATA_HOSTS.has(host)) return "cloud metadata hostname";
  // A public name needs a dot. Single labels are Docker service names, bare
  // intranet hostnames, and "metadata" — never anything routable.
  if (!host.includes(".")) return "single-label / intranet hostname";
  for (const suffix of INTERNAL_SUFFIXES) {
    if (host.endsWith(suffix)) return `internal suffix ${suffix}`;
  }
  return null;
}

/**
 * Resolve the name and judge what it actually points at.
 *
 * The lexical pass above cannot see through DNS, and that is where the real
 * evasions live: `169-254-169-254.nip.io` is a perfectly ordinary `.io` name
 * that resolves to the IMDS address, an attacker's own A record can point at
 * 10.0.0.5, and Docker's embedded DNS answers `service.network` with a bridge
 * address. All three are lexically indistinguishable from a public host, so the
 * only way to refuse them is to look.
 *
 * A resolution failure is deliberately NOT an error: if the name does not
 * resolve here it will not resolve for fetch either, so nothing can egress, and
 * turning transient DNS trouble into a hard `http_blocked` would abort the whole
 * flow over a blip.
 *
 * Residual gap: this resolves, then fetch resolves again, so an attacker who
 * controls authoritative DNS with a very short TTL can still rebind between the
 * two lookups. Closing that needs the socket pinned to the address that was
 * actually validated — an undici Agent with a custom `connect.lookup`, which
 * means taking on undici as a dependency. Documented in docs/chatflow.md.
 */
export async function blockedResolvedReason(
  rawHost: string,
  resolve: HostResolver = defaultResolver,
): Promise<string | null> {
  const host = canonicalizeHost(normalizeHost(rawHost));
  if (!host) return "unparseable host";
  // Literals were already judged directly; resolving them adds nothing.
  if (parseIpv4(host) || parseIpv6(host)) return null;

  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return null;
  }

  for (const address of addresses) {
    const reason = ipReason(address);
    if (reason) return `${host} resolves to ${address} (${reason})`;
  }
  return null;
}

/**
 * Injectable so the range logic can be tested without a network. Real DNS in a
 * test would measure the resolver, not the code — some sandboxes answer every
 * query with a placeholder address.
 */
export type HostResolver = (host: string) => Promise<string[]>;

const defaultResolver: HostResolver = async (host) => {
  const found = await dnsLookup(host, { all: true, verbatim: true });
  return found.map((f) => f.address);
};

/** True when the allowlist entries opt into "any public host". */
export function allowsAnyHost(entries: readonly string[] | undefined): boolean {
  return (entries ?? []).some((e) => e.trim() === ALLOW_ANY_HOST);
}

export interface PinnedFetchResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/**
 * Perform an HTTP(S) request pinned to a validated DNS answer so an attacker
 * cannot rebind a hostname to an internal IP between check and connect.
 * Also enforces `maxBytes` across both raw wire bytes and decompressed text.
 */
export async function pinnedFetchText(
  url: URL,
  opts: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxBytes: number;
    allowInternal?: boolean;
    signal?: AbortSignal;
  },
): Promise<PinnedFetchResult> {
  const isHttps = url.protocol === "https:";
  const mod = isHttps ? https : http;
  const maxBytes = Math.max(1024, opts.maxBytes);
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.max(1000, Math.floor(opts.timeoutMs))
      : 15_000;

  const customLookup: NonNullable<http.RequestOptions["lookup"]> = (
    hostname,
    options,
    callback,
  ) => {
    const cb = callback as unknown as (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    const wantAll =
      typeof options === "object" &&
      options !== null &&
      Boolean((options as { all?: boolean }).all);
    dnsLookupCallback(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        cb(err, wantAll ? [] : "", 4);
        return;
      }
      if (!addresses.length) {
        const notFound = Object.assign(new Error(`ENOTFOUND ${hostname}`), {
          code: "ENOTFOUND",
        }) as NodeJS.ErrnoException;
        cb(notFound, wantAll ? [] : "", 4);
        return;
      }
      if (!opts.allowInternal) {
        for (const entry of addresses) {
          const reason = ipReason(entry.address);
          if (reason) {
            const blocked = Object.assign(
              new Error(
                `http_blocked:${hostname} resolves to ${entry.address} (${reason})`,
              ),
              { code: "ERR_HTTP_BLOCKED" },
            ) as NodeJS.ErrnoException;
            cb(blocked, wantAll ? [] : "", 4);
            return;
          }
        }
      }
      if (wantAll) {
        cb(null, addresses);
      } else {
        const chosen = addresses[0]!;
        cb(null, chosen.address, chosen.family);
      }
    });
  };

  return new Promise<PinnedFetchResult>((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown, res?: PinnedFetchResult) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res!);
    };

    const reqHeaders: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) {
      reqHeaders["Content-Length"] = String(Buffer.byteLength(opts.body, "utf8"));
    }

    const req = mod.request(
      url,
      {
        method: opts.method,
        headers: reqHeaders,
        lookup: customLookup,
        timeout: timeoutMs,
      },
      (res) => {
        const enc = String(res.headers["content-encoding"] || "").toLowerCase().trim();
        let stream: NodeJS.ReadableStream = res;
        let wireBytes = 0;
        res.on("data", (chunk: Buffer) => {
          wireBytes += chunk.length;
          if (wireBytes > maxBytes) {
            res.destroy(new Error(`response too large: exceeded ${maxBytes} bytes`));
          }
        });
        if (enc === "gzip" || enc === "x-gzip") {
          stream = res.pipe(zlib.createGunzip());
        } else if (enc === "deflate") {
          stream = res.pipe(zlib.createInflate());
        } else if (enc === "br") {
          stream = res.pipe(zlib.createBrotliDecompress());
        }

        const chunks: Buffer[] = [];
        let decodedBytes = 0;
        stream.on("data", (chunk: Buffer) => {
          decodedBytes += chunk.length;
          if (decodedBytes > maxBytes) {
            req.destroy();
            res.destroy();
            if ("destroy" in stream && typeof (stream as { destroy?: () => void }).destroy === "function") {
              (stream as { destroy: () => void }).destroy();
            }
            finish(new Error(`response too large: exceeded ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", (err) => finish(err));
        res.on("error", (err) => finish(err));
        stream.on("end", () => {
          finish(undefined, {
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks, decodedBytes).toString("utf8"),
          });
        });
      },
    );

    const onAbort = () => {
      req.destroy(new Error("aborted"));
      finish(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
      finish(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", (err) => finish(err));
    req.on("timeout", () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
    });
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}
