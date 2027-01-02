# Docker 部署指南

WeChat-AI 提供完整的 `docker-compose.yml` 编排，默认包含加固的 `postgres:17-alpine` 与主服务 `wechat-ai`，并可通过 Profile 按需启用可选 Redis 缓存与独立 AI 工具网关。

---

## 前置依赖

| 依赖 | 要求 | 说明 |
| :--- | :--- | :--- |
| Docker + Compose v2 | 必填 | 本机或服务器环境 |
| PostgreSQL 14+ | 必填 | Compose 默认内置 `postgres:17-alpine`（数据卷 `wechat-ai-pgdata`），也可指向任意外部 PostgreSQL |
| Redis / Valkey | 可选 | 单机部署可留空；或启用 `--profile redis`（内置 `redis:7-alpine`），或填写外部 `REDIS_URL` |
| 工具网关 `wechat-ai-tools` | 可选 | 启用用户自定义模型与联网搜索时使用（`--profile tools` 或独立 Hugging Face Space） |
| 平台 LLM 凭证 | 必填 | `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`（主站直连） |
| 认证配置 | 必填 | LINUX DO OAuth 应用或纯本地管理员模式（见 [`docs/oauth-linuxdo.md`](./oauth-linuxdo.md)） |

---

## Compose 服务与网络拓扑

`docker-compose.yml` 默认启用内部网络隔离：

| 服务 | Profile | 镜像 | 网络与暴露策略 |
| :--- | :--- | :--- | :--- |
| `postgres` | 默认 | `postgres:17-alpine` | 仅挂载于 `internal: true` 的 `backend` 网络；宿主机仅绑定 `127.0.0.1:${POSTGRES_PORT:-5432}` |
| `redis` | `redis` | `redis:7-alpine` | 仅挂载于 `backend` 网络；宿主机仅绑定 `127.0.0.1:${REDIS_PORT:-6379}`；强制要求 `REDIS_PASSWORD` |
| `wechat-ai` | 默认 | `wechat-ai:latest` | 连接 `backend` / `tools` / `egress`；默认仅绑定 `${WECHAT_AI_BIND:-127.0.0.1}:${WECHAT_AI_PORT:-8787}` |
| `wechat-ai-tools` | `tools` | `wechat-ai-tools:latest` | 仅挂载于 `internal: true` 的 `tools` 网络与 `egress`，不向宿主机暴露公网端口；只读根文件系统 |

所有服务均启用 `no-new-privileges:true`、资源限制（`mem_limit` / `pids_limit`）与日志轮转；业务容器以非 root 用户运行并丢弃全部 Linux Capabilities（`cap_drop: ALL`）。

---

## 快速启动

1. 复制并配置 `.env`（切勿提交至 Git）：

   ```bash
   cp .env.example .env
   ```

   生产环境关键环境变量：

   ```env
   # 内置 PostgreSQL（Compose 必填）
   POSTGRES_DB=wechat_ai
   POSTGRES_USER=wechat_ai
   POSTGRES_PASSWORD=CHANGE_ME_STRONG_PASSWORD
   DATABASE_URL=postgresql://wechat_ai:CHANGE_ME_STRONG_PASSWORD@postgres:5432/wechat_ai

   # 生产环境 Bot 凭证加密密钥（NODE_ENV=production 必填，AES-256-GCM v2 AAD）
   BOT_TOKEN_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET

   # 站点地址与 Cookie 安全策略
   PUBLIC_BASE_URL=https://你的域名
   LINUXDO_REDIRECT_URI=https://你的域名/api/v1/auth/callback
   COOKIE_SECURE=true

   # 平台 LLM（主站直连）
   LLM_BASE_URL=https://api.openai.com/v1
   LLM_API_KEY=sk-...
   LLM_MODEL=gpt-4o-mini

   # 位于 Cloudflare Worker 或反向代理后时强烈推荐配置
   # ORIGIN_PROXY_SECRET=与Worker完全一致的随机长串

   # 可选：启用 --profile redis 时必填
   # REDIS_PASSWORD=CHANGE_ME_STRONG_PASSWORD
   # REDIS_URL=redis://:CHANGE_ME_STRONG_PASSWORD@redis:6379

   # 可选：启用 --profile tools 时必填
   # TOOLS_API_KEY=CHANGE_ME_SHARED_SECRET
   # TOOLS_BASE_URL=http://wechat-ai-tools:7860
   # LLM_PROVIDER_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET
   ```

