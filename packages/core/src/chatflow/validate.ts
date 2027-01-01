import type { ChatflowEdge, ChatflowGraph, ChatflowNodeBase } from "./types.js";
import { ChatflowError } from "./types.js";

const NODE_TYPES = new Set([
  "start",
  "llm",
  "answer",
  "if-else",
  "http",
  "memory",
  "search",
]);

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_RENDERED_CHARS = 65_536;

export interface ValidateGraphOptions {
  maxNodes?: number;
}

export interface ValidateGraphResult {
  ok: true;
  graph: ChatflowGraph;
  startId: string;
  answerIds: string[];
}

/**
 * Structural validation for chatflow graphs.
 * Throws ChatflowError on failure.
 */
export function validateChatflowGraph(
  raw: unknown,
  opts: ValidateGraphOptions = {},
): ValidateGraphResult {
  const maxNodes = Math.max(3, Math.min(200, opts.maxNodes ?? 40));
  const maxEdges = maxNodes * 4;
  if (!raw || typeof raw !== "object") {
    throw new ChatflowError("invalid_graph", "graph must be an object");
  }
  const g = raw as ChatflowGraph;
  if (g.version !== 1) {
    throw new ChatflowError("invalid_graph", "graph.version must be 1");
  }
  if (!Array.isArray(g.nodes) || !Array.isArray(g.edges)) {
    throw new ChatflowError("invalid_graph", "nodes and edges required");
  }
  if (g.nodes.length > maxNodes) {
    throw new ChatflowError(
      "invalid_graph",
      `too many nodes (max ${maxNodes})`,
    );
  }
  if (g.edges.length > maxEdges) {
    throw new ChatflowError(
      "invalid_graph",
      `too many edges (max ${maxEdges})`,
    );
  }
  if (!g.nodes.length) {
    throw new ChatflowError("invalid_graph", "graph has no nodes");
  }

  const ids = new Set<string>();
  for (const n of g.nodes) {
    if (!n || typeof n !== "object") {
      throw new ChatflowError("invalid_graph", "invalid node");
    }
    const id = String((n as ChatflowNodeBase).id || "").trim();
    const type = (n as ChatflowNodeBase).type;
    if (!id) throw new ChatflowError("invalid_graph", "node id required");
    if (DANGEROUS_KEYS.has(id) || id.length > 64) {
      throw new ChatflowError("invalid_graph", `invalid node id: ${id}`);
    }
    if (ids.has(id)) {
      throw new ChatflowError("invalid_graph", `duplicate node id: ${id}`);
    }
    if (!NODE_TYPES.has(type)) {
      throw new ChatflowError("invalid_graph", `unknown node type: ${type}`);
    }
    ids.add(id);
  }

  const starts = g.nodes.filter((n) => n.type === "start");
  if (starts.length !== 1) {
    throw new ChatflowError("invalid_graph", "exactly one start node required");
  }
  const answers = g.nodes.filter((n) => n.type === "answer");
  if (!answers.length) {
    throw new ChatflowError("invalid_graph", "at least one answer node required");
  }

  for (const e of g.edges) {
    if (!e || typeof e !== "object") {
      throw new ChatflowError("invalid_graph", "invalid edge");
    }
    const edge = e as ChatflowEdge;
    if (!ids.has(edge.source) || !ids.has(edge.target)) {
      throw new ChatflowError(
        "invalid_graph",
        `edge ${edge.id || "?"} references missing node`,
      );
    }
  }

  return {
    ok: true,
    graph: {
      version: 1,
      nodes: g.nodes.map((n) => {
        const rawPos = (n as { position?: unknown }).position;
        let position: { x: number; y: number } | undefined;
        if (rawPos && typeof rawPos === "object") {
          const px = Number((rawPos as { x?: unknown }).x);
          const py = Number((rawPos as { y?: unknown }).y);
          if (Number.isFinite(px) && Number.isFinite(py)) {
            position = {
              x: Math.max(-100_000, Math.min(100_000, px)),
              y: Math.max(-100_000, Math.min(100_000, py)),
            };
          }
        }
        return {
          id: String(n.id).trim(),
          type: n.type,
          label: n.label,
          ...(position ? { position } : {}),
          data: n.data && typeof n.data === "object" ? n.data : {},
        };
      }),
      edges: g.edges.map((e, i) => {
        const rawHandle = e.sourceHandle;
        const sourceHandle =
          rawHandle === "true" || rawHandle === "false" ? rawHandle : null;
        return {
          id: String(e.id || `e${i}`).slice(0, 64),
          source: String(e.source).trim(),
          target: String(e.target).trim(),
          sourceHandle,
        };
      }),
    },
    startId: starts[0]!.id,
    answerIds: answers.map((a) => a.id),
  };
}

