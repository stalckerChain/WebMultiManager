# MultiManager Server --- концепция и предварительное ТЗ

> Статус: предварительное ТЗ / архитектурный документ до постановки
> основной задачи на разработку.\
> Источник: отдельный форк MultiManager. После первичной очистки проект
> развивается самостоятельно; перенос отдельных исправлений и улучшений
> из MultiManager выполняется осознанно через PR/cherry-pick, а не
> постоянной синхронизацией форка.

## 1. Цель проекта

Создать серверную Linux-only версию MultiManager для удалённого
управления антидетект-браузерами и автоматизацией через веб-интерфейс.

Проект использует зрелые части MultiManager как стартовую базу, но не
является его серверным режимом и после форка развивается как
самостоятельный продукт.

Основная модель использования:

1.  Пользователь открывает веб-интерфейс.
2.  Создаёт и настраивает профили, прокси, расширения и проекты.
3.  Запускает один или несколько браузерных профилей.
4.  При необходимости получает интерактивный доступ к конкретному
    браузеру через веб.
5.  Запускает внешние automation-проекты на выбранных профилях с
    заданным количеством параллельных потоков и расписанием.
6.  Сервер продолжает выполнять задания независимо от открытого
    веб-интерфейса пользователя.

## 2. Что принципиально отличается от desktop MultiManager

В серверной версии отсутствуют:

-   Electron и desktop GUI;
-   Windows/macOS support --- серверная платформа только Linux;
-   Multi-Control;
-   синхронное ручное управление несколькими браузерами;
-   захват системной клавиатуры/мыши;
-   нативные desktop hooks;
-   window arranger и управление физическими окнами рабочего стола;
-   desktop-specific логика, не нужная серверному runtime.

При этом **параллельный запуск нескольких профилей сохраняется**.

Сервер должен поддерживать:

-   несколько одновременно работающих браузеров;
-   запуск automation-проектов на нескольких профилях;
-   configurable concurrency / количество потоков;
-   scheduler;
-   историю запусков;
-   статусы задач в реальном времени.

Иными словами, удаляется именно `master -> slaves` ручная синхронизация,
а не многопрофильная работа.

## 3. Базовая архитектура

``` text
Web UI
   |
   v
Server API / WebSocket
   |
   +---------------- Profile / Proxy / Extension management
   |
   +---------------- Projects / Runs / Scheduler / Executor
   |
   v
BrowserRuntime abstraction
   |
   +---- LocalXvfbRuntime
   |
   +---- DockerRuntime        (возможная реализация)
   |
   +---- RemoteWorkerRuntime  (будущее)
   |
   v
CloakBrowser
   |
   +---- CDP
   |
   +---- Interactive stream (noVNC -> WebRTC)
```

Automation:

``` text
Server
   |
   +---- read-only mounted automation scripts
   |
   +---- Executor / worker
   |       |
   |       +---- stAuto0 / external automation project
   |       |
   |       +---- CDP -> browser
   |
   +---- read-write mounted logs directory
```

## 4. BrowserRuntime --- обязательная архитектурная граница

Серверная логика не должна напрямую зависеть от Xvfb, Docker или
конкретного способа размещения браузера.

Необходимо ввести абстракцию `BrowserRuntime`.

Концептуальный контракт:

``` text
BrowserRuntime
    start(profile, options)
    stop(instance)
    getStatus(instance)
    getCdpEndpoint(instance)
    getStreamEndpoint(instance)
    cleanup(instance)
```

Конкретная реализация первого этапа:

``` text
LocalXvfbRuntime
```

Она запускает CloakBrowser на виртуальном X display.

Архитектура должна позволять в будущем добавить без изменения доменной
модели:

``` text
DockerRuntime
RemoteWorkerRuntime
```

Не требуется заранее реализовывать все runtime. Требуется только не
зашивать Xvfb непосредственно во все уровни backend.

## 5. Модель изоляции

Исходная целевая модель SaaS:

``` text
user -> isolated container/environment
```

При этом решение «один контейнер на пользователя» **не фиксируется как
необратимое архитектурное требование**.

BrowserRuntime должен позволить позднее выбрать оптимальную модель:

-   контейнер на пользователя;
-   контейнер на browser/profile;
-   несколько браузеров в одном worker/container;
-   удалённые browser workers.

Выбор должен зависеть от результатов нагрузочного тестирования,
стоимости RAM/CPU, требований безопасности и удобства orchestration.

## 6. Использование MultiManager как стартовой базы

Создать новый репозиторий через **fork MultiManager**, а не копированием
файлов.

После создания форка:

