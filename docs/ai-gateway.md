# AI 工具网关架构

WeChat-AI 将**平台模型流量**与**用户自定义出站流量**严格隔离：主站 Node.js 进程仅直连管理员配置的平台 LLM，所有用户自定义 OpenAI 兼容 API 与联网搜索请求必须经由独立的 `huggingface/wechat-ai-tools` 服务出站。

---

## 1. 流量隔离原则

| 流量类型 | 出站路径 | 凭证保管 |
| :--- | :--- | :--- |
| 管理员配置的平台 LLM | 主站直连 `LLM_BASE_URL` | 主站 `.env` |
| 入站识图（Vision）端点 | 主站直连 `VISION_BASE_URL`（留空复用平台 LLM） | 主站 `.env` |
| 用户自定义 OpenAI 兼容 API | 主站 → `wechat-ai-tools` `/v1/chat/completions`（带 `body.upstream`） | 主站以 `LLM_PROVIDER_SECRET` 加密存储于 PostgreSQL，网关不落盘 |
| 联网搜索 | 主站 → `wechat-ai-tools` `/v1/web-search` | 工具网关环境变量 |

```text
主站 Node.js
  ├── 平台 LLM / Vision ──► 管理员配置的上游端点
  └── TOOLS_BASE_URL ──► wechat-ai-tools（独立容器 / HF Space）
                            ├── POST /v1/chat/completions ──► 用户自定义 LLM 上游
                            └── POST /v1/web-search       ──► DDG / SearXNG / Tavily / Parallel MCP
```

主站永远不会直接向用户填入的 `base_url` 或外部搜索引擎发起请求。

---

## 2. 主站环境变量

```env
# 平台 LLM（管理员配置，主站直连）
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-...
LLM_MODEL=gpt-4o-mini

# 工具网关（用户自定义 API 与联网搜索）
TOOLS_BASE_URL=http://wechat-ai-tools:7860   # 或独立部署地址 / https://xxx.hf.space
TOOLS_API_KEY=CHANGE_ME_SHARED_SECRET
TOOLS_TIMEOUT_MS=60000
WEB_SEARCH_ENABLED=true
WEB_SEARCH_MAX_RESULTS=5

# 加密用户自定义 API Key（用户添加模型连接前必填）
LLM_PROVIDER_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET
```

---

## 3. 部署工具网关

### Docker Compose 侧车（推荐）

```bash
docker compose --profile tools up -d --build
```

`docker-compose.yml` 中的 `wechat-ai-tools` 默认仅挂载于 `internal: true` 的 `tools` 网络与 `egress`，不向宿主机暴露公网端口；主站使用 `TOOLS_BASE_URL=http://wechat-ai-tools:7860` 访问。

### 独立镜像或 Hugging Face Spaces

```bash
docker build -t wechat-ai-tools:latest \
  -f huggingface/wechat-ai-tools/Dockerfile \
  huggingface/wechat-ai-tools
```

完整接口说明、搜索后端（含免密钥 `SEARCH_PROVIDER=parallel`）与安全特性见 [`huggingface/wechat-ai-tools/README.md`](../huggingface/wechat-ai-tools/README.md)。

---

## 4. 安全与并发防护

工具网关内置以下边界防护措施：

- **常量时间鉴权**：所有业务接口均校验 `Authorization: Bearer <TOOLS_API_KEY>` 或 `X-API-Key`。
- **独立并发信号量**：将 `llm` 与 `search` 拆分至独立并发池，防止慢搜索耗尽自定义模型转发能力。
- **SSRF 与元数据拦截**：异步 DNS 解析校验目标地址，阻止私网、回环与云元数据地址。
- **流式有界解压与超时**：限制请求体大小（读取超时返回 HTTP `408`）及响应解压字节上限，防御 gzip / deflate 压缩炸弹；日志绝不记录 `api_key`。

---

## 5. 与 Chatflow 的联动及诊断

- Chatflow 编排图中的 `llm` 与 `search` 节点同样严格遵循上述隔离规则；`http` 节点默认仅允许访问 `TOOLS_BASE_URL` 同源地址（详情见 [`docs/chatflow.md`](./chatflow.md)）。
- 运行 `pnpm diag` 可同时检测平台 `LLM_API_KEY` 与 `TOOLS_BASE_URL/health` 连通性。
- 启用 `WEB_SEARCH_ENABLED=true` 时，主站 `GET /health/ready` 会将网关健康状况纳入就绪判定（结果缓存 `15s`）。
