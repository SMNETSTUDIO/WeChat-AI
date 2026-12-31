import type { LbEnv } from "./origins";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "x-wechat-ai-proxy-secret",
  "x-forwarded-host",
]);

/**
 * Headers that reveal backend infrastructure (host / edge / platform).
 * Stripped from responses so clients only see the public LB domain.
 */
const STRIP_RESPONSE_HEADERS = [
  "x-railway-edge",
  "x-railway-request-id",
  "x-powered-by",
  "server",
  "x-origin-server",
  "x-upstream",
  "via",
  "fly-request-id",
  "x-render-origin-server",
  "x-vercel-id",
  "x-amz-cf-id",
];

/**
 * Validate and build the upstream URL without allowing scheme-relative (`//host`)
 * or backslash (`/\host`) paths to override `originBase`.
 */
export function buildUpstreamUrl(
  incoming: URL,
  originBase: string,
): URL | null {
  if (incoming.pathname.startsWith("//") || incoming.pathname.includes("\\")) {
    return null;
  }
  const base = new URL(originBase);
  const target = new URL(base.origin);
  const basePath = base.pathname.replace(/\/+$/, "");
  const reqPath = incoming.pathname.startsWith("/")
    ? incoming.pathname
    : `/${incoming.pathname}`;
  target.pathname = basePath ? `${basePath}${reqPath}` : reqPath;
  target.search = incoming.search;
  if (target.origin !== base.origin) return null;
  return target;
}

export function buildUpstreamHeaders(
  req: Request,
  originBase: string,
  env: LbEnv,
  clientHost: string,
): Headers {
  const out = new Headers();
  const connTokens = new Set<string>();
  const connHeader = req.headers.get("connection");
  if (connHeader) {
    for (const tok of connHeader.split(",")) {
      const name = tok.trim().toLowerCase();
      if (name) connTokens.add(name);
    }
  }

  req.headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (!HOP_BY_HOP.has(lk) && !connTokens.has(lk)) out.set(k, v);
  });

  const mode = (env.ORIGIN_HOST_MODE || "preserve").toLowerCase();
  if (mode === "origin") {
    out.set("Host", new URL(originBase).host);
  } else {
    out.set("Host", clientHost);
  }

  // Strictly prefer Cloudflare's unforgeable CF-Connecting-IP; only fall back
  // to client-supplied X-Forwarded-For when explicitly opted in.
  const cfIp = req.headers.get("CF-Connecting-IP")?.trim() || "";
  const xffFallback =
    String(env.TRUST_XFF || "").toLowerCase() === "true"
      ? req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || ""
      : "";
  const clientIp = cfIp || xffFallback;
  if (clientIp) {
    out.set("CF-Connecting-IP", clientIp);
    out.set("X-Real-IP", clientIp);
    out.set("X-Forwarded-For", clientIp);
  } else {
    out.delete("CF-Connecting-IP");
    out.delete("X-Real-IP");
    out.delete("X-Forwarded-For");
  }

  const incomingProto =
    new URL(req.url).protocol === "https:" ? "https" : "http";
  out.set("X-Forwarded-Proto", incomingProto);
  if (clientHost) out.set("X-Forwarded-Host", clientHost);

  if (env.ORIGIN_PROXY_SECRET) {
    out.set("X-WeChat-AI-Proxy-Secret", env.ORIGIN_PROXY_SECRET);
  }

  return out;
}

export async function proxyRequest(
  req: Request,
  originBase: string,
  env: LbEnv,
): Promise<Response> {
  const incoming = new URL(req.url);
  const target = buildUpstreamUrl(incoming, originBase);
  if (!target) {
    return new Response("Bad Request", { status: 400 });
  }

  const baseOrigin = new URL(originBase).origin;
  const clientHost = incoming.host;
  const headers = buildUpstreamHeaders(req, originBase, env, clientHost);

  const isPrivateReq =
    req.headers.has("cookie") ||
    req.headers.has("authorization") ||
    incoming.pathname.startsWith("/api/");

  const init: RequestInit & { cf?: Record<string, unknown> } = {
    method: req.method,
    headers,
    redirect: "manual",
  };

  if (isPrivateReq) {
    init.cf = { cacheTtl: 0, cacheEverything: false };
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body;
    // @ts-expect-error duplex required for streaming body in Workers
    init.duplex = "half";
  }

  const ttfbMs = Math.max(
    1000,
    Number(env.ORIGIN_TTFB_TIMEOUT_MS ?? "15000") || 15_000,
  );
  const ctrl = new AbortController();
  init.signal = ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(), ttfbMs);

  let upstream: Response;
  try {
    upstream = await fetch(target.toString(), init);
  } finally {
    // Clear immediately once response headers arrive so SSE streams stay open.
    clearTimeout(timer);
  }

  const resHeaders = new Headers(upstream.headers);
  resHeaders.set("X-WeChat-AI-LB", "1");
  for (const h of STRIP_RESPONSE_HEADERS) {
    resHeaders.delete(h);
  }

  // Rewrite origin-absolute redirects back to the public host when Host is rewritten.
  const loc = resHeaders.get("location");
  if (loc && (env.ORIGIN_HOST_MODE || "preserve").toLowerCase() === "origin") {
    try {
      const resolved = new URL(loc, baseOrigin);
      if (resolved.origin === baseOrigin) {
        resolved.protocol = incoming.protocol;
        resolved.host = incoming.host;
        resHeaders.set("location", resolved.toString());
      }
    } catch {
      /* keep raw location if unparseable */
    }
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: resHeaders,
  });
}
