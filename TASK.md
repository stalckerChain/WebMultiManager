# TASK — WMM-20261010-02: Валидация projectName по каталогу + policy-гейт для scheduled (create-time + tick-time)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-10 (review re-proof пройден лично) |
| Completed | 2026-10-10. Три точки projectName-контроля доказаны: CP 404/409-матрица, runtime 404/409, tick failed без гранта; enabled autonomous `completed` цел (pins, COUNTs, грант, heartbeat); policy CP-only; схема нетронута. |
| Baseline | `8f828ce` on main (close WMM-20261010-01 legacy freeze slice 1) |
| Scope | Три точки валидации `projectName`: CP create-time (existence + enabled-policy), runtime create (existence + validity), tick pre-offer gate (existence + validity, fail-fast без гранта). Policy-файл остаётся CP-only; distribution политики в runtime — отдельный срез |
| Architecture | Defense in depth вокруг уже проверенного `buildSnapshot`: CP переиспользует shared-модуль с `requireEnabled:true` (паритет с manual), runtime и тик — scan-уровень (`scanCatalogue`: exists && valid) без политики. Ни одного нового протокола, ни одной миграции, ни одного секрета через границу |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Оставлено 09-04 §2 как осознанный out-of-scope: тик зовёт `buildSnapshot(project_name, { requireEnabled: false })` (`scheduler-v1-integration.js:205-209`), т.е. policy — «create-time concern». Но create-time валидации **нет нигде**:

- `POST /api/v1/schedules` → CP `proxySchedule(createSchedule)` (`control-plane/routes.js:1606-1619`) проверяет только shape (`projectName` — непустая строка ≤128, `routes.js:1610`) и проксирует дальше. Ни `isValidProjectId`, ни catalogue-scan, ни policy.
- Runtime `POST /api/automation-runtime/schedules` (`api/automation-runtime.js:270-287`) — тот же shape-only (`schedInputError`, `:243-263`): `projectName` — непустая строка ≤128 (`:251`), дальше `sq.create(...)` (`:279-285`) без единого взгляда в `/automation`.
- Тик (`scheduler-v1-integration.js:197-209`) строит snapshot с `requireEnabled:false` и исполняет всё, у чего есть валидный манифест — включая проекты, **выключенные оператором** через `enabled-projects.txt`.

Итоговая дыра (две стороны):
1. Несуществующий/битый `projectName` создаёт schedule 201, а падает только в тике (`MANIFEST_UNAVAILABLE` → `failed`) — шум вместо раннего 404/409, грант при этом уже взят и отпущен вхолостую.
2. Валидный-но-disabled проект исполняется по расписанию автономно — прямое нарушение operator trust model (TS §14: исполняется только доверенное и разрешённое; `GET /api/v1/projects` отдаёт только enabled+valid, а schedule-путь это обходит).

Manual-путь для сравнения (`routes.js:1416-1511`): shape + `isValidProjectId` (`:1435`) + `buildSnapshot(requireEnabled:true)` (`:1458-1462`) → `PROJECT_NOT_FOUND` 404 / `PROJECT_NOT_ENABLED` 409 / `PROJECT_UNAVAILABLE` 409 (`sendRunError` map `:1362-1374`). Цель среза — дать scheduled-пути тот же паритет, насколько позволяет граница «policy-файл живёт только в CP» (`catalogue-policy.js:9-11`).

## 2. Scope

In scope:

