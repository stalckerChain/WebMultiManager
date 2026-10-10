# TASK — WMM-20261010-03: Offer-time policy-check в CP-арбитре (disabled проект не получает грант)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-10 (review re-proof пройден лично) |
| Completed | 2026-10-10. Offer-time policy-гейт доказан: 400/404/409-матрица до upsert (строк и грантов 0), тик маппит отказ в тот же код, live disable→failed→re-enable→completed; миграция аддитивна; arbiter-флейк разобран как load-gate бокса, не регрессия. |
| Baseline | `6bf4435` on main (close WMM-20261010-02 projectName validation) |
| Scope | Offer несёт `projectName`; CP отклоняет offer disabled/unknown/invalid проекта ДО `upsertOffer` (грант невозможен); тик маппит отказ в occurrence failed с тем же кодом. Плюс аддитивная колонка `project_name` в `cp_schedule_offers` (audit). Policy-файл по-прежнему CP-only |
| Architecture | Последний незакрытый policy-шов dispatch-цепочки: create-time (10-02) ловит создание, tick-gate (10-02) ловит несуществующее, offer-time ловит disable-после-создания — в точке, где политика доступна (CP), до потребления слотов/лимитов/hold. Протокол аддитивный (поле опционально), миграция аддитивная (NULL-колонка), поведения вне policy-пути не меняются |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Ограничение 10-02 §10, принятое как known limitation: тик не видит `enabled-projects.txt` (policy CP-only by design), поэтому schedule, созданный при enabled-проекте, продолжает исполняться после disable оператором. Create-gate и tick-gate эту дыру не закрывают — оба смотрят в каталог, а не в политику.

Точка, где политика доступна И решение ещё не стоило ничего: `POST /internal/scheduler/offer` (CP, `internal-scheduler-routes.js:84-115`). Сейчас offer несёт только идентификаторы (`runId/profileId/taskIds/plannedAt`, клиент `:145-156`, TS §16.6) — CP физически не может проверить policy. Хватит одного опционального поля, чтобы CP отклонял offer до `upsertOffer`: ни строки в `cp_schedule_offers`, ни гранта, ни hold-окна, ни слотов.

Цель среза: disable проекта оператором останавливает ВСЕ будущие исполнения его schedules (следующий тик offer-ится → отказ → occurrence failed), без distribution политики в runtime и без смены trust-границ.

## 2. Scope

In scope:

- Протокол: `POST /internal/scheduler/offer` принимает опциональное `projectName` (строка). Отсутствует → поведение как сейчас (backward compat на время rollout; backstop — tick-gate 10-02). Присутствует → policy-гейт до `upsertOffer`:
  - не `isValidProjectId` → 400 `INVALID_PROJECT_NAME`;
  - `buildSnapshot(projectName, { catalogueRoot, policyPath, requireEnabled: true })` (тот же вызов, что create-gate 10-02 и manual; snapshot выбрасывается) → `PROJECT_NOT_FOUND` 404 / `PROJECT_NOT_ENABLED` 409 / `PROJECT_UNAVAILABLE` 409, тексты байт-в-паритет с `sendRunError`;
  - отказ — ДО вставки offer (ни `cp_schedule_offers`, ни грантов, ни cursor-движения).
- Миграция CP: `ALTER TABLE cp_schedule_offers ADD COLUMN project_name TEXT NULL` по образцу `migrateControlPlaneTables` (`db.js:124-139`, PRAGMA-check + ADD; backfill не нужен — NULL для старых строк). `upsertOffer` принимает и пишет `projectName` (insert + re-offer refresh-ветка `:177-180` обновляет и его); SELECT-списки, где перечислены колонки (`arbiterStep :353-356`), добавить `project_name` (audit/наблюдаемость; диспетчерская логика не меняется).
- Клиент (`scheduler-arbiter-client.js`): `offer()` отправляет `projectName` (`occurrence.projectName`); `acquireGrant` прокидывает поле прозрачно (сигнатура occurrence `{ runId, profileId, taskIds, plannedAt, scheduledFor, projectName }`).
- Тик (`scheduler-v1-integration.js:115-169`): `occurrenceData` включает `projectName: occ.project_name`; catch-ветка `:165-168` маппит отказ offer: распарсить `err.body` (JSON `{ error: { code } }` / `{ code }` — оба шейпа, см. `upstreamRunCode` образец `routes.js:1339-1346`); коды `PROJECT_NOT_FOUND/PROJECT_NOT_ENABLED/PROJECT_UNAVAILABLE` → occurrence failed с ТЕМ ЖЕ кодом; всё остальное → `dispatch_failure` как сейчас. `pollGrant`-404 (`NO_GRANT`/`OFFER_NOT_FOUND`) не трогать — это нормальное ожидание.
- Тесты: unit (offer: disabled → 409 + нет строки в offers; unknown → 404; invalid → 409; bad-shape → 400; без projectName → 201 compat; upsert пишет project_name; миграция на старой БД без колонки; tick: отказ offer → failed с кодом, `releaseGrant` не вызван, грантов в CP 0; enabled-путь без регрессии), integration (CP offer e2e через HMAC-роутер), smoke live (disable → run-now → failed `PROJECT_NOT_ENABLED`, `grant_id` пуст, грантов 0, heartbeat alive; re-enable → autonomous `completed`).
- Доки: `docs/API.md` (offer-поле + коды отказа), `docs/DATABASE.md` (колонка + миграция), `CHANGELOG.md`.

