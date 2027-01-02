# Chatflow 可视化编排

Chatflow 允许人设作者在可视化编辑器中编排多步对话流程。每个人设均可在 **prompt** 与 **chatflow** 两种运行模式之间切换。

---

## 1. 入口与 API

- **用户中心**：在「我的人设」中将运行模式切换为 **Chatflow 流程**。
- **图形编辑器**：`/chatflow?persona=<id>`（支持 50 步撤销 / 重做、原生 SVG 连线绘制与节点属性检查）。
- **API 端点**：
  - `GET /api/v1/square/personas/:id/graph`
  - `PUT /api/v1/square/personas/:id/graph`（校验图结构、清洗节点坐标 / `sourceHandle` / `edge.id` 后保存并切换至 `chatflow` 模式）

---

## 2. 节点类型

| 节点类型 | 职责 | 出站路径 |
| :--- | :--- | :--- |
| `start` | 唯一流程入口 | 本地 |
| `llm` | 调用大语言模型 | 平台 LLM 直连；用户自定义模型仅经 `wechat-ai-tools` `/v1/chat/completions` |
| `search` | 执行联网搜索（需全局与人设双开关同时开启） | 仅经 `wechat-ai-tools` `/v1/web-search` |
| `http` | 发起受控 HTTP 请求 | 仅限 `TOOLS_BASE_URL` 同源及 `CHATFLOW_HTTP_ALLOWLIST`（详见 §5） |
| `memory` | 注入本轮检索到的长期记忆 | 本地 |
| `if-else` | 条件分支（`true` / `false` 句柄） | 本地 |
| `answer` | 输出最终回复模板 | 本地 |

默认初始流程为：`start → llm → answer`。

---

## 3. 模板变量与试聊隔离

节点文本字段支持模板插值：`{{query}}`、`{{system_prompt}}`、`{{history}}`、`{{memories}}`、`{{bot_name}}`、`{{llm_text}}` 以及 `{{节点id.text}}`。

- **网页试聊隔离**：在 `/app` 中试聊 `chatflow` 人设时，引擎会执行同一张已发布流程图，但强制使用平台模型上游（`upstream: null`），避免消耗或泄露人设作者的自定义 API 额度。试聊不注入长期记忆与表情目录。
- **Fork 隔离**：Fork 他人 `chatflow` 人设时会复制流程图、模式与联网开关，但不会继承作者的 `llm_provider_id`。

---

## 4. 环境变量与热配置

以下环境变量为默认值；超管可在 `/admin → 设置` 中覆盖并持久化至 PostgreSQL `system_settings`（各节点 5 秒内生效，详见 [`docs/runtime-settings.md`](./runtime-settings.md)）：

```env
CHATFLOW_HTTP_ALLOWLIST=          # 额外允许的 http 节点域名（逗号分隔精确匹配，或 * 允许任意公网）
CHATFLOW_MAX_STEPS=32             # 单次执行最大步数
CHATFLOW_MAX_NODES=40             # 单张图最大节点数
CHATFLOW_HTTP_TIMEOUT_MS=15000    # 单个 http 节点墙钟超时（毫秒）
TOOLS_BASE_URL=                   # 搜索与用户自定义模型必需
TOOLS_API_KEY=                    # 与工具网关共享密钥
WEB_SEARCH_ENABLED=true           # 全局搜索开关（同时需人设开启 webSearchEnabled）
WEB_SEARCH_MAX_RESULTS=5          # 默认搜索返回条数
```

---

## 5. HTTP 节点四层出站 SSRF 防护

由于流程图可由任意注册用户编辑且可通过网页试聊直接触发，`http` 节点的响应正文（截断至 50KB）会写入流程变量并可供 `answer` 引用。因此，`packages/core/src/chatflow/http-guard.ts` 在**模板渲染完成之后**对最终 URL 执行严格校验。

### `CHATFLOW_HTTP_ALLOWLIST` 规则

| 取值 | 含义 |
| :--- | :--- |
| 留空（默认） | 仅允许请求 `TOOLS_BASE_URL` 的精确 `scheme://host:port`（未配置网关时禁用 `http` 节点） |
| `api.a.com,api.b.com` | 仅允许精确匹配的域名，不支持通配符 |
| `*` | 允许任意**公网**主机（仍执行下方全部四层私网与元数据拦截） |

### 四层校验机制

1. **规范化路径与 IP 地址段拦截**：规范化百分号编码与 `..` 路径遍历；对归一化后的 IP 严格拦截回环（`127.0.0.0/8`、`::1`）、私网（`10/8`、`172.16/12`、`192.168/16`）、链路本地与云元数据（`169.254/16`）、CGNAT（`100.64/10`，含 `100.100.100.200`）、IPv6 非全球单播段（仅放行 `2000::/3`，拦截 `fc00::/7`、`fe00::/8`、`::ffff:` / `64:ff9b::` 嵌入 IPv4）以及保留 / 多播段。
2. **主机名与云元数据域名拦截**：拒绝单标签主机名（如内部服务名、`metadata`）、内网后缀（`.local`、`.localhost`、`.internal`、`.svc`、`.lan`、`.intranet`、`.corp`、`.private`、`.home.arpa`）以及已知云元数据域名（`metadata.tencentyun.com`、`metadata.goog`）。
3. **DNS 解析结果校验**：调用 `dns.lookup` 校验域名实际解析结果，若任一返回地址落入受限网段（例如通配 DNS 或内网 A 记录），立即拦截。
4. **逐跳重定向与凭证隔离**：禁用自动重定向（`redirect: "manual"`，最多追踪 3 跳），每一跳均重新执行完整校验；跨源时剥离 `Authorization`；仅在协议、域名与端口均与 `TOOLS_BASE_URL` 严格同源时才注入 `TOOLS_API_KEY`。

---

## 6. 已知运行边界

- **DNS Rebinding 窗口**：当前实现在发起 `fetch` 前执行一次预解析校验；如需在连接层彻底固定已校验 IP，需要引入 `undici` `Agent` 的自定义 `connect.lookup` 作为直接依赖。
- **共享白名单范围**：`CHATFLOW_HTTP_ALLOWLIST` 为全站共享配置，请勿将携带内部鉴权能力或敏感数据的服务加入白名单。
- **主动联系**：`chatflow` 模式人设不参与空闲主动联系调度（跳过原因为 `chatflow_no_proactive`）。
- **多模态输入**：`chatflow` 执行器将入站图片以 `[图片]` 占位符表示。
