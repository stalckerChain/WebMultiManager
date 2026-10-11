# TASK — WMM-20261011-08: Чистка мёртвых system_config ключей (stAuto0_path, python_path)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-11 (review re-proof пройден лично: WIP-порядок, миграция, гейты, флейк доказан нагрузкой) |
| Completed | 2026-10-11. Мёртвые ключи удаляются условной миграцией с backup-гейтом; новый тест 4/4; suites без новых падений, lint 0. |
| Baseline | `5e8d243` on main (11-07 step 1 checkpoint, TASK DRAFT) |
| Scope | Удалить мёртвые ключи `stAuto0_path`/`python_path` из `system_config` условной миграцией (только если есть) + вычистить остаточные упоминания в тестах. Лимиты (`global_parallel_limit`/`parallel_limit`) НЕ трогать — живые (slot-queue + settings) |
| Architecture | Завершение slice-2 дропа: код stAuto0 вырезан, данные остались. Миграция условная (pre-check наличия), идемпотентная, с тем же backup-гейтом что дроп 10-04 (дешёвый, доказанный). Поведение чтения/записи лимитов не меняется |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

После slice 2 в `system_config` остались ключи мёртвого мира: `stAuto0_path`, `python_path`. Проверено grep'ом при подготовке: **ноль читателей и писателей** в `src/`, `scripts/`, `gui/src/` (PUT `/automation` их больше не пишет с 10-04, `resolvePaths`/launcher удалены). В тестах упоминания есть (`api-real.test.js`, `browser-zerion-login.test.js` — фикстуры, проверить/обновить).

`parallel_limit`/`global_parallel_limit` — НЕ мёртвые: `getGlobalParallelLimit` (slot-queue, живой setup-reservation путь) и settings GET/PUT их читают/пишут. Их чистка меняла бы живое поведение ради нуля выгоды — явно вне скоупа с фиксацией причины.

Цель: в БД не остаётся следов stAuto0; миграция тихая, условная, с backup-гейтом.

## 2. Scope

In scope:

- `migrateTables`: если `SELECT ... WHERE key IN ('stAuto0_path','python_path')` непуст → backup-гейт (`createSchedulerBackupSync` + `checkBackupIntegrity`, как дроп 10-04) → `DELETE` двух ключей → `integrity_check`. Ключей нет → no-op (один SELECT).
- Тесты: обновить/удалить stAuto0-фикстуры (`api-real`, `browser-zerion-login` — проверить нужность; если тесты мёртво завязаны на удалённые пути — чинить, не удалять молча); новый unit: pre-seed ключей → migrate → ключей нет + лимиты целы + второй проход no-op.
- `CHANGELOG.md` одной строкой.

Out of scope (строго, с причинами):

- `parallel_limit`/`global_parallel_limit` (живые читатели — slot-queue/settings);
- `api_token`, `cloakbrowser_version` и остальные ключи;
- любые изменения чтения лимитов/PUT-логики;
- GUI/build/smoke (не затрагиваются).

## 3. Confirmed current state

- `grep stAuto0_path|python_path src/ scripts/ gui/src` (без tests): пусто.
- `settings.js:44-69`: только лимиты; PUT пишет оба лимита (оставить).
- `profile-slot-queue.js`: `getGlobalParallelLimit` читает оба лимита (оставить).
- Миграционный паттерн: `dropLegacyAutomationTables` (pre-check + backup-гейт + checks) — переиспользовать структуру.

## 4. Required design

```text
keys = SELECT value FROM system_config WHERE key IN ('stAuto0_path','python_path')
if empty -> return (no-op, один SELECT к старту)
else -> backup gate (как 10-04, fail-closed) -> DELETE x2 -> integrity_check
```

- Fail-closed как дроп: backup не верифицирован → throw, ключи на месте.
- Идемпотентность: повторный проход — пустой SELECT.

## 5. Requirements

- БД с обоими ключами: после прохода ключей нет, остальные ключи (включая лимиты) целы, integrity ok; второй проход no-op.
- Чистая БД: проход без backup-побочек (backupPath=null/memory-путь — без создания файлов? дроп на memory пропускал backup; здесь тоже: memory/file-по-пути; на file-БД С ключами backup обязателен).
- Suites без новых падений; pre-existing как были.

## 6. Migration and rollback

Сама задача — миграция данных (DELETE 2 ключей). Rollback = значения восстанавливаются из backup вручную (пути/значения тривиальны; процедуру одной строкой в CHANGELOG/доку). Revert кода без restore оставляет БД чище — допустимо.

## 7. Implementation plan

1. [x] **Миграция + unit** (pre-seed, no-op, лимиты целы).
2. [x] **Тест-фикстуры** (api-real, browser-zerion-login — обновлены).
3. [x] **CHANGELOG.** Проверки §8.

## 8. Verification

```bash
npx vitest run tests/unit tests/unit/scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
```

Build/smoke не требуются (схема-локально, GUI нет; стенд не нужен).

### Фактические результаты (review re-proof, 2026-10-11)

- Новый `dead-config-keys-migration.test.js`: **4/4** (pre-seed, no-op, лимиты целы, чистая БД).
- Suites: без новых падений (profile-path 5 pre-existing; arbiter-9 — нагрузочный флейк, доказан: fail при load 10.86, **17/17** при 5.69).
- `npm run lint`: **0 errors / 43 warnings**; WIP-порядок с 11-07 проверен (ветка `wip/WMM-20261011-07` на месте, main чист).

## 9. Acceptance criteria

1. Pre-seed БД → ключей нет, лимиты и остальное целы, integrity ok, второй проход no-op.
2. Фикстуры обновлены, suites без новых падений.
3. Suites PASS (кроме pre-existing), lint 0 errors.

## 10. Risks and stop conditions

- Если при реализации найдётся живой читатель ключей (grep пропустил динамику — `cfg.get(var)`): стоп, пересмотреть scope, не удалять.
- Backup-инфра сломана → стоп (гейт, как в 10-04).
- Стоп: требование трогать лимиты.

## 11. Documentation requirements

`CHANGELOG.md` одной строкой (+rollback-строка). SLO нет.

## 12. Definition of Done

§9 с evidence. `stAuto0_*` в БД не встречается.

## 13. Follow-ups (не входят)

Лимиты; 11-07 stand smoke (параллельный трек, не этот срез); остальное из «Наблюдений».

## 14. Open questions

Нет.

## 15. Persistent Goal

Довести WMM-20261011-08 до green малой условной миграцией с backup-гейтом. После failure — конкретный шаг. Стоп только при живом читателе или сломанном backup.