Out of scope (строго):

- distribution политики/ревизии в runtime, чтение policy тиком (граница не меняется);
- grant-time проверка в `arbiterStep` (отказ на offer достаточен; степ работает только с `offered`-строками — битые туда не попадают);
- periodic revalidation активных schedules / уже выданных грантов (выданный грант дорабатывает — hold 900с; отмена на середине запрещена архитектурой 07-01);
- ручной revoke/повтор старых failed occurrences;
- `PATCH/DELETE/cancel`, manual-путь (уже gated), legacy slice 2, cron UI, WS-push, CP-теги.

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Offer-сервер: `internal-scheduler-routes.js:84-115` (auth → shape runId/profileId/taskIds/plannedAt → `upsertOffer` → 201; catch: INVALID_OFFER 400, иначе 500). Документация протокола `:14-19`.
- `upsertOffer` (`scheduler-arbiter.js:156-187`): required `runId/profileId/taskIds/plannedAt` (иначе `INVALID_OFFER`), idempotent по `UNIQUE(user_id,run_id,profile_id,planned_at)`, granted-строки не перезаписывает.
- `arbiterStep` (`:336-437`): читает только `status='offered'` (`:353-356`, явный SELECT-список без `project_name`), гранты — insert + `offered→granted`.
- Схема CP: `control-plane/db.js:91-101` (`cp_schedule_offers` без project-колонки), миграции `:124-139` (аддитивный паттерн PRAGMA+ALTER).
- Клиент: `offer() :145-156` (тело без projectName), `acquireGrant :187-209` (Step 1 offer-throw → наружу), `pollGrant :109-138` (404 → null — норма).
- Тик: `occurrenceData :137-143` (без projectName), submit-вызов `:157`, catch `:165-168` (всегда `dispatch_failure`), pre-offer gate 10-02 (existence/validity, политики нет).
- Create-gate 10-02: `routes.js:1606+` (`buildSnapshot requireEnabled:true`, snapshot discard) — переиспользовать тот же вызов и `catalogueConfig()`.
- `catalogue-policy.js`: `isValidProjectId :39-41`, `buildSnapshot` коды NOT_FOUND/NOT_ENABLED/UNAVAILABLE.
- Unified `RUNTIME_IMAGE` пинит флот рантаймов (10-01/09-03) — mixed-version окно короткое; старое поведение без поля сохраняется.

## 4. Required design

### 4.1 Offer-gate (CP, до upsert)

```text
POST /offer { userId, runId, profileId, taskIds, plannedAt, projectName? }
  auth/shape как сейчас (порядок: auth -> ids-shape -> projectName-gate -> upsert)
  projectName absent -> upsert как сейчас (compat)
  projectName present:
    !isValidProjectId -> 400 INVALID_PROJECT_NAME
    buildSnapshot(requireEnabled:true) throw -> 404 PROJECT_NOT_FOUND
                                            -> 409 PROJECT_NOT_ENABLED
                                            -> 409 PROJECT_UNAVAILABLE
    ok (discard) -> upsertOffer(..., projectName) -> 201
```

- Порядок важен: дешёвые shape-проверки до fs-скана каталога (как в create-gate).
- Логи: отказ — `warn` с `userId/projectName/code` (без путей/секретов); успех — существующий `info` + projectName в полях.
- 500-ветка catch не меняется.

### 4.2 Миграция и хранение

```text
PRAGMA table_info(cp_schedule_offers) без project_name -> ALTER TABLE ADD COLUMN project_name TEXT NULL
upsertOffer(db, userId, offer{..., projectName?}): INSERT включает колонку (NULL если нет);
  re-offer refresh UPDATE ставит offered_at/status И project_name (чтобы апгрейд runtime с old->new фиксировал имя).
SELECT-списки: arbiterStep :353-356 + project_name (не используется в решениях — только audit/логи/будущее).
```

