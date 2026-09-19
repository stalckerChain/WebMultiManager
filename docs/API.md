# API MultiManager Server

## Статус

Стабильный server API ещё не реализован. Целевой prefix `/api/v1`
взят из [TS.md](../TS.md). Точные endpoints появляются в этом файле
только одновременно с кодом и tests.

## Целевые принципы

- REST + WebSocket (same-origin WS для Web UI браузера)
- аутентификация (Bearer token / session)
- input validation
- стабильные DTO и error codes
- HTTP API не возвращает внутренние CDP endpoints, PID, proxy credentials
- Web UI теперь browser-based: тот же origin, что и API; WebSocket использует тот же TLS/authentication layer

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

## Переходное состояние API

В рамках задачи `WMM-20260910-01` удалены legacy desktop API:
- `/api/multi-control/**` — все endpoints удалены, авторизованный запрос получает стандартный 404 Express
- `/api/window-arranger/**` — все endpoints удалены, авторизованный запрос получает стандартный 404 Express

Остальные API groups (profiles, browser, proxies, extensions, cookies, runs, schedules) сохраняют текущее поведение.

### Browser API transition

`POST /api/browser/:id/start` и `GET /api/browser/:id/status` возвращают новые DTO без раскрытия внутренней информации:

**Start response** (вместо pid/cdp_port/ws_endpoint):
```json
{ "status": "success", "profile_id": "...", "browser_instance_id": "uuid-v4" }
```

**Status response** (вместо pid):
```json
{ "id": "...", "status": "running", "browser_instance_id": "uuid-v4" }
```

Trusted in-process CDP access выполняется через `runtime-provider.getCdpPort(profileId)` (для `profile-tabs`, `executor`, `internal`).

### Browser runtime errors (WMM-20260919-01)

Публичные browser DTO не изменились (`browser_instance_id` — opaque UUID
или `null`, без PID/CDP/VNC/display/argv/путей). Добавлен наблюдаемый
маппинг новых runtime-ошибок:

- `RUNTIME_UNSUPPORTED_PLATFORM` → `503` (non-Linux, без silent fallback);
- `RUNTIME_RESOURCE_EXHAUSTED` → `503` (исчерпаны display/ports, без spawn);
- остальные маппинги (`404`/`409`/`400`/`502`) без изменений.

## Legacy API

Старый desktop API сохранён в
[legacy API](legacy/desktop/docs/API.md). Он не является
поддерживаемым server contract и будет удалён отдельной задачей.
