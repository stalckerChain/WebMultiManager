# API MultiManager Server

## Стаatus

Стабильный server API ещё не реализован. Целевой prefix `/api/v1`
взят из [TS.md](../TS.md). Точные endpoints появляются в этом файле
только одновременно с кодом и tests.

## Целевые принципы

- REST + WebSocket
- аутентификация (Bearer token / session)
- input validation
- стабильные DTO и error codes
- HTTP API не возвращает внутренние CDP endpoints, PID, proxy credentials

Общий целевой error envelope зафиксирован в [TS.md](../TS.md).

## Планируемые группы ресурсов

Перечисление без выдуманных DTO. Точные endpoints определяются задачей
реализации:

- auth
- profiles
- browser instances / stream tickets
- proxies
- extensions
- cookies
- projects
- runs / tasks
- schedules
- logs
- health

## Правила документирования

- Новый endpoint документируется только после появления кода и tests
- Точные DTO и коды ошибок фиксируются в этом файле реализацией
- Изменения API отражаются в `TASK.md` и `CHANGELOG.md`

## Legacy API

Старый desktop API сохранён в
[legacy API](legacy/desktop/docs/API.md). Он не является
поддерживаемым server contract и будет удалён отдельной задачей.