1.  Создать отдельную рабочую ветку.
2.  Удалить desktop-only подсистемы.
3.  Удалить Electron GUI.
4.  Удалить Multi-Control, OS input и window arranger.
5.  Удалить связанные API endpoints и тесты.
6.  Удалить кроссплатформенные ветки, не относящиеся к Linux.
7.  Провести dependency cleanup.
8.  Провести dead-code audit.
9.  Обновить документацию под новый проект.
10. Сохранить применимые тесты MultiManager и адаптировать их к
    серверной архитектуре.

После этого проект развивается самостоятельно.

Изменения из основного MultiManager при необходимости переносятся
отдельно через PR/cherry-pick/ручной перенос после проверки
применимости.

## 7. Что сохранить из MultiManager

По возможности переиспользовать зрелую доменную логику:

-   profile management;
-   proxy management;
-   extension management;
-   cookies;
-   fingerprint configuration;
-   browser lifecycle, где он не desktop-specific;
-   REST API;
-   WebSocket events/statuses;
-   database layer;
-   projects;
-   runs;
-   run tasks;
-   executor;
-   scheduler;
-   concurrency limits;
-   history;
-   logging;
-   authentication primitives;
-   human-like typing и другие CDP-only функции, если они не зависят от
    desktop environment;
-   существующие unit/integration/regression tests, которые остаются
    релевантными.

Не переносить код только ради сохранения совместимости с desktop
MultiManager.

## 8. Что удалить

Полностью удалить либо заменить:

``` text
Electron
desktop GUI shell
multi-control
os-input
native desktop hooks
window-arranger
Windows-specific code
macOS-specific code
desktop window management
desktop IPC, если он больше не нужен
desktop-only tests
desktop packaging/build scripts
```

После удаления провести поиск:

-   неиспользуемых dependencies;
-   dead imports;
-   orphaned API routes;
-   desktop assumptions;
-   путей к локальным пользовательским директориям;
-   платформенных веток;
-   устаревшей документации.

## 9. Web UI

Создать новый web frontend.

Предпочтительный стартовый стек:

-   Vue 3;
-   Vite;
-   Pinia;
-   Vue Router;
-   существующий REST API;
-   WebSocket для realtime status updates.

До удаления старого Electron renderer проверить возможность
переиспользования:

-   таблиц;
-   форм;
-   модальных окон;
-   profile/proxy/project components;
-   stores/domain models;
-   utility code.

Electron-specific IPC заменить обычным HTTP/WebSocket client layer.

Не пытаться сохранить старый renderer любой ценой: переиспользовать
только то, что действительно отделено от Electron.

## 10. Browser display и интерактивный доступ

CloakBrowser запускается **не в Chromium headless mode**, а как обычный
браузер на виртуальном Linux display.

Первоначальная реализация:

``` text
CloakBrowser
    |
    v
Xvfb
    |
    v
x11vnc
    |
    v
noVNC
    |
    v
User browser
```

noVNC используется для MVP благодаря простоте реализации.

После подтверждения жизнеспособности продукта рассмотреть переход на
WebRTC для:

-   меньшей latency;
-   лучшего FPS;
-   более эффективного использования bandwidth;
-   лучшего UX.

WebRTC **не входит в обязательный первый этап**.

## 11. Шаг №0 --- технический Spike до основного ТЗ

**Этот этап выполнить до масштабной переделки MultiManager и желательно
до окончательной постановки основной задачи.**

Цель: проверить главное неизвестное проекта --- жизнеспособность
удалённого браузера в серверной среде.

Минимальный эксперимент:

``` text
Docker/Linux
    ->
Xvfb
    ->
CloakBrowser
    ->
x11vnc/noVNC
    ->
Chrome/Firefox на другой машине
```

### Spike должен доказать

1.  CloakBrowser корректно запускается на Xvfb в non-headless режиме.
2.  Страница браузера отображается через noVNC.
3.  Пользователь может нормально:
    -   двигать мышь;
    -   кликать;
    -   печатать;
    -   скроллить;
    -   открывать вкладки;
    -   взаимодействовать с extension popup/window.
4.  Browser extensions работают в такой среде.
5.  Кошелёк-расширение можно открыть и использовать.
6.  CDP endpoint доступен одновременно с интерактивной сессией.
7.  Playwright/stAuto0 может подключиться по CDP.
8.  Browser profile хранится вне эфемерной части runtime.
9.  После:
    -   остановки браузера;
    -   остановки контейнера;
    -   повторного запуска сохраняются cookies, extension state и
        user-data-dir.
10. Прокси работает корректно.
11. Проверить clipboard и базовые keyboard shortcuts.
12. Зафиксировать:

-   RAM одного idle browser;
-   RAM активного browser;
-   CPU idle;
-   CPU при обычном browsing;
-   приблизительный bandwidth noVNC;
-   субъективную latency.

### Критерий успеха Spike

Если браузером можно практически пользоваться через noVNC, extensions
работают, CDP работает одновременно, а persistent profile переживает
restart --- архитектура считается пригодной для MVP.

Если эксперимент проваливается, **не начинать массовый рефакторинг MM**,
пока не выбран другой display/streaming/runtime подход.

## 12. Docker и persistent data

Контейнер не должен владеть единственной копией пользовательских данных.

Минимально разделить mounts:

``` text
/config        read-only configuration
/data          read-write persistent application/profile data
/automation    read-only automation scripts
/logs          read-write automation/application logs
```

Пример:

``` text
automation scripts -> RO
logs               -> RW
profiles/data       -> RW
config              -> RO
```

Automation-код не должен иметь необходимости модифицировать собственную
директорию.

Runtime/container должен считаться disposable:

``` text
container died -> persistent data survived -> new runtime can restore profile
```

## 13. Automation / stAuto0

Automation остаётся внешним слоем.

Не переносить stAuto0 внутрь core server без отдельной архитектурной
причины.

Предпочтительная модель:

``` text
Server Executor
    |
    v
mounted automation project (RO)
    |
    v
stAuto0 / Python process
    |
    v
CDP endpoint
    |
    v
CloakBrowser
```

Логи automation:

``` text
/logs/<run/profile/...>
```

должны писаться в отдельный RW mount.

Скрипты:

``` text
/automation
```

монтируются read-only.

Это защищает automation source от случайного изменения процессом/агентом
и отделяет код от runtime state.

В будущем automation worker может находиться рядом с браузером либо на
отдельном worker node. Контракт server ↔ automation не должен
предполагать, что Python-процесс обязательно находится в том же OS
namespace.

## 14. Projects / Runs / Scheduler

Сохранить модель MultiManager:

``` text
Projects x Profiles -> Run -> Tasks
```

Пользователь должен иметь возможность:

-   подключить внешний automation project;
-   выбрать профили/аккаунты;
-   задать количество параллельных задач;
-   запустить вручную;
-   создать расписание;
-   видеть queued/running/success/failed statuses;
-   видеть историю;
-   читать логи.

Отсутствие Multi-Control никак не должно ограничивать parallel
execution.

## 15. Profile lease / lock

Для каждого профиля должен существовать единый механизм владения активной browser session.

Минимальные типы lease:

```text
manual
automation:<runId>
```

Правила:

1. Одновременно профиль может иметь только одного активного владельца lease.
2. Открытие профиля пользователем через интерактивный Web UI получает `manual` lease.
3. Automation task перед использованием профиля получает `automation:<runId>` lease.
4. Scheduler/executor не должен запускать automation на профиле, который занят `manual` lease.
5. Ручной запуск не должен перехватывать профиль у активной automation task.
6. Освобождение lease происходит при штатном завершении владельца.
7. После crash/restart stale lease должен быть обнаружен и очищен на основании фактического состояния runtime/process.
8. Поведение при занятом профиле должно быть явным: task ожидает, пропускается или завершается контролируемой ошибкой согласно policy executor/scheduler.
9. Lease относится к профилю, а не к конкретному Xvfb/container/process, поэтому смена реализации `BrowserRuntime` не меняет модель владения.

Не создавать отдельные независимые lifecycle для «ручного браузера» и «automation браузера».

## 16. Automation runtime / запуск stAuto0

Для первой версии **не создавать отдельный контейнер или сервис только ради stAuto0**.

Предпочтительная реализация:

```text
Server Executor
    |
    +--> запускает Python process
             |
             +--> automation source: /automation (RO)
             +--> logs:             /logs (RW)
             +--> profileId / runId
             +--> CDP endpoint
             |
             v
           stAuto0
```

Python automation process запускается рядом с browser runtime/worker и получает необходимые runtime-параметры от executor.

При этом связь server ↔ automation должна оставаться процессной/контрактной границей: core server не импортирует stAuto0 как внутреннюю библиотеку и не смешивает его domain logic со своей.

В первой версии отдельная абстракция `AutomationRuntime` **не обязательна**. Код запуска процесса следует изолировать так, чтобы в будущем локальный Python process можно было заменить container/remote worker без переписывания Projects/Runs/Tasks.

## 17. Graceful shutdown

Серверный runtime обязан корректно переживать:

