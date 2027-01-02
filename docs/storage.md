# 存储配置（PostgreSQL + 可选 Redis）

自 `v0.13.0` 起，WeChat-AI 采用双层存储架构，**不绑定任何特定云厂商**：

| 层级 | 职责 | 要求 | 兼容平台 |
| :--- | :--- | :--- | :--- |
| **PostgreSQL** | 唯一主持久化存储 | **必填** | 任意 PostgreSQL 14+（Docker Compose 内置 `postgres:17-alpine`、自建、Neon、Supabase、AWS RDS、阿里云 / 腾讯云 RDS 等） |
| **Redis / Valkey** | fail-open L2 缓存与多节点协同 | **可选**（单机可不配） | 任意兼容 Redis 协议的服务（Docker `--profile redis`、自建 Redis、Valkey、Dragonfly、Redis Cloud、AWS ElastiCache、阿里云 / 腾讯云 Redis、Upstash 等） |

---

## 1. PostgreSQL（必填）

所有核心业务与系统数据均持久化在 PostgreSQL 中：

- 用户账号、会话哈希（SHA-256）与邀请策略
- 机器人账号与加密凭证表 `bot_credentials`（生产环境强制要求 `BOT_TOKEN_SECRET`，采用 `AES-256-GCM` `v2` AAD 加密）
- 人设定义、群 / 私聊消息历史与长期记忆
- 表情包元数据与二进制内容 `sticker_blobs`（`BYTEA`）
- 运行时配置覆盖 `system_settings`
- 多节点负载权重 `worker_weights`
- 审计日志、广播任务与 OTA 发布包

### 连接与调优参数

在 `.env` 中配置 `DATABASE_URL`：

```env
# 本地 / 自建 PostgreSQL
DATABASE_URL=postgresql://wechat_ai:YOUR_DB_PASSWORD@127.0.0.1:5432/wechat_ai

# Docker Compose 内置 postgres 服务时（必填 POSTGRES_PASSWORD）
# POSTGRES_DB=wechat_ai
# POSTGRES_USER=wechat_ai
# POSTGRES_PASSWORD=CHANGE_ME_STRONG_PASSWORD
# DATABASE_URL=postgresql://wechat_ai:CHANGE_ME_STRONG_PASSWORD@postgres:5432/wechat_ai

# 生产环境 Bot 凭证加密密钥（NODE_ENV=production 时必填）
BOT_TOKEN_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET

# 可选：连接池、TLS 与保留策略
# PG_POOL_MAX=16
# PG_SSL=true                      # 托管云 PostgreSQL 通常需要启用 TLS（默认 rejectUnauthorized: true）
# PG_SSL_CA=                       # 自定义 CA 证书路径（可选）
# PG_STATEMENT_TIMEOUT_MS=30000    # 单条 SQL 语句超时（毫秒）
# PG_MAX_MESSAGES_PER_PEER=1000
# PG_AUDIT_MAX_ROWS=5000
```

Docker Compose 默认内置 **`postgres:17-alpine`** 服务并挂载持久化数据卷 `wechat-ai-pgdata`；日常停止或更新请使用 `docker compose down`，切勿附加 `-v` 参数，以免删除本地数据库数据卷。

### 建表、种子与备份

- **自动迁移**：服务启动时自动执行内置 SQL 迁移（`migrate(db)`）并幂等灌入默认人设（`seedPersonas(db)`）。
- **手动执行**：

  ```bash
  pnpm db:migrate
  pnpm db:seed
  ```

- **备份**：使用标准 `pg_dump` 或托管数据库快照，并同步妥善保存 `.env` 中的加密与会话密钥（如 `BOT_TOKEN_SECRET`、`LLM_PROVIDER_SECRET`）：

  ```bash
  pg_dump "$DATABASE_URL" > wechat_ai_backup.sql
  ```

---

## 2. Redis（可选）

WeChat-AI 通过标准 **`ioredis` + Redis 协议**（`redis://` 或 `rediss://`）连接缓存与协调服务，**不限于任何特定厂商**：

- **单机部署**：留空或注释 `REDIS_URL`。进程自动启用内置内存实现（`MemoryRedis`），所有功能可完整运行。
- **多节点 / 高并发部署**：建议所有节点共享同一 Redis / Valkey 兼容实例，用于跨节点 L2 缓存失效、Bot Poll 租约分片、心跳注册与限流同步。当外部 Redis 临时不可达时，读写会自动降级直连 PostgreSQL（fail-open）。

### 连接示例

**Docker Compose 内置 Redis（启用 `--profile redis` 时必填 `REDIS_PASSWORD`）：**

