import {
  getOrCreateStates,
  parseOrigins,
  pickCandidates,
  nextRoundRobinIndex,
  runBackgroundProbes,
  probeOrigin,
  type LbEnv,
} from "./origins";
import { proxyRequest } from "./proxy";
import {
  adsenseEnabled,
  maybeInjectAdsense,
  normalizeAdsenseClient,
  tryServeAdsTxt,
} from "./adsense";

function constantTimeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const max = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < max; i++) {
    diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  }
  return diff === 0;
}

function isAuthorizedHealthProbe(request: Request, env: LbEnv): boolean {
  const secret = (env.LB_HEALTH_SECRET || env.ORIGIN_PROXY_SECRET || "").trim();
  if (!secret) return false;
  const headerSecret = (
    request.headers.get("x-wechat-ai-proxy-secret") || ""
  ).trim();
  if (headerSecret && constantTimeEquals(headerSecret, secret)) return true;
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return constantTimeEquals(auth.slice(7).trim(), secret);
  }
  return false;
}

function withEdgeSecurityHeaders(res: Response, noStore = false): Response {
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
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    env: LbEnv,
    ctx?: { waitUntil?: (p: Promise<unknown>) => void },
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/__lb/health") {
      const origins = parseOrigins(env.ORIGINS);
      const states = getOrCreateStates(origins);
      const healthyCount = states.filter((s) => s.healthy).length;
      if (!isAuthorizedHealthProbe(request, env)) {
        return withEdgeSecurityHeaders(
          Response.json({
            ok: states.length === 0 || healthyCount > 0,
            service: "wechat-ai-lb",
            healthyCount,
            totalCount: states.length,
          }),
          true,
        );
      }
      const client = normalizeAdsenseClient(env.ADSENSE_CLIENT);
      return withEdgeSecurityHeaders(
        Response.json({
          ok: states.length === 0 || healthyCount > 0,
          service: "wechat-ai-lb",
          mode: "non_blocking_probe",
          healthyCount,
          totalCount: states.length,
          adsense: {
            enabled: adsenseEnabled(env),
            client: client || null,
          },
          origins: states.map((s) => ({
            url: s.url,
            healthy: s.healthy,
            lastCheck: s.lastCheck,
            failCount: s.failCount,
          })),
        }),
        true,
      );
    }

    // Edge-served ads.txt (AdSense site verification / authorization)
    const adsTxt = tryServeAdsTxt(request, env);
    if (adsTxt) return withEdgeSecurityHeaders(adsTxt);

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return withEdgeSecurityHeaders(
        new Response("WebSocket not supported", { status: 426 }),
        true,
      );
    }

    // Reject scheme-relative or backslash paths at the edge immediately.
    if (url.pathname.startsWith("//") || url.pathname.includes("\\")) {
      return withEdgeSecurityHeaders(
        new Response("Bad Request", { status: 400 }),
        true,
      );
    }

    const origins = parseOrigins(env.ORIGINS);
    if (!origins.length) {
      return withEdgeSecurityHeaders(
        new Response(
          JSON.stringify({
            error: "ORIGINS not configured",
            hint: "Set wrangler vars ORIGINS to comma-separated node base URLs",
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          },
        ),
        true,
      );
    }

    const states = getOrCreateStates(origins);
    const interval = Math.max(
      3000,
      Number(env.HEALTH_INTERVAL_MS ?? "15000") || 15_000,
    );

    // Never block user requests on health probes (default).
    if (String(env.HEALTH_ON_REQUEST || "").toLowerCase() === "true") {
      const now = Date.now();
      const due = states.filter((s) => now - s.lastCheck >= interval);
      if (due.length > 0) {
        const timeout = Math.max(
          300,
          Number(env.HEALTH_TIMEOUT_MS ?? "1500") || 1500,
        );
        const healthPath = (env.HEALTH_PATH || "/health").trim() || "/health";
        await Promise.all(due.map((s) => probeOrigin(s, healthPath, timeout)));
      }
    } else if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(runBackgroundProbes(states, env));
    }

    const candidates = pickCandidates(states);
    const start = nextRoundRobinIndex(candidates.length);
    const order =
      candidates.length <= 1
        ? candidates
        : candidates.slice(start).concat(candidates.slice(0, start));

    // Only retry idempotent bodyless methods across origins so ReadableStream
    // request bodies are never reused and mutations are never duplicated.
    const canRetry =
      request.method === "GET" ||
      request.method === "HEAD" ||
      request.method === "OPTIONS";
    const attempts = canRetry ? order : order.slice(0, 1);

    for (const origin of attempts) {
      try {
        const res = await proxyRequest(request, origin.url, env);
        if (
          res.status >= 502 &&
          res.status <= 504 &&
          canRetry &&
          attempts.length > 1
        ) {
          origin.failCount += 1;
          if (origin.failCount >= 2) origin.healthy = false;
          await res.body?.cancel().catch(() => {});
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
          headers: { "Content-Type": "application/json" },
        },
      ),
      true,
    );
  },
};
