# API MultiManager Server

**Status:** not stable / not implemented yet

Server API is not stable/implemented yet. Target prefix `/api/v1`
is taken from [TS.md](../TS.md). Endpoints appear in this file
only simultaneously with code and tests.

Russian [API.md](API.md) is the primary document. Old desktop API
is archived in [legacy API](legacy/desktop/docs/API.en.md)
and is not the supported server contract.

See [TS.md](../TS.md) for target architecture.

## Log retention (WMM-20261216-02, implemented)

Configurable log cleanup (TS §23.4): the policy is mutable application
config in KV (`system_config`: `log_retention_days`,
`log_retention_max_bytes`, stamp `log_cleanup_last`), **not env** — the
setting survives restarts (TS §26.1). Defaults equal the former
constants: 30 days / 1 073 741 824 bytes (1 GiB) — behaviour does not
change until the first PUT.

**Runtime `GET /api/settings/retention`** — Bearer (global
`authMiddleware`), no query/body:

```
{ log_retention_days: 30,          // 1..3650, integer
  log_retention_max_bytes: 1073741824,  // 10 MiB..1 TiB, integer
  last_cleanup: null | { at: ISO8601, removed: int, freed_bytes: int } }
```

**Runtime `PUT /api/settings/retention`** — partial body (present keys
are validated and stored, the rest untouched); out of range /
non-integer / empty body → **400 `INVALID_RETENTION`** with the bound
in the message. Response — the same DTO as GET.

**Runtime `POST /api/settings/retention/run`** — manual run, body must
be empty (`{}`), otherwise 400; response
`{removed, freed_bytes, skipped_active, last_cleanup}`. A concurrent
run (single-flight) → **409 `CLEANUP_IN_PROGRESS`**. Cleanup also runs
on boot and on a 24 h loop (interval is a constant, not a setting).

The engine (`cleanupLogs`, `src/logger/index.js`) upholds the §23.4
invariants: candidates are directories under `logs/runs/` (the removal
unit is a directory — same semantics as the former `cleanupRunLogs`)
and `profile_*.log`; `core.log*` and `profiles/` are never candidates;
active exceptions are read from the DB (non-terminal runs
`queued|running|cancelling|waiting_lease|starting_browser`, profiles
`starting|running`) and are never removed by the age pass nor the size
cap (`skipped_active`); removal only inside realpath(log root),
symlink → skip (an outside victim survives the pass); `freed_bytes` is
the sum of stat sizes **before** rm (recursive sum for a directory);
age cutoff by days, then the size cap removes the oldest entries until
the total fits `log_retention_max_bytes`. Responses carry no file
paths.

**CP `GET /api/v1/settings/retention`** — `requireSession` (anonymous
→ 401), no query → 400 `INVALID_RETENTION`, no CSRF (GET); upstream is
gateway-op `getLogRetention` (GET, 5000 ms timeout, 16 KiB cap);
down/malformed/out-of-range → **502 `RUNTIME_UNAVAILABLE`** (not 503:
the runtime is alive, the snapshot just could not be read); audit
`log_retention_read`.

**CP `PUT /api/v1/settings/retention`** — `requireSession` + CSRF
(otherwise 403); validation happens **before** the upstream call
(invalid → 400 `INVALID_RETENTION`, no request sent); gateway-op
`updateLogRetention` (PUT, 5000 ms); upstream errors are relayed: 400
→ 400 `INVALID_RETENTION`, 409 → 409 `CLEANUP_IN_PROGRESS`,
down/timeout → 502 `RUNTIME_UNAVAILABLE`; audit `log_retention_update`.

**CP `POST /api/v1/settings/retention/run`** — `requireSession` + CSRF,
non-empty body → 400 `INVALID_RETENTION`; gateway-op `runLogCleanup`
(POST, 30000 ms timeout, body only `{}`); upstream 409 → 409
`CLEANUP_IN_PROGRESS`, down → 502 `RUNTIME_UNAVAILABLE`; response
`{removed, freed_bytes, skipped_active, last_cleanup}`; audit
`log_retention_run`. All three op-paths are a literal allowlist
(`isAllowedRetentionPath/Method`) and are not merged into the generic
`requestRuntime` map.

CP access is session-owner, **not** admin-only: the GUI card is visible
to every role. GUI: Settings → **Log retention** card (input-number
days 1..3650 and MiB 10..1048576, Save, Clean now, last_cleanup row,
409 → warning), store `log-retention.js`, i18n en/ru/zh; no
auto-polling.

## System status (WMM-20261216-01, implemented)

Diagnostics metrics snapshot (TS §23.3 Metrics MVP): two read-only
endpoints; `/health` is untouched (§21.1 — health discloses the minimum).

**Runtime `GET /api/internal/system/stats`** — Bearer (global
`authMiddleware`, same internal class as `proxy-ops`), no query/body,
mounted at `/api/internal/system` in `core/app.js`. Response — exactly
these keys; values are numbers or `null`, states are schema enums:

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

Every block is collected independently (own try/catch): one broken source
yields `null` for that block, never 500. `disk` uses `fs.statfs`
(unavailable → `null`, not an error); `process` is process-level,
container-level CPU is out of scope.

