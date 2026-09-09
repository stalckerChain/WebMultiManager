# База данных MultiManager Server

## Статус

Текущая server schema ещё не утверждена реализацией. SQLite + WAL +
foreign keys — целевая база MVP.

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
- `system_config` — системные настройки (API token и др.)

## Правила изменения схемы

- Обязательность migration versioning, backup, integrity и rollback
- Необратимые миграции только с описанием потери совместимости
- Destructive scheduler migration из legacy не является server migration

## Legacy schema

Старая desktop schema сохранена в
[legacy DATABASE](legacy/desktop/docs/DATABASE.md). Она не является
текущим server contract и будет удалена отдельной задачей.
