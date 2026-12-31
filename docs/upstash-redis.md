# 文档已迁移

本文档已合并并迁移至 **[`docs/storage.md`](./storage.md)**。

重要说明：

1. 自 `v0.13.0` 起，WeChat-AI 的主持久化存储已迁移至 **PostgreSQL**（支持任意自建或云托管 PostgreSQL 14+）。
2. **Redis 现已完全可选**：单机部署可不配置 `REDIS_URL`（自动使用内存模式）。
3. **不限于 Upstash**：本项目底层使用标准 `ioredis` + Redis 协议（`redis://` / `rediss://`），兼容任意 Redis/Valkey 协议服务（Docker/自建 Redis、Valkey、Dragonfly、Redis Cloud、AWS ElastiCache、阿里云/腾讯云 Redis 等）。Upstash 只是可选的云托管 TLS 示例之一（若使用 Upstash，请填 `rediss://` 协议地址，而非 `https://` REST URL）。

请前往 [`docs/storage.md`](./storage.md) 查看完整配置、调优参数与迁移说明。
