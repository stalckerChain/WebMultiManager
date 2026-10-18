# Развёртывание MultiManager Server

## Статус

Поддерживаемой production server deployment procedure пока нет. Данный
документ описывает целевое состояние.

## Целевая платформа

- Linux-only server
- Docker-first deployment: Docker обязателен для production runtime
- Один control plane и один изолированный user runtime container на каждого пользователя

## Подтверждённый spike

Phase 0 подтвердил работоспособность цепочки Docker + Xvfb +
CloakBrowser + noVNC + CDP в доверенной среде разработки.
Подробнее в [history/phase0/README.md](history/phase0/README.md).

Spike-конфигурация с открытыми VNC/CDP портами, root-процессами,
wildcard origins и отсутствием TLS/auth не является допустимой
production-конфигурацией.

## Целевая deployment boundary

- Первый MVP допускает один Linux host, но не общий runtime для всех
  пользователей. На host располагаются control plane и отдельные Docker user
  runtime containers.
- Control plane аутентифицирует пользователя, authorizes request, выбирает
  только его runtime и через ограниченный provisioning boundary создаёт,
  проверяет, останавливает и восстанавливает user containers.
- Каждый user runtime содержит WebMM, собственную SQLite data, Executor/
  Scheduler, BrowserRuntime и browser instances этого пользователя.
- Persistent user data (`/data`) и logs (`/logs`) принадлежат одному user
  runtime и переживают recreation именно этого контейнера. Между пользователями
  нельзя использовать общий writable mount/volume.
- `/config` — read-only deployment configuration runtime image; `/automation`
  — общий operator-approved versioned catalogue, также read-only. Automation
  output, run state и user configuration хранятся только в user-specific data/log mounts.
- Каждый browser instance имеет отдельный X display, CDP endpoint, VNC/stream
  target и process group внутри user runtime.
- CDP, VNC и websockify не публикуются наружу или на host. Stream проходит
  только через authenticated gateway, который сопоставляет user с его runtime.
- User runtime, browser и automation processes не получают Docker socket,
  Docker credentials или capability управлять контейнерами. Полный Docker
  socket не монтируется никуда без отдельного security decision.

## Поведение при ребуте хоста (WMM-20261015-03)

Все контейнеры продукта создаются с политикой `restart: unless-stopped`:

- сервис `control-plane` в `compose.yaml`;
- harness `user-runtime` в `docker-compose.user-runtime.yml`;
- user-runtime, создаваемый provisioner'ом (`HostConfig.RestartPolicy`,
  `buildContainerConfig` в `src/provisioner/service.js`).

Порядок подъёма после ребута (существующий, не менялся):

```text
Docker daemon стартует -> воскрешает контейнеры с unless-stopped
  -> control-plane boot -> reconcileOnBoot сверяет registry с фактом
    (reconcileRuntimes): running остаётся running, правда записывается
  -> provisioner ensure дотягивает отсутствующих (absent -> starting)
```

Ключевой инвариант: boot-reconcile специально спроектирован под уже-бегущие
контейнеры. Ветка `found` в `reconcileOnBoot`
(`src/control-plane/reconcile.js`) только сравнивает состояние registry с
фактическим из `reconcileRuntimes` и при расхождении вызывает `setState`;
recreate/remove в reconcile отсутствуют по построению — автоматическое
удаление требует точного registry/label ownership match и выполняется
только явным trusted cleanup (`removeRuntime` через registry-подтверждение).
Созданий/дублей boot-reconcile не делает: `generation` и одна строка
registry на пользователя сохраняются.

`unless-stopped`, а не `always` — решено сознательно: Docker воскрешает
контейнеры при старте демона и при падении, но уважает явную остановку
оператора. Ручной `docker stop <контейнер>`, `docker compose stop` или
остановка через `removeUserRuntime` не откатывается политикой: контейнер
остаётся остановленным (и удалённым — для remove), provisioner не
пересоздаёт его сам. Живой ребут хоста — live-пруф владельца стенда;
в CI ребут хоста невозможен, поведение зафиксировано юнит/интеграционными
тестами и `docker compose config`.

Политика не меняет security-контракт: рестартнутый контейнер стартует с
тем же server-owned набором labels/volumes/networks/caps; новых
capability'ов и публикаций портов не появляется. Healthcheck-зависимости
(`depends_on` + `condition`) — отдельный срез, здесь не задействованы.

## Требования production deployment

Локальный bind-mounted development workflow описан отдельно в
[DEV.md](DEV.md). Он запускается только явным `compose.dev.yaml` override и
не является production deployment: обычный `compose.yaml` остаётся
self-contained, без source mounts и Node watch.

- Reverse proxy с TLS termination
- `WEBMM_CP_PUBLIC_ORIGIN` с одним точным публичным HTTPS origin (без path,
  query, fragment, credentials, wildcard или списка). Control plane не
  запускает public stream gateway без этого значения. `WEBMM_CP_DEV_MODE=true`
  разрешает только явно заданный loopback HTTP origin для локальной разработки;
  значение по умолчанию `false`.
- Authentication/authorization для API, WebSocket и noVNC/stream endpoint
- Proxy credentials хранятся как plaintext `username`/`password` только в
  per-user runtime SQLite; отдельного proxy-encryption ключа нет (rev3:
  новый продукт без production-данных, отдельное шифрование не требуется).
  Пара используется только внутри runtime (start-time `checkProxy`) и в
  приватном argv CloakBrowser `--proxy-server=<type>://<user>:<pass>@<host>:
  <port>` (точная проверенная Phase-0 форма; без auth —
  `--proxy-server=<type>://<host>:<port>`). Credentials и полный credentialed
  URL никогда не попадают в логи, audit, ошибки, URL, события и evidence;
  сам argv не логируется и не экспонируется через API.
- Non-root runtime для browser и automation processes
- Per-user container resource limits (memory, CPU, disk, PID и browser
  concurrency); конкретные значения определяются отдельной policy/load task
- CDP доступен только внутренней сети/runtime
- Закрытый VNC port
- Backup SQLite и persistent configuration
- Graceful shutdown: блокировка новых starts → остановка managed instances → Promise.allSettled → очистка → DB close → exit
- Для иных зашифрованных секретов ключи хранятся вне БД и backup; это не
  относится к принятой plaintext proxy-паре в per-user runtime SQLite.

## Health checks: live vs ready (WMM-20261016-01)

Оба процесса продукта (user runtime и control plane) отвечают на три
health-эндпоинта: унаследованный `/health` и новая пара `/health/live` +
`/health/ready`. Новые пути добавлены рядом с `/health` — его контракт
(форма, авторизация, compose-пробы) не изменялся.