**CP `GET /api/v1/system/status`** — `requireSession`, admin only
(otherwise `403 FORBIDDEN`), no query (`400 INVALID_STATUS_INPUT`), no
CSRF (GET); audit `system_status_read` carries only userId/correlation/
result. Response (allowlist serializer `system-serializers.js`, a pure
function: numbers/enums/ISO only — no paths, env or error strings):

```
{ collected_at, version, degraded: bool,
  control_plane: { runtimes:{absent,starting,running,stopping,failed},
                   runtime_crash_count, dispatch:{slots_used,slots_max,paused,heartbeat_age_ms|null},
                   streams:{active}, process:{...}, disk:{cp_total_bytes,cp_free_bytes} },
  runtime: <FR1 snapshot> | null,
  runtime_status: absent|starting|running|stopping|failed,
  runtime_error: 'RUNTIME_UNAVAILABLE'|null }
```

- `degraded = runtime === null || runtimes.failed > 0 || slots_max === 0`.
- The runtime part goes through the typed gateway op `systemStats`
  (`GET /api/internal/system/stats`, Bearer, 5000 ms timeout, 16 KiB
  response cap); upstream down/malformed → **200** with `runtime: null` +
  `runtime_error` (never 409/5xx — metrics matter most when everything is
  broken, AC3), unlike CRUD routes.
- `runtime_crash_count` is the persistent `cp_system_config` KV,
  incremented in `registry.setState` on the transition **into** `failed`
  from another state (a repeated `failed→failed` does not double-count).
- `heartbeat_age_ms` = now − the freshest `cp_runner_heartbeat.updated_at`;
  `tick_age_ms`/`pending_occurrence_lag_ms` come from the runtime KV
  `scheduler_last_tick_at` (stamped at the end of a successful `tick()`)
  and non-terminal occurrences respectively.
- Snapshot semantics: terminal `browser_instances` rows are pruned
  (20/profile), so `failed` counters and `durations.*` describe the
  current snapshot / recent rows, not cumulative history.
- GUI: Settings → **System status** section (admin, no auto-polling,
  Refresh button, `degraded` → warning), store `system-status.js`,
  i18n en/ru/zh.

## Proxy export (WMM-20261214-01, implemented)

`GET /api/v1/proxies/export/text` and `GET /api/v1/proxies/export/json`
(session, GET without CSRF, query → `400 INVALID_PROXY_INPUT`) serve the
caller's own proxy list as a download. Both routes are assembled by the
control plane on top of the existing `listProxies` upstream — no new
gateway op, runtime route or error code: a non-running registry stops them
before upstream contact with `409 RUNTIME_NOT_READY`, a malformed upstream
maps to `503 RUNTIME_UNAVAILABLE`.

- `text` → `200 text/plain; charset=utf-8`: one line per proxy,
  `type://user:pass@host:port` (or `type://host:port` without auth),
  `\n`-separated with a trailing newline; empty list → 200 with an empty
  body;
- `json` → `200 application/json; charset=utf-8`: an array of records with
  exactly six keys `{type, host, port, username, password, is_active}`;
  empty list → `[]`;
- both: `Content-Disposition: attachment; filename="webmm-proxies-YYYY-MM-DD.txt|.json"`
  (UTC date only) and `Cache-Control: no-store`.

Security: this is the same owner-scoped read DTO as
`GET /api/v1/proxies`; `proxy_rotation_url`, `last_ip`, `location`, ids and
timestamps are never included; credentials stay out of logs, audit, errors
and URLs (audit `proxy_export` carries only `{format, result}`); no outbound
network calls happen during export. The text format round-trips through
`POST /api/v1/proxies/import` for standard credentials and DNS/IPv4 hosts —
JSON is the exact copy. GUI: an **Export** dropdown (Text/JSON) on the
Proxies page downloads the file via the `exportProxies` store action.

## Bulk check selected (WMM-20261215-01, implemented)

`POST /api/v1/proxies/check-selected {proxy_ids}` (session + CSRF, no
query, strict zod body: 1..1000 positive canonical integers, unknown keys
and an empty array → `400`, 64 KiB byte limit; duplicates are deduplicated
keeping first-occurrence order) fans out over the **existing** `checkProxy`
gateway op — no new gateway op, runtime route, error code or migration.
Negatives (session → CSRF → query → body validation → `profileContext`
`409 RUNTIME_NOT_READY`) all happen before any runtime contact.

- `200` with exactly six keys `{results, selected_count, checked_count,
  ok_count, failed_count, truncated}`; each result has exactly five keys
  `{id, ok, ip, timezone, error}` in input order;
- the control plane runs a pool of 5 concurrent probes with a **120s
  response deadline** (per-op gateway timeout 45s): what did not fit
  returns `truncated: true` and is left out of `results`;
- per-id mapping: `404 PROXY_NOT_FOUND` (stale row) and `502` (rotation /
  transport) become `ok:false` elements without failing the batch; any
  other status, timeout, connect failure or malformed body fails closed
  with `503 RUNTIME_UNAVAILABLE`.

