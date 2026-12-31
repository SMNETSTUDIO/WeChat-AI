import OpenAI, { type ClientOptions } from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";

/**
 * Platform (admin) LLM: main site connects directly via baseURL/apiKey.
 * User custom LLM: route through tools gateway (TOOLS_BASE_URL) with `upstream`
 * so only the HF tools process dials the user's API.
 */
export interface LlmUpstream {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface LlmConfig {
  /**
   * When toolsGateway is set, chat goes to tools /v1/chat/completions.
   * Otherwise baseURL is the real OpenAI-compatible platform endpoint.
   */
  baseURL: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * HF / tools gateway root (no trailing slash), e.g. http://127.0.0.1:7860
   * Used for user-custom upstream and web search.
   */
  toolsBaseUrl?: string;
  toolsApiKey?: string;
  /** Default upstream injected on every chat (user custom provider). */
  defaultUpstream?: LlmUpstream | null;
  /**
   * Per-request wall clock for one completion. Without it the OpenAI SDK
   * defaults to 600s × 3 retries = 30 minutes, during which the job holds a
   * reply-consumer slot and keeps the bot:peer chain locked.
   */
  timeoutMs?: number;
  /**
   * Override the HTTP layer used for the platform path. The OpenAI SDK bundles
   * node-fetch, so a global stub cannot reach it — this seam is what makes the
   * request body assertable, and it also leaves room for a proxy agent later.
   */
  fetchImpl?: typeof fetch;
}

/** Default completion timeout. Deliberately looser than TOOLS_TIMEOUT_MS (search). */
export const DEFAULT_LLM_TIMEOUT_MS = Number(
  process.env.LLM_TIMEOUT_MS ?? "120000",
);

export interface ChatTextPart {
  type: "text";
  text: string;
}

export interface ChatImagePart {
  type: "image_url";
  image_url: {
    /** https URL or a `data:<mime>;base64,...` URI */
    url: string;
    detail?: "auto" | "low" | "high";
  };
}

/** Multimodal content parts (OpenAI-compatible vision shape). */
export type ChatContentPart = ChatTextPart | ChatImagePart;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  /**
   * Plain text, or content parts for vision. Only `user` messages are sent as
   * parts — providers disagree about array content on system/assistant, so
   * those are flattened to text.
   */
  content: string | ChatContentPart[];
}

/** Readable text for history / logs / token bookkeeping. */
export function flattenChatContent(
  content: string | ChatContentPart[],
): string {
  if (typeof content === "string") return content;
  return content
    .map((p) => (p.type === "text" ? p.text : "[图片]"))
    .filter(Boolean)
    .join("\n");
}

export interface ChatResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model: string;
}

export type BuiltinToolName = "get_current_time" | "web_search";

export interface ChatCallOptions {
  /** Whitelist of built-in tools to expose (empty / omit = no tools) */
  tools?: BuiltinToolName[];
  /** IANA timezone for get_current_time (default Asia/Shanghai) */
  timeZone?: string;
  /** Max tool round-trips (default 2) */
  maxToolRounds?: number;
  /**
   * Per-call model override — used to route image messages to a vision model.
   * Ignored on the user-custom-upstream path: that provider only knows its own
   * model names, so `upstream.model` stays authoritative there.
   */
  model?: string;
  /**
   * Per-call max_tokens override. Used to keep an image caption to a
   * description rather than paying for a full reply-sized completion.
   */
  maxTokens?: number;
  /** Override default upstream for this call (user custom API via tools) */
  upstream?: LlmUpstream | null;
  /**
   * Optional AbortSignal to cancel the completion mid-flight.
   */
  signal?: AbortSignal;
  /**
   * Optional per-call temperature override (clamped to 0..2).
   */
  temperature?: number;
  /**
   * When web_search tool is enabled, called by the client to execute search
   * exclusively via the tools gateway (main site never dials search engines).
   */
  webSearch?: (query: string, maxResults?: number) => Promise<string>;
}

