# API 参考文档

用于反检测浏览器管理的 REST API。所有请求需要授权头。

## 认证

```http
Authorization: Bearer <token>
```

令牌在首次启动时生成，或通过 `API_TOKEN` 环境变量传入。

---

## 健康检查

### GET /health

检查服务器状态。

**响应：**
```json
{
  "status": "ok"
}
```

---

## 配置信息（public loopback）

### GET /profile-info/:profileId

公共本地 HTML 端点（无需授权，仅 loopback）。启动配置文件时，浏览器中会打开一个新标签页，URL 为
`http://127.0.0.1:<port>/profile-info/<profileId>`，显示账户信息页面。标签页标题（`<title>`）等于账户名称。

端点从现有查询对象中读取配置文件及其关联的代理，仅返回已约定的字段的 HTML：

- `name` — 账户名称（标签页和页面标题）；
- `email`；
- `wallet_evm_address`；
- `wallet_sol_address`；
- `twitter_username` — 显示为 X username；
- `discord_username`；
- 代理的 `last_ip`（代理 IP）；
- 代理的 `location`（代理位置）。

缺失的值统一显示为安全的占位符 `Не указано`。所有用户输入在插入 HTML 之前都会进行转义。

以下敏感字段绝不会包含在 HTML 中：`email_password`、`wallet_password`、`twitter_password`、`twitter_auth_token`、`twitter_email`、`discord_password`、`discord_token`、`discord_email`、代理的用户名/密码、指纹种子。

限制：

- 根据约定无授权。即使绑定到 `127.0.0.1`，任何知道配置文件 UUID 的本地进程都可以读取显示的账户数据。不应将配置文件 UUID 视为授权机制。
- 不为 `/profile-info/:profileId` 添加单独的限流器（仅 loopback，端点不在 `/api/` 下）。
- 信息标签页的 URL 永远不会被记录到日志。

**响应（200）：** HTML 页面，`Content-Type: text/html`
**响应（404）：** `{ "error": "Профиль не найден" }`

---

## 配置文件

### POST /api/profiles

创建新配置文件。指纹自动生成。**时区为必填项。**

**请求体：**
```json
{
  "name": "我的配置",
  "platform": "windows",
  "timezone": "Europe/Berlin",
  "proxy_id": 1,
  "extensions": ["ext1", "ext2"],
  "tags": ["tag1"],
  "notes": "备注",
  "email": "user@example.com",
  "email_password": "secret",
  "twitter_username": "my_twitter",
  "twitter_password": "tw_secret",
  "twitter_auth_token": "auth_token_123",
  "twitter_email": "tw@example.com",
  "discord_username": "my_discord",
  "discord_password": "dc_secret",
  "discord_token": "dc_token_456",
  "discord_email": "dc@example.com",
  "wallet_evm_address": "0x1234567890abcdef1234567890abcdef12345678",
  "wallet_sol_address": "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890abcd",
  "wallet_password": "my_wallet_pass"
}
```

**必填字段：** `name`、`platform`（windows | macos | linux）

**响应 (201)：**
```json
{
  "id": "f81d4fae-7dec-11d0-a765-00a0c91e6bf6",
  "number": 1,
  "name": "我的配置",
  "proxy_id": 1,
  "fingerprint_seed": "a1b2c3d4-...",
  "platform": "windows",
  "user_agent": "Mozilla/5.0 ...",
  "screen_resolution": "1920x1080",
  "hardware_cores": 8,
  "hardware_memory": 16,
  "extensions": "[\"ext1\",\"ext2\"]",
  "tags": "[\"tag1\"]",
  "notes": "备注",
  "timezone": "Asia/Bishkek",
  "email": "user@example.com",
  "email_password": "secret",
  "twitter_username": "my_twitter",
  "twitter_password": "tw_secret",
  "twitter_auth_token": "auth_token_123",
  "twitter_email": "tw@example.com",
  "discord_username": "my_discord",
  "discord_password": "dc_secret",
  "discord_token": "dc_token_456",
  "discord_email": "dc@example.com",
  "wallet_evm_address": "0x1234567890abcdef1234567890abcdef12345678",
  "wallet_sol_address": "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890abcd",
  "wallet_password": "my_wallet_pass",
  "status": "stopped",
  "created_at": "2024-01-01T00:00:00.000Z",
  "updated_at": "2024-01-01T00:00:00.000Z"
}
```

---

### GET /api/profiles

获取所有配置文件。

**响应 (200)：** 配置文件数组

---

### GET /api/profiles/:id

按 ID 获取配置文件。

**响应 (200)：** 配置文件
**响应 (404)：** `{ "error": "配置文件未找到" }`

---

### PUT /api/profiles/:id

更新配置文件。

**请求体：**
```json
{
  "name": "新名称",
  "proxy_id": 2,
  "extensions": ["new_ext"],
  "tags": ["new_tag"],
  "notes": "新备注",
  "timezone": "Europe/London",
  "email": "new@example.com",
  "email_password": "new_secret",
  "twitter_username": "new_twitter",
  "twitter_auth_token": "new_token",
  "discord_username": "new_discord",
  "wallet_evm_address": "0xabcdef1234567890abcdef1234567890abcdef12"
}
```

**Fingerprint 集合**（可选，必须作为一个完整集合一次性传入）：
```json
{
  "platform": "windows",
  "fingerprint_seed": "46f7702b-c11d-4ab7-b29c-d314472e7e5c",
  "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ...",
  "screen_resolution": "1920x1080",
  "hardware_cores": 8,
  "hardware_memory": 16,
  "fingerprint_platform": "windows"
}
```

行为：
- 如果传入完整的 fingerprint 集合（全部六个字段），则通过一次 UPDATE 保存，不再生成新的 fingerprint，即使 `platform` 改变也是如此。`fingerprint_platform` 必须与有效平台（传入的 `platform`，否则为配置文件当前平台）一致；不一致时返回 `400`。
- 如果未传入集合且 `platform` 与保存的不同 — 后端为新平台生成新的完整 fingerprint（原有行为）。
- 如果未传入集合且平台未改变 — 配置文件的 fingerprint 字段保持不变。
- 传入不完整集合（例如只有 `user_agent`）将返回 `400`。

**响应 (200)：** 更新后的配置文件

---

### DELETE /api/profiles/:id

