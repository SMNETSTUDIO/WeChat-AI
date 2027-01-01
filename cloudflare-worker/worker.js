// GENERATED FILE — DO NOT EDIT DIRECTLY.
// Built from cloudflare-worker/src/index.ts via: node scripts/sync-cf-worker.mjs

// cloudflare-worker/src/origins.ts
var states = /* @__PURE__ */ new Map();
var rr = Math.floor(Math.random() * 1024);
var bgProbeRunning = false;
var cachedOriginsRaw;
var cachedOriginsList = [];
function isLoopbackHost(hostPort) {
  const bare = hostPort.replace(/\/.*$/, "").toLowerCase();
  return bare === "localhost" || bare.startsWith("localhost:") || bare === "127.0.0.1" || bare.startsWith("127.0.0.1:") || bare === "[::1]" || bare.startsWith("[::1]:");
}
function parseOrigins(raw) {
  const norm = raw?.trim() || "";
  if (norm === cachedOriginsRaw) return cachedOriginsList;
  cachedOriginsRaw = norm;
  if (!norm) {
    cachedOriginsList = [];
    return cachedOriginsList;
  }
  const out = [];
  for (const part of norm.split(/[,\n]/)) {
    let s = part.trim();
    if (!s) continue;
    s = s.replace(/\/$/, "");
    if (!/^https?:\/\//i.test(s)) {
      s = (isLoopbackHost(s) ? "http://" : "https://") + s;
    }
    try {
      const u = new URL(s);
      if (u.protocol === "http:" || u.protocol === "https:") {
        out.push(u.origin);
      }
    } catch {
    }
  }
  cachedOriginsList = [...new Set(out)];
  return cachedOriginsList;
}
function getOrCreateStates(origins) {
  const allowed = new Set(origins);
  for (const url of origins) {
    if (!states.has(url)) {
      states.set(url, {
        url,
        healthy: true,
        lastCheck: 0,
        failCount: 0
      });
    }
  }
  for (const key of [...states.keys()]) {
    if (!allowed.has(key)) states.delete(key);
  }
  return origins.map((u) => states.get(u));
}
async function probeOrigin(state, healthPath, timeoutMs) {
  const path = healthPath.startsWith("/") ? healthPath : `/${healthPath}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${state.url}${path}`, {
      method: "GET",
      redirect: "manual",
      signal: ctrl.signal,
      cf: { cacheTtl: 0, cacheEverything: false },
      headers: { Accept: "application/json, */*", "Cache-Control": "no-store" }
    });
    await res.body?.cancel().catch(() => {
    });
    const ok = res.status >= 200 && res.status < 400;
    state.healthy = ok;
    state.failCount = ok ? 0 : state.failCount + 1;
    state.lastCheck = Date.now();
    return ok;
  } catch {
    state.healthy = false;
    state.failCount += 1;
    state.lastCheck = Date.now();
    return false;
  } finally {
    clearTimeout(t);
  }
}
async function runBackgroundProbes(origins, env) {
  if (bgProbeRunning || !origins.length) return;
  bgProbeRunning = true;
  try {
    const interval = Math.max(
      3e3,
      Number(env.HEALTH_INTERVAL_MS ?? "15000") || 15e3
    );
    const timeout = Math.max(
      300,
      Number(env.HEALTH_TIMEOUT_MS ?? "1500") || 1500
    );
    const healthPath = (env.HEALTH_PATH || "/health").trim() || "/health";
    const now = Date.now();
    const due = origins.filter((s) => now - s.lastCheck >= interval);
    for (let i = 0; i < due.length; i += 4) {
      const chunk = due.slice(i, i + 4);
      await Promise.all(chunk.map((s) => probeOrigin(s, healthPath, timeout)));
    }
  } finally {
    bgProbeRunning = false;
  }
}
function pickCandidates(origins) {
  const healthy = origins.filter((s) => s.healthy);
  return healthy.length ? healthy : origins;
}
function nextRoundRobinIndex(len) {
  if (len <= 1) return 0;
  const i = rr % len;
  rr = (rr + 1) % len;
  return i;
}

