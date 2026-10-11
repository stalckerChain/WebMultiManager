# TASK — WMM-20261011-02: Полный cron UI (cronExpr end-to-end: парсер, API, preview, интерфейс)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-11 (review re-proof пройден лично: грамматика/DST/OR живьём, гейты 1123/5 pre-existing, lint 0, build PASS, живой smoke принят по evidence) |
| Completed | 2026-10-11. Cron — полноправный режим: парсер, стена-зона, API, preview, UI, тик-покрытие; weekly без регрессии; схема нетронута. |
| Baseline | `1c02ee0` on main (close WMM-20261011-01) |
| Scope | Cron-расписания из UI: расширенный парсер (ranges/steps), Vixie-семантика, матчинг в IANA-timezone расписания, `cronExpr` в runtime+CP API (строго один режим), CP-local preview следующих срабатываний, редактор в Schedules.vue. Недельный режим не меняется |
| Architecture | Движок уже хранит/тикает `cron_expr` (колонка, `computeDue`, next-пересчёт в тике), но прод-пути его не пишут (API шьёт `null`, DTO без поля, UI без ввода) и парсер покрывает игрушечное подмножество. Срез доводит существующий каркас до контракта, не изобретая второй планировщик. Новых зависимостей нет (TZ — stdlib Intl) |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Состояние cron в коде — наполовину построенный мост (§3):

- Хранение/тик готовы: колонка `cron_expr`, `computeDue` идёт по cron-курсору, тик пересчитывает `next_fire_at` через `computeNextFromCron` — но в проде туда ничего не попадает: runtime create шьёт `cronExpr: null` (`automation-runtime.js:289`), DTO (`schedDto`, CP `safeScheduleDto`) поля не несут, UI (`Schedules.vue`, `stores/schedules.js`) ввода не имеет.
- Парсер (`parseCron`) понимает только `*`, числа и списки через запятую — стандартные `*/15`, `1-5`, `0 9 * * 1-5` отвергаются. Полноценный UI поверх него врал бы пользователю.
- Матчинг — в UTC (`getUTCMinutes/...`), поле `timezone` игнорируется (`computeNextFromTimeOfDay(from,…, _tz)` — параметр с подчёркиванием). TS §16.2 требует IANA-timezone и детерминированный DST.

Цель: расписание вида «каждый будний день в 09:30 Europe/Berlin» создаётся из UI, валидируется сервером, тикает в своей зоне, превью показывает следующие срабатывания до сохранения.

## 2. Scope

In scope:

- **Парсер** (`scheduler-v1.js:parseCron`): 5 полей, числа; добавить ranges (`1-5`), steps (`*/15`, `0-23/2`, `1-10/3` — шаг только с range или `*`), комбинации (`1-5,7`); границы полей (min 0-59, hour 0-23, dom 1-31, month 1-12, dow 0-6 + `7` как alias Sunday, нормализуется в 0); пробелы любые; пустые сегменты/имена (`MON`)/секундное 6-е поле — reject. Ошибки — `Error('invalid cron expression: ...')` как сейчас (контракт тестов сохранить).
- **Семантика**: Vixie dom/dow — когда оба поля restricted (не `*`), срабатывание при совпадении ЛЮБОГО (OR); когда одно `*` — решает другое. (Менять безопасно: ни одной прод-строки с `cron_expr` не существует — API всегда писал null.)
- **Timezone**: новый хелпер `getWallParts(date, timeZone)` (stdlib Intl, без зависимостей): cron матчится против wall-clock в зоне расписания. DST gap (несуществующее wall-время) — пропуск; DST overlap (двузначность) — оба инстанта срабатывают (разные UTC, детерминировано); задокументировать в `docs/API.md`. Недельный режим НЕ переводить (ограничение §10, отдельный срез).
- **Runtime API** (`automation-runtime.js`): `POST /schedules` принимает `cronExpr` (строка ≤64), строго один режим: либо (`timeOfDay`+`daysOfWeek`), либо `cronExpr` (оба/ни одного → 400). Валидация: shape → parse (400) → есть срабатывание в пределах 366 дней (day-coarse + minute-fine, иначе 400 «never fires»). `cronExpr` пишется в строку (trim), `timeOfDay/daysOfWeek` второго режима — NULL? схема `NOT NULL` у `time_of_day/days_of_week` — проверить: если NOT NULL, хранить для cron-режима sentinel (`time_of_day='--:--'`? грязно). Решение при реализации: либо миграция NULLability (аддитивная, с дефолтом), либо `timeOfDay='00:00', daysOfWeek='[]'` + флаг-режим `cron_expr IS NOT NULL` как источник истины. Предпочтительно второе (без миграции); зафиксировать в evidence. `PATCH`: смена режима + пересчёт `nextFireAt` (зеркально `:306-321`); `schedDto`/`occDto` + `safeScheduleDto` (CP) несут `cronExpr`.
- **CP proxy** (`routes.js:proxySchedule createSchedule/patchSchedule`): те же shape+parse+never-fires проверки до проксирования (CP держит копию валидации как для остальных полей — fail-fast до runtime), passthrough новых runtime-кодов не нужен (runtime отвечает тем же 400 `INVALID_SCHEDULE_INPUT`).
- **Preview** (CP-local, без runtime): `POST /api/v1/schedules/preview`, body — тот же schedule-input (режим + timezone), ответ `{ fires: [ISO×5] }` (или меньше, если окно 366д исчерпано + `truncated: true`?). Чистая функция движка, без БД/каталога/грантов; rate-limit общий. Нужен UI для живого превью до сохранения.
- **GUI** (`Schedules.vue` + `stores/schedules.js`): toggle режима (week / cron), cron-input + timezone (существующий input), live-preview (debounce → preview API, список + ошибки валидации серверным текстом), колонка таблицы показывает cron или время/дни, create/edit оба режима, i18n ru/en/zh.
- **Тик**: пути есть — покрыть тестами (cron due-цепочка, next-пересчёт, DST-gap пропуск).
- Тесты/доки/CHANGELOG как обычно.