Security: probes go only to the session owner's own runtime (foreign ids →
per-id `PROXY_NOT_FOUND`, owner-scoped, same outbound threat model as the
single check); the response is an allowlist with no credentials,
`proxy_rotation_url`, `last_ip`, hosts or ports; audit
`proxy_check_selected` carries counters only. GUI: row checkboxes plus a
**Check Selected** button on the Proxies page; success toast with
counters, an extra warning when `truncated` (selection is kept so the tail
can be re-run), then `fetchAll`.

## Runs history list (WMM-20261212-01)

`GET /api/v1/runs?limit=&offset=` (session, GET without CSRF, no audit —
read-only, like the detail route) serves one bounded history page:

- the query is strictly `limit`/`offset`: canonical unsigned integers (no
  leading zeros), `limit` 1..100 (default 20), `offset` 0..999999
  (default 0); any extra or invalid key → `400 INVALID_RUN_INPUT`;
- response `200 { "runs": [RunSummary], "total": <all runs> }` — `total`
  is the server-side global counter, not the page length; order is
  `created_at DESC, id DESC` (the `id` tie-break keeps pages stable when
  `created_at` collides);
- `RunSummary` carries the same fields as the safe DTO **without** `tasks`:
  `{ runId, projectId, profileId, maxParallel, status, createdAt,
  startedAt, completedAt, failure?, retriedFrom? }`; `manifest_snapshot`
  and per-task rows never leave the query layer;
- the upstream call is the gateway op `listRuns` on the path-encoded route
  `/api/automation-runtime/runs/list/:limit/:offset`, so the query-free
  gateway channel invariant is preserved; bounds and canonical form are
  validated in the gateway before substitution and again in the runtime
  route, which also rejects query strings (`400 INVALID_RUN_INPUT`);
- a malformed upstream body → `503 RUNTIME_UNAVAILABLE` (no contract hole).

`failure` normalization (WMM-20261212-01, fix A): the runtime sends either
a bare string (legacy `dto()`) or a `{ code, message }` object; both shapes
are folded into a stable code from the closed control-plane set with the
fixed message, an unknown code buckets to `EXECUTION_FAILED`, and an
invalid shape simply drops the `failure` key. `retriedFrom: null` from the
runtime `dto()` is accepted (fix B): `POST /api/v1/runs` and retry answer
`201` with a valid DTO, and the `retriedFrom` key appears only on retry
runs.

## Run retry (WMM-20261015-01)

`POST /api/v1/runs/:runId/retry` (session + CSRF, empty body required)
retries the failed/timed_out tasks of a terminal run. Retry is a **new run**
(not a continuation): same snapshot object, only the failed profiles,
`maxParallel` inherited from the source. The source run is immutable. The
executor never auto-retries — this route is the only caller of `retryFailed`.

Returns `201` with the new run DTO (same shape as `POST /runs`, plus
`retriedFrom` — source run UUID, present only on retry runs).

- `404 RUN_NOT_FOUND` — run does not exist.
- `409 NO_RETRYABLE_TASKS` — no `failed`/`timed_out` tasks (incl. all-ok
  `completed`).
- `409 RETRY_PROFILE_MISSING` — a failed task's profile was deleted;
  `details.profiles` carries the missing UUIDs.
- `409 RUN_NOT_RETRYABLE` — not in a retryable terminal state: `queued`/
  `running`/`cancelling` (still running) or `cancelled` (deliberate user
  action).
- `400 INVALID_RUN_INPUT` — invalid UUID or non-empty body.
- `409 PROFILE_BUSY` / `PROJECT_SOURCE_CHANGED` / `PROJECT_UNAVAILABLE` —
  from submit.
- `503 RUNTIME_UNAVAILABLE` — runtime unavailable.

**Non-idempotent**: a repeat POST creates another new run (like `POST /runs`).
Auto-retries and retry policies in executor/scheduler are explicitly out of
scope. See [API.md](API.md) for the primary Russian contract.

## Profile data KV (WMM-20261013-01)

Opaque per-profile key-value store for automation state. The runtime stores
the value byte-for-byte as canonical JSON (parse + `JSON.stringify`) and never
interprets it. The only consumer is the automation-v1 executor: it reads the
value through injection into the task `context.json` (field `profileData`,
parsed JSON or `null` when never written); writes happen only through the
Bearer API below. Only `/api/internal/*`; the control-plane `/api/v1` is not
extended; no GUI; no listing. No localhost guard (a deliberate deviation from
MM: all wmm internal routes rely on the global Bearer auth only).

| Method/path | Success | Errors |
|---|---|---|
| `GET /api/internal/profile-data/:profileId` | 200 `{profile_id, value, updated_at}` | 401 without/with a foreign Bearer; 404 `NOT_FOUND` (no profile); 404 `NO_DATA` (no row) |
| `PUT /api/internal/profile-data/:profileId` `{value}` | 200 `{profile_id, updated_at}` | 401; 404 `NOT_FOUND`; 400 `BAD_REQUEST` (missing `value` key / non-object body); 400 `VALUE_TOO_LARGE` |
| `DELETE /api/internal/profile-data/:profileId` | 204 empty | 401; 404 `NOT_FOUND`; 404 `NO_DATA` |