// cloudflare-worker/src/proxy.ts
var HOP_BY_HOP = /* @__PURE__ */ new Set([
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
  "x-forwarded-host"
]);
var STRIP_RESPONSE_HEADERS = [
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
  "x-amz-cf-id"
];
function buildUpstreamUrl(incoming, originBase) {
  if (incoming.pathname.startsWith("//") || incoming.pathname.includes("\\")) {
    return null;
  }
  const base = new URL(originBase);
  const target = new URL(base.origin);
  const basePath = base.pathname.replace(/\/+$/, "");
  const reqPath = incoming.pathname.startsWith("/") ? incoming.pathname : `/${incoming.pathname}`;
  target.pathname = basePath ? `${basePath}${reqPath}` : reqPath;
  target.search = incoming.search;
  if (target.origin !== base.origin) return null;
  return target;
}
function buildUpstreamHeaders(req, originBase, env, clientHost) {
  const out = new Headers();
  const connTokens = /* @__PURE__ */ new Set();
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
  const cfIp = req.headers.get("CF-Connecting-IP")?.trim() || "";
  const xffFallback = String(env.TRUST_XFF || "").toLowerCase() === "true" ? req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "" : "";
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
  const incomingProto = new URL(req.url).protocol === "https:" ? "https" : "http";
  out.set("X-Forwarded-Proto", incomingProto);
  if (clientHost) out.set("X-Forwarded-Host", clientHost);
  if (env.ORIGIN_PROXY_SECRET) {
    out.set("X-WeChat-AI-Proxy-Secret", env.ORIGIN_PROXY_SECRET);
  }
  return out;
}
async function proxyRequest(req, originBase, env) {
  const incoming = new URL(req.url);
  const target = buildUpstreamUrl(incoming, originBase);
  if (!target) {
    return new Response("Bad Request", { status: 400 });
  }
  const baseOrigin = new URL(originBase).origin;
  const clientHost = incoming.host;
  const headers = buildUpstreamHeaders(req, originBase, env, clientHost);
  const isPrivateReq = req.headers.has("cookie") || req.headers.has("authorization") || incoming.pathname.startsWith("/api/");
  const init = {
    method: req.method,
    headers,
    redirect: "manual"
  };
  if (isPrivateReq) {
    init.cf = { cacheTtl: 0, cacheEverything: false };
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body;
    init.duplex = "half";
  }
  const ttfbMs = Math.max(
    1e3,
    Number(env.ORIGIN_TTFB_TIMEOUT_MS ?? "15000") || 15e3
  );
  const ctrl = new AbortController();
  init.signal = ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(), ttfbMs);
  let upstream;
  try {
    upstream = await fetch(target.toString(), init);
  } finally {
    clearTimeout(timer);
  }
  const resHeaders = new Headers(upstream.headers);
  resHeaders.set("X-WeChat-AI-LB", "1");
  for (const h of STRIP_RESPONSE_HEADERS) {
    resHeaders.delete(h);
  }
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
    }
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: resHeaders
  });
}