Out of scope (строго):

- имена дней/месяцев (`MON`, `JAN`), секундное поле, `L/W/#` — не cron-стандарт Vixie-базы, не здесь;
- перевод недельного режима на TZ-матчинг (отдельный срез; зафиксировать limitation);
- смена tick-каденса/grant-механики, missedPolicy, retry, revoke, WS-push;
- удаление/миграция `time_of_day/days_of_week` NOT NULL (см. решение §2 без миграции);
- новые зависимости (Intl достаточно; `date-fns` в репо для другого — не тянуть).

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Парсер/матчинг: `scheduler-v1.js:108-135` (`*`/числа/списки, UTC-геттеры), `computeNextFromCron :156-165` (скан 31д), `computeDue :177-237` (cron-курсор `:225-226`), колонка `cron_expr :49`.
- Тик: `scheduler-v1-integration.js:119-120` (next через cron при наличии).
- API runtime: `schedInputError :243-263` (ключей cron нет), create `:270-287` (`cronExpr: null` `:289`), patch `:296-322` (только time/days/tz/active), `schedDto :222-231` (без cronExpr).
- CP: `proxySchedule createSchedule` (`routes.js:1606-1619`, shape-only), `safeScheduleDto :1552-1565` (без cronExpr), patch-ключи `:1629` (без cron).
- GUI: `Schedules.vue:56-90` (форма time/days/tz/missedPolicy, колонки `:26-29`), `stores/schedules.js:28-34` (body без cron).
- Тесты-опоры: `scheduler-v1.test.js:52+` (`parseCron('0 9 * * 1,3,5')` — контракт формата ошибок держать), wiring/handoff cron-упоминания.
- Прод-факт: `cron_expr` всегда NULL (других писателей колонки нет — проверить grep'ом при реализации).

## 4. Required design

### 4.1 Грамматика поля

```text
field := item (',' item)* ; item := '*' | '*/step' | 'a-b' | 'a-b/step' | number
bounds: min 0-59, hour 0-23, dom 1-31, month 1-12, dow 0-6 (+7→0)
```

- Шаг без базы (`/15`) — reject; `*/0`, out-of-range, `5-1` (инверсия), пустые item — reject. Лимит длины всего выражения 64.
- `match(wallParts)`: числа/списки как сейчас + range/step-предикаты; dom/dow — Vixie OR (§2).

### 4.2 Wall-clock helper

```text
getWallParts(instant, timeZone) -> { minute, hour, day, month, dow }
  via Intl.DateTimeFormat('en-US', { timeZone, ..., hourCycle: 'h23' })
```

- Невалидная зона → throw (API маппит в 400; список зон не валидируем — Intl сам authority; `timeZone` длина ≤64 как сейчас).
- Матчинг идёт по wall-частям UTC-инстанта-кандидата; скан — UTC-минутами (31д для next, 366д coarse для never-fires). DST-gap естественно пропускается (таких wall-минут нет у инстантов), overlap даёт два инстанта — оба срабатывают.

### 4.3 API-контракт

```text
POST /api/v1/schedules { ..., cronExpr? } — ровно один режим, иначе 400
  cronExpr: trim, ≤64, parse OK, fire ≤366д, иначе 400 INVALID_SCHEDULE_INPUT
  ответ DTO + cronExpr + nextFireAt (по cron)
PATCH: cronExpr/timeOfDay/daysOfWeek пересчёт nextFireAt; очистка режима — cronExpr: null + time/days (и наоборот)
POST /api/v1/schedules/preview { mode-fields } -> { fires: ISO[0..5] } (CP-local, без auth-изменений: та же requireSession)
```

- Runtime и CP валидируют независимо (fail-fast на CP, defense на runtime — как projectName в 10-02).
- `missedPolicy`/create-остальное не меняется.

### 4.4 GUI

- Toggle week/cron в create+edit; cron-input моноширинный + пример-плейсхолдер (`*/15 9-18 * * 1-5`); preview-блок (debounce 400мс, 5 дат локальным форматом + timezone-подпись); серверные 400 — текстом под полем; таблица: `cronExpr ?? timeOfDay + days`.
- i18n-ключи `schedules.cron*` в ru/en/zh.

## 5. Functional / non-functional requirements

- `0 9 * * 1-5` Europe/Berlin: срабатывания 09:30 Berlin wall (зим/лет — по стене, не сдвиг UTC); DST-gap день — пропуск без failed; overlap — два occurrence с разными UTC.
- `*/15 9-18 * * *` валиден и тикает; `61 * * * *`, `MON * * * *`, `* * * *` (4 поля), `never: 0 0 30 2 *` → 400 с понятным текстом.
- Смешанный body (cron + time/days) → 400; weekly-путь без регрессии (матрица старых тестов green).
- Preview без сохранения: 5 дат за ≤31д; пустой `fires: []` для редких валидных (напр. 29 Feb вне окна) + флаг.
- Perf: parse — микросекунды; next-скан ≤44k итераций на вызов (как сейчас); preview — тот же бюджет; тик-каденс не меняется.
- Ноль новых секретов/зависимостей; логи без выражений сверх debug (cron-строка не секрет, но не спамить).

## 6. Migration and rollback

Схема без изменений (колонка есть, NOT NULL вопрос решается без миграции по §2). Данные не мигрируются (cron-строк в проде нет). Rollback: revert кода; созданные cron-schedules после отката тикают по `computeDue`-fallback? — после revert движок cron-пути тоже старые (они и так в коде с 07-01): поведение downgrade = как до среза (невалидированные cron-строки невозможны — их нечем было создать). Отдельный kill-switch не нужен.

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Парсер+семантика+wall-helper.** `scheduler-v1.js` (грамматика §4.1, Vixie OR, `getWallParts`, cron-матчинг на стене). Unit-матрица (bounds/steps/ranges/OR/DST-gap/overlap/never-fires).
2. [x] **API runtime+CP.** `cronExpr` в create/patch/DTO (§4.3), never-fires ≤366д, решение NOT NULL (§2). Unit + gateway e2e.
3. [x] **Preview.** CP-local endpoint + тесты (5 дат, пустое окно, 400-кейсы).
4. [x] **Тик-покрытие.** Cron due/next/DST unit (пути есть — зафиксировать).
5. [x] **GUI.** Toggle + preview + таблица + i18n; store-тесты.
6. [x] **Доки.** `docs/API.md` (грамматика+семантика+DST), `docs/DATABASE.md` (пометка без схемы), `CHANGELOG.md`.
7. [x] **Проверки §8.** `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой smoke на approved host (runtime-образ с пересборкой): cron-schedule → occurrences по стене зоны → run-now/completed цепочка как в 09-04; disabled-проект по cron → failed без гранта (регрессия 10-03); preview в UI.

### Фактические результаты (2026-10-11, Linux x64, node v26.8.1, ICU 78.3 full)

- `npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js` → **1126 tests: 5 failed, 1121 passed** (exit 1). Все 5 падений — `tests/unit/profile-path.test.js` (Windows-пути `C:\Users\...`, `exceeds maximum length`); pre-existing: `git stash` → тот же файл даёт те же 5 fail на baseline. Новых падений от среза нет.
- `npm run lint` → **0 errors, 43 warnings** (все pre-existing, в затронутых файлах — 0).
- `npm run build --prefix gui` → **PASS** (vite, 3377 modules, built in ~10s).
- `npm run typecheck` (`tsc --noEmit`) → pre-existing `TS18003 No inputs were found` (include `src/**/*` не матчит JS-only src); идентичен на baseline (stash-proof), срез не трогал.
- ICU в dev-окружении full (78.3); проверка small-icu внутри runtime-образа — пункт живого smoke.
- Новые тесты: `scheduler-cron-grammar.test.js` (19: грамматика, bounds, rejects-контракт, Vixie OR, getWallParts, DST-gap/overlap, never-fires Feb29-контроль), `scheduler-cron-tick.test.js` (5: cron due-цепочка на стене, gap-день без occurrence, overlap — два инстанта, weekly-fallback, cap), `scheduler-runtime-api.test.js` +8 (cron create/DTO/sentinels, режимы-400-матрица, PATCH-переключение обеих сторон, невалидный cron не меняет расписание), `control-plane-automation-v1.test.js` +4 (preview cron Berlin-wall×5 ascending, weekly-превью, rejects-матрица, пустой Feb-29), `gui-schedules-store.test.js` +3 (cron-body без weekly-полей, preview cron/weekly).
- Смоук-файлы/скрипты: новых не добавлялось (срез code-only).
- Живой smoke на approved host — **выполнен 2026-10-11** (docker-стенд, свежий образ `webmm/user-runtime:wmm-20261011-02-072308` — срез меняет runtime-код парсера, старый образ с запечённым `scheduler-v1.js` не содержит `nextCronMatch`, поэтому пересборка была обязательна). Evidence: `.smoke-reports/wmm-20261011-02-final.log` (скрипт `scripts/smoke-20261011-02.sh`):
  - (а) ICU-in-image: `77.1|Europe/Berlin|2025-07-15T09:30` — полный ICU, зона резолвится, стена зоны верна;
  - (б) cron-schedule (`30 9 * * 1-5`, Europe/Berlin) → run-now → `completed`; `run_status: completed`, `snapshot_pins_match: true` (sha256 каталога), `legacy_runs/run_tasks: table-absent`, `occurrence: {status: completed, grant: false}` (грант released), `grants_active: 0`, `heartbeat_alive: true`; `nextFireAt=2026-10-12T07:30:00.000Z` (09:30 Berlin wall, зимнее время);
  - (в) disabled-project create → `409` (PROJECT_NOT_ENABLED — политика оператора);
  - (г) preview: 5 дат (`truncated: true`, первая 2026-10-12T07:30Z = 09:30 Berlin); Feb-29 → `fires: 0, truncated: false`.
- Замечания ревью (закрыты):
  1. Коммент `truncated` в routes.js исправлен (семантика «список достиг PREVIEW_MAX, окно не исчерпано»).
  2. Смешанный PATCH (`cronExpr`+weekly) → **400** (CP fail-fast + runtime defense), тестами закрыто; `nextFireAt` пересчитывается только при смене определяющих полей (isActive-only хранит прежнее) — тест закрыт.

## 9. Acceptance criteria

1. Грамматика §4.1 + Vixie OR доказаны матрицей (включая reject-кейсы и `7`→Sunday).
2. TZ: Berlin DST-gap пропуск + overlap-два-инстанта доказаны (детерминированные даты в тестах).
3. API-матрица §4.3 (режимы, never-fires, PATCH-переключение) + preview endpoint.
4. GUI: оба режима end-to-end, preview до сохранения, i18n три языка.
5. Weekly-регрессии нет; suites PASS (кроме pre-existing), lint 0, build PASS, живой smoke PASS.

## 10. Risks and stop conditions

- Vixie OR vs AND: прод-данных с cron нет — безопасно, но зафиксировать выбор в CHANGELOG (пользователи 07-01 эпохи могли читать код — поведения в проде не было).
- Never-fires скан 366д: day-coarse обязателен (минутный — 500k+ итераций на запрос); perf assert в тестах (preview p95 — зафиксировать порядок, напр. <200мс).
- Intl-зоны: экзотика вида `Factory` — Intl бросит → 400, ок. Системный ICU в node-образе полный (проверить при реализации `node -e` на runtime-образе — если small-icu, стоп с evidence).
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер, потребность в схеме, требование менять tick/grant-протокол.

## 11. Documentation requirements

`docs/API.md` (грамматика, OR-семантика, DST-правила, preview-контракт), `docs/DATABASE.md` (без схемы — пометка + NOT NULL решение), `CHANGELOG.md`. SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence. Cron — полноправный режим расписаний: парсер, зона, API, preview, UI, тик.

## 13. Follow-ups (не входят)

- Недельный режим на wall-матчинг (убрать `_tz` игнор).
- Имена (`MON`), секунды, `L/W/#`.
- Periodic revalidation; revoke гранта; WS-push; CP-теги; probe-чистка; system_config-ключи; account-setup редизайн.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. NOT NULL `time_of_day/days_of_week` для cron-строк: sentinel vs миграция (предпочтительно sentinel + `cron_expr IS NOT NULL` как истина).
2. Preview-флаг пустого окна (`truncated` vs пустой `fires`) — выбрать один.
3. ICU в runtime-образе full/small — проверить первым делом (риск §10).

## 15. Persistent Goal

Довести WMM-20261011-02 до green: грамматика, стена-зона, API, preview, UI и тик-покрытие с матрицей доказательств; weekly цел; схема нетронута. После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при недоступной среде, вендор-блокере, потребности в схеме или требующем решения расширении scope.