- `value` may be any JSON type (object/array/string/number/boolean/explicit
  `null`); a missing own `value` key → 400. The limit is 262144 UTF-8 bytes of
  canonical JSON, otherwise `400 VALUE_TOO_LARGE` (byte-precise check).
- The PUT response never contains the value; the PUT log carries only
  `{profileId, size}`.
- Deleting the profile cascades the row (`ON DELETE CASCADE`).
- Automation secrets (wallet/tokens) must never be stored in the value
  (documented ban, TS §10.5/§12). The child Python process never receives a
  Bearer token — reads happen only through the `context.json` injection.

## Proxy distribution (WMM-20261013-02)

Background proxy distribution operation (MM P-1 port). The preview check is
parallel and lives in process memory: `POST /preview` answers 202 in
milliseconds, progress is polled, the operation can be stopped, and apply
runs synchronously. The check goes through the same SSRF-guarded primitive
(`src/proxy/index.js`: rotate 10s + sleep 3s + check 10s, fixed target
`api.ipify.org`, rejects private URLs/redirects/10MB); timezone is never
called in preview. Worker pool width `proxy_check_parallel` (1..10, default
5, `GET/PUT /api/settings/automation`, both namings, clamp like the limits),
deadline budget `ceil(N×10s/parallel)+60s` → `truncated:true` on partial
results.

Runtime (global Bearer, `/api/internal/distribute`):

- `POST /preview {mode: used|all[, operation_id: UUID]}` → 202
  `{operation_id, mode, profiles_count, proxy_count, parallel, state}`;
  an active operation → 409 `{error, code:'ALREADY_RUNNING', operation_id}`
  (operation_id is a top-level field).
- `GET /preview/active` → 200 snapshot | 404 `NO_DATA`.
- `GET /preview/:operationId` → 200 snapshot; 404 `NOT_FOUND` unknown.
- `POST /preview/:operationId/stop` → 200 terminal snapshot (idempotent);
  404 unknown.
- `POST /apply {mode, working_proxy_ids}` → 200 `{assigned_profiles,
  used_proxies}`; subset validation (foreign id / empty list) → 400
  `BAD_REQUEST`.

Snapshot: `{operation_id, mode, state(running|completed|stopped),
checked_count, working_count, failed_count, profiles_count, proxy_count,
parallel, truncated, updated_at[, working_proxy_ids]}`. Invariant:
`checked_count == working_count + failed_count`. `working_proxy_ids` only in
terminal states. No response and no log ever contains credentials, proxy
strings or `username/password/rotation_url` (ids/counters only; grep
regression).

Control plane (`/api/v1`, session user, CSRF on POST; five mirror
operations):

- `POST /proxies/distribute/preview {mode}` → 202 passthrough; 409
  `{error:{code:'DISTRIBUTE_ALREADY_RUNNING',...}, operation_id}`;
- `GET /proxies/distribute/preview/active` → 200 | 404 `DISTRIBUTE_NOT_FOUND`;
- `GET /proxies/distribute/preview/:id` (UUID) → 200 | 404 `DISTRIBUTE_NOT_FOUND`;
- `POST /proxies/distribute/preview/:id/stop` → 200 | 404;
- `POST /proxies/distribute {mode, working_proxy_ids≤10000}` → 200 |
  400 `INVALID_PROXY_INPUT`.

Strict validation (zod `.strict()`, enum mode, UUID v4, 64KiB byte limit,
max 10000 ids); every response passes the allowlist serializer
(`src/control-plane/distribute-serializers.js` — ids/counters only).
Anything else from upstream → fallback 503 `RUNTIME_UNAVAILABLE`. The
operation registry is in-memory: a runtime restart loses the operation →
poll 404 → the GUI closes the modal (documented reconcile behavior).
Single-check, timezone, import/rotation, CP settings surface and the axios
timeout change are out of scope (separate slices). GUI: "Distribute" button
(used/all), progress modal (1.5s poll, counters, stop, truncated notice,
resume via `/active` on mount), apply confirm.

## Profile save errors (WMM-20261013-03)

A duplicate email on another profile no longer fails silently. On create or
update (`POST`/`PUT /api/v1/profiles...`) a duplicate email returns
`409 EMAIL_ALREADY_ASSIGNED` with `details: { email, owner: { id, name } }`
(allowlisted: non-empty strings only; anything else is dropped and the field
omitted). The GUI shows "Email is already taken by account \"<name>\"
(<email>)" and the modal stays open. Other 409s stay generic
`PROFILE_CONFLICT`. Backend unchanged (the runtime already returned the 409
with details); the control-plane `sendProfileError` and the GUI error helper
(`gui/src/renderer/utils/profile-errors.js`) were the only layers touched.


## Telegram notifications (WMM-20261014-01, slice 1, implemented)

One-way Telegram notifications on the raw Bot API (no npm dependencies).
Slice 1: `sendMessage` only. Long polling of inbound messages, chat
commands and buttons are slices 2-3; missed-slot notifications are a
separate policy slice. GUI/CP untouched — the configuration is operator
settings via the runtime settings API.

