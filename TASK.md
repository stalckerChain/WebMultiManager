# TASK — WMM-20261010-01: Legacy-вывод из эксплуатации, slice 1 — freeze/disconnect (без дропа схемы)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-10 (Docker smoke PASS обеими флагами, см. §8) |
| Completed | 2026-10-10. Legacy-трафик мёртв при default-флаге (410), v1 autonomous `completed` доказан в Docker, rollback opt-in доказан. |
| Baseline | `f4f17f5` on main (close WMM-20261009-04, review re-proof) |
| Scope | Slice 1: отключить весь legacy automation-трафик (routes unmount → `410 LEGACY_GONE`, legacy scheduler не стартует, `launchRun` ниоткуда не вызывается, GUI не ходит в legacy), НЕ удаляя файлы, таблицы и миграции. Slice 2 (дроп кода/схемы) — отдельный TASK |
| Architecture | Freeze-before-drop: трафик умирает первым, данные и код остаются для тривиального rollback. Один флаг `WEBMM_LEGACY_AUTOMATION_ENABLED` (default `0/off`) управляет маунтами и стартом legacy scheduler; v1-движок (`AutomationV1Executor`, `scheduler-v1*`, `/automation` catalogue) не меняется |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Доказано в 09-04 §15: тик v1 больше не зовёт legacy `launchRun` — autonomous `completed` идёт через `AutomationV1Executor.submitRun`, legacy `runs/run_tasks/projects = 0` после диспатча. Но legacy-поверхность жива и принимает трафик параллельно с v1:

- `src/core/app.js:79-83` монтирует `/api/projects`, `/api/matrix`, `/api/runs`, `/api/internal/runs`, `/api/schedules` (все — legacy desktop-контракт);
- `src/api/runs.js:73-98` `POST /:id/start` зовёт `require('../executor/launcher').launchRun` (stAuto0-протокол: `cwd=stAuto0Path`, Windows-дефолт `~/AI/stAuto0/venv/Scripts/python.exe`, `launcher.js:15-19`);
- `src/scheduler/index.js:212-214` (poll 15с) и `src/api/schedules.js:288-289` (execute missed) зовут тот же `launchRun`;
- `src/api/projects.js:30-99` `POST /sync` читает `stAuto0/config/projects.py` + `projects/*.py` и пишет в `projects` + `matrix`;
- `src/api/settings.js:37-115` `GET|PUT /automation` читает/пишет `stAuto0_path`/`python_path`/`parallel_limit` и сканирует чужой fs;
- `src/api/account-setup.js:17-50` строит пути внутри stAuto0 и пишет journal-файлы туда же;
- `src/bootstrap.js:167-174` стартует legacy scheduler всегда, `:100-107` делает `resetStaleTasks(db)` по legacy `run_tasks`;
- GUI `stores/automation.js:16-155` и `AutomationMatrix.vue:448,495`, `AutomationScheduler.vue:96` ходят только в legacy endpoints.

Цель slice 1: сделать legacy недостижимым для трафика (API + scheduler + GUI), сохранив байт-в-байт данные, файлы и схему для rollback. Успех = ни один живой путь не может создать/запустить legacy run, а v1 `pending→offered→granted→executing→completed` работает как в 09-04.

Почему не валидация projectName первой (отклонённый вариант): тик идёт с `requireEnabled:false` (09-04 §2), т.е. disabled/битый `projectId` исполнится по расписанию. Это реальная дыра, но она живёт внутри v1-тика и чинится маленьким срезом поверх любого состояния. Legacy-поверхность — наоборот, целый параллельный движок с Windows-путями, fs-сканом и тремя точками `launchRun`; пока он смонтирован, любой аудит/пентест, любой GUI-клик и любой missed-поллинг могут создать stAuto0-процесс в обход v1 lease/snapshot/hash-pin гарантий. Freeze первым уменьшает attack surface и фиксирует «один движок» до того, как мы начнём затягивать policy-гайки в v1.

## 2. Scope

In scope (slice 1 — только disconnect, ноль удалений):