2. 按需启动服务：

   ```bash
   # 单机极简（PostgreSQL + 主服务，零 Redis）
   docker compose up -d --build

   # 含可选 Redis 缓存
   docker compose --profile redis up -d --build

   # 同时启用 Redis 缓存与隔离式 AI 工具网关
   docker compose --profile redis --profile tools up -d --build

   # 推荐脚本：升版 + 生成 OTA 包 + 构建并启动
   pnpm docker:up
   ```

3. 查看状态与日志：

   ```bash
   docker compose ps
   docker compose logs -f wechat-ai
   ```

### 对外提供访问的路径

| 路径 | 用途 |
| :--- | :--- |
| `/` | 产品功能落地页（含 OG 分享图 `/og.jpg`） |
| `/app` | 用户中心（登录、扫码绑定机器人、人设与表情包广场、试聊） |
| `/docs` | 面向终端用户的使用文档 |
| `/admin` | 管理后台（仪表盘、用户与机器人、节点、广播、运行时设置） |
| `/chatflow` | Chatflow 可视化编排编辑器 |
| `/health` | 轻量进程存活探针 |
| `/health/ready` | 就绪探针（校验 PostgreSQL 与必需工具网关） |

---

## 独立构建镜像

### 构建主服务镜像

```bash
# 升版 + 打包 OTA 通道包 + 自定义镜像标签构建
pnpm docker:build -- -- docker build -t your-registry/wechat-ai:latest .

# 仅升版并构建，不生成 OTA 包
pnpm docker:build -- --no-channel

docker run -d --name wechat-ai --restart unless-stopped \
  --env-file .env \
  -e WECHAT_AI_HOST=0.0.0.0 \
  -e WECHAT_AI_PORT=8787 \
  -p 127.0.0.1:8787:8787 \
  your-registry/wechat-ai:latest
```

> 直接执行 `docker build` 不会自动递增版本号或生成 OTA 通道包。

### 单独构建工具网关镜像

```bash
docker build -t wechat-ai-tools:latest \
  -f huggingface/wechat-ai-tools/Dockerfile \
  huggingface/wechat-ai-tools

docker run --rm -p 127.0.0.1:7860:7860 \
  -e TOOLS_API_KEY=CHANGE_ME_SHARED_SECRET \
  -e ALLOW_REQUEST_UPSTREAM=true \
  -e UPSTREAM_DENY_PRIVATE=true \
  wechat-ai-tools:latest
```

工具网关详细契约见 [`docs/ai-gateway.md`](./ai-gateway.md) 与 [`huggingface/wechat-ai-tools/README.md`](../huggingface/wechat-ai-tools/README.md)。

---

## 常用运维命令

```bash
docker compose ps
docker compose logs -f wechat-ai
docker compose restart wechat-ai
docker compose down          # 停止服务并保留 wechat-ai-pgdata 数据卷
```

> **数据安全警告**：日常重启或升级切勿执行 `docker compose down -v`，该参数会删除内置 PostgreSQL 数据卷 `wechat-ai-pgdata`。

---

## 反向代理示例

生产环境建议将域名接入 Cloudflare（代理与缓存规则见 [`docs/cloudflare.md`](./cloudflare.md)），并配置 `ORIGIN_PROXY_SECRET`。若仅使用本地可信反向代理且不经 Cloudflare Worker，可显式设置 `TRUST_PROXY_HEADERS=true` 并在反代层严格覆盖转发头；否则源站默认 **fail-closed**，仅采信 socket IP。

### Caddy

```caddy
your.domain.com {
  reverse_proxy 127.0.0.1:8787
}
```

### Nginx

```nginx
server {
  listen 443 ssl;
  server_name your.domain.com;
  # ssl_certificate ...;

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # 经由 Cloudflare 回源时可透传真实客户端 IP（配合 ORIGIN_PROXY_SECRET 或可信反代开关）：
    # proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
  }
}
```

---

## OTA 增量更新（可选）

对于仅涉及源码的轻量更新，可按需启用受签名校验保护的 OTA 通道（默认关闭以遵循最小攻击面原则）：

