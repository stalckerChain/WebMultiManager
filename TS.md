# MultiManager Server — техническое задание и целевая архитектура

**Статус документа:** базовая спецификация нового проекта

**Платформа:** Linux server

**Дата ревизии:** 2026-09-09

**Статус концепта:** Phase 0 завершена, `PASS / GO`

## 1. Назначение документа

Этот документ определяет целевое поведение, архитектурные границы, обязательные инварианты и критерии готовности MultiManager Server.

Документ не утверждает, что описанное поведение уже реализовано. Текущий репозиторий создан из desktop MultiManager и временно содержит старые Electron-, Windows/macOS- и desktop-компоненты. Фактическое состояние реализации определяется кодом, тестами, `README.md`, `docs/API.md`, `docs/DATABASE.md` и `docs/DEPLOY.md`.

Обозначения:

- **MUST** — обязательное требование;
- **SHOULD** — требование, от которого можно отступить только с зафиксированной причиной;
- **MAY** — допустимое необязательное поведение;
- **MVP** — первый целостный серверный продукт;
- **Future** — направление развития, не входящее в MVP.

## 2. Цель продукта

MultiManager Server — Linux-only система для удалённого управления антидетект-браузерами CloakBrowser и выполнения доверенной автоматизации.

Пользователь должен иметь возможность через web-интерфейс:

1. войти в систему;
2. создавать и настраивать browser profiles;
3. управлять прокси, cookies, fingerprint и расширениями;
4. запускать несколько независимых browser sessions;
5. открывать интерактивный доступ к выбранному браузеру;
6. закрывать web-интерфейс без остановки browser session или automation;
7. регистрировать доверенные automation projects;
8. запускать проекты на выбранных профилях с ограничением concurrency;
9. видеть очередь, текущие статусы, историю и логи;
10. создавать расписания;
11. перезапускать server/runtime без потери persistent profiles и БД.

## 3. Исходная база и подтверждённые предпосылки

### 3.1. Исходный код

Репозиторий клонирован из desktop MultiManager. Для нового продукта допускается выборочное переиспользование:

- profile, proxy, cookie, fingerprint и extension domain logic;
- Express routes и validation;
- SQLite schema/query layer;
- WebSocket events;
- projects, runs, run tasks, executor и scheduler;
- logging и backup;
- Vue components, stores и utilities, не зависящие от Electron;
- релевантные unit/integration tests.

Не требуется сохранять совместимость с desktop MultiManager или возможность обратного слияния веток.

### 3.2. Подтверждённый Phase 0

Экспериментально подтверждено:

- CloakBrowser запускается на Linux/Xvfb в headful-режиме;
- браузер доступен через x11vnc/noVNC;
- удалённое управление с другой машины работает;
- CDP доступен одновременно с интерактивной сессией;
- Playwright подключается к уже запущенному браузеру;
- расширения работают;
- proxy работает;
- profile state переживает browser/container restart и container recreation при сохранении volume;
- два профиля могут работать одновременно с отдельными displays, data directories и CDP endpoints;
- состояние двух профилей не смешивается.

Эти результаты разрешают переход к разработке. Spike-конфигурация с открытыми VNC/noVNC/CDP ports, root-процессами, wildcard origins или отсутствием TLS/auth не является допустимой production-конфигурацией.

### 3.3. Ограничение достоверности capacity

Spike доказал параллельную работу двух экземпляров, но не установил гарантированное количество браузеров на сервер. Любая capacity estimate должна подтверждаться отдельным нагрузочным тестом на реальном workload.

## 4. Scope MVP

### 4.1. Входит в MVP

- Docker-first Linux deployment;
- один control plane и отдельный изолированный runtime-контейнер для каждого пользователя;
- web authentication, идентификация пользователя и маршрутизация только в его runtime;
- lifecycle provisioning/reconcile/cleanup пользовательских runtime-контейнеров;
- Profiles;
- Proxies;
- Cookies;
- Fingerprints;
- Extensions;
- browser start, stop, status и crash recovery;
- persistent browser profile;
- отдельный интерактивный noVNC stream для каждого активного профиля;
- несколько одновременно активных профилей;
- единый profile lease для manual и automation;
- trusted automation projects;
- общий versioned каталог trusted automation projects, доступный всем runtime только на чтение;
- Runs и Run Tasks;
- configurable concurrency;
- cancellation и timeout;
- scheduler;
- realtime statuses;
- history и logs (реализовано: history — `GET /api/v1/runs` list,
  WMM-20261212-01; logs — `GET /api/v1/runs/:runId/log`, WMM-20260930-01);
- health/readiness;
- backup SQLite и persistent configuration;
- graceful shutdown;
- базовые resource limits и observability, включая policy boundary для лимитов каждого runtime-контейнера.

### 4.2. Не входит в MVP

- Electron и desktop shell;
- Windows/macOS server runtime;
- Multi-Control;
- синхронизация мыши и клавиатуры между браузерами;
- native OS input hooks;
- window arranger физических окон;
- system tray, portable executable и desktop installer;
- WebRTC;
- Kubernetes;
- PostgreSQL как обязательное хранилище control plane;
- горизонтально масштабируемый или multi-host control plane;
- autoscaling;
- billing;
- публичный marketplace automation scripts;
- выполнение недоверенного пользовательского кода;
- mobile application;
- автоматический импорт desktop DB без отдельной задачи миграции.

## 5. Модель развёртывания MVP

### 5.1. Обязательные инварианты

Docker является обязательной production boundary с первого server MVP. Прямой
запуск WebMM, `LocalXvfbRuntime` или CloakBrowser на host не является целевой
моделью развёртывания и не заменяет её.

- один пользователь соответствует одному runtime-контейнеру;
- в runtime-контейнере находятся WebMM application/runtime, его SQLite data,
  `LocalXvfbRuntime` и все browser processes данного пользователя;
- control plane не запускает браузеры в собственном process namespace;
- browser instances одного пользователя изолированы process groups, profiles,
  displays и внутренними endpoints внутри его runtime-контейнера;
- container-per-browser не является требованием MVP;
- конкретные значения CPU, memory, disk, PID и browser concurrency limits пока
  не утверждены, но механизм применения и учёта лимитов обязателен.

### 5.2. Логическая схема

```text
User Browser
  |
  | HTTPS / WSS
  v
Reverse Proxy / TLS termination
  |
  +--> Web UI
  |
  +--> Control Plane API + WebSocket
          |
          +--> authentication, authorization, user routing
          +--> runtime provisioning/status/reconcile boundary
          |
          +--> User A runtime container
          |      WebMM + SQLite + Executor/Scheduler + BrowserRuntime
          |      +--> Xvfb + CloakBrowser + x11vnc/websockify
          |
          +--> User B runtime container
                 WebMM + SQLite + Executor/Scheduler + BrowserRuntime
                 +--> Xvfb + CloakBrowser + x11vnc/websockify

Shared trusted automation catalogue (read-only, versioned)
  +--> mounted/available identically in every user runtime container
```

### 5.3. Начальная deployment boundary

Первый MVP может исполняться на одном Linux host, но это не означает один
общий worker process для всех пользователей. На host разворачиваются control
plane и набор отдельных user runtime containers. Их создание, остановка,
обнаружение после restart и удаление принадлежат control plane/provisioning
boundary. Runtime-контейнер не получает Docker socket, Docker credentials или
способ создать/изменить другой контейнер.

Каждый user runtime MUST иметь:

- устойчивую привязку к одному `userId`;
- отдельные persistent data и log mounts, недоступные другим runtime;
- собственную SQLite database и runtime metadata данного пользователя;
- read-only доступ к одной утверждённой версии shared automation catalogue;
- internal-only network endpoints; ни CDP, ни VNC, ни websockify не публикуются
  на host или в public ingress;
- non-root execution, explicit writable roots и container resource limits;
- lifecycle state, доступный control plane без передачи Docker capability
  пользователю.

Каждый browser instance внутри runtime MUST иметь:

- отдельный `browserInstanceId`;
- отдельный `user-data-dir`;
- отдельный X display;
- отдельный CDP endpoint;
- отдельный VNC/stream target;
- отдельный process group;
- отдельные runtime logs;
- независимый lifecycle.

Container-per-user является обязательной topology MVP. Container-per-browser,
remote workers, multi-host scheduling и autoscaling в MVP не входят. Domain
контракты не должны раскрывать внутренние container IDs, ports или Docker API.

### 5.4. Persistent mounts

`<user-runtime>` обозначает отдельный mount/volume, принадлежащий только одному
пользовательскому контейнеру. Он не может быть тем же mount, что у другого
пользователя.

Целевая файловая схема user runtime:

```text
/config                         read-only deployment configuration
/data/db                        SQLite и DB-related state
/data/profiles/<profileId>      browser user-data-dir
/data/extensions               управляемое persistent extension storage
/data/runtime                   только восстанавливаемые runtime metadata
/automation                    общий trusted catalogue, read-only, versioned
/logs/application              application logs
/logs/browser/<instanceId>      browser/runtime logs
/logs/runs/<runId>/<profileId>  automation logs
```

Правила:

- `/data` и `/logs` MUST переживать recreation disposable user runtime;
- `/config` не используется для настроек, изменяемых через UI;
- automation process MUST NOT изменять `/automation`;
- пользователь не может загрузить code в `/automation`, изменить его или сделать
  свой code видимым в другом runtime;
- configuration, output и logs automation запускаются только в user-specific
  `/data` и `/logs`, не в shared catalogue;
- временные файлы создаются только в выделенном runtime/temp root;
- profile path вычисляется сервером из `profileId`, а не принимается от клиента;
- один профиль не может ссылаться на directory другого профиля.

## 6. Архитектурные компоненты

### 6.1. Control plane

Control plane является единственной внешней точкой управления service. Он
аутентифицирует пользователя, определяет его runtime, authorizes operations,
маршрутизирует API/WebSocket/stream requests и управляет lifecycle контейнера
через отдельный минимально привилегированный provisioning boundary. Он не
доверяет user runtime как security boundary и не запускает CloakBrowser в
собственном контейнере.

Доступ control plane к container runtime MUST быть ограничен только нужными
операциями provisioning/status/reconcile, аудитируем и недоступен из user
runtime. Первый реализованный slice (`WMM-20260921-01`): host-side
`webmm-provisioner` — единственный владелец Docker socket — принимает только
allowlist-методы по приватному Unix socket, а control plane (без Docker
socket, со своей SQLite users/sessions/registry) выводит `userId` исключительно
из аутентифицированной сессии. Монтировать полный Docker socket в control plane
или user runtime без отдельного security decision запрещено.

Следующий принятый slice (`WMM-20260922-01`) добавляет ровно одну
аутентифицированную операцию control plane -> runtime:
`GET /api/v1/runtime/health`. Маршрут выбирает runtime только по `userId`
серверной сессии, использует HMAC-derived per-runtime token и уникальный
внутренний DNS alias `runtime-<suffix>` в private per-user Docker network.
Это не generic proxy: пользователь не может передать host, port, path или
credential, а Docker IP и host ports не являются частью контракта.

### 6.2. Web UI

Vue SPA отвечает за пользовательские сценарии, отображение состояния и отправку команд. UI не содержит Electron IPC, Node.js filesystem access или lifecycle logic.

### 6.3. HTTP API

API:

- аутентифицирует пользователя;
- валидирует input;
- применяет authorization и rate limits;
- вызывает application services;
- возвращает стабильные DTO и error codes;
- не запускает Xvfb/CloakBrowser напрямую из router.

### 6.4. WebSocket

WebSocket передаёт realtime events. REST остаётся источником snapshot state после reconnect.

### 6.5. Application services

Application layer координирует profiles, leases, browser runtime, runs, scheduler и storage. Он не зависит от Express request/response объектов и конкретных Xvfb/process commands.

### 6.6. BrowserRuntime

`BrowserRuntime` — обязательная граница между domain/application logic и способом размещения браузера.

Первая реализация — `LocalXvfbRuntime`, работающий внутри user runtime
container.

### 6.7. Stream gateway

Stream gateway связывает авторизованную browser session пользователя только с
внутренним noVNC/websockify target его runtime-контейнера. Он не раскрывает
пользователю прямой VNC или CDP endpoint и не допускает выбор target по
пользовательскому container ID, host или port.

### 6.8. Executor

Executor внутри user runtime создаёт run tasks, получает lease, запускает
browser при необходимости, запускает доверенный Python process, собирает
status/logs и освобождает ресурсы. Код проекта берётся только из общего
read-only catalogue; process получает контекст и profile только данного
пользователя.

### 6.9. Scheduler

Scheduler вычисляет due occurrences и создаёт обычные Runs. После создания Run ручной и scheduled запуск проходят через один executor.

## 7. BrowserRuntime

### 7.1. Концептуальный контракт

```text
start(profileSnapshot, runtimeOptions) -> BrowserInstance
stop(browserInstanceId, stopOptions) -> StopResult
getStatus(browserInstanceId) -> RuntimeStatus
getCdpEndpoint(browserInstanceId) -> InternalEndpoint
getStreamTarget(browserInstanceId) -> InternalStreamTarget
cleanup(browserInstanceId) -> CleanupResult
reconcile(persistedInstances) -> ReconcileResult
```

Названия методов концептуальны; точная сигнатура определяется задачей реализации без изменения семантики.

### 7.2. Вход start

Runtime получает immutable snapshot:

- `profileId`;
- server-resolved profile directory;
- fingerprint/browser launch configuration;
- proxy configuration через безопасный internal representation;
- список проверенных extension paths;
- viewport/screen resolution;
- locale/timezone;
- launch timeout;
- причина запуска и owner metadata.

Runtime не читает произвольные project или user paths.

### 7.3. Результат start

Browser instance содержит:

- уникальный `browserInstanceId`;
- `profileId`;
- runtime type;
- state;
- timestamps;
- internal process identity;
- display identity;
- internal CDP endpoint;
- internal stream target;
- диагностические данные без секретов.

HTTP API не возвращает internal CDP endpoint, process arguments или proxy credentials.

### 7.4. LocalXvfbRuntime

Local runtime MUST:

1. зарезервировать display и internal ports без конфликтов;
2. запустить Xvfb;
3. запустить CloakBrowser без `--headless=false`;
4. использовать отдельный persistent profile directory;
5. дождаться CDP readiness;
6. запустить x11vnc и websockify/noVNC target;
7. сообщить `running` только после готовности обязательных компонентов;
8. собирать stdout/stderr в ограниченные runtime logs;
9. завершать только process group конкретного instance;
10. освобождать display/ports и временные файлы;
11. не использовать глобальный `pkill chrome`;
12. не удалять active Chromium lock;
13. корректно обрабатывать частичный start.

### 7.5. Ошибка частичного запуска

Если любой обязательный компонент не стартовал:

- instance переходит в `failed`;
- уже запущенные дочерние процессы завершаются в обратном порядке;
- lease освобождается после cleanup;
- persistent profile не удаляется;
- временные ports/displays освобождаются;
- API получает стабильный error code;
- причина записывается без credentials.