删除配置文件。无法删除正在运行的配置文件。

**响应 (204)：** 删除成功
**响应 (409)：** `{ "error": "无法删除正在运行的配置文件" }`

---

### POST /api/profiles/:id/regenerate

重新生成配置文件指纹。

**响应 (200)：** 新指纹的配置文件

---

### POST /api/profiles/batch

批量创建配置文件。所有操作在单个事务中执行（出错时自动回滚）。

**请求体：**
```json
{
  "accounts": [
    { "name": "Profile 1", "platform": "windows" },
    { "name": "Profile 2", "platform": "macos" }
  ]
}
```

**每个项目的必填字段：** `name`、`platform`

**响应 (201)：** 创建的配置文件数组
```json
[
  { "id": "...", "name": "Profile 1", "number": 1, ... },
  { "id": "...", "name": "Profile 2", "number": 2, ... }
]
```

**响应 (400)：** `{ "error": "项目 [0] 需要 name 和 platform" }`

---

## 代理

### POST /api/proxies

添加代理。

**请求体：**
```json
{
  "type": "socks5",
  "host": "proxy.example.com",
  "port": 1080,
  "username": "user",
  "password": "pass",
  "proxy_rotation_url": "https://api.proxy.com/rotate"
}
```

**必填字段：** `type`、`host`、`port`

`host` 在保存前会进行规范化：去除首尾空格（`trim`）并转换为小写（`toLowerCase`）。数据库中保存的是规范化后的 `host`。

重复项由规范化的 `host:port` 对确定。`type`、`username`、`password` 和 `proxy_rotation_url` 不属于重复项键。

**响应 (201)：** 创建的代理

**响应 (409)：** 具有相同 `host:port` 的代理已存在
```json
{
  "error": "具有相同 host:port 的代理已存在"
}
```

---

### POST /api/proxies/import

批量导入代理。

**请求体：**
```json
{
  "text": "socks5://user:pass@host1:1080\nhttp://host2:8080"
}
```

**响应 (201)：**
```json
{
  "count": 2,
  "duplicate_count": 1,
  "proxies": [...],
  "duplicates": [...]
}
```

`count` — 新创建的代理数量，`duplicate_count` — 跳过的重复代理数量。

列表中的每个代理都会应用与单个创建相同的 `host` 规范化（trim + lowercase）。重复项由规范化的 `host:port` 对确定。单个输入列表内重复的行会通过每次插入后的顺序检查被丢弃：`duplicate_count` 同时涵盖与现有记录的匹配和列表内重复的行。

---

### GET /api/proxies

获取所有代理。

**响应 (200)：** 代理数组

---

### GET /api/proxies/:id

按 ID 获取代理。

---

### PUT /api/proxies/:id

更新代理。

**请求体：**
```json
{
  "host": "new-host.com",
  "port": 9090,
  "is_active": true
}
```

如果提供了 `host` 字段，则在检查并保存前对其进行规范化（trim + lowercase）。如果未提供 `host`，则当前值保持不变。

更新前会根据规范化的 `host:port` 对进行冲突检查（针对请求中实际提供的字段；缺失的字段取自当前记录）。如果与另一条记录匹配，则返回 **409** 且记录不会被修改。将记录更新为其自身当前规范化的 `host:port` 是允许的。

**响应 (200)：** 更新后的代理

**响应 (409)：** 具有相同 `host:port` 的代理已存在
```json
{
  "error": "具有相同 host:port 的代理已存在"
}
```

---

### DELETE /api/proxies/:id

删除代理。

---

### POST /api/proxies/:id/check

检查代理（如配置了轮换则自动轮换）。

**响应 (200)：**
```json
{
  "ok": true,
  "ip": "1.2.3.4"
}
```

**响应 (502)：**
```json
{
  "error": "轮换错误",
  "details": "Timeout"
}
```

---

### POST /api/proxies/distribute/preview

在分配前对代理进行预检查。按顺序检查所选模式的来源集（如配置了轮换则自动轮换），
返回结果，**不**修改配置文件的分配。不返回代理的用户名/密码。

**请求体：**
```json
{
  "mode": "used"
}
```

**参数：** `mode` — `used`（至少分配给一个配置文件的唯一代理）或 `all`（表中的所有代理，与 `is_active` 无关）。

**响应 (200)：**
```json
{
  "mode": "used",
  "profiles_count": 10,
  "checked_count": 5,
  "working_count": 4,
  "failed_count": 1,
  "working_proxy_ids": [1, 2, 3, 4]
}
```

- `profiles_count` — 配置文件总数（目标组）；
- `checked_count` — 已检查的代理数量；
- `working_count` / `failed_count` — 可用和不可用代理；
- `working_proxy_ids` — 可用代理的数字 ID，传递给第二阶段。

每个代理的检查方式与 `POST /api/proxies/:id/check` 相同（轮换 → 等待 → 检查），
并更新技术字段（`is_active`、`last_ip`、location）。单个代理的错误不会中断其余
处理，该代理被视为不可用。

**响应 (400)：** `mode` 无效。

---

### POST /api/proxies/distribute

将可用代理确认分配到所有配置文件。不进行网络重检。仅在一个 SQLite 事务中更新
`profiles.proxy_id`。不返回代理的用户名/密码。

**请求体：**
```json
{
  "mode": "used",
  "working_proxy_ids": [1, 2, 3, 4]
}
```

**参数：**
- `mode` — 与 preview 相同的模式；
- `working_proxy_ids` — preview 响应中的可用代理 ID。

后端会重新验证所有传递的 ID 是否属于所选模式的有效来源；不匹配时操作被拒绝且不
做任何更改。

**分配逻辑：** 账户按稳定顺序（`profiles.number`）处理；为每个账户从当前循环的剩余
代理中随机选择一个；当可用代理用完时，完整列表被恢复（循环重新开始）。同一循环内
代理不会重复。

**响应 (200)：**
```json
{
  "assigned_profiles": 10,
  "used_proxies": 4
}
```

**响应 (400)：**
- `working_proxy_ids` 包含所选模式有效来源之外的代理；
- `working_proxy_ids` 为空 — “没有可用代理可分配”；分配不变。

---

### GET /api/proxies/:id/timezone

根据代理 IP 地址获取时区。需要先执行代理检查。