`GET/PUT /api/settings/automation` gained fields (snake-only, same
convention as `proxy_check_parallel`):

- GET exposes `telegram_enabled` (bool), `telegram_has_token` (bool — the
  token is **never** returned, only the presence flag),
  `telegram_chat_ids` (array of string chat ids).
- PUT accepts `telegram_enabled` (bool), `telegram_bot_token` (string
  ≤500 chars, write-only; **an empty string is an explicit token
  reset**, documented), `telegram_chat_ids` (CSV string or array of
  numeric chat ids, max 20 chats, format `^-?\d{5,20}$`, duplicates
  collapsed). Validation errors return 400 with a text reason.
- After a successful write the settings layer calls `telegram.reload()`
  (best-effort try/catch, same pattern as `notifyQueueConfigChanged`):
  the configuration applies without a process restart.

Behavior:

- Enabled + token + chats: exactly one message per chat_id for every run
  finish (any terminal status; dedup by `runId+status`, cap 1000 FIFO);
  one message per scheduler-tick failure with a truncated error
  (≤200 chars).
- Disabled / no token / empty chats — zero network calls (fetch-mock
  count test).
- Messages carry an allowlist only: status, projectId, runId, counters,
  failed tasks with error codes. Never: token, CDP, cookies, env, proxy
  credentials, profile paths (grep tests).
- The token is stored in `system_config` plaintext — same boundary as
  `api_token` (documented deviation from TS §20.4 until external
  production access, recorded in TASK.md).
- The endpoint is the module constant `https://api.telegram.org`, never
  from config or input (SSRF guard). Single egress point in src/
  (`grep -rn "api.telegram.org" src/ | grep -v notify/telegram` is
  empty).
- Notifications are best-effort: a send failure is logged truncated and
  never changes run states or breaks the executor/scheduler.
- Lifecycle: `start()` from bootstrap (next to the scheduler; no-op when
  disabled or no token), `stop()` on the shutdown path — sends cease.
- DB schema unchanged (kv keys `telegram_enabled`,
  `telegram_bot_token`, `telegram_chat_ids` appear on first write).
  Rollback: the keys are harmless; clear the token manually
  (`DELETE FROM system_config WHERE key='telegram_bot_token'`).

In-process events (not WS — the WS contract was not extended):
`run.finished {runId, projectId, profileId?, status, totals:{total,
completed, failed, cancelled}, failedTasks:[{taskId, profileId,
errorCode}]}` from the terminal branch of `_finalizeRun` (the early exit
for already-terminal runs emits nothing — idempotency) and
`scheduler.tick_failed {error}` from the tick catch. Registry
`src/notify/events.js`: synchronous fan-out, subscriber exception
isolation (a foreign throw breaks neither the emit nor other
subscribers), no history.

## Telegram inbound + commands (WMM-20261014-02, slice 2, implemented)

The owner writes to the bot → read-only summaries come back. No new
settings fields, no migrations, no GUI/CP, no WS relay. Slice 3
(buttons, mutations from chat, shared logic with HTTP handlers) is out
of scope.

Commands (text-only, RU; i18n is a follow-up):

- `/status` — active schedules (name + next_fire, up to 10, overflow
  "…and N more") + the latest 5 runs (project, status,
  total/completed/failed task counters, error_code on failure); empty
  DB → an explicit "no runs" line; a read failure degrades the section,
  not the whole reply.
- `/profiles` — running/starting: name + status (up to 30, overflow
  marked), stopped: count only ("Stopped: N").
- `/help` — the three commands with descriptions. Unknown `/command`
  → short hint. Non-command text → silence (no reply, no log).
- The `@botname` suffix is stripped (`/Status@my_bot` = `/status`).

Inbound loop (`getUpdates`):

- Long poll `timeout=30`, `allowed_updates=["message"]` (callback_query
  and buttons are ignored — slice 3); offset = last update_id + 1.
- `update_id` dedup (cap 1000 FIFO): a redelivery after restart does
  not produce a second reply.
- A successful poll resets the backoff; network/API errors back off ×2
  from 1s to 60s; the sleep is abortable — `stop()`/`reload()` return
  immediately instead of waiting up to 60s. A 1s floor between polls
  guards against a hot spin when getUpdates returns instantly (the real
  long poll holds the connection ~30s server-side; the floor is a
  backstop).
- HTTP 401/403 (broken/revoked token) → error log and halt: no further
  requests; restart only via `reload()` (settings PUT or process
  restart).

Security:

- Chat auth = server-side allowlist `telegram_chat_ids` (the client
  cannot choose). A stranger chat_id → zero sends, identical silence
  (no existence oracle); only `{chatId}` is logged — stranger text and
  username are NEVER logged (may contain secrets).
- Commands are read-only structurally: the router
  (`src/notify/commands.js`) receives an injected read-only facade and
  `send`; the module has no db handle
  (`grep -rn "require.*db" src/notify/commands.js` is empty), mutation
  is impossible. `listRecentRuns` in the query layer is a column
  allowlist (id/project_id/status/error_code/created/completed), WITHOUT
  `manifest_snapshot`; the profile projection is id/name/status only.