-   SIGTERM;
-   restart container;
-   crash browser;
-   crash automation process;
-   timeout automation;
-   недоступный proxy;
-   потерю streaming process.

Нормальный shutdown:

1.  перестать принимать новые runs;
2.  остановить scheduler dispatch;
3.  дать активным задачам grace period;
4.  после timeout завершить их принудительно;
5.  корректно остановить browser instances;
6.  остановить streaming/Xvfb processes;
7.  flush/close DB;
8.  завершить процесс.

После рестарта система не должна считать умершие browser/process PID
работающими.

## 18. Security baseline

Для MVP предусмотреть:

-   API authentication;
-   отсутствие прямого публичного доступа к CDP;
-   CDP доступен только доверенной внутренней сети/runtime;
-   authentication для noVNC/stream endpoint;
-   separation пользователей;
-   read-only automation mount;
-   read-only config mount;
-   минимальные Linux capabilities контейнера;
-   resource limits;
-   отсутствие Docker socket внутри пользовательского контейнера;
-   sanitization путей к проектам/logs/profile data;
-   секреты не хранятся в образе;
-   browser/automation процессы не должны иметь доступ к данным других
    пользователей.

Перед SaaS отдельно спроектировать tenant isolation и threat model.

## 19. Database

Для первоначальной модели допустимо сохранить SQLite + WAL, особенно при
изоляции данных по пользователю/runtime.

Не переходить на PostgreSQL только потому, что проект стал серверным.

Переход к общей серверной БД рассматривать только если появятся
требования:

-   единая multi-tenant control-plane DB;
-   горизонтальное масштабирование API;
-   несколько workers одновременно изменяют одни сущности;
-   централизованный billing/account management;
-   HA.

Domain data браузерного runtime и SaaS control-plane data не обязательно
должны находиться в одной БД.

## 18. Control plane и browser workers --- направление на будущее

Не обязательно реализовывать в MVP, но не блокировать архитектурой
следующую эволюцию:

``` text
                   +--> Worker A -> browsers
Control Plane -----+--> Worker B -> browsers
                   +--> Worker C -> browsers
```

Control plane отвечает за:

-   users;
-   auth;
-   billing/limits;
-   assignment;
-   global state.

Worker отвечает за:

-   BrowserRuntime;
-   Xvfb;
-   browser processes;
-   streaming;
-   automation execution.

Это позволит позднее добавлять серверы без переписывания browser
management.

## 21. Observability

Для MVP:

-   structured logs;
-   browser start/stop reason;
-   automation start/finish/error;
-   PID/runtime tracking;
-   health endpoint;
-   disk usage;
-   active browser count;
-   active automation count.

Позже:

-   metrics;
-   centralized logging;
-   resource accounting per user;
-   alerts.

## 22. Этапы разработки

### Phase 0 --- Browser Streaming Spike

Выполнить раздел 11.

**Никакой большой переделки MM до получения результата.**

### Phase 1 --- Fork и очистка

-   создать отдельный fork/repository;
-   удалить desktop-only functionality;
-   удалить Electron;
-   удалить Multi-Control;
-   удалить native hooks;
-   удалить window arranger;
-   удалить Windows/macOS branches;
-   очистить dependencies;
-   сохранить релевантные тесты;
-   добиться зелёного test suite после очистки.

### Phase 2 --- BrowserRuntime

-   определить контракт;
-   реализовать `LocalXvfbRuntime`;
-   запуск/stop/status/CDP;
-   lifecycle Xvfb;
-   persistent profile storage;
-   cleanup orphan processes;
-   graceful shutdown.

### Phase 3 --- Minimal Web UI

Минимум:

-   login/auth;
-   Profiles;
-   Proxies;
-   Launch/Stop;
-   browser stream;
-   basic runtime status.

На этом этапе пользователь уже должен иметь возможность полностью
запустить и вручную использовать профиль через web.

### Phase 4 --- Automation

-   Projects;
-   profile selection;
-   Runs;
-   concurrency;
-   mounted RO scripts;
-   RW logs;
-   stAuto0/external runner integration;
-   live status;
-   history.

### Phase 5 --- Scheduler

-   schedules;
-   recovery after restart;
-   missed-run policy;
-   cancellation;
-   retries.

### Phase 6 --- Production hardening

-   tenant isolation;
-   resource limits;
-   health checks;
-   orphan cleanup;
-   security review;
-   load tests;
-   backups;
-   disk quotas;
-   operational metrics.

### Phase 7 --- Streaming optimization

Только если noVNC реально становится bottleneck:

-   WebRTC prototype;
-   latency comparison;
-   bandwidth comparison;
-   CPU comparison;
-   переход при доказанной выгоде.