**响应 (200)：**
```json
{
  "timezone": "Europe/Berlin"
}
```

**响应 (500)：**
```json
{
  "error": "代理 IP 未确定。请先执行代理检查。",
  "code": "BAD_GATEWAY"
}
```

---

## Cookie

### GET /api/cookies/:profileId

获取配置文件的 Cookie。

**响应 (200)：** Cookie 数组

---

### POST /api/cookies/:profileId/import

导入 Cookie。

**请求体：**
```json
{
  "format": "json",
  "content": "[{\"name\":\"session\",\"value\":\"abc123\",\"domain\":\".example.com\"}]"
}
```

**格式：** `json`、`netscape`

**响应 (200)：**
```json
{
  "count": 1
}
```

---

### GET /api/cookies/:profileId/export?format=json

导出 Cookie。

**参数：** `format`（json | netscape）

**响应 (200)：** Cookie 数组或 Netscape 格式文本

---

### DELETE /api/cookies/:profileId

删除配置文件的所有 Cookie。

---

## 浏览器管理

### POST /api/browser/:id/start

启动浏览器。如有绑定代理会自动检查。浏览器使用反检测参数启动：`--fingerprint-timezone`（来自代理IP的GeoIP时区，回退为配置文件时区）、`--lang=en-US`、`--no-first-run`、`--no-default-browser-check`、`--disable-session-crashed-bubble`。遇到 `ERR_ADDRESS_IN_USE` 错误时，自动重试最多3次。

**钱包自动登录（手动启动，无 `run_id`）：** 浏览器启动并加载扩展后，对钱包字段执行预检：

- 如果 `wallet_evm_address` 和 `wallet_password` 同时非空，则执行已有的 Zerion 自动登录。登录前和登录后（包括出错时）所有页面标签页都会关闭，仅保留一个 `about:blank` 标签页。
- 如果两个钱包字段之一缺失或为空，则跳过自动登录；标签页仍会归一化为单个 `about:blank`。
- 登录错误不会停止浏览器：会写入配置文件日志，不包含密码、EVM 地址和 URL；启动仍返回成功状态。
- 带 `run_id` 的自动化请求不会触发手动自动登录。
- 密码、EVM 地址和 URL 不会被记录到日志。

**信息标签页：** 在启动流程的最末尾（加载扩展和手动自动登录之后、返回响应之前），会打开一个标签页，URL 为 `http://127.0.0.1:<port>/profile-info/<profileId>`，其中 `<port>` 是接收启动请求的 MultiManager 服务器的实际端口（`req.socket.localPort`）。如果启动操作（自动登录/标签页归一化）之后浏览器中留有空白 `about:blank` 标签页，则页面在该标签页中打开（`Target.attachToTarget` + `Page.navigate`）；如果没有空白标签页（例如 automation/MM 启动），则创建新标签页（`Target.createTarget`）。该页面仅在 loopback 上无需授权即可访问（参见“配置信息”一节）。打开标签页失败不会中断已成功的启动：只安全记录 `profileId` 和错误类别，标签页 URL 不会被记录到日志。

**响应 (200)：**
```json
{
  "status": "success",
  "profile_id": "f81d4fae-...",
  "pid": 48210,
  "cdp_port": 9331,
  "ws_endpoint": "http://127.0.0.1:9331"
}
```

**响应 (412)：** 代理不可用
```json
{
  "error": "代理不可用",
  "details": "Connection refused"
}
```

**响应 (502)：** 代理轮换错误

---

### POST /api/browser/:id/stop

停止浏览器。通过 CDP 优雅关闭：

1. 在 browser-level WebSocket 上发送 `Browser.close`（超时 2 秒）——Chromium 自行关闭标签页并刷新持久化存储（包括 SQLite WAL）。
2. 等待进程退出，最长 8 秒。
3. 超时后发送优雅信号：Unix `SIGTERM`，Windows `taskkill /PID <pid> /T`（不带 `/F`）。
4. 若进程仍未退出，则强制结束：Unix `SIGKILL`，Windows `taskkill /PID <pid> /T /F`。

在 Windows 上，不带 `/F` 的 `taskkill` 之后总是等待固定的短间隔（2–3 秒）：Chromium 可能忽略 WM_CLOSE，因此随后执行强制结束。CDP 不可用或 `Browser.close` 出错不会阻止回退终止。对同一配置文件重复 stop/shutdown 会被忽略（`stoppingProfiles`）。

**响应 (200)：**
```json
{
  "status": "stopped"
}
```

---

### POST /api/browser/shutdown

批量停止所有运行中的浏览器。对每个配置文件执行 CDP 优雅关闭：`Browser.close` → 等待进程退出 → 优雅信号（`SIGTERM` / `taskkill /T`）→ 强制结束（`SIGKILL` / `taskkill /T /F`）。

**响应 (200)：**
```json
{
  "stopped": 3
}
```

---

### GET /api/browser/:id/status

获取浏览器状态。

**响应 (200)：**
```json
{
  "id": "f81d4fae-...",
  "status": "running",
  "pid": 48210
}
```

---

### POST /api/browser/:id/clean

清理配置文件缓存。仅对已停止的配置文件可用。

**响应 (200)：**
```json
{
  "status": "cleaned"
}
```

**响应 (409)：**
```json
{
  "error": "无法清理正在运行的配置文件缓存"
}
```

---

### GET /api/browser/profile-windows

获取配置文件到窗口的绑定列表。

**响应 (200)：**
```json
[
  {
    "profileId": "f81d4fae-...",
    "pid": 48210,
    "handle": "12345"
  }
]
```

---

### POST /api/browser/:id/type

通过 CDP 进行人机化文本输入。模拟真实输入，延迟 50–150 毫秒，3% 的拼写错误并用 Backspace 更正。

**请求体：**
```json
{
  "text": "你好，世界！"
}
```

**必填字段：** `text`

**响应 (200)：**
```json
{
  "status": "success"
}
```

**响应 (400)：** `{ "error": "text 字段为必填项" }`
**响应 (404)：** `{ "error": "配置文件未找到" }`
**响应 (409)：** `{ "error": "配置文件未运行" }`
**响应 (502)：** `{ "error": "CDP 端口未找到" }`

---

### POST /api/browser/:id/zerion-login

自动登录 Zerion 扩展（扩展 ID：`klghhnkeealcohjjanjjdaeeggmfmlpl`）。