- `src/core/app.js`: за флагом `WEBMM_LEGACY_AUTOMATION_ENABLED` (default off):
  - НЕ монтировать `createProjectsRouter()` → `/api/projects`;
  - НЕ монтировать `createMatrixRouter()` → `/api/matrix`;
  - НЕ монтировать `createRunsRouter()` → `/api/runs`;
  - НЕ монтировать `createInternalRunsRouter()` → `/api/internal/runs`;
  - НЕ монтировать `createSchedulesRouter()` → `/api/schedules`;
  - `settings.js` legacy-плечо: `GET|PUT /automation` (stAuto0-поля) → `410 LEGACY_GONE` либо за тем же флагом; `cloakbrowser-version` и `api-token/regenerate` НЕ трогать;
  - `account-setup.js` (весь роутер — stAuto0-journal) → `410 LEGACY_GONE` за флагом;
  - вместо молчаливого 404 вернуть явный `410 { error, code: 'LEGACY_GONE', docs }` на каждом отключённом префиксе (один tiny stub-middleware, ~15 строк, без бизнес-логики);
  - файлы роутеров/экзекьютора на диске НЕ удалять, экспорты НЕ менять (тесты продолжают их импортировать);
- `src/bootstrap.js`:
  - legacy `scheduler.start()` (`:167-174`) НЕ вызывать при default-флаге (v1-блок `:180-229` не меняется; `deps.skipScheduler` по-прежнему гасит оба; новый флаг гасит только legacy);
  - `resetStaleTasks(db)` (`:100-107`) НЕ вызывать при default-флаге (legacy `run_tasks` больше не пишется — ресетить нечего); `AutomationV1Executor.reconcile()` (`:91-98`) и stale-projection reset (`:79-87`) НЕ трогать;
  - `launchRun`-совместимый параметр в `scheduler-v1-integration.js:44` (`opts.launchRun`, currently unused-compat) — удалить из сигнатуры ИЛИ оставить с deprecation-комментом (на усмотрение реализации, без поведения);
  - `schedules.js:288` и `scheduler/index.js:212` `require('../executor/launcher')` становятся недостижимы после unmount/нестарта — файлы НЕ править, только доказать недостижимость тестом (см. §5);
- `src/executor/launcher.js` + `src/executor/index.js` (`RunExecutor`, queue, `resetStaleTasks`, `notifyQueueConfigChanged`): НЕ удалять, НЕ менять поведение; добавить file-level `@deprecated legacy freeze — unreachable in prod, removal in slice 2` + `logger.warn` на входе `launchRun`/`resetStaleTasks` («called despite freeze») для детекта обходных вызовов в логах;
- GUI (только скрытие, без редизайна):
  - `stores/automation.js` legacy-методы (`fetchMatrix/updateMatrix/createRun/fetchRuns/fetchRun/startRun/cancelRun/retryRun/duplicateRun/fetchProjects/syncProjects/deleteProject/updateProject/fetchSchedules/*Schedule/fetchMissed/executeMissed/dismissMissed`) НЕ удалять; добавить ранний throw/guard `LEGACY_GONE` + консоль-warn, чтобы клики не уходили в сеть молча;
  - `AutomationMatrix.vue`, `AutomationScheduler.vue`, `AutomationScheduler*` routes: скрыть пункты навигации за флагом (`import.meta.env.VITE_LEGACY_AUTOMATION !== '1'`), показать deprecation-баннер «Legacy automation отключён (slice 1). Используйте Projects catalogue + Scheduler v1»;
  - `settings/automation` stAuto0-поля в тех же views (`AutomationMatrix.vue:448,495`, `AutomationScheduler.vue:96` `GET /api/settings/automation`): запрос НЕ отправлять при freeze, показать тот же баннер;
  - i18n `stAuto0*` строки (`ru/en/zh.json:118,229-230,262`) НЕ удалять в этом срезе (чистка — slice 2);
