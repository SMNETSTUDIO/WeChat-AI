/**
 * In-memory static HTML / asset / OG buffers with content ETags.
 * Loaded once at boot (after asset version-hash and SEO URL rewrites).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { etagFromHash } from "./cache-headers.js";

export type ContentEncoding = "br" | "gzip";

export interface EncodedBody {
  encoding: ContentEncoding;
  body: Buffer;
  etag: string;
}

export interface StaticPage {
  body: string | Buffer;
  etag: string;
  contentType: string;
  /** Pre-compressed variants, best-first. Empty when compression is disabled or binary. */
  encoded: EncodedBody[];
  /** Per-page SHA-256 CSP for HTML pages (no 'unsafe-inline' in script-src). */
  csp?: string;
}

function buildHtmlCsp(html: string): string {
  const hashes = new Set<string>();
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    const attrs = m[1] || "";
    const content = m[2] || "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (/\btype\s*=\s*["']?application\/(?:ld\+)?json["']?/i.test(attrs)) continue;
    if (!content) continue;
    const normalized = content.replace(/\r\n?/g, "\n");
    const digest = crypto.createHash("sha256").update(normalized, "utf8").digest("base64");
    hashes.add(`'sha256-${digest}'`);
  }
  const scriptSrc = ["'self'", ...hashes].join(" ");
  return (
    `default-src 'self'; script-src ${scriptSrc}; style-src 'self' 'unsafe-inline'; ` +
    "img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https:; " +
    "object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
}

function parseAcceptEncodingQ(raw: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const part of raw.toLowerCase().split(",")) {
    const segs = part.trim().split(";").map((s) => s.trim());
    const name = segs[0];
    if (!name) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i]!.match(/^q\s*=\s*([0-9.]+)$/);
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
        break;
      }
    }
    map.set(name, q);
  }
  return map;
}

/**
 * Best pre-compressed variant the client accepts, respecting q=0 and identity.
 * Prefers br over gzip when both are allowed.
 */
export function pickEncoded(
  page: StaticPage,
  acceptEncoding: string | string[] | undefined,
): EncodedBody | null {
  if (!page.encoded.length) return null;
  const raw = Array.isArray(acceptEncoding)
    ? acceptEncoding.join(",")
    : acceptEncoding;
  if (!raw) return null;
  const qMap = parseAcceptEncodingQ(raw);
  const starQ = qMap.get("*");
  for (const v of page.encoded) {
    const q = qMap.has(v.encoding) ? qMap.get(v.encoding)! : starQ;
    if (q !== undefined && q > 0) return v;
  }
  return null;
}

const PRECOMPRESS_ENABLED = process.env.STATIC_PRECOMPRESS !== "false";

function brotliOpts(size: number, quality: number): zlib.BrotliOptions {
  return {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size,
    },
  };
}

function precompress(data: string | Buffer, baseHash: string): EncodedBody[] {
  if (!PRECOMPRESS_ENABLED) return [];
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  // Weak ETags: compressed representation bytes differ from raw entity bytes.
  return [
    {
      encoding: "br",
      body: zlib.brotliCompressSync(buf, brotliOpts(buf.length, 5)),
      etag: etagFromHash(`${baseHash}-br`, true),
    },
    {
      encoding: "gzip",
      body: zlib.gzipSync(buf, { level: 6 }),
      etag: etagFromHash(`${baseHash}-gz`, true),
    },
  ];
}