```env
REDIS_PASSWORD=CHANGE_ME_STRONG_PASSWORD
REDIS_URL=redis://:CHANGE_ME_STRONG_PASSWORD@redis:6379
```

**自建 / 内网 Redis、Valkey 或 Dragonfly：**

```env
REDIS_URL=redis://:YOUR_REDIS_PASSWORD@127.0.0.1:6379
```

**无密码受信任私网 Redis：**

```env
REDIS_URL=redis://127.0.0.1:6379/0
```

**云托管 / 强制 TLS 实例（Redis Cloud、ElastiCache、阿里云 / 腾讯云、Upstash 等）：**

```env
REDIS_URL=rediss://default:YOUR_REDIS_PASSWORD@YOUR_REDIS_HOST:6379
```

> 请始终填写 **Redis 协议地址**（`redis://` 或 `rediss://`）。对于同时提供 HTTP REST 接口的托管平台（如 Upstash），请勿将 `https://` REST URL 填入 `REDIS_URL`。

### 常用调优参数

```env
# 进程内 L1 缓存（默认开启）
# REDIS_L1_CACHE=true
# 连接超时（毫秒）
# REDIS_CONNECT_TIMEOUT_MS=15000
# URL 为 redis:// 但服务端强制 TLS 时开启（使用 rediss:// 时无需配置）
# REDIS_TLS=true
# 并发命令自动 pipeline（跨网络远端实例建议保持开启）
# REDIS_AUTO_PIPELINE=true
# TCP keepalive（毫秒）
# REDIS_KEEPALIVE_MS=10000
# 单命令最大重试次数
# REDIS_MAX_RETRIES=2
# 指定 IPv4 / IPv6（4 或 6）
# REDIS_FAMILY=4
```

> 若 `REDIS_URL` 主机名匹配 `*.upstash.io`，客户端会自动启用 TLS 与 IPv4 以兼容历史配置；该行为不影响其他任何 Redis 服务。

---

## 3. 从旧版 Redis 主存储迁移

从 `v0.13.0` 之前以 Redis 为主存储的版本升级时，可使用内置幂等迁移脚本（非阻塞 `SCAN` + `ON CONFLICT` 写入）：

```bash
# 1. 预演统计（不写入 PostgreSQL，不删除 Redis 数据）
DATABASE_URL=postgresql://... REDIS_URL=redis://... pnpm db:from-redis -- --dry-run

# 2. 执行迁移并校验各表记录数
DATABASE_URL=postgresql://... REDIS_URL=redis://... pnpm db:from-redis -- --verify

# 3. 确认服务切换无误后，可选清理旧版持久 key（保留租约、心跳、队列等运行态 key）
DATABASE_URL=postgresql://... REDIS_URL=redis://... pnpm db:from-redis -- --verify --purge-legacy-redis
```

---

## 4. 验收与排障

### 验收命令

```bash
pnpm diag
curl -sf http://127.0.0.1:8787/health/ready
```

`GET /health/ready` 校验 PostgreSQL 连通性以及（启用联网搜索时）Tools 工具网关健康状态，成功时返回：

```json
{ "ok": true, "status": "ready" }
```

管理后台 `/admin` 仪表盘已将 **PostgreSQL** 与可选 **Redis 缓存** 拆分为独立健康卡片，便于区分主存储状态与可选缓存状态。

### 常见问题

| 现象 | 排查与处理 |
| :--- | :--- |
| PostgreSQL 连接失败 / `ECONNREFUSED` | 检查 `DATABASE_URL` 主机、端口、用户名密码，以及 `postgres` 容器或外部实例是否已就绪 |
| 托管 PostgreSQL 报 SSL/TLS 错误 | 设置 `PG_SSL=true`（必要时指定 `PG_SSL_CA`），或在 URL 中添加 `?sslmode=require` |
| 生产环境保存 Bot 凭证报错 | 在 `.env` 中配置高强度 `BOT_TOKEN_SECRET` 后重启服务 |
| Redis 连接失败 / 降级直连 PG | 核对协议头（`redis://` 与 `rediss://`）、密码与网络放行策略；单机环境可注释 `REDIS_URL` 使用内存模式 |
| 误填 HTTP REST URL（`https://...`） | 替换为对应的 Redis 协议地址（`redis://` 或 `rediss://`） |
| 远端 Redis 延迟偏高 | 选择与 API 同区域 / 同 VPC 的实例，并保持 `REDIS_AUTO_PIPELINE=true` 与 `REDIS_L1_CACHE=true` |
| 执行 `down -v` 后数据清空 | 内置 Compose PostgreSQL 数据保存在 `wechat-ai-pgdata` 卷中，日常停机请仅执行 `docker compose down` |
