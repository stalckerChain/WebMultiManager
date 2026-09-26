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

## Proxy credentials at rest (WMM-20260926-02)

Additive/idempotent runtime migration добавляет к `proxies` колонки
`username_enc TEXT`, `password_enc TEXT`, `enc_version INTEGER`. Legacy-колонки
`username`/`password` сохранены только для read-совместимости.

- Новые и обновлённые credentials пишутся только шифрованными (AES-256-GCM
  из Node built-ins, свежий 12-байтовый nonce на поле, envelope
  `base64(nonce|tag|ciphertext)`, `enc_version=1`); plaintext legacy-колонки
  при серверной записи всегда NULL. Bulk-перезапись legacy-строк не
  выполняется.
- Ключ — только `WEBMM_DATA_ENCRYPTION_KEY` в окружении runtime (строгий
  base64/hex минимум на 32 случайных байта; первые 32 байта — ключ AES).
  Отсутствующий/повреждённый/короткий ключ закрывает конфигурацию и любое
  credential-использование (fail closed); ключ никогда не выводится из
  `WEBMM_RUNTIME_AUTH_KEY`, не хранится в SQLite, не попадает в backup и логи.
- Расшифровка — только внутри доверенного runtime непосредственно перед
  использованием (внутренний proxy check). Публичный DTO несёт лишь
  `has_auth`. Явное обновление credentials шифрует новую пару и атомарно
  очищает legacy-колонки в одной транзакции; явный `null`/`null` очищает все
  четыре колонки.
- Legacy plaintext-строки без шифрованных данных fail closed: не
  возвращаются и не используются для запуска до явного пересохранения через
  authenticated update. Browser argv всегда credential-free
  (`scheme://host:port` без `user:password@`).
- Потеря ключа необратима: зашифрованные значения невосстановимы без
  внешне хранимого ключа. Ротация ключа — вне этого среза.

## Целевые требования

- Один логический server/worker deployment
- SQLite в WAL mode с foreign keys
- Profile path вычисляется сервером из `profileId`, не принимается от клиента
- `profileId` — UUID, не меняется при rename
- Persistent state не принадлежит disposable runtime/container
- Browser instance содержит уникальный `browserInstanceId`
- Один активный lease на `profileId` (manual или automation)
- Секреты хранятся зашифрованным ключом, который не попадает в БД и backup

## Целевые сущности

Точные CREATE TABLE и миграции определяются задачей реализации:

- `profiles` — browser profiles с именем, fingerprint seed, proxy, extensions
- `browser_instances` — активные browser sessions с `browserInstanceId`, `profileId`, `state`
- `profile_leases` — механизм владения профилем (ownerType: manual/automation)
- `proxies` — конфигурации прокси
- `extensions` — установленные расширения
- `cookies` — если хранятся отдельно от runtime state
- `projects` — automation projects
- `runs` — запуски автоматизации
- `run_tasks` — задачи внутри run
- `schedules` — расписания для scheduler
- `system_config` — несекретные системные настройки

## Правила изменения схемы

- Обязательность migration versioning, backup, integrity и rollback
- Необратимые миграции только с описанием потери совместимости
- Destructive scheduler migration из legacy не является server migration

## Legacy schema

Старая desktop schema сохранена в
[legacy DATABASE](legacy/desktop/docs/DATABASE.md). Она не является
текущим server contract и будет удалена отдельной задачей.
