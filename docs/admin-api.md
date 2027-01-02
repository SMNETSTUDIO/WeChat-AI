# REST API 参考

- **默认基址**：`http://127.0.0.1:8787`
- **认证方式**：`HttpOnly` Cookie 会话（`wa_session`），前端请求需携带 `credentials: include`
- **托管页面**：`/`（落地页）、`/app`（用户中心）、`/docs`（用户文档）、`/admin`（管理后台）、`/chatflow`（流程图编辑器）、`/og.jpg`（分享图）

---

## 1. 公开探活与静态资源

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/health` | 轻量进程存活探针（`no-store`） |
| `GET` | `/health/ready` | 就绪探针，检查 PostgreSQL 连通性与必需工具网关，返回 `{ ok, status }` |
| `GET` | `/cdn/s/:id?v={content_hash}` | 公开表情包 CDN（无需登录；仅限 `public` + `approved` + `enabled`；`immutable` 长缓存） |

---

## 2. 认证

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/v1/auth/config` | 返回 `{ oauthEnabled, provider, localAuthEnabled, inviteRequiredForLocal, bootstrapAvailable, passwordMinLength }`；`bootstrapAvailable=true` 表示库内尚无用户且未配管理员，首个本地注册可免邀请码 |
| `GET` | `/api/v1/auth/login` | 跳转 LINUX DO OAuth 授权（含 PKCE / CSRF） |
| `GET` | `/api/v1/auth/callback` | OAuth 回调（新 OAuth 用户无需邀请码） |
| `POST` | `/api/v1/auth/register` | 本地注册：`{ inviteCode, username, password, name? }` |
| `POST` | `/api/v1/auth/password-login` | 本地用户名密码登录：`{ username, password }` |
| `GET` | `/api/v1/auth/invite/:code` | 预检一次性邀请码（不消费） |
| `POST` | `/api/v1/auth/logout` | 退出并撤销会话 |
| `GET` | `/api/v1/auth/me` | 获取当前用户信息（含 `authProvider`、`isSuperAdmin`，不含密码哈希） |

---

## 3. 邀请与用户中心

### 邀请码

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/v1/me/invites` | 待使用列表、当前配额与邀请链接（`{PUBLIC_BASE_URL}/app?invite={CODE}`） |
| `POST` | `/api/v1/me/invites` | 生成一次性邀请码（受滑动窗口限流约束） |
| `DELETE` | `/api/v1/me/invites/:code` | 撤销未使用邀请码 |

### 机器人、好友、人设与记忆

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/v1/me/bots` | 获取当前用户的机器人列表 |
| `POST` | `/api/v1/me/bots/login/start` | 启动扫码添加机器人（创建新 `botId`） |
| `POST` | `/api/v1/me/bots/:botId/relogin/start` | 重新扫码绑定（仅更新凭证，保留好友、记忆与人设分配） |
| `GET` | `/api/v1/me/bots/login/:sessionId` | 查询扫码状态 |
| `DELETE` | `/api/v1/me/bots/:botId` | 删除本人机器人及其加密凭证 |
| `GET` | `/api/v1/me/peers` | 私聊用户列表 |
| `POST` | `/api/v1/me/peers/approve` | 批准私聊用户 |
| `PUT` | `/api/v1/me/assignments` | 为好友分配人设（人设须已加入用户库） |
| `GET` | `/api/v1/me/personas` | 我的收藏库与本人创建的人设 |
| `POST` | `/api/v1/me/personas/:id/add` | 添加人设到我的库 |
| `DELETE` | `/api/v1/me/personas/:id` | 从我的库移除 |
| `GET` | `/api/v1/me/memories?botAccountId=&peerId=&personaId?` | 查看长期记忆；省略 `personaId` 时返回 `{ total, groups }` |
| `POST` | `/api/v1/me/memories/reset` | `{ botAccountId, peerId, personaId? }` 清空记忆 |
| `DELETE` | `/api/v1/me/memories` | `{ botAccountId, peerId, personaId, memoryId }` 删除单条记忆 |

