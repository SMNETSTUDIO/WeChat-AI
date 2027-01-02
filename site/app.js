(function () {
  "use strict";

  const CONTACT_EMAIL = "smnetstudio@duck.com";

  const I18N = {
    zh: {
      pageTitle: "WeChat-AI — 自托管微信角色扮演对话平台",
      ecoTag: "v0.13.1 · 自托管",
      navFeatures: "核心能力",
      navArch: "架构与存储",
      navDeploy: "快速部署",
      navDocs: "文档",
      navContact: "合作与社区",
      heroEyebrow: "WeChat-AI · v0.13.1 · Self-Hosted",
      heroTitleMain: "自托管微信角色扮演平台。",
      heroTitleSub: "直连 iLink，持久可控。",
      heroLead:
        "直连腾讯 iLink，数据默认持久化至 PostgreSQL，Redis 完全可选且不限任何云厂商。集扫码绑定、人设与表情包广场、长期记忆、Chatflow 编排、隔离式 AI 工具网关与多节点舰队于一体。",
      heroCtaDeploy: "立即部署",
      heroCtaGithub: "GitHub 仓库",
      heroReleaseLink: "v0.13.1 更新日志",
      heroTgLink: "Telegram 群组",
      simTabRoleplay: "角色扮演",
      simTabSticker: "表情包回图",
      simTabSearch: "联网与编排",
      simReplay: "重播",
      pillar1Title: "iLink 直连",
      pillar1Desc: "直连腾讯 ClawBot / iLink 协议，无需第三方协议壳",
      pillar2Title: "PostgreSQL 主存储",
      pillar2Desc: "Redis 完全可选，不限云厂商，单机零 Redis 即可运行",
      pillar3Title: "四端一体控制台",
      pillar3Desc: "内置 /app 用户中心、/admin 后台、/chatflow 与 /docs",
      pillar4Title: "多节点弹性舰队",
      pillar4Desc: "CF Worker 负载均衡、租约自动再平衡与差量 OTA 更新",
      featKicker: "Capabilities",
      featTitleMain: "从扫码接入到多节点运维。",
      featTitleSub: "一条链路打通。",
      featLead: "为个人与团队自托管设计，兼顾对话拟真度、出站安全隔离与长期可维护性。",
      f1Title: "扫码绑定与白名单控制",
      f1Desc:
        "在用户中心微信扫码添加机器人，支持多账号独立管理；凭证过期可「重新扫码」并保留历史记忆与好友分配，默认白名单模式防止滥用。",
      f2Title: "人设广场与长期记忆",
      f2Desc:
        "浏览、发布与 Fork 公开人设，按好友单独分配角色；支持输入状态指示、分多条气泡回复、Top-K 长期记忆检索与可选空闲主动联系。",
      f3Title: "表情包广场与多模态理解",
      f3Desc:
        "支持投稿、审核与 CDN 缓存分发，回复中按 slug 经 iLink 发送图片表情；默认开启微信自带语音转写，可选 caption 模式识图无需视觉模型。",
      f4Title: "Chatflow 可视化编排",
      f4Desc:
        "内置 /chatflow 图形编辑器，支持 prompt / chatflow 双模式人设；内置 SSRF 防护的 HTTP 节点与搜索节点，自由扩展对话工作流。",
      f5Title: "隔离式 AI 工具网关",
      f5Desc:
        "主站不直连用户自定义 API，统一经 huggingface/wechat-ai-tools 独立出站；联网搜索支持 DuckDuckGo、SearXNG、Tavily 与免密钥 Parallel Search MCP。",
      f6Title: "P2P 互聊与舰队运维",
      f6Desc:
        "绑定 LINUX DO 后支持微信内 @用户名 零 LLM 双向中继；/admin 提供全站 Token 统计、运行时热配置、广播推送、节点权重与差量 OTA。",
      archKicker: "Architecture & Storage",
      archTitleMain: "双层存储。",
      archTitleSub: "不绑定任何云厂商。",
      archLead: "单机用 PostgreSQL 即可开箱运行；业务扩容时随时挂接任意自建或云托管 Redis / Valkey 兼容实例。",
      archSingleBtn: "单机极简 · 零 Redis",
      archFleetBtn: "多节点高可用舰队",
      archSingleNote:
        "未配置 REDIS_URL 时进程自动切换为内置内存协调模式（MemoryRedis），无需额外安装或购买任何 Redis 服务。",
      archFleetNote:
        "多节点共享同一个 PostgreSQL 与 Redis（支持 Docker、自建、Valkey、Dragonfly、云托管等任意 Redis 协议服务），源站 IP 仅存于 CF Worker ORIGINS。",
      thComponent: "组件",
      thReq: "要求",
      thRole: "职责与数据范围",
      thProviders: "兼容平台（不限厂商）",
      reqRequired: "必填",
      reqOptional: "可选",
      pgRole:
        "唯一主持久化存储：用户、会话、加密 bot_credentials、人设、消息/记忆、表情包 BYTEA、system_settings、worker_weights 与 OTA 包",
      pgProviders: "Docker Compose 内置（postgres:17-alpine）、自建 PG、Neon、Supabase、AWS RDS、阿里云 / 腾讯云 RDS 等",
      redisRole:
        "fail-open L2 缓存、多节点 Poll 租约分片、心跳注册与缓存失效通知；不可达时自动降级直连 PostgreSQL",
      redisProviders:
        "标准 ioredis 协议（redis:// / rediss://）：Docker --profile redis、自建 Redis、Valkey、Dragonfly、Redis Cloud、ElastiCache、阿里云 / 腾讯云、Upstash 等",
      toolsRole: "独立外网 AI 与搜索出口：隔离用户自定义 LLM API 与联网搜索流量，主站不直连用户任意 URL",
      toolsProviders:
        "Hugging Face Spaces 或自托管 Docker；搜索支持 DuckDuckGo（默认）、SearXNG、Tavily、Parallel Search MCP（免密钥）",
      deployKicker: "Quick Deploy",
      deployTitleMain: "几分钟内启动实例。",
      deployTitleSub: "随时横向扩展。",
      deployLead: "默认自带 PostgreSQL 服务与健康检查，也支持叠加可选 Redis Profile、独立工具网关或本地 pnpm 开发。",
      deployTabDocker: "Docker Compose",
      deployTabRedis: "Compose + Redis / Tools",
      deployTabLocal: "本地开发 pnpm",
      deployTabMigrate: "旧版 Redis 迁移",
      copyLabel: "复制",
      copiedLabel: "已复制",
      deployCalloutHtml:
        '日常停止或更新请使用 <code>docker compose down</code>；使用内置 PostgreSQL 时请<strong>勿</strong>执行 <code>docker compose down -v</code>，否则会删除本地数据卷 <code>wechat-ai-pgdata</code>。',
      docsKicker: "Documentation",
      docsTitleMain: "完整工程与运维文档。",
      docsTitleSub: "随源码同步维护。",
      docsLead: "全部文档随源码自动同步至在线文档中心，支持站内搜索、深浅色阅读、目录导航与一键复制命令。",
      docsOpenHub: "打开在线文档中心（共 14 篇）",
      doc1: "PostgreSQL 主存储与可选 Redis（不限平台）配置、调优与排障",
      doc2: "Docker 单机、多节点同构部署、反代示例与 OTA 增量更新",
      doc3: "LINUX DO OAuth 登录接入与纯本地管理员初始化指南",
      doc4: "Chatflow 可视化编排引擎、节点类型与 HTTP 出站安全边界",
      doc5: "主站与 HF Tools 工具网关契约（自定义模型与联网搜索）",
      doc6: "完整 REST API 概览：认证、广场、试聊、管理后台与节点权重",
      doc7: "生产运维手册：主动联系、P2P 互聊、广播、备份与故障排查",
      doc8: "Cloudflare Worker 多源站负载均衡、健康探测与边缘配置",
      contactKicker: "Community & Contact",
      contactTitleMain: "加入开源社区。",
      contactTitleSub: "或联系商务合作。",
      contactLead: "问题反馈与功能建议欢迎前往 GitHub 或社区群交流；广告投放、赞助与合作事宜请直接发送邮件。",
      commTitle: "开源社区与交流",
      commDesc: "查看源码、追踪最新 Release 版本，或与开发者和自托管玩家交流部署经验。",
      commRepo: "GitHub 仓库",
      commReleases: "版本发布",
      commLinuxdo: "LINUX DO 社区",
      commTg: "Telegram 交流群",
      adTitle: "广告合作与赞助",
      adDesc: "欢迎广告投放、项目赞助与生态合作咨询，来信请简要说明合作形式与预期时间。",
      adEmailLabel: "广告投放与商务合作邮箱",
      adMailtoBtn: "发送邮件",
      adCopyBtn: "复制邮箱",
      adCopiedBtn: "已复制邮箱",
      adNote: "提示：本仓库采用 Apache-2.0 with Commons Clause 许可，个人非商业自托管免费使用，禁止未经授权的商业转售。",
      complianceTitle: "合规与许可说明：",
      complianceBody:
        "使用腾讯微信 ClawBot / iLink 能力须遵守相关使用条款；个人 Bot 存在限流与处置风险，默认仅白名单用户可对话。角色扮演内容会经所配置的 LLM API 出站，请自行评估隐私安全。项目采用 Apache-2.0 with Commons Clause 协议，仅限个人及非商业使用，禁止收费托管与商业转卖。",
      footerSub: "自托管微信角色扮演对话服务 · Apache-2.0 with Commons Clause",
      statusOnline: "iLink 在线",
      statusTyping: "对方正在输入…",
    },
    en: {
      pageTitle: "WeChat-AI — Self-Hosted WeChat Roleplay Agents",
      ecoTag: "v0.13.1 · Self-Hosted",
      navFeatures: "Features",
      navArch: "Architecture",
      navDeploy: "Deploy",
      navDocs: "Docs",
      navContact: "Contact",
      heroEyebrow: "WeChat-AI · v0.13.1 · Open Source",
      heroTitleMain: "Self-hosted WeChat roleplay.",
      heroTitleSub: "Direct iLink. Yours to control.",
      heroLead:
        "Connect directly to Tencent iLink with PostgreSQL as the durable primary store and optional provider-agnostic Redis. QR bot binding, persona and sticker hubs, long-term memory, Chatflow orchestration, an isolated AI tools gateway, and multi-node fleet ops — all in one stack.",
      heroCtaDeploy: "Quick Deploy",
      heroCtaGithub: "View on GitHub",
      heroReleaseLink: "v0.13.1 Release Notes",
      heroTgLink: "Telegram Group",
      simTabRoleplay: "Roleplay",
      simTabSticker: "Stickers",
      simTabSearch: "Web Search",
      simReplay: "Replay",
      pillar1Title: "Direct iLink",
      pillar1Desc: "Talks directly to Tencent ClawBot / iLink with no third-party shell",
      pillar2Title: "PostgreSQL First",
      pillar2Desc: "Redis is optional and vendor-neutral; single-node runs with zero Redis",
      pillar3Title: "4-in-1 Console",
      pillar3Desc: "Built-in /app portal, /admin ops, /chatflow editor, and /docs",
      pillar4Title: "Multi-Node Fleet",
      pillar4Desc: "CF Worker load balancing, lease rebalancing, and delta OTA updates",
      featKicker: "Capabilities",
      featTitleMain: "From QR binding to fleet ops.",
      featTitleSub: "One cohesive stack.",
      featLead: "Engineered for personal and team self-hosting with expressive chat pacing, strict egress isolation, and operational clarity.",
      f1Title: "QR Binding & Whitelist",
      f1Desc:
        "Bind multiple WeChat bots via QR scan inside /app. Re-scan expired tokens without losing peers, personas, or memory. Whitelist approval stays on by default.",
      f2Title: "Persona Hub & Memory",
      f2Desc:
        "Browse, publish, and fork public personas per peer. Delivers live typing indicators, multi-bubble replies, Top-K long-term memory retrieval, and optional proactive check-ins.",
      f3Title: "Sticker Hub & Multimodal",
      f3Desc:
        "User submissions with moderation and immutable CDN caching; send image stickers over iLink by slug. WeChat voice STT is on by default, with optional caption-mode image vision.",
      f4Title: "Chatflow Orchestration",
      f4Desc:
        "Visual graph editor at /chatflow supporting prompt and chatflow modes, with SSRF-guarded HTTP nodes and native search nodes.",
      f5Title: "Isolated AI Tools Gateway",
      f5Desc:
        "Custom user LLM keys and web search egress solely through huggingface/wechat-ai-tools. Supports DuckDuckGo, SearXNG, Tavily, and keyless Parallel Search MCP.",
      f6Title: "P2P Relay & Fleet Ops",
      f6Desc:
        "Bind LINUX DO accounts for @username zero-LLM WeChat relay. /admin ships daily token stats, hot runtime settings, broadcasts, node weights, and delta OTA.",
      archKicker: "Architecture & Storage",
      archTitleMain: "Two-tier storage.",
      archTitleSub: "Zero vendor lock-in.",
      archLead: "Start on PostgreSQL alone for single-node simplicity, then attach any self-hosted or managed Redis / Valkey server when scaling out.",
      archSingleBtn: "Single-Node · Zero Redis",
      archFleetBtn: "Multi-Node Fleet",
      archSingleNote:
        "When REDIS_URL is unset, the process automatically runs with in-process MemoryRedis coordination — no Redis installation or cloud account required.",
      archFleetNote:
        "All replicas share one PostgreSQL database and Redis/Valkey instance (Docker, self-hosted, Valkey, Dragonfly, or any managed Redis). Origin IPs live only inside CF Worker ORIGINS.",
      thComponent: "Component",
      thReq: "Requirement",
      thRole: "Responsibility & Data",
      thProviders: "Supported Platforms (No Lock-in)",
      reqRequired: "Required",
      reqOptional: "Optional",
      pgRole:
        "Sole durable source of truth: users, sessions, encrypted bot_credentials, personas, messages/memories, sticker BYTEA, system_settings, worker_weights, and OTA releases",
      pgProviders: "Bundled Compose (postgres:17-alpine), self-hosted PG, Neon, Supabase, AWS RDS, Aliyun / Tencent RDS, etc.",
      redisRole:
        "Fail-open L2 cache, multi-node poll lease sharding, heartbeats, and cache invalidation. Falls back to direct PostgreSQL if unreachable.",
      redisProviders:
        "Standard ioredis protocol (redis:// / rediss://): Compose --profile redis, self-hosted Redis, Valkey, Dragonfly, Redis Cloud, ElastiCache, Aliyun / Tencent, Upstash, etc.",
      toolsRole:
        "Isolated outbound egress for user-supplied LLM APIs and web search so the main API never connects directly to arbitrary user endpoints.",
      toolsProviders:
        "Hugging Face Spaces or self-hosted Docker. Search backends: DuckDuckGo (default), SearXNG, Tavily, Parallel Search MCP (keyless).",
      deployKicker: "Quick Deploy",
      deployTitleMain: "Up and running in minutes.",
      deployTitleSub: "Ready to scale out.",
      deployLead: "Ships with a hardened PostgreSQL service and readiness probe, plus optional Redis and tools gateway profiles or local pnpm development.",
      deployTabDocker: "Docker Compose",
      deployTabRedis: "Compose + Redis / Tools",
      deployTabLocal: "Local Dev (pnpm)",
      deployTabMigrate: "Migrate from Redis",
      copyLabel: "Copy",
      copiedLabel: "Copied",
      deployCalloutHtml:
        'Use <code>docker compose down</code> for routine restarts. <strong>Never</strong> run <code>docker compose down -v</code> with the bundled PostgreSQL service, as it deletes the <code>wechat-ai-pgdata</code> volume.',
      docsKicker: "Documentation",
      docsTitleMain: "Guides & operations docs.",
      docsTitleSub: "Maintained alongside code.",
      docsLead: "Every guide syncs automatically into the built-in online docs hub with live search, light/dark reading modes, section navigation, and copyable commands.",
      docsOpenHub: "Open Docs Hub (14 Guides)",
      doc1: "PostgreSQL primary storage & optional provider-agnostic Redis setup and tuning",
      doc2: "Single-node & multi-node Docker deployment, reverse proxies, and delta OTA",
      doc3: "LINUX DO OAuth integration and local-only administrator bootstrap guide",
      doc4: "Chatflow graph engine, node types, and outbound HTTP SSRF guardrails",
      doc5: "Main API ↔ HF Tools Gateway contract (custom models & web search)",
      doc6: "Full REST API reference: auth, hubs, try-chat, admin ops, and node weights",
      doc7: "Operations runbook: proactive outreach, P2P relay, broadcasts, backups, and troubleshooting",
      doc8: "Cloudflare Worker multi-origin load balancing, health probes, and edge setup",
      contactKicker: "Community & Contact",
      contactTitleMain: "Join the community.",
      contactTitleSub: "Or reach out directly.",
      contactLead: "Open issues or chat with fellow self-hosters on GitHub and Telegram. For advertising, sponsorships, or business inquiries, send us an email directly.",
      commTitle: "Open-Source Community",
      commDesc: "Browse source code, track releases, or discuss deployment tips with the community.",
      commRepo: "GitHub Repository",
      commReleases: "Releases",
      commLinuxdo: "LINUX DO Community",
      commTg: "Telegram Group",
      adTitle: "Advertising & Sponsorship",
      adDesc: "For ad placements, sponsorships, or ecosystem partnerships, include a brief note on format and timeline.",
      adEmailLabel: "Business & Advertising Email",
      adMailtoBtn: "Send Email",
      adCopyBtn: "Copy Email",
      adCopiedBtn: "Email Copied",
      adNote: "Note: Licensed under Apache-2.0 with Commons Clause — free for personal, non-commercial self-hosting; paid hosting and commercial resale are prohibited.",
      complianceTitle: "Compliance & License: ",
      complianceBody:
        "Using Tencent WeChat ClawBot / iLink capabilities requires compliance with applicable terms. Personal bots face rate-limit and takedown risks; whitelist approval is enabled by default. Roleplay content leaves the host via configured LLM APIs. Licensed under Apache-2.0 with Commons Clause (personal & non-commercial use only).",
      footerSub: "Self-hosted WeChat roleplay chatbot service · Apache-2.0 with Commons Clause",
      statusOnline: "iLink Online",
      statusTyping: "Typing…",
    },
  };

  const SIM_SCENARIOS = {
    roleplay: {
      zh: {
        avatar: "橘",
        persona: "小橘 · 傲娇助手",
        footnote: "多条气泡 · 输入状态 · 长期记忆",
        tag: "mode: prompt",
        steps: [
          { from: "user", text: "今天加班好累啊，刚到家" },
          { from: "bot", text: "哼，这么晚才回来，晚饭肯定又没好好吃吧？" },
          { from: "bot", text: "先去洗个热水澡，我记得你上次说胃容易不舒服，别喝冰的了。" },
        ],
      },
      en: {
        avatar: "M",
        persona: "Mikan · Cozy Tsundere",
        footnote: "Multi-bubble · Typing indicator · Memory",
        tag: "mode: prompt",
        steps: [
          { from: "user", text: "Long day of overtime, just got home." },
          { from: "bot", text: "Hmph, this late again? I bet you skipped a proper dinner." },
          { from: "bot", text: "Go take a hot shower first — and skip iced drinks, I remember your stomach gets picky." },
        ],
      },
    },
    sticker: {
      zh: {
        avatar: "茶",
        persona: "茶茶 · 表情包搭子",
        footnote: "表情库按 slug 引用 · iLink CDN 发图",
        tag: "sticker: pat-head",
        steps: [
          { from: "user", text: "上线终于没报错了！" },
          { from: "bot", text: "太棒啦，今晚可以放心早睡了～" },
          { from: "bot", sticker: { label: "摸头鼓励", slug: "slug: pat-head · CDN cached" } },
        ],
      },
      en: {
        avatar: "C",
        persona: "Chacha · Sticker Buddy",
        footnote: "Slug-referenced library · iLink CDN send",
        tag: "sticker: pat-head",
        steps: [
          { from: "user", text: "Deploy went green with zero errors!" },
          { from: "bot", text: "Nice work! You can actually sleep early tonight." },
          { from: "bot", sticker: { label: "Good Job Pat", slug: "slug: pat-head · CDN cached" } },
        ],
      },
    },
    search: {
      zh: {
        avatar: "知",
        persona: "知夏 · Chatflow 助手",
        footnote: "经 HF 工具网关出站 · Parallel MCP 免密搜索",
        tag: "mode: chatflow + search",
        steps: [
          { from: "user", text: "帮我查一下 WeChat-AI v0.13 改了什么存储架构？" },
          {
            from: "bot",
            text: "已通过 tools 网关完成检索：v0.13.0 将主持久化存储迁移至 PostgreSQL，Redis 改为可选的 fail-open L2 缓存，单机不配 REDIS_URL 也能运行。",
            cite: {
              tag: "SEARCH · wechat-ai-tools / Parallel MCP",
              text: "兼容任意自建或云托管 Redis/Valkey 协议服务，不绑定特定平台。",
            },
          },
        ],
      },
      en: {
        avatar: "N",
        persona: "Natsu · Chatflow Agent",
        footnote: "Egress via HF Tools · Keyless Parallel MCP",
        tag: "mode: chatflow + search",
        steps: [
          { from: "user", text: "What changed in WeChat-AI v0.13 storage?" },
          {
            from: "bot",
            text: "Checked via the tools gateway: v0.13.0 moves primary persistence to PostgreSQL and makes Redis an optional fail-open L2 cache — single-node runs without REDIS_URL.",
            cite: {
              tag: "SEARCH · wechat-ai-tools / Parallel MCP",
              text: "Works with any self-hosted or managed Redis/Valkey server — no vendor lock-in.",
            },
          },
        ],
      },
    },
  };

  const ARCH_TOPOLOGIES = {
    single: {
      zh: [
        [
          { tag: "Client", title: "微信用户", sub: "私聊 / 语音 / 表情包", cls: "is-wechat" },
          { tag: "Protocol", title: "腾讯 iLink", sub: "直连长轮询 & 发图", cls: "" },
          { tag: "Single Container", title: "WeChat-AI", sub: "API + Worker + MemoryRedis", cls: "is-primary" },
          { tag: "Primary DB", title: "PostgreSQL 14+", sub: "唯一持久化存储（不限厂商）", cls: "" },
        ],
      ],
      en: [
        [
          { tag: "Client", title: "WeChat User", sub: "Text / Voice / Stickers", cls: "is-wechat" },
          { tag: "Protocol", title: "Tencent iLink", sub: "Direct poll & CDN media", cls: "" },
          { tag: "Single Container", title: "WeChat-AI", sub: "API + Worker + MemoryRedis", cls: "is-primary" },
          { tag: "Primary DB", title: "PostgreSQL 14+", sub: "Durable store (any provider)", cls: "" },
        ],
      ],
    },
    fleet: {
      zh: [
        [
          { tag: "Users / Ops", title: "浏览器 & 微信", sub: "主域名访问 / iLink", cls: "is-wechat" },
          { tag: "Edge LB", title: "CF Worker LB", sub: "轮询分流 · 隐藏源站 IP", cls: "" },
          { tag: "Stateless Replicas", title: "Node-1 … Node-N", sub: "同构镜像 · 租约分片 / OTA", cls: "is-primary" },
        ],
        [
          { tag: "Primary DB", title: "共享 PostgreSQL", sub: "凭证 / 消息 / 人设 / 配置", cls: "" },
          { tag: "Optional Cache", title: "共享 Redis / Valkey", sub: "租约 / 心跳 / L2 缓存失效", cls: "" },
          { tag: "Isolated Egress", title: "wechat-ai-tools", sub: "自定义模型 & 联网搜索", cls: "" },
        ],
      ],
      en: [
        [
          { tag: "Users / Ops", title: "Browser & WeChat", sub: "Main domain / iLink", cls: "is-wechat" },
          { tag: "Edge LB", title: "CF Worker LB", sub: "Round-robin · hides origins", cls: "" },
          { tag: "Stateless Replicas", title: "Node-1 … Node-N", sub: "Same image · leases / OTA", cls: "is-primary" },
        ],
        [
          { tag: "Primary DB", title: "Shared PostgreSQL", sub: "Creds / chats / personas", cls: "" },
          { tag: "Optional Cache", title: "Shared Redis / Valkey", sub: "Leases / heartbeats / L2", cls: "" },
          { tag: "Isolated Egress", title: "wechat-ai-tools", sub: "Custom LLMs & web search", cls: "" },
        ],
      ],
    },
  };

  const DEPLOY_SNIPPETS = {
    docker: {
      label: "Terminal · bash",
      zhDesc: "单机推荐：内置 postgres:17-alpine 服务，无需配置 REDIS_URL，启动后自动执行表迁移与默认人设初始化。",
      enDesc: "Recommended for single-node: ships with postgres:17-alpine, needs no REDIS_URL, and runs migrations + persona seeding automatically.",
      code: `git clone https://github.com/SMNETSTUDIO/WeChat-AI.git
cd WeChat-AI
cp .env.example .env

# Edit .env: DATABASE_URL, POSTGRES_PASSWORD, BOT_TOKEN_SECRET, LLM_API_KEY, LINUXDO_*
docker compose up -d --build
docker compose logs -f wechat-ai`,
    },
    redis: {
      label: "Terminal · bash",
      zhDesc: "叠加可选 Redis 缓存（redis:7-alpine）与隔离式 AI 工具网关（wechat-ai-tools），也可改用任意外部 Redis / Valkey 服务。",
      enDesc: "Enable the optional Redis cache profile (redis:7-alpine) and isolated AI tools gateway, or point REDIS_URL to any external Redis / Valkey server.",
      code: `# Set REDIS_PASSWORD in .env, then start optional local Redis + isolated tools gateway
docker compose --profile redis --profile tools up -d --build

# Or point .env to any Redis/Valkey-compatible instance:
# REDIS_URL=redis://:YOUR_REDIS_PASSWORD@127.0.0.1:6379
# REDIS_URL=rediss://default:YOUR_REDIS_PASSWORD@YOUR_HOST:6379
# TOOLS_BASE_URL=http://wechat-ai-tools:7860`,
    },
    local: {
      label: "Terminal · pnpm",
      zhDesc: "需要 Node.js >= 22、pnpm 与一个可访问的 PostgreSQL 实例（REDIS_URL 留空即可本地运行）。",
      enDesc: "Requires Node.js >= 22, pnpm, and an accessible PostgreSQL database (leave REDIS_URL unset for local memory mode).",
      code: `pnpm install
cp .env.example .env
# Set DATABASE_URL, LLM_API_KEY, LINUXDO_* (REDIS_URL optional)

pnpm db:migrate
pnpm db:seed
pnpm diag
pnpm dev`,
    },
    migrate: {
      label: "Terminal · bash",
      zhDesc: "从 v0.12.0 旧版 Redis 主存储升级？内置脚本使用非阻塞 SCAN 与幂等写入，支持预演与校验。",
      enDesc: "Upgrading from v0.12.0 Redis primary storage? The built-in migrator uses non-blocking SCAN and idempotent upserts with dry-run verification.",
      code: `# 1. Dry-run summary (writes nothing to PG or Redis)
DATABASE_URL=postgresql://... REDIS_URL=redis://... pnpm db:from-redis -- --dry-run

# 2. Migrate and verify row counts
DATABASE_URL=postgresql://... REDIS_URL=redis://... pnpm db:from-redis -- --verify

# 3. Optional cleanup of legacy durable keys after switching over
DATABASE_URL=postgresql://... REDIS_URL=redis://... pnpm db:from-redis -- --verify --purge-legacy-redis`,
    },
  };

  let currentLang = document.documentElement.getAttribute("data-lang") === "en" ? "en" : "zh";
  let currentScenario = "roleplay";
  let currentArch = "single";
  let currentDeploy = "docker";
  let simTimerIds = [];

  const $ = (id) => document.getElementById(id);

  function t(key) {
    return (I18N[currentLang] && I18N[currentLang][key]) || I18N.zh[key] || key;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderCodeHighlighted(raw) {
    return raw
      .split("\n")
      .map((line) => {
        const escaped = escapeHtml(line);
        if (line.trimStart().startsWith("#")) {
          return `<span class="c-comment">${escaped}</span>`;
        }
        return escaped;
      })
      .join("\n");
  }

  function applyTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    const meta = $("themeColor");
    if (meta) meta.setAttribute("content", next === "dark" ? "#000000" : "#fbfbfd");
    try {
      localStorage.setItem("smnet_theme", next);
      localStorage.setItem("wa_site_theme", next);
    } catch (_) {}
  }

  function applyStaticTranslations() {
    document.title = t("pageTitle");
    document.documentElement.lang = currentLang === "en" ? "en" : "zh-CN";
    document.documentElement.setAttribute("data-lang", currentLang);
    const langBtn = $("langToggle");
    if (langBtn) langBtn.textContent = currentLang === "en" ? "中文" : "EN";

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key && I18N[currentLang][key] !== undefined) {
        el.textContent = I18N[currentLang][key];
      }
    });

    const callout = $("deployCallout");
    if (callout) callout.innerHTML = t("deployCalloutHtml");
  }

  function clearSimTimers() {
    while (simTimerIds.length) {
      window.clearTimeout(simTimerIds.pop());
    }
  }

  function createStickerArtSvg() {
    return `<svg width="38" height="38" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <circle cx="24" cy="24" r="19" fill="#2997ff" fill-opacity="0.14" stroke="#0071e3" stroke-width="2.2"/>
      <circle cx="17.5" cy="20.5" r="2.2" fill="#0071e3"/>
      <circle cx="30.5" cy="20.5" r="2.2" fill="#0071e3"/>
      <path d="M16.5 28.5c2 3.2 4.6 4.8 7.5 4.8s5.5-1.6 7.5-4.8" stroke="#0071e3" stroke-width="2.4" stroke-linecap="round"/>
      <path d="M35 8l1.2 3.4L39.6 12.6l-3.4 1.2L35 17.2l-1.2-3.4-3.4-1.2 3.4-1.2L35 8z" fill="#30d158"/>
    </svg>`;
  }

  function appendChatRow(step) {
    const transcript = $("simTranscript");
    if (!transcript) return;

    const row = document.createElement("div");
    row.className = "chat-row " + (step.from === "user" ? "is-user" : "is-bot");

    if (step.from === "bot") {
      const av = document.createElement("div");
      av.className = "msg-avatar bot";
      av.textContent = "AI";
      row.appendChild(av);
    }

    if (step.sticker) {
      const card = document.createElement("div");
      card.className = "sticker-card";
      card.innerHTML = `<div class="sticker-art">${createStickerArtSvg()}</div>
        <div class="sticker-meta">
          <div class="sticker-label">${escapeHtml(step.sticker.label)}</div>
          <div class="sticker-slug">${escapeHtml(step.sticker.slug)}</div>
        </div>`;
      row.appendChild(card);
    } else {
      const bubble = document.createElement("div");
      bubble.className = "msg-bubble " + (step.from === "user" ? "user" : "bot");
      bubble.textContent = step.text;
      if (step.cite) {
        const cite = document.createElement("div");
        cite.className = "cite-box";
        cite.innerHTML = `<span class="cite-tag">${escapeHtml(step.cite.tag)}</span>${escapeHtml(step.cite.text)}`;
        bubble.appendChild(cite);
      }
      row.appendChild(bubble);
    }

    if (step.from === "user") {
      const av = document.createElement("div");
      av.className = "msg-avatar user";
      av.textContent = currentLang === "en" ? "U" : "我";
      row.appendChild(av);
    }

    transcript.appendChild(row);
    transcript.scrollTop = transcript.scrollHeight;
  }

  function appendTypingRow() {
    const transcript = $("simTranscript");
    if (!transcript) return null;
    const row = document.createElement("div");
    row.className = "chat-row is-bot";
    row.innerHTML = `<div class="msg-avatar bot">AI</div>
      <div class="msg-bubble bot"><span class="typing-dots" aria-label="typing"><span></span><span></span><span></span></span></div>`;
    transcript.appendChild(row);
    transcript.scrollTop = transcript.scrollHeight;
    return row;
  }

  function playScenario(name, instant) {
    clearSimTimers();
    currentScenario = SIM_SCENARIOS[name] ? name : "roleplay";
    const data = SIM_SCENARIOS[currentScenario][currentLang];

    document.querySelectorAll(".sim-tab").forEach((btn) => {
      btn.setAttribute("aria-selected", btn.dataset.scenario === currentScenario ? "true" : "false");
    });

    $("simAvatar").textContent = data.avatar;
    $("simPersonaName").textContent = data.persona;
    $("simFootnote").textContent = data.footnote;
    $("simTag").textContent = data.tag;
    $("simStatusText").textContent = t("statusOnline");

    const transcript = $("simTranscript");
    transcript.innerHTML = "";

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (instant || reducedMotion) {
      data.steps.forEach(appendChatRow);
      return;
    }

    let delay = 120;
    data.steps.forEach((step) => {
      if (step.from === "bot") {
        let typingEl = null;
        simTimerIds.push(
          window.setTimeout(() => {
            $("simStatusText").textContent = t("statusTyping");
            typingEl = appendTypingRow();
          }, delay)
        );
        delay += 680;
        simTimerIds.push(
          window.setTimeout(() => {
            if (typingEl && typingEl.parentNode) typingEl.parentNode.removeChild(typingEl);
            appendChatRow(step);
            $("simStatusText").textContent = t("statusOnline");
          }, delay)
        );
        delay += 340;
      } else {
        simTimerIds.push(
          window.setTimeout(() => {
            appendChatRow(step);
          }, delay)
        );
        delay += 420;
      }
    });
  }

  function renderArchitecture(mode) {
    currentArch = mode === "fleet" ? "fleet" : "single";
    $("archSingleBtn").setAttribute("aria-pressed", currentArch === "single" ? "true" : "false");
    $("archFleetBtn").setAttribute("aria-pressed", currentArch === "fleet" ? "true" : "false");

    const rows = ARCH_TOPOLOGIES[currentArch][currentLang];
    const arrowSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`;

    const container = $("archDiagram");
    container.innerHTML = rows
      .map((row) => {
        const items = row
          .map((node, idx) => {
            const box = `<div class="arch-node ${node.cls}">
              <div class="arch-node-tag">${escapeHtml(node.tag)}</div>
              <div class="arch-node-title">${escapeHtml(node.title)}</div>
              <div class="arch-node-sub">${escapeHtml(node.sub)}</div>
            </div>`;
            return idx < row.length - 1 ? `${box}<div class="arch-arrow" aria-hidden="true">${arrowSvg}</div>` : box;
          })
          .join("");
        return `<div class="arch-row">${items}</div>`;
      })
      .join("");

    $("archNoteText").textContent = currentArch === "single" ? t("archSingleNote") : t("archFleetNote");
  }

  function renderDeploy(tab) {
    currentDeploy = DEPLOY_SNIPPETS[tab] ? tab : "docker";
    const info = DEPLOY_SNIPPETS[currentDeploy];
    document.querySelectorAll(".deploy-tab").forEach((btn) => {
      btn.setAttribute("aria-selected", btn.dataset.deploy === currentDeploy ? "true" : "false");
    });
    $("deployDesc").textContent = currentLang === "en" ? info.enDesc : info.zhDesc;
    $("deployFileLabel").textContent = info.label;
    $("deployCode").innerHTML = renderCodeHighlighted(info.code);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  function initScrollChrome() {
    const header = $("site-header");
    const navLinks = Array.from(document.querySelectorAll(".nav-links a[href^='#']"));
    const sections = navLinks
      .map((a) => document.querySelector(a.getAttribute("href")))
      .filter(Boolean);

    const onScroll = () => {
      if (header) header.classList.toggle("is-scrolled", window.scrollY > 40);
      if (!sections.length) return;
      const pivot = window.scrollY + 140;
      let activeId = "";
      sections.forEach((sec) => {
        if (sec.offsetTop <= pivot) activeId = sec.id;
      });
      navLinks.forEach((a) => {
        a.classList.toggle("is-active", a.getAttribute("href") === `#${activeId}`);
      });
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  function bindEvents() {
    $("themeToggle").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      applyTheme(cur === "dark" ? "light" : "dark");
    });

    $("langToggle").addEventListener("click", () => {
      currentLang = currentLang === "en" ? "zh" : "en";
      try {
        localStorage.setItem("smnet_lang", currentLang);
        localStorage.setItem("wa_site_lang", currentLang);
      } catch (_) {}
      applyStaticTranslations();
      renderArchitecture(currentArch);
      renderDeploy(currentDeploy);
      playScenario(currentScenario, true);
    });

    document.querySelectorAll(".sim-tab").forEach((btn) => {
      btn.addEventListener("click", () => playScenario(btn.dataset.scenario, false));
    });

    $("simReplayBtn").addEventListener("click", () => playScenario(currentScenario, false));

    $("archSingleBtn").addEventListener("click", () => renderArchitecture("single"));
    $("archFleetBtn").addEventListener("click", () => renderArchitecture("fleet"));

    document.querySelectorAll(".deploy-tab").forEach((btn) => {
      btn.addEventListener("click", () => renderDeploy(btn.dataset.deploy));
    });

    let deployCopyTimer = null;
    $("deployCopyBtn").addEventListener("click", async () => {
      const snippet = DEPLOY_SNIPPETS[currentDeploy];
      const ok = await copyText(snippet.code);
      if (!ok) return;
      const btn = $("deployCopyBtn");
      const label = btn.querySelector("span");
      btn.classList.add("is-copied");
      if (label) label.textContent = t("copiedLabel");
      window.clearTimeout(deployCopyTimer);
      deployCopyTimer = window.setTimeout(() => {
        btn.classList.remove("is-copied");
        if (label) label.textContent = t("copyLabel");
      }, 1800);
    });

    let emailCopyTimer = null;
    $("copyEmailBtn").addEventListener("click", async () => {
      const ok = await copyText(CONTACT_EMAIL);
      if (!ok) return;
      const btn = $("copyEmailBtn");
      const label = $("copyEmailLabel");
      btn.classList.add("is-copied");
      if (label) label.textContent = t("adCopiedBtn");
      window.clearTimeout(emailCopyTimer);
      emailCopyTimer = window.setTimeout(() => {
        btn.classList.remove("is-copied");
        if (label) label.textContent = t("adCopyBtn");
      }, 2000);
    });

    const siteHeader = $("site-header");
    const mobileBtn = $("mobileMenuBtn");
    const mobileDrawer = $("mobileDrawer");
    const syncDrawerTop = () => {
      if (!siteHeader || !mobileDrawer) return;
      const bottom = Math.max(52, Math.round(siteHeader.getBoundingClientRect().bottom));
      mobileDrawer.style.top = `${bottom}px`;
    };
    const closeDrawer = () => {
      mobileDrawer.classList.remove("open");
      mobileDrawer.setAttribute("aria-hidden", "true");
      mobileBtn.setAttribute("aria-expanded", "false");
    };

    mobileBtn.addEventListener("click", () => {
      const opening = !mobileDrawer.classList.contains("open");
      if (opening) syncDrawerTop();
      mobileDrawer.classList.toggle("open", opening);
      mobileDrawer.setAttribute("aria-hidden", opening ? "false" : "true");
      mobileBtn.setAttribute("aria-expanded", opening ? "true" : "false");
    });

    window.addEventListener("scroll", () => {
      if (mobileDrawer.classList.contains("open")) syncDrawerTop();
    }, { passive: true });

    mobileDrawer.querySelectorAll("a").forEach((a) => {
      a.addEventListener("click", closeDrawer);
    });

    window.addEventListener("resize", () => {
      if (window.innerWidth > 1020) closeDrawer();
      else if (mobileDrawer.classList.contains("open")) syncDrawerTop();
    });
  }

  function initReveal() {
    const nodes = document.querySelectorAll(".reveal");
    if (!("IntersectionObserver" in window)) {
      nodes.forEach((n) => n.classList.add("is-visible"));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -24px 0px" }
    );
    nodes.forEach((n) => io.observe(n));
  }

  applyStaticTranslations();
  renderArchitecture("single");
  renderDeploy("docker");
  playScenario("roleplay", true);
  bindEvents();
  initScrollChrome();
  initReveal();
})();