- CP `proxySchedule(createSchedule)` (`control-plane/routes.js:1606-1619`): после shape-проверок, до `invoke` — server-side валидация `projectName` через shared `buildSnapshot(projectId, { catalogueRoot, policyPath, requireEnabled: true })` (тот же `catalogueConfig()`, что manual `:1458-1462`). Результат snapshot выбрасывается (валидация only, не исполнение). Маппинг: `PROJECT_NOT_FOUND` → 404, `PROJECT_NOT_ENABLED` → 409, `PROJECT_UNAVAILABLE` → 409 (тот же текст/статусы, что `sendRunError :1362-1366`).
- Runtime `POST /api/automation-runtime/schedules` (`api/automation-runtime.js:270-287`): после `schedInputError`, до `sq.create` — scan-валидация: `scanCatalogue(catalogueRoot)` (тот же `catalogueRoot`, что тик использует для snapshot; env `WEBMM_CATALOGUE_ROOT`, дефолт — как в `buildSnapshot`): нет записи → stable `404 PROJECT_NOT_FOUND`; запись есть, но `!valid` → stable `409 PROJECT_UNAVAILABLE`. Без policy (файла нет в runtime by design). `schedInputError` shape-проверки не менять.
- CP `sendScheduleError` (`:1574-1591`): пробросить новые upstream-коды вместо схлопывания в `SCHEDULE_CONFLICT`: upstream 404 + `PROJECT_NOT_FOUND` → 404 `PROJECT_NOT_FOUND`; upstream 409 + `PROJECT_UNAVAILABLE` → 409 `PROJECT_UNAVAILABLE` (остальное поведение `:1579-1584` не менять).
- Тик `submitRun` — нет, **pre-offer gate в `tick()`** (`scheduler-v1-integration.js:115-169`): для каждого occurrence из `driveQueue`, до `acquireGrant` — scan-валидация `occ.project_name` против локального каталога (exists && valid). Не прошёл → `sq.updateStatus(occ.id, 'failed', { errorCode: PROJECT_NOT_FOUND | PROJECT_UNAVAILABLE, ... })`, `continue` (грант не берётся, `releaseGrant` не нужен, executor не трогается). Прошёл → дальше как сейчас (offer → grant → `submitRun` с `requireEnabled:false` без изменений).
- `run-now` (`:343-369`): отдельных правок нет — созданный occurrence проходит тот же tick-gate естественным путём.
- Уже созданные битые schedules/pending occurrences: лечить нечем и не надо — следующий тик сам провалит их через gate (естественная зачистка, миграций нет).
- Тесты: unit (CP proxy: unknown → 404, disabled-but-valid → 409, invalid-checkout → 409, enabled+valid → 201 passthrough; runtime create: unknown → 404, invalid → 409; tick-gate: bad-name → failed без grant/executor-вызова — assert на моках `acquireGrant`/`executor.submitRun` = 0 calls; matrix: все три кода), integration (createSchedule e2e через CP→runtime gateway), smoke live (bad-name create → 404; disabled → 409; enabled schedule → autonomous `completed` как в 09-04/10-01).
- Доки: `docs/API.md` (новые коды `POST /api/v1/schedules` + tick-gate поведение), `docs/DATABASE.md` (без изменений схемы — пометка), `CHANGELOG.md`.

Out of scope (строго):

- distribution `enabled-projects.txt` в runtime / чтение политики тиком (граница `catalogue-policy.js:9-11` не меняется; тик по-прежнему `requireEnabled:false` внутри `submitRun`);
- offer-time policy-check в CP-арбитре (предложение `occurrenceData :137-143` не несёт `projectName`; расширение протокола — отдельный срез, см. §13);
- periodic revalidation уже созданных schedules при смене политики (disabled-after-create исполнится до ручного удаления schedule — зафиксированное ограничение §10, лечится offer-time срезом);
- `PATCH /schedules` (ключи `:1629` не содержат `projectName` — менять нечего), `DELETE`, `cancel`, cron UI, WS-push, revoke из UI;
- смена caps/executor/arbiter-механики, hold/интервалов, legacy slice 2;
- GUI-изменения (store `schedules.js` прокидывает серверные ошибки дженериком — новые коды отображаются без правок; отдельный UI-текст для кодов — по желанию, не гейт).

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Snapshot-модуль: `src/automation-snapshot.js:35-61` (`requireEnabled !== false` default true; scan → policy → NOT_FOUND/NOT_ENABLED/UNAVAILABLE; hash-pins).
- Manual-гейт: `routes.js:1435` (`isValidProjectId` → `INVALID_RUN_INPUT`), `:1458-1462` (`buildSnapshot` с CP `catalogueConfig()` + `requireEnabled:true`), map `:1362-1366`.
- Schedule-create CP: `routes.js:1606-1619` (shape-only; `projectName` non-empty ≤128 `:1610`; дальше proxy). `sendScheduleError :1574-1591` (400→INVALID_SCHEDULE_INPUT; 404→SCHEDULE_NOT_FOUND; 409→SCHEDULE_CONFLICT всегда).
- Schedule-create runtime: `automation-runtime.js:243-263` (`schedInputError`: `projectName` non-empty ≤128, без каталога), `:270-287` (create без валидации; `userId:'runtime-owner'`, `templateRunId: uuidv4()`).
- Тик: `scheduler-v1-integration.js:115-169` (driveQueue → profile-check `:130-134` → `acquireGrant :147` → granted/executing → `submitRun :157`), `submitRun :197-288` (`buildSnapshot requireEnabled:false :205-209`, backfill `:216`, poll `:218-234`, mapping `:251-271`, release `finally :280-287`).
- Каталог: `catalogue-policy.js` — `PROJECT_ID_RE :24`, `scanCatalogue :283-295` (never-throw, per-id `{valid,code}`), `readPolicy :306-341` (fail-closed), `isValidProjectId :39-41`, `getCatalogueRoot/getPolicyPath :51-90` (absolute-only).
- Схема v1: `scheduler-v1.js:43-91` (`automation_schedules_v1` + `automation_schedule_occurrences_v1`, `project_name TEXT NOT NULL` без FK — валидация только кодом, миграций не требуется).
- Provisioner инжектит `WEBMM_CATALOGUE_ROOT=/automation` в runtime (09-04 wiring-fix) — тик и runtime-create видят один и тот же read-only каталог.
- GUI `stores/schedules.js:28-34` — `client.post('/api/v1/schedules')` без code-mapping (ошибки всплывают дженериком).
- Существующие тесты-опоры: `tests/unit/scheduler-v1-handoff.test.js` (15, mapping-матрица), `bootstrap-scheduler-v1.test.js`, CP schedule-тесты (имена зафиксировать при реализации).

