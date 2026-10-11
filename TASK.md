# TASK — WMM-20261011-05: Зонды widening-миграции без FK-побочки

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-11 (review re-proof пройден лично: красный/зелёный stash-тестом) |
| Completed | 2026-10-11. Зонды отвечают только на CHECK: savepoint + родитель, ноль мусора; suites 1111/5 pre-existing, provisioner 17/17, lint 0. |
| Baseline | `4497fc2` on main (close WMM-20261011-04 CP tags unification) |
| Scope | Починить task-probe в `migrateAutomationV1Statuses` (`schema.js:243-246`): детектить CHECK-форму, а не отсутствие FK-родителя; зонды — в savepoint с rollback (без мусорных строк при крахе). Больше ничего |
| Architecture | Зонд должен отвечать ровно на один вопрос («CHECK уже широкая?»). Сейчас task-зонд отвечает на два (CHECK + «есть ли родитель»), поэтому на пустой БД с включённым FK всегда врёт `needsTaskWidening=true` и каждый проход перестраивает таблицу вхолостую. Фикс изолирует зонд от FK и от коммита |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Механика бага (`schema.js:232-248`):

- Task-зонд вставляет строку с `run_id='__migrate_probe__'`, которого нет в `automation_runs_v1`. При `PRAGMA foreign_keys=ON` вставка падает **по FK**, а не по CHECK — `catch` ставит `needsTaskWidening=true` всегда, даже на уже-широкой таблице.
- Следствие: каждый `migrateTables`-проход (каждый старт процесса) делает `DROP + CREATE + reindex` пустой tasks-таблицы вхолостую; с данными — полное копирование вхолостую. Корректно, но шумно, медленно на больших tasks и маскирует реальное состояние.
- Вторая трещина: зонды пишут DELETE-ом, а не rollback'ом. Крах между INSERT и DELETE оставляет мусорные `__migrate_probe__` строки, видимые в обычных SELECT (а заодно ломают будущие зонды: родитель есть → FK-часть проходит).

Цель: зонд детектит только CHECK; после зондов — ноль следов при любом исходе.

## 2. Scope

In scope:

- `migrateAutomationV1Statuses`: оба зонда обернуть в `SAVEPOINT probe; ... ROLLBACK TO probe; RELEASE probe` (вместо INSERT+DELETE). Task-зонд: сначала вставить родителя `__migrate_probe__` в runs (внутри того же savepoint), потом task-строку; CHECK-нарушение → `needsTaskWidening=true`, успех → false; затем rollback уносит обе строки.
- Поведение при реально-узкой CHECK — 1:1 как сейчас (rebuild-путь, integrity-check, FK OFF/ON вокруг — не трогать).
- Тесты: пустая БД (FK ON): второй проход — schema-SQL tasks идентичен первому (никакого rebuild), probe-строк нет; узкая CHECK БД — widening срабатывает как раньше; FK OFF — то же; краш-симуляция не нужна (rollback структурный), но тест «после migrateTables нет строк `__migrate_probe__`» обязателен.
- `CHANGELOG.md` одной строкой.

Out of scope (строго):

- смена rebuild-паттерна, CHECK-наборов, max_parallel-ветки, integrity-чеков;
- перенос ensure-блоков, трогание `migrateTables` порядка;
- удаление `SAVEPOINT`-непонимающих путей (better-sqlite3 exec поддерживает — проверить при реализации);
- GUI/build/smoke (не затрагиваются); доки кроме CHANGELOG.

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Зонды `:240-246` (run без FK-проблем — у runs нет внешних ключей; task с `run_id='__migrate_probe__'` — FK-проблема), ранний return `:248`, rebuild `:255-308`, integrity `:320-323`.
- FK tasks→runs: `AUTOMATION_V1_TABLES_SQL` (`:80`, `ON DELETE CASCADE`).
- `initDatabase` ставит `foreign_keys=ON` (`db/index.js:43`) — путь по умолчанию всегда с FK.
- Пустая БД сегодня: каждый проход `needsTaskWidening=true` → rebuild (доказать тестом «SQL изменился» до фикса — красный тест, затем зелёный).

