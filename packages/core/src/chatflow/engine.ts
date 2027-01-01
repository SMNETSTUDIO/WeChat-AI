import {
  LlmClient,
  WebSearchClient,
  type LlmUpstream,
} from "@wechat-ai/llm";
import { createDefaultChatflowGraph } from "./default-graph.js";
import {
  ChatflowError,
  type ChatflowEdge,
  type ChatflowGraph,
  type ChatflowNodeBase,
  type ChatflowRunInput,
  type ChatflowRunResult,
} from "./types.js";
import {
  evalConditionAst,
  renderTemplate,
  validateChatflowGraph,
} from "./validate.js";
import {
  ALLOW_ANY_HOST,
  allowsAnyHost,
  blockedHostReason,
  blockedResolvedReason,
  normalizeHost,
  pinnedFetchText,
} from "./http-guard.js";

const _rawHttpTimeout = Number(process.env.CHATFLOW_HTTP_TIMEOUT_MS ?? "15000");
const HTTP_NODE_TIMEOUT_MS =
  Number.isFinite(_rawHttpTimeout) && _rawHttpTimeout > 0
    ? Math.max(1000, Math.floor(_rawHttpTimeout))
    : 15_000;

const HTTP_NODE_MAX_REDIRECTS = 3;
const HTTP_NODE_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_LLM_CALLS = 4;
const DEFAULT_MAX_HTTP_CALLS = 5;
const DEFAULT_MAX_SEARCH_CALLS = 3;
const DEFAULT_MAX_RUN_MS = 90_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_PUBLIC_PORTS = new Set(["", "80", "443", "8080", "8443"]);
const FORBIDDEN_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-api-key",
  "proxy-authorization",
]);

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const low = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== low) continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function deleteHeadersCaseInsensitive(
  headers: Record<string, string>,
  names: Set<string>,
): void {
  for (const k of Object.keys(headers)) {
    if (names.has(k.toLowerCase())) delete headers[k];
  }
}

async function readFetchTextBounded(resp: Response, maxBytes: number): Promise<string> {
  const declared = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`response too large: ${declared} > ${maxBytes} bytes`);
  }
  if (!resp.body) {
    const t = await resp.text();
    if (Buffer.byteLength(t, "utf8") > maxBytes) {
      throw new Error(`response too large: exceeded ${maxBytes} bytes`);
    }
    return t;
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response too large: exceeded ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function clampMaxResults(raw: unknown, fallback = 5): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return Math.max(1, Math.min(10, fallback));
  return Math.max(1, Math.min(10, n));
}

export interface ChatflowEngineOptions {
  platformLlm: LlmClient;
  toolsBaseUrl?: string;
  toolsApiKey?: string;
  webSearchEnabled?: boolean;
  webSearchMaxResults?: number;
  toolsTimeoutMs?: number;
  maxSteps?: number;
  maxNodes?: number;
  maxLlmCalls?: number;
  maxHttpCalls?: number;
  maxSearchCalls?: number;
  maxRunMs?: number;
  httpAllowHosts?: string[];
  timeZone?: string;
  /** Optional fetch override for tests (default uses DNS-pinned node:http/https). */
  fetchImpl?: typeof fetch;
}

export class ChatflowEngine {
  private opts: Required<
    Pick<
      ChatflowEngineOptions,
      | "maxSteps"
      | "maxNodes"
      | "webSearchEnabled"
      | "webSearchMaxResults"
      | "timeZone"
    >
  > &
    ChatflowEngineOptions;
  private cachedSearchClient: {
    key: string;
    client: WebSearchClient;
  } | null = null;

  constructor(opts: ChatflowEngineOptions) {
    this.opts = {
      ...opts,
      maxSteps: opts.maxSteps ?? 32,
      maxNodes: opts.maxNodes ?? 40,
      webSearchEnabled: opts.webSearchEnabled === true,
      webSearchMaxResults: clampMaxResults(opts.webSearchMaxResults ?? 5, 5),
      timeZone: opts.timeZone || "Asia/Shanghai",
    };
  }