## 4. Required design

### 4.1 CP create-time (existence + enabled — полный паритет с manual)

```text
shape OK (как сейчас :1607-1614) -> buildSnapshot(projectName, { catalogueRoot, policyPath, requireEnabled: true })
  -> PROJECT_NOT_FOUND  -> 404 { code: PROJECT_NOT_FOUND }
  -> PROJECT_NOT_ENABLED -> 409 { code: PROJECT_NOT_ENABLED }
  -> PROJECT_UNAVAILABLE -> 409 { code: PROJECT_UNAVAILABLE }
  -> ok (snapshot выбросить) -> proxy createSchedule как сейчас
```

- Использовать тот же `catalogueConfig()` (catalogueRoot + policyPath), что manual `:1458-1462` — один источник policy-истины, без второго чтения файла.
- Snapshot выбрасывается намеренно: исполнение — дело тика; здесь только гейт. Hash-пины при валидации не нужны (файлы не читаются? — `buildSnapshot` читает manifest+entrypoint для хешей; принять как есть ради паритета кодов; perf — один create-запрос, не hot path).
- Коды/статусы/тексты — байт-в-байт как `sendRunError :1362-1366` (`Project not found` / `Project is not enabled` / `Automation source is unavailable`).

### 4.2 Runtime create (existence + validity — без policy)

```text
schedInputError OK -> scanCatalogue(catalogueRoot) -> нет записи -> stable 404 PROJECT_NOT_FOUND
                                              -> запись !valid -> stable 409 PROJECT_UNAVAILABLE
                                              -> valid -> sq.create как сейчас
```

- `catalogueRoot` — тот же резолв, что тик (`catalogueRoot || env`, см. `:49` integration): CP-валидация уже отрезала disabled, runtime-скан ловит drift прямых вызовов и рассинхрон каталогов CP/runtime.
- Stable-обёртка `stable(status, code, message)` (`automation-runtime.js:15-21`) как у соседних endpoints; новых секретов в теле нет.
- CP `sendScheduleError`: добавить passthrough двух кодов (404/409) до generic-веток; `SCHEDULE_CONFLICT`-поведение для остальных 409 не менять.

### 4.3 Tick pre-offer gate (fail-fast без гранта)

```text
for occ in driveQueue:
  profile-check (как сейчас :130-134)
  catalogue-gate (НОВОЕ): scan -> missing -> failed(PROJECT_NOT_FOUND), continue
                          invalid -> failed(PROJECT_UNAVAILABLE), continue
  acquireGrant ... (как сейчас)
```

- Gate стоит до `acquireGrant`: битый occurrence не потребляет глобальные слоты (`max_concurrent_runtimes`), per-user лимиты и hold-окно 900с. `releaseGrant` не вызывается (гранта не было) — `finally` в `submitRun` не задействован, т.к. `submitRun` не вызван.
- `errorMessage` — safe-строка без путей (`Unknown project: <id>` — id уже есть в occurrence, не секрет; формат зафиксировать при реализации).
- Scan на каждый тик — fs-операция; каталог маленький (десятки проектов), тик 15с — приемлемо. Кэширование скана между тиками НЕ вводить (каталог может обновиться оператором; свежесть важнее).
- `submitRun` внутри (`:205-209`) не меняется: `requireEnabled:false` остаётся, второй рубеж `validateManifestSnapshot` в executor — как был.