```bash
# 生成发布包（可配置私钥进行 Ed25519 签名）
pnpm release:pack
# 或随构建生成：pnpm docker:build -- -- docker build -t your-registry/wechat-ai:latest .
```

在 `/admin → 部署节点` 上传 `dist/release/<version>/files.json` 后，对落后节点执行更新（接口强制要求 `confirm` 字段等于目标 `workerId`）。

| 机制 | 说明 |
| :--- | :--- |
| 开关控制 | `OTA_ENABLED`（默认 `false`）与 `OTA_ALLOW_INSTALL`（默认 `false`）均为 **env-only**，不可通过后台面板修改 |
| 签名校验 | 配置 `OTA_SIGNING_PUBKEY`（Ed25519 公钥）后，节点应用前强制验签，失败自动回滚 |
| 差量更新与重启 | 按文件 SHA-256 比对仅下发变更文件；依赖安装强制 `--frozen-lockfile --ignore-scripts`；应用后通过 `process.exit(0)` 由 `restart: unless-stopped` 拉起 |
| 版本来源 | 心跳优先上报 `.wa-version`（OTA 写入），其次 `APP_VERSION` 与根 `package.json` |

> 重建容器或执行 `docker compose up --build` 会覆盖仅写入容器可写层的 OTA 补丁；长期变更仍应以镜像构建为准。

---

## 多节点同构部署

每台服务器运行同一镜像（API + Worker 同进程），共享同一 `DATABASE_URL`（PostgreSQL）与 `REDIS_URL`（任意兼容 Redis / Valkey 服务），用户统一访问主域名：

### 全站一致变量

```env
PUBLIC_BASE_URL=https://你的主域名
LINUXDO_REDIRECT_URI=https://你的主域名/api/v1/auth/callback
DATABASE_URL=postgresql://wechat_ai:密码@你的PG主机:5432/wechat_ai
REDIS_URL=redis://:密码@你的Redis主机:6379
BOT_TOKEN_SECRET=各节点完全一致的加密密钥
ORIGIN_PROXY_SECRET=与Worker完全一致的共享密钥
COOKIE_SECURE=true
WORKER_ENABLED=true
```

### 各节点独立变量

```env
WORKER_ID=node-01          # 必填且全局唯一
NODE_LABEL=cn-east-1a      # 可选，后台展示标签
NODE_REGION=cn-east        # 可选
WECHAT_AI_BIND=0.0.0.0     # 仅允许 CF / 内网访问 8787 时放开宿主机绑定
```

各节点地址仅配置在 Cloudflare Worker 的 `ORIGINS` 中（详见 [`cloudflare-worker/README.md`](../cloudflare-worker/README.md)）。

### 租约分片与再平衡参数

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MAX_BOTS_PER_WORKER` | `500` | 单进程最大同时 long-poll 的 Bot 数 |
| `REPLY_CONCURRENCY` | `16` | 单进程并发 LLM 与消息发送任务数 |
| `LEASE_TTL_SEC` | `45` | Bot 轮询租约 TTL（秒） |
| `REBALANCE_ENABLED` | `true` | 多节点负载自动再平衡开关 |
| `REBALANCE_INTERVAL_SEC` | `60` | 单进程两次主动释放多余租约的最小间隔（秒） |
| `REBALANCE_SLACK` | `2` | 超出目标份额多少个后触发释放 |
| `REBALANCE_MAX_PER_TICK` | `50` | 单轮最多释放租约数 |

### 强制下线节点

在 `/admin → 节点` 执行强制下线（需输入 `workerId` 确认）：

1. 写入节点 fence 标记（`wa:worker:{id}:fence`）。
2. 释放该 `WORKER_ID` 持有的全部 Bot 租约。
3. 将其移出 `wa:workers:reg`，其余在线节点自动接管。

> 强制下线不会停止宿主机容器，也不会修改 Cloudflare Worker `ORIGINS`；如需同时摘除 HTTP 流量，请同步从 Worker `ORIGINS` 中移除该源站。

---

## 镜像规格

- 基础镜像：`node:22-bookworm-slim`
- 包管理：`pnpm` monorepo
- 运行用户：非 root 用户 `appuser`
- 启动命令：`pnpm --filter @wechat-ai/api start`（自动执行 PostgreSQL 迁移与默认人设初始化，API 与 Worker 同进程运行）
- 容器健康检查：`GET /health/ready`