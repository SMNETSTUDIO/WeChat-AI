import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadStaticAssets, pickEncoded } from "./static-pages.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(THIS_DIR, "../public");
const HTML_FILES = [
  "index.html",
  "docs.html",
  "app.html",
  "admin.html",
  "chatflow.html",
] as const;

describe("static-pages", () => {
  const loaded = loadStaticAssets(PUBLIC_DIR, "https://chat.example.com");

  it("loads all 5 HTML pages and self-hosted assets with content-hashed URLs", () => {
    for (const route of ["/", "/app", "/docs", "/admin", "/chatflow"]) {
      const page = loaded.pages.get(route);
      assert.ok(page, `missing page for route ${route}`);
      const html = String(page.body);
      for (const asset of [
        "/assets/wa-icons.css",
        "/assets/wa-shared.css",
        "/assets/wa-shared.js",
      ]) {
        const expected = `${asset}?v=${loaded.assetHashes.get(asset)}`;
        assert.match(
          expected,
          new RegExp(`^${asset.replace(/\./g, "\\.")}\\?v=[a-f0-9]{16}$`),
          `hash format for ${asset}`,
        );
        assert.ok(
          html.includes(expected),
          `${route} should reference versioned ${expected}`,
        );
      }
    }

    const iconsCss = loaded.assets.get("/assets/wa-icons.css");
    assert.ok(iconsCss, "missing /assets/wa-icons.css");
    const fontHash = loaded.assetHashes.get("/assets/fonts/bootstrap-icons.woff2");
    assert.match(fontHash ?? "", /^[a-f0-9]{16}$/, "woff2 hash should be 16 hex chars");
    assert.ok(
      String(iconsCss.body).includes(
        `/assets/fonts/bootstrap-icons.woff2?v=${fontHash}`,
      ),
      "wa-icons.css should rewrite bootstrap-icons.woff2 URL with ?v=<16-hex>",
    );

    const woff2 = loaded.assets.get("/assets/fonts/bootstrap-icons.woff2");
    assert.ok(woff2, "missing /assets/fonts/bootstrap-icons.woff2");
    assert.equal(woff2.contentType, "font/woff2");
    assert.equal(woff2.encoded.length, 0);

    assert.ok(loaded.assets.get("/assets/wa-shared.css"), "missing wa-shared.css");
    assert.ok(loaded.assets.get("/assets/wa-shared.js"), "missing wa-shared.js");
  });

  it("negotiates content encoding via pickEncoded and emits weak ETags for compressed variants", () => {
    const page = loaded.pages.get("/");
    assert.ok(page, "missing / page");
    assert.ok(page.encoded.length > 0, "expected precompressed variants for /");
    for (const v of page.encoded) {
      assert.match(v.etag, /^W\/".+"$/, `expected weak ETag for ${v.encoding}`);
    }
    assert.equal(pickEncoded(page, "br;q=0, gzip;q=1")?.encoding, "gzip");
    assert.equal(pickEncoded(page, "identity;q=1, *;q=0"), null);
    assert.equal(pickEncoded(page, "br, gzip")?.encoding, "br");
  });

  it("enforces offline self-hosting and security invariants across all HTML files", () => {
    for (const file of HTML_FILES) {
      const raw = fs.readFileSync(path.join(PUBLIC_DIR, file), "utf8");
      assert.doesNotMatch(raw, /cdn\.jsdelivr\.net/i, `${file} must not reference jsDelivr`);
      assert.doesNotMatch(raw, /api\.qrserver\.com/i, `${file} must not reference qrserver`);
      assert.doesNotMatch(raw, /(?<![.\w])onload\s*=/i, `${file} must not use inline onload=`);

      if (file === "app.html") {
        assert.doesNotMatch(raw, /(?<![.\w])onclick\s*=/i, "app.html must not use inline onclick=");
      }
      if (file === "admin.html") {
        assert.match(
          raw,
          /<meta\s+name="robots"\s+content="noindex,\s*nofollow"/i,
          "admin.html must include robots noindex, nofollow meta tag",
        );
      }
      if (file === "app.html" || file === "admin.html") {
        assert.doesNotMatch(
          raw,
          /window\.confirm\s*\(|window\.prompt\s*\(|globalThis\.prompt\s*\(/,
          `${file} must not call blocking native confirm/prompt`,
        );
      }
    }
  });

  it("parses wa-shared.js and every inline script block without syntax errors", () => {
    const sharedJsPath = path.join(PUBLIC_DIR, "assets/wa-shared.js");
    const sharedJs = fs.readFileSync(sharedJsPath, "utf8");
    new vm.Script(sharedJs, { filename: "assets/wa-shared.js" });

    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let totalInline = 0;
    for (const file of HTML_FILES) {
      const raw = fs.readFileSync(path.join(PUBLIC_DIR, file), "utf8");
      let idx = 0;
      for (const m of raw.matchAll(scriptRe)) {
        const attrs = m[1] ?? "";
        const body = m[2] ?? "";
        if (/\bsrc\s*=/i.test(attrs)) continue;
        if (/\btype\s*=\s*["']?application\/ld\+json["']?/i.test(attrs)) continue;
        if (!body.trim()) continue;
        idx++;
        totalInline++;
        new vm.Script(body, { filename: `${file}#inline-script-${idx}` });
      }
    }
    assert.ok(totalInline >= 5, `expected at least 5 inline scripts checked, got ${totalInline}`);
  });

  it("emits per-page SHA-256 CSP matching inline scripts with no unsafe-inline in script-src", async () => {
    const { createHash } = await import("node:crypto");
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    for (const route of ["/", "/app", "/docs", "/admin", "/chatflow"]) {
      const page = loaded.pages.get(route);
      assert.ok(page, `missing page for route ${route}`);
      const csp = page.csp || "";
      assert.ok(csp.length > 0, `${route} missing csp`);
      const scriptSrc =
        csp
          .split(";")
          .map((s) => s.trim())
          .find((s) => s.startsWith("script-src ")) ?? "";
      assert.ok(scriptSrc.length > 0, `${route} missing script-src in ${csp}`);
      assert.ok(
        !scriptSrc.includes("'unsafe-inline'"),
        `${route} script-src must not allow unsafe-inline: ${csp}`,
      );
      assert.ok(csp.includes("object-src 'none'"), `${route} missing object-src 'none': ${csp}`);

      const html = String(page.body);
      for (const m of html.matchAll(scriptRe)) {
        const attrs = m[1] ?? "";
        const body = m[2] ?? "";
        if (/\bsrc\s*=/i.test(attrs)) continue;
        if (/\btype\s*=\s*["']?application\/ld\+json["']?/i.test(attrs)) continue;
        if (!body.trim()) continue;
        const expectedHash = `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
        assert.ok(
          scriptSrc.includes(expectedHash),
          `${route} script-src missing hash ${expectedHash}`,
        );
      }
    }
  });
});
