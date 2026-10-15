# База данных MultiManager Server

## Статус

Текущая server schema ещё не утверждена реализацией. SQLite + WAL +
foreign keys — целевая база MVP.

## Control-plane stream tickets

Additive/idempotent control-plane migration создаёт `cp_stream_tickets`:
`ticket_id`, unique `token_hash`, `user_id`, `session_hash`, `profile_id`,
`browser_instance_id`, `created_at`, `expires_at`, `used_at`, `revoked_at`.
Raw ticket token никогда не попадает в SQLite. Consumption — один conditional
UPDATE, привязанный к hash, user/session и unexpired/unused/unrevoked state;
ровно один concurrent upgrade выигрывает. Expired rows хранятся не более 24
часов и boundedly очищаются на startup, creation и consumption. Logout, user
disable и Stop отзывают scoped unused tickets; active viewer sockets — только
in-memory state control plane.

## Proxy credentials (WMM-20260926-02 rev3)

Новый продукт без production-данных: отдельного encryption-at-rest для proxy
нет, миграций шифрования нет, `username_enc`/`password_enc`/`enc_version` и
`WEBMM_DATA_ENCRYPTION_KEY` не существуют. Таблица `proxies` хранит пару как
plaintext `username TEXT` / `password TEXT` в per-user runtime SQLite.

- v1 create/update пишут пару напрямую; семантика пары: оба непустых
  (замена), оба `null` (явная очистка), оба опущены (сохранить). Односторонние
  и пустые значения отвергаются до записи.
- Owner DTO (`toOwnerRecord`) отдаёт пару только аутентифицированному
  владельцу через его runtime; логи, audit, ошибки, события и evidence пару
  и полный credentialed URL не содержат.
- Start-time `checkProxy` и приватный argv CloakBrowser
  (`--proxy-server=<type>://<user>:<pass>@<host>:<port>`, без auth —
  `--proxy-server=<type>://<host>:<port>`) читают пару из той же runtime
  SQLite. Сам argv не логируется и не экспонируется.
- Отдельные check/rotation/import/distribution остаются вне скоупа; проверка
  выполняется только как часть browser Start.

## Целевые требования

- Один логический server/worker deployment
- SQLite в WAL mode с foreign keys
- Profile path вычисляется сервером из `profileId`, не принимается от клиента
- `profileId` — UUID, не меняется при rename
- Persistent state не принадлежит disposable runtime/container
- Browser instance содержит уникальный `browserInstanceId`
- Один активный lease на `profileId` (manual или automation)
- Для секретов, кроме явно описанной выше proxy-пары, применяется отдельная
  encryption-at-rest policy: ключ не попадает в БД и backup.

## Целевые сущности

Точные CREATE TABLE и миграции определяются задачей реализации:

- `profiles` — browser profiles с именем, fingerprint seed, proxy, extensions
- `browser_instances` — активные browser sessions с `browserInstanceId`, `profileId`, `state`
- `profile_leases` — механизм владения профилем (ownerType: manual/automation)
- `proxies` — конфигурации прокси
- `extensions` — per-runtime каталог расширений: opaque ID, безопасные manifest
  metadata, SHA-256/размер принятого ZIP, канонический `content_sha256`
  содержимого распакованного пакета, `enabled`, `state` и timestamps.
  `profiles.extensions` остаётся JSON assignment list для rollback-compatible
  additive migration; удаление проверяет ссылки прикладным запросом.
  `content_sha256` (WMM-20260928-01, nullable): детерминированный SHA-256
  отсортированных относительных POSIX-путей и содержимого файлов пакета с
  NUL/size framing границ path/content; symlink не проходятся (fail closed),
  маркер `.enabled` в digest не входит. Источник ZIP SHA-256 (`archive_sha256`)
  и digest содержимого — разные значения. Adoption: при `init`/reconcile
  валидные pre-existing package directories (только прямые дети extension
  root, без `.staging`) идемпотентно получают ровно одну запись с сохранением
  safe legacy ID, manifest metadata и `.enabled`; unknown/invalid каталоги не
  публикуются и не удаляются. Backfill `content_sha256` у pre-hardening строк —
  только после тех же containment/lstat проверок; mismatch, missing manifest
  или escape переводят запись в `state=invalid, enabled=0` без права на launch.
  Rollback: каталоги, `.enabled` и `profiles.extensions` JSON сохраняются;
  игнорируется/восстанавливается только новая metadata через процедуру backup
  БД. Миграция аддитивна и идемпотентна, с `integrity_check` и
  `foreign_key_check`.
