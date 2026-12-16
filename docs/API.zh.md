# API MultiManager Server

**状态：** 不稳定 / 尚未实现

Server API 尚未稳定/实现。目标前缀 `/api/v1` 取自 [TS.md](../TS.md)。Endpoints 只有在代码和测试同时出现时才会出现在本文档中。

俄语 [API.md](API.md) 是主要文档。旧 desktop API 归档在 [legacy API](legacy/desktop/docs/API.zh.md)，不是受支持的 server contract。

目标架构参见 [TS.md](../TS.md)。

## 日志保留（WMM-20261216-02，已实现）

可配置的日志清理（TS §23.4）：策略是 KV 中的可变应用配置
（`system_config`：`log_retention_days`、`log_retention_max_bytes`、
时间戳 `log_cleanup_last`），**不是 env** — 设置在重启后保留
（TS §26.1）。默认值等于旧常量：30 天 / 1 073 741 824 字节（1 GiB）
— 首次 PUT 之前行为不变。

**Runtime `GET /api/settings/retention`** — Bearer（全局
`authMiddleware`），无 query/请求体：

```
{ log_retention_days: 30,          // 1..3650，整数
  log_retention_max_bytes: 1073741824,  // 10 MiB..1 TiB，整数
  last_cleanup: null | { at: ISO8601, removed: int, freed_bytes: int } }
```

**Runtime `PUT /api/settings/retention`** — 部分 body（提交的键被
校验并保存，其余不动）；超出范围 / 非整数 / 空 body →
**400 `INVALID_RETENTION`**（message 中含边界）。响应与 GET 相同的
DTO。

**Runtime `POST /api/settings/retention/run`** — 手动执行，body 必须
为空（`{}`），否则 400；响应
`{removed, freed_bytes, skipped_active, last_cleanup}`。并发执行
（single-flight）→ **409 `CLEANUP_IN_PROGRESS`**。清理同样在 boot
与 24 小时循环上运行（间隔为常量，非配置）。

引擎（`cleanupLogs`，`src/logger/index.js`）满足 §23.4 不变量：
候选者是 `logs/runs/` 下的目录（删除单位是目录 — 与原
`cleanupRunLogs` 语义相同）和 `profile_*.log`；`core.log*` 与
`profiles/` 永远不是候选者；活跃例外从数据库读取（non-terminal 运行
`queued|running|cancelling|waiting_lease|starting_browser`，档案
`starting|running`），既不被年龄扫描也不被容量上限删除
（`skipped_active`）；只删除 realpath(log root) 之内的路径，
symlink → 跳过（外部的受害文件在清理后完好）；`freed_bytes` 是 rm
**之前**的 stat 大小之和（目录为递归求和）；先按天数截断，再由
容量上限从最旧开始删除直到总量 ≤ `log_retention_max_bytes`。响应
不包含文件路径。

**CP `GET /api/v1/settings/retention`** — `requireSession`（匿名 →
401），无 query → 400 `INVALID_RETENTION`，无 CSRF（GET）；上游为
gateway-op `getLogRetention`（GET，超时 5000 毫秒，上限 16 KiB）；
宕机/格式错误/超范围 → **502 `RUNTIME_UNAVAILABLE`**（非 503：
runtime 存活，只是快照读不出来）；audit `log_retention_read`。

**CP `PUT /api/v1/settings/retention`** — `requireSession` + CSRF
（否则 403）；校验发生在调用上游**之前**（无效 → 400
`INVALID_RETENTION`，请求不发出）；gateway-op `updateLogRetention`
（PUT，5000 毫秒）；上游错误被转发：400 → 400 `INVALID_RETENTION`、
409 → 409 `CLEANUP_IN_PROGRESS`、宕机/超时 → 502
`RUNTIME_UNAVAILABLE`；audit `log_retention_update`。

**CP `POST /api/v1/settings/retention/run`** — `requireSession` + CSRF，
非空 body → 400 `INVALID_RETENTION`；gateway-op `runLogCleanup`
（POST，超时 30000 毫秒，body 仅 `{}`）；上游 409 → 409
`CLEANUP_IN_PROGRESS`，宕机 → 502 `RUNTIME_UNAVAILABLE`；响应
`{removed, freed_bytes, skipped_active, last_cleanup}`；audit
`log_retention_run`。三个 op-path 均为字面 allowlist
（`isAllowedRetentionPath/Method`），不并入通用 `requestRuntime` 映射。

CP 访问为 session-owner，**非** admin-only：GUI 卡片对所有角色可见。
GUI：Settings → **Log retention** 卡片（input-number 天数 1..3650 与
MiB 10..1048576、Save、Clean now、last_cleanup 行、409 → 警告），
store `log-retention.js`，i18n en/ru/zh；无自动轮询。

## 系统状态（WMM-20261216-01，已实现）