**请求体：**
```json
{
  "password": "zerion_password"
}
```

**响应 (200)：**
```json
{
  "status": "success"
}
```

**响应 (404)：** `{ "error": "配置文件未找到" }`
**响应 (409)：** `{ "error": "配置文件未运行" }`
**响应 (502)：** `{ "error": "CDP 端口未找到" }`

---

## Multi-Control（窗口同步）— v0.17.0

通过 CDP（Chrome DevTools Protocol）将主窗口的操作广播到所有从窗口。

**架构：**
- **DOM 输入捕获**：通过 `SYNC_EVENT_SCRIPT` 在主页面注入 CDP 绑定 `Runtime.addBinding('__MM_SYNC_BIND__')`。DOM 事件（mousemove、mousedown、mouseup、wheel[仅诊断]、click）+ 权威 `scroll`（来自 `window.scroll` 监听器的绝对 `window.scrollX/scrollY`，已合并）+ `visibilitychange` → `window.__MM_SYNC_BIND__(JSON)` → `cdpManager.onEvent` → `inputCapture.injectFromCdp()` → `controller`
- **原生钩子（OS 级别）**：C++ 插件 `WH_KEYBOARD_LL` 在 OS 级别拦截所有按键，包括浏览器快捷键（Ctrl+T、Ctrl+W）。HTTP POST → `/api/multi-control/os-keyboard`
- **鼠标平滑**：MouseSmoother（ghost-cursor `path()`：三次贝塞尔曲线 + Fitts's Law + 过冲）+ `setTimeout` 调度循环 + 点击前 `flush()`
- **滚动**：主窗口文档滚动的权威来源是 `window.scroll` 事件（绝对 `scrollX/scrollY`，不累加增量）。在从窗口中通过 CDP `Runtime.callFunctionOn('window.scrollTo(x, y)')` 配合会话的 `executionContextId` 应用（无 `Runtime.evaluate` 回退）。wheel 仅用于诊断，不触发滚动
- **多标签页**：每 300ms HTTP `/json` 轮询检测原生打开的标签页。标签映射 1:N 通过 `Map<masterTargetId, Map<slaveId, slaveTargetId>>` + `tabIndex` 矩阵
- **焦点激活**：链式调用 `Target.activateTarget` → `Page.bringToFront` → `DOM.focus` → `body.focus()` 以在从窗口中设置 DOM 输入焦点
- **双重分发已消除**：CDP 键盘已移除（v0.16.0），按键仅通过原生钩子发送到从窗口一次

> **平台限制：** 原生 OS 键盘钩子（WH_KEYBOARD_LL）仅在 Windows 上可用。在 macOS/Linux 上，键盘同步使用纯 CDP 模式 — 浏览器 chrome 快捷键（Ctrl+T、Ctrl+W）不会被拦截。

### GET /api/multi-control/status

获取 multi-control 状态。

**响应 (200)：**
```json
{
  "active": true,
  "masterId": "f81d4fae-...",
  "slaveCount": 3,
  "slaves": ["uuid-1", "uuid-2", "uuid-3"]
}
```

---

### POST /api/multi-control/start

启动 multi-control。设置主配置文件。

**请求体：**
```json
{
  "masterId": "f81d4fae-..."
}
```

**响应 (200)：**
```json
{
  "status": "active",
  "masterId": "f81d4fae-...",
  "mode": "cdp"
}
```

**响应 (412)：** `{ "error": "CDP 端口不可用" }`

---

### POST /api/multi-control/stop

停止 multi-control。断开所有从窗口。

**响应 (200)：**
```json
{
  "status": "stopped"
}
```

---

### POST /api/multi-control/slave/add

添加从配置文件。

**请求体：**
```json
{
  "profileId": "uuid-slave-1"
}
```

**响应 (200)：**
```json
{
  "status": "added",
  "profileId": "uuid-slave-1",
  "slaveCount": 1
}
```

**响应 (409)：** `{ "error": "Multi-control 未激活" }`

---

### POST /api/multi-control/slave/remove

移除从配置文件。

**请求体：**
```json
{
  "profileId": "uuid-slave-1"
}
```

**响应 (200)：**
```json
{
  "status": "removed",
  "profileId": "uuid-slave-1"
}
```

---

### POST /api/multi-control/window-position

设置从窗口位置。

**请求体：**
```json
{
  "profileId": "uuid-slave-1",
  "x": 100,
  "y": 100,
  "width": 800,
  "height": 600
}
```

**响应 (200)：**
```json
{
  "status": "ok"
}
```

---

### GET /api/multi-control/cdp-status

获取 CDP 连接状态。

**响应 (200)：**
```json
{
  "f81d4fae-...": true,
  "uuid-slave-1": true,
  "uuid-slave-2": true
}
```

---

### POST /api/multi-control/os-keyboard

从 OS 级别钩子（Electron 主进程，WH_KEYBOARD_LL C++ 插件）接收键盘事件。

在 OS 级别拦截所有按键，包括浏览器快捷键（Ctrl+T、Ctrl+W 等）和地址栏输入。

> **双重分发：** 在 DOM 元素中输入时，按键会发送到从窗口两次——一次通过 CDP SYNC_EVENT_SCRIPT，一次通过此端点。

**请求体：**
```json
{
  "type": "keyDown",
  "key": "l",
  "code": "KeyL",
  "windowsVirtualKeyCode": 76,
  "ctrlKey": true,
  "shiftKey": false,
  "altKey": false,
  "metaKey": false
}
```

**响应 (200)：**
```json
{
  "ok": true
}
```

---

### POST /api/multi-control/focus-windows

聚焦所有 multi-control 窗口（先从窗口，后主窗口）。

**响应 (200)：**
```json
{
  "focused": true
}
```

## Internal API

### GET /api/internal/profiles?range=001-010

按编号范围获取配置文件。不返回机密字段（密码、auth 令牌、代理凭据）。

**参数：** `range` — 编号范围，格式为 `NNN-NNN`

**响应 (200)：** 配置文件数组（不含机密字段）

**响应 (400)：** `{ "error": "范围格式无效：001-010" }`

---

### GET /api/internal/profiles/:profileId/zerion-extension