- `cookies` — если хранятся отдельно от runtime state
- `automation_runs_v1` и `automation_run_tasks_v1` — аддитивный isolated
  single-task contract. Они не переиспользуют legacy `runs`/`run_tasks` и
  содержат только IDs, status/timestamps, bounded failure code и scoped child
  identity. CDP URL, argv, secrets, raw stderr и runtime paths не хранятся.
  Lease берётся в `profile_leases` с `owner_type='automation'` и
  `owner_id='automation:<runId>:<runTaskId>'` до запуска runtime — второго
  лока нет; manual/automation конфликтуют через тот же PK. Snapshot source
  хранится как JSON (`manifestSha256 + entrypointSha256 + projectId/version`)
  и повторно сверяется при dispatch. Durable `waiting_lease` нет: создание
  либо сразу резервирует lease, или возвращает `PROFILE_BUSY` без записей.
  WMM-20261015-01: колонка `retried_from_run_id TEXT` (nullable, без FK) —
  provenance-only, записывается на новом ране retry, исходный ран не
  мутируется. Аддитивная миграция (ALTER ADD COLUMN), backup-гейт не нужен,
  idempotent, integrity_check после. Rollback: код мимо колонки (старые
  данные целы, retried_from теряется только у новых — приемлемо).
- `system_config` — несекретные системные настройки

### Legacy-таблицы удалены (WMM-20261010-04, slice 2)

Legacy-таблицы `projects`, `project_profile_config`, `runs`, `run_tasks`,
`schedules`, `scheduled_runs` и связанные индексы/триггеры удалены
2026-10-10 после zero-writer proof (slice 1 зафиксировала нулевой трафик,
slice 2 удалила всех creators). Дроп выполняется миграцией
`dropLegacyAutomationTables` (`src/db/schema.js`) по процедуре TS §20:

1. hot backup (существующий `createSchedulerBackupSync` — копия файла БД
   в `<dataDir>/backups/app_<stamp>.db` + read-only `integrity_check`);
2. `DROP TABLE` (children → parents) + `DROP INDEX` + `DROP TRIGGER` в
   одной транзакции;
3. `PRAGMA integrity_check` + `PRAGMA foreign_key_check` — оба clean.

Backup — гейт: при сбое backup дроп запрещён (`Legacy automation drop
blocked`). На memory-БД backup пропускается. Миграция идемпотентна: свежая
БД не содержит legacy-таблиц и pre-check короткозамыкается. Кодовый
rollback (до дропа) — revert коммита.

#### Restore-процедура (rollback после дропа)

После дропа без backup восстановление невозможно, поэтому backup —
обязательный гейт. Restore из backup:

1. Остановить writer: остановить сервер (`SIGTERM`), дождаться закрытия
   БД (`База данных закрыта` в логе). При работающем writer restore
   запрещён (TS §24.2).
2. Заменить файл: `cp <dataDir>/backups/app_<stamp>.db <dataDir>/app.db`
   (путь и stamp фиксируются в логе `Legacy automation tables dropped`).
3. Удалить WAL/SHM sidecars, если остались от старой БД:
   `rm -f <dataDir>/app.db-wal <dataDir>/app.db-shm`.
4. Проверки: открыть БД и выполнить
   `PRAGMA integrity_check` (ожидается `ok`) и `PRAGMA foreign_key_check`
   (ожидается пусто).
5. Запустить сервер; миграции идемпотентны — повторный дроп не выполнится
   (таблиц уже нет), а отсутствующие legacy-таблицы НЕ будут пересозданы
   (creators удалены в slice 2). Для полного откатa кода — revert коммита
   slice 2 + restore БД из backup.

