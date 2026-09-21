# TASK — User Runtime Container image vertical slice

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260919-03 |
| Редакция | 2 |
| Статус | Выполнена и принята |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `69658c1` |
| Предыдущая постановка | `WMM-20260919-02` отменена: один общий server/worker container противоречит утверждённой container-per-user архитектуре |

TASK SHA сообщается после публикации. Разрешены commit/push только этой задачи в `origin/main`. Не менять dependencies, lock files, version или DB schema. Не реализовывать control plane, user/role/auth UI, provisioning нескольких контейнеров, Docker socket integration, stream gateway/UI viewer, remote workers, Kubernetes, billing или container-per-browser.

## 2. Цель и граница

Создать воспроизводимый Docker image **одного user runtime container**. Это будущая изолированная среда ровно одного пользователя: WebMM backend, его SQLite data, executor/scheduler и `LocalXvfbRuntime` с browser instances находятся внутри контейнера.

```text
Linux host
  -> Docker engine
      -> one disposable user runtime container
          -> WebMM backend + SQLite in /data
          -> LocalXvfbRuntime
              -> Xvfb -> CloakBrowser -> x11vnc -> websockify
          -> shared trusted automation catalogue at /automation:ro
          -> per-user persistent /data and /logs
```

Задача доказывает реальную browser chain внутри Docker на Linux. Она **не** создаёт production control plane и не объявляет compose harness готовым многопользовательским deployment. Следующая задача отдельно реализует `userId -> ровно один user runtime container`.

## 3. Обязательная основа

- [TS.md](TS.md): Docker обязателен, один пользователь соответствует одному user runtime container.
- `18e5b28`: проверенный `LocalXvfbRuntime` с strict child-env allowlist, scoped cleanup, retry allocation conflicts и private loopback CDP/VNC/websockify. Его lifecycle семантику не переписывать.
- `69658c1`: `LocalXvfbRuntime` — внутренний component user runtime container, не host deployment.
- Phase 0 доказывает Docker + Xvfb + CloakBrowser + x11vnc + websockify. Его root user, открытые ports, wildcard origins и отсутствие auth копировать запрещено.
- `MULTIMANAGER_DATA_DIR` обязан быть `/data`, чтобы SQLite, profiles и extensions были в per-user persistent volume.

## 4. Требуемая реализация

### 4.1. User runtime image

Создать root `Dockerfile`, `.dockerignore` и `scripts/container-entrypoint.sh`.

1. Использовать конкретный pinned Linux Node base image; указать точный base tag и CloakBrowser version в документации.
2. Root допустим только на build stage. Final runtime работает от непривилегированного `multimanager` с фиксированным UID/GID: без sudo, privileged mode и root fallback.
3. Final image содержит production Node dependencies, `Xvfb`, `x11vnc`, `websockify` и реально нужные Linux libraries pinned CloakBrowser. CloakBrowser устанавливается на image build, не при start, исполняем `multimanager` и обнаруживается текущим lifecycle resolver через HOME-compatible `.cloakbrowser` path.
4. Production dependencies ставятся из имеющегося lock file через `npm ci --omit=dev` или эквивалент. Package manifests/lock files не менять.
5. `.dockerignore` исключает минимум `.git`, `node_modules`, `gui/node_modules`, DB, profiles, logs, `.env*`, secrets, test output и generated artifacts. Local runtime data/credentials не попадают в image.
6. Entrypoint: `set -eu`, без `eval` и background orchestration, затем `exec node src/index.js`. Xvfb/browser запускает только `LocalXvfbRuntime`, не entrypoint/router. Entrypoint создаёт/проверяет только явно разрешённые writable paths и понятно падает при bad permissions/missing binary.
7. Image задаёт `HOME=/home/multimanager`, `MULTIMANAGER_DATA_DIR=/data` и backend port. API token/proxy credentials не находятся в Dockerfile/image и не попадают browser children через current child-env allowlist.

### 4.2. Filesystem и network contract

Контейнер запускается с read-only root filesystem, если это совместимо с реальным CloakBrowser. Writable paths только:

| Path | Тип | Назначение |
|---|---|---|
| `/data` | отдельный named volume пользователя | SQLite, profiles, extensions, recoverable runtime state |
| `/logs` | отдельный named volume пользователя | application/browser/run logs |
| `/tmp` и runtime socket root | explicit `tmpfs` | temporary files, X11/browser sockets |
| `/config` | read-only mount | operator configuration |
| `/automation` | read-only mount | shared trusted versioned automation catalogue |