- Backfill старых строк не нужен (NULL = «offer до projectName-эры»).
- Rollback: revert кода; колонка остаётся (аддитивна, читателям без неё всё равно).

### 4.3 Клиент и тик

```text
offer({..., projectName}) -> POST включает projectName если непустая строка, иначе omit (не null!)
tick: occurrenceData.projectName = occ.project_name
catch(err): parse err.body -> code in {PROJECT_NOT_FOUND, PROJECT_NOT_ENABLED, PROJECT_UNAVAILABLE}
  -> failed с этим кодом (errorMessage safe-строка, без путей)
  else -> dispatch_failure (как сейчас)
```

- `acquireGrant` Step 1 throw при отказе — гранта нет, `releaseGrant` не вызывается (tick catch вне submit-контекста — проверить, что release там и так только внутри `submitRun.finally`, не дублировать).
- `pollForGrant`-путь (re-drive offered) не меняется: отклонённые offers не существуют, re-drive их не видит.
- Heartbeat-каденс не меняется (sawDuePending уже true — `waiting`).

### 4.4 Матрица кодов среза

```text
offer без projectName              -> 201 как раньше (compat)
offer bad-shape projectName        -> 400 INVALID_PROJECT_NAME
offer unknown id                   -> 404 PROJECT_NOT_FOUND (до upsert, строк 0)
offer valid+disabled               -> 409 PROJECT_NOT_ENABLED (до upsert, грантов 0)
offer invalid checkout             -> 409 PROJECT_UNAVAILABLE
tick при отказе                    -> occurrence failed тем же кодом, grant_id пуст
disable -> run-now (live)          -> failed PROJECT_NOT_ENABLED, grants [], heartbeat alive
re-enable -> run-now (live)        -> autonomous completed (регрессии нет)
```

### 4.5 Безопасность и идемпотентность

- Policy решает только CP по своему файлу; runtime не получает ни файла, ни новой capability (поле — имя проекта, уже известное рантайму из его schedule-строки).
- Отказ детерминирован и идемпотентен: повторный offer того же occurrence — тот же отказ, строк 0 (UNIQUE-идемпотентность не задействована, т.к. вставки нет).
- Mixed-version: старый runtime без поля — fail-open к поведению 10-02 (tick-gate ловит несуществующее; disabled исполнится до bump образа — окно закрывается unified-образом; зафиксировать в evidence версию образа рантайма).
- Мастер-ключ границу не пересекает (HMAC-derive как был, 09-03).

## 5. Functional / non-functional requirements

- Disable оператором (`admin PUT /operator/projects`) → следующий тик по schedule этого проекта: offer отклонён, occurrence `failed PROJECT_NOT_ENABLED`, `grant_id` NULL, в `cp_schedule_offers`/`cp_dispatch_grants` новых строк 0, heartbeat alive, тик жив.
- Unknown/invalid/bad-shape projectName в offer → 400/404/409-матрица §4.4, строк 0.
- Offer без projectName → 201 (compat), дальше цепочка 10-02 без изменений.
- Re-enable → run-now → autonomous `completed` (run_id, pins, legacy COUNTs, грант released) — регрессии нет.
- Per-tick overhead: один catalogue-scan уже есть в tick-gate 10-02; CP offer-gate — один scan на offer (offer-каденс ≤ tick-каденс). Кэшей не вводить.
- Логи без путей/секретов; envelope ошибок — `TS §18.1` shape как у соседних internal-ошибок (`{ error: { code, message } }`).

## 6. Migration and rollback

Миграция аддитивная (NULL-колонка, §4.2); runtime-БД не меняется вообще; `automation_schedules_v1` не меняется. Данные не мигрируются (NULL для старых offers). Rollback: revert кода + recreate CP (колонка игнорируется старым кодом); созданные failed-occurrences — история. Отдельный kill-switch не нужен (гейт только отклоняет, не включает фонового поведения).

## 7. Implementation plan (пошагово, порядок обязателен)