## 4. Required design

```sql
SAVEPOINT probe;
INSERT INTO automation_runs_v1 (...) VALUES ('__migrate_probe__', ...);  -- родитель для task-зонда
-- run-зонд и task-зонд как сейчас (CHECK решает исход);
ROLLBACK TO probe;
RELEASE probe;
```

- Run-зонд оставить как есть по смыслу, но тоже внутри savepoint (убрать DELETE-строки — rollback вместо них).
- `catch` семантика та же (любая ошибка зонда → widening=true — fail-closed сохраняется).
- SAVEPOINT внутри/вне внешней транзакции: `migrateTables` вызывает функцию вне транзакции (проверить при реализации; widening-транзакция `:255` стартует позже — savepoint до неё корректен).

## 5. Functional / non-functional requirements

- Пустая wide-БД, FK ON: два прохода подряд — `sqlite_master`-SQL обеих v1-таблиц идентичен (rebuild не было); строк `__migrate_probe__` нет.
- Narrow-БД (старый CHECK): widening срабатывает, данные 1×1 целы (существующие кейсы green).
- FK OFF: то же поведение (зонд не зависит от pragma).
- Perf: пустой проход — два table_info + два savepoint-зонда, без DDL.

## 6. Migration and rollback

Нет (внутренняя механика существующей миграции). Rollback = revert.

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Зонды в savepoint + родитель.** `schema.js:240-246` + красный-then-зелёный тест «нет rebuild на пустой».
2. [x] **Тесты.** §5-матрица + регрессия widening + отсутствие probe-мусора.
3. [x] **CHANGELOG.** Проверки §8.

## 8. Verification

```bash
npx vitest run tests/unit tests/unit/scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
```

Build GUI и живой smoke не требуются (схема-локально, покрыта unit; стенд не нужен).

### Фактические результаты (review re-proof, 2026-10-11)

- Красный-до/зелёный-после: новый no-rebuild тест падает на старом `schema.js` (stash только src), зелёный на фиксе.
- Suites: **1111 passed / 5 failed** (все 5 — `profile-path` pre-existing), provisioner **17/17**, scheduler-arbiter **17/17**, lint **0 errors / 43 warnings**.
- Попутно найден и исправлен здесь же (§8): phantom-путь `tests/integration/control-plane-scheduler-arbiter.test.js` не существует — vitest его молча игнорил; §8 указывает реальный `tests/unit/scheduler-arbiter.test.js`. Прошлые TASKи с тем же путём фактически гоняли suites без arbiter-файла.

## 9. Acceptance criteria

1. Красный-до/зелёный-после тест rebuild-отсутствия на пустой БД (FK ON).
2. Narrow-widening и данные — без регрессии.
3. Ноль `__migrate_probe__` строк после любого прохода.
4. Suites PASS (кроме pre-existing), lint 0 errors.

## 10. Risks and stop conditions

- SAVEPOINT внутри better-sqlite3 `db.transaction` запрещён как DDL? — нет, SAVEPOINT это не PRAGMA; но если `migrateTables` когда-либо вызовет функцию внутри своей транзакции — вложенный savepoint всё равно валиден в SQLite. Проверить отсутствие обёртки при реализации.
- Probe-родитель с `id='__migrate_probe__'` при rollback не виден nikому — конкурентных писателей в migrate-фазе нет (single writer, старт процесса).
- Стоп: требование менять rebuild/CHECK или порядок миграций.

## 11. Documentation requirements

`CHANGELOG.md` одной строкой. SLO нет.

## 12. Definition of Done

Критерии §9 с evidence. Пустой проход — тихий no-op.

## 13. Follow-ups (не входят)

Account-setup редизайн; deploy hardening; capacity; profile-path baseline; system_config-ключи; WS-push; revoke; periodic revalidation.

## 14. Open questions

Нет (savepoint-паттерн стандартный для better-sqlite3 через exec).

## 15. Persistent Goal

Довести WMM-20261011-05 до green одной аккуратной правкой зондов с красный/зелёный-доказательством. После failure — конкретный шаг, не отчёт. Стоп только при требовании менять rebuild/CHECK/порядок.