const TIME_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "get_current_time",
    description:
      "Get the current date and time. Use when the user asks about now, today, weekday, or relative time.",
    parameters: {
      type: "object",
      properties: {
        timeZone: {
          type: "string",
          description:
            "Optional IANA timezone, e.g. Asia/Shanghai. Defaults to server config.",
        },
      },
      additionalProperties: false,
    },
  },
};

const WEB_SEARCH_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "web_search",
    description:
      "Search the public web for up-to-date facts, news, or references. Use when the answer needs current information.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query in natural language",
        },
        max_results: {
          type: "integer",
          description: "Max results 1-10 (default 5)",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TOOL_CALLS_PER_ROUND = 4;
const TIME_FMT_CACHE_MAX = 32;
const timeFmtCache = new Map<
  string,
  { local: Intl.DateTimeFormat; weekday: Intl.DateTimeFormat }
>();

function getTimeFormatters(tz: string): {
  local: Intl.DateTimeFormat;
  weekday: Intl.DateTimeFormat;
} {
  const hit = timeFmtCache.get(tz);
  if (hit) return hit;
  const pair = {
    local: new Intl.DateTimeFormat("zh-CN", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }),
    weekday: new Intl.DateTimeFormat("zh-CN", {
      timeZone: tz,
      weekday: "long",
    }),
  };
  if (timeFmtCache.size >= TIME_FMT_CACHE_MAX) {
    const oldest = timeFmtCache.keys().next().value;
    if (oldest) timeFmtCache.delete(oldest);
  }
  timeFmtCache.set(tz, pair);
  return pair;
}

export function scrubSecrets(text: string): string {
  return String(text || "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[redacted]");
}

function clampTimeoutMs(raw: number | undefined, fallback: number): number {
  const fb = Number.isFinite(fallback) && fallback > 0 ? fallback : 120_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(1000, Math.floor(n)) : Math.max(1000, Math.floor(fb));
}

function clampTokens(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function clampMaxResults(raw: unknown, fallback = 5): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(10, n));
}

function linkAbortSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const ctrl = new AbortController();
  let isTimeout = false;
  const timer = setTimeout(() => {
    isTimeout = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  if (parent) {
    if (parent.aborted) ctrl.abort();
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    timedOut: () => isTimeout,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

async function readTextBounded(resp: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const declared = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`Response too large: ${declared} > ${maxBytes} bytes`);
  }
  if (!resp.body) {
    const t = await resp.text();
    if (Buffer.byteLength(t, "utf8") > maxBytes) {
      throw new Error(`Response too large: exceeded ${maxBytes} bytes`);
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
      throw new Error(`Response too large: exceeded ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isTransientGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

export function formatCurrentTime(timeZone = "Asia/Shanghai"): string {
  const tz = timeZone?.trim() || "Asia/Shanghai";
  const now = new Date();
  let local = "";
  let weekday = "";
  try {
    const fmt = getTimeFormatters(tz);
    local = fmt.local.format(now);
    weekday = fmt.weekday.format(now);
  } catch {
    local = now.toISOString();
    weekday = "";
  }
  return JSON.stringify({
    iso: now.toISOString(),
    timeZone: tz,
    local,
    weekday,
  });
}

function normalizeBaseUrl(url: string): string {
  return (url || "").trim().replace(/\/+$/, "");
}

/**
 * Map a ChatMessage onto the SDK param type.
 *
 * Array content is only emitted for `user`. Support for array content on
 * system/assistant varies across the OpenAI-compatible endpoints this talks to,
 * so those are flattened to text instead of gambling on the provider.
 */
function toApiMessage(m: ChatMessage): ChatCompletionMessageParam {
  if (typeof m.content === "string") {
    return { role: m.role, content: m.content } as ChatCompletionMessageParam;
  }
  if (m.role !== "user") {
    return {
      role: m.role,
      content: flattenChatContent(m.content),
    } as ChatCompletionMessageParam;
  }
  return {
    role: "user",
    content: m.content.map((p) =>
      p.type === "text"
        ? { type: "text" as const, text: p.text }
        : {
            type: "image_url" as const,
            image_url: {
              url: p.image_url.url,
              ...(p.image_url.detail ? { detail: p.image_url.detail } : {}),
            },
          },
    ),
  };
}

export class LlmClient {
  private client: OpenAI | null;
  private cfg: LlmConfig;
  private model: string;
  private temperature: number;
  private maxTokens: number;
  private toolsBaseUrl: string | null;
  private toolsApiKey: string;
  private defaultUpstream: LlmUpstream | null;
  private timeoutMs: number;

  constructor(cfg: LlmConfig) {
    this.cfg = cfg;
    this.model = cfg.model;
    this.temperature =
      typeof cfg.temperature === "number" && Number.isFinite(cfg.temperature)
        ? Math.max(0, Math.min(2, cfg.temperature))
        : 0.8;
    this.maxTokens =
      typeof cfg.maxTokens === "number" && Number.isFinite(cfg.maxTokens) && cfg.maxTokens > 0
        ? Math.floor(cfg.maxTokens)
        : 1024;
    this.toolsBaseUrl = cfg.toolsBaseUrl
      ? normalizeBaseUrl(cfg.toolsBaseUrl)
      : null;
    this.toolsApiKey = (cfg.toolsApiKey ?? "").trim();
    this.defaultUpstream = cfg.defaultUpstream ?? null;
    this.timeoutMs = clampTimeoutMs(cfg.timeoutMs, DEFAULT_LLM_TIMEOUT_MS);

    // Skip unused OpenAI SDK instance when routed exclusively through defaultUpstream.
    this.client = this.defaultUpstream ? null : this.buildOpenAiClient();
  }

  private buildOpenAiClient(): OpenAI {
    return new OpenAI({
      apiKey: this.cfg.apiKey,
      baseURL: normalizeBaseUrl(this.cfg.baseURL),
      timeout: this.timeoutMs,
      maxRetries: 1,
      defaultHeaders: {
        "User-Agent": "WeChat-AI/1.0",
      },
      ...(this.cfg.fetchImpl
        ? { fetch: this.cfg.fetchImpl as unknown as ClientOptions["fetch"] }
        : {}),
    });
  }

  /** Platform client (admin LLM), optional tools for search. */
  static forPlatform(cfg: {
    baseURL: string;
    apiKey: string;
    model: string;
    temperature?: number;
    maxTokens?: number;
    toolsBaseUrl?: string;
    toolsApiKey?: string;
    fetchImpl?: typeof fetch;
  }): LlmClient {
    return new LlmClient({
      baseURL: cfg.baseURL,
      apiKey: cfg.apiKey,
      model: cfg.model,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      toolsBaseUrl: cfg.toolsBaseUrl,
      toolsApiKey: cfg.toolsApiKey,
      defaultUpstream: null,
      fetchImpl: cfg.fetchImpl,
    });
  }

  /**
   * User custom LLM: all chat traffic goes through tools gateway with upstream.
   * Main site never dials user baseUrl.
   */
  static forUserUpstream(cfg: {
    toolsBaseUrl: string;
    toolsApiKey: string;
    upstream: LlmUpstream;
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
  }): LlmClient {
    const tools = normalizeBaseUrl(cfg.toolsBaseUrl);
    if (!tools) {
      throw new Error("TOOLS_BASE_URL is required for user custom LLM");
    }
    if (!cfg.toolsApiKey?.trim()) {
      throw new Error("TOOLS_API_KEY is required for user custom LLM");
    }
    return new LlmClient({
      baseURL: tools,
      apiKey: cfg.toolsApiKey,
      model: cfg.upstream.model,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      toolsBaseUrl: tools,
      toolsApiKey: cfg.toolsApiKey,
      defaultUpstream: cfg.upstream,
      timeoutMs: cfg.timeoutMs,
    });
  }

  getToolsBaseUrl(): string | null {
    return this.toolsBaseUrl;
  }

  async chat(messages: ChatMessage[]): Promise<string> {
    const r = await this.chatWithUsage(messages);
    return r.text;
  }

  async chatWithUsage(
    messages: ChatMessage[],
    opts: ChatCallOptions = {},
  ): Promise<ChatResult> {
    const toolNames = opts.tools?.length ? opts.tools : [];
    const timeZone = opts.timeZone?.trim() || "Asia/Shanghai";
    const maxRounds = Math.max(0, Math.min(4, opts.maxToolRounds ?? 2));
    const upstream =
      opts.upstream === undefined ? this.defaultUpstream : opts.upstream;

    const tools: ChatCompletionTool[] = [];
    if (toolNames.includes("get_current_time")) tools.push(TIME_TOOL);
    if (toolNames.includes("web_search")) tools.push(WEB_SEARCH_TOOL);
    const toolsOpt = tools.length ? tools : undefined;

    const apiMessages: ChatCompletionMessageParam[] = messages.map(toApiMessage);
    const modelOverride = opts.model?.trim() || null;
    const maxTokensOverride =
      typeof opts.maxTokens === "number" && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
        ? Math.floor(opts.maxTokens)
        : null;
    const tempOverride =
      typeof opts.temperature === "number" && Number.isFinite(opts.temperature)
        ? Math.max(0, Math.min(2, opts.temperature))
        : null;

    let promptTokens = 0;
    let completionTokens = 0;
    let model = modelOverride ?? this.model;

    for (let round = 0; round <= maxRounds; round++) {
      const res = await this.createCompletion(
        apiMessages,
        toolsOpt,
        upstream,
        modelOverride,
        maxTokensOverride,
        tempOverride,
        opts.signal,
      );

      const usage = res.usage;
      promptTokens += clampTokens(usage?.prompt_tokens);
      completionTokens += clampTokens(usage?.completion_tokens);
      model = res.model || modelOverride || this.model;

      const choice = res.choices[0]?.message;
      if (!choice) {
        throw new Error("LLM returned empty choice");
      }

      const toolCalls = choice.tool_calls;
      if (toolsOpt && toolCalls?.length && round < maxRounds) {
        const capped = toolCalls.slice(0, MAX_TOOL_CALLS_PER_ROUND);
        apiMessages.push({
          role: "assistant",
          content: choice.content ?? null,
          tool_calls: capped,
        });
        const results = await Promise.all(
          capped.map(async (tc) => {
            const name = tc.function?.name ?? "";
            const content = toolNames.includes(name as BuiltinToolName)
              ? await this.runBuiltinTool(
                  name,
                  tc.function?.arguments ?? "{}",
                  timeZone,
                  opts.webSearch,
                )
              : JSON.stringify({ error: `tool not allowed: ${name}` });
            return {
              role: "tool" as const,
              tool_call_id: tc.id,
              content,
            };
          }),
        );
        for (const r of results) apiMessages.push(r);
        continue;
      }

      const text = (choice.content ?? "").trim();
      if (!text) {
        throw new Error("LLM returned empty content");
      }
      return {
        text,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        model,
      };
    }

    throw new Error("LLM tool loop exceeded max rounds without final text");
  }

  private async createCompletion(
    apiMessages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[] | undefined,
    upstream: LlmUpstream | null | undefined,
    modelOverride?: string | null,
    maxTokensOverride?: number | null,
    temperatureOverride?: number | null,
    signal?: AbortSignal,
  ) {
    if (upstream) {
      return this.createViaToolsGateway(
        apiMessages,
        tools,
        upstream,
        maxTokensOverride,
        temperatureOverride,
        signal,
      );
    }
    if (!this.client) {
      this.client = this.buildOpenAiClient();
    }
    return this.client.chat.completions.create(
      {
        model: modelOverride ?? this.model,
        messages: apiMessages,
        temperature: temperatureOverride ?? this.temperature,
        max_tokens: maxTokensOverride ?? this.maxTokens,
        ...(tools ? { tools, tool_choice: "auto" as const } : {}),
      },
      signal ? { signal } : undefined,
    );
  }

  /**
   * Call tools gateway /v1/chat/completions with upstream credentials.
   * Uses fetch so we can inject non-standard `upstream` without SDK stripping it.
   */
  private async createViaToolsGateway(
    apiMessages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[] | undefined,
    upstream: LlmUpstream,
    maxTokensOverride?: number | null,
    temperatureOverride?: number | null,
    signal?: AbortSignal,
  ) {
    const toolsRoot = this.toolsBaseUrl;
    if (!toolsRoot) {
      throw new Error(
        "User custom LLM requires TOOLS_BASE_URL (HF tools gateway)",
      );
    }
    const url = `${toolsRoot}/v1/chat/completions`;
    const body: Record<string, unknown> = {
      model: upstream.model || this.model,
      messages: apiMessages,
      temperature: temperatureOverride ?? this.temperature,
      max_tokens: maxTokensOverride ?? this.maxTokens,
      upstream: {
        base_url: upstream.baseUrl,
        api_key: upstream.apiKey,
        model: upstream.model || this.model,
      },
    };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "WeChat-AI/1.0",
    };
    const key = this.toolsApiKey || "";
    if (key) headers.Authorization = `Bearer ${key}`;
    const serializedBody = JSON.stringify(body);

    let lastErr: unknown;
    let status = 0;
    let text = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const link = linkAbortSignal(signal, this.timeoutMs);
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers,
          body: serializedBody,
          redirect: "error",
          signal: link.signal,
        });
        status = resp.status;
        text = await readTextBounded(resp);
        if (resp.ok || !isTransientGatewayStatus(status) || attempt === 1) {
          lastErr = null;
          break;
        }
      } catch (err: unknown) {
        if (link.timedOut()) {
          lastErr = new Error(
            `Tools gateway chat timed out after ${this.timeoutMs}ms`,
          );
        } else if (signal?.aborted) {
          throw err;
        } else {
          lastErr = err;
        }
        if (attempt === 1) throw lastErr;
      } finally {
        link.cleanup();
      }
      if (signal?.aborted) throw lastErr ?? new Error("aborted");
      await new Promise((r) => setTimeout(r, 250));
    }
    if (lastErr) throw lastErr;
    if (status < 200 || status >= 300) {
      const snippet = scrubSecrets(text).slice(0, 400);
      throw new Error(`Tools gateway chat failed HTTP ${status}: ${snippet}`);
    }
    type GatewayMsg = {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
    type GatewayRes = {
      choices?: Array<{ message?: GatewayMsg }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      model?: string;
    };
    let data: GatewayRes;
    try {
      data = JSON.parse(text) as GatewayRes;
    } catch {
      throw new Error("Tools gateway returned non-JSON");
    }
    return {
      choices: (data.choices ?? []).map((c) => ({
        message: {
          content: c.message?.content ?? null,
          tool_calls: c.message?.tool_calls,
          role: "assistant" as const,
        },
      })),
      usage: {
        prompt_tokens: clampTokens(data.usage?.prompt_tokens),
        completion_tokens: clampTokens(data.usage?.completion_tokens),
      },
      model: data.model || upstream.model || this.model,
    };
  }

  private async runBuiltinTool(
    name: string,
    argsJson: string,
    defaultTimeZone: string,
    webSearch?: ChatCallOptions["webSearch"],
  ): Promise<string> {
    if (name === "get_current_time") {
      let tz = defaultTimeZone;
      try {
        const args = argsJson
          ? (JSON.parse(argsJson) as { timeZone?: string })
          : {};
        if (typeof args.timeZone === "string" && args.timeZone.trim()) {
          tz = args.timeZone.trim();
        }
      } catch {
        /* use default */
      }
      return formatCurrentTime(tz);
    }
    if (name === "web_search") {
      if (!webSearch) {
        return JSON.stringify({
          error: "web_search is not configured (enable WEB_SEARCH + TOOLS)",
        });
      }
      let query = "";
      let maxResults = 5;
      try {
        const args = argsJson
          ? (JSON.parse(argsJson) as {
              query?: string;
              max_results?: number;
            })
          : {};
        query = typeof args.query === "string" ? args.query.trim() : "";
        maxResults = clampMaxResults(args.max_results, 5);
      } catch {
        return JSON.stringify({ error: "invalid web_search arguments" });
      }
      if (!query) {
        return JSON.stringify({ error: "query is required" });
      }
      try {
        return await webSearch(query, maxResults);
      } catch (err) {
        return JSON.stringify({
          error: `web_search failed: ${scrubSecrets((err as Error).message).slice(0, 200)}`,
        });
      }
    }
    return JSON.stringify({ error: `unknown tool: ${name}` });
  }
}

export interface ToolsGatewayConfig {
  toolsBaseUrl: string;
  toolsApiKey: string;
  timeoutMs?: number;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

/**
 * Web search client — **only** calls tools gateway (never DDG from main site).
 */
export class WebSearchClient {
  private baseUrl: string;
  private apiKey: string;
  private timeoutMs: number;

  constructor(cfg: ToolsGatewayConfig) {
    this.baseUrl = normalizeBaseUrl(cfg.toolsBaseUrl);
    this.apiKey = (cfg.toolsApiKey ?? "").trim();
    this.timeoutMs = clampTimeoutMs(cfg.timeoutMs, 15_000);
    if (!this.baseUrl) {
      throw new Error("TOOLS_BASE_URL is required for web search");
    }
  }

  async search(
    query: string,
    maxResults = 5,
    signal?: AbortSignal,
  ): Promise<WebSearchHit[]> {
    const url = `${this.baseUrl}/v1/web-search`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "WeChat-AI/1.0",
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const capped = clampMaxResults(maxResults, 5);

    const link = linkAbortSignal(signal, this.timeoutMs);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          query,
          max_results: capped,
        }),
        redirect: "error",
        signal: link.signal,
      });
      const text = await readTextBounded(resp);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${scrubSecrets(text).slice(0, 200)}`);
      }
      const data = JSON.parse(text) as { results?: WebSearchHit[] };
      return Array.isArray(data.results) ? data.results : [];
    } finally {
      link.cleanup();
    }
  }

  /** Tool-friendly JSON string for LLM tool results. */
  async searchAsToolResult(
    query: string,
    maxResults = 5,
    signal?: AbortSignal,
  ): Promise<string> {
    const results = await this.search(query, maxResults, signal);
    return JSON.stringify({ query, results });
  }
}