## 23. Что НЕ входит в MVP

Не делать без доказанной необходимости:

-   Multi-Control;
-   синхронизацию мыши/клавиатуры между профилями;
-   desktop application;
-   Windows/macOS server runtime;
-   Kubernetes;
-   PostgreSQL migration;
-   microservices ради microservices;
-   WebRTC до проверки noVNC;
-   сложный billing;
-   autoscaling;
-   собственный container orchestrator;
-   несколько BrowserRuntime implementations;
-   мобильное приложение.

## 24. Основные технические риски

### 22.1 CloakBrowser + Xvfb

Главный неизвестный. Проверяется Phase 0.

### 22.2 Extensions / wallet UI

Extension popup/window может вести себя иначе в Xvfb/VNC. Проверить до
разработки платформы.

### 22.3 Streaming latency

noVNC может оказаться достаточным для редкой ручной работы, даже если он
хуже WebRTC. Решение принимать по измерениям.

### 22.4 Resource density

Не предполагать заранее количество browsers/server. Измерить:

-   idle;
-   active;
-   heavy JS;
-   automation.

### 22.5 Container isolation

Не путать Docker с полноценной security boundary. Перед внешним SaaS
провести отдельный security design.

### 22.6 Persistent browser state

Нельзя допустить, чтобы удаление/recreate runtime уничтожало профиль.

### 22.7 Automation isolation

Внешний Python-код потенциально имеет высокий уровень доверия. Для
multi-tenant SaaS модель выполнения пользовательских/непроверенных
scripts потребует отдельной sandbox policy.

## 25. Acceptance criteria для первого полноценного MVP

MVP считается состоявшимся, если пользователь может:

1.  войти в web UI;
2.  создать профиль;
3.  назначить proxy;
4.  назначить extensions;
5.  запустить CloakBrowser на сервере;
6.  открыть интерактивную сессию браузера через web;
7.  закрыть web UI без остановки browser/runtime;
8.  остановить и повторно запустить профиль без потери состояния;
9.  подключить automation project;
10. выбрать несколько профилей;
11. установить concurrency;
12. запустить automation;
13. видеть live statuses;
14. читать logs;
15. настроить schedule;
16. перезапустить сервер/container без повреждения persistent profiles и
    БД.

## 26. Архитектурные правила проекта

1.  Server проект после форка независим от desktop MultiManager.
2.  Не сохранять desktop compatibility ради совместимости.
3.  Browser lifecycle доступен только через `BrowserRuntime`.
4.  Persistent state не принадлежит disposable runtime/container.
5.  Automation source монтируется read-only.
6.  Logs/runtime output хранятся отдельно от source.
7.  CDP не выставляется напрямую в публичную сеть.
8.  Multi-Control не переносится.
9.  Parallel automation сохраняется.
10. Сначала vertical slice, потом инфраструктура.
11. Не усложнять архитектуру до появления реального требования.
12. Изменения из MultiManager переносятся выборочно и осознанно.
13. После каждой крупной очистки/миграции тесты должны оставаться
    зелёными.

## 27. Вопросы, которые следует решить после Phase 0

Не блокируют первый Spike:

1.  Какой уровень изоляции оптимален: user/container, browser/container
    или worker/container?
2.  Нужен ли noVNC только как MVP или его качества достаточно надолго?
3.  Где физически должен выполняться stAuto0: внутри user runtime,
    отдельным process/container или worker service?
4.  Нужна ли отдельная SaaS control-plane DB?
5.  Как будут распределяться browser instances между несколькими
    физическими серверами?
6.  Какая модель хранения/backup profile data нужна?
7.  Нужны ли пользователю одновременно несколько открытых interactive
    browser streams?
8.  Какие лимиты являются тарифными: profiles, concurrency, runtime
    hours, storage, automation runs?
9.  Будет ли сервис выполнять только доверенные собственные automation
    scripts или когда-либо позволит загружать пользовательский код?
10. Нужно ли отделять web control plane от browser worker уже в первой
    production-версии?

## 28. Ближайшее действие

Не начинать с удаления Electron и переписывания backend.

**Сначала сделать Phase 0 Spike:**

``` text
persistent host directory
        |
        v
Docker/Linux
        |
        v
Xvfb
        |
        v
CloakBrowser + extension
        |
        +---- CDP -> Playwright/stAuto0
        |
        v
x11vnc -> noVNC
        |
        v
remote desktop browser
```

После успешного Spike зафиксировать реальные ограничения и только затем
выдавать ИИ окончательное ТЗ на fork/cleanup и реализацию серверной
версии.
