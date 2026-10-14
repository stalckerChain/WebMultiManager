# TASK — WMM-20261014-03: Missed-политика шедулера (skip/run_once, предусловие кнопок P-4)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review incl. backup-гейт; ToDo missed закрыть при коммите) |
| Baseline | `c0a3d42` on main (WMM-20261014-02 COMPLETED, pushed) |
| Scope | Поле `missed_policy` расписания + терминальный статус `skipped` (CHECK-widening с backup-гейтом) + классификация просрочки в тике + API/CP/GUI-поле. Без Telegram-кнопок (срез 3), без смены offer-flow |
| Architecture | Просрочка гасится в тике до offer: skip — все в skipped, run_once — ровно одна компенсирующая остаётся pending; CHECK расширяется rebuild-паттерном (прецедент widening), колонка — аддитивным ADD COLUMN; `next_fire_at` продолжает двигаться как раньше |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

TS §16.3 требует минимум `skip` и `run_once` для пропущенных occurrences; без этого невозможны кнопки missed из чата (P-4 срез 3) — не на что вешать «Выполнить/Отклонить».

Состояние wmm (проверено 2026-10-14): missed-сущности нет. `computeDue` (`scheduler-v1.js:329-393`) генерирует occurrences от `next_fire_at` до `now` (cap 100) — после простоя до 100 пропусков становятся обычными `pending` и уходят в offer лавиной. Статусы закрыты CHECK (`pending/offered/granted/executing/completed/failed/cancelled`, `scheduler-v1.js:72`, переходы централизованы через `assertOccurrenceState`/`SCHEDULE_OCCURRENCE_STATES` `:97-99`). Уникальность `UNIQUE(schedule_id, planned_start_at)` уже есть (идемпотентность тика/рестарта). У расписания поля политики нет.

Цель: просрочка старше grace классифицируется по политике расписания (дефолт `skip`); лавины catch-up больше нет; `skipped` — терминален и виден в списках (потребитель — будущие кнопки).

## 2. Scope

In scope:

- `missed_policy TEXT NOT NULL DEFAULT 'skip'` на `automation_schedules_v1` (ADD COLUMN, аддитивно) + чтение/валидация (`skip|run_once`) в runtime schedule-CRUD и CP (create/patch/serializers).
- Статус `skipped`: widening CHECK occurrences (rebuild copy→drop→rename в транзакции с backup-гейтом и integrity+FK-чеками — паттерн `migrateAutomationV1Statuses`; детект узкого CHECK — статическим чтением `sqlite_master`, без probe-строк — проще и детерминированнее проб 11-05, обосновать в коде); `SCHEDULE_OCCURRENCE_STATES` + `assertOccurrenceState` + аудит всех читателей статусов (offer-flow skipped не трогает).
- Классификация в тике (runtime, до offer): pending occurrence с `planned_start_at < now - MISSED_GRACE_MS` и без run → `skip`: все в `skipped`; `run_once`: самая старая остаётся pending (обычный offer-путь, без спецмеханики), остальные в `skipped`. `MISSED_GRACE_MS = 60_000` константой (тик 15с — двойной запас + округлость; тестировать границу 59/61с). Идемпотентно: повторный тик ничего не меняет (skipped терминален).
- `next_fire_at` двигается как раньше поверх классификации (после skip/s run_once тик не должен регенерировать то же окно; UNIQUE страхует, но тест «второй тик — ноль новых» обязателен).
- GUI: селект политики в модалке расписания (Schedules.vue + store + i18n ru/en/zh).
- Тесты (§7) + доки (`DATABASE.md`, `API.md`×3, `CHANGELOG`).

Out of scope (строго, с причинами):

- Telegram-кнопки missed — срез 3 (этот срез — только данные для них: `getByStatus('skipped')` уже есть).
- `run_many`/догоняющие все пропуски — запрещено TS §16.3 (без лимита нельзя); cap 100 `computeDue` остаётся backstop'ом.
- Смена offer-flow, грантов, heartbeat — классификация ДО offer, дальше всё как было.
- Пересчёт уже-терминальных occurrences задним числом — только pending трогаем.