返回指定配置文件的 Zerion 扩展运行时 ID。运行时 ID 通过 `resolveRuntimeId()` 计算（优先 `Default/Secure Preferences` 中的精确路径匹配，其次 `manifest.key`）；扩展目录名不是运行时 ID。

**参数：** `:profileId` — 配置文件 UUID

**响应 (200)：**
```json
{ "id": "abcdefghijklmnopabcdefghijklmnop" }
```

**错误 (400)：** `{ "error": "配置文件中的扩展列表无效" }`、`{ "error": "在配置文件中未找到 Zerion 扩展" }`、`{ "error": "无法解析 Zerion 运行时 ID" }`、`{ "error": "Zerion 运行时 ID 格式无效" }`

**错误 (404)：** `{ "error": "配置文件未找到" }`

---

### GET /api/internal/profile-storage

返回 MultiManager 存储标准配置文件的实际目录。该路径会考虑 `MULTIMANAGER_DATA_DIR` 环境变量。

需要 `Authorization: Bearer <token>` 请求头。

**参数：** 无

**响应 (200)：**
```json
{
  "profiles_dir": "C:\\Users\\user\\AppData\\Roaming\\MultiManager\\profiles"
}
```

该端点不接受参数，不改变状态，也不访问数据库。不会创建目录，也不会检查目录是否存在。

**错误 (401)：** Bearer 令牌缺失或无效。

**错误 (500)：** 配置错误（例如 `MULTIMANAGER_DATA_DIR` 无效）。

---

## 扩展

### GET /api/extensions

获取已安装扩展列表。

**响应 (200)：**
```json
[
  {
    "id": "my-extension",
    "name": "My Extension",
    "version": "1.0.0",
    "description": "扩展描述",
    "enabled": true,
    "path": "/path/to/extension"
  }
]
```

---

### POST /api/extensions

从磁盘目录安装扩展。

**请求体：**
```json
{
  "name": "my-extension",
  "path": "/path/to/unpacked/extension"
}
```

**响应 (201)：** 已安装的扩展

---

### DELETE /api/extensions/:id

删除扩展。

**响应 (204)：** 删除成功

---

### POST /api/extensions/:id/toggle

切换扩展启用状态。

**响应 (200)：**
```json
{
  "id": "my-extension",
  "enabled": true
}
```

---

### POST /api/extensions/from-store

通过 Chrome Web Store 链接或 ID 安装扩展。

**请求体：**
```json
{
  "url": "https://chrome.google.com/webstore/detail/extension-name/abcdefghijklmnopqrstuvwxyzabcdef"
}
```

扩展 ID 为 32 个 `[a-z]` 字符，自动从 URL 中提取。

**响应 (201)：** 已安装的扩展

---

### POST /api/extensions/from-zip

从 ZIP 或 CRX 存档安装扩展。

**请求体：**
```json
{
  "name": "my-extension",
  "zipPath": "/path/to/extension.zip"
}
```

如果存档包含单个根目录，则会自动剥离。支持 CRX v2 和 CRX v3 格式。

**响应 (201)：** 已安装的扩展

---

## 日志

### GET /api/logs

获取最近的系统日志条目（core.log）。

**参数：** `limit`（默认 100）

**响应 (200)：** 日志条目数组

---

### GET /api/logs/tail

获取系统日志最后 N 字节。

**参数：** `bytes`（默认 10240）

**响应 (200)：**
```json
{
  "content": "...",
  "size": 51200
}
```

---

### GET /api/logs/profile/:profileId

获取特定配置文件的日志。

**参数：** `limit`（默认 100）

**响应 (200)：** 日志条目数组

---

### GET /api/logs/files

获取所有日志文件列表。

**响应 (200)：**
```json
[
  {
    "name": "core.log",
    "size": 51200,
    "modified": "2024-01-01T00:00:00.000Z"
  }
]
```

---

## 窗口排列器

### GET /api/window-arranger/windows

获取当前屏幕上的窗口列表。

**响应 (200)：**
```json
[
  {
    "id": "12345",
    "name": "我的配置",
    "windowTitle": "Untitled - Chromium",
    "x": 0,
    "y": 0,
    "width": 1920,
    "height": 1080
  }
]
```

窗口字段：

- `id` — 窗口 HWND（供 `Focus`、`Grid`、`Cascade` 操作使用的标识符）；
- `name` — 当窗口 PID 与正在运行的配置匹配时的 MultiManager 配置名称（名称为空时回退到配置 `id`）；无匹配时使用系统窗口标题；
- `windowTitle` — Windows 原始窗口标题（诊断回退）；
- `x`、`y`、`width`、`height` — 窗口位置和大小。

---

### GET /api/window-arranger/windows/grouped

获取按配置文件分组的窗口。

**响应 (200)：**
```json
[
  {
    "profileId": "f81d4fae-...",
    "profileName": "我的配置",
    "profileNumber": 1,
    "windows": [
      {
        "id": "12345",
        "name": "CloakBrowser - Profile 1",
        "x": 0,
        "y": 0,
        "width": 1920,
        "height": 1080
      }
    ]
  }
]
```

---

### POST /api/window-arranger/grid

将所有窗口排列为网格（平铺模式）。

**响应 (200)：**
```json
{
  "arranged": 4,
  "cols": 2,
  "rows": 2,
  "screen": { "width": 1920, "height": 1080 }
}
```

---

### POST /api/window-arranger/grid/grouped

按配置文件分组排列窗口为网格。每组窗口放置在自己的屏幕区域中。

**响应 (200)：**
```json
{
  "arranged": 4,
  "groups": 2,
  "screen": { "width": 1920, "height": 1080 }
}
```

---

### POST /api/window-arranger/cascade

将窗口排列为层叠式（重叠，偏移 30px）。

**响应 (200)：**
```json
{
  "arranged": 4,
  "offset": 30
}
```

---

### POST /api/window-arranger/cascade/grouped

按配置文件分组层叠排列窗口。

**响应 (200)：**
```json
{
  "arranged": 4,
  "offset": 30
}
```

---

### POST /api/window-arranger/focus/:windowId

聚焦指定窗口。

**响应 (200)：**
```json
{
  "focused": "12345"
}
```

---

### POST /api/window-arranger/close-all-tabs

关闭所有运行中配置文件的所有标签页。

