# TASK — WMM-20261011-01: Scheduler-v1 таблицы создаются с первого прохода (migration-order quirk)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-11 (review re-proof пройден лично: quirk доказан stash-тестом до/после) |
| Completed | 2026-10-11. Ensure вне widening-ветки: quirk-кейс green, no-op второго прохода, widening цел, suites 1086/5 pre-existing, lint 0, build PASS. |
| Baseline | `f9783f7` on main (close WMM-20261010-04 legacy slice 2) |
| Scope | Вынести ensure scheduler-v1 таблиц из `migrateAutomationV1Statuses` в безусловный шаг `migrateTables`: БД без v1-таблиц получает полный набор за один проход. Поведение widening-миграции, integrity-чеков и остальных веток не меняется |
| Architecture | Разделение «ensure» и «migrate»: создание таблиц — идемпотентный ensure всегда; rebuild/widening — только по необходимости. Один проход `initDatabase` оставляет БД полностью готовой, второй проход — no-op |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Наблюдение из приёмки 10-04: `automation_schedules_v1` / `automation_schedule_occurrences_v1` создаются строками `schema.js:310-318` внутри `migrateAutomationV1Statuses`, а та вызывается из `migrateTables` только в else-ветке `:367-391` — когда `automation_runs_v1` уже существует. БД без v1-таблиц (старый профиль volume, минимальная фикстура, любой pre-v1 слепок) за один `migrateTables` получает только runs/tasks; scheduler-таблицы появляются лишь со второго прохода.

Практический эффект: свежий/старый volume стартует с нерабочим scheduler-v1 — `createSchedulerV1Queries` готовит `INSERT INTO automation_schedules_v1` в конструкторе (`scheduler-v1.js:240+`, better-sqlite3 валидирует statement сразу), т.е. `POST /schedules` и тик падают `no such table` до первого рестарта процесса. Маскируется тем, что на пустой fresh-БД task-probe `:244` случайно падает по FK (нет родителя) и тянет widening-путь вместе с таблицами, — т.е. сегодня спасает побочный эффект зонда, а не контракт.

Цель среза: один `initDatabase` (createTables + один migrateTables) = полностью готовая БД всегда; повторные проходы — no-op по scheduler-части.

## 2. Scope

In scope:

- `src/db/schema.js`: вынести блок `:310-318` (exec `SCHEDULER_V1_TABLES_SQL` + `CREATE UNIQUE INDEX uq_occurrences_v1_schedule_planned`) из `migrateAutomationV1Statuses` в `migrateTables` — безусловный ensure-шаг после v1 if/else (`:364-391`), до extensions-ветки. Условие `table_info` оставить (дешёвый pre-check), `CREATE ... IF NOT EXISTS` внутри SQL — второй рубеж.
- `migrateAutomationV1Statuses`: integrity-check `:320-323` и вся widening-логика не меняются; ранний return `:248` больше не влияет на scheduler-таблицы. Экспорт/сигнатура не меняются.
- Тесты: fresh-BD без v1 (только profiles или пустая, БЕЗ `createTables`-v1 — точный кейс quirk): один `migrateTables` → обе scheduler-таблицы + unique-индекс есть; второй проход — no-op (schema diff пуст); уже-широкая БД — без изменений (данные/строки на месте); старые narrow-БД — widening по-прежнему доводит + таблицы есть; `createSchedulerV1Queries` конструируется на БД после одного прохода (регрессия `no such table`).
- Доки: `docs/DATABASE.md` (абзац порядка миграций), `CHANGELOG.md`.

Out of scope (строго):

- смена widening-логики/зондов (`:233-248`), CHECK-наборов, rebuild-паттерна;
- перенос scheduler-таблиц в `createTables` (миграционный путь единый — через `migrateTables`; два источника истины не создаём);
- task-probe FK-побочка (`:244` падает на пустой БД и тянет rebuild каждый проход — pre-existing, безвредно на пустых таблицах; чинить зонд — отдельный срез, см. §13);
- `ensureGlobalParallelLimitDefault`/widening integrity-чеки — не трогать;
- cron UI, CP-теги, WS-push, account-setup редизайн, чистка `system_config` ключей.

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Создание: `SCHEDULER_V1_TABLES_SQL` (`scheduler-v1.js:42-91`, обе таблицы + индексы + `uq_occurrences_v1_schedule_planned`), exec только в `schema.js:310-318`.
- Вызов: `migrateTables :364-391` — if (нет runs_v1/tasks_v1 → создать, БЕЗ widening-вызова) / else (widening `:390` → внутри scheduler-блок). `initDatabase` (`db/index.js:29-51`) — один проход create+migrate.
- Зонды: `:233-248` (max_parallel/probe-run/probe-task; ранний return `:248`).
- Потребитель: `createSchedulerV1Queries` (`scheduler-v1.js:240+`) — `db.prepare(INSERT...)` падает при отсутствии таблиц сразу в конструкторе.
- Маскировка: на пустой fresh-БД task-probe `:244` падает по FK (родителя `__migrate_probe__` нет) → `needsTaskWidening=true` → widening-путь тянет таблицы; на БД с профилями без v1 — первый проход без таблиц (quirk).
- ToDo-наблюдение зафиксировано в `ToDo.md §«Наблюдения»` (f9783f7).

## 4. Required design

