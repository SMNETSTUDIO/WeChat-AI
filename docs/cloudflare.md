# Cloudflare 边缘缓存与安全配置

WeChat-AI 源站（Fastify）已输出面向 Cloudflare 边缘优化的 `Cache-Control`、`Cloudflare-CDN-Cache-Control`、`ETag` 与 `Cache-Tag` 响应头。在 Cloudflare Dashboard 中配置对应的 **Cache Rules** 与区域开关即可获得高命中率，同时保证鉴权接口与私有媒体绝不被共享缓存。

---

## 1. 源站缓存策略

相关实现位于 `apps/api/src/cache-headers.ts` 与 `apps/api/src/static-pages.ts`：

| 路径 | `Cache-Control`（浏览器） | `Cloudflare-CDN-Cache-Control`（边缘） | 鉴权与备注 |
| :--- | :--- | :--- | :--- |
| `/`、`/docs` | `public, max-age=300` | `public, max-age=3600, stale-while-revalidate=86400` | 公开；带 `ETag` 与 `Cache-Tag: html-shell` |
| `/app`、`/admin`、`/chatflow` | `public, max-age=60` | `public, max-age=3600, stale-while-revalidate=86400` | 静态外壳公开（数据走 `/api/v1/**`）；带 `ETag` 与 `Cache-Tag: html-shell` |
| `/assets/*?v=<sha16>` | `public, max-age=31536000, immutable` | `public, max-age=31536000` | 公开自托管静态资源（内容哈希版本化） |
| `/cdn/s/:id?v=<content_hash>` | `public, max-age=31536000, immutable` | `public, max-age=31536000` | 公开；仅限 `public` + `approved` + `enabled` 表情包；带 `Cache-Tag: sticker-{id}` |
| `/og.jpg` | `public, max-age=86400` | `public, max-age=604800` | 公开社交分享图（无版本参数，不标记 `immutable`） |
| 鉴权表情图（`/api/v1/.../stickers/:id/image`） | `private, max-age=300, must-revalidate` | — | 需登录或管理员权限；带 `ETag`，仅浏览器私有缓存 |
| 登录二维码图像 | `private, no-store` | — | 含登录票据，严禁任何中间层缓存 |
| `/api/v1/auth/config` | `private, no-store` | — | 登录方式开关需实时生效 |
| 其余 `/api/v1/**` | `private, no-store` | — | Cookie 会话接口，严禁共享缓存 |
| `/health`、`/health/ready` | `no-store` | — | 探活端点 |

公开表情图片由源站从 PostgreSQL `sticker_blobs`（可选 Redis L2 缓存）提供，通过长周期边缘缓存大幅降低回源压力。

---

## 2. DNS 与 TLS 基础设置

1. 将域名解析（或 Cloudflare Worker Custom Domain）启用橙云代理。
2. **SSL/TLS** 设为 **Full (strict)**，源站使用有效证书或 Cloudflare Origin CA 证书。
3. 开启 **Always Use HTTPS**。
4. 源站 `.env` 配置：

   ```env
   PUBLIC_BASE_URL=https://你的域名
   COOKIE_SECURE=true
   LINUXDO_REDIRECT_URI=https://你的域名/api/v1/auth/callback
   ORIGIN_PROXY_SECRET=与Worker一致的共享密钥
   # 可选：默认已包含 PUBLIC_BASE_URL 的 origin
   # CORS_ORIGINS=https://你的域名
   ```

---

## 3. Cache Rules（按优先级顺序配置）

路径：**Caching → Cache Rules**。

### Rule 1：Bypass 动态与鉴权 API

- **名称**：`bypass-api-private`
- **匹配条件**：`starts_with(http.request.uri.path, "/api/v1/")` 或请求方法为 `POST` / `PUT` / `PATCH` / `DELETE`
- **动作**：Cache eligibility = **Bypass cache**

### Rule 2：HTML 页面外壳缓存（忽略 Cookie）

- **名称**：`cache-html-shells`
- **匹配条件**：`http.request.uri.path in {"/" "/app" "/docs" "/admin" "/chatflow"}`
- **动作**：
  - Eligible for cache
  - Edge TTL：**Respect origin**（或覆盖为 `1 hour`）
  - Browser TTL：**Respect origin**
  - Cache key：按需启用 **Ignore query string**
  - **Cookie handling**：设为 **Ignore presence of cookies**（确保携带 `wa_session` 时仍可命中边缘缓存）

### Rule 3：版本化静态资源与 OG 图