export async function probeToolsHealth(
  toolsBaseUrl: string,
  timeoutMs = 8000,
): Promise<{ ok: boolean; detail: string }> {
  const base = normalizeBaseUrl(toolsBaseUrl);
  if (!base) return { ok: false, detail: "TOOLS_BASE_URL empty" };
  const link = linkAbortSignal(undefined, clampTimeoutMs(timeoutMs, 8000));
  try {
    const resp = await fetch(`${base}/health`, {
      redirect: "error",
      signal: link.signal,
    });
    const text = await readTextBounded(resp, 64 * 1024);
    if (!resp.ok) {
      return { ok: false, detail: `HTTP ${resp.status}: ${scrubSecrets(text).slice(0, 120)}` };
    }
    return { ok: true, detail: text.slice(0, 200) };
  } catch (err) {
    return { ok: false, detail: scrubSecrets((err as Error).message) };
  } finally {
    link.cleanup();
  }
}

/**
 * Load platform LLM config (admin). Does not use tools for chat.
 * Tools URL is separate for search / user custom APIs.
 */
export function loadLlmConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LlmConfig {
  const apiKey = env.LLM_API_KEY ?? "";
  if (!apiKey) {
    throw new Error("LLM_API_KEY is required (platform / admin LLM)");
  }
  const toolsBaseUrl = (env.TOOLS_BASE_URL ?? "").trim() || undefined;
  const toolsApiKey = (env.TOOLS_API_KEY ?? "").trim() || undefined;
  return {
    baseURL: env.LLM_BASE_URL ?? "https://api.openai.com/v1",
    apiKey,
    model: env.LLM_MODEL ?? "gpt-4o-mini",
    toolsBaseUrl,
    toolsApiKey,
  };
}
