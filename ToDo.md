# MultiManager Server — будущие задачи

## Правила списка

- Это кандидаты, а не утверждённый порядок и не разрешение на реализацию
- Текущая согласованная задача хранится в [TASK.md](TASK.md)
- Реализованные изменения переносятся в [CHANGELOG.md](CHANGELOG.md)

## Ближайшие кандидаты после текущей задачи

1. ~~Установить зависимости и зафиксировать test baseline унаследованного кода~~ ✅ ([docs/TEST_BASELINE.md](docs/TEST_BASELINE.md))
2. ~~Удалить Multi-Control, OS input и window arranger~~ ✅ ([docs/DESKTOP_REMOVAL_RESULT.md](docs/DESKTOP_REMOVAL_RESULT.md))
3. ~~Отделить browser-compatible Vue renderer от Electron~~ ✅ ([docs/WEB_RENDERER_SEPARATION_RESULT.md](docs/WEB_RENDERER_SEPARATION_RESULT.md))
4. ~~Выделить `BrowserRuntime` boundary и browser lifecycle service~~ ✅ ([docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md](docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md))
5. Реализовать `LocalXvfbRuntime` vertical slice

## Browser runtime

- Контракт `BrowserRuntime` (start/stop/getStatus/getCdpEndpoint/getStreamTarget/cleanup/reconcile)
- `LocalXvfbRuntime` — Xvfb + CloakBrowser + x11vnc/websockify
- Profile lease (manual/automation)
- Persistent profile storage
- Crash recovery и orphan cleanup
- Graceful shutdown

## Web UI

- Отделение Vue renderer от Electron
- HTTP/WebSocket client layer
- Login/auth UI
- Profiles, Proxies, Extensions management
- Browser stream (noVNC) integration
- Automation projects, runs, scheduler UI

## Automation и scheduler

- Projects / Runs / Run Tasks
- Executor с concurrency limits
- Scheduler с recovery после restart
- External trusted Python process
- CDP endpoint routing

## Production hardening

- TLS termination
- Authentication (API, noVNC)
- Web auth/session/CSRF
- Reverse proxy setup
- Resource limits
- Health checks
- Backup/restore
- Monitoring и alerting
- Security review

## Отложенные архитектурные решения

Направления развития согласно [TS.md](TS.md):

- WebRTC streaming (вместо noVNC)
- Distributed workers
- PostgreSQL / control plane
- Multi-tenant SaaS
- Billing
- Untrusted automation sandbox
- Autoscaling
- Legacy import
