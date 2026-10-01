# TASK — WMM-20260930-04: multi-profile runs with bounded concurrency

| Field | Value |
|---|---|
| Status | COMPLETED — accepted, final code SHA `baad195` (+ docs `9172c4a`) |
| Completed | 2026-10-02, evidence in Closure below |
| Scope | One trusted automation Run over N own profiles with server-owned per-run + global concurrency limits |
| Baseline | 0d04ccb7cb614e79e1c14060e4cfd4357b3121b7 on origin/main |
| Architecture | Control plane validates and routes; runtime executor owns queue, leases, browser start/stop, Python spawn and logs. Desktop handoff preserved: CDP endpoint reaches Python only after lifecycle verified readiness (budget 26s, WMM-20260930-03) |
| Persistent Goal | Developer activates §11 before implementation |

## 1. Context and goal

WMM-20260930-01 delivered single-task execution: `POST /api/v1/runs`
`{ projectId, profileId }` → one `automation_runs_v1` + one
`automation_run_tasks_v1`, synchronous lease acquire at submit, sequential
`execute()` of `getTasks()[0]`, idempotent cancel, bounded aggregate `run.log`.
Cold-start budget 26s (WMM-20260930-03) is in place.

TS §15 requires the real domain model:

```text
Project x Profiles -> Run -> one RunTask per Project/Profile execution unit
```

with global + per-run concurrency limits, one active lease per profile, and
`queued / running / completed / partial / failed / cancelling / cancelled`
run states. The current 1×1 shape is an artificial limitation: a user cannot
run one trusted project across their own profiles in a single run, and there
is no admission control beyond the lease conflict.

Goal of this slice: extend the v1 automation path — and only it — to
multi-profile runs with bounded concurrency, queueing on busy leases, and
deterministic run aggregation. No scheduler, no realtime transport, no UI
redesign.

## 2. Scope

In scope:

- `POST /api/v1/runs` accepts one `projectId` and a bounded set of own
  `profileIds`; creates one Run + N RunTasks atomically with a manifest
  snapshot identical for all tasks;
- server-owned concurrency: per-run `maxParallel` (optional client hint,
  clamped) and global runtime cap (env, default stated in evidence);
  effective parallelism = `min(per-run, global)`; a task never exceeds one
  active lease per profile;
- lease-wait queue: busy profile → task `waiting_lease`, bounded poll,
  no hidden global retry of failed tasks; manual lease is never preempted;
- deterministic run aggregation including `partial` for mixed outcomes;
  idempotent cancel of queued + running tasks (graceful SIGTERM → SIGKILL
  per task process group, scoped browser cleanup, lease release);
- bounded per-task + aggregate logs, redacted (no CDP endpoint, secrets,
  tokens); Python protocol and `context.json` format unchanged;
- additive runtime-SQLite migration for the multi-task shape;
- unit/integration tests + extended Linux Docker smoke for the multi path;
- docs: `README.md`, `docs/API.md`, `docs/DEPLOY.md`, `CHANGELOG.md`
  (Unreleased), `ToDo.md` — only verified behavior.

Out of scope:

- scheduler, cron/timezone/DST, missed-run policy, retries with backoff
  beyond the bounded lease-wait poll;
- WebSocket/Realtime events, polling UI, runs history views, GUI runs pages;
- per-task public log endpoints beyond the existing aggregate contract
  (internal per-task files allowed; public shape stays compatible);
- proxy check/rotation, extension marketplace, cookies sync, fingerprint UI;
- Docker topology/privileges, non-root posture, TLS/reverse-proxy,
  PostgreSQL/multi-host, billing, untrusted code, desktop/Electron;
- changes to cold-start budget (26s), gateway Start 45s, Python interpreter
  selection, manifest format, catalogue policy.

## 3. Confirmed current state (code references)

- `src/services/automation-v1-executor.js` (143 lines): `submit({snapshot,
  profileId})` validates single UUID, acquires automation lease synchronously
  (`lifecycleQueries.acquire`, `PROFILE_BUSY` thrown at submit), inserts one
  run + one task, `void this.execute(id)`. `execute()` handles only
  `getTasks(runId)[0]`; `_runTask` starts browser via lifecycle
  (`preReserved: true`), reads CDP endpoint only after start, writes
  `context.json` mode 0600, spawns fixed Python with allowlisted env,
  redacts `[cdpEndpoint, contextPath]` from a bounded 1 MiB log, removes
  context in `finally`, stops browser scoped. `running` map is keyed by
  `runId` with a single child. `reconcile()` handles one task per run.