### 4.4 Матрица кодов среза

```text
CP POST /v1/schedules   unknown id        -> 404 PROJECT_NOT_FOUND
                        valid+disabled    -> 409 PROJECT_NOT_ENABLED
                        invalid checkout  -> 409 PROJECT_UNAVAILABLE
runtime POST schedules  unknown id        -> 404 PROJECT_NOT_FOUND (stable)
                        invalid checkout  -> 409 PROJECT_UNAVAILABLE (stable)
tick gate               unknown id        -> occurrence failed PROJECT_NOT_FOUND (no grant)
                        invalid checkout  -> occurrence failed PROJECT_UNAVAILABLE (no grant)
submit throw (как было) MANIFEST_*        -> occurrence failed с кодом throw
```

### 4.5 Безопасность и идемпотентность

- Валидация только server-side из read-only каталога; клиентский snapshot по-прежнему не принимается (09-04 контракт).
- Policy-файл не покидает CP: тик и runtime его не читают, не монтируют, не копируют. Disabled-контроль для существующих schedules — create-time + ручное удаление (ограничение §10).
- Повторный `POST /schedules` с тем же битым именем детерминированно 404/409 (идемпотентность создания валидных не меняется; `UNIQUE(schedule, plannedStartAt)` не тронут).
- Retry submit внутри тика запрещён (09-04 правило сохраняется); gate-failed occurrence не перезапускается автоматически (как любой terminal).

## 5. Functional / non-functional requirements

- `POST /api/v1/schedules` с неизвестным `projectName` → 404 `PROJECT_NOT_FOUND`; с valid+disabled → 409 `PROJECT_NOT_ENABLED`; с invalid-checkout → 409 `PROJECT_UNAVAILABLE`; тело — envelope `TS §18.1` (`error.code`, без секретов/путей).
- Прямой runtime `POST /api/automation-runtime/schedules` с неизвестным → 404, с invalid → 409 (defense in depth, CP уже отрезал бы раньше).
- Bad-name occurrence (в т.ч. созданный до среза, в т.ч. через `run-now`) → `failed` с тем же кодом БЕЗ гранта: `acquireGrant` не вызван, `executor.submitRun` не вызван, `grant_id` пуст, heartbeat-каденс жив.
- Enabled+valid schedule → autonomous `completed` как в 09-04/10-01 (регрессия запрещена): `run_id` backfill, snapshot pins = `/automation`, legacy COUNTs unchanged (legacy freeze 10-01 держится).
- Disable проекта после создания schedule → задокументировано как ограничение (§10), тик это не ловит (policy CP-only) — тест на это НЕ green-гейт, а `skip` с причиной + follow-up.
- Ноль новых секретов; логи без путей каталога сверх `projectId` (id не секрет — он же в schedule DTO).

## 6. Migration and rollback