对每个配置文件先创建新的 `about:blank` 标签页，然后关闭原始页面标签页（新建的除外）。新建的标签页不会被关闭。一个配置文件的错误不会阻止其他配置文件。URL 和链接不会被记录日志。

**响应 (200)：**
```json
{
  "total": 2,
  "success": 1,
  "failed": 1,
  "profiles": [
    {
      "profileId": "f81d4fae-...",
      "profileName": "我的配置",
      "success": true,
      "closed": 5,
      "kept": 1,
      "errors": []
    },
    {
      "profileId": "f81d4fae-...",
      "profileName": "另一个配置",
      "success": false,
      "closed": 0,
      "kept": 0,
      "errors": [],
      "error": "CDP port is unavailable for profile ..."
    }
  ]
}
```

字段说明：

- `total` — 已处理的运行中配置文件数量；
- `success` / `failed` — 无错误 / 有错误的配置文件数量；
- `profiles[]` — 每个配置文件的结果：
  - `profileId`, `profileName` — 配置文件的 ID 和名称；
  - `success` — 该配置文件的操作是否无错误完成；
  - `closed` — 已关闭的原始标签页数量；
  - `kept` — 保留的标签页数量（新建的 `about:blank`）；
  - `errors[]` — 单个标签页的关闭错误（`targetId` + `error`）；
  - `error` — 整个配置文件的错误（例如 CDP 端口不可用）。

---

### POST /api/window-arranger/open-links

在所有运行中的配置文件中打开传入的链接。

**请求体：**
```json
{
  "links": ["https://example.com/page1", "https://example.com/page2"]
}
```

`links` 为字符串数组。空字符串会被跳过，顺序保留。为每个运行中的配置文件和每条非空链接各创建一个标签页。单个链接或配置文件的错误不会中断处理。URL 不会记录日志，也不会出现在错误信息中。

**错误 (400)：** `links` 不是字符串数组 — `{ "error": "links must be an array of strings", "code": "BAD_REQUEST" }`。

**响应 (200)：**
```json
{
  "total": 3,
  "created": 5,
  "failed": 1,
  "profiles": [
    {
      "profileId": "f81d4fae-...",
      "profileName": "我的配置",
      "success": true,
      "created": 3,
      "failed": 0,
      "errors": []
    },
    {
      "profileId": "f81d4fae-...",
      "profileName": "另一个配置",
      "success": false,
      "created": 2,
      "failed": 1,
      "errors": [{ "error": "CDP error" }]
    }
  ]
}
```

字段说明：

- `total` — 非空链接数量；
- `created` — 总共创建的标签页数量；
- `failed` — 总共失败的操作数量；
- `profiles[]` — 每个配置文件的结果：
  - `profileId`, `profileName`;
  - `success` — 该配置文件的所有链接是否无错误处理；
  - `created` / `failed` — 该配置文件的成功 / 失败数量；
  - `errors[]` — 单个链接的错误（不含 URL）；
  - `error` — 整个配置文件的错误（例如 CDP 端口不可用）。

---

## 指纹生成器

### POST /api/fingerprint/generate

为指定平台生成随机指纹。不会创建配置文件。

**请求体：**
```json
{
  "platform": "macos"
}
```

**必填字段：** `platform`（windows | macos | linux）

**响应 (200)：**
```json
{
  "platform": "macos",
  "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)...",
  "screen_resolution": "2560x1600",
  "hardware_cores": 10,
  "hardware_memory": 16,
  "color_depth": 24,
  "webgl_renderer": "Apple GPU",
  "fingerprint_seed": "a1b2c3d4-..."
}
```

---

## 设置

### GET /api/settings/automation

获取自动化设置（脚本和项目目录路径）。

如果数据库中未配置路径，将使用默认值：
- `stAuto0Path`: `~/AI/stAuto0`（Windows 上为 `C:\Users\<user>\AI\stAuto0`）
- `pythonPath`: `~/AI/stAuto0/venv/Scripts/python.exe`（Windows 上）

**响应 (200)：**
```json
{
  "stAuto0Path": "C:\\Automation",
  "pythonPath": "C:\\Python\\python.exe",
  "parallelLimit": 2,
  "availableProjects": ["example_project", "another_project", ...]
}
```

---

### PUT /api/settings/automation

更新自动化设置。如果未提供路径，将使用默认值（`~/AI/stAuto0` 和 `~/AI/stAuto0/venv/Scripts/python.exe`）。

**请求体：**
```json
{
  "stAuto0Path": "/path/to/automation",
  "pythonPath": "/path/to/python",
  "parallelLimit": 3
}
```

**响应 (200)：**
```json
{
  "status": "success",
  "syncResult": { "added": 2, "removed": 0, "total": 5 }
}
```

---

### GET /api/settings/cloakbrowser-version

获取当前CloakBrowser版本。优先级：(1) 手动设置，(2) 从缓存自动检测，(3) 默认值。

**响应 (200):**
```json
{
  "manual": "",
  "detected": "146.0.7680.177",
  "current": "146.0.7680.177",
  "default": "146.0.7680.177"
}
```

### PUT /api/settings/cloakbrowser-version

手动设置CloakBrowser版本。发送 `{"version": ""}` 重置为自动检测。

**请求体:**
```json
{
  "version": "146.0.7680.177"
}
```

**响应 (200):**
```json
{
  "status": "success",
  "version": "146.0.7680.177"
}
```

---

## 项目（自动化矩阵）

### GET /api/projects

获取数据库中的所有项目列表。

**响应 (200):**
```json
[
  {
    "name": "example_project",
    "display_name": "example_project",
    "module_path": "projects.example_project",
    "class_name": "",
    "is_active": 1,
    "default_config": "{}",
    "created_at": "2026-07-13 12:00:00",
    "updated_at": "2026-07-13 12:00:00"
  }
]
```

---

### POST /api/projects/sync

同步可用的自动化项目：添加新项目，更新现有项目，并停用已删除的项目。使用 `stAuto0_path` 设置（默认 `~/AI/stAuto0`）。

**响应 (200):**
```json
{
  "added": 2,
  "removed": 0,
  "total": 5
}
```

---

### GET /api/projects/:name

获取单个项目及其矩阵中的配置文件。

**响应 (200):**
```json
{
  "name": "example_project",
  "display_name": "Example Project",
  "is_active": 1,
  "profiles": [
    { "project_name": "example_project", "profile_id": "uuid", "is_enabled": 1 }
  ]
}
```