- Replies ≤4096 (truncated at 4000 + "…"). The token lives only in the
  Bot API URL path; never in messages, logs or errors (grep tests on
  both endpoints).
- The token lives in `system_config` (slice 1). Compromise procedure:
  BotFather → `/revoke` → new token via
  `PUT /api/settings/automation` `telegram_bot_token` (empty string =
  reset, new value = set; a best-effort `reload()` follows the write —
  the halt clears).
- DB schema unchanged. Rollback: remove the loop/commands; slice 1
  keeps sending one-way. Offset/dedup are in-memory, lost harmlessly.

## Missed-slot policy (WMM-20261014-03, implemented)

`missed_policy` on schedules + terminal `skipped` occurrence status.
Precondition for the slice-3 chat buttons ("Run/Dismiss") — without it
there is nothing to attach them to. No Telegram buttons, no offer-flow
change in this slice.

Schedule field (create + PATCH, strict enum, otherwise `400
INVALID_SCHEDULE_INPUT`; default `skip`; returned in the schedule DTO):

- `skip` — every overdue occurrence goes straight to terminal `skipped`.
- `run_once` — exactly one compensating occurrence (the OLDEST) stays
  pending and goes through the ordinary offer path; the rest are skipped.

Classification (runtime tick, AFTER generation, BEFORE the offer stage):

- Overdue = pending occurrence with `planned_start_at < now -
  MISSED_GRACE_MS` (60s constant; 4x the 15s tick cadence) and no run —
  covering both freshly generated catch-up rows and old strays whose
  schedule's `next_fire_at` has already advanced.
- `skip`: all overdue → `skipped`. `run_once`: oldest stays pending
  (ordinary offer → grant → run, no special path), rest → `skipped`.
- Idempotent: `skipped` is terminal, a repeated tick sees no overdue
  pending rows; `next_fire_at` advances as before (UNIQUE(schedule,
  planned_start_at) is the backstop).
- Pre-slice schedule rows read `missed_policy='skip'` (column DEFAULT) —
  same behaviour as before the slice (no compensation).

API surface (no new routes; gateway untouched):

- `POST /api/v1/schedules { ..., missedPolicy? }`,
  `PATCH /api/v1/schedules/:id { ..., missedPolicy? }` — strict
  `skip|run_once` at both CP (fail-fast) and runtime (defense in depth).
- Schedule DTO carries `missedPolicy` (CP `safeScheduleDto` +
  runtime `schedDto`).
- `GET /api/v1/schedules/:id/occurrences` — occurrence statuses now
  include `skipped`; skipped occurrences are never offered (the offer
  query returns pending only) but are visible in the list and the
  per-schedule counters; `getByStatus('skipped')` is the slice-3
  consumer.
- GUI: missed-policy select in the create AND edit schedule modals
  (`skip|run_once`, default `skip`), store passthrough, `skipped` badge
  in the occurrences drawer, i18n ru/en/zh.

DB (both migrations additive, idempotent, in one `migrateTables` pass):

1. `ALTER TABLE automation_schedules_v1 ADD COLUMN missed_policy TEXT
   NOT NULL DEFAULT 'skip' CHECK(missed_policy IN ('skip','run_once'))`
   — additive, no backup gate (ALTER ADD COLUMN is non-destructive),
   integrity_check after.
2. CHECK widening of `automation_schedule_occurrences_v1.status` to add
   `skipped` — SQLite cannot ALTER a CHECK, so rebuild copy→drop→rename
   in one transaction (pattern of `migrateAutomationV1Statuses`): FK OFF
   around the drop (schedule FK must not cascade), rows 1:1, indexes +
   UNIQUE restored, integrity_check + foreign_key_check after. Narrow
   CHECK detected by a static `sqlite_master.sql` read (token
   `'skipped'`), no probe rows. Backup gate (fail-closed, file DBs
   only — `createSchedulerBackupSync` + `checkBackupIntegrity` BEFORE
   the rebuild; memory DBs skip it).

Rollback: revert the code — the column is ignored, old code never
creates `skipped` rows (rows it reads are returned as-is; degrade
documented). No data rollback required (additive + terminal status);
recovery from backup per TS §20/§24.

## Telegram i18n — bot language (WMM-20261015-02, implemented)

The language of every outbound bot message is a single global key
`telegram_lang` (`ru|en|zh`, default `ru`). GUI/CP untouched: the key
is managed through the runtime settings API. Per-chat/per-user language
is impossible by design — chat_id is bound to nothing (raw ids from the
allowlist), so the only source is the server-side config.

- GET `/api/settings/automation` exposes `telegram_lang` as-is; an
  absent key reads as `ru`.
- PUT accepts `telegram_lang` — a **strict lowercase enum**, no
  normalization: `'de'`, `'RU'`, a number, `null` → 400, the value is
  unchanged. After the write the same best-effort `telegram.reload()`.
- Read at every send (`loadConfig` in `_send*`): switching the key
  applies from the next message, no process restart.