async function recompressPage(page: StaticPage): Promise<void> {
  if (!page.encoded.length) return;
  const buf =
    typeof page.body === "string" ? Buffer.from(page.body, "utf8") : page.body;
  const [brBody, gzBody] = await Promise.all([
    new Promise<Buffer>((res, rej) =>
      zlib.brotliCompress(buf, brotliOpts(buf.length, 11), (e, out) =>
        e ? rej(e) : res(out),
      ),
    ),
    new Promise<Buffer>((res, rej) =>
      zlib.gzip(buf, { level: 9 }, (e, out) => (e ? rej(e) : res(out))),
    ),
  ]);
  const baseHash = page.etag.replace(/^W\//, "").replace(/"/g, "");
  page.encoded = [
    {
      encoding: "br",
      body: brBody,
      etag: etagFromHash(`${baseHash}-br`, true),
    },
    {
      encoding: "gzip",
      body: gzBody,
      etag: etagFromHash(`${baseHash}-gz`, true),
    },
  ];
}

/**
 * Recompress shells and text assets at max quality off the boot path.
 */
export async function upgradeStaticCompression(
  assets: LoadedStaticAssets,
): Promise<void> {
  if (!PRECOMPRESS_ENABLED) return;
  for (const page of assets.pages.values()) {
    await recompressPage(page);
  }
  for (const asset of assets.assets.values()) {
    await recompressPage(asset);
  }
}

function sha16(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex").slice(0, 16);
}

/** Rewrite relative SEO URLs to absolute (crawlers require full og:url / og:image). */
export function withAbsoluteSeo(
  html: string,
  publicBase: string,
  pagePath: string,
): string {
  const base = publicBase.replace(/\/$/, "");
  const pageUrl = `${base}${pagePath.startsWith("/") ? pagePath : `/${pagePath}`}`;
  const imageUrl = `${base}/og.jpg`;
  return html
    .replace(
      /(<meta\s+property="og:image"\s+content=")[^"]*(")/i,
      `$1${imageUrl}$2`,
    )
    .replace(
      /(<meta\s+name="twitter:image"\s+content=")[^"]*(")/i,
      `$1${imageUrl}$2`,
    )
    .replace(
      /(<meta\s+property="og:url"\s+content=")[^"]*(")/i,
      `$1${pageUrl}$2`,
    )
    .replace(/(<link\s+rel="canonical"\s+href=")[^"]*(")/i, `$1${pageUrl}$2`);
}

/** Append ?v=<sha16> to known /assets/... URLs for immutable caching. */
export function withAssetVersions(
  content: string,
  hashes: Map<string, string>,
): string {
  if (!hashes.size) return content;
  return content.replace(
    /\/assets\/[A-Za-z0-9._/-]+(?:\?v=[a-f0-9]+)?/g,
    (match) => {
      const bare = match.split("?")[0]!;
      const h = hashes.get(bare);
      return h ? `${bare}?v=${h}` : match;
    },
  );
}

const ASSET_MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const COMPRESSIBLE_EXT = new Set([".css", ".js", ".mjs", ".svg", ".json"]);

export interface LoadedStaticAssets {
  pages: Map<string, StaticPage>;
  assets: Map<string, StaticPage>;
  assetHashes: Map<string, string>;
  og: StaticPage | null;
}

function walkAssetFiles(dir: string, urlPrefix: string, out: Array<{ abs: string; urlPath: string; ext: string }>): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    const urlPath = `${urlPrefix}/${ent.name}`;
    if (ent.isDirectory()) {
      walkAssetFiles(abs, urlPath, out);
    } else if (ent.isFile()) {
      out.push({ abs, urlPath, ext: path.extname(ent.name).toLowerCase() });
    }
  }
}

export function loadStaticAssets(
  publicDir: string,
  publicBase: string,
): LoadedStaticAssets {
  const assets = new Map<string, StaticPage>();
  const assetHashes = new Map<string, string>();
  const discovered: Array<{ abs: string; urlPath: string; ext: string }> = [];
  walkAssetFiles(path.join(publicDir, "assets"), "/assets", discovered);

  // Pass 1: binary & non-CSS assets first so CSS url("/assets/fonts/...") gets versioned before hashing CSS.
  const binaryFirst = [
    ...discovered.filter((f) => f.ext !== ".css"),
    ...discovered.filter((f) => f.ext === ".css"),
  ];
  for (const file of binaryFirst) {
    const contentType = ASSET_MIME[file.ext] ?? "application/octet-stream";
    if (COMPRESSIBLE_EXT.has(file.ext)) {
      let text = fs.readFileSync(file.abs, "utf8");
      if (file.ext === ".css") {
        text = withAssetVersions(text, assetHashes);
      }
      const hash = sha16(text);
      const etag = etagFromHash(hash);
      assetHashes.set(file.urlPath, hash);
      assets.set(file.urlPath, {
        body: text,
        etag,
        contentType,
        encoded: precompress(text, hash),
      });
    } else {
      const buf = fs.readFileSync(file.abs);
      const hash = sha16(buf);
      const etag = etagFromHash(hash);
      assetHashes.set(file.urlPath, hash);
      assets.set(file.urlPath, {
        body: buf,
        etag,
        contentType,
        encoded: [],
      });
    }
  }

  const pages = new Map<string, StaticPage>();
  const entries: Array<{ file: string; route: string }> = [
    { file: "index.html", route: "/" },
    { file: "app.html", route: "/app" },
    { file: "docs.html", route: "/docs" },
    { file: "admin.html", route: "/admin" },
    { file: "chatflow.html", route: "/chatflow" },
  ];

  for (const { file, route } of entries) {
    const p = path.join(publicDir, file);
    if (!fs.existsSync(p)) continue;
    const raw = fs.readFileSync(p, "utf8");
    const html = withAssetVersions(
      withAbsoluteSeo(raw, publicBase, route),
      assetHashes,
    );
    const hash = sha16(html);
    const etag = etagFromHash(hash);
    pages.set(route, {
      body: html,
      etag,
      contentType: "text/html; charset=utf-8",
      encoded: precompress(html, hash),
      csp: buildHtmlCsp(html),
    });
  }

  let og: StaticPage | null = null;
  const ogPath = path.join(publicDir, "og.jpg");
  if (fs.existsSync(ogPath)) {
    const buf = fs.readFileSync(ogPath);
    og = {
      body: buf,
      etag: etagFromHash(sha16(buf)),
      contentType: "image/jpeg",
      encoded: [],
    };
  }

  return { pages, assets, assetHashes, og };
}