**响应 (404):** `{ "error": "Project not found" }`

---

### PUT /api/projects/:name

更新项目设置（display_name、is_active、default_config、module_path、class_name）。

**请求体：**
```json
{
  "display_name": "Example Project",
  "is_active": 1,
  "default_config": "{\"referral_code\": \"ABC\"}"
}
```

**响应 (200):** 更新后的项目对象

**响应 (404):** `{ "error": "Project not found" }`

---

### DELETE /api/projects/:name

从数据库中删除项目。

**响应 (204):** 成功删除
**响应 (404):** `{ "error": "Project not found" }`

---

## 矩阵

### GET /api/matrix

完整矩阵：项目×配置文件。项目从数据库读取（仅 `is_active=1`），配置文件和复选框标记。

**响应 (200)：**
```json
{
  "projects": [
    {
      "name": "example_project",
      "display_name": "Example Project",
      "is_active": 1,
      "allowed_profile_ids": ["uuid1", "uuid2"]
    }
  ],
  "profiles": [
    { "id": "uuid", "number": 1, "name": "auto_001", "status": "stopped" }
  ],
  "matrix": [
    {
      "project_name": "example_project",
      "profile_id": "uuid",
      "is_enabled": 1,
      "config_override": "{}",
      "profile_name": "auto_001",
      "project_display": "Example Project"
    }
  ]
}
```

### PUT /api/matrix

批量更新矩阵复选框。原子事务。

**请求体：**
```json
{
  "entries": [
    { "project_name": "example_project", "profile_id": "uuid", "is_enabled": 1 },
    { "project_name": "another_project", "profile_id": "uuid", "is_enabled": 0 }
  ]
}
```

**响应 (200)：**
```json
{
  "updated": 2
}
```

---

## 运行

### GET /api/runs

运行列表，支持分页。按 `created_at DESC` 排序。

**参数：** `?page=1&limit=20`

**响应 (200)：**
```json
{
  "items": [
    {
      "id": "uuid",
      "name": "Run 2026-07-13 12:00",
      "status": "pending",
      "parallel_limit": 2,
      "total_tasks": 5,
      "completed_tasks": 0,
      "success_tasks": 0,
      "failed_tasks": 0,
      "started_at": null,
      "completed_at": null,
      "created_at": "2026-07-13 12:00:00"
    }
  ],
  "total": 1,
  "page": 1,
  "limit": 20
}
```

### POST /api/runs

从当前启用的矩阵条目（`is_enabled=1`）创建新运行。

**请求体：**
```json
{
  "name": "Daily run 2026-07-13",
  "parallel_limit": 3
}
```

**响应 (201)：**
```json
{
  "run_id": "uuid",
  "tasks_created": 10,
  "name": "Daily run 2026-07-13"
}
```

**响应 (400)：** `{ "error": "No enabled entries in matrix" }`

### GET /api/runs/:id

获取运行及其所有 run_tasks。

**响应 (200)：**
```json
{
  "id": "uuid",
  "name": "Daily run",
  "status": "running",
  "parallel_limit": 2,
  "total_tasks": 5,
  "completed_tasks": 2,
  "success_tasks": 2,
  "failed_tasks": 0,
  "tasks": [
    {
      "id": 1,
      "run_id": "uuid",
      "project_name": "example_project",
      "profile_id": "uuid",
      "status": "success",
      "exit_code": 0,
      "log_file_path": "logs/runs/uuid/auto_001.log",
      "attempts": 1,
      "started_at": "2026-07-13 12:00:00",
      "completed_at": "2026-07-13 12:05:00"
    }
  ]
}
```

### POST /api/runs/:id/start

启动运行执行。仅限 `pending` 状态。

**响应 (200)：**
```json
{
  "status": "started",
  "run_id": "uuid"
}
```

### POST /api/runs/:id/cancel

取消运行执行。对于每个已启动 Python 进程的配置文件，首先通过 MultiManager 生命周期（`POST /api/browser/:id/stop` — CDP 优雅关闭）停止其浏览器，然后强制终止 Python 进程。对同一配置文件的重复停止（并发停止请求）不会创建第二个关闭流程 — 由 `stoppingProfiles` 保护。将所有运行中/待处理任务标记为 `failed`，并将运行状态设置为 `cancelled`。

**响应 (200)：**
```json
{
  "status": "cancelled",
  "run_id": "uuid"
}
```

### POST /api/runs/:id/retry

从源运行的未完成任务创建新的 `pending` 运行。仅复制 `status != 'success'` 的任务（pending、running、failed）。新运行可直接启动，不继承执行结果。适用于任何源运行状态。

**请求体：**
```json
{
  "name": "新名称",
  "parallel_limit": 1
}
```

- `name` — 可选，最长 200 字符；`trim()` 后为空则替换为自动名称 `Run YYYY-MM-DD HH:mm`（服务器时间）。
- `parallel_limit` — 可选，`1..50`；未传时默认为 `1`。

所有新 `run_tasks` 状态为 `pending`，`exit_code`、`log_file_path`、`attempts`、`error_message`、`started_at`、`completed_at` 为空。创建运行与复制任务在事务中原子执行。

**响应 (201)：**
```json
{
  "run_id": "uuid",
  "tasks_created": 5,
  "name": "Run 2026-08-22 12:00",
  "parallel_limit": 1
}
```

**响应 (400)：** `{ "error": "No tasks to retry: all tasks succeeded or source run has no tasks" }`
**响应 (404)：** `{ "error": "Run not found" }`
**响应 (500)：** `{ "error": "Internal server error" }`

---

### POST /api/runs/:id/duplicate

创建运行的完整副本。复制源运行的所有任务，不论状态。新 `pending` 运行可直接启动。

**请求体：**
```json
{
  "name": "新名称",
  "parallel_limit": 1
}
```

参数与原子性同 `retry`。

**响应 (201)：**
```json
{
  "run_id": "uuid",
  "tasks_created": 10,
  "name": "Run 2026-08-22 12:00",
  "parallel_limit": 1
}
```

**响应 (400)：** `{ "error": "Source run has no tasks to duplicate" }`
**响应 (404)：** `{ "error": "Run not found" }`
**响应 (500)：** `{ "error": "Internal server error" }`

---

## 内部 API（stAuto0 回调）