诊断指标快照（TS §23.3 Metrics MVP）：两个只读端点；`/health` 不变
（§21.1 — health 只披露最小信息）。

**Runtime `GET /api/internal/system/stats`** — Bearer（全局
`authMiddleware`，与 `proxy-ops` 同类 internal 接口），无 query/请求体，
在 `core/app.js` 中挂载 `/api/internal/system`。响应恰好包含这些键；
值为数字或 `null`，状态为 schema 枚举：

```
{ collected_at,
  browser_instances: {starting,running,stopping,stopped,failed,orphaned},
  leases: {manual:{acquiring,active,releasing,failed}, automation:{...}},
  tasks: {queued,waiting_lease,starting_browser,running,completed,cancelling,cancelled,failed,timed_out},
  runs: {queued,running,completed,partial,cancelling,failed,cancelled,timed_out},
  scheduler: {last_tick_at|null, tick_age_ms|null, pending_occurrence_lag_ms|null, active_schedules},
  durations: {browser_start_avg_ms|null, browser_start_max_ms|null, browser_start_samples,
              task_avg_ms|null, task_max_ms|null, task_samples},
  process: {load_avg_1m, free_mem_bytes, total_mem_bytes, rss_bytes, cpu_user_ms, cpu_system_ms},
  disk: {data_total_bytes, data_free_bytes, logs_total_bytes, logs_free_bytes},
  streams: {bridge_active} }
```

每个块独立采集（各自的 try/catch）：某个来源失败 → 该块为 `null`，
绝不返回 500。`disk` 使用 `fs.statfs`（不可用 → `null`，非错误）；
`process` 为进程级指标，容器级 CPU 不在范围内。

**CP `GET /api/v1/system/status`** — `requireSession`，仅 admin
（否则 `403 FORBIDDEN`），无 query（`400 INVALID_STATUS_INPUT`）、无
CSRF（GET）；audit `system_status_read` 仅含 userId/correlation/result。
响应（allowlist 序列化器 `system-serializers.js`，纯函数：仅数字/
枚举/ISO — 无路径、env 或错误字符串）：

```
{ collected_at, version, degraded: bool,
  control_plane: { runtimes:{absent,starting,running,stopping,failed},
                   runtime_crash_count, dispatch:{slots_used,slots_max,paused,heartbeat_age_ms|null},
                   streams:{active}, process:{...}, disk:{cp_total_bytes,cp_free_bytes} },
  runtime: <FR1 快照> | null,
  runtime_status: absent|starting|running|stopping|failed,
  runtime_error: 'RUNTIME_UNAVAILABLE'|null }
```

- `degraded = runtime === null || runtimes.failed > 0 || slots_max === 0`。
- runtime 部分通过类型化 gateway-op `systemStats`
  （`GET /api/internal/system/stats`，Bearer，超时 5000 毫秒，响应上限
  16 KiB）；上游宕机/格式错误 → **200** 且 `runtime: null` +
  `runtime_error`（绝非 409/5xx — 越是全面故障越需要指标，AC3），
  与 CRUD 路由不同。
- `runtime_crash_count` 是持久化的 `cp_system_config` KV，在
  `registry.setState` 中于**进入** `failed`（来自其他状态）时递增
  （重复的 `failed→failed` 不会重复计数）。
- `heartbeat_age_ms` = now − 最新的 `cp_runner_heartbeat.updated_at`；
  `tick_age_ms`/`pending_occurrence_lag_ms` 分别来自 runtime KV
  `scheduler_last_tick_at`（在成功 `tick()` 结束时写入）与非终态
  occurrence。
- 快照语义：terminal 的 `browser_instances` 行会被清理（每档案 20 条），
  因此 `failed` 计数与 `durations.*` 描述的是当前快照/近期行，而非
  累积历史。
- GUI：Settings → **System status** 区块（admin，无自动轮询，Refresh
  按钮，`degraded` → 警告），store `system-status.js`，i18n en/ru/zh。

## 代理导出（WMM-20261214-01，已实现）

`GET /api/v1/proxies/export/text` 和 `GET /api/v1/proxies/export/json`
（session，GET 无需 CSRF，带 query → `400 INVALID_PROXY_INPUT`）把调用者
自己的代理列表作为文件下载。两个路由由 control plane 基于已有的
`listProxies` 组装 — 没有新增 gateway op、runtime 路由或错误码：registry
非 `running` → 在接触 upstream 之前返回 `409 RUNTIME_NOT_READY`，
malformed upstream → `503 RUNTIME_UNAVAILABLE`。

- `text` → `200 text/plain; charset=utf-8`：每条代理一行
  `type://user:pass@host:port`（无凭据 — `type://host:port`），`\n` 分隔并
  以换行结尾；空列表 → 200 空响应体；
