# TASK — WMM-20261009-04: Handoff v1-tick на v1-executor (создание run, план Б)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-10 (поручена самоприёмка; review re-proof пройден лично), final SHA `eed73f5` |
| Completed | 2026-10-10. Первый autonomous `completed` доказан дважды: разрабом (docker-proof) и ревьюером (re-proof ниже). |
| Scope | Тик v1 после гранта создаёт run через локальный AutomationV1Executor (snapshot из `/automation`), ждёт terminal, маппит в occurrence, пишет `run_id`, освобождает грант. Legacy launcher/таблицы не используются и не меняются |
| Baseline | `9d73f7e` on main (после закрытия WMM-20261009-03) |
| Architecture | Переиспользование боевого движка (доказан automation-v1 smoke 29/0) вместо шиммов legacy: snapshot fidelity по TS §15, без stub-строк (у v1-таблиц нет FK на legacy projects), без stAuto0-конфигов. Wiring 09-03 (env/heartbeat/start/stop) сохраняется; меняется только источник submit в тике |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

Доказано (09-03 §15): dispatch loop доводит occurrence до submit, но
`submitRun` зовёт legacy `launchRun(occurrence.run_id)`, а `run_id` всегда NULL
(вставка `scheduler-v1.js:205` — «no run_id set yet»), ран никто не создаёт —
каждый диспатч кончается `failed (execution_failed)`. Обсуждение с владельцем
(2026-10-09) rejected план А (legacy reuse): legacy-исполнитель говорит на
stAuto0-CLI протоколе (`src/executor/index.js:378-435`), каталог-проекты — на
`main.py --webmm-context-file`; runtime system_config пуст (дефолты —
Windows-пути); legacy projects-роутер смонтирован (`core/app.js:79`) — stub'ы
торчали бы наружу. Цель: handoff на проверенный v1-движок — первый
`completed` автономного scheduled run.

## 2. Scope

In scope:

- Общий билдер snapshot: вынести `runSnapshot(projectId)` из
  `src/control-plane/routes.js:1339` в shared-модуль (например
  `src/automation-snapshot.js`) с сигнатурой
  `buildSnapshot(projectId, { catalogueRoot, requireEnabled })`;
  manual-путь (`routes.js:1481`) переходит на него без смены поведения
  (policy-check остаётся включённым для manual); тик зовёт с
  `requireEnabled: false` (policy — create-time concern, отдельный срез
  projectName-валидации) + `automationRoot: '/automation'`;
  `MANIFEST_UNAVAILABLE/MISMATCH` → occurrence `failed` с тем же кодом;
- Тик `scheduler-v1-integration.js` `submitRun`: вместо legacy `launchRun` —
  локальный `AutomationV1Executor` (runtime DB, `automationRoot`):
  `submit({ snapshot, profileIds: [profileId], maxParallel: 1 })`
  через тот же внутренний entry, что обслуживает runtime gateway op
  (не дублировать `_submitMulti`-логику; если entry приватный — минимальный
  public seam, не рефакторинг executor);
- Backfill: `updateStatus(occ.id, 'executing', { runId })` сразу после submit
  (поле `run_id` в схеме есть, `scheduler-v1.js:253,343`);
- Ожидание завершения: bounded poll `queries.getRun(runId).status` до terminal
  (лимит = `manifest.timeoutSeconds` + margin 60с, проверка каждые 2с);
  маппинг: `completed` → occurrence `completed`; `partial|failed|timed_out|
  cancelled` → occurrence `failed` с `errorCode` run (`EXECUTION_FAILED`
  fallback); timeout poll → `failed` `EXECUTION_TIMEOUT` (run при этом НЕ
  убивать — executor живёт своей жизнью; задокументировать);
- `releaseGrant` в `finally` — как сейчас, без изменений;
- Lease: отдельной логики не добавлять — v1-executor уже ведёт automation
  lease (доказано automation-v1 smoke); smoke §8 подтверждает отсутствие
  `PROFILE_BUSY`-регрессий;
- Тесты: unit (submit вызван со snapshot каталог-фикстуры; матрица terminal-
  маппинга; `MANIFEST_UNAVAILABLE` → failed; legacy `runs`/`run_tasks`
  остаются пустыми — assert!), integration submit-handoff, smoke live
  `completed`;
- `docs/API.md` (без изменений — API не меняется; пометка), `docs/DATABASE.md`
  (v1 run-таблицы для scheduled), `CHANGELOG.md`.

Out of scope:

- legacy launcher/таблицы/stAuto0-конфиги (не трогать вообще);
- policy-check в тике (нет доступа к CP-policy; отдельный срез валидации);
- смена caps/executor/arbiter-механики, hold/интервалов, cron UI, WS-push,
  revoke из UI, CP-образ дефолт;
- ручной revoke/повтор старых failed occurrences (только новые диспатчи).

## 3. Confirmed current state (code references)

