# 认证与管理员初始化（LINUX DO OAuth 与本地账号）

WeChat-AI 支持 **LINUX DO Connect OAuth**（含 PKCE 与 CSRF 状态校验）与**本地用户名 / 密码账号**两种认证方式，并可按需单独启用或组合启用。会话 Token 仅以 SHA-256 哈希形式持久化至 PostgreSQL（可选 Redis L2 缓存）。

---

## 1. 申请 LINUX DO OAuth 应用

1. 前往 [LINUX DO Connect](https://connect.linux.do/) 创建 OAuth 应用。
2. 将回调地址（Redirect URI）设置为与部署完全一致的值：

   ```text
   # 生产环境
   https://你的主域名/api/v1/auth/callback

   # 本地开发
   http://127.0.0.1:8787/api/v1/auth/callback
   ```

3. 记录生成的 `client_id` 与 `client_secret`。

---

## 2. 环境变量配置

在 `.env` 中配置以下参数：

```env
LINUXDO_AUTH_ENABLED=true
LINUXDO_CLIENT_ID=...
LINUXDO_CLIENT_SECRET=...
LINUXDO_REDIRECT_URI=https://你的主域名/api/v1/auth/callback
# 逗号分隔的管理员 LINUX DO 数字 ID 或用户名（匹配时不区分大小写）
LINUXDO_ADMIN_IDS=12345,your_username

PUBLIC_BASE_URL=https://你的主域名
COOKIE_SECURE=true
```

- `LINUXDO_ADMIN_IDS` 匹配 OAuth 返回的**数字 ID** 或 **username**。
- 系统已启用大小写不敏感保留名防护，禁止普通本地注册账号抢注 `LINUXDO_ADMIN_IDS` 中声明的管理员用户名。
- 若启用 `LINUXDO_AUTH_ENABLED=false`，`/app` 与 `/admin` 将自动隐藏 OAuth 按钮，`/api/v1/auth/login` 与 `/api/v1/auth/callback` 统一返回 `503`。

> `linuxdoAuthEnabled` 与 `localAuthEnabled` 属于运行时配置项：若曾在 `/admin → 设置` 中写入 PostgreSQL `system_settings` 覆盖值，其优先级高于 `.env`；修改 `.env` 前请确认未在管理面板保留旧覆盖。

---

## 3. 纯本地管理员引导（无 OAuth）

在不使用 LINUX DO Connect 的私有部署中，可仅启用本地用户名 / 密码登录：

```env
LINUXDO_AUTH_ENABLED=false
LOCAL_AUTH_ENABLED=true
FIRST_USER_IS_ADMIN=true
LINUXDO_ADMIN_IDS=
INVITE_REQUIRED_FOR_LOCAL=true
```

初始化步骤：

1. 启动服务后访问 `/app`，切换到**注册**表单。
2. 当数据库中尚无任何用户且 `LINUXDO_ADMIN_IDS` 为空时，`/api/v1/auth/config` 会返回 `bootstrapAvailable: true`。首位注册用户无需填写邀请码，将在数据库事务锁保护下自动成为首位超级管理员（`is_super_admin = true`）。
3. 使用该账号登录 `/admin`（未登录且已开启本地认证时，页面会停留在本地密码登录入口）。
4. 后续新增管理员请在 `/admin → 用户` 中手动授予。

---

## 4. 登录与权限流程

| 路径 | 邀请码要求 | 说明 |
| :--- | :--- | :--- |
| LINUX DO OAuth 首次登录 | 不需要 | 经 PKCE / CSRF 校验回调后自动建号并写入 `wa_session` Cookie |
| 本地账号注册（非首位引导） | 由 `INVITE_REQUIRED_FOR_LOCAL` 决定（默认开启） | 支持访问 `/app?invite=CODE` 自动预填一次性邀请码 |
| 本地账号登录 | — | 校验密码哈希后签发 `HttpOnly` 会话 Cookie，含接口限流保护 |

- **超级管理员保护**：系统首位管理员自动锁定为 `super_admin`，其余管理员无法对其执行撤销权限、封禁或删除操作；节点管理、运行时设置、广播与数据流接口均仅限超管访问。
- **封禁生效**：用户被封禁后，其现有会话立即失效，后续 OAuth 回调与密码登录均返回 `user_banned`。

---

## 5. OIDC / OAuth 协议端点

| 用途 | URL |
| :--- | :--- |
| Discovery | `https://connect.linux.do/.well-known/openid-configuration` |
| Authorization | `https://connect.linux.do/oauth2/authorize` |
| Token | `https://connect.linux.do/oauth2/token` |
| User Info | `https://connect.linux.do/api/user` |
| Scopes | `openid` `profile`（默认请求；支持扩展 `email`） |
