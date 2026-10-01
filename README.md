# MultiManager Server

## Статус проекта

Новый самостоятельный проект на основе исходного кода desktop MultiManager.
Стадия: архитектура и переход от унаследованного кода.
Production release пока отсутствует.
Phase 0 завершена с `PASS / GO` (доказательство жизнеспособности концепта).

Наличие source-кода старого приложения в репозитории **не означает
готовность MultiManager Server** — legacy-код будет удаляться отдельными
задачами.

## Назначение

MultiManager Server — Linux-only система для удалённого управления
антидетект-браузерами CloakBrowser и выполнения доверенной автоматизации.

Пользователь через web-интерфейс управляет:

- профилями CloakBrowser;
- интерактивными browser sessions (noVNC);
- автоматизацией через внешний доверенный процесс (CDP);
- прокси, расширениями, cookies, projects, runs и scheduler.

Расширения в реализованном v1-каталоге загружаются только ZIP-архивом через
защищённую session API; URL/store download и выбор server path не поддерживаются.

## Подтверждённый концепт

Результаты Phase 0 (см. [docs/history/phase0/README.md](docs/history/phase0/README.md)):

- CloakBrowser запускается на Linux/Xvfb в headful-режиме;
- удалённый интерактивный доступ через noVNC с другой машины;
- CDP и Playwright работают одновременно с интерактивной сессией;
- extensions загружаются и работают;
- proxy функционирует;
- persistent profile переживает пересоздание контейнера;
- два изолированных browser instance работают параллельно.

## Целевая архитектура

```text
Web UI
  -> HTTPS REST API / WebSocket
  -> Control Plane: auth, authorization, routing, runtime lifecycle
  -> отдельный Docker user runtime для каждого пользователя
  -> WebMM + BrowserRuntime + LocalXvfbRuntime
  -> CloakBrowser + Xvfb + x11vnc/noVNC внутри user runtime

Shared trusted automation catalogue (read-only, versioned)
  -> доступен во всех user runtime
  -> доверенный automation process использует только profile/outputs своего пользователя
```

Ключевые компоненты:

- **Web UI** — Vue SPA ( browser-compatible renderer, не Electron)
- **Control plane** — аутентификация, authorization, routing и lifecycle user runtime
  (срез `WMM-20260921-01`: web login/sessions, `POST /api/v1/runtime/ensure|stop`,
  `GET /api/v1/runtime`, host-side `webmm-provisioner` с restricted Unix socket;
  срез `WMM-20260922-01`: authenticated gateway `GET /api/v1/runtime/health`
  в свой runtime через private per-user сеть `webmm-net-<hash>` (singleton
  `webmm-control-plane`, уникальный alias `runtime-<suffix>` на пользователя,
  per-runtime HMAC-токен от `WEBMM_RUNTIME_AUTH_KEY`; singleton подключён ко
  всем сетям одновременно, runtime-порты на host не публикуются);
  срез `WMM-20260922-02` (accepted, Linux Docker smoke 77/77): существующее Profile Management
  через `GET|POST|PUT|DELETE /api/v1/profiles*` + `GET /api/v1/proxies|extensions`
  только в runtime session-пользователя (строгий allowlist, секреты write-only
  с `has_*`-флагами, `profile_path` не редактируется, browser-действия скрыты);
   срезы `WMM-20260922-03` + `WMM-20260925-01` (accepted): ручной browser
  lifecycle `POST|GET /api/v1/profiles/:id/browser/{start|stop|status}` в свой
  runtime (durable lease в runtime-SQLite, safe DTO, reconcile; stream viewing —
  следующий срез; live Docker parity и post-stop runtime recreate приняты:
   final control-plane smoke 93/0, Phase-0 smoke 19/19, см. docs/DEPLOY.md);
   срез `WMM-20260930-03` (measured readiness): lifecycle проверяет CDP-ready
   до `running` по server-owned бюджету 26с (замер 10 fresh first-start сэмплов,
   observed max ~20–25с + margin 5с, внутри gateway Start 45с; desktop handoff
   сохранён — скрипты получают endpoint только после readiness);
   срезы `WMM-20260925-02` + `WMM-20260926-01` (accepted): Open browser запрашивает
   короткоживущий one-use ticket и подключает noVNC через same-origin WSS;
    ticket/URL не раскрывают runtime target, CDP/VNC/websockify или credential;
    production gateway требует один exact `WEBMM_CP_PUBLIC_ORIGIN` (HTTPS;
    local loopback HTTP только при explicit `WEBMM_CP_DEV_MODE=true`);
    final Linux Docker smoke 94/0, foreign Upgrades закрываются до auth/ticket/
    runtime work);
    срез `WMM-20260926-02` (accepted, rev3; финальный Linux Docker smoke
    109/0): пользовательский proxy-каталог
   `GET|POST|PUT|DELETE /api/v1/proxies*` только в runtime session-пользователя
   (строгие схемы, owner DTO с парой, plaintext `username`/`password` в per-user
   runtime SQLite без отдельного шифрования, защита `PROXY_IN_USE`, inline
   credentialed `--proxy-server` только для приватного CloakBrowser-процесса,
   start-time check сохранён, без check/rotation/import/distribution);
   proxy evidence — в [docs/PROXY_CATALOGUE_RESULT.md](docs/PROXY_CATALOGUE_RESULT.md),
   детали provisioning — в [docs/CONTROL_PLANE_PROVISIONING_RESULT.md](docs/CONTROL_PLANE_PROVISIONING_RESULT.md),
  развёртывание — в [docs/DEPLOY.md](docs/DEPLOY.md));
    срез `WMM-20260928-02` (accepted): profile cookies мигрированы с legacy
    `/api/cookies/*` на пять owner-scoped операций
    `GET|POST|DELETE /api/v1/profiles/:id/cookies*` (+ `export/json|netscape`)
    только в runtime session-пользователя (bounded in-memory import без tmp-file,
    транзакционная замена one-shot CDP queue, export running — CDP / stopped —
    queue, `CookieImportModal` на v1; см. [docs/API.md](docs/API.md))
    срез `WMM-20260929-01` (implemented): операторский trusted automation
    catalogue — versioned manifests
    `/automation/projects/<projectId>/project.json` (read-only source),
    глобальный текстовый allowlist `enabled-projects.txt` в отдельном
    control-plane-owned root (атомарная замена, fail-closed чтение,
    optimistic `If-Match`), `GET /api/v1/projects` (только enabled+valid,
    без entrypoint/путей) и admin-only `GET|PUT /api/v1/operator/projects*`
    (+ read-only `/projects` и admin `/operator/projects` в web UI);
    срез `WMM-20260930-01` (implemented): single-task исполнение —
    `POST /api/v1/runs` (один enabled проект на один свой профиль),
    `GET /api/v1/runs/:runId`, idempotent `POST .../cancel`, bounded
    `GET .../log` (`text/plain`); automation lease, snapshot-идентичность
    source, fixed Python protocol и scoped cleanup; см. [docs/API.md](docs/API.md)
    срез `WMM-20260930-04` (implemented): multi-profile runs — один Run на
    N своих профилей (`profileIds[]`, `maxParallel`, server-owned капы
    10/2/2), `waiting_lease`-очередь, агрегация
    `completed/partial/failed/cancelled`, additive SQLite-миграция;
- **User runtime container** — изолированная среда WebMM одного пользователя;
  Docker обязателен, runtime не получает Docker socket
- **BrowserRuntime** — обязательная граница между domain logic и размещением браузера
- **LocalXvfbRuntime** — первая реализация browser runtime на Xvfb внутри user container
- **Profile lease** — единый механизм владения browser session (manual/automation)
- **Shared trusted automation** — операторский read-only каталог, одинаковый для всех пользователей

MVP scope и инварианты зафиксированы в [TS.md](TS.md).

## MVP

Первый целостный серверный продукт (подробнее в [TS.md](TS.md)):