- `json` → `200 application/json; charset=utf-8`：数组元素恰好包含六个键
  `{type, host, port, username, password, is_active}`；空列表 → `[]`；
- 两者均带：`Content-Disposition: attachment; filename="webmm-proxies-YYYY-MM-DD.txt|.json"`
  （仅 UTC 日期）和 `Cache-Control: no-store`。

安全：与 `GET /api/v1/proxies` 相同的 owner-scoped read DTO；从不包含
`proxy_rotation_url`、`last_ip`、`location`、id 和时间戳；credentials 不
进入日志、audit、错误和 URL（audit `proxy_export` 只有 `{format, result}`）；
导出期间没有任何出站网络调用。标准凭据与 DNS/IPv4 主机的 text 格式可经
`POST /api/v1/proxies/import` 往返导入 — JSON 是精确副本。GUI：Proxies
页面上的 **Export** 下拉（Text/JSON）通过 `exportProxies` store action
下载文件。

## 批量检查选中项（WMM-20261215-01，已实现）

`POST /api/v1/proxies/check-selected {proxy_ids}`（session + CSRF，无
query，严格 zod 请求体：1..1000 个正规范整数，未知键和空数组 → `400`，
字节上限 64 KiB；重复 id 去重并保留首次出现顺序）在**已有**的
`checkProxy` gateway op 之上做扇出 — 没有新增 gateway op、runtime 路由、
错误码或迁移。所有否定分支（session → CSRF → query → 请求体校验 →
`profileContext` 的 `409 RUNTIME_NOT_READY`）都发生在接触 runtime 之前。

- `200` 恰好包含六个键 `{results, selected_count, checked_count,
  ok_count, failed_count, truncated}`；每个结果恰好包含五个键
  `{id, ok, ip, timezone, error}`，顺序与输入一致；
- control plane 以 5 个并发探针的池执行，**响应截止 120 秒**（gateway
  单次超时 45 秒）：未完成的部分返回 `truncated: true` 且不进入
  `results`；
- 逐 id 映射：`404 PROXY_NOT_FOUND`（过期行）和 `502`（轮换/传输）变为
  `ok:false` 元素而不使批次失败；其他状态、超时、连接失败或 malformed
  响应一律 fail-closed 返回 `503 RUNTIME_UNAVAILABLE`。

安全：探针只发往会话所有者自己的 runtime（他人 id → 逐 id
`PROXY_NOT_FOUND`，owner-scoped，与单个 check 相同的出站威胁模型）；
响应为 allowlist，不含 credentials、`proxy_rotation_url`、`last_ip`、
主机或端口；audit `proxy_check_selected` 只记录计数器。GUI：Proxies
页面的行复选框 + **Check Selected** 按钮；成功时显示计数结果提示，
`truncated` 时额外警告（保留选中以便重跑剩余部分），随后 `fetchAll`。

## 运行历史列表（WMM-20261212-01）

`GET /api/v1/runs?limit=&offset=`（session，GET 无需 CSRF，不写 audit —
与 detail 路由一样是只读）返回一个有界的歷史页：

- query 严格限定为 `limit`/`offset`：canonical 无符号整数（无前导零），
  `limit` 1..100（default 20），`offset` 0..999999（default 0）；任何多余
  或非法键 → `400 INVALID_RUN_INPUT`；
- 响应 `200 { "runs": [RunSummary], "total": <全部运行> }` — `total` 是
  服务端全局计数器，不是本页长度；顺序为 `created_at DESC, id DESC`
  （`id` 决胜键在 `created_at` 相同时保持分页稳定）；
- `RunSummary` 与 safe DTO 字段相同，**不含** `tasks`：`{ runId,
  projectId, profileId, maxParallel, status, createdAt, startedAt,
  completedAt, failure?, retriedFrom? }`；`manifest_snapshot` 与 task 行
  不会离开查询层；
- upstream 走 gateway op `listRuns`，路径为 path-encoded 的
  `/api/automation-runtime/runs/list/:limit/:offset`，因此「gateway 通道
  无 query」的不变式得以保持；bounds 与 canonical 形式在 gateway 替换前
  校验、并在 runtime 路由中再次校验，runtime 同样拒绝 query
  （`400 INVALID_RUN_INPUT`）；
- upstream 响应畸形 → `503 RUNTIME_UNAVAILABLE`（不留契约空洞）。

`failure` 规范化（WMM-20261212-01，修复 A）：runtime 发送的既可能是裸
字符串（legacy `dto()`），也可能是 `{ code, message }` 对象；两种形态都
被折叠为 control-plane 封闭集合内的稳定码并带固定消息，未知码归入
`EXECUTION_FAILED`，非法形态则直接省略 `failure` 键。runtime `dto()` 中
的 `retriedFrom: null` 被接受（修复 B）：`POST /api/v1/runs` 与 retry
返回 `201` 及合法 DTO，`retriedFrom` 键只出现在 retry 运行上。