/** Linear O(n) mustache-like {{path}} renderer capped at MAX_RENDERED_CHARS. */
export function renderTemplate(
  template: string,
  vars: Record<string, unknown>,
): string {
  if (!template) return "";
  const s = String(template);
  const parts: string[] = [];
  let total = 0;
  let i = 0;

  const pushChunk = (chunk: string): boolean => {
    if (!chunk) return true;
    const remain = MAX_RENDERED_CHARS - total;
    if (remain <= 0) return false;
    if (chunk.length > remain) {
      parts.push(chunk.slice(0, remain));
      total = MAX_RENDERED_CHARS;
      return false;
    }
    parts.push(chunk);
    total += chunk.length;
    return true;
  };

  while (i < s.length) {
    const open = s.indexOf("{{", i);
    if (open === -1) {
      pushChunk(s.slice(i));
      break;
    }
    if (!pushChunk(s.slice(i, open))) break;
    const close = s.indexOf("}}", open + 2);
    if (close === -1) {
      pushChunk(s.slice(open));
      break;
    }
    const key = s.slice(open + 2, close).trim();
    if (key) {
      const val = lookupVar(vars, key);
      let rendered = "";
      if (val === undefined || val === null) rendered = "";
      else if (typeof val === "string") rendered = val;
      else if (typeof val === "number" || typeof val === "boolean") rendered = String(val);
      else {
        try {
          rendered = JSON.stringify(val);
        } catch {
          rendered = String(val);
        }
      }
      if (!pushChunk(rendered)) break;
    }
    i = close + 2;
  }
  return parts.join("");
}

function lookupVar(vars: Record<string, unknown>, path: string): unknown {
  if (!path || DANGEROUS_KEYS.has(path)) return undefined;
  if (Object.hasOwn(vars, path)) {
    return vars[path];
  }
  const parts = path.split(".");
  let cur: unknown = vars;
  for (const p of parts) {
    if (!p || DANGEROUS_KEYS.has(p)) return undefined;
    if (cur == null || typeof cur !== "object") return undefined;
    const obj = cur as Record<string, unknown>;
    if (!Object.hasOwn(obj, p)) return undefined;
    cur = obj[p];
  }
  return cur;
}

function resolveAstOperand(token: string, vars: Record<string, unknown>): unknown {
  const t = token.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  if (t.startsWith("{{") && t.endsWith("}}")) {
    return lookupVar(vars, t.slice(2, -2).trim());
  }
  const v = lookupVar(vars, t);
  return v !== undefined ? v : t;
}

function resolveStrictVarOperand(
  token: string,
  vars: Record<string, unknown>,
): unknown {
  const t = token.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  if (t.startsWith("{{") && t.endsWith("}}")) {
    return lookupVar(vars, t.slice(2, -2).trim());
  }
  return lookupVar(vars, t);
}

/**
 * Evaluate a raw condition expression safely by parsing the operator BEFORE
 * substituting variable values (prevents user input containing `==` or
 * `contains` from injecting operators).
 */
export function evalConditionAst(
  rawExpr: string,
  vars: Record<string, unknown>,
): boolean {
  const s = (rawExpr || "").trim();
  if (!s) return false;
  const low = s.toLowerCase();

  if (low.startsWith("empty ")) {
    const v = resolveStrictVarOperand(s.slice(6), vars);
    return v === undefined || v === null || v === "";
  }
  if (low.startsWith("not empty ")) {
    const v = resolveStrictVarOperand(s.slice(10), vars);
    return !(v === undefined || v === null || v === "");
  }
  if (low.startsWith("!empty ")) {
    const v = resolveStrictVarOperand(s.slice(7), vars);
    return !(v === undefined || v === null || v === "");
  }

  // Find operators outside quotes and {{...}}.
  let quote: string | null = null;
  let braceDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote && s[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{" && s[i + 1] === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}" && s[i + 1] === "}" && braceDepth > 0) {
      braceDepth--;
      i++;
      continue;
    }
    if (braceDepth > 0) continue;

    if ((ch === "=" || ch === "!") && s[i + 1] === "=") {
      const op = ch === "=" ? "==" : "!=";
      const left = String(resolveAstOperand(s.slice(0, i), vars) ?? "");
      const right = String(resolveAstOperand(s.slice(i + 2), vars) ?? "");
      return op === "==" ? left === right : left !== right;
    }
    if (
      (ch === " " || ch === "\t") &&
      low.slice(i + 1).startsWith("contains") &&
      (s[i + 9] === " " || s[i + 9] === "\t")
    ) {
      const left = String(resolveAstOperand(s.slice(0, i), vars) ?? "");
      const right = String(resolveAstOperand(s.slice(i + 10), vars) ?? "");
      return left.includes(right);
    }
  }

  const v = resolveAstOperand(s, vars);
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.length > 0;
  return Boolean(v);
}

/**
 * Evaluate a simple condition expression against vars (non-backtracking).
 * Supports: var, var == "x", var != "x", var contains "x", empty var, not empty var
 */
export function evalCondition(
  expr: string,
  vars: Record<string, unknown>,
): boolean {
  return evalConditionAst(expr, vars);
}
