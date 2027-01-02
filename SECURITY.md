# Security Policy / 安全策略

> **简体中文 | English** — Please read in the language you prefer.

---

## Supported Versions / 支持的版本

WeChat-AI is self-hosted. Security fixes are released for the latest minor branch and applied by upgrading your container image or source deployment. Optional Ed25519-verified OTA updates are disabled by default (`OTA_ENABLED=false`).

WeChat-AI 为自托管项目，安全修复会发布在最新次版本分支中，由部署方自行升级镜像或源码；可选的 Ed25519 验签 OTA 更新默认关闭（`OTA_ENABLED=false`）。

| Version / 版本 | Supported / 支持 |
| :--- | :--- |
| `0.13.x` | Supported（✅） |
| `< 0.13` | Unsupported（❌） |

---

## Reporting a Vulnerability / 报告安全漏洞

Please report suspected vulnerabilities privately rather than opening a public issue:

- **Preferred**：Use GitHub Private Vulnerability Reporting on `SMNETSTUDIO/WeChat-AI` (Security → Advisories → Report a vulnerability).
- **Email**：[`smnetstudio@duck.com`](mailto:smnetstudio@duck.com)

请通过私有渠道提交安全漏洞，避免在修复前公开披露：

- **推荐方式**：在 GitHub 仓库 `SMNETSTUDIO/WeChat-AI` 的 Security → Advisories 中提交 Private Vulnerability Report。
- **电子邮件**：[`smnetstudio@duck.com`](mailto:smnetstudio@duck.com)

### Response Expectations / 响应预期

- **Acknowledgement / 确认响应**：Within **48 hours**（48 小时内确认收到）。
- **Status Updates / 进展同步**：At least once per week until resolved（修复前每周至少同步一次进展）。
- **Accepted Reports / 确认漏洞**：Assigned a severity rating, tracked privately, and fixed in an upcoming patch release with advisory notes（私有跟踪、按严重度排期并发布安全补丁与公告）。
- **Declined Reports / 不予采纳**：Includes a clear technical explanation（提供明确的技术说明）。

---

## Deployment Security Baseline / 部署安全基线

- Always set a strong **`BOT_TOKEN_SECRET`** in production (`NODE_ENV=production`) for `AES-256-GCM` `v2` AAD credential encryption.
- Set matching **`ORIGIN_PROXY_SECRET`** on both Cloudflare Worker and origin nodes (origins default to fail-closed IP trust).
- Keep `OTA_ENABLED=false` and `OTA_ALLOW_INSTALL=false` unless you actively sign manifests with `OTA_SIGNING_PUBKEY`.
- Set strong `POSTGRES_PASSWORD` and (when using `--profile redis`) `REDIS_PASSWORD`; do not expose PostgreSQL, Redis, or `wechat-ai-tools` ports publicly.