## Run retry（WMM-20261015-01）

`POST /api/v1/runs/:runId/retry`（session + CSRF，body 必须为空）重试终止
运行的 failed/timed_out 任务。Retry 是一个**新运行**（不是继续）：相同的
snapshot 对象，仅重试失败的 profile，`maxParallel` 从源运行继承。源运行
不可变。Executor 从不自动重试 — 此路由是 `retryFailed` 的唯一调用者。

返回 `201`，包含新运行 DTO（与 `POST /runs` 相同形状，外加 `retriedFrom` —
源运行 UUID，仅出现在 retry 运行上）。

- `404 RUN_NOT_FOUND` — 运行不存在。
- `409 NO_RETRYABLE_TASKS` — 没有 `failed`/`timed_out` 任务（包括全 ok 的
  `completed`）。
- `409 RETRY_PROFILE_MISSING` — 失败任务的 profile 已删除；
  `details.profiles` 包含缺失的 UUID。
- `409 RUN_NOT_RETRYABLE` — 不在可重试的终止状态：`queued`/`running`/
  `cancelling`（仍在运行）或 `cancelled`（用户主动取消）。
- `400 INVALID_RUN_INPUT` — UUID 无效或 body 非空。
- `409 PROFILE_BUSY` / `PROJECT_SOURCE_CHANGED` / `PROJECT_UNAVAILABLE` —
  来自 submit。
- `503 RUNTIME_UNAVAILABLE` — runtime 不可用。

**非幂等**：重复 POST 创建另一个新运行（与 `POST /runs` 相同）。
executor/scheduler 中的自动重试和重试策略明确不在范围内。主要俄语文档
参见 [API.md](API.md)。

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

## Telegram 通知（WMM-20261014-01，切片 1，已实现）

基于 raw Bot API 的单向 Telegram 通知（无 npm 依赖）。切片 1：仅
`sendMessage`。长轮询接收、聊天命令和按钮为切片 2-3；missed-слот
通知为独立的策略切片。GUI/CP 未改动——配置为操作员设置，通过
runtime settings API。

`GET/PUT /api/settings/automation` 新增字段（snake-only，与
`proxy_check_parallel` 相同约定）：

- GET 暴露 `telegram_enabled`（bool）、`telegram_has_token`（bool——
  令牌 **永不** 返回，仅有存在标志）、`telegram_chat_ids`（字符串
  chat id 数组）。
- PUT 接受 `telegram_enabled`（bool）、`telegram_bot_token`（字符串
  ≤500 字符，只写；**空字符串为显式令牌重置**，已记录）、
  `telegram_chat_ids`（CSV 字符串或数字 chat id 数组，最多 20 个，
  格式 `^-?\d{5,20}$`，去重）。验证错误返回 400 及文本原因。
- 成功写入后设置层调用 `telegram.reload()`（best-effort try/catch，
  与 `notifyQueueConfigChanged` 相同模式）：配置无需重启进程即生效。

行为：

- 启用 + 令牌 + 聊天：每次运行完成（任何终态）向每个 chat_id 发送
  恰好一条消息（按 `runId+status` 去重，cap 1000 FIFO）；每次调度
  tick 失败发送一条带截断错误的消息（≤200 字符）。
- 禁用 / 无令牌 / 空聊天——零网络调用（fetch mock 计数测试）。
- 消息仅包含 allowlist：状态、projectId、runId、计数器、失败任务及
  错误码。绝不包含：令牌、CDP、cookies、env、代理凭据、配置文件路径
  （grep 测试）。
- 令牌以明文存储在 `system_config`——与 `api_token` 相同的边界
  （对 TS §20.4 的有记录偏离，直至外部生产访问，记录于 TASK.md）。
- 端点为模块常量 `https://api.telegram.org`，绝不来自配置或输入
  （SSRF 防护）。src/ 中唯一出口点
  （`grep -rn "api.telegram.org" src/ | grep -v notify/telegram` 为空）。
- 通知为 best-effort：发送失败以截断形式记录，绝不改变运行状态或
  破坏 executor/scheduler。
- 生命周期：`start()` 从 bootstrap（调度器旁边；禁用或无令牌时
  no-op），`stop()` 在 shutdown 路径——发送停止。
- DB 模式未变（kv 键 `telegram_enabled`、`telegram_bot_token`、
  `telegram_chat_ids` 首次写入时出现）。回滚：键无害；手动清除令牌
  （`DELETE FROM system_config WHERE key='telegram_bot_token'`）。