- Тесты:
  - новые: mount-assert (legacy префиксы → 410 при default-флаге, → живы при `WEBMM_LEGACY_AUTOMATION_ENABLED=1`); bootstrap-assert (legacy `start`/`resetStaleTasks` не вызваны при default, вызваны при opt-in); grep-assert «ни один `src/` файл вне `executor/launcher|executor/index|api/{runs,schedules}` не `require`s launcher» (регресс-гейт против новых вызовов);
  - существующие legacy API-тесты (`runs-api`, `projects-api`, `matrix-api`, `api-schedules`, `settings-automation`, `gui-automation-store`, `gui-scheduler`, `automation-full-cycle`) НЕ удалять: перевести на прямой импорт роутера (без `app.js` маунта) либо пометить `describe.skip` с `LEGACY-FREEZE` причиной — роутеры продолжают unit-покрытие, прод-трафик при этом мёртв;
  - `executor*.test.js`, `default-paths.test.js` НЕ трогать (код не менялся);
- Доки: `docs/API.md` (таблица legacy endpoints → `410 LEGACY_GONE`, дата slice 1), `docs/DATABASE.md` (пометка: legacy-таблицы frozen, writers=0, дроп — slice 2), `CHANGELOG.md` (slice 1 entry).

Out of scope (строго slice 2 или отдельные срезы):