## 3. Confirmed current state

- `computeDue(schedule, now)` (`:329-393`): генерация `next_fire → now`, cap 100, `status:'pending'`, `now` инжектится (шов для тестов времени).
- DDL occurrences (`:53-87`): CHECK-статусы, индексы `(user_id,status)`, `(scheduled_for,status)`, UNIQUE `(schedule_id, planned_start_at)`.
- `createSchedulerV1Queries` (`:395-575`): `getDueOccurrences` (`:461-475`, `scheduled_for <= ?`), `getPendingBySchedule` (`:481`), `getRecentBySchedule`, `countByStatus`, `getByStatus`, `updateOccurrenceStatus` (`:501` + assert `:542,557`).
- Widening-прецедент: `migrateAutomationV1Statuses` (`schema.js:232-337`) — rebuild в транзакции, FK OFF/ON, integrity+FK-чеки; backup-гейт-прецедент: `dropLegacyAutomationTables` (`:542-594`, `createSchedulerBackupSync` + `checkBackupIntegrity`, fail-closed).
- Ensure-прецедент: `ensureSchedulerV1Tables` (unconditional ensure) — сюда же ensure колонки/таблицы.
- Schedule-CRUD: runtime `automation-runtime.js` (schedules, строгий режим cron — проверять место валидации при реализации) + CP `proxySchedule` + `RUNTIME_SCHEDULER_OPS` (gateway НЕ меняется — новых runtime-путей нет, только поле в телах).
- GUI `Schedules.vue` + `stores/schedules.js` (прецедент 11-02: toggle + i18n + preview).

## 4. Required design

```text
Миграция (migrateTables, порядок!):
  1. ADD COLUMN automation_schedules_v1.missed_policy TEXT NOT NULL DEFAULT 'skip'
     (аддитивно, backup-гейт НЕ нужен; integrity_check после).
  2. Если CREATE TABLE occurrences без 'skipped' в CHECK:
     backup-гейт (как 10-04, fail-closed) -> rebuildoccurrences с новым CHECK
     (+ перенос всех строк 1:1, индексы/UNIQUE восстановить) ->
     integrity_check + foreign_key_check. Memory-БД — без бэкапа (прецедент).
  3. ensureSchedulerV1Tables остаётся; новая колонка видна через table_info.

Тик (integration tick, после генерации/вставки, ДО offer-подбора):
  overdue = pending occurrences schedule с planned_start_at < now-60с, run_id NULL
  (включая только что сгенерированные catch-up и старые висяки):
  policy = schedule.missed_policy (дефолт 'skip' для pre-срез строк):
    skip     -> UPDATE всех overdue в 'skipped'
    run_once -> oldest overdue остаётся pending, остальные -> 'skipped'
  updated_at = now у всех переведённых. Всё — одной транзакцией на schedule.

API:
  runtime schedules POST/PATCH принимают missed_policy (strict enum; unknown -> 400);
  GET отдают поле; occurrences list показывает skipped (маппинг статусов GUI —
  новый бейдж, без смены контракта).
  CP: create/patch schedules валидируют и пробрасывают поле (strict, unknown keys
  reject — как остальные schedule-поля); сериализаторы отдают как есть.
GUI: селект skip/run_once в модалке (дефолт skip), store passthrough, i18n×3.
```

## 5. Requirements

Функциональные:

1. Простой 3 часа, daily-расписание, политика skip → тик: 0 offered, N skipped, счётчики сошлись, второй тик — ноль новых (время инжектится, реальных ожиданий нет).
2. Та же вводная, run_once → ровно 1 pending (самая старая) + остальные skipped; kept уходит в обычный offer (grant→run, без спецпути — доказать тестом offer-интеграции или пометкой flow).
3. Граница grace: просрочка 59с → pending (норма), 61с → skipped (тест парой).
4. Pre-срез БД (без колонки/старого CHECK): migrate → колонка `skip`, CHECK со `skipped`, строки целы, integrity ok; повторный проход — no-op.
5. Schedule без политики (pre-срез строка) ведёт себя как skip.
6. Skipped никогда не предлагается (offer-запросы его не возвращают) и виден в occurrence-листе/счётчиках.
7. GUI: выбор сохраняется, переживает reload (round-trip через API).