进程内事件（非 WS——WS 契约未扩展）：`run.finished {runId,
projectId, profileId?, status, totals:{total, completed, failed,
cancelled}, failedTasks:[{taskId, profileId, errorCode}]}` 来自
`_finalizeRun` 的终态分支（对已终态的提前退出不发送——幂等），
`scheduler.tick_failed {error}` 来自 tick catch。注册表
`src/notify/events.js`：同步扇出、订阅者异常隔离（外来 throw 既不
破坏发送也不影响其他订阅者）、无历史记录。

## Telegram 接收 + 命令（WMM-20261014-02，切片 2，已实现）

所有者给机器人发消息 → 返回只读摘要。无新设置字段、无迁移、
GUI/CP 与 WS 转发未改动。切片 3（按钮、聊天变更、与 HTTP 处理程序
共享逻辑）不在范围内。

命令（纯文本，RU；i18n 为后续）：

- `/status` — 活跃计划（名称 + next_fire，最多 10 个，超出显示
  「…还有 N 个」）+ 最近 5 次运行（项目、状态、任务总数/成功/失败
  计数、失败时 error_code）；空库 → 明确「无运行」行；读取失败
  只降级该节，不影响整条回复。
- `/profiles` — running/starting：名称 + 状态（最多 30 个，超出
  标注），stopped 仅计数（「已停止：N」）。
- `/help` — 三条命令及描述。未知 `/命令` → 简短提示。非命令文本
  → 静默（无回复、无日志）。
- 剥离 `@机器人名` 后缀（`/Status@my_bot` = `/status`）。

接收循环（`getUpdates`）：

- 长轮询 `timeout=30`，`allowed_updates=["message"]`
  （callback_query 与按钮被忽略——切片 3）；offset = 最后一个
  update_id + 1。
- `update_id` 去重（cap 1000 FIFO）：重启后的重投不产生二次回复。
- 成功轮询重置 backoff；网络/API 错误 backoff ×2，从 1s 到 60s；
  睡眠可中止——`stop()`/`reload()` 立即返回，不等 60s。轮询间 1s
  下限防止 getUpdates 立即返回时的热循环（真实长轮询在服务端
  保持连接约 30s；下限是保险）。
- HTTP 401/403（令牌损坏/吊销）→ 错误日志并 halt：不再请求；
  仅通过 `reload()`（settings PUT 或进程重启）恢复。

安全：

- 聊天认证 = 服务端 allowlist `telegram_chat_ids`（客户端无法
  选择）。陌生 chat_id → 零发送、完全静默（无存在性 oracle）；
  仅记录 `{chatId}`——陌生人的文本与用户名永不记录（可能含
  密钥）。
- 命令在结构上只读：路由（`src/notify/commands.js`）接收注入的
  只读 facade 与 `send`；模块无 db 句柄
  （`grep -rn "require.*db" src/notify/commands.js` 为空），变更
  不可能。查询层的 `listRecentRuns` 为列白名单
  （id/project_id/status/error_code/created/completed），不含
  `manifest_snapshot`；配置文件投影仅 id/name/status。
- 回复 ≤4096（截断至 4000 + 「…」）。令牌仅存在于 Bot API URL
  路径；绝不出现在消息、日志或错误中（对两个端点的 grep 测试）。
- 令牌存于 `system_config`（切片 1）。泄露处理流程：
  BotFather → `/revoke` → 通过 `PUT /api/settings/automation`
  的 `telegram_bot_token` 设置新令牌（空字符串 = 重置，新值 =
  设置；写入后 best-effort `reload()`——halt 解除）。
- DB 模式未变。回滚：移除循环/命令；切片 1 继续单向发送。
  Offset/去重为内存态，无害丢失。

## 错过时隙策略（WMM-20261014-03，已实现）

计划上的 `missed_policy` + 终态 `skipped` 发生项状态。切片 3 聊天
按钮（「执行/忽略」）的前提——没有它就无处挂接。本切片不含
Telegram 按钮、不改 offer 流。

计划字段（create + PATCH，严格枚举，否则 `400
INVALID_SCHEDULE_INPUT`；默认 `skip`；在计划 DTO 中返回）：

- `skip` — 每个过期发生项直接进入终态 `skipped`。
- `run_once` — 恰好一个补偿发生项（最旧的）保持 pending 并走普通
  offer 路径；其余跳过。

分类（runtime tick，生成之后、offer 之前）：

- 过期 = pending 发生项，`planned_start_at < now -
  MISSED_GRACE_MS`（60s 常量；15s tick 节拍的 4 倍）且无 run——覆盖
  新生成的 catch-up 行与旧滞留（其计划的 `next_fire_at` 已前移）。
- `skip`：全部过期 → `skipped`。`run_once`：最旧的保持 pending
  （普通 offer → grant → run，无特殊路径），其余 → `skipped`。
- 幂等：`skipped` 是终态，重复 tick 看不到过期 pending 行；
  `next_fire_at` 照旧前进（UNIQUE(schedule, planned_start_at) 为
  兜底）。