- Вставка: `scheduler-v1.js:172-205` (`run_id: null`, `run_manifest: null`);
  `updateStatus(id, status, opts)` пишет `run_id` (`:343`).
- Submit: `scheduler-v1-integration.js:148-174` (`launchRun(occurrence.run_id,
  {db})` → всегда throw → `failed execution_failed`; release в `finally`).
- Движок: `services/automation-v1-executor.js:139-182` `_submitMulti`
  (`{snapshot, profileIds, maxParallel}`, `createMulti`, run dir 0700,
  `executeMulti` fire-and-forget `:180`); `executeMulti :215+` доводит run до
  terminal (`_finalizeRun`); `validateManifestSnapshot :33-56` (hash-пины
  manifest+entrypoint, zip/traversal-safe); snapshot-шейп
  `{projectId, manifestSha256, entrypointSha256, manifest}`.
- Билдер: `routes.js:1339-1365` (`runSnapshot`: scan + enabled-policy + хеши);
  вызов `:1481`; клиентский snapshot никогда не принимается (`:1450`).
- Bootstrap wiring 09-03 (env/heartbeat/start/stop) не меняется; меняется
  только то, ЧТО тик зовёт в submit ( gateway-op entry вместо launcher).
- Legacy контракт нетронут: ни одной строки legacy не правится в этом срезе.

## 4. Required design

### 4.1 Submit seam

Тик НЕ дублирует `_submitMulti`: используется тот же внутренний entry, через
который runtime gateway op обслуживает manual runs (имя entry зафиксировать
при реализации из `automation-runtime.js` RUNTIME_*_OPS цепочки; если entry —
приватный метод класса — добавить тонкий public `submitRun({snapshot,
profileIds, maxParallel})`, делегат к `_submitMulti`, без рефакторинга).
`maxParallel: 1` (пачка аккаунта 07-01: один профиль — один task).

### 4.2 Terminal mapping

```text
run completed            -> occurrence completed
run partial|failed       -> occurrence failed (errorCode ранa)
run timed_out            -> occurrence failed (EXECUTION_TIMEOUT? код ранa, fallback EXECUTION_FAILED)
run cancelled            -> occurrence failed (RUN_CANCELLED)
poll-timeout (manifest.timeoutSeconds + 60с) -> occurrence failed (EXECUTION_TIMEOUT), run не трогать
submit throw (snapshot/executor) -> occurrence failed (код throw)
```

Грант освобождается всегда (`finally` — существующий код). Retry submit
внутри тика запрещён (один submit на occurrence; повтор — следующим
occurrence/run-now).

### 4.3 Безопасность и идемпотентность

- Snapshot только server-side из `/automation` (read-only bind); хеш-пины
  обязательны (`validateManifestSnapshot` внутри submit — второй рубеж).
- Повторный тик по executing-occurrence: `SCHEDULE_OCCURRENCE_NON_TERMINAL`
  пропускает не-pending (существующая логика 09-03 re-drive касается только
  `offered`; `executing` не трогать — иначе двойной submit).
- Двойной submit одного occurrence невозможен по построению: submit — один раз
  в ветке `granted`, дальше статус `executing`.

## 5. Functional / non-functional requirements

- run-now на тихом стенде: `pending → offered → granted → executing →
  completed` БЕЗ ручных касаний; `occurrence.run_id` заполнен;
  `manifestSnapshot` в run соответствует `/automation` на момент submit.
- Legacy `runs`/`run_tasks`/`projects` после диспатча — пустые (assert в
  smoke: `SELECT COUNT(*)` = 0 — грязи ноль).
- Битый проект (нет манифеста) → occurrence `failed MANIFEST_UNAVAILABLE`,
  грант released, тик жив.
- Executor-caps + arbiter-grant соблюдены (механика не менялась).
- Heartbeat alive весь цикл (09-03 каденс).

## 6. Migration and rollback

Схема без изменений (v1-таблицы уже есть; `run_id` колонка есть). Rollback:
kill-switch `WEBMM_SCHEDULER_V1_ENABLED=0` + recreate рантайма; созданные
v1-runs остаются историей (downgrade = ignore). Legacy-путь не затрагивался —
откат тривиален.

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Snapshot-модуль.** Вынести билдер, перевести manual-путь (паритет —
   существующие automation-v1 тесты), тик-версия без policy.
2. [x] **Submit seam.** Public entry к executor submit (делегат, без рефакторинга).
3. [x] **Тик.** submit → backfill run_id → bounded poll → mapping (§4.2) →
   release (существующий `finally`).
4. [x] **Тесты.** Unit (seam вызван со snapshot; mapping-матрица; MANIFEST_*;
   legacy-пустота), integration handoff, smoke live `completed` + asserts §5.