1. `/data` и `/logs` переживают recreation этого контейнера. Разные user runtime не используют один writable volume/mount.
2. `/automation` не принадлежит пользователю: automation не изменяет code, а output/configuration/run state туда не пишутся.
3. Не монтировать source tree, host user home/profiles, host X11/Wayland sockets, Docker socket, Docker config или arbitrary host paths.
4. CDP, VNC и websockify bind только `127.0.0.1` внутри контейнера. Docker их не публикует; UI viewer и stream gateway не создавать.
5. Sandbox CloakBrowser (Chromium engine) обязателен. При блокировке Docker
   default seccomp используется versioned custom seccomp profile, производный
   от Docker default и расширенный только syscall/flag rules, доказанно
   необходимыми для user-namespace sandbox. Профиль задаётся через Compose
   `security_opt`; изменять daemon default profile запрещено.
6. Запрещены `--no-sandbox`, `--disable-namespace-sandbox`,
   `--disable-setuid-sandbox`, `seccomp=unconfined` и любой config/env
   fallback для их включения. При невозможности запустить CloakBrowser с
   sandbox задача должна была остаться `BLOCKED` с syscall evidence.
7. Для smoke разрешена только loopback publication backend API. Запрещены
   `network_mode: host`, `privileged`, host PID/IPC namespace, extra Linux
   capabilities и Docker API client.
8. Harness задаёт explicit CPU, memory и PID limits, достаточные для одного
   browser chain. Это smoke limits, не доказанная production density.

### 4.3. Compose smoke harness

Создать `docker-compose.user-runtime.yml` и `.env.example`. Это Linux Docker harness, не конечная production topology.

1. В compose ровно один service `user-runtime`, собранный root Dockerfile. Он представляет одного будущего пользователя, не shared server/control plane.
2. API публикуется только на host loopback. Runtime ranges, CDP/VNC/websockify/X11 не публикуются и не объявляются public `EXPOSE`. Compose применяет versioned custom seccomp profile, а не `unconfined`.
3. Отдельные named volumes для `/data` и `/logs`; read-only mounts только `./config:/config:ro` и `./automation:/automation:ro`. В репозитории там только безопасные examples/readme, без credentials/user data.
4. Добавить bounded healthcheck к existing safe health endpoint; он не ждёт browser start/интернет и не требует auth/gateway code.
5. `.env.example` содержит имена/safe defaults, без real token. Smoke генерирует disposable credential вне Git и не печатает его.
6. Добавить labels/variables для будущего control plane, чтобы отличить runtime image/per-user resources. Docker provisioning API и authorization не реализовывать.

### 4.4. Runtime compatibility

1. `LocalXvfbRuntime` остаётся default и запускается только текущим lifecycle/application path. Direct spawn из router, Compose command или entrypoint запрещён.
2. В контейнере от non-root user работают `MM_XVFB_BIN`, `MM_X11VNC_BIN`, `MM_WEBSOCKIFY_BIN`, private display и private port ranges. Launch args CloakBrowser не содержат sandbox-disabling flags.
3. Profile data только в `/data/profiles/<profileId>/BrowserData`. Нельзя удалять `SingletonLock`, profile data или lock file ради smoke.
4. `SIGTERM` использует текущий graceful shutdown: no new starts, stop managed instances, cleanup, DB close. После stop process group instance не остаётся.
5. Logs bounded и только в allowed roots; без token, proxy credentials, browser argv, environment dump или внутренних endpoint addresses.

## 5. Обязательный Linux Docker smoke

Добавить executable `scripts/user-runtime-docker-smoke.sh` (или равноценный repository-owned script). Без Linux/Docker/Compose v2 он завершается без side effects с `BLOCKED: Linux Docker host required`. Unit fake не заменяет smoke.

На чистом checkout и final SHA скрипт обязан:

1. Проверить prerequisites, создать unique compose project, temporary work directory и disposable operator token. Не затрагивать existing containers, volumes, profiles или user `.env`.
2. Build final image без cache, `up -d`, bounded wait health. Зафиксировать image ID, Docker, Compose и Linux versions, SHA custom seccomp profile и факт его применения без secrets.
3. Через published loopback API создать disposable profile, вызвать реальный `POST /api/browser/:id/start`, дождаться `running` и проверять только public DTO fields.
4. Внутри `user-runtime` через trusted/runtime test seam подтвердить loopback CDP и stream target, а также отсутствие sandbox-disabling flags в launch args. Не печатать addresses/ports и не публиковать их.
5. Выполнить real stop. Проверить stopped/PID null и отсутствие stale Xvfb, CloakBrowser, x11vnc, websockify только для disposable instance. Никаких global kill/проверок чужого container.
6. Создать безопасный persistence marker через штатный allowed path, выполнить `down`, затем `up -d` без `-v`, доказать persistence `/data` и read-only `/automation`. Output в catalogue не оставлять.
7. Teardown удаляет только resources unique project name после assertions. Запрещены `docker system prune`, global destructive commands, чужой `down -v` и deletion arbitrary host paths.
8. Сохранить sanitized result report: commands, SHA, pass/fail count, versions, image ID, health, API/browser start-stop, persistence и teardown evidence. Нет successful real smoke на target Linux Docker machine — `BLOCKED`, не `READY_FOR_REVIEW`.

## 6. Проверки до handoff

Выполнить и сообщить factual results final task SHA:

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm test -- tests/unit/local-xvfb-runtime.test.js tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-shutdown.test.js tests/unit/browser-composition.test.js tests/unit/bootstrap-ordering.test.js
npm test -- tests/unit/browser-start-await.test.js tests/unit/cdp-port-capture.test.js tests/unit/executor.test.js tests/unit/executor-queue.test.js tests/integration/profile-launch.test.js tests/integration/api-real.test.js tests/integration/websocket.test.js
npm --prefix gui ci --no-audit --no-fund
npm --prefix gui run build
npm run lint
npm run typecheck
node --check src/index.js
docker compose -f docker-compose.user-runtime.yml config --quiet
git diff --check
git diff --stat
git status --short
```

Затем выполнить smoke из §5 на target Linux Docker machine. `typecheck` baseline допускает TS18003; lint baseline допускает warnings, но не errors. Любая другая ошибка или пропуск mandatory Docker smoke блокирует принятие.

## 7. Acceptance criteria

- [x] AC-01: final image reproducibly builds from pinned base и содержит production Node runtime, pinned executable CloakBrowser, Xvfb, x11vnc, websockify; backend/browser chain работают от non-root `multimanager`.
- [x] AC-02: contract использует `/data`, `/logs`, `/config:ro`, `/automation:ro` и explicit temp roots; writable data/log mounts user-isolated.
- [x] AC-03: harness имеет ровно один `user-runtime`, loopback-only API, read-only root where compatible, explicit limits/healthcheck и не даёт Docker socket, host privileges или Docker API client.
- [x] AC-03a: CloakBrowser запускается с включённым sandbox через versioned minimal custom seccomp profile `seccomp/webmm-user-runtime-v2.json`, производный от Docker default; `unconfined` и sandbox-disabling flags отсутствуют.
- [x] AC-04: CDP/VNC/websockify/X11 private внутри runtime; UI viewer/stream gateway не добавлены.
- [x] AC-05: `LocalXvfbRuntime` сохраняет strict child env, private allocation, process-group cleanup и graceful shutdown; data/locks не удаляются ради smoke.
- [x] AC-06: shared `/automation` доказан read-only; output/state/logs не пишутся туда и не включают secrets.
- [x] AC-07: applicable unit/regression/build/config checks проходят с factual results и без regression runtime coverage.
- [x] AC-08: real Linux Docker smoke доказывает build, health, API, browser start/stop, no orphan processes, `/data` persistence, `/automation` read-only и scoped teardown.
- [x] AC-09: docs описывают one-user runtime image/harness, не общий server container и не готовый control plane; generated artifacts/secrets отсутствуют.

## 8. Документация и handoff

Обновить [docs/DEPLOY.md](docs/DEPLOY.md), [README.md](README.md), `.env.example` и создать `docs/USER_RUNTIME_CONTAINER_RESULT.md` с observed result. `CHANGELOG.md` обновить только после successful acceptance. `TS.md` не менять, кроме фактического противоречия, сначала сообщённого архитектору.

Результат принят: Linux Docker smoke прошёл 19/19, а реализация опубликована
коммитом `63a23df9ce10a88e951d1636c5ca774aee31c225`. Детали image, seccomp,
smoke и ограничения находятся в `docs/USER_RUNTIME_CONTAINER_RESULT.md`.

Rollback только separately agreed `git revert`. Запрещены reset, force push, global Docker cleanup и удаление ресурсов вне generated smoke project.
