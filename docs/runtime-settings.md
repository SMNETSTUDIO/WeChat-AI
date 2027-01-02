# 运行时配置（管理面板）

超级管理员可在 `/admin → 设置` 中在线修改大多数运行参数，无需编辑 `.env` 或逐台重启节点。

---

## 1. 优先级与传播机制

```text
.env 环境变量（进程启动时读取）           ← 默认值
        ↓ 被覆盖
PostgreSQL system_settings（wa:settings:runtime） ← 管理面板写入
        ↓
进程内生效配置（cfg 引用对象）
```

- PostgreSQL 中未记录的项自动沿用 `.env` 默认值。
- 将某项恢复为 `.env` 默认值时，该覆盖键会被删除；之后修改 `.env` 即可重新生效。
- 「全部恢复默认」会清空整份覆盖文档。
- 每个节点每 **5 秒** 刷新一次覆盖文档（结合可选 Redis L2 缓存失效），因此更改在**本节点立即生效**，在集群其他节点最多 **5 秒** 后收敛。

---

## 2. 仅限环境变量的配置（`env-only`）

与引导启动、数据库 / 缓存连接、核心密钥或安全边界相关的配置保持 `env-only`，不可通过 Web 面板修改。完整清单由 `apps/api/src/runtime-config.test.ts` 自动化守卫校验：

| 变量 | 分类与原因 |
| :--- | :--- |
| `DATABASE_URL` | 存储引导：覆盖配置本身持久化在 PostgreSQL 中 |
| `REDIS_URL` | 启动初始化的可选缓存与多节点协调层 |
| `WECHAT_AI_HOST` / `WECHAT_AI_PORT` | HTTP 服务监听地址在 `listen()` 时固定 |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | 平台主模型连接与凭证 |
| `VISION_BASE_URL` / `VISION_API_KEY` | 平台入站识图端点凭证（与平台 LLM 同信任级） |
| `BOT_TOKEN_SECRET` | `bot_credentials` 加密主密钥（轮换需配合数据迁移） |
| `LLM_PROVIDER_SECRET` | 用户自定义模型 API Key 加密密钥（变更会导致既有密文无法解密） |
| `WECHAT_AI_TOKEN` / `LINUXDO_ADMIN_IDS` | 权限根配置，避免面板误操作导致管理员失锁 |
| `ORIGIN_PROXY_SECRET` / `TRUST_PROXY_HEADERS` | 须与 Cloudflare Worker 边缘密钥字节级一致 |
| `SESSION_COOKIE_NAME` / `COOKIE_SECURE` | 变更会使全部在线会话立即失效 |
| `PUBLIC_BASE_URL` / `CORS_ORIGINS` | 站点自身域名与跨域安全白名单 |
| `OTA_ENABLED` / `OTA_ALLOW_INSTALL` / `OTA_STAGING_DIR` / `OTA_SIGNING_PUBKEY` | OTA 安全开关、暂存目录与 Ed25519 验签公钥 |

> 其余运行时参数（含 `TOOLS_BASE_URL` 与 `TOOLS_API_KEY`）均可在面板中维护。

---

## 3. 需重启生效的参数

大多数参数热更新后立即生效；以下 4 项写入覆盖后会标记「需重启」提示：

| 变量 | 原因 |
| :--- | :--- |
| `WORKER_ENABLED` | Worker 循环仅在进程启动阶段拉起一次 |
| `REPLY_CONCURRENCY` | 消费者并发池在启动时固定大小 |
| `LOG_LEVEL` | Fastify logger 在实例创建时固化级别 |
| `STICKER_MAX_BYTES` | 上传路由的 `bodyLimit` 在路由注册时固定 |

---

## 4. 热生效实现概览

- `cfg` 对象按引用传递给路由与各核心服务，路由侧按请求读取最新值。
- `runtime-config-apply.ts` 将变更显式推送给在构造时持有选项快照的服务（`ChatService`、`TryChatService`、`BotWorkerManager`、`ActivityBus`、`ProactiveScheduler`）。
- 搜索客户端按 tools 配置指纹惰性重建；`leaseRenewSec` 变更时自动重载续约定时器；`ProactiveScheduler` 在 `false → true` 时重新进入启动流程。

---

## 5. 管理 API 与密钥约定

全部运行时设置接口（含只读 `GET`）仅限**超级管理员**访问（普通管理员返回 `403 super_admin_required`）：

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/v1/admin/settings/runtime` | 获取分组配置、当前值、env 默认值、覆盖状态、重启标识与交叉校验警告 |
| `PATCH` | `/api/v1/admin/settings/runtime` | 局部更新：`{ patch: { key: value }, reset: [key] }` |
| `POST` | `/api/v1/admin/settings/runtime/reset` | 删除全部覆盖文档，恢复 `.env` 默认配置 |

写操作均写入审计日志（`runtime_settings_updated` / `runtime_settings_reset`）。

### 密钥字段（`type: "secret"`）协议

- `GET` 仅返回掩码 `••••••••`，绝不回传明文。
- `PATCH` 传入空字符串表示**保持不变**。
- `PATCH` 传入 `-` 表示**清空**。
- 原样回传掩码字符串会被忽略。

---

## 6. 交叉校验、失败保护与并发写

- **交叉校验警告**：保存时检测并返回非阻塞提示（如租约 TTL ≤ 续约间隔、延迟上下限倒挂、`memoryFullInjectMax < memoryTopK`、启用联网但未配工具网关等）。
- **枚举闭集校验**：带有 `options` 集合的项（如 `LOG_LEVEL`）会拒绝未知取值，防止非法配置导致重启循环。
- **读取失败保护**：轮询读取 PostgreSQL 失败时保持上一份已知有效配置；写路径（`PATCH`）读取失败时直接返回 `503`，避免误覆盖既有配置；「全部恢复默认」仍允许执行作为异常恢复手段。
- **并发写保护**：写路径通过短锁 `wa:settings:runtime:lock`（`SET NX EX 5`，最多重试 5 次 × `120ms`）降低多超管同时保存时的覆盖窗口。
- **多节点收敛注意**：调整 `MAX_BOTS_PER_WORKER`、`LEASE_TTL_SEC`、`REBALANCE_SLACK` 等集群共享参数时建议避开业务高峰，5 秒同步窗口内可能触发一次额外的租约再平衡。
