# 生产运维手册

---

## 1. 首次部署清单

### 1.1 环境要求

- Node.js **22+**（本地源码运行）与 `pnpm`
- **PostgreSQL 14+**（必填，唯一主持久化存储）
- **Redis / Valkey**（可选，仅用于 L2 缓存与多节点租约 / 广播协调；单机留空自动使用内存模式）
- OpenAI 兼容平台 LLM API Key
- LINUX DO OAuth 应用或纯本地管理员账号配置

### 1.2 关键环境变量

```env
DATABASE_URL=postgresql://wechat_ai:密码@127.0.0.1:5432/wechat_ai
# 生产环境必填（NODE_ENV=production 时缺失将拒绝保存 Bot 凭证）
BOT_TOKEN_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET

# 可选：任意自建或云托管 Redis / Valkey 兼容实例（单机部署可留空）
# REDIS_URL=redis://:密码@127.0.0.1:6379

# 平台 LLM（主站直连）
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=...
LLM_MODEL=gpt-4o-mini

# 认证配置（见 docs/oauth-linuxdo.md）
LINUXDO_CLIENT_ID=...
LINUXDO_CLIENT_SECRET=...
LINUXDO_REDIRECT_URI=http://127.0.0.1:8787/api/v1/auth/callback
LINUXDO_ADMIN_IDS=

# 站点公网地址
PUBLIC_BASE_URL=http://127.0.0.1:8787

# 位于 Cloudflare Worker 或反向代理后时强烈建议配置（默认 fail-closed）
# ORIGIN_PROXY_SECRET=与Worker完全一致的随机长串
```

### 1.3 本地启动

```bash
pnpm install
pnpm diag
pnpm db:migrate
pnpm db:seed
pnpm dev
```

访问入口：`/`（落地页）、`/app`（用户中心）、`/docs`（用户文档）、`/admin`（管理后台）、`/chatflow`（流程图编辑器）。

### 1.4 从旧版 Redis 主存储迁移

迁移脚本使用非阻塞 `SCAN` 与幂等写入，支持安全重复执行：

```bash
# 1. 预演统计（不写入 PostgreSQL，不删除 Redis）
DATABASE_URL=postgresql://... REDIS_URL=rediss://... pnpm db:from-redis -- --dry-run

# 2. 执行迁移并校验各表行数
DATABASE_URL=postgresql://... REDIS_URL=rediss://... pnpm db:from-redis -- --verify

# 3. 确认切换无误后，可选清理旧版持久 key（保留租约、心跳、队列等运行态 key）
DATABASE_URL=postgresql://... REDIS_URL=rediss://... pnpm db:from-redis -- --verify --purge-legacy-redis
```

---

## 2. 核心功能运维说明

### 2.1 输入状态指示（「对方正在输入中」）

`packages/ilink` 内置两步输入状态协议，无需额外配置：

1. 调用 `POST /ilink/bot/getconfig` 获取 `typing_ticket`（本地按用户缓存约 20h，并发请求自动合并）。
2. 调用 `POST /ilink/bot/sendtyping`（`status: 1` 开始，`status: 2` 停止）。

处理链路的 `finally` 分支会统一停止输入状态，确保回复完成、限流拒绝、互聊中继或异常情况下均不会遗留提示。

### 2.2 入站图片理解（Vision）与语音转写