- Dictionary `src/notify/i18n.js`: `STRINGS = {ru, en, zh}` (frozen),
  `t(lang, key, params)` — total (unknown key/lang → ru value, still
  missing → the key itself; never throws, never empty). `{name}`
  placeholders; a missing param → `''` (a raw `{name}` never reaches a
  user message).
- All user-facing strings are translated: run finish, tick failure,
  the `/status /profiles /missed /help` commands + unknown-command
  hint, action toasts, button labels, missed texts. Codes/statuses/
  UUIDs/numbers inside strings are never translated (wrapper only).
- `ru` fallback on any garbage in the key: a send never fails.
- Plain text as before: parse_mode/Markdown is not used (translations
  carry no control sequences — tested).
- Logs and audit untouched (not user-facing; grep gate: cyrillic
  outside `i18n.js` only in logger lines).
- DB schema unchanged (kv key `telegram_lang`). Rollback: the key is
  ignored by old code; remove it with
  `DELETE FROM system_config WHERE key='telegram_lang'`.

## Telegram callback buttons (WMM-20261014-04, slice 3, implemented)

The chat became a read + targeted-action console. No new settings
fields, no migrations, no GUI/CP, no WS relay. No internal HTTP paths —
actions run in-process through the shared logic with the HTTP handlers
(no self-HTTP).

The inbound loop is extended: `allowed_updates=["message","callback_query"]`.
Callback data format is `action:UUID` (≤64 bytes Bot API cap; single
build point — `buildButton(action, id)` in `src/notify/buttons.js`,
grep-gated: `callback_data` is composed nowhere else):

| action | Button | Action | Idempotency |
|---|---|---|---|
| `mr` | ▶ Run | in-place re-pend of a skipped occurrence (status→pending, planned=scheduled=now, attempt+1) | conditional UPDATE: `changes==1` → toast "Started via the ordinary offer path" + keyboard removal, `0` → "Already handled" (no repeat strip) |
| `md` | ✖ Dismiss | terminal ack (no DB write) | always the toast "Dismissed" + keyboard removal |
| `sr` | ▶ Start | shared createManualOccurrence (the same row the run-now route creates) | UNIQUE(schedule, planned) → "Already started this minute"; unknown schedule → "Schedule not found" |
| `rs` | ⏹ Stop | cancel through the live-executor holder (the same code as HTTP cancel) | holder null → "Stop unavailable"; terminal run → "Already finished" |
| `rd` | Details | run task table (≤30) as a NEW message | run not found → "Run not found" |
| `rf` | What failed | failed task list (≤30) as a NEW message | none failed → "✅ No failed tasks" |

Every callback: `answerCallbackQuery` ALWAYS first (spinner), then the
action; `mr`/`md` clear the keyboard after a successful terminal action
(`editMessageReplyMarkup` empty — the message text is never edited,
history preserved; an `mr` double-tap → "Already handled" without a
repeat strip); `rd`/`rf` are new messages.

Key invariant (TASK §4): re-pend MUST shift `planned_start_at/scheduled_for`
to now — otherwise the missed classifier skips the occurrence again on
the next tick (the old time). Regression test: the classifier over a
re-pended occurrence → stays pending.

Button attach points:

- Proactive skipped notification: new event `occurrences.skipped
  {scheduleId, skippedIds[]}` from the tick classifier; the notifier
  sends 1 message per schedule (≤5 button pairs + "…and N more"),
  deduped by scheduleId.
- `/status`: [▶ Start] per schedule, [⏹ Stop] per live run,
  [Details]/[What failed] per failed/partial (fail-soft: an invalid id
  skips its button, not the whole reply).
- Failed/partial run finish message: [Details]/[What failed].
- `/missed`: skipped ≤10 with the same pairs; empty → "No missed
  occurrences", no buttons.

Security:

- Chat auth is the same allowlist. A stranger callback → zero actions,
  empty answer, only `{chatId}` logged (callback data is id-only).
- Trash data (wrong format, unknown action, extra segments, >64 bytes)
  → empty answer + ignore; the loop survives.
- Every action re-reads state at execution time (double-tap and races
  with a GUI operator are safe — conditional updates).
- Buttons carry no secrets (id only); replies are allowlisted
  projections (run: id/project/status/tasks with codes; no manifest,
  CDP, paths, tokens, credentials — grep tests).
- Stop goes through the live-executor holder (`router.getActiveExecutor`,
  registered in the lazy `getExecutor`, wired in bootstrap) — the same
  instance the HTTP router drives; without a holder — fail-soft toast.
- Rollback: remove the callback branch; slices 1–2 send and reply as
  before (buttons in old messages answer "already handled"/silence —
  Telegram shows the empty answer, acceptable). Button state is never
  persisted. DB schema unchanged (re-pend uses the existing
  `attempt_count`, `planned_start_at`, `scheduled_for` columns).


## Backup download (WMM-20261014-06, implemented)