### P2P 互聊绑定与黑名单

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/v1/me/wechat-bind` | 查询账号 ↔ 微信绑定状态（`reachable` 指示是否存在 `context_token`） |
| `POST` | `/api/v1/me/wechat-bind/code` | 生成 6 位绑定码（微信发送 `/绑定 CODE`） |
| `DELETE` | `/api/v1/me/wechat-bind` | 解除绑定并终止相关会话 |
| `GET` | `/api/v1/me/blocks` | 查看黑名单 |
| `POST` | `/api/v1/me/blocks` | `{ username }` 或 `{ userId }` 拉黑用户 |
| `DELETE` | `/api/v1/me/blocks/:userId` | 取消拉黑 |

---

## 4. 人设广场、表情包广场与网页试聊

### 人设与表情包

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/v1/square/personas?q=&page=&limit=&sort=heat\|use\|recent\|name` | 检索公开人设（默认按 `heat` 排序） |
| `GET` | `/api/v1/square/personas/:id` | 获取人设详情（含 `systemPrompt`） |
| `POST` | `/api/v1/square/personas` | 发布人设（`public` / `private`） |
| `POST` | `/api/v1/square/personas/:id/fork` | Fork 为本人私有草稿（受 `PERSONA_FORK_ENABLED` 控制，不复制 `llmProviderId`） |
| `PUT` | `/api/v1/square/personas/:id` | 作者更新人设 |
| `DELETE` | `/api/v1/square/personas/:id` | 作者软删除 |
| `GET` | `/api/v1/square/personas/:id/graph` | 获取 Chatflow 流程图 |
| `PUT` | `/api/v1/square/personas/:id/graph` | 校验并保存流程图（同时切换为 `chatflow` 模式） |
| `GET` | `/api/v1/square/stickers?q=&page=&limit=&sort=use\|recent\|name` | 检索已审核公开表情包 |
| `GET` | `/api/v1/square/stickers/:id` | 获取表情详情（公开已审返回 `/cdn/s/...`） |
| `GET` | `/api/v1/square/stickers/:id/image` | 鉴权预览图片（私有 / 待审 / 作者预览） |
| `POST` | `/api/v1/square/stickers` | 投稿表情（`public` 进入待审队列，`private` 仅作者可用） |
| `PUT` | `/api/v1/square/stickers/:id` | 作者更新（公开表情改动后重新待审） |
| `DELETE` | `/api/v1/square/stickers/:id` | 作者软删除 |
| `GET` | `/api/v1/me/stickers` | 我的表情库与自建表情 |
| `POST` | `/api/v1/me/stickers/:id/add` | 加入表情库 |
| `DELETE` | `/api/v1/me/stickers/:id` | 从库移除 |

热度公式：`heatScore = use_count * 2 + assign_count * 5 + fork_count * 3`。

### 网页试聊

无需连接微信即可在 `/app` 内体验人设，消耗计入当前用户 Token 用量；会话持久化于 PostgreSQL `try_chat_sessions`。Chatflow 人设在试聊时强制走平台模型上游，不消耗作者自定义 API 额度。

| Method | Path | 说明 |
| :--- | :--- | :--- |
| `POST` | `/api/v1/try-chat/sessions` | `{ personaId, botName? }` 创建试聊会话 |
| `POST` | `/api/v1/try-chat/sessions/:sessionId/messages` | `{ text }` 发送消息并获取回复气泡 |
| `DELETE` | `/api/v1/try-chat/sessions/:sessionId` | 结束并清理会话 |

---

## 5. 管理后台 API

标注 **仅超管** 的端点要求 `is_super_admin = true`（系统中仍为管理员且 `created_at` 最早的首位管理员）；普通管理员访问将返回 `403 super_admin_required`。

### 仪表盘、系统与用量