- удаление файлов (`launcher.js`, `executor/index.js`, `api/{runs,matrix,projects,schedules,internal-runs,account-setup}.js`, `config/stauto0-config.js`, `scheduler/index.js`);
- дроп/alter схемы (`projects`, `project_profile_config`, `runs`, `run_tasks`, `schedules`, `scheduled_runs`, триггеры `update_projects_timestamp/update_schedules_timestamp`, индексы `idx_runs_*/idx_run_tasks_*/idx_schedules_*/idx_scheduled_runs_*` — `schema.js:20-126`) и чистка `queries.js` (`createRunQueries/createRunTaskQueries/createProjectQueries/createMatrixQueries/createScheduleQueries/createScheduledRunQueries`);
- удаление GUI-кода/i18n/навигации и `settings/automation` stAuto0-полей из схемы API;
- смена caps/executor/arbiter-механики, hold/интервалов, cron UI, WS-push (`schedule_update/scheduled_run_update` broadcast-формат не менять — legacy schedulers просто молчат), revoke из UI, CP-образ дефолт;
- policy-check/валидация `projectName` в v1-тике (отдельный срез `requireEnabled:true` после каталога-валидации; тик-контракт 09-04 не меняется);
- ручной backfill/миграция/удаление исторических legacy-строк (данные остаются как есть).

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Маунты: `src/core/app.js:79 `projects`, :80 `matrix`, :81 `runs`, :82 `internal/runs`, :83 `schedules`, :77-78 `settings/account-setup`. Коммент `:46-51` — CP v1 API в рантайме не монтируется (не трогать).
- Запуск: `src/executor/launcher.js:22-83` `launchRun(runId)` — `getById` → template/pending-checks → `apiToken` required → `resolvePaths` (`stAuto0_path||~/AI/stAuto0`, `python_path||.../python.exe`) → `updateStatus running` → `new RunExecutor(...)` → `executor.start()` fire-and-forget, catch → tasks failed + run partial.
- Вызовы: `src/api/runs.js:91-92` (start), `src/scheduler/index.js:212` (poll `processDueRuns`, `POLL_MS=15000`, `:243-260` start/stop), `src/api/schedules.js:288-289` (execute missed). Тик v1: `src/scheduler/scheduler-v1-integration.js:36-49` — executor уже `AutomationV1Executor`, `launchRun` только unused-compat `:44`.
- Роутеры: `src/api/runs.js:43-62 POST /` (matrix pairs → create+batchInsert), `:73-109 POST /:id/start`, `:111-130 cancel`, `:132-189 retry/duplicate`; `src/api/schedules.js:90-95 missed, 97-102 list, 104-168 create, 170-246 update, 248-265 delete, 267-311 execute, 313-324 dismiss`; `src/api/projects.js:26-28 list, 30-99 sync(stAuto0), 101-109 get, 111-125 put, 127-142 delete(FK409)`; `src/api/matrix.js:22-82 GET/PUT`; `src/api/internal-runs.js:30-60 POST /:id/task-status` (localhost-only, статусы success/failed/running); `src/api/settings.js:37-71 GET /automation(fs-scan), 73-115 PUT /automation(пишет stAuto0_path/python_path/limits, дергает executor queue :107-110)`.
- Bootstrap: `src/bootstrap.js:78-87` stale-projection reset, `:91-98` v1 reconcile, `:100-107` `resetStaleTasks`, `:165-174` legacy start, `:180-229` v1 start (env `WEBMM_USER_ID/API_TOKEN`, kill-switch `WEBMM_SCHEDULER_V1_ENABLED`), `:278-316` shutdown (оба стопа).
- Схема: `src/db/schema.js:20-126 AUTOMATION_TABLES_SQL` (5 таблиц + `project_profile_config` + индексы + 2 триггера); v1 рядом `:163-... automation_runs_v1/automation_run_tasks_v1`. Запросы: `src/db/queries.js` — `createRunQueries/createRunTaskQueries/createProjectQueries/createMatrixQueries/createScheduleQueries/createScheduledRunQueries`.
- GUI: `gui/src/renderer/stores/automation.js` (все методы — legacy префиксы, см. §2); `views/AutomationMatrix.vue:448,495`, `views/AutomationScheduler.vue:96` (`GET /api/settings/automation`); навигация/роуты scheduler/matrix (имена зафиксировать при реализации); `stores/catalogue.js:7` уже v1-only (образец).
- Тесты (менять по §2, не удалять): `tests/unit/{runs-api,projects-api,matrix-api,settings-automation,gui-automation-store,gui-scheduler,executor,executor-queue,executor-runlog,default-paths}.test.js`, `tests/integration/{automation-full-cycle,api-schedules,api-real}.test.js`, `tests/unit/bootstrap-scheduler-v1.test.js:93` (`launchRun` undefined-assert — обновить под новую сигнатуру).
- WS: `broadcast({type:'schedule_update'|'scheduled_run_update'})` в `scheduler/index.js:50-68` и `api/schedules.js:37-44` — формат не менять, после freeze просто не эмитится.

## 4. Required design

### 4.1 Флаг и маунты

```text
env WEBMM_LEGACY_AUTOMATION_ENABLED in {'1','true'} -> legacy ON (rollback-режим)
иначе (unset/''/'0'/'false')                       -> legacy OFF (default, freeze)
```

- `src/core/app.js`: вынести legacy-маунты (`:79-83` + `settings/automation` плечо + `account-setup`) в `mountLegacyAutomation(app, { enabled })`; при `enabled=false` на тех же префиксах — `app.use(prefix, legacyGoneStub)`:
  `410 { error: 'Legacy automation отключён (slice 1 freeze)', code: 'LEGACY_GONE' }` + `logger.warn({prefix})` (без URL/секретов — только префикс).
- `410`, не `404`: 404 молча похож на опечатку и ломает grep-аудит; 410 явно говорит «было, удалено намеренно». Телоgallery: стабильный `code`, человеческий `message` (локализацию делает UI), без секретов в `details`.
- `GET /api/settings/automation` vs `PUT /api/settings/automation`: оба за флагом. Остальные `settings/*` (`cloakbrowser-version`, `api-token/regenerate`) вне флага.
- Control-plane (`scripts/webmm-control-plane.js` + `src/control-plane/*`): НЕ трогать — legacy там не смонтирован; arbiter-протокол не меняется.

### 4.2 Scheduler и bootstrap

```text
default:  legacy scheduler.start() НЕ вызывается; resetStaleTasks НЕ вызывается
opt-in:   оба вызываются как раньше (rollback без пересборки образа — только env)
v1:       всегда как в 09-03/09-04 (kill-switch WEBMM_SCHEDULER_V1_ENABLED отдельно)
```

- Порядок в `runBootstrap` сохранить: DB → projection reset → v1 reconcile → (legacy start — пропущен) → v1 start → server listen. Логи: `info 'Legacy automation scheduler skipped (freeze slice 1)'` при default.
- `shutdown`: legacy `stop()` вызывать безусловно-идемпотентно (как сейчас `:303-307` — `if scheduler.stop`, no-op если не стартовал); v1 stop не менять.

### 4.3 Executor-изоляция и детект обходов

- `launchRun` и `RunExecutor` остаются вызываемыми на уровне модуля (тесты + opt-in прод), но в default-проде ни один импортер кроме мёртвых `runs.js/schedules.js/scheduler/index.js` их не дёргает — а те недостижимы (unmount/нестарт). Любой новый `require('../executor/launcher')` вне allowlist = регрессия (grep-тест в CI).
- Вход `launchRun`/`resetStaleTasks`: первой строкой `logger.warn({ frozen: true }, 'legacy ... called despite freeze')` — чтобы обходной вызов был виден в логах, но поведение (при opt-in) не менялось.

### 4.4 GUI-заморозка

- Навигация: пункты Matrix/Legacy-Scheduler скрыты при `VITE_LEGACY_AUTOMATION!=='1'`; прямые URL-роуты тех же views — редирект на v1 Scheduler/Projects catalogue + баннер.
- Store-guard: каждый legacy-метод первой строкой `throw Object.assign(new Error('LEGACY_GONE'), { code: 'LEGACY_GONE' })` — чтобы ни один клик не ушёл в сеть; unit-тесты store обновить на throw-assert.
- v1-пути (`catalogue.js`, runtime gateway ops, scheduler-v1 UI/индикаторы 09-01/09-02) не менять.

### 4.5 Безопасность и идемпотентность

- Флаг читается один раз на старте процесса (env), не из запроса/БД — пользователь не может включить себе legacy через API.
- Повторные `410` детерминированы; `DELETE/PUT/POST` на legacy не мутируют состояние (stub до роутера).
- Схема без миграций: downgrade = `WEBMM_LEGACY_AUTOMATION_ENABLED=1` + recreate; созданные v1-runs и исторические legacy-строки сосуществуют (FK между ними нет — 09-04 architecture).
- WS-контракт не меняется; `schedule_update/scheduled_run_update` просто перестают приходить (клиент уже умеет REST-resync по TS §19).

## 5. Functional / non-functional requirements

- Холодный стенд default-флага: `GET /api/projects|matrix|runs|schedules/*`, `POST /api/projects/sync|/api/runs|/api/schedules`, `POST /api/runs/:id/start`, `GET|PUT /api/settings/automation`, `*/account-setup*` → все `410 LEGACY_GONE`; `GET /api/v1/projects` (catalogue) и `GET /api/v1/runtime/health` — 200 как раньше.
- run-now v1 на тихом стенде (регрессия 09-04): `pending→offered→granted→executing→completed`, `run_id` заполнен, snapshot pins = `/automation`, legacy `runs/run_tasks/projects/schedules/scheduled_runs` COUNT unchanged до/после (freeze держит writers=0).
- Legacy scheduler молчит: после 2×`POLL_MS` (30с+) ни одного `processDueRuns`-лога (`Scheduler started` отсутствует, `Legacy ... skipped` присутствует); heartbeat v1 alive весь цикл.
- Opt-in rollback: `WEBMM_LEGACY_AUTOMATION_ENABLED=1` + recreate → legacy endpoints снова 200 (smoke одним кейсом, без полного legacy E2E).
- GUI: legacy-пункты скрыты, прямые URL редиректят, store-методы throw `LEGACY_GONE` без сетевых вызовов (assert на mock client: 0 http-calls).
- Ноль новых секретов/мастер-ключей; логи без proxy-cd/токенов/cookie (существующие redaction-тесты не ломать).

## 6. Migration and rollback

Схема без изменений (миграций нет; v1-таблицы и legacy-таблицы сосуществуют). Данные не мигрируются и не удаляются. Rollback: `WEBMM_LEGACY_AUTOMATION_ENABLED=1` + recreate рантайма (и CP, если флаг читается там для единообразия — решить при реализации, default везде off). Откат тривиален т.к. код/таблицы/тесты на месте. Slice 2 (drop) потребует отдельной backup/restore-процедуры — здесь её НЕТ.

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Флаг + stub.** `WEBMM_LEGACY_AUTOMATION_ENABLED` хелпер (env-parse в одном месте, unit-covered) + `legacyGoneStub` (410) + `mountLegacyAutomation` в `core/app.js`. Тесты mount-матрицы (off→410 все префиксы, on→200 smoke одним роутером).
2. [x] **Bootstrap.** Gated `scheduler.start()` + `resetStaleTasks`; логи skipped; `launchRun`-compat cleanup в `scheduler-v1-integration.js:44`. Тесты `bootstrap-scheduler-v1` обновить/добавить (off: не вызваны; on: вызваны).
3. [x] **Executor-deprecate.** File-level `@deprecated` + warn-first-line в `launchRun`/`resetStaleTasks` (без поведения). Grep-регресс-тест allowlist импортеров launcher.
4. [x] **GUI freeze.** Store-guards + скрытие навигации + баннер/редирект; обновить `gui-automation-store/gui-scheduler` тесты на throw/no-http.
5. [x] **Legacy-тесты в freeze-режим.** `runs/projects/matrix/schedules/settings-automation` API-тесты — прямой импорт роутера (мимо `app.js`) или `skip(LEGACY-FREEZE)`; `automation-full-cycle` — skip с причиной; executor-тесты untouched.
6. [x] **Доки.** `docs/API.md` (410-таблица), `docs/DATABASE.md` (frozen-статус), `CHANGELOG.md`. `ToDo.md` только после acceptance.
7. [x] **Проверки §8.** Suites + lint + build + живой smoke (§5) на dev-стенде default- и opt-in-флагами.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой Linux Docker smoke на approved host (default-образ + пересборка при изменении runtime-кода):

```bash
# default (freeze): legacy префиксы -> 410 LEGACY_GONE (таблица §5), v1 catalogue/health -> 200
# schedule(webmm-fixture) -> run-now -> БЕЗ касаний completed, run_id set,
#   snapshot pins = /automation, legacy COUNTs unchanged, грант released, heartbeat alive
# opt-in (WEBMM_LEGACY_AUTOMATION_ENABLED=1): legacy GET /api/projects -> 200 (smoke rollback)
```

Критерий провала среды (стоп): недоступный daemon/стенд, вендор-блокер CloakBrowser/Xvfb, потребность в схеме/протоколе — фиксировать evidence и стопать, не обходить молча.

### Фактические результаты (2026-10-10, реализация завершена)

**Suites** (`npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js`):
Test Files 1 failed | 116 passed | 1 skipped; Tests 5 failed | 1212 passed | 2 skipped.
5 failures — `tests/unit/profile-path.test.js` (pre-existing baseline, доказано
через `git stash`: те же 5 fail без моих правок). Новые freeze-тесты:
`legacy-freeze-app.test.js` (6), `legacy-freeze-launcher-allowlist.test.js` (2),
`bootstrap-scheduler-v1.test.js` (15, +5 freeze) — все green.
`tests/integration`: 4 failed | 227 passed | 7 skipped; 4 failures —
`control-plane-profiles.test.js` (pre-existing, доказано через `git stash`).

**Lint** (`npm run lint`): 0 errors, 81 warnings (все pre-existing `no-unused-vars`).
Новые файлы — 0 errors.

**Typecheck** (`npm run typecheck`): `TS18003 No inputs were found` —
pre-existing конфиг-проблема (tsconfig include/src без .ts), не связана со slice 1.

**GUI build** (`npm run build --prefix gui`): ✓ built in 11.35s (3379 modules).

**Живой smoke (node-scenario, не Docker — Docker smoke на approved host остаётся
финальным гейтом)**:
- default (freeze): `scripts/smoke-legacy-freeze.cjs` → 25/25 PASS
  (все legacy-префиксы §5 → 410 LEGACY_GONE; v1 health/catalogue/cloakbrowser
  → not-410).
- opt-in (rollback): `scripts/smoke-legacy-freeze-optin.cjs` → 6/6 PASS
  (legacy-роутеры снова смонтированы, не 410).
- Legacy scheduler при default не стартует (лог `Legacy automation scheduler
  skipped (freeze slice 1)`), `resetStaleTasks` не вызывается — unit-asserts
  в `bootstrap-scheduler-v1.test.js`.
- v1 autonomous `completed` не тронут: `scheduler-v1-handoff.test.js` (15),
  `automation-v1.test.js` (21), `control-plane-automation-v1.test.js` (12) green.

### Docker-приёмка (2026-10-10, approved host — финальный гейт §9.1/§9.5 CLOSED)

- Runtime-образ пересобран с freeze-правками (`webmm/user-runtime:wmm-20261010-01`,
  `sha256:379020a4…`), provisioner перезапущен на нём (gotcha: правка
  runtime-кода требует пересборки образа, иначе стенд едет на старом `src/`).
- default (freeze), `scripts/smoke-legacy-freeze.cjs` + `docker exec`
  node-fetch в реальном контейнере: все 9 legacy-префиксов → `410
  LEGACY_GONE` (GET/POST `/api/projects|matrix|runs|schedules`,
  `/api/internal/runs`, `/api/settings/automation` GET+PUT,
  `/api/account-setup`), `/health` + `/api/automation-runtime/*` +
  `cloakbrowser-version` → not-410. **25/25 PASS.** Лог
  `Legacy automation scheduler skipped (count=1)`; stub-warn несут только
  prefix (без URL/секретов).
- `schedule(webmm-fixture) → run-now → БЕЗ касаний`: occurrence `completed`,
  `runId=7e1075a9-afe9-4f82-bedc-5c0513ff0105`, `automation_runs_v1`
  `completed`, `manifestSha256=68869f6f…7938b ==
  sha256(/automation/projects/webmm-fixture/project.json)` (source pinned),
  `entrypointSha256=614ae7fe…0cee3`. Legacy COUNT до/после:
  `{"runs":0,"run_tasks":0,"projects":0,"schedules":0,"scheduled_runs":0}` ==
  equal. Гранты `[]` (released_at=2026-10-09T20:13:19.095Z), heartbeat alive
  (`state=running`). Runtime-лог: `0 × 'called despite freeze'` (обходов нет).
  Лог: `.smoke-reports/legacy-freeze-docker-20261009-201213-1529708.log` —
  `SMOKE RESULT: PASS (25 passes, 0 failures)`.
- opt-in (rollback): `WEBMM_LEGACY_AUTOMATION_ENABLED=1`, свежий контейнер
  (tmpfs /data) → healthy → `GET /api/projects` → 200 (rollback доказан;
  opt-in-контейнер затем удалён).
- `git diff --stat`: 21 файл, 427+/265−; `db/schema.js` не в диффе (`grep -c` → 0).
- Cleanup: тестовые schedule/profile удалены (200/204); 3 лишних smoke-юзера
  disabled, их рантаймы+сети удалены. Стенд оставлен поднятым:
  `webmm-control-plane` (healthy) + `webmm-runtime-79ec1fe2d413` на
  freeze-образе.
- Review re-proof автора: лично перепроверены дифф ожидаемых файлов, lint 0
  errors, focused 38/38, GUI 27, node smoke 25/25 + 6/6, build PASS 10.8s,
  полный unit 1195 passed / 5 failed (все — pre-existing `profile-path`).

## 9. Acceptance criteria

1. Все legacy-префиксы §5 отвечают `410 LEGACY_GONE` при default-флаге; v1 catalogue/health/runs/scheduler — 200 и autonomous `completed` как в 09-04.
2. Legacy scheduler не стартует и `resetStaleTasks` не вызывается при default (логи + unit); при opt-in оба работают (rollback доказан).
3. Ни один `src/`-файл вне allowlist не требует `executor/launcher` (grep-тест green); `launchRun` вне opt-in ни разу не вызван в smoke-логах.
4. GUI не делает legacy http-вызовов (0 calls), навигация скрыта, баннер/редирект на месте.
5. Suites PASS (кроме 5 pre-existing `profile-path` fails baseline 09-04 — сверить через `git stash`), lint 0 errors, build PASS, живой smoke §5 PASS обеими флагами.
6. Схема/данные нетронуты: `git diff --stat` не содержит `db/schema.js` миграций; legacy COUNTs до/после smoke равны.

## 10. Risks and stop conditions

- Скрытые импортеры launcher (WS-handlers, cron-джобы, `account-setup`): grep-тест + smoke-лог `called despite freeze` их выявят; при находке — расширить stub/unmount, НЕ чинить launcher.
- GUI `AutomationMatrix/Scheduler` могут быть точкой входа в missed-execute для операторов: freeze убирает кнопку — предупредить владельца в CHANGELOG, обход только через opt-in env (не через UI).
- `settings PUT /automation` дёргал `notifyQueueConfigChanged/processQueue` (`settings.js:107-110`): при freeze очередь legacy мертва — убедиться, что v1 executor (`automation-v1-executor`) этот колбэк не использует (он не должен; проверить grep'ом, иначе стоп с evidence).
- Шаблонные runs (`status='template'`, FK `schedules.template_run_id→runs.id`): остаются в БД нетронутыми; каскадов не вызывать.
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер, потребность в схеме/протоколе, требование менять caps/холды/арбитр.

## 11. Documentation requirements

`docs/API.md` (legacy-таблица → 410 + код `LEGACY_GONE`), `docs/DATABASE.md` (legacy-таблицы: `frozen since slice 1, writers=0, drop planned slice 2`), `CHANGELOG.md` (slice 1 entry + rollback-инструкция env-флагом). SLO нет. `ToDo.md` — только после acceptance (пометить slice 1 COMPLETED, slice 2 — кандидат).

## 12. Definition of Done

Все критерии §9 с evidence (unit/integration-логи, lint/build-логи, smoke-логи default+opt-in, `SELECT COUNT(*)` до/после). Прод-трафик в legacy невозможен при default-флаге; откат одной env-переменной доказан. Код/таблицы/история на месте для slice 2.

## 13. Follow-ups (не входят — кандидаты slice 2 и соседние срезы)

- Slice 2 drop: удаление файлов/роутеров/экзекьютора/stAuto0-config/legacy-scheduler, дроп таблиц+индексов+триггеров, чистка `queries.js`, GUI/i18n-выпиливание, backup/restore-процедура перед destructive migration (TS §20).
- Валидация `projectName` по каталогу + `requireEnabled:true` в тике (дыра 09-04) — следующий приоритет после freeze.
- Полный cron UI; унификация control-plane тегов; revoke из UI; WS-push scheduler-v1; CP-образ дефолт.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. Точный список GUI-роутов/пунктов навигации legacy (зафиксировать имена файлов при реализации) и текст баннера (RU/EN?).
2. `settings/automation` и `account-setup`: полный unmount vs 410-stub на тех же путях — выбрать один подход для всех legacy-префиксов единообразно.
3. Нужен ли флаг и в CP-процессе (единый helper) или только в runtime `app.js`/`bootstrap.js` — решить при реализации; default везде off.
4. `scheduler-v1-integration.js:44 launchRun` — удалить параметр сейчас или оставить compat до slice 2 (предпочтительно удалить, т.к. 09-04 уже перевёл всех caller'ов).

## 15. Persistent Goal

Довести WMM-20261010-01 slice 1 до green: legacy-трафик мёртв (410), schedulers/executor изолированы, GUI молчит, v1 autonomous `completed` не сломан — всё с доказательствами (mount-матрица, bootstrap-asserts, grep-гейт, lint, build, живой smoke default+opt-in, COUNTs unchanged). После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при недоступной среде, вендор-блокере, потребности в схеме/протоколе или требующем решения расширении scope. Slice 2 НЕ начинать внутри этого среза.
