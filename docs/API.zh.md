# API MultiManager Server

**状态：** 不稳定 / 尚未实现

Server API 尚未稳定/实现。目标前缀 `/api/v1` 取自 [TS.md](../TS.md)。Endpoints 只有在代码和测试同时出现时才会出现在本文档中。

俄语 [API.md](API.md) 是主要文档。旧 desktop API 归档在 [legacy API](legacy/desktop/docs/API.zh.md)，不是受支持的 server contract。

目标架构参见 [TS.md](../TS.md)。

## Profile data KV（WMM-20261013-01）

每个 profile 的不透明键值存储，用于 automation state。runtime 以规范 JSON
（parse + `JSON.stringify`）逐字节存储该值，从不解释它。唯一消费者是
automation-v1 执行器：通过注入任务 `context.json`（字段 `profileData`，
已解析的 JSON，从未写入时为 `null`）读取该值；写入仅通过下面的 Bearer API。
仅限 `/api/internal/*`；control-plane `/api/v1` 不扩展；无 GUI；无列表接口。
无 localhost guard（与 MM 的有意偏差：wmm 所有 internal 路由仅依赖全局
Bearer 认证）。

| 方法/路径 | 成功 | 错误 |
|---|---|---|
| `GET /api/internal/profile-data/:profileId` | 200 `{profile_id, value, updated_at}` | 401 无 Bearer/错误 Bearer；404 `NOT_FOUND`（无 profile）；404 `NO_DATA`（无行） |
| `PUT /api/internal/profile-data/:profileId` `{value}` | 200 `{profile_id, updated_at}` | 401；404 `NOT_FOUND`；400 `BAD_REQUEST`（缺少 `value` 键 / 非对象 body）；400 `VALUE_TOO_LARGE` |
| `DELETE /api/internal/profile-data/:profileId` | 204 空 | 401；404 `NOT_FOUND`；404 `NO_DATA` |

- `value` 可为任意 JSON 类型（对象/数组/字符串/数字/布尔/显式 `null`）；
  缺少自身 `value` 键 → 400。限制为规范 JSON 的 262144 UTF-8 字节，
  否则 `400 VALUE_TOO_LARGE`（按字节精确检查）。
- PUT 响应从不包含该值；PUT 日志仅包含 `{profileId, size}`。
- 删除 profile 会级联删除该行（`ON DELETE CASCADE`）。
- 严禁在值中存放 automation 密钥（钱包/令牌）（文档化禁令，TS §10.5/§12）。
  子 Python 进程从不获得 Bearer 令牌 —— 读取仅通过 `context.json` 注入完成。

## 代理分配（WMM-20261013-02）

后台代理分配操作（移植 MM P-1）。preview 检查并行执行并驻留在进程内存中：
`POST /preview` 在毫秒级返回 202，进度通过轮询获取，操作可以停止，
apply 同步执行。检查使用相同的 SSRF 防护原语（`src/proxy/index.js`：
rotate 10秒 + sleep 3秒 + check 10秒，固定目标 `api.ipify.org`，
拒绝私有 URL/重定向/10MB）；preview 中从不调用 timezone。工作池宽度
`proxy_check_parallel`（1..10，默认 5，`GET/PUT /api/settings/automation`，
两种命名，clamp 方式与限制相同），截止预算 `ceil(N×10秒/parallel)+60秒` →
部分结果为 `truncated:true`。

Runtime（全局 Bearer，`/api/internal/distribute`）：

- `POST /preview {mode: used|all[, operation_id: UUID]}` → 202
  `{operation_id, mode, profiles_count, proxy_count, parallel, state}`；
  已有活动操作 → 409 `{error, code:'ALREADY_RUNNING', operation_id}`
  （operation_id 是顶层字段）。
- `GET /preview/active` → 200 快照 | 404 `NO_DATA`。
- `GET /preview/:operationId` → 200 快照；未知 → 404 `NOT_FOUND`。
- `POST /preview/:operationId/stop` → 200 终止快照（幂等）；
  未知 → 404。
- `POST /apply {mode, working_proxy_ids}` → 200 `{assigned_profiles,
  used_proxies}`；子集验证（外来 id / 空列表）→ 400 `BAD_REQUEST`。

快照：`{operation_id, mode, state(running|completed|stopped),
checked_count, working_count, failed_count, profiles_count, proxy_count,
parallel, truncated, updated_at[, working_proxy_ids]}`。不变式：
`checked_count == working_count + failed_count`。`working_proxy_ids`
仅出现在终止状态。任何响应和日志都不包含凭据、代理字符串或
`username/password/rotation_url`（仅 ids/计数；grep 回归）。

控制面（`/api/v1`，会话用户，POST 需要 CSRF；五个镜像操作）：

- `POST /proxies/distribute/preview {mode}` → 202 直通；409
  `{error:{code:'DISTRIBUTE_ALREADY_RUNNING',...}, operation_id}`；
- `GET /proxies/distribute/preview/active` → 200 | 404 `DISTRIBUTE_NOT_FOUND`；
- `GET /proxies/distribute/preview/:id`（UUID）→ 200 | 404 `DISTRIBUTE_NOT_FOUND`；
- `POST /proxies/distribute/preview/:id/stop` → 200 | 404；
- `POST /proxies/distribute {mode, working_proxy_ids≤10000}` → 200 |
  400 `INVALID_PROXY_INPUT`。

严格验证（zod `.strict()`、枚举模式、UUID v4、64KiB 字节限制、最多
10000 个 id）；每个响应都通过 allowlist 序列化器
（`src/control-plane/distribute-serializers.js` — 仅 ids/计数）。
上游的其他情况 → fallback 503 `RUNTIME_UNAVAILABLE`。操作注册表是内存中的：
runtime 重启会丢失操作 → poll 404 → GUI 关闭模态框（已记录的 reconcile
行为）。single-check、timezone、import/rotation、CP 设置界面和 axios
超时更改不在范围内（独立切片）。GUI：\"分配\"按钮（used/all）、进度模态框
（1.5秒轮询、计数、停止、截断通知、mount 时通过 `/active` 恢复）、
apply 确认。

## 配置文件保存错误（WMM-20261013-03）

其他配置文件上的重复邮箱不再静默失败。创建或更新
（`POST`/`PUT /api/v1/profiles...`）时，重复邮箱返回
`409 EMAIL_ALREADY_ASSIGNED`，带 `details: { email, owner: { id, name } }`
（allowlist：仅非空字符串；其余字段被丢弃并省略该字段）。GUI 显示
「邮箱已被账号 \"<name>\"（<email>）占用」，模态框保持打开。其他 409
仍为通用 `PROFILE_CONFLICT`。后端未改动（runtime 原本就返回带 details
的 409）；仅改动控制面 `sendProfileError` 与 GUI 错误辅助函数
（`gui/src/renderer/utils/profile-errors.js`）。
