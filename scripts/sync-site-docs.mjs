/**
 * Compile repository Markdown documentation into site/docs-data.js for the
 * Apple Adaptive Design System online docs hub (site/docs.html).
 *
 * Usage:
 *   node scripts/sync-site-docs.mjs          # regenerate site/docs-data.js
 *   node scripts/sync-site-docs.mjs --check  # exit 1 if out of sync
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const outFile = path.join(root, "site", "docs-data.js");
const checkOnly = process.argv.includes("--check");

const CATEGORIES = [
  { id: "getting-started", zh: "快速上手与部署", en: "Deploy & Auth" },
  { id: "edge-gateway", zh: "边缘网络与 AI 网关", en: "Edge & Gateway" },
  { id: "ops-api", zh: "编排、接口与运维", en: "Chatflow, API & Ops" },
  { id: "quality-security", zh: "质量、安全与架构", en: "Quality & Security" },
];

const DOCS_MANIFEST = [
  {
    slug: "storage",
    category: "getting-started",
    path: "docs/storage.md",
    labelZh: "存储配置",
    labelEn: "Storage (PG & Redis)",
    summaryZh: "PostgreSQL 主存储与可选通用 Redis（不限厂商）配置与迁移",
    summaryEn: "PostgreSQL primary store and optional vendor-neutral Redis setup",
  },
  {
    slug: "docker",
    category: "getting-started",
    path: "docs/docker.md",
    labelZh: "Docker 部署",
    labelEn: "Docker & Fleet",
    summaryZh: "Compose 网络隔离、单机启动、多节点部署与签名 OTA 更新",
    summaryEn: "Hardened Compose stack, multi-node deployment, and signed OTA",
  },
  {
    slug: "oauth-linuxdo",
    category: "getting-started",
    path: "docs/oauth-linuxdo.md",
    labelZh: "认证与初始化",
    labelEn: "Auth & Bootstrap",
    summaryZh: "LINUX DO OAuth（PKCE/CSRF）与纯本地超级管理员引导",
    summaryEn: "LINUX DO OAuth (PKCE/CSRF) and local super-admin bootstrap",
  },
  {
    slug: "cloudflare-worker",
    category: "edge-gateway",
    path: "cloudflare-worker/README.md",
    labelZh: "CF Worker LB",
    labelEn: "CF Worker LB",
    summaryZh: "多源站非阻塞探活、负载均衡、代理鉴权与脱敏健康检查",
    summaryEn: "Non-blocking multi-origin load balancer, proxy auth, and health checks",
  },
  {
    slug: "cloudflare",
    category: "edge-gateway",
    path: "docs/cloudflare.md",
    labelZh: "Cloudflare 缓存",
    labelEn: "Cloudflare Caching",
    summaryZh: "边缘 Cache Rules、静态资源版本化与逐页 CSP 兼容开关",
    summaryEn: "Edge Cache Rules, hashed asset TTLs, and CSP compatibility",
  },
  {
    slug: "ai-gateway",
    category: "edge-gateway",
    path: "docs/ai-gateway.md",
    labelZh: "AI 工具网关",
    labelEn: "AI Gateway",
    summaryZh: "平台 LLM 直连与用户自定义 API / 搜索隔离出站架构",
    summaryEn: "Egress isolation between platform LLM and custom APIs / web search",
  },
  {
    slug: "tools-service",
    category: "edge-gateway",
    path: "huggingface/wechat-ai-tools/README.md",
    labelZh: "Tools 服务指南",
    labelEn: "Tools Service",
    summaryZh: "wechat-ai-tools API、四种搜索后端（含免密钥 Parallel MCP）与容器部署",
    summaryEn: "API contract, 4 search backends (incl. keyless Parallel MCP), and Docker",
  },
  {
    slug: "chatflow",
    category: "ops-api",
    path: "docs/chatflow.md",
    labelZh: "Chatflow 编排",
    labelEn: "Chatflow",
    summaryZh: "七类编排节点、试聊隔离与四层 HTTP 出站 SSRF 防护",
    summaryEn: "7 orchestration nodes, try-chat isolation, and 4-layer SSRF guard",
  },
  {
    slug: "runtime-settings",
    category: "ops-api",
    path: "docs/runtime-settings.md",
    labelZh: "运行时热配置",
    labelEn: "Runtime Settings",
    summaryZh: "管理面板覆盖优先级、env-only 边界、5 秒传播与密钥掩码协议",
    summaryEn: "Hot-reload overrides, env-only boundary, and secret masking rules",
  },
  {
    slug: "admin-api",
    category: "ops-api",
    path: "docs/admin-api.md",
    labelZh: "REST API 参考",
    labelEn: "REST API",
    summaryZh: "认证、广场、试聊、管理后台、节点权重与 OTA 全量端点",
    summaryEn: "Auth, hubs, try-chat, admin console, node weights, and OTA endpoints",
  },
  {
    slug: "runbook",
    category: "ops-api",
    path: "docs/runbook.md",
    labelZh: "生产运维手册",
    labelEn: "Ops Runbook",
    summaryZh: "输入状态、识图、主动联系、P2P 互聊、广播、故障排查与备份",
    summaryEn: "Typing, vision, proactive outreach, P2P relay, troubleshooting & backups",
  },
  {
    slug: "acceptance",
    category: "quality-security",
    path: "docs/ACCEPTANCE.md",
    labelZh: "验收门禁与能力",
    labelEn: "Acceptance Gates",
    summaryZh: "pnpm accept 离线自动化门禁与 v0.13.1 模块能力矩阵",
    summaryEn: "Automated quality gates and v0.13.1 capability matrix",
  },
  {
    slug: "e2e-checklist",
    category: "quality-security",
    path: "docs/e2e-checklist.md",
    labelZh: "E2E 验收清单",
    labelEn: "E2E Checklist",
    summaryZh: "认证、隔离、安全基线、AI 网关与 Chatflow 真机核验项",
    summaryEn: "Real-device verification checklist for production readiness",
  },
  {
    slug: "security",
    category: "quality-security",
    path: "SECURITY.md",
    labelZh: "安全策略",
    labelEn: "Security Policy",
    summaryZh: "支持版本、私有漏洞上报流程与部署安全基线",
    summaryEn: "Supported branches, private disclosure process, and hardening baseline",
  },
  {
    slug: "adr-0001",
    category: "quality-security",
    path: "docs/adr/0001-ilink-direct.md",
    labelZh: "ADR-0001 iLink",
    labelEn: "ADR-0001 iLink",
    summaryZh: "直连腾讯 iLink Bot HTTP API 的架构决策记录",
    summaryEn: "Architecture decision record for direct Tencent iLink integration",
  },
];

const PATH_TO_SLUG = new Map(DOCS_MANIFEST.map((d) => [d.path, d.slug]));

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeAttr(text) {
  return escapeHtml(text).replaceAll("'", "&#39;");
}

function slugifyHeading(text, usedIds) {
  const plain = text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase();
  let base = plain
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
  if (!base) base = "section";
  let id = base;
  let i = 2;
  while (usedIds.has(id)) {
    id = `${base}-${i++}`;
  }
  usedIds.add(id);
  return id;
}

function resolveDocHref(rawHref, currentDocPath) {
  const href = rawHref.trim();
  if (!href) return { href: "#", external: false };
  if (/^(https?:|mailto:|tel:)/i.test(href)) {
    return { href, external: /^https?:/i.test(href) };
  }
  if (href.startsWith("#")) {
    return { href, external: false };
  }
  const [relPathPart, hashPart] = href.split("#");
  const currentDir = path.posix.dirname(currentDocPath);
  const resolved = path.posix.normalize(
    relPathPart.startsWith("/") ? relPathPart.slice(1) : path.posix.join(currentDir, relPathPart),
  );
  const targetSlug = PATH_TO_SLUG.get(resolved) || PATH_TO_SLUG.get(relPathPart);
  if (targetSlug) {
    return {
      href: hashPart ? `#${targetSlug}--${hashPart}` : `#${targetSlug}`,
      external: false,
    };
  }
  // Fallback for repo links outside the docs hub manifest
  if (resolved && !resolved.startsWith("..")) {
    return {
      href: `https://github.com/SMNETSTUDIO/WeChat-AI/blob/master/${resolved}${hashPart ? `#${hashPart}` : ""}`,
      external: true,
    };
  }
  return { href, external: false };
}

function renderInline(raw, currentDocPath) {
  const placeholders = [];
  const stash = (html) => {
    const key = `\u0000P${placeholders.length}\u0000`;
    placeholders.push(html);
    return key;
  };

  // Protect inline code spans first
  let s = raw.replace(/(`+)([^`]+?)\1/g, (_, _ticks, code) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // Preserve intentional <br> tags outside code spans
  s = s.replace(/<br\s*\/?>/gi, () => stash("<br />"));

  // Protect Markdown links [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const { href, external } = resolveDocHref(url, currentDocPath);
    const renderedLabel = renderInlineSimple(label);
    const attrs = external
      ? `href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer"`
      : `href="${escapeAttr(href)}"`;
    return stash(`<a ${attrs}>${renderedLabel}</a>`);
  });

  // Escape remaining raw HTML safely
  s = escapeHtml(s);

  // Emphasis
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");

  // Restore stashed HTML tokens (iterate in case nested inside link labels)
  s = s.replace(/\u0000P(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)]);
  s = s.replace(/\u0000P(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)]);
  return s;
}

function renderInlineSimple(label) {
  const codeTokens = [];
  let s = label.replace(/(`+)([^`]+?)\1/g, (_, _t, code) => {
    const key = `\u0001C${codeTokens.length}\u0001`;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return key;
  });
  s = escapeHtml(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  s = s.replace(/\u0001C(\d+)\u0001/g, (_, idx) => codeTokens[Number(idx)]);
  return s;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseTableAlignments(line) {
  return splitTableRow(line).map((cell) => {
    if (cell.startsWith(":") && cell.endsWith(":")) return "center";
    if (cell.endsWith(":")) return "right";
    return "left";
  });
}

function stripInlineForText(raw) {
  return raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function renderMarkdown(md, currentDocPath, fallbackTitle) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  const toc = [];
  const usedIds = new Set();
  let title = "";
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code blocks
    const fenceMatch = line.match(/^(\s*)```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const lang = (fenceMatch[2] || "text").toLowerCase();
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeRaw = codeLines.join("\n");
      const langLabel = lang === "env" ? ".env" : lang === "sh" ? "bash" : lang;
      blocks.push(
        `<div class="doc-code-card">` +
          `<div class="doc-code-head">` +
            `<span class="doc-code-lang">${escapeHtml(langLabel)}</span>` +
            `<button class="doc-copy-btn" type="button" data-copy-code="1">` +
              `<span class="doc-copy-label">复制</span>` +
            `</button>` +
          `</div>` +
          `<pre><code class="lang-${escapeAttr(lang)}">${escapeHtml(codeRaw)}</code></pre>` +
        `</div>`,
      );
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = headingMatch[2];
      if (level === 1 && !title) {
        title = stripInlineForText(rawText);
        i++;
        continue;
      }
      const id = slugifyHeading(rawText, usedIds);
      const plain = stripInlineForText(rawText);
      if (level === 2 || level === 3) {
        toc.push({ level, id, text: plain });
      }
      const tag = `h${level}`;
      blocks.push(
        `<${tag} id="${escapeAttr(id)}">` +
          `${renderInline(rawText, currentDocPath)}` +
          `<a class="doc-anchor" href="#${escapeAttr(PATH_TO_SLUG.get(currentDocPath))}--${escapeAttr(id)}" aria-label="Section link">#</a>` +
        `</${tag}>`,
      );
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push(`<hr />`);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && (/^\s*>\s?/.test(lines[i]) || (lines[i].trim() === "" && i + 1 < lines.length && /^\s*>\s?/.test(lines[i + 1])))) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      const qHtml = renderSimpleParagraphs(quoteLines, currentDocPath);
      blocks.push(`<blockquote class="doc-callout">${qHtml}</blockquote>`);
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thHtml = headers
        .map((cell, idx) => {
          const align = aligns[idx] && aligns[idx] !== "left" ? ` style="text-align:${aligns[idx]}"` : "";
          return `<th${align}>${renderInline(cell, currentDocPath)}</th>`;
        })
        .join("");
      const bodyHtml = rows
        .map((r) => {
          const tdHtml = headers
            .map((_, idx) => {
              const align = aligns[idx] && aligns[idx] !== "left" ? ` style="text-align:${aligns[idx]}"` : "";
              return `<td${align}>${renderInline(r[idx] ?? "", currentDocPath)}</td>`;
            })
            .join("");
          return `<tr>${tdHtml}</tr>`;
        })
        .join("");
      blocks.push(
        `<div class="doc-table-wrap"><table class="doc-table"><thead><tr>${thHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`,
      );
      continue;
    }

    // Lists (unordered / task / ordered)
    if (/^(\s*)([-*+]|\d+\.)\s+/.test(line)) {
      const { html, nextIndex } = parseList(lines, i, currentDocPath);
      blocks.push(html);
      i = nextIndex;
      continue;
    }

    // Paragraph (gather until blank line or block starter)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(\s*)```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i].trim()) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^(\s*)([-*+]|\d+\.)\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      pLines.push(lines[i].trim());
      i++;
    }
    blocks.push(`<p>${pLines.map((l) => renderInline(l, currentDocPath)).join(" ")}</p>`);
  }

  const html = blocks.join("\n");
  const searchText = md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-zA-Z0-9_-]*/g, " "))
    .replace(/[#>*`|\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    title: title || fallbackTitle,
    html,
    toc,
    searchText,
  };
}