| Method | Path | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/admin/dashboard` | 管理员 | 总览指标、今日 Token、全舰队 `workerStats`、节点摘要及 PostgreSQL / Redis 健康状态 |
| `GET` | `/api/v1/admin/system` | 管理员 | 系统诊断信息与全舰队状态摘要 |
| `POST` | `/api/v1/admin/system/seed-personas` | 管理员 | 幂等补种官方默认人设 |
| `GET` | `/api/v1/admin/usage?day=` / `?days=7` | 管理员 | 按日或近 N 日 Token 用量统计 |
| `GET` | `/api/v1/admin/audit?limit=` | 管理员 | 脱敏审计日志 |
| `GET` | `/api/v1/admin/stream/recent?limit=&types=&full=` | **仅超管** | 实时活动数据流回放（`message,redis,worker,llm`） |
| `GET` | `/api/v1/admin/stream?types=&full=&heartbeat=` | **仅超管** | SSE 实时数据流（`text/event-stream`） |

### 用户、机器人、好友与记忆

| Method | Path | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/admin/users` | 管理员 | 用户列表（含 `botCount`、`isBanned`、`authProvider`、`isSuperAdmin`） |
| `GET` | `/api/v1/admin/users/:id` | 管理员 | 用户详情与名下机器人 |
| `PATCH` | `/api/v1/admin/users/:id` | **仅超管** | `{ isAdmin }` 授予 / 撤销管理员（不可撤销超管、自身或最后一位管理员） |
| `POST` | `/api/v1/admin/users/:id/ban` | 管理员 | `{ reason?, cascadeBots? }` 封禁并踢出会话（不可封禁超管） |
| `POST` | `/api/v1/admin/users/:id/unban` | 管理员 | 解封用户（不自动重启已停用 Bot） |
| `DELETE` | `/api/v1/admin/users/:id?confirm=username` | 管理员 | 删除用户及级联数据（不可删除超管） |
| `GET` | `/api/v1/admin/bots` | 管理员 | 全部机器人列表 |
| `GET` | `/api/v1/admin/bots/:botId` | 管理员 | 机器人详情与好友列表 |
| `PATCH` | `/api/v1/admin/bots/:botId` | 管理员 | 改名或切换 `{ status: "active" \| "inactive" }` |
| `POST` | `/api/v1/admin/bots/:botId/stop-worker` | **仅超管** | 暂停该 Bot 的 Worker 轮询 |
| `POST` | `/api/v1/admin/bots/:botId/start-worker` | **仅超管** | 恢复该 Bot 的 Worker 轮询 |
| `DELETE` | `/api/v1/admin/bots/:botId` | 管理员 | 删除机器人 |
| `GET` | `/api/v1/admin/bots/:botId/send-targets` | **仅超管** | 获取可广播好友列表及 `hasContextToken` 标识 |
| `GET` | `/api/v1/admin/peers?status=unapproved\|approved\|all` | 管理员 | 全站私聊用户列表 |
| `POST` | `/api/v1/admin/peers/approve` | 管理员 | `{ botAccountId, peerId }` 批准单个好友 |
| `POST` | `/api/v1/admin/peers/approve-all` | 管理员 | 批量批准全部待审好友 |
| `GET` | `/api/v1/admin/memories?botAccountId=&peerId=` | 管理员 | 查询指定好友长期记忆 |
| `DELETE` | `/api/v1/admin/memories` | 管理员 | 删除单条长期记忆 |
| `POST` | `/api/v1/admin/memories/reset` | 管理员 | 清空长期记忆 |
| `POST` | `/api/v1/admin/messages/clear` | 管理员 | 清除短期对话历史（保留长期记忆） |

### 人设与表情包管理