// cloudflare-worker/src/adsense.ts
function normalizeAdsenseClient(raw) {
  const s = (raw || "").trim();
  if (!s) return null;
  const ca = s.match(/^ca-pub-(\d+)$/i);
  if (ca) return `ca-pub-${ca[1]}`;
  const pub = s.match(/^pub-(\d+)$/i);
  if (pub) return `ca-pub-${pub[1]}`;
  if (/^\d+$/.test(s)) return `ca-pub-${s}`;
  return null;
}
function publisherIdFromClient(client) {
  return client.replace(/^ca-/i, "");
}
function adsTxtFromClient(client) {
  const pub = publisherIdFromClient(client);
  return `google.com, ${pub}, DIRECT, f08c47fec0942fa0
`;
}
var cachedSkipRaw;
var cachedSkipList = [];
function parseSkipPaths(env) {
  const raw = env.ADSENSE_SKIP_PATHS?.trim() || "/admin,/app,/chatflow,/api/,/__lb/,/cdn/,/health";
  if (raw === cachedSkipRaw) return cachedSkipList;
  cachedSkipRaw = raw;
  cachedSkipList = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return cachedSkipList;
}
function pathSkipped(pathname, skips) {
  const path = pathname.toLowerCase() || "/";
  for (const skip of skips) {
    const sk = skip.toLowerCase();
    if (sk.endsWith("/")) {
      if (path === sk.slice(0, -1) || path.startsWith(sk)) return true;
    } else if (path === sk || path.startsWith(`${sk}/`)) {
      return true;
    }
  }
  return false;
}
function adsenseEnabled(env) {
  if (String(env.ADSENSE_ENABLED || "true").toLowerCase() === "false") {
    return false;
  }
  return Boolean(normalizeAdsenseClient(env.ADSENSE_CLIENT));
}
function shouldInjectAdsense(pathname, env) {
  if (!adsenseEnabled(env)) return false;
  return !pathSkipped(pathname, parseSkipPaths(env));
}
function injectAdsenseScript(response, client) {
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/html")) return response;
  const cd = (response.headers.get("content-disposition") || "").toLowerCase();
  if (cd.includes("attachment")) return response;
  if (response.status < 200 || response.status >= 300) return response;
  const safe = client.replace(/[^a-zA-Z0-9-]/g, "");
  if (!/^ca-pub-\d+$/i.test(safe)) return response;
  const snippet = `
<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${safe}" crossorigin="anonymous"><\/script>
`;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const etag = headers.get("etag");
  if (etag) {
    const clean = etag.replace(/^W\//i, "").replace(/"/g, "");
    headers.set("etag", `W/"${clean}-ads-${safe}"`);
  }
  headers.set("X-WeChat-AI-Adsense", "1");
  return new HTMLRewriter().on("head", {
    element(el) {
      el.append(snippet, { html: true });
    }
  }).transform(
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  );
}
function maybeInjectAdsense(request, response, env) {
  if (request.method !== "GET") return response;
  const pathname = new URL(request.url).pathname;
  if (!shouldInjectAdsense(pathname, env)) return response;
  const client = normalizeAdsenseClient(env.ADSENSE_CLIENT);
  if (!client) return response;
  return injectAdsenseScript(response, client);
}
function tryServeAdsTxt(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/ads.txt") return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const custom = env.ADSENSE_ADS_TXT?.trim();
  let body = null;
  if (custom) {
    body = custom.endsWith("\n") ? custom : `${custom}
`;
  } else {
    const client = normalizeAdsenseClient(env.ADSENSE_CLIENT);
    if (client) body = adsTxtFromClient(client);
  }
  if (!body) return null;
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=3600",
    "X-WeChat-AI-Adsense": "ads.txt"
  };
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(body, { status: 200, headers });
}

