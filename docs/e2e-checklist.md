# E2E 真机验收清单

**前置条件**：已配置 `.env`（含 `DATABASE_URL`、`BOT_TOKEN_SECRET`、`LLM_*`）、完成数据库迁移与种子初始化、至少绑定一个测试微信 Bot。

---

## A. 安装、构建与离线门禁

- [ ] `pnpm install` 成功
- [ ] `pnpm accept` 全部通过（类型检查、单元测试、CF Worker 同步、在线文档同步与结构检查）
- [ ] `pnpm db:migrate` / `pnpm db:seed` / `pnpm diag` 全部通过
- [ ] `GET /health/ready` 返回 `200` 且内容为 `{ "ok": true, "status": "ready" }`

## B. 认证与管理后台

- [ ] 打开 `/app` 支持 LINUX DO OAuth 或本地账号登录；无用户且未配管理员时，首个本地注册免邀请码并自动成为超级管理员
- [ ] 打开 `/admin`，使用管理员会话 Cookie（`wa_session`）正常加载仪表盘，分别展示 **PostgreSQL** 与可选 **Redis 缓存** 健康状态
- [ ] 可见默认人设 `catgirl` / `girlfriend`，支持创建新人设与发布新版本
- [ ] 普通管理员访问 `/admin` 无法操作超管专属接口（节点管理、运行时设置、广播与数据流均返回 `403`）

## C. Bot 绑定与多用户隔离

- [ ] 用户中心扫码添加机器人成功；凭证过期后可通过「重新扫码」恢复且保留历史好友与记忆
- [ ] 微信用户 A 发消息后，后台与用户中心均出现待批准记录
- [ ] 批准 A 后，A 收到默认角色扮演回复；未批准用户按配置收到引导或被忽略
- [ ] 用户 B 同时发消息，会话历史与长期记忆与 A 完全隔离
- [ ] 切换 A 的分配人设后回复风格即时变化；发送 `/角色 xxx` 收到仅后台分配提示

## D. 长期记忆与多 Bot

- [ ] A 陈述偏好（如「我叫小明」）多轮后写入长期记忆，服务重启后仍然存在
- [ ] 删除单条记忆或重置记忆后列表即时更新
- [ ] 绑定第二个 Bot 后，两个 Bot 的好友与记忆互不干扰

## E. 限流与输入状态

- [ ] 短时间连续发消息触发限流提示
- [ ] 收到消息后微信显示「对方正在输入中」，回复送达、限流、拒绝或异常退出后指示器均及时消失
- [ ] 多气泡回复期间气泡之间保持输入状态；票据按用户缓存复用

## F. 入站媒体（语音与图片）

- [ ] `VOICE_TRANSCRIPT_ENABLED=true`（默认）时，带转写语音按文本正常对话；设为 `false` 后提示打字且不消耗模型
- [ ] `VISION_ENABLED=false`（默认）时，发送图片直接提示不支持且不调用任何模型
- [ ] `VISION_ENABLED=true` 且配置 `VISION_MODEL` 后，支持 `caption` 模式描述图片并在后续追问中保留 `[图片]` 上下文
- [ ] 超出 `VISION_MAX_IMAGES` 或 `INBOUND_MEDIA_MAX_BYTES` 的附件优雅降级，不拖垮回复

## G. 安全基线

- [ ] 未登录访问受保护 `/api/v1/*` 接口返回 `401`
- [ ] 生产环境缺失 `BOT_TOKEN_SECRET` 时拒绝保存明文 Bot 凭证；`bot_credentials` 表中均为 `v2` AAD 密文
- [ ] 会话仅保存 SHA-256 哈希，不暴露明文 token
- [ ] 未配置匹配 `ORIGIN_PROXY_SECRET` 时，伪造 `CF-Connecting-IP` / `X-Forwarded-For` 无法绕过源站限流
- [ ] 浏览器访问 `/`、`/app`、`/docs`、`/admin`、`/chatflow` 均无 CSP 报错，无外部 CDN 请求
- [ ] 审计日志与错误响应不泄露 API Key、数据库密码或内部源站地址

## H. P2P 用户互聊（`@用户名`）

- [ ] 双方均在用户中心生成绑定码并在微信执行 `/绑定 CODE`，`/我的身份` 显示正确用户名
- [ ] 双方均曾向机器人发送消息（存在 `context_token`）后，A 发送整条 `@B用户名` 可触发请求
- [ ] B 回复 `/同意` 后消息双向中继且带 `[用户名]` 前缀，`/断开` 后恢复 AI 对话
- [ ] 拉黑、取消请求与非整条消息包含 `@user` 的边界行为正确

## I. AI 工具网关（自定义模型与联网搜索）

前置：已启动 `huggingface/wechat-ai-tools`，并配置 `TOOLS_BASE_URL`、`TOOLS_API_KEY`、`LLM_PROVIDER_SECRET`。

- [ ] `/app → 我的模型` 可增删改及启停连接，列表仅显示掩码 Key
- [ ] 使用自定义模型对话时，主站仅向 `TOOLS_BASE_URL` 发起请求，不直连用户 `base_url`
- [ ] 开启联网搜索（含 `SEARCH_PROVIDER=parallel` 免密钥 MCP 模式）后正确触发 `/v1/web-search`
- [ ] Fork 他人人设时不会复制 `llmProviderId`

## J. Chatflow 可视化编排

- [ ] 人设切换至 `chatflow` 模式并打开 `/chatflow?persona=<id>`，支持拖拽、连线、50 步撤销 / 重做并保存
- [ ] 非本人人设为只读态，无法覆盖保存
- [ ] 网页试聊 `chatflow` 人设强制使用平台模型上游，不消耗作者额度
- [ ] `http` 节点请求未授权域名、内网 IP 或云元数据域名时被拦截（`http_blocked`）
- [ ] `chatflow` 人设不触发空闲主动联系（跳过原因为 `chatflow_no_proactive`）
- [ ] 缺少 `answer`、存在多个 `start` 或超出 `CHATFLOW_MAX_NODES` 时保存接口返回 `400`

---

关键项（A–G）全部通过后即可视为达到生产发布基线；H、I、J 按部署时启用的可选模块执行对应检查。