| Путь | Смысл | Обращения к БД | Успех | Отказ |
|---|---|---|---|---|
| `/health` | legacy-совместимость | нет | `200 {status:'ok'}` (+ `component:'control-plane'` у CP) | — |
| `/health/live` | процесс жив и обслуживает | нет вообще | `200 {status:'ok'}` | — |
| `/health/ready` | процесс жив **и** БД открыта | `SELECT 1` | `200 {status:'ok', checks:{database:'ok'}}` | `503 {status:'unavailable', checks:{database:'error'}}` |

Семантика разделения:

- **live** — «процесс поднялся и отвечает». Обработчик структурно не
  содержит ни одного обращения к БД (grep-гейт в тестах), поэтому live
  остаётся зелёным, пока процесс инициализируется или когда дескриптор БД
  не открылся: это probe для оркестратора, а не проверка готовности.
- **ready** — «процесс может обслуживать запросы». Единственная дешёвая
  проверка: хендл БД открыт и `SELECT 1` проходит. Проверка O(1); ни
  `integrity_check`, ни сканов, ни состояния scheduler в неё входит.
  Отказ fail-closed: `503` с телом `status/checks` — без stack trace,
  путей и версий.
- **`/health` (legacy)** — старый ответ, оставлен для совместимости с
  уже настроенными пробами и клиентами; body и auth-позиция 1:1 как прежде.

Позиция авторизации — прежняя, границы не двигались:

- **user runtime**: все три пути за `authMiddleware` (Bearer). Без/с
  неверным токеном — `401`, как и раньше.
- **control plane**: все три пути публичные на loopback (без сессии и
  CSRF), ровно как прежний `/health`.

Rate limit: все три health-пути входят в точный skip-список
(`HEALTH_SKIP_PATHS`) — пробы оркестратора не тратят лимит `500/60s`,
который рассчитан на пользовательский API.

Compose-пробы по-прежнему бьют в legacy `/health`: переход проб на
`/health/ready` — отдельное решение (ready-fail не повод рестарта), в
этом срезе не выполняется. Оркестратор/оператор различают «жив» и
«готов» через curl по обоим путям; поведение живого оркестратора —
live-пруф владельца стенда.

## LocalXvfbRuntime (внутренний browser runtime user container, Linux-only)

Задача `WMM-20260919-01`. Production composition по умолчанию использует
`LocalXvfbRuntime`: один `start` внутри user runtime container создаёт
изолированную цепочку
`Xvfb (private display) -> CloakBrowser headful (тот же DISPLAY, private
loopback CDP) -> x11vnc (только 127.0.0.1) -> websockify (только
127.0.0.1:WS -> 127.0.0.1:VNC)`. `running` означает готовность всех четырёх
компонентов. CDP/VNC/websockify endpoints являются внутренними:
публичного CDP/VNC/noVNC endpoint, stream gateway и UI viewer в задаче нет,
наружу они не публикуются.

Этот component не образует самостоятельный host deployment contract: все его
processes исполняются только внутри назначенного user runtime container.

### Предпосылки внутри runtime image

- Linux, исполняемые `Xvfb`, `x11vnc`, `websockify` и CloakBrowser
  (`~/.cloakbrowser/chromium-*/chrome`, резолвится lifecycle service);
- непересекающиеся private диапазоны display и TCP-портов (см. ниже).

### Конфигурация (только server deployment config, не UI)

| Переменная | Назначение | Default |
|---|---|---|
| `MM_XVFB_BIN` | путь/имя Xvfb | `Xvfb` |
| `MM_X11VNC_BIN` | путь/имя x11vnc | `x11vnc` |
| `MM_WEBSOCKIFY_BIN` | путь/имя websockify | `websockify` |
| `MM_XVFB_DISPLAY_MIN` / `MM_XVFB_DISPLAY_MAX` | включительный диапазон display | `99` / `199` |
| `MM_RUNTIME_PORT_MIN` / `MM_RUNTIME_PORT_MAX` | включительный private TCP-диапазон (CDP/VNC/WS, 3 порта на instance) | `13000` / `13999` |
| `MM_XVFB_SCREEN` | screen spec строго `WIDTHxHEIGHTxDEPTH` | `1280x800x24` |
| `MM_RUNTIME_START_TIMEOUT_MS` | бюджет readiness | `30000` |
| `MM_RUNTIME_STOP_TIMEOUT_MS` | бюджет stop | `15000` |
| `MM_RUNTIME_CHAIN_ATTEMPTS` | попыток полной цепочки при внешнем resource race (`1..10`) | `3` |

Lifecycle всегда передаёт runtime явный server-owned бюджет
`BROWSER_CDP_READY_TIMEOUT_MS=26000` (`src/services/browser-lifecycle.js`;
`MM_RUNTIME_START_TIMEOUT_MS` остаётся только fallback-значением runtime
на прямое использование). Бюджет измерен задачей WMM-20260930-03 на Linux
Docker-хосте: один fresh no-cache image set, 10 независимых first-start
сэмплов (новый пользователь/runtime + новый профиль каждый, без warming):
baseline при 15с — min 3303ms / max 20280ms (9 ready + 1 bounded
`BROWSER_START_FAILED`); формула `ceil(observed_max_s) + margin 5s =
ceil(20.28) + 5 = 26s`. 26с строго выше observed max, ниже gateway Start 45с
и совместимо с fixture timeout 30с (последовательная фаза после старта).
Замер — host-specific evidence, не capacity SLO:
`bash scripts/cold-start-docker-smoke.sh --measure-samples 10`
(верификация — дважды 10/10 + полный `automation-v1-docker-smoke.sh` 22/22).
Измерительный харнес удаляет disposable runtime-контейнер и его private
сеть сразу после сэмпла (имена — только свои), чтобы не исчерпывать Docker
address pools; чужие сети/вольюмы не трогает.