```text
migrateTables:
  ...legacy drop (10-04), lifecycle, v1 if/else (без изменений)...
  НОВОЕ: ensureSchedulerV1Tables(db) — безусловно:
    automation_schedules_v1/automation_schedule_occurrences_v1 отсутствуют
      -> db.exec(SCHEDULER_V1_TABLES_SQL)
    всегда -> CREATE UNIQUE INDEX IF NOT EXISTS uq_...
migrateAutomationV1Statuses: блок :310-318 удалить (переехал), остальное 1:1.
```

- Новый хелпер рядом с миграцией (имя зафиксировать при реализации, напр. `ensureSchedulerV1Tables`), вызывается из `migrateTables`; из `migrateAutomationV1Statuses` убрать во избежание двойного пути.
- Порядок внутри `migrateTables`: после v1 if/else, до extensions-ветки ( extensions-ветка делает свой integrity-check `:407-410` — scheduler-ensure до неё, чтобы проверки видели финал).
- Никаких новых CHECK/индексов/колонок; `uq_occurrences_v1_schedule_planned` — тот же statement, что `:318`.
- Rollback не нужен (аддитивный ensure; downgrade = ignore).

## 5. Functional / non-functional requirements

- БД «только profiles» (или пустая без v1): один `migrateTables` → обе таблицы + unique-индекс; `createSchedulerV1Queries(db)` конструируется без throw; повторный проход — schema diff пуст.
- Fresh-БД через `initDatabase`-путь: таблицы с первого прохода (а не через побочку зонда — доказать кейсом, где task-probe успешен: FK OFF? нет — кейс «БД без v1» достаточен, см. §3).
- Существующие данные (v1 runs/tasks, schedules, profiles) — untouched; widening narrow→wide работает как раньше (регрессионные кейсы `migration-automation.test.js` green).
- Perf: два `table_info` + (при отсутствии) один exec — пренебрежимо к времени старта.
- Ноль новых секретов; логи не меняются (новый ensure молчит либо debug-уровень как соседи).

## 6. Migration and rollback

Новая миграция — чистый аддитивный ensure (IF NOT EXISTS с обеих сторон). Существующие БД: отсутствует → создаётся; присутствует → no-op. Деструктивных шагов нет, backup не требуется (нечего откатывать — downgrade игнорирует таблицы как раньше игнорировал). `db/schema.js` — единственный файл схемы в срезе.

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Ensure-хелпер + переезд блока.** `schema.js`: новый `ensureSchedulerV1Tables`, вызов в `migrateTables`, удаление `:310-318` из widening-функции.
2. [x] **Тесты.** Quirk-кейс (БД без v1 → один проход → таблицы+индекс), no-op второго прохода, конструктор queries, регрессия widening (существующие кейсы).
3. [x] **Доки.** `docs/DATABASE.md`, `CHANGELOG.md`.
4. [x] **Проверки §8.** `ToDo.md` (наблюдение закрыть) только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой кейс (node, без Docker): скрипт/однострочник «profiles-only БД → один migrateTables → таблицы есть → queries конструируется → второй проход diff пуст» — вывод в evidence.

### Фактические результаты (review re-proof, 2026-10-11)

- Quirk доказан до/после: тот же кейс на дофиксном коде (`git stash`) → таблиц нет; на фиксе → обе таблицы + uq-индекс, конструктор `createSchedulerV1Queries` без throw, второй проход no-op, integrity ok.
- Suites: **1086 passed / 5 failed** (все 5 — `profile-path` pre-existing), lint **0 errors / 43 warnings**, migration-тесты **8/8**, build PASS (GUI в диффе нет).
- ToDo-наблюдение закрыто пометкой о фиксе.

## 9. Acceptance criteria

1. Quirk-кейс green: один проход на БД без v1 даёт обе таблицы + unique-индекс.
2. No-op второго прохода доказан (schema diff пуст).
3. Widening-регрессия отсутствует (`migration-automation.test.js` + friends green).
4. Suites PASS (кроме известных pre-existing — сверить), lint 0 errors, build PASS.
5. `ToDo.md`-наблюдение закрыто пометкой о фиксе.

## 10. Risks and stop conditions

- `migrateAutomationV1Statuses` вызывается только из `migrateTables` (проверить grep'ом при реализации — если есть второй caller, ensure дублировать там же, а не предполагать).
- Task-probe побочка остаётся: на пустых БД rebuild tasks идёт каждый проход (pre-existing, безвредно) — не чинить здесь (§13).
- Занятый стенд не нужен (срез без Docker). Стоп: потребность в схеме сверх ensure, требование менять widening.

## 11. Documentation requirements

`docs/DATABASE.md` (порядок ensure + quirk-история одной строкой), `CHANGELOG.md`. SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence. Один проход = готовая БД; scheduler-v1 больше не зависит от побочки зонда.

## 13. Follow-ups (не входят)

- Task-probe FK-побочка (rebuild пустой tasks каждый проход) — отдельная чистка зондов.
- Чистка мёртвых `system_config` ключей; полный cron UI; унификация CP тегов; WS-push; account-setup редизайн; periodic revalidation; ручной revoke гранта.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. Точное имя/место ensure-хелпера (рядом с `migrateAutomationV1Statuses` — да).
2. Нужен ли лог-уровень при создании (соседи молчат кроме ошибок — молчать).

## 15. Persistent Goal

Довести WMM-20261011-01 до green: ensure вне widening-ветки, quirk-кейс и no-op доказаны, widening цел, один проход — готовая БД. После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при потребности в схеме сверх ensure или требовании менять widening.