- Docker-first Linux deployment: control plane и один изолированный runtime-контейнер на пользователя
- web authentication
- profiles, proxies, cookies, fingerprints, extensions
- browser start/stop/status, persistent profile, noVNC stream
- несколько одновременно активных профилей
- profile lease для manual и automation
- trusted automation: projects, runs, tasks, concurrency, scheduler
- realtime statuses, history, logs, health
- SQLite + WAL + foreign keys
- backup и graceful shutdown
- private CDP/VNC/noVNC: stream только через авторизованный gateway своего пользователя

## Что не входит в продукт

MultiManager Server **не включает**:

- Electron и desktop GUI
- Windows/macOS server runtime
- Multi-Control (синхронизация мыши/клавиатуры между браузерами)
- OS input hooks
- window arranger физических окон
- system tray, portable installer, desktop installer
- WebRTC, Kubernetes, PostgreSQL как обязательное хранилище (в MVP)
- горизонтально масштабируемый/multi-host control plane (в MVP)
- billing, autoscaling, публичный marketplace scripts
- выполнение недоверенного пользовательского кода
- mobile application

## Состояние репозитория

- Репозиторий склонирован из desktop MultiManager
- Electron полностью удалён; desktop GUI packaging исключена из продукта
- Legacy-модули (OS hooks, window arranger) частично удалены; оставшиеся будут удаляться отдельными задачами
- Multi-Control полностью удалён (см. [docs/DESKTOP_REMOVAL_RESULT.md](docs/DESKTOP_REMOVAL_RESULT.md))
- GUI теперь — самостоятельное Vue SPA на Vite (см. [gui/README.md](gui/README.md))
- User runtime container: `Dockerfile`, `docker-compose.user-runtime.yml`
  (custom seccomp v2, песочница браузера сохранена), entrypoint и Docker
  smoke-harness одного пользователя готовы, smoke 19/19
  (см. [docs/DEPLOY.md](docs/DEPLOY.md) и
  [docs/USER_RUNTIME_CONTAINER_RESULT.md](docs/USER_RUNTIME_CONTAINER_RESULT.md));
  control plane и многопользовательский deployment — следующие задачи
- Server quick start пока отсутствует
- Документация отделена: текущая — в корне и `docs/`, legacy — в `docs/legacy/`

## Документация

| Документ | Назначение |
|----------|------------|
| [TS.md](TS.md) | Целевая архитектура, инварианты, MVP |
| [TASK.md](TASK.md) | Текущая согласованная задача |
| [docs/AGENTS.md](docs/AGENTS.md) | Правила работы с репозиторием |
| [docs/TEST_BASELINE.md](docs/TEST_BASELINE.md) | Тестовый baseline унаследованного кода |
| [docs/API.md](docs/API.md) | API MultiManager Server (статус: не реализован) |
| [docs/DATABASE.md](docs/DATABASE.md) | База данных (статус: не реализована) |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Развёртывание (статус: не реализовано) |
| [docs/DEV.md](docs/DEV.md) | Локальный быстрый Docker development workflow |
| [docs/history/](docs/history/README.md) | Исследования и Phase 0 |
| [docs/legacy/](docs/legacy/README.md) | Legacy desktop-документация |
| [ToDo.md](ToDo.md) | Будущие задачи |
| [CHANGELOG.md](CHANGELOG.md) | История изменений нового проекта |

## Порядок разработки

Одна согласованная задача хранится в `TASK.md`. Реализованное поведение
обновляет профильные документы (API, DATABASE, DEPLOY). Новые
архитектурные решения и MVP scope — в `TS.md`.

## Безопасность

- Spike-конфигурация (Phase 0) не является production-safe
- CDP/VNC не должны быть публичными
- noVNC production access требует authentication и TLS
- Реальные credentials/secrets не добавляются в repository
- Подробнее в [TS.md](TS.md) и [docs/AGENTS_COMMON.md](docs/AGENTS_COMMON.md)

## Лицензия

Условия лицензирования будут определены владельцем проекта.