Child-процессы получают строгий allowlist окружения (`PATH`, `HOME`,
`LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `XDG_RUNTIME_DIR` — только непустые) плюс
приватный `DISPLAY` только для CloakBrowser и x11vnc. Никакие серверные
секреты (`API_TOKEN`, `MM_*`, `AWS_*`, `DATABASE_URL`, прокси, `*_TOKEN` /
`*_SECRET` / `*_PASSWORD` / `*_KEY` / `*_COOKIE`) детям не наследуются.
При пост-аллокационном конфликте display/port (`EADDRINUSE` и эквиваленты)
цепочка перезапускается целиком с новым кортежем ресурсов в пределах
`MM_RUNTIME_CHAIN_ATTEMPTS`; generic-ошибки не повторяются.

Preflight до резервации проверяет платформу (только Linux, иначе
`RUNTIME_UNSUPPORTED_PLATFORM` → HTTP `503`), конфигурацию, исполняемость
бинарей и ёмкость диапазонов. Неуспех не создаёт процессов и резерваций.
На не-Linux production `start()` завершается до spawn без silent fallback
к временному `CurrentProcessBrowserRuntime` (он остаётся только для
совместимости и legacy-тестов).

## User runtime container (задача `WMM-20260919-03`, статус: принят, smoke 19/19)

Одноразовый изолированный user runtime container ровно одного будущего
пользователя: WebMM backend, его SQLite data, executor/scheduler и
`LocalXvfbRuntime` внутри; control plane, provisioning нескольких
контейнеров, stream gateway и UI viewer в задачу не входят.

Артефакты:

- `Dockerfile` — reproducible image из pinned
  `node:22.21.0-bookworm-slim` (Node 22 обязателен: `better-sqlite3@13`
  из lock-файла объявляет `engines: node>=22`, его prebuilt binding
  падает с segfault на Node 20 — проверено). Production-зависимости
  ставятся из lock-файла через `npm ci --omit=dev`; нативные модули
  собираются в builder-stage (финальный image без компиляторов).
  CloakBrowser ставится при сборке image pinned launcher
  `cloakbrowser@0.5.10` (Chromium `146.0.7680.177.5`) в
  HOME-совместимый `~/.cloakbrowser`, резолвится неизменённым lifecycle
  resolver. OS-пакеты: `Xvfb`, `x11vnc`, `websockify`, `python3`,
  `ca-certificates`, `procps` (`ps` обязателен production-зависимости
  `tree-kill` для scoped сигналов — без него первый сигнал роняет
  сервер с `spawn ps ENOENT`, проверено) и shared libraries headful
  Chromium (на bookworm ALSA — `libasound2`, не `libasound2t64`).
  Final runtime — непривилегированный `multimanager` (UID/GID `10001`),
  без sudo и root fallback (entrypoint отказывается от UID 0).
  Публикуется только backend API (`EXPOSE 3000`); CDP/VNC/websockify
  остаются `127.0.0.1` внутри контейнера.
- `.dockerignore` — `.git`, `node_modules`, DB, profiles, logs, `.env*`,
  test output и generated artifacts не попадают в image.
- `scripts/container-entrypoint.sh` — `set -eu`, без `eval` и фоновой
  оркестрации: проверяет бинари, HOME-совместимый CloakBrowser,
  writability только разрешённых `/data`, `/logs`, `/tmp` (включая
  X11/runtime socket roots), присутствие `/config` и `/automation`,
  затем `exec node src/index.js`. Xvfb/browser стартует только
  `LocalXvfbRuntime`, не entrypoint.
- `docker-compose.user-runtime.yml` — harness ровно одного `user-runtime`
  (не shared server): API только на host loopback, CDP/VNC/websockify/X11
  не публикуются; отдельные named volumes `/data` и `/logs`; read-only
  `./config:/config:ro` и `./automation:/automation:ro`;
  read-only root (совместим: доказано, что CloakBrowser требует
  writable `~/.config` — добавлен tmpfs) + tmpfs `/tmp`,
   `~/.cache`, `~/.config`; smoke-limits CPU `2.0` / memory `4g` / PIDs
   `4096` / `shm_size 256m` (не доказанная density; PIDs: было 256, подняты
   до 1024 по замеру ~110 kernel tasks на chain при падении на 229/256, затем
   до 4096 задачей WMM-20261002-01 — два конкурентных холодных Chromium
   плюс потоки/zygote/GPU упирались в 1024 в конце длинных прогонов;
   запас ~8×, явный bound сохранён); `cap_drop: ALL`,
  `no-new-privileges:true`, без host сети/привилегий/Docker socket;
  bounded healthcheck существующего `/health` (за auth по тестируемому
  контракту — check переиспользует операторский токен окружения, новых
  auth/gateway-механизмов нет); labels `webmm.*` для будущего control plane.
- `.env.example` — имена и safe defaults без секретов; smoke генерирует
  disposable `WEBMM_API_TOKEN` вне Git.
- `scripts/user-runtime-docker-smoke.sh` — см. раздел smoke ниже.
- `config/README.md`, `automation/README.md` + `VERSION` — только
  безопасные примеры; секретов и user data в репозитории нет.

Переменные окружения контейнера: `HOME=/home/multimanager`,
`MULTIMANAGER_DATA_DIR=/data`, `PORT=3000`,
`MM_LISTEN_HOST=0.0.0.0` (bind внутри netns контейнера: опубликованный
host-loopback порт DNAT'ится на eth0 контейнера, который
`127.0.0.1`-listener отбрасывает; дефолт кода — `127.0.0.1`, поведение
host-запуска не изменилось), `API_TOKEN` (disposable операторский токен),
`WEBMM_USER_ID` + `WEBMM_CP_INTERNAL_URL` (identity-env v1 dispatch loop,
WMM-20261009-03 — см. Host-arbiter dispatch выше),
остальные `MM_*` — дефолты `LocalXvfbRuntime`.

### Host-arbiter dispatch (WMM-20261007-01, implemented)

Host-specific policy (см. `TASK.md`, `TS.md §16.6`): `max_concurrent_runtimes`
default 2 (только admin, `PUT /operator/dispatch`); per-user
`manual_limit/scheduled_limit` default 1/1 (только admin); poll/sleep рантайма
30с (`POLL_INTERVAL_MS`/`HEARTBEAT_INTERVAL_MS`), tick вычисления due 15с,
hold scheduled-гранта 900с (долгие задачи не убиваются; слот освобождается по
`release|cancel|hold_until|stale-heartbeat`; ручные runs считаются живьём и
hold не пишут); load-gate
(loadavg1 < cpu_count, mem free ≥ 10%, иначе `503 DISPATCH_PAUSED_OVERLOAD`,
текущие не убиваются); arbiter loop 5с. Capacity SLO не заявляется — N
зависит от хоста; smoke: `scripts/scheduler-arbiter-docker-smoke.sh`
(tiers 1-2 везде, tier-3 regression только на Linux Docker-хосте).

#### Runtime-side v1 loop (WMM-20261009-03: wiring включён по умолчанию)

Цикл диспатча в рантайме оживлён: `runBootstrap` (`src/bootstrap.js`) после
старта legacy scheduler стартует `createRuntimeScheduler().start()` из
`src/scheduler/scheduler-v1-integration.js` — тик 15с (due→offer→grant→
submit→release), heartbeat каждый тик (`running` — был submit, `waiting` —
видел due-pending, иначе `idle`; best-effort, провал heartbeat не валит тик),
stop при shutdown рядом с legacy.

Identity-env, который provisioner печёт в контейнер рантайма
(`buildContainerConfig`, `src/provisioner/service.js`):

- `WEBMM_USER_ID` — свой `userId` (валидируется `assertValidUserId` в
  bootstrap до старта; невалиден → v1 не стартует + warn, legacy/HTTP как были);
- `WEBMM_CP_INTERNAL_URL` — default `http://webmm-control-plane:3101`
  (имя контейнера CP резолвится на per-user net; CP слушает `0.0.0.0:3101`).
  Явный `WEBMM_CP_INTERNAL_URL` в окружении **provisioner-процесса** имеет
  приоритет (host-процесс dev-CP для отладки).

Мастер-ключ (`WEBMM_RUNTIME_AUTH_KEY`) в контейнер НЕ инжектируется: клиент
шлёт готовый `API_TOKEN` как Bearer (`runtimeToken`-опция
`createSchedulerArbiterClient`; значение байт-в-байт совпадает с деривацией
`deriveRuntimeApiToken`, сервер сверяет тем же `timingSafeEqual`).

Fail-closed: нет `WEBMM_USER_ID`+`API_TOKEN` → v1 молча не стартует
(dev host-процессы, тесты, smoke-харнесы без env не меняют поведения).
Kill-switch `WEBMM_SCHEDULER_V1_ENABLED=0|false` в окружении рантайма
выключает v1 (default ON); `deps.skipScheduler` (тесты) гасит оба scheduler'а.
Rollback без пересборки: `WEBMM_SCHEDULER_V1_ENABLED=0` (env печётся при
ensure — смена требует recreate рантайма через ensure; иначе откат образа).

First boot: накопленные due occurrences ограничены LIMIT 50 на тик
(`getDueOccurrences`) + caps executor'а + missed-policy `skip|run_once` —
массового шторма нет по построению. Живое доказательство wiring:
`scripts/scheduler-runtime-loop-smoke.sh` (node-сценарий с настоящим
CP-роутером + arbiter + runtime scheduler через HTTP: occurrence → terminal
без ручных offer, грант released, heartbeat alive).

### Custom seccomp profile, option C (статус: принят и доказан smoke 19/19)

Дефолтный seccomp-профиль Docker запрещает непривилегированным процессам
`unshare`/`setns`/`clone3` и `clone` с namespace-флагами, а `chroot` —
без `CAP_SYS_CHROOT`. Без этого песочница Chromium не стартует
(`FATAL: ... No usable sandbox!`). Ослабления запрещены решением задачи:
`seccomp=unconfined`, `--no-sandbox`, `--disable-namespace-sandbox`,
`--disable-setuid-sandbox` — нигде в репозитории нет knob/fallback для их
включения, smoke это проверяет.

`seccomp/webmm-user-runtime-v2.json` (SHA-256 `714509dc…01f3`, v1
`128c33…e36` сохранён как superseded audit trail) = Docker default
(`moby/moby@8acb5b54…`, SHA `536529b6…ca98`) + 6 вставленных блоков,
доказанных strace минимально необходимыми:

- `unshare` / `clone` (обе arch-вариантности) с gate
  `(flags & CLONE_NEWUSER) == CLONE_NEWUSER` — создание user namespace;
- `clone` с gate `(flags & CLONE_NEWPID) == CLONE_NEWPID` — fork
  sandboxed-детей зиготы (`Zygote could not fork` без него);
- `chroot` при отсутствии `CAP_SYS_CHROOT` — требует upstream
  `ChrootToSafeEmptyDir` (`sandbox/linux/services/credentials.cc`,
  Chromium 146): песочница chroot'ит helper в мёртвый fdinfo-каталог как
  filesystem-confinement примитив; по пути отфильтровать невозможно
  (указатель), а для процесса без caps это не даёт эскалации — конфайнмент
  обеспечивает сама песочница.

Намеренно вне профиля: `clone3` (struct-указатель, доказать нельзя;
`ENOSYS`-fallback glibc работает — проверено), `setns`, `pivot_root`,
`mount`, `bpf`. Привилегированные пути и дефолтный `ERRNO` не тронуты.
Детали, пины и evidence — в [seccomp/README.md](../seccomp/README.md).

## Control plane и ограниченный provisioning boundary (задача `WMM-20260921-01` rev 3, smoke 42/42)

Первый lifecycle vertical slice: control plane обеспечивает ровно один Docker
user runtime на внутренний `userId` через host-side `webmm-provisioner`.
Детали и фактические проверки — в
[CONTROL_PLANE_PROVISIONING_RESULT.md](CONTROL_PLANE_PROVISIONING_RESULT.md).

Граница (обязательна):

- Docker socket открывает ТОЛЬКО `webmm-provisioner` (host systemd service,
  `deploy/webmm-provisioner.service`, dedicated user в группе `docker`).
  Control plane и user runtime НЕ получают Docker socket, Docker credentials,
  Docker CLI или container-management API (доказано smoke: fd/env/inspect).
- Provisioner слушает только приватный Unix socket
  (`WEBMM_PROVISIONER_SOCKET`, default `/run/webmm/provisioner.sock`).
  Socket создаётся как `webmm-prov:<shared-group>` с режимом `0770`
  (`WEBMM_SOCKET_GID`, production default `12000`): control plane достаёт
  его ТОЛЬКО через эту supplementary group (compose `group_add`, host
  secondary group), любой другой UID/GID получает `EACCES`. Невозможность
  применить ownership роняет старт provisioner (fail closed), а не оставляет
  недоступный/избыточно открытый socket. TCP-слушателя нет.
  Host install: `groupadd -r -g 12000 webmm-plane`,
  `usermod -aG docker,webmm-plane webmm-prov`,
  `deploy/webmm-provisioner-tmpfiles.conf` → `/etc/tmpfiles.d/`
  (`d /run/webmm 0755`, не world-writable).
  Каждый запрос дополнительно несёт deployment `WEBMM_PROVISIONER_TOKEN`
  (min 16 символов, только из окружения/`/etc/webmm/provisioner.env`, никогда
  в Git/логах).
- Provisioner — allowlist-сервис: `ensureRuntime/getRuntimeStatus/stopRuntime/
  removeRuntime/reconcileRuntimes` с params `{userId}` строгого формата
  (`^[0-9a-f]{16,64}$`). Image, command, env, mounts, ports, networks,
  capabilities и security options задаёт только сервер (контракт принятого
  runtime image: UID 10001, read-only root, tmpfs, shm 256m, CPU 2.0/mem 4g/
  PID 1024, `cap_drop: ALL`, `no-new-privileges`, встроенный seccomp v2,
  per-user bridge network, volumes data/logs, `/automation:ro`,
  `/config:ro` только из operator root `WEBMM_CONFIG_ROOT`, без публикации
  портов). Вызывающий ничего из этого переопределить не может.
- Control plane (`scripts/webmm-control-plane.js`, loopback
  `WEBMM_CP_HOST:WEBMM_CP_PORT`, non-root, БЕЗ Docker socket) владеет
  ОТДЕЛЬНОЙ SQLite (`WEBMM_CP_DB_PATH` либо `<dataDir>/control-plane.db`):
  users/sessions/registry. Публичный API только `POST /api/v1/auth/login|
  logout`, `GET /api/v1/auth/me`, `POST /api/v1/runtime/ensure`,
  `GET /api/v1/runtime`, `POST /api/v1/runtime/stop` (+ узкий admin
  `POST /api/v1/operator/users` `create|disable`). Пароли — `crypto.scrypt`
  (`N=16384,r=8,p=1,k=64`); сессии server-side (cookie `HttpOnly+Secure+
  SameSite=Lax+Path=/`); мутации требуют `X-CSRF-Token` + Origin-check;
  login rate-limited 20/15min; production — только за HTTPS reverse proxy
  (TLS termination), напрямую CP извне не публикуется.
- Bootstrap admin создаётся ОДИН раз на пустой БД из
  `WEBMM_BOOTSTRAP_ADMIN_LOGIN/_PASSWORD` (пароль от 12 символов; без них —
  fail closed). Повторное использование пароль НЕ сбрасывает. Операторский
  CLI: `node scripts/webmm-operator.js bootstrap|create|disable|list`.
- `compose.yaml` — production deployment control plane из СОБРАННОГО
  образа (`Dockerfile.control-plane`: pinned `node:22.21.0-bookworm-slim`,
  `npm ci --omit=dev` внутри сборки; bind-mount исходников НЕТ — чистый
  сервер работает без host node_modules/checkout; non-root `multimanager`
  10001 + только supplementary socket group; БЕЗ Docker socket; монтируется
  только provisioner socket; слушает `0.0.0.0` внутри своей netns, наружу —
  только host-loopback `127.0.0.1:3101` для TLS-терминирующего reverse proxy;
  `WEBMM_PROVISIONER_TOKEN` обязателен — без него `docker compose config`
  fails closed с понятной ошибкой; bounded healthcheck `/health`).
  Сам provisioner запускается как host-сервис, НЕ как compose-сервис.
  Граница: control-plane v1 API и его SQLite существуют ТОЛЬКО в этом
  deployment — `src/core/app.js` (код внутри каждого user runtime) их
  не монтирует и базу не создаёт.
- Trusted automation catalogue policy (WMM-20260929-01, host-root layout
  WMM-20261006-01): весь persistent state живёт под одним обязательным
  абсолютным `WEBMM_HOST_ROOT` (например `/srv/webmm`):
  `<ROOT>/control-plane/control-plane.db`,
  `<ROOT>/control-plane/policy/enabled-projects.txt`,
  `<ROOT>/automation/` (shared source, ro),
  `<ROOT>/users/<suffix>/data|logs|config` (суффикс выводится сервером из
  `userId`, клиентский путь не принимается). Provisioner bind-mountит
  `<ROOT>/automation` как `/automation:ro` и per-user dirs как
  `/data`, `/logs`, `/config:ro` (named volumes удалены; хост-директории
  provisioner никогда не удаляет). `compose.yaml` bind-mountит
  `<ROOT>/control-plane` → `/var/lib/webmm` и `<ROOT>/automation` →
  `/automation:ro`. Явный `WEBMM_AUTOMATION_ROOT`-override разрешён только
  внутри `WEBMM_HOST_ROOT`, иначе fail-closed. `enabled-projects.txt`
  правится только admin через `PUT /api/v1/operator/projects/enabled`.
  Оператор заранее создаёт `<ROOT>/control-plane` и `<ROOT>/automation`
  (bind source обязан существовать; per-user dirs создаёт provisioner с
  `chown 10001`). `<ROOT>/control-plane` должен быть записываемым UID 10001
  (`chown 10001:10001`; bind не наследует ownership образа, как это делали
  named volumes), `<ROOT>/automation` — читаемым.
  Control plane стартует fail-closed при относительном пути и логирует
  только counts без путей. Оператор наполняет source вне UI (например,
  `git pull` approved projects); одно и то же значение `WEBMM_HOST_ROOT`
  должно быть записано в Compose environment и `/etc/webmm/provisioner.env`.
  Backup `enabled-projects.txt` и `control-plane.db` — копии файлов рядом
  при остановленном writer. Dev override (`compose.dev.yaml`) подменяет
  source на repo bind `./automation:/automation:ro`.
- Single-task executor: runtime image задаёт
  `WEBMM_AUTOMATION_PYTHON=/usr/bin/python3`. В production это должен быть
  абсолютный путь к regular executable в image с operator-provided project
  dependencies; runtime не использует Settings, home/host paths или fallback.
  Проект получает только `--webmm-context-file <0600 path>` в task-specific
  writable output directory. `/automation` остаётся read-only.
  Без валидного интерпретатора создание Run безопасно отклоняется
  (`RUNTIME_UNAVAILABLE`), host-путь не угадывается. Безвредная фикстура
  `automation/projects/webmm-fixture` (только `--webmm-context-file`,
  без сети/секретов) и acceptance-harness
  `scripts/automation-v1-docker-smoke.sh` (свежие images, два пользователя,
  complete/cancel/timeout/tamper/restart/cross-user/leak доказательства,
  только PASS/FAIL без секретов). Run-логи живут в user-scoped
  `<dataDir>/automation-v1/runs/<runId>/run.log` внутри persistent data
  volume (переживают recreation; отклонение от `TS.md` §5.4 `/logs/runs`
  зафиксировано сознательно — retention `/logs` не должен затрагивать
  активные Run).
- Ownership cleanup: provisioner сверяет точное совпадение всех `webmm.*`
  labels перед reuse/mount/delete каждого volume/network (чужой или
  неразмеченный same-named ресурс → `RUNTIME_CONFLICT`, трогать запрещено);
  удаление Docker-ресурсов идёт только через production путь
  `removeUserRuntime` (registry-запись обязательна — без неё provisioner
  вообще не вызывается) + label-match provisioner; операторский CLI
  `remove-runtime` — единственный trusted cleanup.
- Smoke: `scripts/control-plane-provisioning-smoke.sh` (42 проверки:
  два пользователя, изоляция, cross-user denial, hardening, `/automation` RO,
  restart/reconcile, fail-closed, disable, registry-подтверждение,
  scoped teardown). Вне Linux/Docker — `BLOCKED` без side effects.

## Authenticated runtime gateway (задача `WMM-20260922-01`, accepted, smoke 60/60)

Закрывает связку «web-пользователь → WebMM внутри его Docker runtime» ровно
одной маршрутизируемой операцией `GET /api/v1/runtime/health` (foundation
для будущих profile API, не generic proxy).

Топология (на каждого пользователя — один private bridge):

```text
web user -> HTTPS -> control-plane (singleton webmm-control-plane)
                       |
                       v
             webmm-net-<user hash>
                 |- control-plane singleton (trusted member)
                 `- matching user runtime (alias: runtime)
```

- Singleton имеет фиксированное Docker-имя `webmm-control-plane` и точные
  labels `webmm.component=control-plane`, `webmm.managed-by=operator`,
  `webmm.gateway-contract=v1` (см. `compose.yaml`: `container_name` +
  `labels`). Provisioner проверяет их перед каждым join/disconnect;
  одноимённый чужой/неразмеченный контейнер — `RUNTIME_CONFLICT`, join
  запрещён. Имя никогда не приходит из browser-ввода.
- Каждый v1 runtime несёт прежние ownership labels плюс
  `webmm.gateway-contract=v1`, уникальный DNS-alias `runtime-<suffix>`
  (серверная деривация из валидированного `userId`, только в своей сети) и
  `API_TOKEN=<derived>` в Env. Control plane ходит только на фиксированный
  `http://runtime-<suffix>:3000/health` текущего session-пользователя
  (5s, 16 KiB, `Connection: close`, без keep-alive reuse). Общий alias
  `runtime` не используется: на singleton, одновременно подключённом к
  нескольким user-сетям, Docker DNS для него возвращает один неоднозначный
  IP (A мог попасть в runtime B → 401 → 503). Уникальные alias делают
  одновременную многопользовательскую маршрутизацию детерминированной.
  Docker IP, host-порты, внешнёзаданные hostname, browser DNS и имя
  контейнера не используются.
- Per-runtime credential: обязательный deployment secret
  `WEBMM_RUNTIME_AUTH_KEY` (operator-generated, минимум 32 байта энтропии;
  только имя в `.env.example`/`compose.yaml`/`docs`, значение — только в
  `/etc/webmm/provisioner.env` и ignored Compose-окружении). Provisioner и
  control plane независимо выводят токен через Node `crypto` HMAC-SHA-256:
  `HMAC(WEBMM_RUNTIME_AUTH_KEY, "webmm-runtime-api-v1\\0" + canonical userId)`,
  hex lowercase. Без fallback/random/shared/database/label/log. Missing/
  invalid/short роняет старт/ensure (fail closed). Runtime знает только свой
  токен; чужой вывести не может; другую сеть достичь не может (сети не
  пересекаются).
- `reconcileRuntimes` — диагностика плюс безопасное восстановление attach
  singleton ко всем exact v1-сетям (exact `webmm.*` labels + derived
  container/network имена; foreign/unlabelled/divergent никогда не трогает,
  missing/foreign singleton — fail closed без действий). Созданий/удалений
  нет; удаление — только через registry-подтверждённый `removeRuntime`.
  Уникальные alias делают одновременный attach ко многим сетям
  DNS-безопасным; восстановление после замены/рестарта singleton —
  автоматическое, без ручных docker network connect/disconnect (их нет ни в
  production-коде, ни в smoke).
- v0 (без `webmm.gateway-contract=v1`, со старым произвольным токеном) →
  v1 миграция только для registry-owned exact-совпадения: те же data/log
  volumes и сеть сохраняются, удаляется/создаётся только контейнер, токен
  заменяется на derived, singleton присоединяется. Чужое/расходящееся —
  `RUNTIME_CONFLICT` без авто-пересоздания.
- `compose.yaml` публикует наружу только host-loopback control-plane API
  для TLS reverse proxy; runtime `3000`/CDP/VNC/websockify/X11 никогда не
  публикуются. `WEBMM_RUNTIME_AUTH_KEY` обязателен (`docker compose config`
  fails closed без него, как и без `WEBMM_PROVISIONER_TOKEN`).
- Smoke `scripts/control-plane-provisioning-smoke.sh` (60 проверок: прежние
  42 + singleton/labels, distinct-alias инвариант, `200 {"status":"ok"}`
  двум пользователям одновременно (sequential + parallel, без изменения
  network membership), отсутствие внутренних полей, недоступность прямого
  host-доступа, injection-proof, stop→409 без автостарта + recreate с
  персистентным data-маркером и живым peer, restart/reconcile с
  одновременной доступностью обоих без дубликатов, v0-миграция с уникальным
  alias и сохранением volumes + foreign-reject). Smoke падает, если alias
  A/B совпадают или один пользователь отвечает через чужой runtime
  (stop-peer проверки).

### Profile API routing (WMM-20260922-02, accepted, Linux Docker smoke 77/77)

Весь профильный трафик идёт приватно `control plane → runtime-<suffix>:3000`
внутри per-user сети того же session-пользователя (derived HMAC Bearer,
`agent: false`, timeout 5s; тела до 64 KiB / 1 MiB batch, ответы до
256 KiB). Новых публичных runtime-портов, секретов и Docker-возможностей
нет: обязательный secret остаётся только `WEBMM_RUNTIME_AUTH_KEY` (имя —
в `.env.example`/`compose.yaml`/docs, значение — никогда в Git/ответах/
логах). Control-plane SQLite без изменений схемы; профили хранятся только
в per-user data volume runtime и переживают stop/recreate. Остановка
runtime не автостартует его профильным трафиком (`409 RUNTIME_NOT_READY`).

### Manual browser lifecycle routing (WMM-20260922-03 + WMM-20260925-01, ACCEPTED)

Browser-трафик идёт тем же приватным каналом `control plane →
runtime-<suffix>:3000` (derived HMAC Bearer, `agent: false`; Start до 45s,
Stop до 20s, Status 5s; тела Start/Stop — только `{}` до 4 KiB, ответы до
256 KiB). Runtime-образ для этого среза собирается из актуального `src`
тем же `Dockerfile` без смены топологии
(`webmm/user-runtime:wmm-20261009-03`; smoke по умолчанию использует его
через `WEBMM_RUNTIME_IMAGE`-override). Новых публичных runtime-портов,
секретов и Docker-возможностей нет: `ReadonlyRootfs`, `CapDrop ALL`,
seccomp v2, user namespace, приватные сети и запрет host-портов сохранены;
CDP/VNC/websockify остаются loopback-only внутри runtime без публичного
доступа. Runtime SQLite хранит `browser_instances` + `profile_leases`
только в per-user data volume (control-plane схема без изменений);
процессы не переживают recreate контейнера, данные профилей — переживают.

WMM-20260925-01 is **ACCEPTED**. The investigation confirmed that
`ReadonlyRootfs` is compatible: Phase-0 had already launched sandboxed headful
CloakBrowser with it. Actual sanitized `docker inspect` compared compose and
provisioner manifests; the only unintended difference was browser tmpfs
options. Five one-change rows all reached running, so `noexec,nosuid` and the
bounded sizes remain in the production contract.

The remaining defect was not a browser security incompatibility. On this host,
bare Docker `stop` then `start` of an existing runtime could SIGTRAP pinned
Chromium. `ensureRuntime()` therefore recreates a stopped/failed exact-owned
v1 container rather than reviving it: it re-verifies labels, volumes and
network, removes only that container, waits for confirmed absence, then creates
and starts a fresh container with the unchanged server-owned hardening
contract. `/data`, `/logs` and the per-user network remain; a slow or stuck
remove fails closed and cannot create over an existing container.

Final acceptance evidence on target Linux: final implementation
`f79ea4810b6cb2ab6ee3193ecc50f88ef0ac6ec0`, runtime image
`sha256:07abbbc6b600dfa08beb7078219aa566bbde707ebebcfa5cff9977ea570d4c76`,
Chromium `146.0.7680.177.5`, seccomp v2 `714509dc...`.
`control-plane-provisioning-smoke.sh` **PASS (93, FAIL=0)** and
`user-runtime-docker-smoke.sh` **PASS (19, FAIL=0)**. The evidence journal
preserves the complete parity matrix, failed historical attempts, repair and
final proof: `docs/CLOAKBROWSER_LAUNCH_PARITY_RESULT.md`.

## Что будет добавлено следующими задачами

Данные артефакты создаются отдельными задачами:

- ~~Control plane и ограниченный provisioning boundary~~ ✅ (первый slice выше)
- ~~Per-user volumes, labels, routing и reconcile policy~~ ✅ (первый slice выше)
- ~~Authenticated profile management routing (`/api/v1/profiles|proxies|extensions`)~~ ✅ (accepted, Linux Docker smoke 77/77)
- ~~Manual browser lifecycle/lease vertical slice (start/stop/status, durable lease, reconcile)~~ ✅ — accepted with final live Docker proof in WMM-20260925-01
- ~~CloakBrowser Docker launch parity and final acceptance (WMM-20260925-01)~~ ✅ — 93/0 control-plane and 19/19 Phase-0 Linux Docker smoke
- Browser clean/type, bulk browser actions, CDP-команды, automation leases/runs/scheduler
- ~~Stream gateway/noVNC routing~~ ✅ — accepted in WMM-20260925-02 +
  WMM-20260926-01: exact Origin enforced fail-closed, foreign Upgrade closed,
   final Linux Docker smoke 94/0
- ~~User extension catalogue~~ ✅ — WMM-20260927-01: packages remain inside
  each per-user `/data/extensions`; final fresh-image Linux Docker smoke 109/0.
- GUI-экраны и self-service администрация пользователей
- Shared read-only automation catalogue delivery/versioning
- Health checks
- Backup/restore procedures — backup внутри контейнеров ✅ (WMM-20261014-05
  rev.2); выгрузка ✅ (WMM-20261014-06); restore ✅ (WMM-20261014-07 —
  staged-upload + boot-apply, MVP №19 закрыт)
- Deployment scripts
- Monitoring и alerting

## Текущее состояние проекта

В рамках задачи `WMM-20260910-01` удалены legacy native hooks подсистема
(`src/os-input/native-hooks/**`). Сборка `build:native` больше не требуется
для текущего кода.

Electron полностью удалён из проекта. Production deployment не реализован.

Старый desktop deployment сохранён в
[legacy DEPLOY](legacy/desktop/docs/DEPLOY.md). Он включает
NSIS installer, portable, DMG, AppImage и native hooks build — эти
артефакты не являются частью MultiManager Server.

## Развёртывание Web SPA

Собранный Web UI (`gui/dist`) — это статический SPA (HTML/JS/CSS),
который раздаётся через reverse proxy или любой static file server.

### Вариант 1: Reverse proxy (Nginx/Caddy)

```nginx
server {
    listen 443 ssl;
    server_name mm.example.com;

    root /opt/multimanager/gui/dist;
    index index.html;

    # SPA fallback — все неизвестные пути → index.html
    location / {
        try_files $uri $uri/ /index.html;
    }

    # API проксируется на backend
    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }

    # WebSocket
    location /ws {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }

    # Authenticated noVNC stream gateway (same origin, no query token)
    location = /api/v1/browser-stream {
        proxy_pass http://127.0.0.1:3101;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header Origin $http_origin;
    }
}
```

### Вариант 2: Static server (serve, http-server)

```bash
cd gui
npm run build
npx serve -s dist -l 3001
```

### Вариант 3: Docker

```dockerfile
FROM nginx:alpine
COPY gui/dist /usr/share/nginx/html
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
```

## Периодические бэкапы внутри контейнеров (WMM-20261014-05)

Каждый контейнер (runtime per-user и control plane) сам делает проверенные
бэкапы своей SQLite в собственный persistent volume. Данные пользователя
не покидают его volume: наружу (API, монтирование, хост-скрипты, cron)
бэкапы в этом срезе не отдаются никак — планировщик встроен в процесс.

Механика (единый модуль `src/backup/index.js`, два процесса):

- **Первый снапшот** — при bootstrap (как раньше, `performBackup`);
- **Дальше — loop**: `startBackupLoop({ db, getBackupDir, intervalMs })`,
  тик раз в 24 часа (дефолт). Каждый тик: `db.backup()` →
  `PRAGMA integrity_check` копии (не `ok` → бэкап удаляется, warn) →
  sidecar JSON (`created_at`, `source`, `version`, `integrity`) →
  retention-чистка. Всё best-effort: ошибка → warn-лог, цикл живёт,
  сервер не падает. Перекрытие: тик при ещё не законченном прогоне
  скипается (очереди нет).
- **Где лежат**: runtime — `<dataDir>/backups` (persistent volume
  пользователя); control plane — `<каталог WEBMM_CP_DB_PATH>/backups`
  (по умолчанию `<ROOT>/control-plane/backups` на host-томе control plane).
- **Retention**: пары `app_*.db` + sidecar старше 7 дней (дефолт)
  удаляются; чужие файлы и исторические бэкапы без sidecar не трогаются.
- **Останов**: при SIGTERM/SIGINT оба процесса останавливают loop до
  teardown БД (таймер `unref` и так не держит процесс).
- **Права**: каталог бэкапов создаётся с `0700`, sidecar — `0600`.
  Бэкап содержит те же plaintext-секреты, что и прод-БД (граница
  api_token), поэтому живёт только в изолированном per-user volume —
  шифрование в этом срезе не делается (follow-up).
- **Политика**: бэкапятся только SQLite-БД (runtime app.db + CP db);
  profile-директории (`/data/profiles`) не бэкапятся — файловая копия
  при пишущем браузере неконсистентна, профили переживают recreation
  через persistent volumes.

### Выгрузка бэкапов пользователем (WMM-20261014-06)

Бэкапы больше не заперты внутри контейнера: пользователь забирает СВОИ
копии через UI, админ — бэкапы control plane. Restore остаётся вне этого
среза.

How-to (пользователь):

1. Settings → карточка «Бэкапы» → секция «Мои бэкапы»;
2. нажать «Скачать» у нужного `app_<дата>_<время>.db` — файл приходит
   attachment'ом с тем же именем;
3. скачанный файл — побайтовая копия (сверка sha256 с файлом в volume
   подтверждает). Без sidecar в списке `integrity: 'unknown'` — файл
   исторический, целостность неизвестна.

How-to (админ): та же карточка, секция «Бэкапы control plane» (видна
только при admin-сессии; у обычного пользователя секция скрыта — 403).

Где лежат файлы (на хосте, для ручной сверки):

- runtime: `<volume пользователя>/backups/app_*.db` + `.sidecar.json`
  (`integrity` из sidecar);
- control plane: `<каталог WEBMM_CP_DB_PATH>/backups/`.

Ограничения: файл >64 МиБ через control plane не скачивается (503 —
мониторинг размера БД в follow-up restore-срезах); выгрузка доступна
только при running-runtime; список и скачивание логируются в audit
(userId + filename + size). Удаление бэкапов из UI не делается — только
retention-демон (7 дней).

### Восстановление из бэкапа (WMM-20261014-07)

Обратная дорога выгрузки. Живая замена без рестарта запрещена
конструктивно (хендл writer'а существует только после init БД), поэтому
upload только stage'ит файл, а применение делает сам процесс на
следующем старте — ДО `initDatabase` (runtime) / `initControlPlaneDb`
(CP), когда writer'а ещё нет. Stop/start runtime из UI выполняет
пользователь; кодом writer не останавливается никогда.

How-to (пользователь, свой runtime):

1. Settings → карточка «Бэкапы» → секция «Мои бэкапы» → «Восстановить
   из файла» → выбрать `.db` (валидный SQLite с таблицей приложения;
   битый/чужой файл → 400, ничего не сохраняется);
2. дождаться тоста «Файл принят» — в списке появится тег «Ожидает
   применения» (`restore_pending: true`);
3. нажать «Стоп» (runtime останавливается), затем «Старт» (ensure);
4. процесс стартует на восстановленных данных. Перед заменой создаётся
   страховочная копия `pre-restore-<дата>_<время>.db` в том же каталоге
   бэкапов (видна в списке, скачивается как обычный бэкап).

How-to (админ, БД control plane): та же карточка, секция «Бэкапы
control plane» → «Восстановить из файла» (валидация по таблице
`cp_users`), затем перезапуск контейнера control plane (`docker
restart webmm-control-plane`). Стоп/Старт runtime в admin-секции не
применяется — это БД самого control plane.

Где что лежит (в volume):

- staged-файл: `<backups>/restore/staged-<дата>_<время>[-N].db` +
  маркер `restore.json`; retention-проход чистит их старше 7 дней;
- pre-restore копия: `<backups>/pre-restore-<дата>_<время>.db` —
  обычный бэкап (префикс мимо list-allowlist'а, скачивается вручную из
  volume).

Откат вручную (если restore привёл к битой цели — boot залогирует
«restore target failed integrity»):

1. остановить контейнер;
2. скопировать `pre-restore-*.db` поверх `app.db` (runtime) /
   `control-plane.db` (CP) в volume;
3. стартовать — процесс поднимется на страховочной копии.

Ограничения: живой замены без рестарта нет (конструктивно); хост-доступ
не требуется; staged управляется маркером и retention — удаления из UI
нет; шифрование не делается (граница auth/сессия). Ошибки: 400
`INVALID_RESTORE_INPUT` (битый/чужой файл), 409 `RUNTIME_NOT_READY`,
413 (oversize), 503 `RUNTIME_UNAVAILABLE`. Audit: `backup_restore_stage`,
`backup_admin_restore_stage` (staged-имя + размер, без содержимого).

Follow-ups (следующие срезы, не в этом): удаление бэкапов из UI, S3/
offsite, шифрование, systemd-альтернативы.

## Локальная сеть / DMZ (доверенная сеть, без выхода наружу)

Штатный `compose.yaml` публикует control plane только на host-loopback
(`127.0.0.1:${WEBMM_CP_HOST_PORT:-3101}:3101`). Для просмотра с другой машины
в той же доверенной LAN/DMZ слушайте все интерфейсы через явный override —
порты user runtime, CDP, VNC и websockify при этом никогда не публикуются:

```bash
# Только control-plane наружу в LAN; runtime-порты не маппить.
WEBMM_CP_HOST_PORT=3101 docker compose up -d --no-deps --force-recreate control-plane
# + временный override портов, например:
# ports: ["0.0.0.0:3101:3101"]  # либо конкретный LAN-IP вместо 0.0.0.0
```

Правила LAN-режима:

- `WEBMM_CP_PUBLIC_ORIGIN` — ровно тот origin, который видит браузер второй
  машины (один, без wildcard/path/query). Gateway сверяет `Origin` и `Host`
  с ним побайтово; чужой/отсутствующий Upgrade закрывается до auth/ticket.
- Код gateway (`src/control-plane/stream-gateway.js`) принимает только
  `https:` на любой host либо `http:` на loopback при явном
  `WEBMM_CP_DEV_MODE=true` (в dev-режиме дополнительно разрешён plain-HTTP
  с RFC1918-локалки — см. [DEV.md](DEV.md); production без devMode —
  строго `https:`). Поэтому plain-`http://192.168.x.x:...` для
  noVNC-стрима **отклоняется** — для LAN со стримом нужен TLS-terminating
  reverse proxy даже внутри сети (подойдёт внутренний CA / самоподписанный
  серт, установленный на второй машине) и
  `WEBMM_CP_PUBLIC_ORIGIN=https://<lan-host>`.
- Без TLS (только REST/профили без стрима) LAN по HTTP возможен, но это
  не production-конфигурация: `Secure`-cookies, CSRF/Origin и перехват
  сессии не защищены. За DMZ без TLS не выносить.
- Firewall: открыть только TCP на LAN-IP control plane (и reverse proxy
  443/80 при его наличии). Docker `-p 127.0.0.1` остальному наружу не
  светить; `docker network ls | grep webmm-net` — per-user bridge остаются
  внутренними.

### Требования
   и reverse proxy передаёт upgrade/Host/Origin. Gateway принимает Origin только
   при точном совпадении с этой настройкой, а Host только при совпадении с host
   origin; отсутствующий Origin и любой foreign/query upgrade закрываются.
   Public ingress публикует только
   control-plane gateway: CDP, VNC, websockify и user runtime ports не публикуются.
- Gzip/Brotli для статики
- Cache headers для хэшированных assets (`assets/*.js`, `assets/*.css`)