- **语音转写（`VOICE_TRANSCRIPT_ENABLED`，默认 `true`）**：直接复用微信自带转写文字，不额外调用模型。设为 `false` 后语音消息统一提示用户发送文字。
- **图片理解（`VISION_ENABLED`，默认 `false`）**：仅精确字符串 `"true"` 会启用。默认 `caption` 模式先由识图端点生成文本描述，再将文字交给人设模型，因此纯文本角色扮演模型也可间接理解图片内容。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `VISION_ENABLED` | `false` | 入站识图总开关 |
| `VISION_MODE` | `caption` | `caption`（识图转文字）或 `direct`（直传原图，需人设模型支持视觉） |
| `VISION_BASE_URL` / `VISION_API_KEY` | 空 | 识图端点（`env-only`，留空时复用平台 `LLM_*`） |
| `VISION_MODEL` | 空 | 启用识图时必填 |
| `VISION_CAPTION_MAX_TOKENS` | `300` | 图片描述最大长度 |
| `VISION_MAX_IMAGES` | `2` | 单条消息最多识别的图片张数 |
| `INBOUND_MEDIA_MAX_BYTES` | `4194304` | 单个附件解密后大小上限（字节） |

### 2.3 空闲主动联系（Proactive Outreach）

全局默认关闭。启用需同时满足：`PROACTIVE_ENABLED=true`、机器人卡片开启主动联系、目标已批准好友勾选「允许主动」，且对方曾向机器人发过消息（存在 `context_token`）。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PROACTIVE_ENABLED` | `false` | 全局开关 |
| `PROACTIVE_IDLE_HOURS` | `12` | 空闲触发阈值（小时） |
| `PROACTIVE_MIN_INTERVAL_HOURS` | `24` | 两次主动联系最小间隔（小时） |
| `PROACTIVE_MAX_PER_DAY` | `1` | 每用户每日上限（非管理员钳制在 `[1, 20]`） |
| `PROACTIVE_QUIET_HOURS` | `0-8` | 静默时段（`Asia/Shanghai`）；空字符串关闭 |
| `PROACTIVE_SCAN_INTERVAL_SEC` | `300` | 调度扫描周期（秒） |
| `PROACTIVE_MAX_PER_SCAN` | `10` | 单轮扫描最大发送数 |

### 2.4 P2P 用户互聊（`@用户名` 中继）

两位均已绑定 LINUX DO 账号且曾向机器人发送过消息的用户，可在微信内零 LLM 双向中继纯文本（支持跨 Bot 转发）。

| 命令 | 说明 |
| :--- | :--- |
| `/绑定 CODE` / `/解绑` / `/我的身份` | 管理账号与微信绑定关系 |
| `@username` | 整条消息匹配时发起对话请求 |
| `/同意` / `/拒绝` / `/取消请求` / `/断开` | 管理会话握手与结束 |
| `/拉黑 用户名` / `/取消拉黑 用户名` / `/黑名单` | 管理互聊黑名单 |

主要环境变量：`P2P_ENABLED`（`true`）、`P2P_BIND_CODE_TTL_SEC`（`600`）、`P2P_REQUEST_TTL_SEC`（`300`）、`P2P_SESSION_IDLE_SEC`（`1800`）、`P2P_RELAY_MAX_CHARS`（`500`）、`P2P_MAX_REQUESTS_PER_DAY`（`20`）。

### 2.5 管理后台广播

仅限超级管理员在 `/admin → 广播` 发起纯文本异步推送（支持全部机器人 / 指定机器人 / 指定好友，需目标具备 `context_token` 且 `WORKER_ENABLED=true`）。主要参数：`BROADCAST_INTERVAL_MS`（`200`）、`BROADCAST_MAX_TEXT`（`2000`）、`BROADCAST_HISTORY`（`100`）。

### 2.6 记忆检索与时间工具

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MEMORY_TOP_K` | `12` | 超出全量阈值时的 Top-K 记忆注入条数 |
| `MEMORY_FULL_INJECT_MAX` | `20` | 小于等于该条数时全量注入 |
| `MEMORY_MAX_ITEMS` | `100` | 每个好友 + 人设最多保存条数 |
| `TIME_TOOL_ENABLED` | `true` | 是否允许模型调用 `get_current_time` |
| `TIME_TOOL_TIMEZONE` | `Asia/Shanghai` | 默认时区 |

### 2.7 自定义模型、联网搜索与 Chatflow