v1-таблицы (`automation_runs_v1`, `automation_run_tasks_v1`,
`automation_schedules_v1`, `automation_schedule_occurrences_v1`)
не затронуты дропом и продолжают работать.

## Profile data KV (WMM-20261013-01)

Аддитивная таблица в per-user runtime SQLite (рядом с automation-v1):

```
profile_data(profile_id TEXT PRIMARY KEY, value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE)
```

- `value` — непрозрачный канонический JSON (parse + `JSON.stringify`,
  262144 байта UTF-8 лимит проверяется сервером), runtime не интерпретирует;
- `updated_at` — TEXT ISO UTC, пишется явно upsert'ом (триггер не нужен);
- индекс сверх PK не нужен (доступ только по PK);
- создание: DDL в `createTables` (fresh) + безусловный ensure
  `ensureProfileDataTable` в `migrateTables` (upgrade, pre-срез БД) —
  аддитивно, идемпотентно (`IF NOT EXISTS`), после ensure `integrity_check`
  + `foreign_key_check` (TS §20.1);
- каскад удаления строки вместе с профилем опирается на
  `PRAGMA foreign_keys = ON` (`src/db/index.js`);
- rollback: откат кода без действий с БД оставляет пустую/заполненную
  таблицу, безвредную для старого кода; rollback данных (при необходимости) —
  `DELETE FROM profile_data` / `DROP TABLE profile_data` вручную при
  остановленном writer (одной строкой в CHANGELOG).

## Правила изменения схемы

- Обязательность migration versioning, backup, integrity и rollback
- Необратимые миграции только с описанием потери совместимости
- Destructive scheduler migration из legacy не является server migration

## Catalogue policy (WMM-20260929-01)

Миграции схемы нет: global allowlist хранится файлом
`enabled-projects.txt` в control-plane-owned policy root, а не в SQLite
(user runtime БД не затрагивается). Audit policy-изменений идёт через
существующий структурированный лог control plane
(`catalogue_policy_update` с `userId/correlationId`, без секретов и путей).
Backup/restore policy — копирование файла вместе с control-plane volume
при остановленном writer; после restore выполняются те же проверки
чтения (fail-closed пустой список при отсутствии/повреждении).

## User profile quota (WMM-20261006-01)

Аддитивная колонка `cp_users.max_profiles INTEGER NULL
CHECK(max_profiles IS NULL OR (max_profiles BETWEEN 1 AND 1000))`:
создаётся в `CREATE TABLE` для новых БД и `ALTER TABLE` + backfill `10`
для существующих (`migrateControlPlaneTables`, вызывается из
`initControlPlaneDb`). `NULL` = безлимит, разрешён только `role='admin'`;
у `user` всегда число, дефолт 10. Downgrade = ignore column; backup/restore —
файл `control-plane.db` при остановленном writer.

## Host-arbiter scheduler (WMM-20261007-01, implemented)

Аддитивные объекты CP DB (`migrateControlPlaneTables`, downgrade = ignore):
`cp_users.manual_limit`, `cp_users.scheduled_limit` (INTEGER 1..1000, default 1,
backfill 1); `cp_system_config` (`max_concurrent_runtimes` default `'2'`,
`arbiter_round_robin_cursor` для fairness после рестарта);
`cp_schedule_offers` (идемпотентный offer по
`UNIQUE(user_id, run_id, profile_id, planned_at)`, статусы
`offered|granted|cancelled|expired`); `cp_dispatch_grants` (hold 900с, состояния
`active|released|expired|cancelled`, reclaim по `hold_until` или stale heartbeat
>900с); `cp_runner_heartbeat` (alive при любом `idle|waiting|running`, порог
90с). Ручные runs грант-строк НЕ пишут: гейт считает живьём
(`GET /api/automation-runtime/runs/active` через scheduler-gateway +
`countActiveGlobalGrants`); терминал слот не держит.
Runtime DB: `automation_schedules_v1` + `automation_schedule_occurrences_v1`
(UTC + IANA TZ, `UNIQUE(schedule_id, planned_start_at)` — повторный tick или
restart дублей не создаёт).