Users download their OWN backups (`app_<YYYYMMDD>_<HHMMSS>[-N].db`, from
WMM-20261014-05) through the single control-plane point; the admin
downloads the control plane's own backups. The runtime streams the file
from disk (`createReadStream`, never buffered whole); the control plane
relays a bounded buffer up to 64 MiB; the CP-local admin contour reads
`<WEBMM_CP_DB_PATH dir>/backups` with the same shared module. Restore,
upload, delete and a separate sidecar endpoint are follow-ups, not in
this slice.

User contour (session; registry not running → 409 RUNTIME_NOT_READY
without upstream contact; GET only, no CSRF — safe method, cookies-export
precedent; query strings → 400 INVALID_BACKUP_INPUT):

- `GET /api/v1/backups` → `[{ filename, size, created_at, integrity }]`
  (allowlist serializer; no sidecar → `integrity: 'unknown'`; no other
  names, no paths; the directory is never listed beyond these entries);
- `GET /api/v1/backups/:filename` → binary attachment
  (`Content-Type: application/x-sqlite3`, `Content-Disposition:
  attachment; filename="<same name>"`, `Content-Length`); byte-for-byte
  equal to the file; gateway buffer ≤ 64 MiB, 30s timeout, over → 503
  RUNTIME_UNAVAILABLE.

Admin contour (admin session; non-admin → 403 FORBIDDEN; same query/404
rules):

- `GET /api/v1/operator/backups` → same DTO over the CP directory;
- `GET /api/v1/operator/backups/:filename` → same attachment (streamed
  from disk, unbuffered).

Filename allowlist (shared by all three layers):
`/^app_\d{8}_\d{6}(-\d+)?\.db$/` + realpath containment (a symlink inside
the directory pointing outside is refused). Every failure (regex,
traversal, null byte, absolute path, encoded slash, symlink escape,
missing file) yields an indistinguishable `404 BACKUP_NOT_FOUND` — the
reason is never revealed. No paths, directory names or sidecar contents
appear in any response, log, error or audit; download audit is
`userId + filename + size`.

Audit: `backup_list`, `backup_download`, `backup_admin_list`,
`backup_admin_download`. Errors: `INVALID_BACKUP_INPUT` (400),
`BACKUP_NOT_FOUND` (404), `RUNTIME_UNAVAILABLE` (503). Explicitly NOT
exposed: delete, separate sidecar download, CSRF on GET, S3/offsite,
encryption.

### Backup restore (WMM-20261014-07, implemented)

The reverse road of the export slice: the user uploads a file → stops and
starts the runtime → the process boots on the restored database with a
pre-restore safety copy. Live replacement without a restart is forbidden
by construction (the writer handle only exists after init) — the upload
only stages; the process itself applies it on the next boot BEFORE
initDatabase (runtime) / initControlPlaneDb (CP), when no writer holds
the live database.

Three stage endpoints (all POST, CSRF, raw `application/x-sqlite3`
≤64 MiB; empty body / wrong content-type → `400
INVALID_RESTORE_INPUT`; oversize → `413`):

- `POST /api/v1/backups/restore-stage` — user contour (session + CSRF;
  registry not `running` → `409 RUNTIME_NOT_READY`; binary op through
  the same restricted gateway, 64 MiB limit);
- `POST /api/v1/operator/backups/restore-stage` — admin-local (admin →
  201, otherwise `403`; validation against the `cp_users` table);
- runtime-internal `POST /api/internal/backups/restore-stage` — Bearer
  (not public; reachable only through the gateway).

Validation runs BEFORE storage (a broken staged never breaks the boot):
size>0 → `PRAGMA integrity_check` ok → required application tables
(runtime: `profiles`; CP: `cp_users`). Any failure → `400
INVALID_RESTORE_INPUT`, nothing stored. The staged name is
server-generated (`staged-<YYYYMMDD>_<HHMMSS>[-N].db` in
`<backups>/restore/`); the client filename is never used. Marker
`restore.json` `{filename, requested_at}`; re-upload replaces (one
staged, one marker). Success → `201 {staged, restore_pending: true,
size}`.

Both list DTOs gained `restore_pending: bool` + `pending_filename`
(server-generated staged name or null only).

Apply on boot (boot hook, before init):

- no marker → zero behaviour (bootstrap regression preserved);
- staged verify fail (corruption after upload) → error log, marker
  consumed (no retry on every boot), staged kept for inspection, boot
  on the live database;
- verify ok → pre-restore copy of the live file
  (`<backups>/pre-restore-<stamp>.db`, manually restorable) → replace →
  verify the replaced live: ok → marker consumed, staged removed, normal
  boot; fail → loud error log «restore target failed integrity»
  (pre-restore copy in place, fix manually per DEPLOY.md), boot
  continues (migration fails loudly — observability over zombie boot).

A retention pass on every boot cleans `restore/` older than 7 days
(staged without marker, tmp files, stale markers).

Audit: `backup_restore_stage`, `backup_admin_restore_stage` (userId +
staged name + size, no contents). Errors: `INVALID_RESTORE_INPUT` (400),
`RUNTIME_NOT_READY` (409), `RUNTIME_UNAVAILABLE` (503). Explicitly NOT
exposed: live replacement without a restart, host access, staged delete
from the UI, encryption, choosing among several staged files.