Нефункциональные:

- Деструктивная часть (rebuild) — только под backup-гейтом; ADD COLUMN — без.
- Тик не тяжелеет заметно: классификация — 1 SELECT + 1 UPDATE на schedule (индексы есть).

## 6. API/DB/security contracts

API: `POST/PATCH /api/automation-runtime/schedules` ± `missed_policy`; CP зеркалит; occurrences DTO + бейдж `skipped`. Gateway без изменений (путей нет). GUI без новых роутов.

DB: `+missed_policy` (schedules), `+skipped` в CHECK (occurrences). Rollback кода: колонка игнорируется, skipped-строки старый код не создаёт (прочитанные — отдаёт как есть; degrade задокументировать). Rollback данных не требуется (аддитивно + терминальный статус).

Security: просрочка/политика — не секретная поверхность; audit schedule-изменений как раньше (новое поле в том же событии). DoS-поверхность уменьшается (нет лавины 100 offer).

## 7. Implementation plan

1. [x] **Миграция**: ADD COLUMN + CHECK-rebuild с backup-гейтом (`schema.js`, паттерны §3) + `SCHEDULE_OCCURRENCE_STATES`/assert + аудит читателей статусов.
2. [x] **Классификация**: тик-хелпер (чистая функция `classifyOverdue(occurrences, policy, now)` — unit без БД) + встройка в tick до offer + транзакция.
3. [x] **API runtime + CP + сериализаторы** (поле сквозняком, strict).
4. [x] **GUI**: селект + store + i18n×3.
5. [x] **Тесты**: engine-юнит классификации (skip/run_once/граница/идемпотентность), миграционные (pre-схема→готово+no-op, integrity), tick-интеграция (простой→skip/run_once, второй тик пуст, kept уходит в offer), API round-trip, GUI store/i18n.
6. [x] **Docs**: `DATABASE.md` (колонка+статус+миграции), `API.md`×3 (поле+skipped), `CHANGELOG.md` (Unreleased + rollback-строка).

## 8. Migration and rollback

§4 (порядок!). Backup-гейт только на rebuild (fail-closed как 10-04). Rollback кода безвреден (§6). Revert миграции вручную не предусмотрен (аддитивность); при аварии — restore из backup по процедуре §24 TS.

## 9. Verification

```bash
npx vitest run tests/unit/scheduler-missed.test.js tests/unit/scheduler-v1.test.js tests/unit/migration-missed.test.js
npx vitest run tests/integration/control-plane-scheduler.test.js tests/integration/control-plane-dispatch-status.test.js
npm run lint
npm --prefix gui run build
```

Имена файлов — рекомендация (согласованность), не догма. Docker smoke не требуется (время мокается). Pre-existing — через `git stash`. Отдельно: `sqlite_master` CHECK содержит `skipped` после migrate (assert в миграционном тесте).

## 8.1 Фактические результаты проверок (2026-10-14, девелопер)

Финальная сверка §9 (все команды в bash, cwd = корень репозитория):