## 8. Browser instance lifecycle

### 8.1. Состояния

```text
starting -> running -> stopping -> stopped
    |          |          |
    +-------> failed <-----+
```

Допустимые состояния:

- `starting`;
- `running`;
- `stopping`;
- `stopped`;
- `failed`;
- `orphaned` как временный reconciliation status, если нужен реализации.

### 8.2. Правила

- `running` означает готовые CloakBrowser, CDP и stream target.
- Повторный start активного профиля не создаёт второй instance и возвращает conflict либо существующий instance согласно API contract.
- Stop является idempotent.
- Stop сначала прекращает новые подключения/automation, затем пытается закрыть браузер штатно и после timeout завершает process group.
- Удаление профиля запрещено при active lease.
- Очистка profile data запрещена при active lease.
- Неожиданное завершение одного component переводит instance в failed и запускает scoped cleanup.
- Profile entity не хранит PID как источник истины; runtime состояние связано с browser instance.

### 8.3. Readiness

Instance не считается готовым только по наличию PID. Минимальная readiness:

- browser process жив;
- CDP отвечает и относится к ожидаемому instance/profile;
- X display существует;
- stream target принимает соединение;
- persistent profile directory доступна на запись runtime user.

## 9. Profile lease

### 9.1. Инвариант

У одного `profileId` может быть не более одного активного владельца browser session.

Owner types MVP:

- `manual`;
- `automation`.

Owner identity:

- manual: authenticated session/user operation;
- automation: `runId` и при необходимости `runTaskId`.

### 9.2. Получение lease

Lease получается атомарно в DB transaction до запуска runtime.

Lease содержит минимум:

- `profileId`;
- `ownerType`;
- `ownerId`;
- `browserInstanceId` после создания instance;
- `state`;
- `acquiredAt`;
- `heartbeatAt`;
- `expiresAt` либо эквивалентную recovery metadata.

### 9.3. Конфликты

- Manual start занятого профиля получает `409 PROFILE_BUSY`.
- Automation task по умолчанию переходит в `waiting_lease` и остаётся в очереди.
- Automation не перехватывает manual lease.
- Manual start не прерывает automation lease.
- Retry одной task не должен создавать второй lease.

Дополнительные policies `skip` или `fail` MAY быть добавлены позже, но default MVP — ожидание с timeout.

### 9.4. Освобождение и reconciliation

Lease освобождается после завершения scoped cleanup.

После server restart reconciler:

1. читает незавершённые leases и instances;
2. проверяет фактические process identities;
3. восстанавливает управляемый instance либо завершает orphan;
4. помечает прерванные tasks согласно recovery policy;
5. освобождает только доказанно stale lease.

Возраст записи или существование PID сами по себе недостаточны.

## 10. Profiles

### 10.1. Основные возможности

Пользователь может:

- создать, просмотреть, изменить и удалить профиль;
- клонировать профиль без browser state, если функция включена отдельной задачей;
- назначить proxy;
- назначить extensions;
- импортировать/export cookies;
- настроить fingerprint, timezone, locale, screen и hardware values;
- добавить tags и notes;
- запустить/остановить browser session;
- видеть derived runtime status.

### 10.2. Идентичность и пути

- `profileId` — UUID и не меняется.
- Display name не используется как filesystem key.
- Все profile paths формируются server-side.
- Rename не перемещает persistent directory.
- Удаление profile metadata и browser data является отдельным явным действием с подтверждением.

### 10.3. Fingerprint

Fingerprint configuration MUST быть воспроизводимой из сохранённого snapshot/seed. Обновление несвязанных полей профиля не должно неявно регенерировать fingerprint.

Runtime применяет настройки до передачи instance пользователю или automation. Неподдерживаемая комбинация должна завершать start понятной ошибкой, а не запускать частично настроенный профиль.

### 10.4. Cookies

- Import валидирует структуру, domain, expiration и допустимый размер.
- Export не логирует cookie values.
- Изменения cookies работающего браузера выполняются через CDP и относятся только к выбранному instance.
- Persistent browser cookie store считается основным runtime state; DB cookie records, если сохраняются, имеют явно определённое назначение и sync policy.

### 10.5. Секреты аккаунтов

Пароли и tokens профиля:

- не возвращаются в list responses;
- возвращаются только через отдельный разрешённый сценарий, если он вообще необходим;
- не попадают в HTML информационных страниц;
- не логируются;
- хранятся зашифрованно до production-доступа извне;
- не включают seed phrases/private keys.

## 11. Proxies

### 11.1. Возможности

Принятый первый slice — owner-scoped CRUD proxy configurations и привязка к
профилям. Поддерживаются только проверенные `http`, `https` и `socks5`.
Проверка доступности выполняется только в составе browser Start; distribution
(фоновая проверка при распределении) реализован WMM-20261013-02, отдельные
check с external IP/timezone/location и bulk-import текстом —
WMM-20261207-03 через CP-slice (`POST /api/v1/proxies/:proxyId/check`,
`POST /api/v1/proxies/import`) поверх internal-адаптера
`/api/internal/proxy-ops` с явной SSRF/outbound threat model (docs/API.md).
Export текстом/JSON реализован WMM-20261214-01 через CP-slice
`GET /api/v1/proxies/export/{text,json}` поверх существующего `listProxies`
(без новых gateway-op и без сетевых вызовов при экспорте). Массовый check
выделенных строк («check selected») реализован WMM-20261215-01 через
CP-slice `POST /api/v1/proxies/check-selected` фан-аутом на существующий
`checkProxy` (server-controlled пул 5 + дедлайн 120с, bound ≤1000 ids,
ответ allowlist + `truncated`). Rotation URL (задание/вызов) — **отложен**
(ToDo.md, «Отложенные архитектурные решения»; неактуально для ближайшего
горизонта).

### 11.2. Безопасность

- Аутентифицированный владелец получает и редактирует свои `username/password`
  только через owner-scoped proxy API; другая session/runtime никогда не
  получает чужую запись. Поля не сохраняются в browser storage.
- Полный proxy URL и credentials не логируются и не попадают в audit, ошибки,
  URL, events или evidence.
- Для запуска браузера WMM-20260926-02 разрешает ровно приватный, никогда не
  логируемый argv CloakBrowser:
  `--proxy-server=<type>://<user>:<pass>@<host>:<port>`; без пары —
  `--proxy-server=<type>://<host>:<port>`. Это исключение не распространяется
  на другие secrets или публичные интерфейсы.
- Standalone check/import (WMM-20261207-03) работают только по фиксированным
  outbound-целям (сохранённый `host:port` прокси + `api.ipify.org` для check,
  `ip-api.com` для timezone, без сети для import); rotation — только по уже
  заполненному `proxy_rotation_url` с SSRF-guard (приватные адреса, ≤5
  редиректов, 10 МБ, 10с), задать поле через API нельзя. Будущие redirects,
  DNS resolution и proxy behavior не должны позволять обход allow/deny policy.

### 11.3. Runtime

Proxy snapshot фиксируется на время start. Изменение proxy у профиля не меняет уже активный instance автоматически; UI сообщает, что требуется restart.

## 12. Extensions

### 12.1. Управление

Система поддерживает:

- установку проверенного unpacked/архивного extension package;
- чтение manifest metadata;
- включение/выключение;
- назначение профилям;
- удаление только при отсутствии небезопасного активного использования;
- проверку целостности и версии.

### 12.2. Isolation