- 切片前计划行读出 `missed_policy='skip'`（列默认值）——与切片前
  行为相同（无补偿）。

API 面（无新路由；gateway 未动）：

- `POST /api/v1/schedules { ..., missedPolicy? }`、
  `PATCH /api/v1/schedules/:id { ..., missedPolicy? }`——CP
  （fail-fast）与 runtime（defense in depth）双重严格 `skip|run_once`。
- 计划 DTO 携带 `missedPolicy`（CP `safeScheduleDto` + runtime
  `schedDto`）。
- `GET /api/v1/schedules/:id/occurrences`——发生项状态现含
  `skipped`；skipped 从不会被 offer（offer 查询仅返回 pending），但
  在列表与按计划计数中可见；`getByStatus('skipped')` 是切片 3 的
  消费者。
- GUI：创建与编辑计划模态框中的 missed-policy 选择器
  （`skip|run_once`，默认 `skip`）、store 透传、发生项抽屉中的
  `skipped` 徽章、i18n ru/en/zh。

DB（两次迁移均为附加、幂等，同一 `migrateTables` 通过内完成）：

1. `ALTER TABLE automation_schedules_v1 ADD COLUMN missed_policy TEXT
   NOT NULL DEFAULT 'skip' CHECK(missed_policy IN ('skip','run_once'))`
   ——附加、无需 backup 门（ALTER ADD COLUMN 非破坏性），之后
   integrity_check。
2. `automation_schedule_occurrences_v1.status` 的 CHECK 扩展以加入
   `skipped`——SQLite 无法 ALTER CHECK，故在单事务中 copy→drop→rename
   重建（`migrateAutomationV1Statuses` 模式）：drop 周围 FK OFF
   （schedule FK 不得级联），行 1:1，索引 + UNIQUE 恢复，之后
   integrity_check + foreign_key_check。窄 CHECK 通过静态
   `sqlite_master.sql` 读取（令牌 `'skipped'`）检测，无 probe 行。
   backup 门（fail-closed，仅 file DB——重建前
   `createSchedulerBackupSync` + `checkBackupIntegrity`；内存库跳过）。

回滚：revert 代码——列被忽略，旧代码从不创建 `skipped` 行（读到
的行原样返回；降级行为已文档化）。无需数据回滚（附加 + 终态
状态）；按 TS §20/§24 从备份恢复。

## Telegram i18n — 机器人语言（WMM-20261015-02，已实现）

机器人所有出站消息的语言为一个全局键 `telegram_lang`
（`ru|en|zh`，默认 `ru`）。GUI/CP 未改动：键通过 runtime settings API
管理。Per-chat/per-user 语言按设计不可能——chat_id 不绑定任何实体
（allowlist 中的原始 id），唯一来源是服务端配置。

- GET `/api/settings/automation` 原样暴露 `telegram_lang`；键缺失时
  读作 `ru`。
- PUT 接受 `telegram_lang`——**严格小写枚举**，不做归一化：`'de'`、
  `'RU'`、数字、`null` → 400，值不变。写入后同样 best-effort
  `telegram.reload()`。
- 每次发送时读取（`_send*` 中的 `loadConfig`）：切换键从下一条消息
  起生效，无需重启进程。
- 词典 `src/notify/i18n.js`：`STRINGS = {ru, en, zh}`（frozen），
  `t(lang, key, params)` 为 total 函数（未知键/语言 → ru 值，仍缺失
  → 键本身；从不抛出、从不为空）。`{name}` 占位符；缺失参数 → `''`
  （原始 `{name}` 绝不进入用户消息）。
- 所有用户可见字符串均已翻译：运行完成、tick 失败、
  `/status /profiles /missed /help` 命令 + 未知命令提示、操作 toast、
  按钮标签、missed 文本。字符串中的代码/状态/UUID/数字永不翻译
  （仅包装）。
- 键中任何垃圾值均回退 `ru`：发送绝不失败。
- 与之前一样纯文本：不使用 parse_mode/Markdown（翻译不含控制序列
  ——有测试）。
- 日志与审计未动（非用户可见；grep 门：`i18n.js` 之外的西里尔字母
  仅出现在 logger 行）。
- DB 模式未变（kv 键 `telegram_lang`）。回滚：旧代码忽略该键；删除：
  `DELETE FROM system_config WHERE key='telegram_lang'`。

## Telegram 回调查询按钮（WMM-20261014-04，切片 3，已实现）

聊天成为读取 + 定向操作控制台。无新增 settings 字段、无迁移、无
GUI/CP、无 WS 转发。无内部 HTTP 路径——操作通过共享逻辑 in-process
执行（与 HTTP 处理程序同一套代码，无 self-HTTP）。