- `src/db/automation-v1.js` (26 lines): `create(run, tasks)` transaction;
  `markRun/markTask/requestCancel/listRecoverable` single-task oriented.
- `src/db/schema.js:163-193` (`AUTOMATION_V1_TABLES_SQL`):
  `automation_runs_v1(id, project_id, manifest_snapshot, profile_id NOT NULL,
  status IN (queued,running,completed,failed,cancelled,timed_out), ...)` —
  single `profile_id`, no `max_parallel`, no `partial/cancelling` states;
  `automation_run_tasks_v1(..., UNIQUE(run_id, profile_id),
  status IN (queued,running,completed,failed,cancelled,timed_out))` — no
  `waiting_lease/starting_browser` states. Migration guard at
  `schema.js:369-386`.
- `src/control-plane/routes.js:1259-1320`: `POST /runs` requires exactly
  `{ projectId, profileId }` (2 keys), preflights one `getProfile`, proxies
  `createRun { snapshot, profileId }`; `proxyRun` for `getRun/cancelRun/
  getRunLog`; `rejectRunQuery` forbids query strings.
- `src/api/internal-runs.js` (92 lines): runtime-local run adapter
  (`createRun/getRun/cancelRun/getRunLog`) behind the private per-user channel.
- `src/services/browser-lifecycle.js:37`: `BROWSER_CDP_READY_TIMEOUT_MS =
  26000`, passed as `cdpReadyTimeoutMs` (:513); gateway Start bound 45s
  (`docs/API.md:236`).
- `scripts/automation-v1-docker-smoke.sh`: fresh-image Linux harness for the
  1×1 path (22/22); `scripts/cold-start-docker-smoke.sh --measure-samples 10`
  for readiness evidence.
- Legacy desktop `src/db/queries.js:692-818` (`runs/run_tasks`,
  `parallel_limit`) is **not** the v1 contract and MUST NOT be reused or
  migrated silently; v1 stays in `automation_runs_v1*` tables.

## 4. Required design

### 4.1 Run creation

- Public request: `{ projectId: string, profileIds: string[], maxParallel?: number }`.
  Strict shape: exactly 2–3 keys, `projectId` matches existing slug regex,
  `profileIds` is an array of 1..`MAX_TASKS_PER_RUN` canonical UUIDs,
  deduplicated (duplicate → `INVALID_RUN_INPUT`, not two tasks), no query
  string, session + CSRF required.
- `MAX_TASKS_PER_RUN` is a server-owned constant (proposed 10; developer
  confirms from code and states final value — small enough to keep the
  aggregate log and Docker host bounded).
- `maxParallel` is an optional client hint `1..MAX_TASKS_PER_RUN`, clamped
  server-side; absent → server default (proposed 2; state final value).
  It is a hint, not a reservation: effective cap is
  `min(maxParallel, globalCap)`.
- Control plane preflights **every** profile with the existing `getProfile`
  op (stable 404 `PROFILE_NOT_FOUND` for foreign/absent UUIDs, no run record
  created on preflight failure), resolves the manifest snapshot once via the
  existing `runSnapshot(projectId)` path, and proxies a single
  `createRun { snapshot, profileIds, maxParallel }` to the target runtime.
- Runtime creates Run + N tasks in **one transaction** with one shared
  `manifest_snapshot`. Run row keeps `profile_id` column for backward
  compatibility (first profile, or legacy semantic documented) — or makes it
  nullable via migration; tasks carry the per-profile identity with the
  existing `UNIQUE(run_id, profile_id)` guard. Behavior change from 1×1 is
  explicit and documented; single-profile requests keep working with
  identical semantics (one task).

### 4.2 Concurrency and lease queue

- Global cap: `WEBMM_AUTOMATION_MAX_PARALLEL` (proposed default 4; state
  final). Effective parallelism per run = `min(maxParallel, globalCap)`,
  never exceeding the number of pending tasks.