- Исходный extension package хранится отдельно от profile state.
- Runtime использует server-resolved allowlisted paths.
- Extension state хранится внутри persistent profile directory.
- Путь из manifest или архива не может выйти из extension root.
- Zip slip и symlink escape блокируются.
- Повреждённый extension не должен ломать запуск остальных без явной policy.

### 12.3. Wallet extensions

MultiManager Server MAY запускать wallet extension UI, но:

- не хранит seed phrase/private key;
- не импортирует реальные секреты в tests;
- не логирует unlock password;
- не предоставляет automation process секреты без отдельного явно разрешённого contract.

## 13. Интерактивный stream

### 13.1. MVP transport

MVP использует noVNC поверх WebSocket. WebRTC не требуется.

### 13.2. Доступ

Пользователь:

1. запрашивает stream для активного browser instance;
2. проходит обычную auth/authorization;
3. получает короткоживущий одноразовый или ограниченный stream ticket;
4. подключается через HTTPS/WSS gateway;
5. не получает internal VNC/CDP address.

Ticket MUST:

- иметь короткий TTL;
- быть связан с user/session и instance;
- быть непригодным для другого профиля;
- не храниться в browser history дольше необходимого;
- инвалидироваться после истечения или остановки instance.

### 13.3. Ограничения MVP

- Ручной clipboard через noVNC panel допустим для MVP.
- Ограничение clipboard должно быть явно показано пользователю.
- Видео/high-FPS UX не является целью noVNC MVP.
- Reconnect клиента не перезапускает browser instance.
- Закрытие вкладки stream не освобождает manual lease автоматически; остановка выполняется отдельной командой или configured idle policy.

### 13.4. Network boundary

- VNC слушает только internal interface/namespace.
- noVNC backend не публикуется напрямую без gateway.
- TLS завершается на reverse proxy/gateway.
- Origin и Host проверяются.
- `--remote-allow-origins=*` допустим только внутри изолированного spike/dev runtime; production SHOULD использовать ограниченный origin либо дополнительную internal boundary.

## 14. Projects и automation contract

### 14.1. Trust model

MVP выполняет только доверенные automation projects, заранее размещённые оператором в `/automation`. Загрузка произвольного кода пользователем не поддерживается.

### 14.2. Регистрация проекта

Проект имеет:

- устойчивый `projectId` или безопасный key;
- display name;
- enabled flag;
- server-resolved directory;
- entrypoint;
- configuration schema/defaults;
- timeout;
- допустимые runtime requirements.

Client не передаёт произвольный executable или absolute path.

### 14.3. Process boundary

Core server не импортирует stAuto0 или другой automation project как внутреннюю библиотеку. Executor запускает отдельный process.

Automation получает строго необходимый launch context:

- `runId`;
- `runTaskId`;
- `profileId`;
- internal CDP endpoint;
- validated project/profile configuration;
- callback или event contract;
- путь к выделенному log/output directory.

Secrets и CDP endpoint не должны попадать в process list. Контекст SHOULD передаваться через защищённый временный file descriptor/file с permissions `0600` либо эквивалентный IPC. Временный файл удаляется в `finally`.

### 14.4. Filesystem

- project source — read-only;
- run output/logs — отдельный write root;
- profile directory недоступна напрямую, если automation достаточно CDP;
- working directory не позволяет изменить source;
- environment очищается от лишних server secrets.

## 15. Runs, Tasks и Executor

### 15.1. Domain model

```text
Project x Profiles
  -> Run
      -> one RunTask per Project/Profile execution unit
```

Run snapshot фиксирует выбранные проекты, профили, configuration и concurrency на момент создания. Последующее изменение project/profile settings не должно незаметно менять уже созданный Run.

### 15.2. Run states

- `draft` или `template`, если сохраняются шаблоны;
- `queued`;
- `running`;
- `completed`;
- `partial`;
- `failed`;
- `cancelling`;
- `cancelled`.

### 15.3. RunTask states

- `queued`;
- `waiting_lease`;
- `starting_browser`;
- `running`;
- `succeeded`;
- `failed`;
- `timed_out`;
- `cancelling`;
- `cancelled`;
- `skipped`, если такая policy явно выбрана.

Переходы должны быть централизованы и валидироваться. Произвольная запись status из routers запрещена.

### 15.4. Concurrency

Executor применяет:

- global automation concurrency limit;
- per-run concurrency limit;
- один active task на profile через lease;
- optional resource admission limit.

Эффективный лимит не превышает минимальный применимый предел. Manual browser sessions учитываются в browser resource limits, но не обязательно в automation process concurrency.

### 15.5. Browser ownership

Для MVP automation task получает собственный `automation` lease и browser instance. Она не подключается к существующей manual session.

После task:

- automation process завершается;
- browser закрывается согласно run policy;
- runtime cleanup выполняется;
- lease освобождается;
- persistent profile сохраняется.

Reuse browser между несколькими tasks не входит в MVP без отдельного решения.

### 15.6. Cancellation и timeout

- Cancellation является idempotent.
- Queued tasks отменяются без запуска.
- Running task сначала получает graceful signal.
- После configurable grace period process group завершается принудительно.
- Browser cleanup выполняется даже при ошибке automation.
- Late callback от завершённой/отменённой task не меняет финальный status.
- Timeout имеет отдельный status/error code и виден в UI.

### 15.7. Logs

Для каждой task создаётся отдельный log stream/file. Логи включают timestamps, run/task/profile IDs, stages и exit code, но не credentials, cookies, CDP URL или полный environment.

## 16. Scheduler

### 16.1. Возможности

Пользователь может:

- создать schedule из run template;
- выбрать timezone;
- настроить время и дни/выражение поддерживаемого формата;
- включить/выключить schedule;
- задать concurrency и lease wait timeout;
- выбрать missed-run policy;
- видеть следующую попытку и историю occurrences;
- запустить или отменить occurrence вручную.

### 16.2. Time

- DB хранит timestamps в UTC.
- Schedule хранит IANA timezone.
- UI показывает время в выбранной timezone.
- DST ambiguity/nonexistent time обрабатывается детерминированно и документируется.
- Изменение timezone влияет только на будущие occurrences.

### 16.3. Missed-run policy

MVP поддерживает минимум:

- `skip` — пропустить пропущенные occurrences;
- `run_once` — создать одну компенсирующую попытку после восстановления.

Создание всех исторических пропусков без limit запрещено.

### 16.4. Idempotency

Для `scheduleId + plannedStartAt` существует уникальность. Повторный scheduler tick или restart не создаёт duplicate Run.

### 16.5. Retry

Retry допускается только для классифицированных transient errors, имеет максимальное число попыток и backoff. Configuration/auth/validation errors не повторяются бесконечно.

### 16.6. Host-arbiter dispatch (обязательная модель)

Рантайм не принимает решение о старте сам. Scheduler tick в user runtime вычисляет
due occurrences и offer-ит хосту только идентификаторы (`runId/profileId/taskIds`,
без секретов/CDP/путей). Host-арбитр в control plane хранит FIFO offers, гранты и
heartbeat в своей SQLite и выдаёт грант только при одновременном выполнении:

- свободные глобальные слоты (`active_grants < max_concurrent_runtimes`, задаётся
  админом, default 2);
- per-user лимиты (`manual_limit` для ручных runs, `scheduled_limit` для scheduled,
  задаются админом при создании/правке юзера, default оба = 1);
- открытый load-gate хоста (новые гранты paused при перегрузе, текущие не убиваются).