1. `npx vitest run tests/unit/scheduler-missed.test.js tests/unit/scheduler-v1.test.js tests/unit/migration-missed.test.js` — **28 passed / 28** (exit 0).
2. `npx vitest run tests/unit/scheduler-missed-tick.test.js` — **7 passed / 7** (exit 0).
3. `npx vitest run tests/unit/scheduler-runtime-api.test.js tests/unit/gui-schedules-store.test.js tests/unit/gui-schedule-status.test.js tests/unit/scheduler-v1-handoff.test.js tests/unit/scheduler-v1-wiring.test.js tests/unit/control-plane-scheduler-offer-gate.test.js tests/unit/control-plane-scheduler-schema.test.js tests/unit/scheduler-arbiter.test.js tests/integration/control-plane-automation-v1.test.js tests/integration/control-plane-dispatch-status.test.js` — соседи: **все passed** (handoff/wiring-фикстуры обновлены: seed 10с вместо 60с — внутри grace).
4. `npm run lint` — **0 errors, 45 warnings** (pre-existing `_e` no-unused-vars; exit 0).
5. `npm --prefix gui run build` — **PASS** (built in ~10.7s; chunk-size warning pre-existing).
6. Полный `npm test`: **1575 tests, 10 failed / 1552 passed / 11 skipped**; baseline через `git stash push -u` → полный сортированный `FAIL`-список **идентичен** (`diff` пуст): profile-path (5), control-plane-profiles (4), profile-launch (1) — pre-existing, вне затронутого слоя. proxy-distribute (2) — флейк-межфайловый, в стабильных прогонах среза зелёный.
7. `sqlite_master` CHECK содержит `'skipped'` после migrate — assert в `tests/unit/migration-missed.test.js` (оба теста: fresh + pre-срез).
8. Docker smoke не требуется (время мокается в тик-тестах, живой long-poll не затронут).

### Re-proof архитектора (2026-10-14, собственный прогон + diff-review)

- Новые + соседи: scheduler-missed/migration/tick + scheduler-v1/handoff/wiring/runtime-api (91) и CP-scheduler/dispatch/GUI-status/store (23) — всё зелёное.
- Backup-гейт на rebuild-пути видел глазами (§10 п.4 закрыт): fail-closed, FK OFF вокруг, integrity+FK после; индексы восстановлены 1:1; ADD COLUMN отдельно без гейта — корректно.
- Ревью-фиксы (мёртвый `kept`, голый `catch`): `scheduler-missed` 12/12, lint **0 errors / 43 warnings** (= baseline, было 45), `gui build` PASS (9.97с).
- proxy-distribute 2 в полном прогоне — известный межфайловый флейк slice P-1 (этот срез его не касается; в изолированных прогонах зелёный).

## 10. Acceptance criteria

1. §5 пп.1–7 — покрыты тестами, все зелёные.
2. Соседи (offer/dispatch/scheduler-CRUD) — без новых падений.
3. `npm run lint` — 0 errors; `gui build` — PASS.
4. Ревьюер лично видит backup-гейт на rebuild-пути в diff (не только ADD COLUMN).
5. Документация §7 п.6 присутствует; дальше — P-4 срез 3 (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование догонять все пропуски (run_many/безлимит) — стоп (TS §16.3).
- Требование кнопок в этом срезе — стоп (срез 3).
- Требование менять offer/grant/heartbeat — стоп.
- Rebuild без backup-гейта или без integrity+FK-чеков — стоп (вернуть на доработку).
- Живой второй классификатор просрочки (вне тика) — пересмотреть scope.
- Стоп: смена envelope, новые runtime-пути сверх поля, персист истории классификаций.

## 12. Documentation requirements

`DATABASE.md` (DDL-diff, обе миграции, skipped-семантика), `API.md`+`.en`+`.zh` (поле, дефолт, grace 60с, skipped-бейдж), `CHANGELOG.md` Unreleased (+rollback §8). Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. После среза `getByStatus('skipped')` отдаёт материал для кнопок среза 3 (проверено тестом чтения, не только записью).

## 14. Follow-ups (не входят)

- P-4 срез 3: кнопки missed/run-управления из чата.
- GUI-история occurrences (если нет — отдельно).
- Тюнинг grace (60с — константа, меняется кодом с тестом границы).

## 15. Persistent Goal

Довести WMM-20261014-03 до green: миграции + классификация + API/CP/GUI-поле, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-03 (TASK.md) до green: ADD COLUMN missed_policy + CHECK-rebuild под backup-гейтом, классификация просрочки в тике (skip/run_once, grace 60с), поле сквозняком API/CP/GUI. Evidence: команды §9 зелёные (§10 пп.1-4), backup-гейт виден в diff, доки §7 п.6. Границы §2/§11 нерушимы (без кнопок/offer-правок/безлимитного догона, без новых runtime-путей). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
