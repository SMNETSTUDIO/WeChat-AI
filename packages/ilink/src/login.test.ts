import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateILinkBaseUrl } from "./login.js";

describe("validateILinkBaseUrl", () => {
  it("accepts exact and subdomain HTTPS weixin.qq.com URLs without creds, query, hash, or odd ports", () => {
    assert.equal(validateILinkBaseUrl("https://ilinkai.weixin.qq.com"), "https://ilinkai.weixin.qq.com");
    assert.equal(validateILinkBaseUrl("https://weixin.qq.com:443/"), "https://weixin.qq.com");
  });

  it("rejects lookalikes, non-HTTPS, credentials, query/hash, and non-443 ports", () => {
    for (const bad of [
      "",
      "http://ilinkai.weixin.qq.com",
      "https://evil.com/.weixin.qq.com",
      "https://notweixin.qq.com",
      "https://user:pass@ilinkai.weixin.qq.com",
      "https://ilinkai.weixin.qq.com?x=1",
      "https://ilinkai.weixin.qq.com#frag",
      "https://ilinkai.weixin.qq.com:8443",
      "ftp://ilinkai.weixin.qq.com",
    ]) {
      assert.equal(validateILinkBaseUrl(bad), null, `expected reject for ${bad}`);
    }
  });
});
