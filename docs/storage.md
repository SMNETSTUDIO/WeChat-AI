# 存储配置（PostgreSQL + 可选 Redis）

自 `v0.13.0` 起，WeChat-AI 采用双层存储架构，**不绑定任何特定云厂商**：

| 层级 | 作用 | 是否必填 | 支持平台 |
| :--- | :--- | :--- | :--- |
| **PostgreSQL** | 唯一主持久化存储 | **必填** | 任意 PostgreSQL 14+（Docker Compose 内置、自建、Neon、Supabase、AWS RDS、阿里云 RDS、腾讯云等） |
| **Redis** | 可选 L2 缓存与多节点协同 | **可选**（单机可不配） | 任意兼容 Redis 协议的服务（Docker/自建 Redis、Valkey、Dragonfly、Redis Cloud、AWS ElastiCache、阿里云 Tair/Redis、腾讯云 Redis、Upstash 等） |

---

## 1. PostgreSQL（必填，主持久化存储）

所有核心与业务数据均存储在 PostgreSQL 中，包括：

- 用户、会话与邀请策略
- 机器人账号与加密后的 `bot_credentials`（Bot Token）
- 人设、群/私聊消息历史与记忆
- 表情包元数据与二进制（`sticker_blobs`）
- 运行时配置覆盖（`system_settings`）
- 多节点负载权重（`worker_weights`）
- 审计日志与 OTA 发布包

### 连接配置

在 `.env` 中设置 `DATABASE_URL`：

```env
# 本地 / 自建 / Docker Compose 内置 PostgreSQL
DATABASE_URL=postgresql://wechat_ai:YOUR_DB_PASSWORD@127.0.0.1:5432/wechat_ai

# 可选：连接池与数据保留
# PG_POOL_MAX=16
# PG_SSL=true              # 托管云 PostgreSQL 通常需要开启 TLS
# PG_MAX_MESSAGES_PER_PEER=1000
# PG_AUDIT_MAX_ROWS=5000
```

Docker Compose 默认已内置 `postgres:16-alpine` 服务（数据卷 `wechat-ai-pgdata`），也可直接将 `DATABASE_URL` 指向外部任意自建或云托管 PostgreSQL。

### 建表、种子与备份

- **自动迁移**：服务启动时会自动执行 PostgreSQL 迁移（`migrate(db)`）并灌入默认人设（`seedPersonas(db)`）。
- **手动执行**：
  ```bash
  pnpm db:migrate
  pnpm db:seed
  ```
- **备份**：使用标准 `pg_dump`（或云厂商控制台快照），务必同时妥善保存 `.env` 中的加密/会话密钥：
  ```bash
  pg_dump "$DATABASE_URL" > wechat_ai_backup.sql
  ```

---

## 2. Redis（可选，L2 缓存与多节点协同）

WeChat-AI 通过标准 **`ioredis` + Redis 协议**（`redis://` 或 `rediss://`）连接 Redis，**不限于 Upstash 或任何单一平台**。

- **单机部署**：可完全不配置 `REDIS_URL`（留空或注释掉）。进程会自动启用内置内存模式（`MemoryRedis`），功能完整。
- **多机副本 / 高并发**：建议所有节点共享同一个 Redis/Valkey 兼容实例，用于跨节点 L2 缓存失效、Poll 租约分片、心跳注册与限流同步。

### 连接示例

**本地 / 内网 / 自建 Redis（Docker、Linux、Valkey、Dragonfly、VPC 托管实例）：**

```env
# 启动 Docker Compose 可选的内置 Redis（需在 .env 中设置 REDIS_PASSWORD）：docker compose --profile redis up -d
REDIS_URL=redis://:YOUR_REDIS_PASSWORD@127.0.0.1:6379
```

**无密码内网 Redis（仅限受信任私网）：**

```env
REDIS_URL=redis://127.0.0.1:6379/0
```

**云托管 / 需要 TLS 的 Redis（如 Redis Cloud、ElastiCache、阿里云/腾讯云、Upstash 等）：**

```env
REDIS_URL=rediss://default:YOUR_REDIS_PASSWORD@YOUR_REDIS_HOST:6379
```

> **注意**：请填写 **Redis 协议 URL**（`redis://` 或 `rediss://`）。如果使用 Upstash 等同时提供 HTTP REST 的平台，**不要**把 REST URL（`https://...`）填到 `REDIS_URL`。

### 常用调优参数

```env
# 进程内 L1 缓存（默认开启，设为 false 关闭）
# REDIS_L1_CACHE=true
# 连接超时（毫秒）
# REDIS_CONNECT_TIMEOUT_MS=15000
# URL 为 redis:// 但服务端强制要求 TLS 时开启（使用 rediss:// 时无需额外设置）
# REDIS_TLS=true
# 并发命令自动 pipeline（默认开启；跨网络远端 Redis 建议保持开启）
# REDIS_AUTO_PIPELINE=true
# TCP keepalive（毫秒）
# REDIS_KEEPALIVE_MS=10000
# 单命令最大重试次数
# REDIS_MAX_RETRIES=2
# 指定 IPv4/IPv6（4 或 6；按需启用）
# REDIS_FAMILY=4
```

> **兼容提示**：若 URL 域名为 `*.upstash.io`，客户端会自动启用 TLS 与 IPv4 以兼容旧配置；该逻辑不影响任何其他自建或云托管 Redis 服务。

---

## 3. 从旧版 Redis 主存储迁移

如果你是从 `v0.13.0` 之前的旧版本（数据主存在 Redis）升级，可用内置脚本一次性迁入 PostgreSQL：

```bash
# 先干跑检查数据量与映射，不写入 PostgreSQL
pnpm db:from-redis --dry-run

# 确认无误后执行正式迁移
pnpm db:from-redis
```

迁移前请确保同时配置好旧的 `REDIS_URL` 与新的 `DATABASE_URL`。

---

## 4. 验收与排障

### 验收命令

```bash
pnpm doctor
# 或请求健康检查端点
curl -sf http://127.0.0.1:8787/health/ready
```

`GET /health/ready` 会校验 PostgreSQL 连通性（以及已配置的 Tools 网关）；未配置 `REDIS_URL` 时不会阻塞就绪检查，已配置但暂时不可达时会降级回直连 PostgreSQL。

### 常见问题

| 现象 | 排查与处理 |
| :--- | :--- |
| PostgreSQL 连接失败 / `ECONNREFUSED` | 检查 `DATABASE_URL` 主机、端口、用户名密码，以及 Compose `postgres` 服务或外部 PG 是否已启动 |
| 云 PostgreSQL 报 SSL/TLS 错误 | 在 `.env` 中设置 `PG_SSL=true` 或在 URL 参数中加入 `?sslmode=require` |
| Redis 连接失败 / 降级直连 PG | 确认协议是 `redis://`（明文）还是 `rediss://`（TLS），密码与防火墙/安全组是否正确；单机可先注释 `REDIS_URL` 回退内存模式 |
| 误填 HTTP REST URL（如 `https://...`） | 替换为对应的 Redis 协议地址（`redis://` 或 `rediss://`） |
| 远端 Redis 延迟偏高 | 尽量选择与 API 服务器同区域/同 VPC 的 Redis 实例，并保持 `REDIS_AUTO_PIPELINE=true` 与 `REDIS_L1_CACHE=true` |
| `down -v` 导致数据丢失 | 使用内置 Compose PostgreSQL 时，`docker compose down -v` 会删除 `wechat-ai-pgdata` 数据卷；日常重启只用 `docker compose down` |