入站循环扩展：`allowed_updates=["message","callback_query"]`。
回调数据格式为 `action:UUID`（≤64 字节 Bot API 上限；唯一构建点——
`src/notify/buttons.js` 的 `buildButton(action, id)`，grep 门禁：
`callback_data` 不在其他任何地方组合）：

| action | 按钮 | 操作 | 幂等性 |
|---|---|---|---|
| `mr` | ▶ 执行 | skipped occurrence 原地重挂起（status→pending，planned=scheduled=now，attempt+1） | 条件 UPDATE：`changes==1` → 提示"已通过普通 offer 路径启动" + 移除键盘，`0` → "已处理"（不重复移除） |
| `md` | ✖ 拒绝 | 终态确认（不写数据库） | 始终提示"已拒绝" + 移除键盘 |
| `sr` | ▶ 启动 | 共享 createManualOccurrence（与 run-now 路由相同的行） | UNIQUE(schedule, planned) → "本分钟已启动"；未知调度 → "调度未找到" |
| `rs` | ⏹ 停止 | 通过活跃 executor 持有者取消（与 HTTP cancel 同一代码） | 持有者为 null → "停止不可用"；终态运行 → "已结束" |
| `rd` | 详情 | 运行任务表（≤30）作为新消息 | 运行未找到 → "运行未找到" |
| `rf` | 失败内容 | 失败任务列表（≤30）作为新消息 | 无失败 → "✅ 无失败任务" |

每个回调：`answerCallbackQuery` 始终最先（转圈），然后执行操作；
`mr`/`md` 在成功终态操作后清除键盘（`editMessageReplyMarkup` 空——
消息文本从不编辑，历史保留；`mr` 双击 → "已处理"，不重复移除）；
`rd`/`rf` 为新消息。

关键不变量（TASK §4）：重挂起必须将 `planned_start_at/scheduled_for`
移到 now——否则错过分类器在下一个 tick 会再次跳过该 occurrence
（时间仍是旧的）。回归测试：分类器作用于重挂起的 occurrence →
保持 pending。

按钮挂载点：

- 主动跳过通知：tick 分类器的新事件 `occurrences.skipped
  {scheduleId, skippedIds[]}`；通知器为每个调度发送 1 条消息
  （≤5 对按钮 + "…还有 N"），按 scheduleId 去重。
- `/status`：每个调度 [▶ 启动]，每个活跃运行 [⏹ 停止]，每个
  failed/partial [详情]/[失败内容]（fail-soft：无效 id 跳过其按钮，
  而非整个回复）。
- failed/partial 运行完成消息：[详情]/[失败内容]。
- `/missed`：skipped ≤10 带相同按钮对；为空 → "无错过项"，
  无按钮。

安全：

- 聊天鉴权 = 同一 allowlist。陌生回调 → 零操作、空 answer，仅记录
  `{chatId}`（回调数据仅 id）。
- 垃圾数据（格式错误、未知 action、多余段、>64 字节）→ 空 answer +
  忽略；循环存活。
- 每个操作在执行时重新读取状态（双击和与 GUI 操作员的竞争安全——
  条件更新）。
- 按钮不携带秘密（仅 id）；回复为 allowlist 投影（运行：
  id/项目/状态/带代码的任务；无 manifest、CDP、路径、token、
  凭据——grep 测试）。
- 停止通过活跃 executor 持有者（`router.getActiveExecutor`，在惰性
  `getExecutor` 中注册，bootstrap 中接线）——与 HTTP 路由驱动的同一
  实例；无持有者时 fail-soft 提示。
- 回滚：移除回调分支；切片 1–2 照常发送和回复（旧消息中的按钮会回复
  "已处理"/沉默——Telegram 显示空 answer，可接受）。按钮状态从不
  持久化。数据库 schema 未变（重挂起使用现有 `attempt_count`、
  `planned_start_at`、`scheduled_for` 列）。

## 备份下载（WMM-20261014-06，已实现）

用户通过单一控制平面端点下载自己的备份
（`app_<YYYYMMDD>_<HHMMSS>[-N].db`，来自 WMM-20261014-05）；管理员下载
控制平面自身的备份。运行时从磁盘流式传输文件（`createReadStream`，
从不整体缓冲）；控制平面以不超过 64 МиБ 的有界缓冲区中继；CP 本地管理
员轮廓用同一共享模块读取 `<WEBMM_CP_DB_PATH dir>/backups`。恢复、上传、
删除以及单独的 sidecar 端点均为后续事项，不在本切片内。

用户轮廓（会话；registry 非 running → 409 RUNTIME_NOT_READY，不联系
upstream；仅 GET，无需 CSRF——安全方法，cookies-export 先例；query →
400 INVALID_BACKUP_INPUT）：

- `GET /api/v1/backups` → `[{ filename, size, created_at, integrity }]`
  （allowlist 序列化器；无 sidecar → `integrity: 'unknown'`；无其他
  名称、无路径；目录仅列出这些条目）；
