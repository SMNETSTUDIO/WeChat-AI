import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "./index";
import { buildUpstreamHeaders, buildUpstreamUrl } from "./proxy";
import { parseSkipPaths, pathSkipped } from "./adsense";
import { parseOrigins, type LbEnv } from "./origins";

describe("cloudflare-worker proxy URL hardening", () => {
  it("blocks scheme-relative and backslash paths from overriding origin", () => {
    const base = "https://origin-a.example.com:8443";
    assert.equal(buildUpstreamUrl(new URL("https://lb.example.com//evil.test/x"), base), null);
    assert.equal(buildUpstreamUrl(new URL("https://lb.example.com/\\evil.test/x"), base), null);
    assert.equal(buildUpstreamUrl(new URL("https://lb.example.com/api/v1/ok?a=1"), base)?.toString(), "https://origin-a.example.com:8443/api/v1/ok?a=1");
  });

  it("strips spoofed proxy secret, x-forwarded-host, and Connection-listed headers", () => {
    const req = new Request("https://lb.example.com/api/v1/auth/me", {
      headers: {
        "CF-Connecting-IP": "198.51.100.7",
        "X-Forwarded-For": "203.0.113.9",
        "X-Forwarded-Proto": "http",
        "X-WeChat-AI-Proxy-Secret": "forged",
        "X-Forwarded-Host": "evil.example",
        Connection: "x-secret-hop",
        "X-Secret-Hop": "drop-me",
      },
    });
    const env: LbEnv = { ORIGINS: "https://o1.example.com" };
    const out = buildUpstreamHeaders(req, "https://o1.example.com", env, "lb.example.com");
    assert.equal(out.get("x-wechat-ai-proxy-secret"), null);
    assert.equal(out.get("x-secret-hop"), null);
    assert.equal(out.get("x-forwarded-for"), "198.51.100.7");
    assert.equal(out.get("x-forwarded-proto"), "https");
    assert.equal(out.get("x-forwarded-host"), "lb.example.com");
  });
});

describe("cloudflare-worker origins & adsense", () => {
  it("defaults schemeless non-loopback origins to https", () => {
    const list = parseOrigins("origin1.example.com, 127.0.0.1:8787");
    assert.deepEqual(list, ["https://origin1.example.com", "http://127.0.0.1:8787"]);
  });

  it("skips /app, /chatflow, and /admin by default for AdSense", () => {
    const skips = parseSkipPaths({ ORIGINS: "" });
    assert.equal(pathSkipped("/app", skips), true);
    assert.equal(pathSkipped("/chatflow", skips), true);
    assert.equal(pathSkipped("/admin", skips), true);
    assert.equal(pathSkipped("/", skips), false);
    assert.equal(pathSkipped("/docs", skips), false);
  });
});

describe("cloudflare-worker fetch handler", () => {
  it("redacts origin URLs on unauthenticated /__lb/health and reveals when authorized", async () => {
    const env: LbEnv = {
      ORIGINS: "https://secret-origin-1.internal:8787",
      ORIGIN_PROXY_SECRET: "lb-sec-123",
    };
    const pubRes = await worker.fetch(new Request("https://lb.example.com/__lb/health"), env);
    const pubJson = (await pubRes.json()) as Record<string, unknown>;
    assert.equal(pubJson.origins, undefined);
    assert.equal(pubJson.totalCount, 1);

    const authRes = await worker.fetch(
      new Request("https://lb.example.com/__lb/health", {
        headers: { "X-WeChat-AI-Proxy-Secret": "lb-sec-123" },
      }),
      env,
    );
    const authJson = (await authRes.json()) as { origins: Array<{ url: string }> };
    assert.equal(authJson.origins.length, 1);
    assert.equal(authJson.origins[0]!.url, "https://secret-origin-1.internal:8787");
  });

  it("rejects scheme-relative path before contacting any origin", async () => {
    const res = await worker.fetch(
      new Request("https://lb.example.com//attacker.example/steal"),
      { ORIGINS: "https://o1.example.com" },
    );
    assert.equal(res.status, 400);
  });

  it("does not retry non-idempotent POST across origins on 502", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("bad gateway", { status: 502 });
    }) as typeof fetch;
    try {
      const res = await worker.fetch(
        new Request("https://lb.example.com/api/v1/admin/broadcast", {
          method: "POST",
          body: JSON.stringify({ text: "hi" }),
        }),
        { ORIGINS: "https://o1.example.com,https://o2.example.com" },
      );
      assert.equal(res.status, 502);
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("hides internal error detail and sets security headers on 502", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("internal socket failure 10.0.0.99:8787");
    }) as typeof fetch;
    try {
      const res = await worker.fetch(
        new Request("https://lb.example.com/api/v1/health"),
        { ORIGINS: "https://o1.example.com" },
      );
      assert.equal(res.status, 502);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.detail, undefined);
      assert.equal(JSON.stringify(body).includes("10.0.0.99"), false);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