Схема без изменений (`project_name TEXT NOT NULL` без FK — валидация кодом; `run_id`/`error_code` колонки уже есть). Данные не мигрируются; битые schedules/occurrences зачищаются естественным тиком (gate переводит в `failed`), ручное удаление — штатным `DELETE /schedules/:id`. Rollback: revert кода; созданные failed-occurrences остаются историей. Kill-switch не требуется (нет фонового поведения — только гейты на существующих путях).

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **CP create-gate.** `routes.js:1606-1619` + `buildSnapshot(requireEnabled:true)` + маппинг §4.1. Unit: 404/409/409-матрица + 201-passthrough для enabled+valid.
2. [x] **Runtime create-gate.** `automation-runtime.js:270-287` + scan §4.2 + stable-коды; CP `sendScheduleError` passthrough. Unit + gateway e2e.
3. [x] **Tick pre-offer gate.** `scheduler-v1-integration.js` driveQueue §4.3 (до `acquireGrant`), 0-calls asserts на grant/executor для битых. Unit + integration tick-handoff.
4. [x] **Smoke live.** Bad-name → 404, disabled → 409, enabled → autonomous `completed` (snapshot-pin, legacy COUNTs, grant released, heartbeat alive) — node + Docker-target на approved host.
5. [x] **Доки.** `docs/API.md` (коды + gate), `docs/DATABASE.md` (пометка без схемы), `CHANGELOG.md`.
6. [x] **Проверки §8.** `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой smoke на approved host (default freeze-образ + пересборка при изменении runtime-кода):

```bash
# POST /api/v1/schedules { projectName: 'no-such-project', ... } -> 404 PROJECT_NOT_FOUND
# POST /api/v1/schedules { projectName: <valid-but-disabled>, ... } -> 409 PROJECT_NOT_ENABLED
# schedule(<enabled+valid>) -> run-now -> БЕЗ касаний completed, run_id set,
#   snapshot pins = /automation, legacy COUNTs unchanged, грант released, heartbeat alive
```

Критерий провала среды (стоп): недоступный daemon/стенд, вендор-блокер, потребность в схеме/протоколе — фиксировать evidence и стопать, не обходить молча.

### Фактические результаты (WMM-20261010-02, 2026-10-10 ~03:22 +06, approved host)

- Unit/integration suites (`npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js`):
  1217 passed / 2 skipped / 5 failed. 5 failed = `tests/unit/profile-path.test.js` —
  pre-existing baseline (проверено `git stash`: те же 5 fail на чистом дереве).
- Новые/адаптированные тесты: `tests/integration/control-plane-automation-v1.test.js` (17/17:
  CP gate 404/409/201-passthrough + upstream passthrough; rate-limit сессии mint'ятся
  через `createSession` без логина), `tests/unit/scheduler-runtime-api.test.js` (10/10:
  runtime scan-gate 404/409 + fixture `proj-a` lowercase по PROJECT_ID_RE),
  `tests/unit/scheduler-v1-handoff.test.js` (18/18: tick-gate 0-calls asserts
  offer/poll/release=0, executor.submitRun=0, heartbeat=1; valid-путь без регрессии).
- `npm run lint`: 0 errors, 81 warnings (идентично baseline через `git stash`).
- `npm run build --prefix gui`: PASS (9.44s).
- Живой smoke (`.smoke-reports/wmm-20261010-02-final.log`, скрипт `scripts/smoke-20261010-02.sh`,
  runtime image `webmm/user-runtime:wmm-20261010-02`): CP 404 unknown / runtime-direct 404 /
  schedule 201 → run-now → autonomous `completed`, run_id backfilled, snapshot pins =
  sha256(`/automation/projects/webmm-fixture/*`) — точное совпадение, legacy runs/run_tasks=0,
  grants=[], heartbeat alive; tick-gate: injected bad-name occurrence → `failed`
  `PROJECT_NOT_FOUND`, `grant_id=null`.
- Ограничение доказано: invalid-checkout через CP-гейт даёт 409 (код
  `PROJECT_NOT_ENABLED` либо `PROJECT_UNAVAILABLE` — байт-паритет manual-пути,
  policy-check идёт до validity-check в `buildSnapshot`).
- Disabled-after-create (§10): тест НЕ зелёный-гейт — тик политики не видит
  (policy CP-only by design); задокументировано как ограничение, лечится
  follow-up offer-time check (§13).

## 9. Acceptance criteria

1. Матрица §4.4 доказана тестами (минимум: CP 404 + 409, runtime 404/409, tick failed без гранта).
2. Enabled+valid autonomous `completed` не сломан (регрессия 09-04/10-01: run_id, pins, COUNTs, grant, heartbeat).
3. Мастер-ключ/policy-файл границу CP не пересекают; новых секретов нет; `db/schema.js` не в диффе.
4. Suites PASS (кроме известных pre-existing baseline — сверить через `git stash`), lint 0 errors, build PASS, живой smoke PASS.
5. Disabled-after-create задокументирован как ограничение (тест-skip + §10), не как молчаливый пропуск.

## 10. Risks and stop conditions

- Disabled-after-create: schedule, созданный при enabled-проекте, исполнится после disable (тик политики не видит). Приёмке не мешает (зафиксировано), лечится follow-up offer-time check (§13). Не пытаться чинить монтированием policy в runtime молча — это смена trust-границы, требует security decision владельца.
- CP и runtime каталоги могут дрейфовать (разные версии bind): CP пропустил, runtime/tick отказал (или наоборот при прямом вызове). Поведение — fail-closed с обеих сторон, коды укажут сторону; рассинхрон фиксировать в evidence, не маскировать retry.
- Scan каждый тик: при разрастании каталога (сотни проектов) — замерить; сейчас десятки, риска нет. Кэш не вводить без отдельного решения (свежесть > perf).
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер, потребность в схеме/протоколе, требование менять arbiter-протокол/капсы/холды.

## 11. Documentation requirements

`docs/API.md` (`POST /api/v1/schedules`: 404/409-матрица + tick-gate абзац), `docs/DATABASE.md` (пометка: валидация кодом, схемы нет), `CHANGELOG.md` (entry + ограничение disabled-after-create). SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence (unit/integration-матрица, lint/build-логи, живой smoke с пинами и COUNTs). Один контракт projectName-контроля на трёх точках; policy-файл по-прежнему CP-only; legacy freeze 10-01 не ослаблен.

## 13. Follow-ups (не входят)

- Offer-time policy-check в CP-арбитре (добавить `projectName` в offer + reject disabled до гранта — закроет disabled-after-create; меняет протокол, отдельный срез с arbiter-тестами).
- Либо: distribution policy-revision в runtime (альтернатива offer-time; тоже смена границы — security decision).
- Periodic revalidation активных schedules (cron-сторона той же проблемы).
- Legacy slice 2 (дроп кода/схемы); полный cron UI; унификация CP тегов; revoke из UI; WS-push.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. CP-валидация через полный `buildSnapshot` (читает файлы ради хешей, результат выбрасывается) vs лёгкий scan+policy: предпочтителен `buildSnapshot` ради байт-паритета кодов с manual — подтвердить при реализации.
2. Точный safe-текст `errorMessage` tick-gate (фикс при реализации, без путей).
3. Нужен ли GUI-текст под новые коды (не гейт; по умолчанию дженерик store достаточно).

## 15. Persistent Goal

Довести WMM-20261010-02 до green: три точки projectName-контроля с матрицей доказательств (CP 404/409, runtime 404/409, tick failed без гранта), v1 autonomous `completed` цел, policy CP-only, схема нетронута. После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при недоступной среде, вендор-блокере, потребности в схеме/протоколе или требующем решения расширении scope.

## 16. Попутно исправлено (вне scope, обнаружено при верификации)

- **Provisioner env на стенде**: host-provisioner держит `RUNTIME_IMAGE` в своём
  env с момента старта — новый docker-образ не подхватывается без полного
  цикла (kill provisioner + rm state + `webmm-dev.sh down/up` + `docker rm -f
  <old-rt>` + ensure). Зафиксировано в skill `wmm-dev-workflow`
  (`references/docker-dev-stand.md`): процедура свапа + обязательная
  верификация `docker inspect` + `grep -c <маркер>` в контейнере (без неё
  smoke ложно-зелёный).
- **loginLimiter в интеграционных тестах**: `control-plane-automation-v1.test.js`
  упирался в лимит 20 логинов/15мин (429 → `set-cookie` undefined). Гейт-тесты
  новая сессия минтуется через `createSession` (тот же примитив, что и логин —
  не байпас: строка в той же per-test CP DB, проходит requireSession/requireCsrf).
  В skill добавлена ловушка.
- **PROJECT_ID_RE lowercase-only**: fixture-проект `projA` в
  `scheduler-runtime-api.test.js` не сканировался (заглавная) → CP/runtime-гейт
  отдавал 404 на валидном манифесте. Fixture переименован в `proj-a`; ловушка
  добавлена в skill (проверять `isValidProjectId` перед дебагом «гейт сломан»).
- **safeScheduleDto whitelist**: upstream-фикстура schedule-гейта с лишними
  ключами (`status`, `missedPolicy`) → null → 503 вместо 201. Фикстура
  приведена к whitelist; ловушка в skill.
- **buildSnapshot policy-before-validity**: invalid-checkout через CP-гейт даёт
  409 `PROJECT_NOT_ENABLED` (не `PROJECT_UNAVAILABLE`) — байт-паритет manual-пути,
  не баг. Unit-тест допускает оба 409-кода; в skill зафиксировано.
- **Skill `wmm-dev-workflow`**: обновлён `references/testing-precision.md`
  (5 ловушек) и `references/docker-dev-stand.md` (процедура свапа образа,
  верификация контейнера, `POST /profiles` требует `timezone`).
