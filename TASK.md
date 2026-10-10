# TASK — WMM-20261010-04: Legacy-вывод из эксплуатации, slice 2 — дроп кода и схемы

| Field | Value |
|---|---|
| Status | COMPLETED — 2026-10-10/11, реализовано с review re-proof и стендовым evidence (`.smoke-reports/wmm-20261010-04-slice2-evidence.md`) |
| Baseline | `e5f0536` on main (close WMM-20261010-03 offer-time policy-check) |
| Scope | Удаление всего, что slice 1 (10-01) заморозил: dead-роутеры, `launcher.js`, `RunExecutor`, `stauto0-config.js`, legacy `scheduler/index.js`, flag/stub/freeze-проводка, legacy-тесты, GUI-хвосты — плюс дроп legacy-таблиц с backup-процедурой по TS §20. Живая slot-очередь выделяется в отдельный модуль без смены поведения |
| Architecture | Split-before-delete: сначала извлечь живое (`acquireProfileSlot` + queue-core) в новый модуль с теми же инвариантами, доказать тестами паритет, только потом удалять файлы и схему. Схема — последней, после zero-writer proof и backup. Ни одного нового поведения, кроме исчезновения legacy-поверхности |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Slice 1 доказал нулевой legacy-трафик (410-матрица 25/25, `COUNTs` неизменны, opt-in rollback проверен). Замороженное лежит мёртвым грузом: stAuto0-протокол с Windows-путями, пять роутеров, целый планировщик, шесть таблиц — и всё это в прод-образе. Цель slice 2 — вырезать мёртвое полностью: код, схему, GUI-хвосты, тесты.

Инвентаризация при подготовке вскрыла три живые зависимости от `src/executor/index.js` — вслепую удалять нельзя:

1. `acquireProfileSlot` ← `POST /api/internal/profiles/:id/setup-reservation` (`api/internal.js:11,151`) — живой account-setup reservation flow (GUI `AccountSetupModal.vue` ходит в `/api/account-setup*`, reservation — часть той же фичи);
2. `removeQueuedGroupsForProfile` ← `DELETE /api/profiles/:id` (`api/profiles.js:260`, best-effort зачистка очереди при удалении профиля);
3. `notifyQueueConfigChanged/processQueue` ← `PUT /api/settings/automation` (`api/settings.js:120`).

Плюс два GUI-хвоста, молча умершие ещё в slice 1 (store бросает `LEGACY_GONE`): missed-modal в `App.vue:8-40` и legacy-ветки `useWebSocket.js:44-46,74+` (`fetchSchedules/fetchMissed`, `scheduled_run_update/schedule_update`). V1-расписания живут в `Schedules.vue` + `stores/schedules.js` — legacy-хуки только шумят в catch.

И одно последствие slice 1, требующее глаз владельца (§10): `POST /api/account-setup*` (stAuto0-journal роутер) заморожен целиком, а `AccountSetupModal.vue` зовёт именно его — bulk account-setup мёртв с 10-01. Slice 2 это фиксирует удалением (не чинит): фича либо перепроектируется без stAuto0 отдельным срезом, либо уходит.

## 2. Scope

In scope (строгий порядок, §7):