1. [ ] **Миграция + upsert.** `control-plane/db.js` (PRAGMA+ALTER) + `upsertOffer(projectName?)` + SELECT-списки. Unit на старой БД (без колонки → появляется, NULL) и новой.
2. [ ] **Offer-gate.** `internal-scheduler-routes.js` §4.1 + логи. Unit: 400/404/409-матрица, compat без поля, строк 0 при отказе.
3. [ ] **Клиент + тик.** `offer()` поле + `occurrenceData.projectName` + catch-маппинг §4.3 (оба body-шейпа). Unit: отказ → failed с кодом, release 0 calls, грантов 0; enabled-путь без регрессии.
4. [ ] **Smoke live.** Disable → failed `PROJECT_NOT_ENABLED` (гранты [], heartbeat alive) → re-enable → `completed` (pins, COUNTs, release) — на approved host, образ с пересборкой.
5. [ ] **Доки.** `docs/API.md`, `docs/DATABASE.md`, `CHANGELOG.md`.
6. [ ] **Проверки §8.** `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой smoke на approved host (runtime-образ с пересборкой — gotcha 10-01/10-02: без пересборки стенд едет на старом `src/`):

```bash
# admin disable <project> -> schedule(run-now) -> БЕЗ касаний failed PROJECT_NOT_ENABLED,
#   grant_id NULL, cp_schedule_offers/cp_dispatch_grants новых строк 0, heartbeat alive
# admin re-enable -> run-now -> completed, run_id set, pins = /automation,
#   legacy COUNTs unchanged, грант released
```

Критерий провала среды (стоп): недоступный daemon/стенд, вендор-блокер, потребность в схеме сверх §4.2 — фиксировать evidence и стопать, не обходить молча.

## 9. Acceptance criteria

1. Матрица §4.4 доказана тестами (минимум: 409 disabled + 404 unknown + compat 201 + tick failed с кодом).
2. Live: disable → failed без гранта (строк 0, heartbeat alive); re-enable → autonomous `completed` (регрессии 09-04/10-01/10-02 нет).
3. Policy-файл и мастер-ключ границу CP не пересекают; новых секретов нет; runtime-БД без миграций; CP-миграция строго аддитивна.
4. Suites PASS (кроме известных pre-existing baseline — сверить через worktree/`git stash`), lint 0 errors, build PASS, живой smoke PASS.
5. Mixed-version поведение зафиксировано в evidence (версия образа рантайма в smoke).

## 10. Risks and stop conditions

- Уже выданный грант (hold до 900с) дорабатывает после disable — архитектура 07-01 (текущие не убиваются); гейт действует со следующего offer. Не пытаться ревокать активные гранты в этом срезе.
- Offer-шторм отклонённых occurrences каждый тик (15с): отказ дешёвый (до upsert, без строк), но логи warn каждый раз — rate не менять, в evidence показать один цикл; если шум — отдельный срез backoff, не здесь.
- CP/runtime catalogue drift: CP отказал, runtime tick-gate пропустил бы — итог fail-closed (отказ раньше исполнения). Правильно, не маскировать.
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер, потребность в схеме сверх §4.2, требование менять hold/лимиты/grant-протокол сверх добавления поля.

## 11. Documentation requirements

`docs/API.md` (offer-поле + матрица отказов), `docs/DATABASE.md` (колонка `project_name` + аддитивная миграция), `CHANGELOG.md` (entry + disable/re-enable семантика). SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence (unit/integration-матрица, lint/build-логи, живой smoke disable→failed→re-enable→completed с COUNTs и грантами). Dispatch-цепочка полностью policy-gated: create (10-02) → offer (этот срез) → tick-existence (10-02) → submit pins (09-04). Legacy freeze 10-01 не ослаблен.

## 13. Follow-ups (не входят)

- Periodic revalidation активных schedules при смене политики (cron-сторона; offer покрывает fire-момент, между файрами schedule спит).
- Ручной revoke выданного гранта из UI (смена архитектуры hold — отдельный security decision).
- Legacy slice 2 (дроп кода/схемы); полный cron UI; унификация CP тегов; WS-push.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. `INVALID_PROJECT_NAME` 400 vs fold в `INVALID_RUN_INPUT`-стиль internal-кодов: предпочтителен явный `INVALID_PROJECT_NAME` (специфичнее тюнинга arbiter-тестов) — подтвердить при реализации.
2. Писать ли `project_name` в re-offer refresh-ветку (§4.2: да) — подтвердить тестом old-runtime→new-runtime переход.
3. Нужен ли индекс по `project_name` в offers (нет: чтений по нему нет, только audit-SELECT вручную) — по умолчанию нет.

## 15. Persistent Goal

Довести WMM-20261010-03 до green: offer несёт имя, CP отклоняет disabled до строк и грантов, тик маппит отказ, live доказывает disable→failed→re-enable→completed, миграция аддитивна, флот на одном образе. После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при недоступной среде, вендор-блокере, потребности в схеме сверх §4.2 или требующем решения расширении scope.
