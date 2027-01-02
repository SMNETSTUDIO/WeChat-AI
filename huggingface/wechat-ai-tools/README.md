# wechat-ai-tools

WeChat-AI 的独立出站 **AI 与联网搜索工具网关**（FastAPI + Python 3.12），可作为 Docker Compose 内部侧车部署，也可独立运行于任意 Docker 主机或 Hugging Face Spaces。

---

## 职责边界

| 调用类型 | 出站位置 |
| :--- | :--- |
| 管理员配置的平台 LLM | 主站直连（`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`） |
| 用户自定义 OpenAI 兼容 API | 仅经本服务 `/v1/chat/completions`（请求体携带 `upstream`） |
| 联网搜索 | 仅经本服务 `/v1/web-search` |

### 主站配置

```env
TOOLS_BASE_URL=http://wechat-ai-tools:7860
TOOLS_API_KEY=CHANGE_ME_SHARED_SECRET
WEB_SEARCH_ENABLED=true
LLM_PROVIDER_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET
```

### 网关配置

```env
TOOLS_API_KEY=CHANGE_ME_SHARED_SECRET
ALLOW_REQUEST_UPSTREAM=true
UPSTREAM_DENY_PRIVATE=true

# 搜索后端：ddg（默认）| searxng | tavily | parallel
SEARCH_PROVIDER=ddg
# SEARXNG_URL=
# TAVILY_API_KEY=
# PARALLEL_API_KEY=     # 留空即可使用 Parallel Search MCP 匿名免密钥模式

# 可选：未提供 upstream 时的默认兜底模型
# UPSTREAM_LLM_BASE_URL=
# UPSTREAM_LLM_API_KEY=
# UPSTREAM_LLM_MODEL=
```

---

## HTTP API

所有 `/v1/*` 接口均要求在请求头中提供共享密钥：`Authorization: Bearer <TOOLS_API_KEY>` 或 `X-API-Key: <TOOLS_API_KEY>`（常量时间比对）。

### `GET /health`

返回服务存活状态与非敏感配置摘要（不包含任何密钥）。

### `POST /v1/web-search`

```json
{ "query": "微信开放平台", "max_results": 5 }
```

支持四种搜索后端（通过 `SEARCH_PROVIDER` 切换，后端失败直接报错，不静默回退）：

| `SEARCH_PROVIDER` | 所需变量 | 说明 |
| :--- | :--- | :--- |
| `ddg`（默认） | 无 | DuckDuckGo 搜索 |
| `searxng` | `SEARXNG_URL` | 对接自建 SearXNG 实例 |
| `tavily` | `TAVILY_API_KEY` | Tavily API 搜索 |
| `parallel` | `PARALLEL_API_KEY`（可选） | [Parallel Search MCP](https://docs.parallel.ai/integrations/mcp/search-mcp)；留空时默认匿名免密钥模式，兼容 JSON 与 SSE 响应 |

各后端返回统一结构（`title` / `url` / `snippet`），主站搜索工具与 Chatflow 搜索节点无需改动。

### `POST /v1/chat/completions`

OpenAI 兼容转发子集。用户自定义上游示例：

```json
{
  "model": "gpt-4o-mini",
  "messages": [{ "role": "user", "content": "hi" }],
  "upstream": {
    "base_url": "https://api.siliconflow.cn/v1",
    "api_key": "sk-user-key",
    "model": "Qwen/Qwen2.5-7B-Instruct"
  }
}
```

- `upstream` 由主站在每次请求时解密注入，本服务不持久化任何用户密钥。
- 日志仅记录目标 host 与模型名，绝不打印 `api_key`。
- `UPSTREAM_DENY_PRIVATE=true` 时拦截所有解析至内网、回环或云元数据的 `base_url`。

---

## 安全与可靠性特性

- **独立并发信号量池**：`llm` 与 `search` 使用独立并发限流，避免搜索阻塞聊天转发。
- **SSRF 防护**：异步 DNS 解析校验 IP 地址段，拦截私网与云元数据目标。
- **请求体与响应体边界控制**：纯 ASGI 请求体大小限制与 `10s` 读取超时（超时返回 HTTP `408`）；流式有界解压防御 gzip / deflate 炸弹，拒绝未知 `Content-Encoding`。
- **生产文档关闭**：生产环境禁用暴露调试接口文档。
- **URL 与文本清洗**：校验返回 URL 协议，截断超长标题与摘要。

---

## 本地运行与测试

```bash
cd huggingface/wechat-ai-tools
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
cp .env.example .env
uvicorn app:app --host 0.0.0.0 --port 7860 --reload

# 运行安全与功能单元测试
pytest -q
```

---

## 容器化部署

### Docker Compose 侧车（推荐）

在主站仓库根目录执行：

```bash
docker compose --profile tools up -d --build
```

侧车容器加入内部 `tools` 网络与 `egress`，不对外暴露 `7860` 端口；主站 `.env` 配置 `TOOLS_BASE_URL=http://wechat-ai-tools:7860`。

### 独立镜像与 Hugging Face Spaces

```bash
docker build -t wechat-ai-tools:latest \
  -f huggingface/wechat-ai-tools/Dockerfile \
  huggingface/wechat-ai-tools
```

镜像基于 `python:3.12-slim-bookworm`，以非 root 用户运行，暴露 `7860` 端口并内置 `GET /health` 健康检查。

部署至 Hugging Face Spaces 时：新建 **SDK = Docker** 的 Space，推送本目录内容并在 Space Secrets 中配置 `TOOLS_API_KEY`（及按需配置 `SEARCH_PROVIDER` / `PARALLEL_API_KEY` 等），主站设置 `TOOLS_BASE_URL=https://<your-space>.hf.space`。