Единица отработки — аккаунт (`profileId`) и все его tasks из Run. Раздача грантов —
строгий round-robin по runtime-докерам независимо от числа акков. Пока задачи рана
не выполнены, а гранта нет — раннер спит 30с и переопрашивает. Heartbeat раннера
(`idle|waiting|running` — всё = alive) каждые 30с; hold гранта 900с (долгие задачи
не убиваются раньше); reclaim только по `released|cancelled|hold_until` или stale
heartbeat свыше hold-окна. Ручные runs тоже требуют грант (`manual_limit`).

### 16.7. Scheduler UI

Scheduler CRUD UI — отдельный срез после API/dispatch; API-срез без UI целостен.

## 17. Authentication и access model

### 17.1. MVP tenancy

MVP обслуживает несколько пользователей в одной installation, причём каждый
пользователь имеет отдельный runtime-контейнер и отдельное persistent state.
Это изоляция runtime/data внутри одной installation, а не обещание полного
SaaS tenancy, billing или multi-host HA. Минимальные роли и модель управления
пользователями уточняются отдельной задачей, но authorization MUST всегда
связывать request с `userId` и запрещать cross-user access.

### 17.2. Web authentication

Production web deployment MUST использовать:

- HTTPS;
- login;
- server-side session либо подписанную session scheme;
- `HttpOnly`, `Secure`, `SameSite` cookies;
- CSRF protection для state-changing requests;
- rate limit login и чувствительных операций;
- session expiration и logout invalidation.

Пароль хранится только как password hash с актуальным memory-hard KDF. Bootstrap credential передаётся через secret/configuration, не в image и не в Git.

### 17.3. API tokens

Отдельные API tokens MAY поддерживаться для доверенных интеграций:

- токен имеет scope и имя;
- в DB хранится hash, а plaintext показывается только при создании;
- token rotation/revocation действует немедленно;
- токен не передаётся в query string;
- WebSocket не использует постоянный bearer token в URL.

### 17.4. Authorization

Каждая операция проверяет доступ к запрашиваемому profile, run, task, project,
schedule и stream. Control plane не должен полагаться на скрытие UI, client-side
user ID или container ID; принадлежность runtime определяется сервером по
аутентифицированному `userId`.

## 18. HTTP API

### 18.1. Общие требования

Целевой API version prefix: `/api/v1`.

Все ответы JSON, кроме stream/static assets и export downloads.

Успешный mutation response SHOULD содержать актуальный resource DTO. Ошибка:

```json
{
  "error": {
    "code": "PROFILE_BUSY",
    "message": "Профиль уже используется",
    "details": {}
  },
  "requestId": "..."
}
```

Правила:

- стабильный machine-readable `code`;
- локализованный текст формирует UI, server message остаётся диагностическим;
- validation errors указывают поля;
- secrets не включаются в `details`;
- каждый request имеет correlation/request ID;
- pagination обязательна для потенциально растущих collections;
- timestamps — ISO 8601 UTC;
- destructive действия требуют явного endpoint и UI confirmation.

### 18.2. Целевые resource groups

- `/auth` — login, logout, current session;
- `/profiles` — CRUD и profile configuration;
- `/profiles/:id/browser` — start, stop, status;
- `/browser-instances/:id/stream-ticket` — авторизованный stream access;
- `/proxies` — CRUD, check, rotation;
- `/extensions` — install, list, assign, enable, delete;
- `/profiles/:id/cookies` — import/export/clear;
- `/projects` — registered trusted projects;
- `/runs` — create, list, start, cancel, retry (list реализован:
  WMM-20261212-01, `GET /api/v1/runs?limit=&offset=`);
- `/runs/:id/tasks` — task state/log metadata;
- `/schedules` — CRUD и occurrences;
- `/logs` — ограниченный просмотр разрешённых logs;
- `/health/live` — process liveness;
- `/health/ready` — DB/runtime readiness.

Точные request/response DTO фиксируются в `docs/API.md` в задаче реализации соответствующего vertical slice.

### 18.3. Idempotency и concurrency control

- Stop/cancel/delete responses должны быть детерминированны при повторе.
- Создание Run из schedule защищено DB unique constraint.
- Для опасных повторяемых create operations MAY использоваться `Idempotency-Key`.
- Update SHOULD использовать `updatedAt`/revision либо иной optimistic concurrency mechanism там, где возможна потеря параллельных изменений.

### 18.4. Compatibility

Старый unversioned desktop API не является обязательным публичным контрактом. Временный compatibility adapter допускается только в отдельной задаче с датой удаления.

## 19. WebSocket events

### 19.1. Подключение

- используется WSS в production;
- auth выполняется безопасным session/cookie или короткоживущим ticket, не постоянным token в URL;
- server проверяет Origin;
- client поддерживает reconnect с backoff;
- после reconnect client заново загружает REST snapshot.

### 19.2. Event envelope

```json
{
  "eventId": "...",
  "type": "browser.instance.updated",
  "occurredAt": "2026-09-09T00:00:00.000Z",
  "resourceId": "...",
  "revision": 12,
  "payload": {}
}
```

Минимальные event families:

- profile updated/deleted;
- browser instance state;
- lease state;
- run state;
- task state/progress;
- schedule/occurrence state;
- system capacity warning.

Events не содержат credentials, cookie values, CDP endpoints или unrestricted log chunks.

### 19.3. Ordering

Revision или updatedAt позволяет клиенту игнорировать stale events. WebSocket delivery не считается exactly-once; UI обязан восстанавливать состояние через REST.

## 20. Database

### 20.1. Общие требования

- SQLite + WAL + foreign keys;
- один writer deployment;
- transactions для lease, state transitions и schedule dispatch;
- UTC timestamps;
- indexes для частых filters/status/foreign keys;
- migration version table;
- backup перед destructive migration;
- `PRAGMA integrity_check` и `foreign_key_check` после migration;
- rollback или документированная restore procedure.

### 20.2. Целевые сущности

Минимально:

- `profiles`;
- `proxies`;
- `extensions`;
- связь profile/extensions;
- `projects`;
- project/profile configuration;
- `runs`;
- `run_tasks`;
- `schedules`;
- schedule occurrences;
- `browser_instances`;
- `profile_leases`;
- authentication sessions/users либо эквивалент;
- scoped API tokens, если поддерживаются;
- `system_config`;
- audit/security events, если они не реализованы отдельным append-only log.

### 20.3. Разделение profile и instance

`profiles` хранит устойчивую конфигурацию. В ней не должны быть источником истины:

- PID;
- X display;
- CDP port;
- VNC port;
- текущий process handle.

Эти поля относятся к `browser_instances` или runtime registry.

### 20.4. Secrets

До внешнего production-доступа чувствительные значения в DB MUST шифроваться
authenticated encryption, кроме принятой в §11 proxy-пары `username/password`
в isolated per-user runtime SQLite. Для остальных секретов master key:

- передаётся через secret manager/file permission boundary;
- не хранится в SQLite;
- не попадает в backup;
- имеет documented rotation procedure.

Password hashes не шифруются обратимо.

### 20.5. Legacy data

Новый server repository не обязан автоматически открывать desktop MultiManager DB. Если импорт существующих profiles нужен, он реализуется отдельным one-way migration/import tool с dry run, backup, validation и отчётом.

## 21. Security baseline

### 21.1. Network

- внешний ingress только через HTTPS/WSS reverse proxy;
- API server MAY слушать private container network;
- CDP и VNC никогда не публикуются наружу;
- noVNC backend доступен только gateway;
- health endpoints раскрывают минимум данных;
- debug endpoints выключены в production.

### 21.2. Process/container