### POST /api/internal/runs/:id/task-status

stAuto0 回调端点。更新一个矩阵单元格的状态。仅限 localhost。

**请求体：**
```json
{
  "project_name": "example_project",
  "profile_name": "auto_001",
  "status": "success",
  "attempts": 2
}
```

**响应 (200)：**
```json
{
  "ok": true
}
```

---

## 配置文件状态

| 状态 | 描述 |
|------|------|
| `stopped` | 已停止 |
| `starting` | 启动中 |
| `running` | 运行中 |

---

## 错误代码

| 代码 | 描述 |
|------|------|
| 200 | 成功 |
| 201 | 资源已创建 |
| 204 | 删除成功 |
| 400 | 请求错误 |
| 401 | 未授权 |
| 404 | 资源未找到 |
| 409 | 冲突（运行中的配置文件等） |
| 412 | 代理不可用 |
| 500 | 服务器内部错误 |
| 502 | 代理/轮换错误 / CDP 端口未找到 |
| 503 | 授权令牌未初始化 |

## Schedules (Scheduler) v1.6.0
All endpoints require Authorization: Bearer <token>.

### GET /api/schedules
Returns { items: [...] } where each item: id, name, template_run_id, time_of_day (HH:MM), days_of_week (0..6), is_active, parallel_limit, total_tasks, next_scheduled_run {id, planned_start_at, status}.

### POST /api/schedules
Body: { name, time_of_day, days_of_week, is_active?, parallel_limit?, pairs? | template_run_id? } exactly one of pairs/template_run_id. pairs: [{project_name, profile_id}] unique, projects active, profiles exist. Returns created schedule with next_scheduled_run. Validation 400, auth 401.

### PUT /api/schedules/:id
Body: { name?, time_of_day?, days_of_week?, is_active?, parallel_limit? }. Updates template run's parallel_limit. If time/days changed for active schedule, old future scheduled_run deleted and new computed in one transaction. Task replacement from matrix: if body contains `pairs`, the server replaces the template-run task set without changing name/time/days/active/limit/template_run_id (same pair validation as create; 400 on invalid, 409 with code PROCESSING when a processing scheduled run exists; single transaction; future slots untouched).

### DELETE /api/schedules/:id
Deletes future scheduled, missed->dismissed, template run and tasks, keeps executed/dismissed/failed and ordinary runs. 409 if processing.

### GET /api/schedules/missed
Returns { items: [...] } with id, schedule_id, planned_start_at, status, actual_run_id, attempt_count, last_error, last_error_at, next_retry_at.

### POST /api/schedules/:schedule_id/runs/:scheduled_run_id/execute
Missed->processing->executed via template copy, then launch via RunExecutor. Only missed allowed, else 409. On template has no valid tasks returns 409 with scheduled_run. Returns { scheduled_run, run_id }.

### POST /api/schedules/:schedule_id/runs/:scheduled_run_id/dismiss
Missed->dismissed, returns { scheduled_run }.

Error format: { error, code?, scheduled_run? } with 400/404/409 handling. WebSocket events: scheduled_run_update and schedule_update.

## 批量账户设置

所有路由均要求 `Authorization: Bearer <token>`。助记词和设置密码不得进入 MM 响应或日志。操作响应排除顶层 `password` 字段。

### POST /api/account-setup

启动异步操作，以 HTTP `202` 返回操作状态。可选的 `id` 必须为 UUID。在当前进程中，同一 ID 的有效重复请求返回已有操作，不会再次启动。

| 字段 | create | distribute |
|---|---|---|
| `mode` | 必填：`"create"` | 必填：`"distribute"` |
| `id` | 可选 UUID | 可选 UUID |
| `count` | 整数，1–500 | — |
| `start_number` | 可选整数 ≥ 1 | — |
| `timezone` | 字符串，1–100 字符 | — |
| `extension_id` | 字符串，1–200 字符；扩展必须存在且已启用 | — |
| `password` | 字符串，1–500 字符 | — |
| `assign_emails` | Boolean，默认 `true` | — |
| `profile_ids` | — | 可选，含 1–500 个 UUID 的数组 |

创建模式用于连续命名的 `auto_NNN` 配置文件，填写 `name`、`timezone`、`extensions`、`wallet_password`、公开的 `wallet_evm_address` 和 `wallet_sol_address`；启用邮件分配且有可用地址时填写 `email`。缺少可用邮件不代表配置文件未创建，应检查各账户结果。分配模式不创建配置文件，仅填写所选配置文件的空 `email`；省略 `profile_ids` 时处理 email 为空的配置文件。已有邮件不覆盖。MM 检查规范化地址的唯一性，向同一配置文件重复分配已有地址具有幂等性。邮件分配不修改 `email_password`、钱包或社交字段。

初始状态包含 `id`、`mode`、`status: "running"`、`stage: "queued"`、空的 `accounts` 和 `skipped_emails`、`created_at`（ISO 时间戳）。完成时添加 `completed_at`。错误 `400`：请求无效、启动/Python 设置不可用、Core 令牌未初始化或扩展不存在/未启用。接受请求后的错误体现在操作状态中，不会改变已返回的 `202`。

### GET /api/account-setup

HTTP `200` 返回当前进程已知的操作数组，包括已完成的操作；没有操作时为 `[]`。

### GET /api/account-setup/:id

HTTP `200` 返回操作对象；`404` 表示未知操作。两个 GET 路由均读取进程内存；重启 MM 后无法通过这些路由获取旧操作。

GUI 使用 `status`、`stage`、可选的 `error`、`accounts`（`name`、`stage`、可选的 `email` 或 `error`）和 `skipped_emails`（`email`、`reason`、可选的 `owner`）。GUI 处理的最终状态为 `completed`、`partial`、`failed`、`stopped`。HTTP `202` 不代表全部账户已成功完成。

### POST /api/account-setup/:id/stop

无需请求体。HTTP `200` 返回当前状态，含 `stop_requested: true` 和 `stage: "stop_requested"`。这仅确认停止请求，最终结果应通过 GET 获取。错误：`404` 未知操作；`409` 状态已不是 `running`；`400` 启动设置不可用或处理请求时标识符无效。

通用认证错误：`401` 令牌缺失/无效；`503` API 令牌未初始化。错误格式：`{error, code?, details?}`。