  applyOptions(patch: Partial<Omit<ChatflowEngineOptions, "platformLlm">>): void {
    if (patch.toolsBaseUrl !== undefined) {
      this.opts.toolsBaseUrl = patch.toolsBaseUrl;
      this.cachedSearchClient = null;
    }
    if (patch.toolsApiKey !== undefined) {
      this.opts.toolsApiKey = patch.toolsApiKey;
      this.cachedSearchClient = null;
    }
    if (patch.toolsTimeoutMs !== undefined) {
      this.opts.toolsTimeoutMs = patch.toolsTimeoutMs;
      this.cachedSearchClient = null;
    }
    if (patch.webSearchEnabled !== undefined) {
      this.opts.webSearchEnabled = patch.webSearchEnabled === true;
    }
    if (patch.webSearchMaxResults !== undefined) {
      this.opts.webSearchMaxResults = clampMaxResults(patch.webSearchMaxResults, 5);
    }
    if (patch.maxSteps !== undefined) this.opts.maxSteps = patch.maxSteps;
    if (patch.maxNodes !== undefined) this.opts.maxNodes = patch.maxNodes;
    if (patch.maxLlmCalls !== undefined) this.opts.maxLlmCalls = patch.maxLlmCalls;
    if (patch.maxHttpCalls !== undefined) this.opts.maxHttpCalls = patch.maxHttpCalls;
    if (patch.maxSearchCalls !== undefined) this.opts.maxSearchCalls = patch.maxSearchCalls;
    if (patch.maxRunMs !== undefined) this.opts.maxRunMs = patch.maxRunMs;
    if (patch.httpAllowHosts !== undefined) {
      this.opts.httpAllowHosts = patch.httpAllowHosts;
    }
    if (patch.timeZone !== undefined) {
      this.opts.timeZone = patch.timeZone || "Asia/Shanghai";
    }
  }

  private getSearchClient(): WebSearchClient {
    const base = this.opts.toolsBaseUrl || "";
    const apiKey = this.opts.toolsApiKey || "";
    const timeoutMs = this.opts.toolsTimeoutMs ?? 15_000;
    const key = `${base}\0${apiKey}\0${timeoutMs}`;
    if (this.cachedSearchClient?.key === key) {
      return this.cachedSearchClient.client;
    }
    const client = new WebSearchClient({
      toolsBaseUrl: base,
      toolsApiKey: apiKey,
      timeoutMs,
    });
    this.cachedSearchClient = { key, client };
    return client;
  }