WMM-20261011-01 (схемы без изменений): создание scheduler-v1 таблиц —
безусловный ensure-шаг `ensureSchedulerV1Tables` в `migrateTables`
после v1 if/else, до extensions-ветки. Ранее блок создавал их только
внутри `migrateAutomationV1Statuses` (widening-ветка): pre-v1 БД
(старый volume, минимальная фикстура) за один проход получали только
runs/tasks, и `createSchedulerV1Queries` падал `no such table` до
первого рестарта процесса (на пустых fresh-БД маскировала побочка
task-probe FK). Теперь один `initDatabase` = полностью готовая БД,
второй проход — no-op. Rollback: ignore таблиц как раньше.

Цикл оживлён (WMM-20261009-03: wiring, схемы без изменений): рантайм стартует
v1 dispatch loop в bootstrap (identity-env `WEBMM_USER_ID` +
`WEBMM_CP_INTERNAL_URL` от provisioner, Bearer `API_TOKEN` вместо мастер-ключа,
kill-switch `WEBMM_SCHEDULER_V1_ENABLED`). Таблицы, статусы, лимиты, hold и
missed-policy — те же; миграций нет. Heartbeat бьётся каждый тик
(`cp_runner_heartbeat`); grant released в `finally` submit'а
(`cp_dispatch_grants.released_at`).

Scheduled runs исполняются v1-движком (WMM-20261009-04, схемы без изменений):
granted occurrence делает submit в локальный `AutomationV1Executor` (snapshot
строится server-side из каталога `/automation`, `requireEnabled: false` —
policy-check остаётся create-time concern), backfill'ит
`automation_schedule_occurrences_v1.run_id` (`automation_runs_v1.id`) и
bounded-poll'ит `automation_runs_v1.status` до terminal
(`manifest.timeoutSeconds + margin 60с`, каждые 2с). Маппинг terminal:
`completed`→occurrence `completed`; `partial|failed|timed_out`→`failed`
(errorCode ранa, fallback `EXECUTION_FAILED`); `cancelled`→`RUN_CANCELLED`;
poll-timeout→`EXECUTION_TIMEOUT` (run НЕ убивается — executor живёт своей
жизнью). Legacy `runs`/`run_tasks` не используются и остаются пустыми
(assert в smoke). Rollback: `WEBMM_SCHEDULER_V1_ENABLED=0`; созданные
v1-runs остаются историей (downgrade = ignore).

Валидация `project_name` (WMM-20261010-02, схемы без изменений): проверка
`projectName` на существование/валидность/policy делается **кодом** в трёх
точках (CP create-time `buildSnapshot(requireEnabled:true)`, runtime-create
scan-гейт, tick pre-offer scan-гейт до `acquireGrant`). Схема не менялась:
`automation_schedules_v1.project_name TEXT NOT NULL` без FK, как было —
валидация только кодом, миграций нет. Битые occurrence зачищаются
естественным тиком (gate переводит в `failed`, `error_code` пишется в уже
существующую колонку).

Cron-режим расписаний (WMM-20261011-02, схемы без изменений): колонка
`automation_schedules_v1.cron_expr TEXT` (nullable) стала источником
истины режима cron — миграции NULLability НЕ потребовалось. Решение по
NOT NULL `time_of_day`/`days_of_week`: без миграции, sentinel-значения
(`time_of_day='00:00'`, `days_of_week='[]'`) в cron-строках; режим
определяется по `cron_expr IS NOT NULL`. PATCH переключения режима
поддерживает обе стороны (`cronExpr: string` ↔ `cronExpr: null` +
недельные поля), weekly-поля сбрасываются в тот же sentinel при переводе
в cron. Данных для миграции нет: прод-строк с `cron_expr` не существовало
(API всегда писал `null`). Rollback = revert кода; downgrade-поведение
как до среза (создать невалидированную cron-строку было нечем).