// cloudflare-worker/src/index.ts
function constantTimeEquals(a, b) {
  if (!a || !b) return false;
  const max = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < max; i++) {
    diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  }
  return diff === 0;
}
function isAuthorizedHealthProbe(request, env) {
  const secret = (env.LB_HEALTH_SECRET || env.ORIGIN_PROXY_SECRET || "").trim();
  if (!secret) return false;
  const headerSecret = (request.headers.get("x-wechat-ai-proxy-secret") || "").trim();
  if (headerSecret && constantTimeEquals(headerSecret, secret)) return true;
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return constantTimeEquals(auth.slice(7).trim(), secret);
  }
  return false;
}
function withEdgeSecurityHeaders(res, noStore = false) {
  const headers = new Headers(res.headers);
  if (!headers.has("X-Content-Type-Options")) {
    headers.set("X-Content-Type-Options", "nosniff");
  }
  if (!headers.has("X-Frame-Options")) {
    headers.set("X-Frame-Options", "DENY");
  }
  if (!headers.has("Referrer-Policy")) {
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  if (!headers.has("Cross-Origin-Opener-Policy")) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
  }
  if (noStore) {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers
  });
}
var index_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/__lb/health") {
      const origins2 = parseOrigins(env.ORIGINS);
      const states3 = getOrCreateStates(origins2);
      const healthyCount = states3.filter((s) => s.healthy).length;
      if (!isAuthorizedHealthProbe(request, env)) {
        return withEdgeSecurityHeaders(
          Response.json({
            ok: states3.length === 0 || healthyCount > 0,
            service: "wechat-ai-lb",
            healthyCount,
            totalCount: states3.length
          }),
          true
        );
      }
      const client = normalizeAdsenseClient(env.ADSENSE_CLIENT);
      return withEdgeSecurityHeaders(
        Response.json({
          ok: states3.length === 0 || healthyCount > 0,
          service: "wechat-ai-lb",
          mode: "non_blocking_probe",
          healthyCount,
          totalCount: states3.length,
          adsense: {
            enabled: adsenseEnabled(env),
            client: client || null
          },
          origins: states3.map((s) => ({
            url: s.url,
            healthy: s.healthy,
            lastCheck: s.lastCheck,
            failCount: s.failCount
          }))
        }),
        true
      );
    }
    const adsTxt = tryServeAdsTxt(request, env);
    if (adsTxt) return withEdgeSecurityHeaders(adsTxt);
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return withEdgeSecurityHeaders(
        new Response("WebSocket not supported", { status: 426 }),
        true
      );
    }
    if (url.pathname.startsWith("//") || url.pathname.includes("\\")) {
      return withEdgeSecurityHeaders(
        new Response("Bad Request", { status: 400 }),
        true
      );
    }
    const origins = parseOrigins(env.ORIGINS);
    if (!origins.length) {
      return withEdgeSecurityHeaders(
        new Response(
          JSON.stringify({
            error: "ORIGINS not configured",
            hint: "Set wrangler vars ORIGINS to comma-separated node base URLs"
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" }
          }
        ),
        true
      );
    }
    const states2 = getOrCreateStates(origins);
    const interval = Math.max(
      3e3,
      Number(env.HEALTH_INTERVAL_MS ?? "15000") || 15e3
    );
    if (String(env.HEALTH_ON_REQUEST || "").toLowerCase() === "true") {
      const now = Date.now();
      const due = states2.filter((s) => now - s.lastCheck >= interval);
      if (due.length > 0) {
        const timeout = Math.max(
          300,
          Number(env.HEALTH_TIMEOUT_MS ?? "1500") || 1500
        );
        const healthPath = (env.HEALTH_PATH || "/health").trim() || "/health";
        await Promise.all(due.map((s) => probeOrigin(s, healthPath, timeout)));
      }
    } else if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(runBackgroundProbes(states2, env));
    }
    const candidates = pickCandidates(states2);
    const start = nextRoundRobinIndex(candidates.length);
    const order = candidates.length <= 1 ? candidates : candidates.slice(start).concat(candidates.slice(0, start));
    const canRetry = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    const attempts = canRetry ? order : order.slice(0, 1);
    for (const origin of attempts) {
      try {
        const res = await proxyRequest(request, origin.url, env);
        if (res.status >= 502 && res.status <= 504 && canRetry && attempts.length > 1) {
          origin.failCount += 1;
          if (origin.failCount >= 2) origin.healthy = false;
          await res.body?.cancel().catch(() => {
          });
          continue;
        }
        if (res.status >= 502 && res.status <= 504) {
          origin.failCount += 1;
          if (origin.failCount >= 2) origin.healthy = false;
        } else {
          origin.healthy = true;
          origin.failCount = 0;
        }
        return withEdgeSecurityHeaders(await maybeInjectAdsense(request, res, env));
      } catch {
        origin.failCount += 1;
        if (origin.failCount >= 2) origin.healthy = false;
      }
    }
    return withEdgeSecurityHeaders(
      new Response(
        JSON.stringify({ error: "all origins failed" }),
        {
          status: 502,
          headers: { "Content-Type": "application/json" }
        }
      ),
      true
    );
  }
};
export {
  index_default as default
};