- non-root runtime user;
- no privileged mode;
- user runtime, browser и automation processes MUST NOT получать Docker socket,
  Docker credentials или container-management API;
- provisioning capability размещается вне user runtime, ограничивается
  минимальным набором операций и не передаётся через mounts/env/logs;
- sandbox CloakBrowser (Chromium engine) MUST оставаться включённым в user
  runtime. Если Docker default seccomp блокирует необходимые user-namespace
  syscalls, deployment использует versioned custom profile, производный от
  Docker default и расширенный только доказанно необходимыми syscall/flag
  rules. `seccomp=unconfined`, `--no-sandbox`,
  `--disable-namespace-sandbox` и `--disable-setuid-sandbox` запрещены;
- минимальные capabilities;
- read-only root filesystem, если совместимо;
- writable mounts только для явно разрешённых roots;
- PID/process group isolation;
- CPU, memory, process и disk limits;
- seccomp/AppArmor/аналог SHOULD применяться в production deployment.

### 21.3. Application

- validation всех inputs;
- output encoding;
- CSRF и Origin checks;
- rate limits;
- защита архивов и paths от traversal/symlink escape;
- SSRF protection proxy/rotation/download functions;
- upload size/type limits;
- dependency audit;
- redaction secrets;
- запрет shell interpolation пользовательских значений;
- child processes запускаются без `shell: true`, если нет отдельно проверенной необходимости.

### 21.4. Browser boundary

CloakBrowser обрабатывает недоверенный web-контент. Server не должен считать
браузер доверенным процессом. Browser compromise не должен автоматически давать
доступ к control plane secrets, provisioning capability, Docker socket,
persistent data другого пользователя, endpoints другого runtime или writable
automation sources. Shared automation catalogue доступен только read-only и не
содержит user secrets.

### 21.5. Audit

Security-relevant события:

- login success/failure;
- logout/session revoke;
- profile start/stop/clean/delete;
- proxy change/check/rotation;
- extension install/delete;
- run start/cancel/retry;
- schedule change;
- token create/revoke;
- backup/restore;
- repeated runtime failure.

Audit event содержит actor, action, resource ID, result, timestamp и request ID без secret payload.

## 22. Graceful shutdown и recovery

### 22.1. Shutdown sequence

При SIGTERM/SIGINT server:

1. переходит в draining;
2. readiness становится false;
3. перестаёт принимать новые starts/runs;
4. останавливает scheduler dispatch;
5. прекращает выдачу новых stream tickets;
6. даёт active automation tasks configurable grace period;
7. отменяет или завершает их принудительно после timeout;
8. штатно останавливает browser instances;
9. завершает stream/Xvfb process groups;
10. flush/close logs и DB;
11. завершает process с корректным exit code.

Повторный signal сокращает grace period и запускает forced cleanup.

### 22.2. Browser crash

- health monitor обнаруживает завершение process;
- instance становится failed;
- stream закрывается с понятной причиной;
- automation task получает controlled failure;
- scoped cleanup не затрагивает другие instances;
- profile data сохраняется;
- lease освобождается после cleanup;
- автоматический restart выполняется только при явной policy и bounded attempts.

### 22.3. Automation crash

- exit code и stderr фиксируются;
- task получает failed;
- browser cleanup выполняется;
- lease освобождается;
- retry решает executor/scheduler policy, а не child process.

### 22.4. Server restart

На старте до приёма новых задач выполняется reconciliation. Незавершённые tasks не должны оставаться бесконечно `running`. Для MVP допустимо пометить их `failed: interrupted_by_restart`, если resume не реализован.

## 23. Observability и logs

### 23.1. Structured logs

Каждая запись SHOULD иметь:

- timestamp;
- level;
- component;
- event/action;
- requestId/correlationId;
- profileId, browserInstanceId, runId или taskId при наличии;
- error code/class;
- безопасное message.

### 23.2. Redaction

Автоматически маскируются:

- passwords;
- bearer/session/API tokens;
- cookies;
- proxy credentials и полный proxy URL;
- wallet secrets;
- CDP WebSocket URL;
- sensitive environment variables.

Redaction проверяется тестами.

### 23.3. Metrics MVP

Минимум:

- active/starting/failed browser instances;
- active manual и automation leases;
- queued/running/completed/failed tasks;
- scheduler lag;
- browser start duration;
- task duration;
- process/container CPU и memory;
- disk usage data/logs;
- runtime crash count;
- stream connections.

Конкретный metrics backend MAY быть отложен; обязательны health state и структурированные measurements, пригодные для диагностики.

