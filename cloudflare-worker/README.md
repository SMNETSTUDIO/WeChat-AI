# Cloudflare Worker 负载均衡

用于将**主域名**反向代理至多台同构 WeChat-AI Docker 源站节点，提供非阻塞健康探测、乐观轮询分流、可信代理鉴权与边缘安全响应头。

- 应用侧 `PUBLIC_BASE_URL` 始终填写**主域名**。
- 源站直连地址仅配置在 Worker 的 `ORIGINS` 中，管理后台「节点」页展示的是注册进程心跳，不暴露源站 URL。
- 各源站共享同一 `DATABASE_URL`（PostgreSQL）与 `REDIS_URL`（任意兼容 Redis / Valkey 协议的服务）。

---

## 架构概览

```text
浏览器 / 微信客户端
        │
        ▼
主域名（Cloudflare Worker）
   ├── GET /__lb/health   边缘健康摘要（鉴权后返回详细拓扑）
   ├── GET /ads.txt       可选 AdSense 授权文件托管
   └── /*                 round-robin 反向代理
         ├── http://node-1:8787
         ├── http://node-2:8787
         └── …
                └── 共享 DATABASE_URL (PostgreSQL) + REDIS_URL (Redis / Valkey)
```

---

## 核心机制

- **非阻塞后台探活**：请求热路径不阻塞等待健康检查，而是通过 `ctx.waitUntil` 异步按 `HEALTH_INTERVAL_MS`（默认 `15000ms`）探测轻量端点 `HEALTH_PATH`（默认 `/health`）。
- **乐观轮询与快速故障转移**：默认在健康源站集合内执行 round-robin 分发；仅在连接失败或上游返回 `502`–`504` 时快速切换至下一候选节点（仅限幂等请求重试，避免非幂等 `POST` 重复提交）。
- **可信代理鉴权与真实 IP 传递**：配置 `ORIGIN_PROXY_SECRET` 后，Worker 会向源站注入 `X-WeChat-AI-Proxy-Secret` 并转发 `CF-Connecting-IP`；自 `v0.13.1` 起，源站默认采用 **fail-closed** 策略，仅在校验该共享密钥通过（或显式启用 `TRUST_PROXY_HEADERS=true`）后才采信转发 IP 用于限流分桶。
- **边缘安全响应头**：自动补齐 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: strict-origin-when-cross-origin`、`Cross-Origin-Opener-Policy: same-origin` 与 `X-WeChat-AI-LB: 1`。

---

## 部署方式

### 方式 A：Cloudflare 控制台（单文件 `worker.js`）

Cloudflare Dashboard 仅支持直接编辑单个 Worker 脚本（Static Files 上传仅用于静态站点）。仓库已内置打包产物 `cloudflare-worker/worker.js`：

1. 创建 Worker（选择 **Hello World** 模板）。
2. 打开在线编辑器，将代码完整替换为仓库中的 **`cloudflare-worker/worker.js`**。
3. 执行 **Save and Deploy**。
4. 进入 **Settings → Variables and Secrets**，至少配置 `ORIGINS` 与 `ORIGIN_PROXY_SECRET`（Secret 类型）。
5. 进入 **Settings → Domains & Routes / Custom Domains**，将主域名绑定到该 Worker。

### 方式 B：Wrangler CLI（TypeScript 源码）

```bash
cd cloudflare-worker
npm install
# 在 wrangler.toml 的 [vars] 中配置 ORIGINS
npx wrangler secret put ORIGIN_PROXY_SECRET
npx wrangler deploy
```

> 若修改了 `cloudflare-worker/src/*.ts`，请在仓库根目录执行 `pnpm cf:sync` 重新生成 `worker.js`。CI 与 `pnpm accept` 会运行 `pnpm cf:check` 校验两者保持同步。

---

## 环境变量参考

| 变量 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `ORIGINS` | 是 | — | 逗号分隔的源站根地址列表，如 `http://1.2.3.4:8787,http://5.6.7.8:8787` |
| `ORIGIN_PROXY_SECRET` | 强烈推荐 | — | 与源站 `.env` 一致的共享密钥，注入请求头 `X-WeChat-AI-Proxy-Secret`；用于证明请求来自本 Worker |
| `LB_HEALTH_SECRET` | 否 | 回退 `ORIGIN_PROXY_SECRET` | 访问 `GET /__lb/health` 完整诊断信息时的专属密钥 |
| `HEALTH_PATH` | 否 | `/health` | 后台探活路径（建议使用轻量 `/health`，避免高频探测外部依赖） |
| `HEALTH_INTERVAL_MS` | 否 | `15000` | 后台探活间隔（毫秒） |
| `HEALTH_TIMEOUT_MS` | 否 | `1500` | 单次探活超时（毫秒） |
| `HEALTH_ON_REQUEST` | 否 | 关闭 | 仅限调试：设为 `true` 时在请求路径同步等待探活完成 |
| `ORIGIN_TTFB_TIMEOUT_MS` | 否 | — | 代理请求等待上游首字节响应的可选超时（毫秒） |
| `ORIGIN_HOST_MODE` | 否 | `preserve` | `preserve` 保留客户端 `Host`；`origin` 改写为源站 `Host` |
| `TRUST_XFF` | 否 | 关闭 | 当 `CF-Connecting-IP` 缺失时，是否允许回退采信 `X-Forwarded-For` |
| `ADSENSE_CLIENT` | 否 | — | Google AdSense 发布商 ID（`ca-pub-...`）；设置后向公开 HTML 注入脚本 |
| `ADSENSE_ENABLED` | 否 | `true` | 设为 `false` 可在不移除 `ADSENSE_CLIENT` 的前提下暂停注入 |
| `ADSENSE_SKIP_PATHS` | 否 | `/admin,/app,/chatflow,/api/,/__lb/,/cdn/,/health` | 不注入广告脚本的路径前缀（逗号分隔） |
| `ADSENSE_ADS_TXT` | 否 | 自动生成 | 自定义边缘返回的 `/ads.txt` 全文 |

---

## DNS、防火墙与源站 `.env` 联动

1. 将主域名通过 **Custom Domain** 绑定至本 Worker（无需再直接对用户暴露源站 IP）。
2. 源站防火墙建议仅允许 Cloudflare 回源 IP 访问业务端口（如 `8787`），降低直连绕过边缘限流与 WAF 的风险。
3. 所有源站节点的 `.env` 需保持如下配置一致（仅 `WORKER_ID` 每节点唯一）：

```env
PUBLIC_BASE_URL=https://你的主域名
LINUXDO_REDIRECT_URI=https://你的主域名/api/v1/auth/callback
COOKIE_SECURE=true
ORIGIN_PROXY_SECRET=与Worker完全一致的随机长串
WORKER_ID=node-01
```

源站响应头已包含 `Cache-Control` 与 `Cloudflare-CDN-Cache-Control`，配套缓存规则请参考 [`docs/cloudflare.md`](../docs/cloudflare.md)。

---

## Google AdSense 边缘注入（可选）

配置 `ADSENSE_CLIENT` 后，Worker 会在不修改源站 HTML 的前提下：

1. 对成功的公开 `text/html` 响应，通过 `HTMLRewriter` 在 `<head>` 末尾注入 Auto ads 脚本（响应头附加 `X-WeChat-AI-Adsense: 1`）。
2. 在 `/ads.txt` 直接返回 `google.com, pub-..., DIRECT, f08c47fec0942fa0`（或自定义 `ADSENSE_ADS_TXT`）。
3. 自动跳过 `ADSENSE_SKIP_PATHS` 中的控制面、API、健康检查与 CDN 路径。

如需关闭，清空 `ADSENSE_CLIENT` 或设置 `ADSENSE_ENABLED=false` 并重新 Deploy。手动广告位仍需在页面 HTML 中放置 `<ins class="adsbygoogle">`。

---

## 健康检查与验证

`GET /__lb/health` 按是否携带有效密钥返回不同粒度的信息，避免向公网泄露源站拓扑：

- **匿名请求（未鉴权）**：仅返回脱敏摘要：

  ```bash
  curl -s https://你的主域名/__lb/health
  # {"ok":true,"service":"wechat-ai-lb","healthyCount":2,"totalCount":2}
  ```

- **鉴权诊断请求**：携带 `Authorization: Bearer <LB_HEALTH_SECRET|ORIGIN_PROXY_SECRET>` 或 `X-WeChat-AI-Proxy-Secret` 请求头：

  ```bash
  curl -s -H "Authorization: Bearer $LB_HEALTH_SECRET" https://你的主域名/__lb/health
  ```

  返回体包含 `mode: "non_blocking_probe"`、`adsense` 开关状态以及各 `origins` 的健康状态、最近检测时间与失败计数。

### 本地调试

```bash
# 先在不同端口启动两台源站（共享同一 DATABASE_URL 与 REDIS_URL）
cd cloudflare-worker
npx wrangler dev --var ORIGINS:http://127.0.0.1:8787,http://127.0.0.1:8788
```

---

## 扩缩容与下线

- **扩容**：在新主机以相同镜像与共享数据库配置启动容器，设置唯一 `WORKER_ID`；将新地址加入 Worker `ORIGINS` 并重新部署；确认 `/admin → 节点` 出现新心跳。
- **平滑下线**：先从 `ORIGINS` 移除该源站并部署 Worker（停止新流量进入）；如需立即转移其持有的 Bot 轮询租约，可在 `/admin → 节点` 执行强制下线，或直接停止容器等待租约 TTL 过期后由其他节点自动接管。