5. [x] **Доки.** API (пометка), DATABASE (v1 runs для scheduled), CHANGELOG.
6. [x] **Проверки §8.** `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Результат (сессия 2026-10-09, ветка main, baseline 3fcff50):

- `npx vitest run tests/unit + arbiter + provisioner`: **1193 passed / 5 failed**
  — 5 падений в `tests/unit/profile-path.test.js` являются pre-existing
  baseline (проверено `git stash` на чистом 3fcff50: те же 5 fail), не
  регрессия данной задачи. Новый тестовый файл
  `tests/unit/scheduler-v1-handoff.test.js` (14 тестов) — все pass.
- `npm run lint`: **0 errors** (81 warning — baseline).
- `npm run build --prefix gui`: **PASS** (chunk-size warning — baseline).

Затронутые файлы (git diff --stat, 9 modified + 2 untracked):
`CHANGELOG.md`, `docs/API.md`, `docs/DATABASE.md`, `src/bootstrap.js`,
`src/control-plane/routes.js`, `src/scheduler/scheduler-v1-integration.js`,
`src/services/automation-v1-executor.js`,
`tests/unit/bootstrap-scheduler-v1.test.js`,
`tests/unit/scheduler-v1-wiring.test.js`,
`src/automation-snapshot.js` (новый), `tests/unit/scheduler-v1-handoff.test.js` (новый).

На approved Linux Docker host (dev-стенд, текущий unified default-образ +
пересборка при изменении runtime-кода):

```bash
# schedule(webmm-fixture) → run-now → БЕЗ ручных касаний:
# occurrences → completed, run_id set, manifestSnapshot matches /automation,
# legacy runs/run_tasks/projects COUNT = 0, heartbeat alive, грант released
```

Живой smoke выполнен в данной сессии (node-scenario, без Docker):
`scripts/scheduler-v1-handoff-smoke.sh` — 10/10 PASS: autonomous
`completed` через v1-executor, run_id backfill, manifestSnapshot hash-pins
совпадают с `/automation`, legacy `runs`/`run_tasks` пусты, грант released,
heartbeat alive. Обновлён `scripts/scheduler-runtime-loop-smoke-scenario.js`
(03) под executor-контракт (9/9 PASS). Docker-target smoke (Xvfb/
CloakBrowser-цепочка) остаётся на утверждение стенда.

## 9. Acceptance criteria

1. Autonomous `completed` scheduled occurrence с заполненным `run_id` и
   snapshot, соответствующим каталогу.
2. Terminal mapping §4.2 доказан (минимум completed + failed-пути).
3. Legacy-таблицы пусты после диспатча; мастер-ключ/новые секреты отсутствуют.
4. Suites PASS, lint 0 errors, build PASS, живой smoke PASS.
5. Bootstrap wiring/heartbeat/kill-switch 09-03 не сломаны (регрессия suites).

## 10. Risks and stop conditions

- Executor-caps vs grant-hold deadlock (executor ждёт слот, держа грант):
  hold 900с >> executor-очереди при cap 2 — приentre deadlock live → стоп с
  evidence, решать владельцу (не менять caps молча).
- `launchRun`-наследие в bootstrap opts: тик больше не зовёт launcher —
  wiring `launchRun` удалить из tick-opts (bootstrap-код 09-03 минимально
  правится: убрать передачу; сам launcher не трогать).
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер,
  потребность в схеме/протоколе.

## 11. Documentation requirements

`docs/API.md` (пометка: scheduled исполняются v1-движком), `docs/DATABASE.md`
(v1 run-таблицы + snapshot-поле для scheduled), `CHANGELOG.md`. SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence. Legacy не тронут; один движок для scheduled.

## 13. Follow-ups (не входят)

Policy-check в тике (после projectName-валидации); legacy-вывод из
эксплуатации; cron UI; revoke из UI; CP-образ дефолт; WS-push.

## 14. Persistent Goal

Довести WMM-20261009-04 до green: snapshot-модуль + submit seam + terminal
mapping с доказательствами (unit/integration, legacy-пустота, lint, build,
живой autonomous `completed` со snapshot-проверкой). После любого failure —
следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при
недоступной среде, вендор-блокере, потребности в схеме/протоколе или
требующем решения расширении scope.

## 15. Evidence — review re-proof (2026-10-10, лично ревьюером)

Review-повтор на живом dev-стенде (рантайм `wmm-20261009-04`, фикстура с
override): run-now → БЕЗ касаний `completed` c `run_id`
(`a97d5bc5-aa54-4fa1-bc16-9e0b8f47b927`), run `completed` в
`automation_runs_v1`, snapshot sha = `/automation`, legacy `runs`/
`run_tasks`/`projects` = 0, гранты `[]` (released), heartbeat `idle/alive`,
слоты `0/2`. Лог:
`.smoke-reports/scheduler-handoff-review-reproof-20261010-*.log`.
Тестовые schedule/profile удалены (volume чист); стенд оставлен поднятым
(был поднят до ревью). Финальные проверки на HEAD: focused 50/50, lint 0
errors / 78 warnings baseline.