Offer-time policy-гейт (WMM-20261010-03): аддитивная колонка
`cp_schedule_offers.project_name TEXT NULL` (`migrateControlPlaneTables`,
PRAGMA+ALTER по образцу предыдущих миграций; `NULL` = offer до
projectName-эры, backfill не нужен, индекса нет — чтений по колонке нет).
`upsertOffer` пишет `projectName` (insert + re-offer refresh-ветка);
SELECT-список `arbiterStep` включает колонку (audit/наблюдаемость,
dispatch-решения её не читают). Policy-гейт живёт в роутере
`POST /internal/scheduler/offer` до `upsertOffer`: disabled/unknown/invalid
проект отклоняется (400/404/409-матрица), строк в `cp_schedule_offers` /
`cp_dispatch_grants` для него 0; тик маппит отказ в occurrence `failed`
с тем же кодом. Runtime DB без миграций; downgrade = ignore column.

## Missed-политика расписаний (WMM-20261014-03)

Runtime DB — два DDL-diff'а, оба аддитивны, обе миграции идемпотентны,
обе выполняются в одном `migrateTables` (ensureSchedulerV1Tables):

1. **ADD COLUMN** `automation_schedules_v1.missed_policy TEXT NOT NULL
   DEFAULT 'skip'` (CHECK `IN ('skip','run_once')`). Аддитивно, backup-гейт
   НЕ нужен (ALTER ADD COLUMN не деструктивен), integrity_check после.
   Pre-срез строки читаются как `skip` — поведение до среза (без
   компенсации). Откат кода: колонка игнорируется; откат данных не
   требуется.

2. **CHECK-widening** `automation_schedule_occurrences_v1.status`: новое
   терминальное значение `skipped`. SQLite не умеет ALTER CHECK — rebuild
   copy→drop→rename в одной транзакции (паттерн
   `migrateAutomationV1Statuses`): FK OFF вокруг drop (чтобы schedule-FK не
   каскаднул), все строки переносятся 1:1, индексы + UNIQUE
   (`uq_occurrences_v1_schedule_planned`) восстанавливаются. Детект узкого
   CHECK — **статическим чтением `sqlite_master.sql`** (ищется токен
   `'skipped'` в DDL), без probe-строк — проще и детерминированнее проб.
   Backup-гейт (fail-closed, как `dropLegacyAutomationTables`): file-DB —
   `createSchedulerBackupSync` + `checkBackupIntegrity` ДО rebuild;
   memory-DB — без бэкапа (нечего терять). После rebuild —
   `integrity_check` + `foreign_key_check`, при провале — throw.

Семантика `skipped`: терминальный статус просроченного occurrence,
который по политике расписания (`skip` — все, `run_once` — все кроме
самой старой) НЕ получает компенсирующего запуска. Классификация
выполняется в тике ДО offer-подбора: pending occurrence с
`planned_start_at < now - MISSED_GRACE_MS` (60с, константа
`src/scheduler/scheduler-v1.js`) и без run → `skipped` (для `run_once`
старейшая остаётся pending и идёт обычным offer-путём). Повторный тик —
no-op (skipped терминален). Предполётная «лавина» до 100 catch-up
occurrences (`computeDue` cap) больше не создаётся. Rollback данных не
требуется (аддитивно + терминальный статус); downgrade-поведение:
старый код `skipped`-строки не создаёт, прочитанные отдаёт как есть.
Восстановление при аварии — restore из backup (TS §20/§24).

## Dispatch-status readers (WMM-20261009-02, схемы без изменений)

Только SELECT поверх существующих таблиц/индексов
(`scheduler-arbiter.js`: `getActiveGrantsForUser` — свои active-гранты с
`profileId` из join `cp_schedule_offers`; `getHeartbeat` — строка + `alive`;
`listRunners` — все heartbeat + `activeGrants`, наружу только `login`).

## Legacy schema

Старая desktop schema сохранена в
[legacy DATABASE](legacy/desktop/docs/DATABASE.md). Она не является
текущим server contract и будет удалена отдельной задачей.