- `GET /api/v1/backups/:filename` → 二进制附件
  （`Content-Type: application/x-sqlite3`、`Content-Disposition:
  attachment; filename="<同名>"`、`Content-Length`）；与文件逐字节
  一致；网关缓冲区 ≤ 64 МиБ，超时 30с，超出 → 503
  RUNTIME_UNAVAILABLE。

管理员轮廓（admin 会话；非 admin → 403 FORBIDDEN；相同 query/404 规则）：

- `GET /api/v1/operator/backups` → 同一 DTO，读取 CP 目录；
- `GET /api/v1/operator/backups/:filename` → 同一附件（从磁盘流式
  传输，不缓冲）。

文件名 allowlist（三层共用）：`/^app_\d{8}_\d{6}(-\d+)?\.db$/` +
realpath 包含检查（目录内指向外部的符号链接被拒绝）。任何失败（regex、
traversal、null 字节、绝对路径、编码斜杠、符号链接逃逸、文件缺失）
都返回不可区分的 `404 BACKUP_NOT_FOUND`——不透露原因。任何响应、日志、
错误或审计中均无路径、目录名或 sidecar 内容；下载审计为
`userId + filename + size`。

审计：`backup_list`、`backup_download`、`backup_admin_list`、
`backup_admin_download`。错误：`INVALID_BACKUP_INPUT`（400）、
`BACKUP_NOT_FOUND`（404）、`RUNTIME_UNAVAILABLE`（503）。明确不暴露：
删除、单独下载 sidecar、GET 上的 CSRF、S3/offsite、加密。

### 从备份恢复（WMM-20261014-07, implemented）

导出的反向路径：用户上传文件 → 停止并启动 runtime → 进程在恢复后的数据库
上启动，并带有 pre-restore 安全副本。无重启的热替换在构造上被禁止
（writer 句柄仅在 init 后存在）——上传只做 stage；进程本身在下次启动
initDatabase（runtime）/ initControlPlaneDb（CP）之前应用，此时还没有
writer 持有活跃数据库。

三个 stage 端点（全部为 POST、CSRF、raw `application/x-sqlite3` ≤64 MiB；
空正文 / 错误 content-type → `400 INVALID_RESTORE_INPUT`；超限 → `413`）：

- `POST /api/v1/backups/restore-stage` — 用户轮廓（会话 + CSRF；
  registry 非 `running` → `409 RUNTIME_NOT_READY`；二进制 op 经同一
  受限 gateway，64 MiB 限制）；
- `POST /api/v1/operator/backups/restore-stage` — admin-local（admin →
  201，否则 `403`；按 `cp_users` 表校验）；
- runtime-internal `POST /api/internal/backups/restore-stage` — Bearer
  （非公开，仅经 gateway 可达）。

校验在保存之前执行（损坏的 staged 永远不会破坏启动）：size>0 →
`PRAGMA integrity_check` ok → 必需的应用程序表（runtime：`profiles`；
CP：`cp_users`）。任何失败 → `400 INVALID_RESTORE_INPUT`，不保存任何
文件。staged 名称由服务器生成
（`staged-<YYYYMMDD>_<HHMMSS>[-N].db`，位于 `<backups>/restore/`）；
客户端文件名从不使用。标记 `restore.json` `{filename, requested_at}`；
重新上传会替换（一个 staged，一个标记）。成功 → `201 {staged,
restore_pending: true, size}`。

两个 list DTO 均增加了 `restore_pending: bool` + `pending_filename`
（仅限服务器生成的 staged 名称或 null）。

启动时应用（boot 钩子，init 之前）：

- 无标记 → 零行为（保留 bootstrap 回归）；
- staged 校验失败（上传后损坏）→ 错误日志，标记被消费（不再每次启动
  重试），staged 保留以供检查，在活跃数据库上启动；
- 校验 ok → 活跃文件的 pre-restore 副本
  （`<backups>/pre-restore-<stamp>.db`，可手动恢复）→ 替换 → 校验替换后
  的活跃文件：ok → 标记被消费、staged 删除、正常启动；失败 → 响亮的
  错误日志「restore target failed integrity」（pre-restore 副本在位，
  按 DEPLOY.md 手动修复），启动继续（migration 会大声失败——可观测性
  优先于僵尸启动）。

每次启动的 retention 清理 `restore/` 中超过 7 天的文件（无标记的
staged、tmp 文件、过期标记）。

审计：`backup_restore_stage`、`backup_admin_restore_stage`（userId +
staged 名称 + 大小，无内容）。错误：`INVALID_RESTORE_INPUT`（400）、
`RUNTIME_NOT_READY`（409）、`RUNTIME_UNAVAILABLE`（503）。明确不暴露：
无重启热替换、主机访问、从 UI 删除 staged、加密、在多个 staged 中选择。