function renderSimpleParagraphs(lines, currentDocPath) {
  const parts = [];
  let buf = [];
  const flush = () => {
    if (buf.length) {
      parts.push(`<p>${buf.map((l) => renderInline(l, currentDocPath)).join(" ")}</p>`);
      buf = [];
    }
  };
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      flush();
      parts.push(`<p class="doc-callout-item">• ${renderInline(trimmed.replace(/^[-*+]\s+/, ""), currentDocPath)}</p>`);
      continue;
    }
    buf.push(trimmed);
  }
  flush();
  return parts.join("");
}

function parseList(lines, startIdx, currentDocPath) {
  const firstMatch = lines[startIdx].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  const baseIndent = firstMatch[1].length;
  const ordered = /^\d+\./.test(firstMatch[2]);
  const items = [];
  let hasTasks = false;
  let i = startIdx;

  while (i < lines.length) {
    const cur = lines[i];
    if (!cur.trim()) {
      // Allow single blank line between loose list items if next non-blank continues same indent list
      let look = i + 1;
      while (look < lines.length && !lines[look].trim()) look++;
      const next = look < lines.length ? lines[look] : "";
      const nm = next.match(/^(\s*)([-*+]|\d+\.)\s+/);
      if (nm && nm[1].length === baseIndent && /^\d+\./.test(nm[2]) === ordered) {
        i = look;
        continue;
      }
      break;
    }

    const m = cur.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (!m || m[1].length < baseIndent) break;
    if (m[1].length === baseIndent && /^\d+\./.test(m[2]) !== ordered) break;

    if (m[1].length === baseIndent) {
      let itemContent = m[3];
      let isTask = false;
      let checked = false;
      const taskMatch = itemContent.match(/^\[([ xX])\]\s+(.*)$/);
      if (taskMatch) {
        isTask = true;
        hasTasks = true;
        checked = taskMatch[1].toLowerCase() === "x";
        itemContent = taskMatch[2];
      }

      const itemParts = [renderInline(itemContent.trim(), currentDocPath)];
      i++;

      // Consume continuation lines, nested lists, or indented fenced code blocks
      while (i < lines.length) {
        const sub = lines[i];
        if (!sub.trim()) {
          let look = i + 1;
          while (look < lines.length && !lines[look].trim()) look++;
          const next = look < lines.length ? lines[look] : "";
          const nextIndent = (next.match(/^(\s*)/) || ["", ""])[1].length;
          if (next && nextIndent > baseIndent) {
            i = look;
            continue;
          }
          break;
        }
        const subFence = sub.match(/^(\s*)```([a-zA-Z0-9_-]*)\s*$/);
        if (subFence && subFence[1].length > baseIndent) {
          const lang = (subFence[2] || "text").toLowerCase();
          const codeIndent = subFence[1].length;
          const codeLines = [];
          i++;
          while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
            codeLines.push(lines[i].slice(Math.min(codeIndent, (lines[i].match(/^(\s*)/) || ["", ""])[1].length)));
            i++;
          }
          if (i < lines.length) i++;
          const langLabel = lang === "env" ? ".env" : lang === "sh" ? "bash" : lang;
          itemParts.push(
            `<div class="doc-code-card">` +
              `<div class="doc-code-head">` +
                `<span class="doc-code-lang">${escapeHtml(langLabel)}</span>` +
                `<button class="doc-copy-btn" type="button" data-copy-code="1">` +
                  `<span class="doc-copy-label">复制</span>` +
                `</button>` +
              `</div>` +
              `<pre><code class="lang-${escapeAttr(lang)}">${escapeHtml(codeLines.join("\n"))}</code></pre>` +
            `</div>`,
          );
          continue;
        }
        const subListMatch = sub.match(/^(\s*)([-*+]|\d+\.)\s+/);
        if (subListMatch && subListMatch[1].length > baseIndent) {
          const nested = parseList(lines, i, currentDocPath);
          itemParts.push(nested.html);
          i = nested.nextIndex;
          continue;
        }
        const subIndent = (sub.match(/^(\s*)/) || ["", ""])[1].length;
        if (subIndent > baseIndent) {
          itemParts.push(`<span>${renderInline(sub.trim(), currentDocPath)}</span>`);
          i++;
          continue;
        }
        break;
      }

      if (isTask) {
        items.push(
          `<li class="doc-task-item">` +
            `<input type="checkbox" disabled${checked ? " checked" : ""} aria-hidden="true" />` +
            `<span>${itemParts.join(" ")}</span>` +
          `</li>`,
        );
      } else {
        items.push(`<li>${itemParts.join(" ")}</li>`);
      }
    } else {
      break;
    }
  }

  const tag = ordered ? "ol" : "ul";
  const cls = hasTasks ? ` class="doc-task-list"` : "";
  return {
    html: `<${tag}${cls}>${items.join("")}</${tag}>`,
    nextIndex: i,
  };
}

function buildPayload() {
  const docs = DOCS_MANIFEST.map((entry) => {
    const abs = path.join(root, entry.path);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing doc source: ${entry.path}`);
    }
    const raw = fs.readFileSync(abs, "utf8");
    const rendered = renderMarkdown(raw, entry.path, entry.labelZh);
    return {
      slug: entry.slug,
      category: entry.category,
      path: entry.path,
      labelZh: entry.labelZh,
      labelEn: entry.labelEn,
      summaryZh: entry.summaryZh,
      summaryEn: entry.summaryEn,
      title: rendered.title,
      toc: rendered.toc,
      html: rendered.html,
      searchText: rendered.searchText,
      githubUrl: `https://github.com/SMNETSTUDIO/WeChat-AI/blob/master/${entry.path}`,
    };
  });

  const payload = {
    version: "0.13.1",
    categories: CATEGORIES,
    docs,
  };

  return (
    `// GENERATED FILE — DO NOT EDIT DIRECTLY.\n` +
    `// Built from repository Markdown docs via: node scripts/sync-site-docs.mjs\n` +
    `window.WECHAT_AI_DOCS = ${JSON.stringify(payload, null, 2)};\n`
  );
}

function main() {
  const built = buildPayload();
  if (checkOnly) {
    const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
    if (existing !== built) {
      console.error(
        "site/docs-data.js is out of sync with repository Markdown documentation.\n" +
          "Run: pnpm docs:sync",
      );
      process.exit(1);
    }
    console.log(`OK: site/docs-data.js is in sync (${DOCS_MANIFEST.length} docs)`);
    return;
  }
  fs.writeFileSync(outFile, built, "utf8");
  console.log(`Wrote ${path.relative(root, outFile)} (${built.length} bytes, ${DOCS_MANIFEST.length} docs)`);
}

main();
