# API MultiManager Server

**Status:** not stable / not implemented yet

Server API is not stable/implemented yet. Target prefix `/api/v1`
is taken from [TS.md](../TS.md). Endpoints appear in this file
only simultaneously with code and tests.

Russian [API.md](API.md) is the primary document. Old desktop API
is archived in [legacy API](legacy/desktop/docs/API.en.md)
and is not the supported server contract.

See [TS.md](../TS.md) for target architecture.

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