- **名称**：`cache-static-assets`
- **匹配条件**：`starts_with(http.request.uri.path, "/assets/")` 或 `http.request.uri.path eq "/og.jpg"`
- **动作**：
  - Eligible for cache
  - Edge TTL：**Respect origin**
  - Cookie handling：**Ignore presence of cookies**
  - Cache key：**保留 query string**（以支持 `/assets/*?v=<sha16>` 精准失效）

### Rule 4：公开表情包 CDN

- **名称**：`cache-cdn-stickers`
- **匹配条件**：`starts_with(http.request.uri.path, "/cdn/s/")`
- **动作**：
  - Eligible for cache
  - Edge TTL：**Respect origin**
  - Cookie handling：**Ignore presence of cookies**
  - Cache key：**保留 query string**（`v=` 为内容哈希）

未命中上述规则的路径默认尊重源站 `Cache-Control`；无 `public` 标记的响应不会进入共享缓存。

---

## 4. 区域级推荐开关

| 设置项 | 推荐值 | 说明 |
| :--- | :--- | :--- |
| HTTP/3 (QUIC) | On | 降低弱网首字节耗时 |
| Brotli | On | 源站已支持预压缩，边缘可继续透传 |
| Tiered Cache | On | 提升多地区回源合并命中率 |
| Auto Minify | **Off** | 避免改写 HTML 导致逐页 CSP SHA-256 哈希与 ETag 失配 |
| Rocket Loader | **Off** | 避免注入第三方脚本破坏 CSP 策略 |
| WAF Managed Rules | On | 基础 Web 应用防护 |
| Rate Limiting | 推荐开启 | 建议覆盖 `/api/v1/auth/*`、试聊与上传接口 |
| Bot Fight Mode | 按需开启 | 确认不会误拦 OAuth 回调请求 |

> **关键安全提示**：`v0.13.1` 起全站 5 个页面均启用了逐页 **SHA-256 `script-src` CSP** 并移除 `'unsafe-inline'`，务必保持 **Auto Minify** 与 **Rocket Loader** 为关闭状态，以免 Cloudflare 改写内联脚本导致浏览器拦截页面运行。

---

## 5. 发布后刷新缓存

| 变更类型 | 刷新方式 |
| :--- | :--- |
| 更新 HTML 页面外壳 | 按 URL 清理（`/`、`/app`、`/docs`、`/admin`、`/chatflow`）或按 Tag 清理 `html-shell` |
| 更新静态资源或表情图片 | 无需手工清理（URL 自带 `?v=` 内容哈希自动生成新缓存键） |
| 下架或驳回公开表情 | 源站已返回 404；按 URL 或 Tag `sticker-{id}` 定向 Purge 边缘副本 |

API 定向 Purge 示例：

```bash
curl -X POST "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/purge_cache" \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"files":["https://你的域名/","https://你的域名/app","https://你的域名/docs","https://你的域名/admin","https://你的域名/chatflow"]}'
```

---

## 6. 验证命令

```bash
HOST=https://你的域名

# HTML 外壳：第二次请求（即使携带 Cookie）应返回 CF-Cache-Status: HIT
curl -sI "$HOST/" | grep -iE 'cf-cache-status|cache-control|etag|content-encoding'
curl -sI "$HOST/app" -H "Cookie: wa_session=fake" | grep -i cf-cache-status

# 公开已审表情包：应返回 immutable 与 HIT
curl -sI "$HOST/cdn/s/$STICKER_ID?v=$HASH" | grep -iE 'cf-cache-status|cache-control'
curl -sI "$HOST/cdn/s/$STICKER_ID?v=$HASH" | grep -i cf-cache-status

# 私有 API：必须为 private, no-store 且不被缓存
curl -sI "$HOST/api/v1/auth/me" -H "Cookie: wa_session=..." | grep -iE 'cache-control|cf-cache-status'

# 未审或私有表情包必须返回 404
curl -sI "$HOST/cdn/s/$PRIVATE_ID"
```

---

## 7. 安全边界与多节点配合

- `/cdn/s/*` 严格校验 `visibility = public`、`review_status = approved` 与 `enabled = true`，不满足时统一返回 `404`。
- 用户 JSON、管理接口、试聊与 OAuth 回调绝不进入边缘共享缓存。
- 多节点部署请使用仓库内的 [`cloudflare-worker/README.md`](../cloudflare-worker/README.md) 实现源站轮询负载均衡与真实 IP 密钥校验。