Статус (WMM-20261216-01, реализовано): два read-only эндпоинта — runtime
`GET /api/internal/system/stats` (FR1-снимок, per-block try/catch) и CP
`GET /api/v1/system/status` (admin, allowlist-сериализатор, агрегация CP +
runtime через gateway-op `systemStats`). Покрыты 9 из 10 пунктов выше:
scheduler lag — `heartbeat_age_ms` (CP) + `tick_age_ms`/`pending_occurrence_lag_ms`
(runtime KV `scheduler_last_tick_at` + non-terminal occurrences); browser
start duration — additive-колонка `browser_instances.running_at`; runtime
crash count — персистентный KV `runtime_crash_count` (инкремент при входе в
`failed`); stream connections — `activeCount()` CP + `streams.bridge_active`
runtime. **Container-level CPU — явно out-of-scope** (нет stats API в
provisioner'е; `process` — уровень процесса). Прюнинг terminal-строк
`browser_instances` → счётчики/duration описывают текущий срез, не
накопленную историю (зафиксировано в docs/API.md). `/health*`-контракты не
изменялись. Подробности и DTO — docs/API.md, раздел «System status».

### 23.4. Log retention

Retention configurable. Удаление logs:

- не затрагивает active run;
- не выходит из log root;
- фиксирует освобождённый объём;
- не следует symlinks наружу;
- не удаляет persistent profiles.

Статус (WMM-20261216-02, реализовано): configurable retention — KV
`log_retention_days` (1..3650) / `log_retention_max_bytes` (10 МиБ..1 ТиБ),
дефолты = старые константы (30 дней / 1 073 741 824 байт), настройка
переживает рестарт (не env); периодическая очистка — boot + луп 24 ч +
ручной `POST /api/v1/settings/retention/run` (single-flight → 409
`CLEANUP_IN_PROGRESS`); инварианты выше покрыты тестами
(`tests/unit/log-retention.test.js` — пять инвариантов: активные
исключения из БД, containment + symlink, `freed_bytes` = сумме stat до
rm, `core.log*`/`profiles/` нетронуты, возрастной отсеч + size-cap +
KV-стамп). Кандидаты — каталоги в `logs/runs/` + `profile_*.log`.
Подробности и DTO — docs/API.md, раздел «Log retention».

## 24. Backup и восстановление

### 24.1. Что резервируется

- SQLite consistent backup;
- server configuration, необходимая для восстановления;
- profile data согласно выбранной backup policy;
- extension packages/metadata;
- encryption-key procedure отдельно от самих backups.

Logs MAY исключаться либо иметь отдельную policy.

### 24.2. Требования

- Backup не создаётся простым копированием live WAL DB без корректного SQLite backup/checkpoint mechanism.
- Backup получает timestamp/version metadata.
- Проверяется integrity.
- Rolling retention configurable.
- Restore выполняется при остановленном writer.
- Restore procedure проверяется тестом до production.
- Ошибка backup не повреждает рабочую DB, но отображается в health/alerts.

## 25. Web UI

### 25.1. Общие требования

- responsive web SPA для актуальных Chrome/Firefox;
- отсутствие Electron dependencies;
- единый API client;
- WebSocket reconnect;
- loading, empty, error и stale-state handling;
- подтверждение destructive действий;
- i18n минимум для поддерживаемых языков, выбранных продуктом;
- секреты скрыты по умолчанию и не кэшируются в browser storage.

### 25.2. Login

- login form;
- понятная ошибка без раскрытия существования account;
- session expiration handling;
- logout;
- redirect к исходному route после успешного login, если безопасно.

### 25.3. Profiles

- таблица/список с search, tags, proxy и runtime status;
- create/edit;
- start/stop;
- открыть stream;
- назначить proxy/extensions;
- cookie import/export;
- fingerprint configuration;
- запрет опасного delete/clean активного профиля;
- realtime status.

### 25.4. Interactive browser

- отдельная route/view для instance;
- состояние подключения;
- reconnect;
- manual clipboard panel;
- stop control;
- сообщение о завершении/ошибке instance;
- отсутствие CDP/VNC details.

### 25.5. Proxies

- owner-scoped CRUD и назначение профилям;
- edit form получает сохранённые `username/password` владельца: password
  скрыт контролом по умолчанию, но пользователь может его посмотреть, изменить
  или явно очистить;
- restart-required notice при смене proxy у уже запущенного профиля;
- standalone check result, last-checked time, latency/external IP и rotation
  action намеренно отсутствуют до отдельной задачи.

### 25.6. Extensions

- list/metadata/version/status;
- install;
- assign to profiles;
- enable/disable;
- delete confirmation;
- отображение invalid/corrupted package.

### 25.7. Automation

- Projects;
- matrix/list выбора profiles;
- create Run;
- concurrency;
- Runs list/details (реализовано, WMM-20261212-01);
- Task status;
- cancel/retry;
- live logs с bounded chunks;
- history и pagination (реализовано: server-side страница
  `GET /api/v1/runs?limit=&offset=` → `{runs, total}`, WMM-20261212-01).

### 25.8. Scheduler

- schedule CRUD;
- timezone;
- next occurrence;
- missed policy;
- enable/disable;
- occurrence history;
- manual execute/dismiss, если поддерживается contract.

### 25.9. System

- health summary;
- resource/capacity warning;
- version/build information без секретных environment details;
- settings, разрешённые к изменению через UI.

Встроенный произвольный terminal в web UI не входит в MVP.

Статус (WMM-20261216-01, реализовано): Settings → секция **System status**
(admin-only, без авто-поллинга, кнопка Refresh) показывает version,
runtime status, crash count, dispatch slots/heartbeat, CP-процесс/диск и
блок runtime-метрик; `degraded` → warning. Источник —
`GET /api/v1/system/status` (см. TS §23.3); store `system-status.js`,
i18n en/ru/zh.

## 26. Configuration

### 26.1. Категории

Deployment configuration:

- listen address/port;
- public base URL;
- trusted proxy settings;
- data/log/automation roots;
- CloakBrowser executable;
- runtime limits;
- TLS/reverse-proxy mode;
- session/encryption secrets;
- log level.

Mutable application configuration:

- global concurrency;
- browser start/stop timeouts;
- task timeout/grace period;
- retention;
- scheduler defaults;
- optional idle policy.

### 26.2. Приоритет и validation

Явно документируется приоритет file/env/DB/default. Invalid critical configuration блокирует readiness и выдаёт безопасную диагностическую ошибку. Secrets не печатаются в effective-config output.

### 26.3. Development mode

Dev mode MAY ослаблять TLS или использовать local ports, но:

- включается явно;
- выводит предупреждение;
- не используется автоматически из-за `NODE_ENV` ambiguity;
- не разрешает production deployment с default credentials.

## 27. Нефункциональные требования

### 27.1. Надёжность

- Один browser crash не останавливает server и другие browser instances.
- Один automation crash не ломает очередь.
- Все process operations имеют timeout.
- Start/stop/cancel повторяемы без duplicate processes.
- Restart не уничтожает persistent data.
- DB integrity проверяема.

### 27.2. Производительность

- API list endpoints используют pagination и не читают целые logs/profile directories.
- Event loop не блокируется длительными filesystem/process/DB operations.
- Log streaming имеет backpressure и bounded buffer.
- Resource admission предотвращает запуск сверх configured limit.
- Capacity target определяется нагрузочным тестом; число 15–20 browsers не является требованием.

### 27.3. Масштабируемость архитектуры

Domain model и external API не должны предполагать:

- один X display;
- фиксированные ports;
- PID как global identity;
- automation process в том же OS namespace;
- публичный CDP;
- общие writable data/log mounts для разных пользователей;
- SQLite при future multi-worker control plane.

MVP не обязан реализовывать remote workers или container-per-browser.

До расширения deployment на несколько host, remote workers или autoscaling MUST
быть проработано общее управление нагрузкой по §32.1. Локальный concurrency
limit одного user runtime не считается общим лимитом системы.

### 27.4. Совместимость

- server runtime — Linux only;
- web client — текущие стабильные Chrome/Chromium и Firefox;
- CloakBrowser version pin фиксируется deployment configuration/build;
- обновление browser version требует smoke/regression tests;
- desktop API compatibility не гарантируется.

### 27.5. Поддерживаемость

- modules имеют явные responsibilities;
- routers не содержат process orchestration;
- state transitions централизованы;
- error codes документированы;
- critical recovery/security behavior покрыто тестами;
- generated/runtime files отделены от source.

## 28. Тестовая стратегия

### 28.1. Unit

- validation;
- state transitions;
- lease conflicts;
- scheduler time/DST/missed policy;
- path normalization;
- redaction;
- runtime allocation;
- error mapping;
- concurrency calculation.

### 28.2. DB integration

- clean schema;
- upgrade с каждой поддерживаемой server schema;
- unique active lease;
- schedule idempotency;
- concurrent acquisition;
- cascades;
- backup/integrity/restore;
- failure rollback.

### 28.3. API integration

- auth/session/CSRF;
- Profiles/Proxies/Extensions;
- browser start/stop/status;
- conflict/error responses;
- Run lifecycle;
- Scheduler;
- pagination;
- WebSocket snapshot/reconnect behavior.

### 28.4. Runtime integration

На Linux:

- CloakBrowser start/readiness/stop;
- partial start cleanup;
- two-instance isolation;
- persistent state after recreate;
- proxy;
- extensions;
- stream;
- simultaneous CDP + noVNC;
- browser crash;
- stale lock;
- SIGTERM;
- port/display conflict;
- resource limit failure.

### 28.5. Security

- unauthenticated/unauthorized API;
- expired/reused stream ticket;
- CDP/VNC external exposure;
- path traversal/symlink/zip slip;
- SSRF;
- command injection;
- secret redaction;
- cross-profile and cross-run access;
- malicious archive;
- rate limits.

### 28.6. End-to-end MVP

Минимальный сценарий:

1. login;
2. создать proxy и профиль;
3. назначить extension;
4. запустить профиль;
5. открыть stream и выполнить ручное действие;
6. остановить и запустить без потери состояния;
7. зарегистрировать/выбрать trusted project;
8. создать Run минимум на двух профилях;
9. выполнить с concurrency;
10. увидеть live statuses и logs;
11. создать schedule и получить один idempotent occurrence;
12. перезапустить server и проверить recovery.

## 29. Переход от исходного desktop-кода

### 29.1. Удалить

- Electron main/preload;
- desktop packaging;
- Windows/macOS platform branches;
- native input hooks и bindings;
- Multi-Control;
- window arranger;
- physical window tracking/focus;
- tray/single-instance desktop lifecycle;
- embedded terminal;
- desktop-only API routes;
- desktop-only tests и dependencies;
- устаревшую desktop documentation.

### 29.2. Сохранить после проверки

- backend validation и error helpers;
- profile/proxy/cookie/fingerprint/extensions logic;
- SQLite query patterns;
- scheduler и executor domain behavior;
- logging/redaction;
- Vue domain components/stores;
- релевантные tests.

### 29.3. Сначала отделить, затем удалить

Browser lifecycle в исходнике смешивает HTTP, platform process control, CDP, proxy, extensions, cookies и autologin. Перед массовым удалением необходимо определить server-facing application contract и runtime boundary, чтобы не потерять сохраняемое поведение.

### 29.4. Документация перехода

После каждой реализованной фазы:

- `README.md` описывает только реально работающий server product;
- `docs/API.md` не содержит удалённых routes;
- `docs/DATABASE.md` соответствует schema;
- `docs/DEPLOY.md` не содержит Electron/Windows builds;
- translations либо обновлены, либо явно удалены из поддерживаемых;
- `CHANGELOG.md` фиксирует завершённое изменение.

## 30. Критерии готовности MVP

MVP считается готовым, если выполнены все условия:

1. Пользователь входит через HTTPS-защищённый web login.
2. Неаутентифицированный пользователь не получает profiles, streams, logs или runtime data.
3. Пользователь создаёт profile, proxy и extension assignment.
4. CloakBrowser запускается через `BrowserRuntime`, а не напрямую из HTTP router.
5. Два профиля работают одновременно и изолированно.
6. У каждого instance отдельные profile directory, display, CDP и stream target.
7. CDP и VNC недоступны извне deployment boundary.
8. Stream открывается через авторизованный short-lived access mechanism.
9. Browser state сохраняется после stop/start и runtime recreation.
10. Manual и automation запуск используют один profile lease.
11. Занятый профиль нельзя перехватить.
12. Trusted automation project запускается минимум на двух профилях.
13. Global и per-run concurrency соблюдаются.
14. Cancellation и timeout освобождают processes и leases.
15. Statuses и logs доступны в realtime и после reconnect.
16. Schedule создаёт Run idempotently.
17. Server restart корректно обрабатывает stale instances/tasks/leases.
18. SIGTERM выполняет bounded graceful shutdown.
19. SQLite backup и restore проверены.
20. Secrets отсутствуют в logs, URLs, argv и API list responses.
21. Persistent data остаётся вне disposable runtime.
22. Unit, integration, runtime и E2E checks согласованного MVP проходят.
23. Документация соответствует фактической реализации.

## 31. Архитектурные инварианты

1. MultiManager Server — самостоятельный продукт, а desktop MultiManager — только исходная база.
2. Browser lifecycle доступен application/domain слоям только через `BrowserRuntime`.
3. Profile и browser instance — разные сущности.
4. Manual и automation используют один lease mechanism.
5. Один profile — максимум один active lease.
6. Persistent state не принадлежит disposable runtime.
7. Каждый active profile имеет изолированные directory, display и endpoints.
8. CDP никогда не является пользовательским API.
9. VNC никогда не публикуется напрямую.
10. Stream проходит через auth gateway.
11. Automation source read-only и считается доверенным только в MVP.
12. Logs/output отделены от source и profiles.
13. PID не является устойчивой идентичностью.
14. Cleanup всегда scoped по instance/profile и не использует global kill.
15. Scheduler создаёт обычные Runs и не имеет отдельного execution path.
16. SQLite используется только при одном writer deployment.
17. API не раскрывает secrets и internal runtime details.
18. Desktop compatibility не оправдывает сохранение desktop-кода.
19. Любое ослабление безопасности явно ограничено dev/spike средой.
20. Future infrastructure не реализуется без доказанной необходимости.

## 32. Отложенные решения

Следующие вопросы не блокируют первый server vertical slice и решаются отдельными задачами:

- container-per-browser или shared worker;
- remote worker protocol;
- PostgreSQL/control-plane DB;
- multi-host control plane и HA;
- billing и quotas;
- WebRTC вместо noVNC;
- автоматический clipboard sync;
- browser reuse между automation tasks;
- загрузка недоверенных automation projects;
- autoscaling;
- HA;
- object storage для backups/logs;
- гарантированная browser density на конкретном hardware;
- импорт данных из desktop MultiManager.

До отдельного решения девелопер не должен выбирать один из этих вариантов как необратимую архитектуру.

### 32.1. Обязательная проработка: внешний оркестратор задач и общее ограничение нагрузки

**Статус:** один host с несколькими user runtime containers входит в MVP.
Распределённый внешний оркестратор для multi-host deployment требует отдельного
подробного обсуждения и не входит автоматически в MVP.

**Проблема:** если пользователи одновременно запустят задачи в нескольких Docker-контейнерах, независимые локальные очереди и concurrency limits могут суммарно перегрузить общие ресурсы. Система должна иметь согласованный механизм допуска задач к выполнению с учётом общей доступной мощности.

Предварительное направление — внешний оркестратор задач. При обсуждении требуется выбрать модель: контейнеры передают задачи во внешнюю очередь/оркестратор, выполняют задачи по команде извне либо используют согласованную комбинацию этих подходов. Ни один из вариантов пока не утверждён. Единица управления (Run, RunTask или другая), границы контейнеров и размещение оркестратора также требуют решения.

**Обязательная точка возврата:** до перехода на несколько host, remote workers
или внешний оркестратор архитектор MUST вынести этот пункт на отдельное
обсуждение с пользователем. Такой переход не считается готовым к реализации,
пока решение не согласовано и не отражено в ТЗ и отдельной задаче. Пункт нельзя
закрыть наличием только локальных лимитов executor из §15.4.

При проработке MUST определить:

- какие запуски проходят через оркестратор: ручные Runs, scheduled Runs, retries и manual browser sessions, потребляющие те же ресурсы;
- общий бюджет ресурсов, правила допуска, очередь, backpressure и распределение мощности между пользователями/контейнерами;
- ответственность оркестратора и локального executor, связь с profile lease и локальными resource limits;
- поведение при недоступности оркестратора, потере связи, restart и повторной доставке команд, включая защиту от дублирования выполнения;
- контракты передачи задач, статусов, отмены и timeout, а также аутентификацию участников;
- проверку одновременных запусков из нескольких контейнеров, подтверждающую соблюдение общего лимита и отсутствие неконтролируемого запуска при сбоях.

Результат обсуждения — согласованное архитектурное решение, уточнение границ MVP/Future и отдельный выполнимый `TASK.md`. Выбор технологии очереди, remote worker protocol, container topology или переход на PostgreSQL этим пунктом не предрешается.

## 33. Границы документации

- Этот документ содержит целевые требования и устойчивые архитектурные решения.
- `TASK.md` содержит подробный план только одной текущей согласованной задачи.
- `README.md` описывает только реализованный продукт.
- `docs/API.md`, `docs/DATABASE.md` и `docs/DEPLOY.md` описывают реализованные contracts.
- `ToDo.md` содержит будущие идеи.
- `CHANGELOG.md` содержит завершённые изменения.
- `docs/history/phase0/SPIKE_RESULT.md` и `docs/history/phase0/SPIKE_RESULT_PHASE0B.md` сохраняют исторические экспериментальные результаты.

При конфликте целевого решения с фактической реализацией задача разработки должна явно описать переход, compatibility, migration и проверку. Расхождение нельзя скрывать изменением одного документа.
