import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evalConditionAst,
  renderTemplate,
  validateChatflowGraph,
} from "./chatflow/validate.js";
import { ChatflowEngine } from "./chatflow/engine.js";
import { ChatflowError, type ChatflowGraph } from "./chatflow/types.js";
import { parseMultiBubbleReply } from "./reply-format.js";

describe("core security & perf hardening", () => {
  it("renderTemplate handles 50k unclosed {{ linearly without catastrophic backtracking", () => {
    const start = Date.now();
    const input = "{{".repeat(25_000);
    const out = renderTemplate(input, { name: "alice" });
    const elapsed = Date.now() - start;
    assert.ok(out.length > 0);
    assert.ok(elapsed < 1000, `expected linear runtime, took ${elapsed}ms`);
  });

  it("renderTemplate blocks __proto__, constructor, and prototype lookups", () => {
    const vars = { user: { name: "alice" } } as Record<string, unknown>;
    assert.equal(renderTemplate("{{__proto__}}", vars), "");
    assert.equal(renderTemplate("{{constructor.prototype}}", vars), "");
    assert.equal(renderTemplate("{{user.__proto__.toString}}", vars), "");
    assert.equal(renderTemplate("{{user.constructor}}", vars), "");
    assert.equal(renderTemplate("{{user.name}}", vars), "alice");
  });

  it("evalConditionAst prevents operator injection via user_input", () => {
    const vars = { user_input: "x == x" };
    assert.equal(evalConditionAst("{{user_input}}", vars), false);
    assert.equal(
      evalConditionAst("{{user_input}} == 'expected'", vars),
      false,
    );
    assert.equal(evalConditionAst("{{user_input}} == 'x == x'", vars), true);
  });

  it("validateChatflowGraph rejects dangerous node IDs", () => {
    const g: ChatflowGraph = {
      version: 1,
      nodes: [
        { id: "__proto__", type: "start" },
        { id: "a", type: "answer", data: { text: "hi" } },
      ],
      edges: [{ id: "e1", source: "__proto__", target: "a" }],
    };
    const res = validateChatflowGraph(g);
    assert.equal(res.ok, false);
  });

  it("ChatflowEngine throws no_answer when false branch is missing instead of taking true branch", async () => {
    const graph: ChatflowGraph = {
      version: 1,
      nodes: [
        { id: "s", type: "start" },
        {
          id: "cond",
          type: "if-else",
          data: { expr: "{{user_input}} == 'yes'" },
        },
        { id: "yes", type: "answer", data: { text: "YES_BRANCH" } },
      ],
      edges: [
        { id: "e1", source: "s", target: "cond" },
        { id: "e2", source: "cond", target: "yes", sourceHandle: "true" },
      ],
    };

    const engine = new ChatflowEngine({
      platformLlm: {} as never,
    });

    await assert.rejects(
      () =>
        engine.run(graph, {
          userText: "no",
          botName: "Bot",
          systemPrompt: "sys",
          history: [],
          memories: [],
        }),
      (err: unknown) => err instanceof ChatflowError && err.code === "no_answer",
    );
  });

  it("ChatflowEngine strips sensitive headers case-insensitively on cross-origin redirect", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchMock = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs: Record<string, string> = {};
      const h = new Headers(init?.headers);
      h.forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      seen.push({ url, headers: hdrs });
      if (url.startsWith("https://a.example/")) {
        return new Response("", {
          status: 302,
          headers: { location: "https://b.example/target" },
        });
      }
      return new Response("ok-body", { status: 200 });
    }) as typeof fetch;

    const graph: ChatflowGraph = {
      version: 1,
      nodes: [
        { id: "s", type: "start" },
        {
          id: "h",
          type: "http",
          data: {
            url: "https://a.example/start",
            method: "GET",
            headers: {
              Authorization: "Bearer super-secret",
              Cookie: "sid=secret",
              "X-Api-Key": "k-secret",
              "X-Trace": "keep-me",
            },
          },
        },
        { id: "a", type: "answer", data: { text: "{{http_body}}" } },
      ],
      edges: [
        { id: "e1", source: "s", target: "h" },
        { id: "e2", source: "h", target: "a" },
      ],
    };

    const engine = new ChatflowEngine({
      platformLlm: {} as never,
      httpAllowHosts: ["a.example", "b.example"],
      fetchImpl: fetchMock,
    });

    const res = await engine.run(graph, {
      userText: "hi",
      botName: "Bot",
      systemPrompt: "sys",
      history: [],
      memories: [],
    });
    assert.equal(res.text, "ok-body");
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.headers.authorization, "Bearer super-secret");
    assert.equal(seen[1]!.headers.authorization, undefined);
    assert.equal(seen[1]!.headers.cookie, undefined);
    assert.equal(seen[1]!.headers["x-api-key"], undefined);
    assert.equal(seen[1]!.headers["x-trace"], "keep-me");
  });

  it("parseMultiBubbleReply returns empty parts/displayText for recognized empty JSON envelope", () => {
    const parsed = parseMultiBubbleReply('{"messages":[]}', {
      maxBubbles: 5,
      maxChunkChars: 72,
      maxStickers: 2,
      fallbackSplit: true,
    });
    assert.equal(parsed.fromJson, true);
    assert.equal(parsed.parts.length, 0);
    assert.equal(parsed.displayText, "");
  });
});