- 用户自定义模型与联网搜索必须经由 `huggingface/wechat-ai-tools` 独立出站（配置 `TOOLS_BASE_URL`、`TOOLS_API_KEY`、`LLM_PROVIDER_SECRET`、`WEB_SEARCH_ENABLED`），详见 [`docs/ai-gateway.md`](./ai-gateway.md)。
- Chatflow 可视化编排与 HTTP 节点出站安全边界见 [`docs/chatflow.md`](./chatflow.md)。

---

## 3. 多节点运维要点

| 项目 | 说明 |
| :--- | :--- |
| 共享依赖 | 所有节点共享同一 `DATABASE_URL`（PostgreSQL）与 `REDIS_URL`（任意兼容 Redis / Valkey 服务） |
| 节点标识 | 每节点设置全局唯一 `WORKER_ID`（可选 `NODE_LABEL` / `NODE_REGION`） |
| 流量入口 | 主域名接入 Cloudflare Worker，源站地址仅保留在 Worker `ORIGINS` 中 |
| 探活路径 | 容器与 LB 均建议使用 `/health/ready`（返回 `{ ok, status }`，校验 PostgreSQL 与必需工具网关） |
| 代理 IP 校验 | 两端配置相同的 `ORIGIN_PROXY_SECRET`；未配置时源站默认仅采信 socket IP |
| 代码热修 | 按需使用 Ed25519 验签的 OTA 通道（默认关闭，详见 [`docs/docker.md`](./docker.md)） |

---

## 4. 故障排查矩阵

| 现象 | 排查与处理 |
| :--- | :--- |
| PostgreSQL 连接失败 / `ECONNREFUSED` | 检查 `DATABASE_URL`、服务状态及云托管 TLS 参数（`PG_SSL=true` / `PG_SSL_CA`） |
| 生产环境保存 Bot 凭证报错 | 在 `.env` 配置高强度 `BOT_TOKEN_SECRET` 后重启 |
| Redis 连接中断 / 降级直连 PG | 核对 `redis://` 与 `rediss://` 协议、密码及网络连通性；单机可留空 `REDIS_URL` |
| 限流将所有用户归入同一 IP 桶 | 核对源站与 Cloudflare Worker 的 `ORIGIN_PROXY_SECRET` 是否完全一致 |
| OAuth `redirect_uri mismatch` | 确认 LINUX DO 控制台回调地址与 `LINUXDO_REDIRECT_URI` 完全一致 |
| 无管理员账号 | 清空 `users` 表或设置 `LINUXDO_ADMIN_IDS` 后重新登录 / 注册 |
| 微信 Bot `session expired` | 在 `/app` 点击该机器人的「重新扫码」更新凭证（保留好友与记忆） |
| 日志出现 `at capacity` | 调高 `MAX_BOTS_PER_WORKER` 或横向扩容节点 |
| 添加自定义模型返回 `503` | 未配置 `LLM_PROVIDER_SECRET` |
| Chatflow 返回 `http_blocked` | 目标不在 `TOOLS_BASE_URL` / `CHATFLOW_HTTP_ALLOWLIST` 中，或命中私网 / 元数据拦截 |
| Chatflow 所有外部域名被 `resolves to ...` 拦截 | 本机 DNS 劫持返回保留网段地址，先使用 `nslookup` 排查解析器 |
| `/health/ready` 返回 `503` 但 PG 正常 | 启用了 `WEB_SEARCH_ENABLED=true` 且工具网关不可达 |

---

## 5. 备份与恢复

- **PostgreSQL**：定时执行 `pg_dump "$DATABASE_URL"` 或启用托管平台自动快照（覆盖全部业务数据、加密凭证与配置覆盖）。
- **关键密钥**：单独安全备份 `.env` 中的 `BOT_TOKEN_SECRET`、`LLM_PROVIDER_SECRET` 与 `ORIGIN_PROXY_SECRET`（缺失加密密钥将导致已有密文无法解密）。