**A. Slot-queue split (первым, поведение 1:1).** Новый `src/services/profile-slot-queue.js`: переезд `globalQueue/activeProfiles/activeProfileToRun/runActiveCounts/activeItems` + `processQueue`, `notifyQueueConfigChanged`, `acquireProfileSlot`, `removeQueuedGroupsForProfile`, `resetGlobalQueueForTests`, `getGlobalParallelLimit` (чтение `global_parallel_limit`/`parallel_limit` из `system_config` как было). Логика — построчно та же (только пути require поправить). Импортёры переводятся: `api/internal.js:11`, `api/profiles.js:260`, `api/settings.js:120`. Паритет доказывается существующими executor-queue тестами (перенести на новый модуль без ослабления assert'ов) + живые пути: setup-reservation acquire/release/cancel, delete-profile с queued-слотом.

**B. Delete кода.** Удалить файлы: `src/executor/index.js`, `src/executor/launcher.js` (целиком `src/executor/`), `src/api/{runs,matrix,projects,schedules,internal-runs,account-setup}.js`, `src/config/stauto0-config.js`, `src/scheduler/index.js`. Убрать: маунты + `legacyGoneStub`-ветки + `isLegacyAutomationEnabled` (`core/app.js:80-106`, `legacy-automation-flag.js`, `legacy-gone-stub.js`), `settings.js` legacy-плечо (`legacyAutomationGate`, stAuto0-поля `stAuto0Path/pythonPath/availableProjects` в GET/PUT — лимиты `parallelLimit` оставить, очередь их читает), bootstrap legacy-ветки (`scheduler.start` gate, `resetStaleTasks` gate, `_isLegacyAutomationEnabled`, `WEBMM_LEGACY_AUTOMATION_ENABLED`), `scheduler-v1-integration.js` мёртвые комменты про legacy (поведение не трогать). `core/app.js` legacy-префиксы исчезают полностью (дефолтный Express 404, не 410 — stub тоже удаляется).

**C. Схема.** `DROP TABLE projects, project_profile_config, runs, run_tasks, schedules, scheduled_runs` + дроп триггеров `update_projects_timestamp/update_schedules_timestamp` + индексов `idx_runs_*/idx_run_tasks_*/idx_schedules_*/idx_scheduled_runs_*/idx_project_profile_config_*` (`db/schema.js:20-126`). `queries.js`: удалить `createRunQueries/createRunTaskQueries/createProjectQueries/createMatrixQueries/createScheduleQueries/createScheduledRunQueries` (+ `db/index.js` экспорты, `schema.js:561 run_tasks_new`-миграционный мусор если относится к legacy — проверить). Процедура строго по TS §20: backup до (`performBackup`/`createSchedulerBackupSync` — что есть), `PRAGMA integrity_check` + `foreign_key_check` после, rollback = restore-процедура (прописать шагами в `docs/DATABASE.md`). Только после zero-writer proof (grep по удалённым creators + green suites).

**D. GUI.** Удалить `stores/automation.js` (все методы бросают с 10-01); вычистить импортёров: `App.vue` missed-modal (`:8-40`, store `:40`, `handleExecute/handleDismiss`), `useWebSocket.js` legacy-хуки (`:44-46`, `scheduled_run_update`, `schedule_update` — v1-ветки WS не трогать, имена зафиксировать при реализации); удалить views `AutomationMatrix/AutomationScheduler/AutomationRuns/AutomationHistory.vue` + роуты `/automation/matrix|runs|history` (scheduler-роут `/automation/scheduler` — v1 `Schedules`, не трогать); `NotAvailable.vue` вернуть к нейтральному виду (убрать legacyFreeze-баннер) или удалить вместе с роутами — решить при реализации, но legacyFreeze-i18n-строки (`ru/en/zh.json`) удалить; `AccountSetupModal.vue` + его маунты удалить (фича мертва с 10-01, §10); `settings/automation` stAuto0-поля в GUI — проверить отсутствие (Settings.vue чист по grep) и не добавлять.

**E. Тесты.** Удалить: `runs-api`, `projects-api`, `matrix-api`, `api-schedules`, `automation-full-cycle`, `gui-automation-store`, `executor*.test.js` (кроме перенесённых queue-кейсов в split), `settings-automation` stAuto0-кейсы (лимит-кейсы оставить), `default-paths` (stAuto0-дефолты), `internal-runs-api` (legacy), `legacy-freeze-*.test.js` (гейты эпохи freeze — цель выполнена; заменить drop-assert'ами: префиксы не смонтированы, `require('../executor/launcher')` падает `MODULE_NOT_FOUND`, таблиц нет в схеме). Обновить: `bootstrap-ordering`, `bootstrap-scheduler-v1` (legacy-веток больше нет), `settings-token`, `internal-profiles` (новый путь queue-модуля), `gui-scheduler` (если трогал legacy store).

**F. Доки.** `docs/API.md` (legacy- absence: таблица 410 → «удалено в slice 2», актуальные v1-пути), `docs/DATABASE.md` (дроп + backup/restore-процедура), `CHANGELOG.md` (entry + список удалённого + потеря account-setup/missed-modal как breaking-ноты).

Out of scope (строго):

- перепроектирование bulk account-setup без stAuto0 (отдельный продуктовый срез, см. §10);
- v1 missed/missed-policy UI (в v1 missed-концепции legacy нет — не восстанавливать);
- смена caps/арбитра/executor-механики, cron UI, WS-push, CP-теги, offer-time доработки;
- чистка `system_config` ключей `stAuto0_path/python_path/parallel_limit` (мёртвые значения без читателей безвредны; ключи трогать — отдельная миграция данных, не здесь);
- удаление `.smoke-reports/` логов и smoke-скриптов freeze-эпохи (история; скрипты `smoke-legacy-freeze*.cjs` удалить как мёртвые — это часть B, не история).

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Freeze-проводка: `core/app.js:80-106` (флаг-маунты/410-stub), `core/legacy-automation-flag.js`, `core/legacy-gone-stub.js`, `api/settings.js:37+` (`legacyAutomationGate`), `bootstrap.js` (`_isLegacyAutomationEnabled`, gated `scheduler.start`/`resetStaleTasks`).
- Мёртвое: `executor/launcher.js` (`launchRun`, только мёртвые вызовы `runs.js:91`, `schedules.js:288`, `scheduler/index.js:212`), `executor/index.js` (`RunExecutor` + queue-core), `api/{runs,matrix,projects,schedules,internal-runs,account-setup}.js`, `config/stauto0-config.js` (импортёры только мёртвые: `projects.js:8`, `matrix.js:4`), `scheduler/index.js` (стартуется только gated-веткой bootstrap).
- Живое внутри мёртвого: `acquireProfileSlot` (`executor/index.js:116` ← `internal.js:151` setup-reservation), `removeQueuedGroupsForProfile` (`:164` ← `profiles.js:260`), `processQueue/notifyQueueConfigChanged` (`:45/:112` ← `settings.js:120`), `getGlobalParallelLimit` (`:13-34`, читает `system_config`, дефолт 2).
- Схема: `db/schema.js:20-126` (`AUTOMATION_TABLES_SQL`: 5 таблиц + `project_profile_config` + индексы + 2 триггера), `:812` (`ensureGlobalParallelLimitDefault` — оставить, очередь жива), `:561` (`run_tasks_new` — проверить принадлежность).
- GUI: `stores/automation.js` (всё бросает), `App.vue:8-40` (missed-modal), `useWebSocket.js:44-46,74+` (legacy-хуки), views `Automation{Matrix,Scheduler,Runs,History}.vue` (роутер уже на `NotAvailable`), `AccountSetupModal.vue` (зовёт 410-роутер), `NotAvailable.vue` (legacyFreeze-баннер 10-01), i18n `legacyFreeze.*`.
- V1-опоры не трогать: `api/automation-runtime.js`, `scheduler/scheduler-v1*.js`, `services/automation-v1-executor.js` (caps — константы `:22-23`, DB-лимиты не читает), `stores/schedules.js`, `Schedules.vue`, `catalogue.js`.
- Тесты-кандидаты на удаление/перенос: перечислены в §2E (имена зафиксировать при реализации; executor-queue кейсы — перенести, не удалять).

## 4. Required design

### 4.1 Split инварианты

```text
profile-slot-queue.js = executor/index.js минус RunExecutor/spawn/stAuto0:
  queue-структуры, processQueue (incl. random-choice и runActiveCounts),
  acquireProfileSlot (pending/cancel/release семантика), removeQueuedGroupsForProfile,
  notifyQueueConfigChanged, resetGlobalQueueForTests, getGlobalParallelLimit.
Запрещено: менять выборку/тайминги/семантику cancel/release, добавлять лимиты,
  читать новые конфиги. Файл — move + rename, diff должен ревьюиться как move.
```

### 4.2 Delete-правила

- Файл удаляется только если `grep require` показывает ноль живых импортёров (после split — перепроверить; grep-тест 10-01 обновить в drop-assert, allowlist пустеет вместе с файлами).
- `settings.js`: `GET /automation` отдаёт `{ parallelLimit, globalParallelLimit }` (stAuto0-поля уходят); `PUT` принимает только лимиты + дёргает queue-notify как сейчас; `cloakbrowser-version`/`api-token` не трогать.
- `bootstrap.js`: остаётся v1-старт + `AutomationV1Executor.reconcile` + projection-reset; `deps.scheduler`/`skipScheduler` семантика — v1 не покрывался `skipScheduler`? проверить: `skipScheduler` гасил оба; после удаления legacy он гасит v1 (единственный). Поведение сохранить, тесты обновить.
- Префиксы `/api/projects|matrix|runs|internal/runs|schedules|account-setup` (legacy) — нет маунтов вообще; `/api/settings/automation` жив в урезанном виде; `/api/internal/*` (setup-reservation и др.) жив.

### 4.3 Schema-drop процедура (TS §20, обязательна)

```text
1. suites green на коде после B (ноль ссылок на creators — grep-proof)
2. hot backup (существующий performBackup) + зафиксировать путь/размер в evidence
3. DROP TABLEs + triggers + indexes одной миграцией (IF EXISTS не маскирует: pre-check наличия)
4. PRAGMA integrity_check + foreign_key_check — оба clean, вывод в evidence
5. smoke §8 (setup-reservation, delete-profile, schedule completed)
6. restore-процедура в docs/DATABASE.md (db close -> replace из backup -> checks) — шагами, не ссылкой
```

### 4.4 GUI-правила

- Ни одного импорта удалённого store; `App.vue`/`useWebSocket` без legacy-хуков; build без новых warnings сверх baseline; i18n без `legacyFreeze.*`/`stAuto0*` (stAuto0-строки settings — проверить, удалить если orphan).
- `AccountSetupModal` удаление — целиком (компонент + маунты + i18n-ключи только его).

## 5. Functional / non-functional requirements

- Живые пути 1:1: setup-reservation (acquire → hold → release/cancel/abort), delete-profile с queued-слотом (best-effort, без 500), settings limits read/write + queue-notify.
- Мёртвые пути отсутствуют: `require('../executor/launcher')` → `MODULE_NOT_FOUND`; legacy-префиксы → Express 404 (не 410); legacy-таблиц нет (`sqlite_master` пуст по списку §2C); `grep stAuto0` по `src/` — только CHANGELOG/docs-история.
- V1-регрессии нет: schedule → run-now → autonomous `completed` (run_id, pins, COUNTs — legacy COUNTs теперь неприменимы, заменить проверкой отсутствия таблиц), грант released, heartbeat alive; offer-gate 10-03 (disabled → failed без гранта) green.
- GUI build PASS, v1 Scheduler/Projects flows кликабельны (smoke-уровень), missed-modal отсутствует, консоль без `LEGACY_GONE`.
- Ноль новых секретов; бэкап-файл не коммитится (только путь/размер/хеш в evidence).

## 6. Migration and rollback

Единственная деструктивная миграция проекта: дроп §2C. Rollback = restore из backup по процедуре §4.3 (прописана до выполнения дропа). Кодовый rollback (до дропа): revert коммита. После дропа без backup — невосстановимо, поэтому backup — гейт, а не галочка: без зафиксированного backup дроп запрещён. `WEBMM_LEGACY_AUTOMATION_ENABLED` умирает вместе с флагом (opt-in rollback эпохи freeze прекращается — явно указать в CHANGELOG breaking-ноте).

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Split.** `profile-slot-queue.js` + 3 импортёра + перенос queue-тестов (паритет assert'ов). Green suites.
2. [x] **Delete кода.** Файлы §2B + проводка (app/bootstrap/settings) + drop-assert тесты. Green suites + grep-proofs.
3. [x] **GUI.** Store/views/modal/App/WS/i18n §2D. Build + store-тесты + smoke-клики v1.
4. [x] **Schema-drop.** Процедура §4.3 (backup → drop → checks → smoke). Evidence с путями/выводами.
5. [x] **Доки.** API/DATABASE (restore-процедура)/CHANGELOG (breaking-ноты).
6. [x] **Проверки §8.** `ToDo.md` после acceptance.

### Evidence (COMPLETED)

- Split-паритет: `profile-slot-queue.test.js` 8/8; targeted suites 47 PASS.
- Full run: 1081 passed, 5 failed (все `profile-path.test.js` — pre-existing baseline, Windows-пути).
- lint 0 errors (43 warnings, baseline 86); gui build PASS.
- Drop-asserts (`legacy-drop-asserts.test.js`) 10/10: 404-матрица, MODULE_NOT_FOUND, отсутствие legacy-таблиц (fresh + upgraded с FK-цепочкой), grep-proofs.
- File-ДБ: backup 69632/327680 б, integrity ok, backup содержит legacy; drop → integrity ok, 0 FK-нарушений; third-pass schema_diff=[].
- Live-стенд (`webmm/user-runtime:wmm-20261010-04`): backup `/data/backups/app_20261010_211055_1791666655555.db` (327680 б, sha256 `35440ede…`), dropped 6 таблиц FK-safe порядком, LIVE_LEGACY_TABLES=[], integrity ok, 0 FK-нарушений.
- Restore: дроп → restore (sidecars убраны) → legacy вернулись, строка цела, integrity ok → повторный дроп чист.
- Reservation live: acquire 200 → release 204 → reacquire 200; delete с held-резервацией 204 без 500; legacy-префиксы 404; settings/automation 200 без stAuto0-полей.
- Живые сценарии: runtime-loop 12/12 (completed, грант released, heartbeat, disabled → failed PROJECT_NOT_ENABLED без гранта); handoff 8/8 (hash pins).
- Сценарии 10-03 gate'ом были сломаны pre-slice-2 (baseline через git stash — тот же FAIL); восстановлены env-фикстурой.
- Сводка: `.smoke-reports/wmm-20261010-04-slice2-evidence.md`.
- Баг-фикс при ревью: DROP-порядок родителей-перед-детьми ломал child-DROP (`no such table: main.runs`) — исправлено на FK-safe порядок, тест усилен FK-цепочкой.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой smoke на approved host (runtime-образ с пересборкой — gotcha 10-01/10-02/10-03):

```bash
# setup-reservation acquire/release + delete-profile с queued-слотом — как раньше
# schedule -> run-now -> autonomous completed (run_id, pins, грант released, heartbeat alive)
# offer disabled -> failed PROJECT_NOT_ENABLED без гранта (регрессия 10-03)
# legacy-таблиц нет; legacy-префиксы -> 404; grep stAuto0 в src/ пуст
```

Критерий провала среды (стоп): недоступный daemon/стенд, вендор-блокер, backup-инфра сломана (дроп без backup запрещён) — фиксировать evidence и стопать.

## 9. Acceptance criteria

1. Split-паритет: queue-тесты перенесены без ослабления; живые пути §5 green.
2. Файлы §2B удалены; grep-proofs (импортёры/таблицы/stAuto0) пусты; Express отдаёт 404 на legacy-префиксах.
3. Схема: backup зафиксирован, `integrity_check`/`foreign_key_check` clean, таблицы §2C отсутствуют, restore-процедура в доках.
4. GUI: store/views/modal/хуки удалены, build PASS, v1-flows целы, `LEGACY_GONE` нигде.
5. Suites PASS (кроме известных pre-existing — сверить), lint 0 errors, живой smoke PASS.
6. V1-регрессии нет (§5, включая offer-gate 10-03).

## 10. Risks and stop conditions

- **Account-setup feature loss.** Bulk account-setup мёртв с 10-01 (410), slice 2 удаляет модалку и роутер. Если владелец считает фичу нужной — стоп, вынести её перепроектирование отдельным срезом ДО дропа `account-setup.js` (код можно дропнуть позже). По умолчанию: удалять.
- **Missed-modal loss.** Legacy `missedRuns` UI уходит без замены (в v1 концепции missed нет). Не восстанавливать в этом срезе.
- **`run_tasks_new` (:561) и `ensureGlobalParallelLimitDefault` (:812)** — проверить принадлежность перед правкой; очередь и её дефолт живут.
- **Backup-инфра.** Если `performBackup` не покрывает CP/runtime-БД одинаково — стоп с evidence, чинить backup отдельным шагом внутри среза (не молча).
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер, потребность в схеме сверх §2C, требование менять caps/холды/арбитр.

## 11. Documentation requirements

`docs/API.md` (legacy gone, v1-актуальность), `docs/DATABASE.md` (дроп-лист + backup/restore-процедура шагами), `CHANGELOG.md` (entry + breaking-ноты: account-setup, missed-modal, конец `WEBMM_LEGACY_AUTOMATION_ENABLED`). SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence (grep-proofs, backup-путь/хеш, checks-выводы, suites/lint/build-логи, живой smoke). В образе нет stAuto0-кода, legacy-схемы и freeze-проводки; живые queue-пути побайтово те же; откат схемы — только restore из backup.

## 13. Follow-ups (не входят)

- Перепроектирование bulk account-setup без stAuto0 (если владелец решит — продуктовый срез).
- Periodic revalidation schedules; ручной revoke гранта; полный cron UI; унификация CP тегов; WS-push.
- Чистка мёртвых `system_config` ключей (`stAuto0_path/python_path/parallel_limit`) — миграция данных, отдельно.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. `NotAvailable.vue`: вернуть нейтральный вид или удалить с роутами (предпочтительно удалить, если роутов-юзеров не останется).
2. `run_tasks_new` (:561): legacy-миграционный хвост или живое — проверить и решить.
3. Smoke-скрипты freeze-эпохи (`smoke-legacy-freeze*.cjs`, `legacy-freeze-docker-proof.sh`): удалить как мёртвые (да, в §2B) — подтвердить отсутствием ссылок.
4. Точный текст breaking-нот (RU/EN).

## 15. Persistent Goal

Довести WMM-20261010-04 до green в строгом порядке split→delete→GUI→schema: живое выделено 1:1, мёртвое удалено с grep-proofs, схема дропнута только под backup и checks, v1 и offer-gate целы. После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при недоступной среде, вендор-блокере, сломанной backup-инфре, потребности в схеме сверх §2C или требующем решения расширении scope (account-setup!).