| Method | Path | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/admin/personas?q=&includeDisabled=1` | 管理员 | 人设列表 |
| `GET` | `/api/v1/admin/personas/:id` | 管理员 | 人设详情 |
| `POST` | `/api/v1/admin/personas` | 管理员 | 创建官方人设 |
| `PUT` | `/api/v1/admin/personas/:id` | 管理员 | 更新人设元信息或 Prompt |
| `POST` | `/api/v1/admin/personas/:id/publish` | 管理员 | 发布新版本 Prompt |
| `POST` | `/api/v1/admin/personas/:id/takedown` | 管理员 | 下架非官方人设 |
| `POST` | `/api/v1/admin/personas/:id/restore` | 管理员 | 恢复已下架人设 |
| `POST` | `/api/v1/admin/personas/:id/set-default` | 管理员 | 设为默认人设 |
| `GET` | `/api/v1/admin/stickers?q=&enabled=&status=pending` | 管理员 | 表情包列表与待审核队列 |
| `GET` | `/api/v1/admin/stickers/:id` | 管理员 | 表情详情 |
| `GET` | `/api/v1/admin/stickers/:id/image` | 管理员 | 预览原图（鉴权） |
| `POST` | `/api/v1/admin/stickers` | 管理员 | 上传表情包 |
| `PUT` | `/api/v1/admin/stickers/:id` | 管理员 | 更新元信息或替换图片 |
| `DELETE` | `/api/v1/admin/stickers/:id` | 管理员 | 删除表情包 |
| `POST` | `/api/v1/admin/stickers/:id/approve` | 管理员 | 审核通过并进入广场与公开 CDN |
| `POST` | `/api/v1/admin/stickers/:id/reject` | 管理员 | 驳回公开投稿 |
| `POST` | `/api/v1/admin/stickers/:id/takedown` | 管理员 | 下架公开表情包 |
| `POST` | `/api/v1/admin/stickers/:id/restore` | 管理员 | 恢复已下架表情包 |

### 广播、设置、节点权重与 OTA

| Method | Path | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/admin/broadcast` | **仅超管** | 创建纯文本广播任务；传 `preview: true` 仅预估可送达人数 |
| `GET` | `/api/v1/admin/broadcast?limit=` | **仅超管** | 最近广播任务列表 |
| `GET` | `/api/v1/admin/broadcast/:id` | **仅超管** | 任务详情与进度 |
| `POST` | `/api/v1/admin/broadcast/:id/cancel` | **仅超管** | 取消未发送完成的任务 |
| `GET` | `/api/v1/admin/settings/invites` | 管理员 | 获取邀请配额策略 |
| `PATCH` | `/api/v1/admin/settings/invites` | 管理员 | 更新邀请策略 |
| `GET` / `PATCH` | `/api/v1/admin/settings/runtime` | **仅超管** | 读取 / 局部覆盖运行时设置（详见 [`docs/runtime-settings.md`](./runtime-settings.md)） |
| `POST` | `/api/v1/admin/settings/runtime/reset` | **仅超管** | 重置全部运行时覆盖并恢复 `.env` 默认值 |
| `GET` | `/api/v1/admin/nodes` | **仅超管** | 获取注册节点心跳、租约、封锁与权重详情（不含源站公网 URL） |
| `POST` | `/api/v1/admin/nodes/:workerId/force-offline` | **仅超管** | 强制下线节点；请求体须含 **`{ confirm: "<workerId>", reason? }`** |
| `POST` | `/api/v1/admin/nodes/:workerId/clear-fence` | **仅超管** | 解除节点封锁使其重新参与调度 |
| `POST` | `/api/v1/admin/nodes/:workerId/weight` | **仅超管** | 设置相对负载权重 `{ weight: 0..500 }`（`0` 表示腾空不认领） |
| `DELETE` | `/api/v1/admin/nodes/:workerId/weight` | **仅超管** | 恢复默认权重（`100%`） |
| `POST` | `/api/v1/admin/nodes/weights/prune` | **仅超管** | 立即清理无心跳且未封锁节点的失效权重记录 |
| `POST` | `/api/v1/admin/workers/restart-all` | **仅超管** | 批量恢复全部可轮询 Bot |
| `POST` | `/api/v1/admin/workers/stop-all` | **仅超管** | 批量暂停全部 Bot 轮询 |
| `GET` | `/api/v1/admin/releases/current` | **仅超管** | 获取当前发布通道版本 |
| `GET` | `/api/v1/admin/releases` | **仅超管** | 获取历史版本列表 |
| `POST` | `/api/v1/admin/releases` | **仅超管** | 上传或发布 OTA 包（`mode = blob \| publish \| pack`） |
| `POST` | `/api/v1/admin/releases/current` | **仅超管** | `{ version }` 切换当前通道版本 |
| `POST` | `/api/v1/admin/nodes/:workerId/update` | **仅超管** | 向目标节点下发 OTA 更新；请求体须含 **`{ confirm: "<workerId>", version?, force? }`** |
| `POST` | `/api/v1/admin/nodes/update-outdated` | **仅超管** | 批量更新落后在线节点 |
| `GET` | `/api/v1/admin/nodes/:workerId/update-status` | **仅超管** | 查询单节点 OTA 执行进度 |

---

## 6. 关键语义说明

### 节点负载权重（PostgreSQL `worker_weights`）

- 权重为相对比例（范围 `0–500`，默认 `100`）；`0%` 表示腾空节点（保持 HTTP 服务在线但释放并停止认领 Bot 租约）。
- 权重受单节点容量上限 `MAX_BOTS_PER_WORKER` 约束。
- 离线且超过宽限期 `WORKER_WEIGHT_TTL_SEC`（默认 `3600s`）的未封锁节点记录会自动回收；如需长期保持权重，请为各节点固定 `WORKER_ID`。

### 表情包安全与存储

- 元数据与图片字节统一存储在 PostgreSQL（`stickers` / `sticker_blobs`，可选 Redis L2 缓存）。
- 上传接口执行 magic/MIME 校验、禁 SVG 与脚本 / polyglot 尾部特征检测。
- 公开审核通过的表情通过 `/cdn/s/:id?v={content_hash}` 分发；更换图片自动变更 `content_hash`。