  async run(
    graphRaw: unknown | null | undefined,
    input: ChatflowRunInput,
  ): Promise<ChatflowRunResult> {
    const graph =
      graphRaw && typeof graphRaw === "object"
        ? (graphRaw as ChatflowGraph)
        : createDefaultChatflowGraph();
    const validated = validateChatflowGraph(graph, {
      maxNodes: this.opts.maxNodes,
    });
    const { graph: g, startId } = validated;
    const byId = new Map(g.nodes.map((n) => [n.id, n]));

    // Precompute outgoing adjacency list once per run (O(E) instead of O(S*E)).
    const adj = new Map<string, ChatflowEdge[]>();
    for (const e of g.edges) {
      let list = adj.get(e.source);
      if (!list) {
        list = [];
        adj.set(e.source, list);
      }
      list.push(e);
    }

    const historyText = (input.history || [])
      .map((m) => `${m.role}: ${m.content}`)
      .join("\n")
      .slice(0, 12_000);
    const memoriesText = (input.memories || []).join("\n") || "(无)";

    const vars: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    vars.query = input.userText;
    vars.user_input = input.userText;
    vars.bot_name = input.botName;
    vars.system_prompt = input.systemPrompt;
    vars.history = historyText;
    vars.memories = memoriesText;

    const maxLlmCalls = Math.max(1, this.opts.maxLlmCalls ?? DEFAULT_MAX_LLM_CALLS);
    const maxHttpCalls = Math.max(0, this.opts.maxHttpCalls ?? DEFAULT_MAX_HTTP_CALLS);
    const maxSearchCalls = Math.max(0, this.opts.maxSearchCalls ?? DEFAULT_MAX_SEARCH_CALLS);
    const maxRunMs = Math.max(1000, this.opts.maxRunMs ?? DEFAULT_MAX_RUN_MS);

    let llmCalls = 0;
    let httpCalls = 0;
    let searchCalls = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    const trace: string[] = [];
    let steps = 0;
    let current: string | null = startId;
    let finalAnswer: string | null = null;

    const runCtrl = new AbortController();
    const runTimer = setTimeout(() => runCtrl.abort(), maxRunMs);

    const fail = (
      code: ChatflowError["code"],
      message: string,
    ): never => {
      throw new ChatflowError(code, message, { promptTokens, completionTokens });
    };

    const outgoing = (nodeId: string, handle?: string | null): string | null => {
      const edges = adj.get(nodeId) ?? [];
      if (!edges.length) return null;
      if (handle === "true" || handle === "false") {
        const hit = edges.find((e) => e.sourceHandle === handle);
        if (hit) return hit.target;
        const hasAnyLabeledBranch = edges.some(
          (e) => e.sourceHandle === "true" || e.sourceHandle === "false",
        );
        if (hasAnyLabeledBranch) {
          // Never fall back to the opposite labeled branch when the taken branch is missing.
          const def = edges.find((e) => !e.sourceHandle || e.sourceHandle === "default");
          return def?.target ?? null;
        }
        return edges[0]?.target ?? null;
      }
      if (handle) {
        const hit = edges.find((e) => e.sourceHandle === handle);
        if (hit) return hit.target;
      }
      const def = edges.find((e) => !e.sourceHandle || e.sourceHandle === "default");
      if (def) return def.target;
      return edges[0]?.target ?? null;
    };

    try {
      while (current) {
        if (runCtrl.signal.aborted) {
          fail("timeout", `chatflow exceeded run deadline (${maxRunMs}ms)`);
        }
        steps += 1;
        if (steps > this.opts.maxSteps) {
          fail("max_steps", `chatflow exceeded max steps (${this.opts.maxSteps})`);
        }
        const node = byId.get(current);
        if (!node) {
          fail("node", `missing node ${current}`);
        }
        trace.push(`enter:${node!.type}:${node!.id}`);

        if (node!.type === "start") {
          current = outgoing(node!.id);
          continue;
        }

        if (node!.type === "memory") {
          vars[node!.id] = { text: memoriesText, items: input.memories };
          vars.memories = memoriesText;
          current = outgoing(node!.id);
          continue;
        }

        if (node!.type === "if-else") {
          const cond = String(
            (node!.data?.condition as string) ||
              (node!.data?.expr as string) ||
              "",
          );
          const ok = evalConditionAst(cond, vars);
          vars[node!.id] = { result: ok };
          current = outgoing(node!.id, ok ? "true" : "false");
          continue;
        }

        if (node!.type === "search") {
          searchCalls += 1;
          if (searchCalls > maxSearchCalls) {
            fail("max_steps", `chatflow exceeded max search calls (${maxSearchCalls})`);
          }
          const q = renderTemplate(
            String((node!.data?.query as string) || "{{query}}"),
            vars,
          );
          if (!this.opts.webSearchEnabled || !input.webSearchEnabled) {
            fail("search_disabled", "web search disabled (persona or WEB_SEARCH_ENABLED)");
          }
          if (!this.opts.toolsBaseUrl) {
            fail("search_disabled", "TOOLS_BASE_URL required for search node");
          }
          const client = this.getSearchClient();
          const maxR = clampMaxResults(
            node!.data?.max_results ?? this.opts.webSearchMaxResults,
            this.opts.webSearchMaxResults,
          );
          const hits = await client.search(q, maxR, runCtrl.signal);
          const text = hits
            .map((h, i) => `${i + 1}. ${h.title}\n${h.url}\n${h.snippet}`)
            .join("\n\n");
          vars[node!.id] = { text, hits, query: q };
          vars.search = text;
          current = outgoing(node!.id);
          continue;
        }

        if (node!.type === "http") {
          httpCalls += 1;
          if (httpCalls > maxHttpCalls) {
            fail("max_steps", `chatflow exceeded max http calls (${maxHttpCalls})`);
          }
          const urlTpl = String((node!.data?.url as string) || "");
          const url = renderTemplate(urlTpl, vars).trim();
          const method = String((node!.data?.method as string) || "POST").toUpperCase();
          const headersRaw = (node!.data?.headers as Record<string, string>) || {};
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "User-Agent": "WeChat-AI-Chatflow/1.0",
          };
          for (const [k, v] of Object.entries(headersRaw)) {
            if (FORBIDDEN_REQUEST_HEADERS.has(k.trim().toLowerCase())) continue;
            headers[k] = renderTemplate(String(v), vars);
          }
          const hasAuth = Object.keys(headers).some(
            (k) => k.toLowerCase() === "authorization",
          );
          if (this.opts.toolsApiKey && !hasAuth) {
            try {
              const parsedUrl = new URL(url);
              const toolsOrigin = this.toolsOrigin();
              if (toolsOrigin && parsedUrl.origin.toLowerCase() === toolsOrigin) {
                headers.Authorization = `Bearer ${this.opts.toolsApiKey}`;
              }
            } catch {
              /* handled by assertHttpAllowed in fetchHttpNode */
            }
          }
          let body: string | undefined;
          if (method !== "GET" && method !== "HEAD") {
            const bodyTpl =
              (node!.data?.body as string) ||
              JSON.stringify({ query: "{{query}}" });
            body = renderTemplate(bodyTpl, vars);
          }
          const nodeCtrl = new AbortController();
          const nodeTimer = setTimeout(() => nodeCtrl.abort(), HTTP_NODE_TIMEOUT_MS);
          const onRunAbort = () => nodeCtrl.abort();
          runCtrl.signal.addEventListener("abort", onRunAbort, { once: true });
          let status = 0;
          let respText = "";
          try {
            const resp = await this.fetchHttpNode(
              url,
              { method, headers, body },
              nodeCtrl.signal,
              Boolean(input.webSearchEnabled),
            );
            status = resp.status;
            respText = resp.text;
          } catch (err: unknown) {
            if (err instanceof ChatflowError) {
              fail(err.code, err.message);
            }
            const message = nodeCtrl.signal.aborted
              ? `timeout after ${HTTP_NODE_TIMEOUT_MS}ms`
              : err instanceof Error
                ? err.message
                : String(err);
            vars[node!.id] = { status: 0, text: `http_error: ${message}`, json: null };
            trace.push(`http_error:${message}`);
            current = outgoing(node!.id);
            continue;
          } finally {
            clearTimeout(nodeTimer);
            runCtrl.signal.removeEventListener("abort", onRunAbort);
          }
          let json: unknown = null;
          try {
            json = JSON.parse(respText);
          } catch {
            json = null;
          }
          vars[node!.id] = {
            status,
            text: respText.slice(0, 50_000),
            json,
          };
          if (status < 200 || status >= 300) {
            trace.push(`http_error:${status}`);
          }
          current = outgoing(node!.id);
          continue;
        }

        if (node!.type === "llm") {
          llmCalls += 1;
          if (llmCalls > maxLlmCalls) {
            fail("max_steps", `chatflow exceeded max llm calls (${maxLlmCalls})`);
          }
          const system = renderTemplate(
            String(
              (node!.data?.system as string) ||
                (node!.data?.system_prompt as string) ||
                "{{system_prompt}}",
            ),
            vars,
          );
          const prompt = renderTemplate(
            String(
              (node!.data?.prompt as string) ||
                (node!.data?.user as string) ||
                "{{query}}",
            ),
            vars,
          );
          const rawTemp = Number(node!.data?.temperature);
          const temperature = Number.isFinite(rawTemp)
            ? Math.max(0, Math.min(2, rawTemp))
            : undefined;
          const client = this.resolveLlmClient(input.upstream ?? null);
          const messages = [
            { role: "system" as const, content: system },
            { role: "user" as const, content: prompt },
          ];
          const usage = await client.chatWithUsage(messages, {
            tools: [],
            timeZone: this.opts.timeZone,
            temperature,
            signal: runCtrl.signal,
          });
          promptTokens += usage.promptTokens;
          completionTokens += usage.completionTokens;
          const text = usage.text.trim();
          vars[node!.id] = { text, model: usage.model };
          vars.llm_text = text;
          current = outgoing(node!.id);
          continue;
        }

        if (node!.type === "answer") {
          const ans = renderTemplate(
            String(
              (node!.data?.answer as string) ||
                (node!.data?.text as string) ||
                "{{llm_text}}",
            ),
            vars,
          ).trim();
          finalAnswer = ans || finalAnswer;
          vars[node!.id] = { text: ans };
          if (ans) break;
          current = outgoing(node!.id);
          continue;
        }

        fail("node", `unsupported node type ${node!.type}`);
      }

      if (!finalAnswer?.trim()) {
        fail("no_answer", "chatflow produced no answer");
      }

      return {
        text: finalAnswer!.trim(),
        trace,
        steps,
        promptTokens,
        completionTokens,
      };
    } finally {
      clearTimeout(runTimer);
    }
  }

  private resolveLlmClient(upstream: LlmUpstream | null): LlmClient {
    if (upstream) {
      if (!this.opts.toolsBaseUrl || !this.opts.toolsApiKey) {
        throw new ChatflowError(
          "node",
          "User custom LLM requires TOOLS_BASE_URL and TOOLS_API_KEY",
        );
      }
      return LlmClient.forUserUpstream({
        toolsBaseUrl: this.opts.toolsBaseUrl,
        toolsApiKey: this.opts.toolsApiKey,
        upstream,
      });
    }
    return this.opts.platformLlm;
  }

  private toolsOrigin(): string | null {
    const base = (this.opts.toolsBaseUrl || "").trim();
    if (!base) return null;
    try {
      return new URL(base).origin.toLowerCase();
    } catch {
      return null;
    }
  }

  private toolsHost(): string | null {
    const base = (this.opts.toolsBaseUrl || "").trim();
    if (!base) return null;
    try {
      return new URL(base).hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  private toolsHostPort(): string | null {
    const base = (this.opts.toolsBaseUrl || "").trim();
    if (!base) return null;
    try {
      return new URL(base).host.toLowerCase();
    } catch {
      return null;
    }
  }

  private canonicalizePath(pathname: string): string | null {
    let decoded = pathname;
    for (let i = 0; i < 3; i++) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return null;
      }
      if (next === decoded) break;
      decoded = next;
    }
    if (decoded.includes("\\") || decoded.includes("\0")) return null;
    const normalized = decoded.replace(/\/{2,}/g, "/");
    const segs: string[] = [];
    for (const seg of normalized.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") segs.pop();
      else segs.push(seg);
    }
    return "/" + segs.join("/").toLowerCase();
  }

  private async assertHttpAllowed(
    url: string,
    personaWebSearchEnabled: boolean,
  ): Promise<{ parsed: URL; isToolsTarget: boolean }> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ChatflowError("http_blocked", "invalid http node URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ChatflowError("http_blocked", "http node only allows http(s)");
    }
    if (parsed.username || parsed.password) {
      throw new ChatflowError("http_blocked", "http node forbids URL credentials");
    }
    const host = normalizeHost(parsed.hostname);
    const entries = (this.opts.httpAllowHosts || [])
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    const anyHost = allowsAnyHost(entries);
    const allow = new Set(
      entries.filter((h) => h !== ALLOW_ANY_HOST).map((h) => normalizeHost(h)),
    );
    const toolsHost = this.toolsHost();
    if (toolsHost) allow.add(toolsHost);
    if (!anyHost) {
      if (!allow.size) {
        throw new ChatflowError(
          "http_blocked",
          "http node blocked: no TOOLS_BASE_URL / CHATFLOW_HTTP_ALLOWLIST",
        );
      }
      if (!allow.has(host)) {
        throw new ChatflowError(
          "http_blocked",
          `http node host not allowlisted: ${host}`,
        );
      }
    }
    const toolsOrigin = this.toolsOrigin();
    const toolsHostPort = this.toolsHostPort();
    const sameHostPort = Boolean(
      toolsHostPort && parsed.host.toLowerCase() === toolsHostPort,
    );
    if (sameHostPort && toolsOrigin && parsed.origin.toLowerCase() !== toolsOrigin) {
      throw new ChatflowError(
        "http_blocked",
        "http node scheme mismatch with TOOLS_BASE_URL",
      );
    }
    const isToolsTarget = Boolean(
      toolsOrigin && parsed.origin.toLowerCase() === toolsOrigin,
    );
    if (isToolsTarget) {
      const p = this.canonicalizePath(parsed.pathname);
      if (!p) {
        throw new ChatflowError("http_blocked", "http node invalid path encoding");
      }
      if (p === "/v1/chat/completions" || p.startsWith("/v1/chat/completions/")) {
        throw new ChatflowError(
          "http_blocked",
          "http node cannot call tools /v1/chat/completions directly (use llm node)",
        );
      }
      if (
        (p === "/v1/web-search" || p.startsWith("/v1/web-search/")) &&
        !(this.opts.webSearchEnabled && personaWebSearchEnabled)
      ) {
        throw new ChatflowError(
          "http_blocked",
          "http node web-search call disabled (persona or WEB_SEARCH_ENABLED)",
        );
      }
      return { parsed, isToolsTarget: true };
    }
    const reason =
      blockedHostReason(host) ?? (await blockedResolvedReason(host));
    if (reason) {
      throw new ChatflowError(
        "http_blocked",
        `http node private host blocked: ${host} (${reason})`,
      );
    }
    if (!ALLOWED_PUBLIC_PORTS.has(parsed.port)) {
      throw new ChatflowError(
        "http_blocked",
        `http node port not allowed: ${parsed.port}`,
      );
    }
    return { parsed, isToolsTarget: false };
  }

  private async fetchHttpNode(
    startUrl: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    signal: AbortSignal,
    personaWebSearchEnabled: boolean,
  ): Promise<{ status: number; text: string }> {
    let url = startUrl;
    let method = init.method;
    let body = init.body;
    let headers = { ...init.headers };

    for (let hop = 0; ; hop++) {
      const { parsed, isToolsTarget } = await this.assertHttpAllowed(
        url,
        personaWebSearchEnabled,
      );

      let status = 0;
      let location: string | undefined;
      let text = "";

      if (this.opts.fetchImpl) {
        const resp = await this.opts.fetchImpl(parsed.toString(), {
          method,
          headers,
          body,
          signal,
          redirect: "manual",
        });
        status = resp.status;
        location = resp.headers.get("location") ?? undefined;
        if (!REDIRECT_STATUSES.has(status) || !location) {
          text = await readFetchTextBounded(resp, HTTP_NODE_MAX_BYTES);
          return { status, text };
        }
        await resp.body?.cancel().catch(() => {});
      } else {
        try {
          const res = await pinnedFetchText(parsed, {
            method,
            headers,
            body,
            timeoutMs: HTTP_NODE_TIMEOUT_MS,
            maxBytes: HTTP_NODE_MAX_BYTES,
            allowInternal: isToolsTarget,
            signal,
          });
          status = res.status;
          location = headerValue(res.headers, "location");
          if (!REDIRECT_STATUSES.has(status) || !location) {
            return { status, text: res.text };
          }
        } catch (err) {
          if (
            err instanceof Error &&
            (err as { code?: string }).code === "ERR_HTTP_BLOCKED"
          ) {
            throw new ChatflowError(
              "http_blocked",
              `http node private host blocked: ${err.message.replace(/^http_blocked:/, "")}`,
            );
          }
          throw err;
        }
      }

      if (hop >= HTTP_NODE_MAX_REDIRECTS) {
        throw new ChatflowError(
          "http_blocked",
          `http node exceeded ${HTTP_NODE_MAX_REDIRECTS} redirects`,
        );
      }

      let next: URL;
      try {
        next = new URL(location, parsed);
      } catch {
        throw new ChatflowError(
          "http_blocked",
          `http node redirect to invalid URL: ${location}`,
        );
      }
      // Strip sensitive headers case-insensitively on ANY origin change (incl. https→http downgrade).
      if (next.origin !== parsed.origin) {
        deleteHeadersCaseInsensitive(headers, SENSITIVE_REDIRECT_HEADERS);
      }
      if (
        status === 303 ||
        (body !== undefined && status !== 307 && status !== 308)
      ) {
        method = "GET";
        body = undefined;
        deleteHeadersCaseInsensitive(headers, new Set(["content-type"]));
      }
      url = next.toString();
    }
  }
}

export function isChatflowGraph(raw: unknown): raw is ChatflowGraph {
  try {
    validateChatflowGraph(raw);
    return true;
  } catch {
    return false;
  }
}

export function summarizeGraph(graph: ChatflowGraph | null | undefined): {
  nodeCount: number;
  types: string[];
} {
  if (!graph?.nodes?.length) return { nodeCount: 0, types: [] };
  const types = [...new Set(graph.nodes.map((n: ChatflowNodeBase) => n.type))];
  return { nodeCount: graph.nodes.length, types };
}
