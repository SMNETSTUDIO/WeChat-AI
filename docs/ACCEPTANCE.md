# 系统验收与质量门禁（v0.13.1）

本文档说明 WeChat-AI 当前版本的自动化验收门禁与已交付能力矩阵。手工真机验收步骤请参阅 [`docs/e2e-checklist.md`](./e2e-checklist.md)。

---

## 1. 离线自动化门禁

在仓库根目录执行：

```bash
pnpm accept
```

`scripts/accept.mjs` 会依次校验：

1. **全仓 TypeScript 类型检查**：`pnpm typecheck`
2. **全仓单元测试**：`pnpm test`（涵盖 `db`、`core`、`ilink`、`llm`、`api`、`csp`、安全回归与嵌入式 PGlite 数据库测试）
3. **Cloudflare Worker 同步与测试**：`pnpm cf:check` 以及 `cloudflare-worker/src/worker.test.ts`
4. **官网在线文档同步校验**：`pnpm docs:check`（校验 `site/docs-data.js` 与仓库 Markdown 源文件一致）
5. **关键文件结构完整性检查**
6. **可选实库诊断**：当环境中设置了非占位符 `DATABASE_URL` 时，自动执行 `pnpm db:seed` 与 `pnpm diag`

Python 工具网关测试请在网关目录执行：

```bash
cd huggingface/wechat-ai-tools
pytest -q
```

依赖安全审计：

```bash
pnpm audit --prod
```

---

## 2. 已交付能力矩阵

| 模块 | 实现位置 | 核心能力 |
| :--- | :--- | :--- |
| **iLink 直连协议层** | `packages/ilink` | 扫码登录、长轮询收发、输入状态票据缓存、CDN Host 白名单、AES-128-ECB 媒体校验与禁重定向 |
| **双层存储与加密** | `packages/db` | PostgreSQL 主持久化（`001_pg_init` / `002_security_hardening`）、可选 fail-open Redis L2、`MemoryRedis`、AES-256-GCM `v2` AAD 凭证加密、SHA-256 会话哈希、幂等 `pnpm db:from-redis` 迁移 |
| **核心对话与记忆** | `packages/core` | 多用户隔离会话、Top-K 文本记忆检索、多气泡回复与输入状态、空闲主动联系、P2P `@用户名` 零 LLM 双向中继 |
| **LLM 客户端** | `packages/llm` | OpenAI 兼容协议、流式超时与密钥脱敏（`scrubSecrets`） |
| **Chatflow 编排引擎** | `packages/core/src/chatflow` | `start` / `llm` / `search` / `http` / `memory` / `if-else` / `answer` 七类节点、四层 HTTP SSRF 防护、可视化编辑器 `/chatflow` |
| **隔离式 AI 工具网关** | `huggingface/wechat-ai-tools` | 用户自定义 LLM 与联网搜索统一出站（`ddg` / `searxng` / `tavily` / 免密钥 `parallel` MCP）、独立并发池、流式有界解压 |
| **Web 控制台与安全** | `apps/api/public` | 四端零外部 CDN 界面（`/`、`/app`、`/docs`、`/admin`、`/chatflow`）、逐页 SHA-256 CSP、三态主题、WCAG AA 无障碍 |
| **边缘负载均衡与官网** | `cloudflare-worker` / `site` | 非阻塞探活 Worker LB、`ORIGIN_PROXY_SECRET` 鉴权、脱敏健康摘要、Apple 自适应设计官方网站与在线文档中心 |

---

## 3. 已知边界与约束

- **入站语音 ASR**：当前依赖腾讯 iLink 协议自带转写文本（默认开启）；微信原生 SILK/AMR 音频字节不直接转发至 OpenAI 兼容模型。
- **出站富媒体**：除文字与图片表情外，出站语音 / 视频 / 文件接口仅保留在协议层，尚未接入回复调度链路。
- **Chatflow 主动联系**：`chatflow` 模式人设不参与主动联系调度；网页试聊强制使用平台模型上游。