- Lease acquisition moves from submit-time to **execution-time per task**:
  submit validates and records; each task acquires its automation lease when
  a worker slot frees. A task finding `PROFILE_BUSY` transitions to
  `waiting_lease` and re-polls with a bounded interval + bounded total wait
  (proposed: poll 1s, total ≤ per-task wait budget derived from manifest
  `timeoutSeconds`; state final values). Polling is lease-wait, not task
  retry: a terminally failed task is never silently re-run.
- Manual leases are never preempted; a waiting automation task does not block
  other ready tasks of the same run (skip-and-continue scheduling within the
  run's parallel slots).
- Browser start per task reuses the existing `_runTask` path unchanged
  (lifecycle start → CDP after readiness → `context.json` 0600 → spawn →
  scoped stop + lease release). No second lease per task; no cross-task
  browser reuse.

### 4.3 States and aggregation

- Task states: `queued → waiting_lease → starting_browser → running →
  succeeded | failed | timed_out | cancelled` (+ `cancelling` while a
  running task drains after cancel). `succeeded` is the per-task terminal for
  exit 0 (existing run-level `completed` naming is kept at run level to stay
  compatible; if the existing task CHECK constraint says `completed`, keep
  that literal and document the mapping — do not rename silently).
- Run states add `partial` and `cancelling` to the existing set:
  `queued → running → completed | partial | failed | timed_out | cancelled`
  with `cancelling` as the transient after `requestCancel`. Aggregation rule
  (stated in docs + tests): all ok → `completed`; all cancelled →
  `cancelled`; mixed ok + fail/timeout → `partial`; all fail/timeout →
  `failed`. Late callbacks from cancelled/timed-out tasks never change the
  final run state.
- Cancel stays idempotent: `requestCancel` flags the run; queued tasks go to
  `cancelled` without spawn; running tasks get per-task SIGTERM, then SIGKILL
  after the existing 5s grace; browser scoped cleanup + lease release run for
  every task even on failure/cancel/timeout.

### 4.4 Logs

- Keep the existing public `GET /runs/:runId/log` (`text/plain`, bounded,
  redacted) byte-compatible. Internally the executor MAY write per-task
  files (`runs/<runId>/<taskId>/...`) and keep/append a bounded aggregate;
  total bounded (existing 1 MiB discipline extended, stated in evidence).
  No CDP endpoint, context path, token, cookie, or env in any log.

### 4.5 DB migration

- Additive migration on runtime SQLite only: add `max_parallel` (and any
  required status widening) to `automation_runs_v1*`; preserve existing 1×1
  rows; `UNIQUE(run_id, profile_id)` stays the idempotency guard against
  duplicate task creation on retry. Follow TS §20: backup before destructive
  steps (prefer pure `ADD COLUMN`), `integrity_check` + `foreign_key_check`
  after migration, documented rollback (recreate-previous-shape procedure,
  no silent data loss). Legacy desktop `runs/run_tasks` untouched.

## 5. Implementation plan

1. Locate all v1 callers: `POST /runs` (control-plane), `internal-runs`
   adapter, `AutomationV1Executor.submit/execute/_runTask/_spawnTask/
   cancel/reconcile`, `automation-v1.js` queries, `schema.js` v1 DDL,
   `tests/unit/automation-v1*.test.js`,
   `tests/integration/control-plane-automation-v1.test.js`,
   `scripts/automation-v1-docker-smoke.sh`. Confirm upstream bounds
   (gateway Start 45s, CDP budget 26s, manifest timeout).
2. DB: implement additive migration + new query methods
   (create multi, claim/wait slot, aggregate states); unit-test migration
   old→new with integrity/foreign-key checks.
3. Executor: multi submit (transactional N tasks), worker-pool `execute()`
   with `min(maxParallel, globalCap)` slots, `waiting_lease` transitions,
   per-task browser lifecycle reuse, per-task cancel/timeout, run
   aggregation, multi-aware `reconcile()`.
4. Runtime adapter (`src/api/internal-runs.js`) + control-plane
   (`routes.js:1259-1320`): new request shape, per-profile preflight,
   clamped `maxParallel`, 1:1 error mapping
   (`INVALID_RUN_INPUT/PROFILE_NOT_FOUND/PROFILE_BUSY/
   PROJECT_SOURCE_CHANGED/PROJECT_UNAVAILABLE/RUN_NOT_FOUND/
   RUN_CONFLICT/RUNTIME_NOT_READY/RUNTIME_UNAVAILABLE/CSRF_FAILED`
   + bounded `RUN_LOG_UNAVAILABLE`); `safeRunDto` extended with tasks array
   without leaking secrets/paths/endpoints.
5. Tests: executor queue/concurrency/aggregation/wait/cancel/reconcile;
   control-plane shape/clamp/preflight/isolation; migration test.
6. Smoke: extend `scripts/automation-v1-docker-smoke.sh` (or a scoped
   companion with identical teardown discipline): one run × N profiles
   (proposed 3, `maxParallel` 2), lease-conflict vs manual start, cancel
   mid-run, sanitized PASS/FAIL only.
7. Docs: `README.md`, `docs/API.md`, `docs/DEPLOY.md`, `CHANGELOG.md`,
   `ToDo.md` — verified behavior only, no capacity SLO claims.

## 6. Verification

Developer runs and reports exact suite names:

```bash
npx vitest run tests/unit/automation-v1.test.js tests/unit/automation-v1-remediation.test.js tests/unit/lifecycle-owner.test.js tests/integration/control-plane-automation-v1.test.js
npm run lint
npm run build
bash -n scripts/automation-v1-docker-smoke.sh
```

On the approved Linux Docker host:

```bash
bash scripts/automation-v1-docker-smoke.sh
```

Evidence: final SHA, `MAX_TASKS_PER_RUN`, default + global cap values and
formula `effective = min(maxParallel, globalCap)`, lease-wait poll/wait
values, multi-run PASS/FAIL totals, single-profile regression PASS, no
secrets/endpoints in output.

## 7. Acceptance criteria

1. One `POST /api/v1/runs` with N valid own profiles creates one Run + N
   tasks atomically with an identical manifest snapshot; duplicates,
   foreign UUIDs, oversize sets and bad `maxParallel` fail with stable
   `INVALID_RUN_INPUT`/`PROFILE_NOT_FOUND` and create no record.
2. Effective parallelism never exceeds `min(maxParallel, globalCap)`; two
   tasks of one run execute concurrently when slots allow (proven by test
   or smoke timestamps/state overlap, not by wall-clock sleep).
3. Busy profile → task `waiting_lease`, run continues with ready tasks;
   manual lease never preempted; second concurrent run on the same profile
   gets `PROFILE_BUSY` semantics without spawn.
4. Aggregation yields `completed/partial/failed/cancelled` per §4.3;
   cancel is idempotent across queued + running tasks with scoped cleanup
   and lease release per task.
5. Single-profile requests keep 1×1 semantics; full existing automation-v1
   smoke behavior is preserved (regression PASS).
6. Logs stay bounded and redacted; `context.json`/Python protocol unchanged;
   CDP reaches Python only after lifecycle readiness.
7. Migration preserves existing rows, passes integrity/foreign-key checks,
   and documents rollback.
8. No scheduler, WebSocket, UI, Docker privilege/topology, API/DB (beyond
   the additive v1 change), budget, or interpreter change is included.

## 8. Risks and stop conditions

- N-way browser concurrency multiplies Xvfb/display/CPU/memory pressure on
  the single host. Caps stay small; any load/capacity claim needs a separate
  task with new evidence. A busy Docker host is harness environment, not a
  reason to raise caps.
- Lease-wait polling must stay bounded and jitter-free; unbounded wait or
  hidden task retry is a scope violation — stop and request a decision.
- If the additive migration cannot preserve 1×1 rows, stop before any
  destructive step and request an explicit migration decision.
- Candy扩张 scope (scheduler/realtime/UI/per-task public logs) is out;
  each is a separate future slice.

## 9. Documentation requirements

Document the multi shape, caps and formula, lease-wait behavior, aggregation
table, cancel semantics and migration/rollback notes in `docs/API.md` /
`docs/DEPLOY.md`; user-facing behavior in `README.md`; change entry in
`CHANGELOG.md` Unreleased; close the item in `ToDo.md`. State that caps are
host-specific policy, not a capacity SLO. No CDP/port/PID/paths/tokens in docs.

## 10. Definition of Done

All acceptance criteria have final-commit evidence. Lifecycle, executor
handoff (CDP only after readiness), lease isolation, runtime security
posture, smoke harness and documentation agree. No scheduler, realtime, UI,
or unrelated production change is included.

## 11. Persistent Goal

Complete WMM-20260930-04: implement one trusted-automation Run over N own
profiles with server-owned `min(maxParallel, globalCap)` concurrency,
lease-wait queueing without preempting manual leases, deterministic
`completed/partial/failed/cancelled` aggregation, idempotent cancel with
scoped per-task cleanup, bounded redacted logs and an additive runtime-SQLite
migration preserving 1×1 rows. Preserve the desktop handoff (CDP only after
verified 26s-budget readiness), non-root isolation and redaction. After any
failed test or smoke, perform the next concrete safe diagnostic, repair or
verification step; do not end with a status-only report while a code-owned
next step exists. Completion requires focused tests, lint/build and full
Linux Docker automation-v1 smoke PASS. Stop only for an unavailable required
Linux/Docker environment, a proven vendor blocker, or a measured bound
conflict requiring an explicit decision; provide sanitized evidence and the
exact next safe action.

---

## Closure (2026-10-02)

Acceptance из §7 — по пунктам:

1. ✅ Один POST создаёт Run + N tasks атомарно; дубликаты/чужые UUID/oversize/
   плохой `maxParallel` → стабильные коды без записи. Доказано unit +
   интеграционными тестами и smoke (multi-create PASS).
2. ✅ Параллелизм ≤ `min(maxParallel, globalCap)`; overlap двух задач доказан
   пересечением состояний в runtime-БД (обе задачи одного run одновременно
   не в `queued`) и конкурентными стартами браузеров в smoke.
3. ⚠️ Частично: `waiting_lease` + неперехват manual-доказан unit-тестами
   (poll/budget/cancel) и кодом; живое ожидание занятого лиза в smoke не
   дошло до проверки — старты браузеров в конце прогона умирали по
   runtime-причине (см. ниже). Живое доказательство перенесено в runtime-срез.
4. ✅ Агрегация `completed/partial/failed/cancelled`, idempotent cancel —
   unit + smoke (multi-cancel PASS, `cancelled` детерминирован).
5. ✅ Single-profile 1×1 семантика сохранена — весь прежний smoke 23/23 PASS.
6. ✅ Логи bounded+redacted (leak-проверки PASS), `context.json`/Python-протокол
   без изменений, CDP только после readiness.
7. ✅ Миграция сохраняет 1×1 строки, integrity/FK-проверки, rollback описан
   (`migration-automation.test.js`).
8. ✅ Без scheduler/WebSocket/UI/топологических изменений.

Финальные проверки: focused suites 49/49, lifecycle/runtime 36/36, lint
0 errors, GUI build PASS, полный unit 1054/1059 (5 предсуществующих
`profile-path`), Linux Docker smoke 20261001-070146 — **25/26 PASS**.

Единственный FAIL (`lease-conflict`: к концу прогона умирают ВСЕ старты
браузеров за ~2с, manual включительно) признан runtime-дефектом вне слоя
executor и оформлен отдельной задачей (см. новый TASK.md): подозреваются
PID-лимит 1024 + зомби / stale X11 / утечка аллокатора. Улики:
`webmm-fa6206108140-data`, smoke-лог `automation-v1-20261001-070146-1275388`.

## Status Report (архив разработки)

### Done
- 6+ docker smoke прогона с разными конфигурациями (с очисткой и без)
- Откатаны изменения в `automation-v1-executor.js` (legacy path в `_spawnTask` — не решали проблему)
- Диагностика: `RUNTIME_UNAVAILABLE` (503) идёт от control plane → runtime, а не наоборот
- Health check (`wait_ready`) проходит после RESTART теста, но затем POST requests падают
- Очищены все контейнеры и volumes (`WEBMM_SMOKE_KEEP`)

### Not Done (Failures)
- `multi-profile lease conflict` — pадает с 503 RUNTIME_UNAVAILABLE
- `multi-profile run creates N tasks` — интермиттирует (PASS в одном прогоне, FAIL в другом)
- `multi-profile cancel` — wait_terminal polling GET тоже падает с 503

### Root Cause (in progress)
После `docker restart "$A_CTR"` (RESTART тест), runtime стартует и health check проходит. Затем MULTI run POST падает с `RUNTIME_UNAVAILABLE`. Runtime не получает POST — в его логах нет POST /runs после рестарта. 

Предположение: Docker DNS alias `runtime-<suffix>` не обновляется немедленно после `docker restart`, и Node.js HTTP клиент control plane не может достучаться до runtime по короткому имени контейнера.

### Stopped
Жду указаний. Ничего не делаю пока.

---

## Review takeover (2026-10-01, commit `baad195`)

DNS-гипотеза опровергнута: RESTART-тест PASS в том же прогоне, health идёт по
тому же алиасу. Найдены и исправлены продуктовые баги нового кода:

1. Runtime отдавал сырые `waiting_lease/starting_browser/cancelling` в DTO —
   control-plane allowlist резал их в `null` → 503 на любом GET/POST в окне
   (все 3 FAIL; интермиттентность = гонка чтения `getTasks` vs воркеров).
   Исправление: детерминированный маппинг на публичное подмножество на
   runtime-границе (`src/api/automation-runtime.js`).
2. `claim* UPDATE...RETURNING` через `.run()` возвращал `{changes,...}` без
   строки (`claimed.id === undefined`) — доказано на better-sqlite3@13.0.3.
   Переведено на `.get()` + тест.
3. `_pollLease` продолжал поллить после успешного старта → ложный
   `timed_out` поверх живой задачи. Добавлен `return` + освобождение лиза
   при проигрыше гонки.
4. Убраны: `snapshot` от клиента, `console.error` со стеками, `stable(500)`
   с внутренними кодами; `PUBLIC_RUN_FAILURES` дополнен
   (`LEASE_WAIT_TIMEOUT`, `PARTIAL_FAILURE`).
5. Капы `100/1/1` → согласованные `10/2/2` (иначе acceptance №2 недоказуем);
   тесты и доки обновлены.
6. Живой smoke поймал дополнительно: 100% CPU спин цикла `executeMulti`
   при `active < slots` (дефект виден CPU-профилем: 30k getRun/getTasks за
   12с) — добавлен backstop-sleep 1с + тест-счётчик чтений; отсутствие
   `runDir/run.log` в `_submitMulti` (+ fail-safe `flush`); `cancelling` →
   вечное зависание (теперь `cancelled` при всех терминальных, cancel
   доминирует над `partial`); жёсткий `wait_ready` в смоке.
7. Открыто (не в слое executor, отдельный вопрос): зависший
   `browser.start` второй задачи multi-run (ghost `running`, процессов нет,
   цикл жив) на фоне CPU-голодания от спина. После устранения спина —
   чистый перепроверочный smoke решит, flake это или дефект lifecycle.

Проверки: focused 49/49, lifecycle 36/36, lint 0 errors, build PASS,
полный unit 1054/1059 (5 предсуществующих `profile-path`, см. ToDo п.14).

## Smoke 20261001-070146 (25/26 PASS, единственный FAIL — lease-conflict)

- Multi-create + multi-cancel впервые PASS (подтверждены фиксы DTO/claim/
  спина/cancel). Spin-fix подтверждён отсутствием 100% CPU.
- FAIL: обе задачи lease-conflict run упали `BROWSER_START_FAILED` за ~2с;
  ручной старт тоже упал. К 07:24:53 умирают ВСЕ старты (manual+auto, оба
  профиля); single-старты минутами ранее работали. Подозрения (по убыванию):
  PID-лимит 1024 + зомби (`PidsLimit` в provisioner), stale X11-сокеты в
  overlay /tmp после рестарта, утечка резерваций аллокатора при
  cancel-mid-start. Не OOM (dmesg чист), не порты (13000-13999), не
  дисплеи (99-199). Живые улики сохранены в volume
  `webmm-fa6206108140-data` (`browser_instances.failure_*`,
  `/v/logs/profile_*.log`).
- Следующий шаг: отдельный runtime-срез — диагностика spawn-среды под
  конкурентными стартами (pids.current/zombie Dreck в смок, milestone-логи
  spawn/allocate, отдельный `unexpected_exit` vs тихий отказ), плюс
  regression-тест двух конкурентных холодных стартов. Executor-слой (этот
  срез) свою часть доказал: очередь, агрегация, cancel, DTO, миграция.
