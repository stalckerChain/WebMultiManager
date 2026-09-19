# TASK — Docker-first server runtime vertical slice

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260919-02 |
| Редакция | 1 |
| Статус | Согласована, готова к выполнению |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `18e5b28` |
| Предыдущий результат | `WMM-20260919-01` LocalXvfbRuntime сохраняется как process runtime внутри container; его отдельная host-smoke постановка отменена этой задачей |

TASK SHA сообщается после публикации. Разрешены commit/push только этой задачи в `origin/main`. Не менять dependencies/lock files/version/schema, не делать stream gateway/UI viewer/auth/TLS/reverse proxy, browser leases/recovery, container-per-browser/user, Kubernetes или Docker socket integration.

## 2. Цель

Production execution envelope MVP — **один Docker container server/worker**. Внутри него работают Node backend и уже реализованный `LocalXvfbRuntime`; каждый browser instance остаётся отдельной scoped process group:

```text
Linux host
  -> Docker Compose
      -> multimanager server container (non-root)
          -> Node API + SQLite + scheduler
          -> LocalXvfbRuntime
              -> Xvfb -> CloakBrowser -> x11vnc -> websockify
```

Это не container-per-profile. CDP, VNC и websockify остаются внутренними loopback endpoints контейнера и никогда не публикуются Docker/Compose наружу. Успех задачи — собранный container на Linux, который реально стартует backend и внутри него запускает/останавливает один disposable browser instance через текущий runtime contract.

## 3. Подтверждённая основа

- Phase 0 доказал Docker + Xvfb + headful CloakBrowser + x11vnc/noVNC + CDP и persistence через volume. Его fixed ports, root, open VNC/CDP/no-auth нельзя копировать.
- `18e5b28` содержит проверенный Local runtime: strict child-env allowlist, scoped crash cleanup, collision retry, loopback-only CDP/VNC/WS. Его не переписывать и не заменять host shell scripts.
- `TS.md` требует один Linux server/worker deployment, persistent `/config`, `/data`, `/logs`, `/automation`, non-root, no Docker socket, private CDP/VNC and process isolation.
- Current `MULTIMANAGER_DATA_DIR` уже поддерживает absolute override. Container обязан задать его равным `/data`; SQLite/profile/extension data тогда сохраняются на mounted volume.

## 4. Required implementation

### 4.1 Docker image

Create root `Dockerfile` and `.dockerignore`.

1. Use a pinned supported Linux Node base image; document its exact tag. Build as root only for packages/install, then run final service as a dedicated unprivileged `multimanager` user with fixed non-root UID/GID.
2. Image contains Node production dependencies, `Xvfb`, `x11vnc`, `websockify`/noVNC runtime dependency and every Linux library genuinely required by the pinned CloakBrowser binary. Use the Phase-0 proven installation route as evidence, but do not copy its root/open-port behavior.
3. Install a pinned CloakBrowser version during image build. Its executable must be present under the runtime user's HOME-compatible `.cloakbrowser/chromium-*/chrome`, executable by `multimanager`, and discoverable by the current lifecycle resolver. Do not download browser at container start.
4. `npm ci --omit=dev` (or equivalent locked production install) occurs in image build; no `node_modules`, local DB, profiles, logs, `.env`, Git data or secrets enter build context/image. `.dockerignore` must enforce this.
5. Container entrypoint is a small `scripts/container-entrypoint.sh`, `set -eu`, no `eval`, no background orchestration of Xvfb/browser, and `exec node src/index.js`. `LocalXvfbRuntime`, not entrypoint, owns every browser child. The script validates/creates only allowed writable roots and fails safely on ownership/required-binary errors.
6. Set `HOME=/home/multimanager`, `MULTIMANAGER_DATA_DIR=/data`, `PORT=3000`. Runtime child allowlist must still prevent API token/secrets from reaching browser children.

### 4.2 Compose deployment contract

Create root `docker-compose.yml` and `.env.example` without values that are secrets.

1. One `server` service, built from root Dockerfile. No `privileged`, `network_mode: host`, Docker socket, arbitrary host PID/IPC namespace, or Docker API client.
2. Publish only API port as `127.0.0.1:${MM_HOST_PORT:-3000}:3000`. Never publish container ranges for CDP/VNC/websockify or X11 sockets. Do not expose noVNC directly; stream gateway is later work.
3. Use named volumes for `/data` and `/logs`; bind mounts only `./config:/config:ro` and `./automation:/automation:ro`. Compose creates no writable bind mount for source code and mounts no user home/host profiles.
4. Image filesystem is read-only where compatible. Provide only explicit writable `tmpfs`/volume paths needed by Node, X11 sockets and browser runtime. Keep `/data` and `/logs` persistent across `docker compose down`/`up`; do not use `down -v` in persistence proof.
5. Add bounded healthcheck against in-container authenticated-safe `/health` endpoint and correct start period/retries. Compose must wait for neither browser nor external network on initial backend boot.
6. Resource limits are explicit and conservative for the single server container (memory, CPUs, pids); exact values must be documented and sufficient for one CloakBrowser/Xvfb chain. No claim of production capacity.
7. API token comes from Compose environment/secret-like local operator configuration, never image, Dockerfile, `.env.example`, logs or test output. The smoke uses a generated disposable token.

### 4.3 Runtime/container compatibility

1. Keep `LocalXvfbRuntime` default and process-group lifecycle unchanged except minimal container compatibility fixes proved by tests. No direct spawn from router or entrypoint.
2. Ensure configured `MM_XVFB_BIN`, `MM_X11VNC_BIN`, `MM_WEBSOCKIFY_BIN`, display/port ranges work under non-root container user. CDP/VNC/WS bind loopback in the container.
3. Persistent profile data is under `/data/profiles/<profileId>/BrowserData`; never remove profile data or `SingletonLock` to hide failures.
4. Runtime stdout/stderr is bounded and written only under the allowed runtime/log root; no credentials, endpoint addresses, argv or environment values leak to application logs or smoke output.

## 5. Docker integration smoke (mandatory)

Add a reproducible repository-owned smoke command, e.g. `scripts/docker-smoke.sh`, plus any focused integration test needed. It must be executable only on Linux with Docker Compose v2 and must fail closed with a clear prerequisite message elsewhere.

The smoke executes against a clean checkout and final image:

1. create a test-only Compose project name and temporary operator config/token; do not touch existing containers, volumes or user profiles;
2. `docker compose build --no-cache` once for reproducibility, then `up -d`;
3. wait boundedly for container health and verify API responds through published loopback API port with generated bearer token;
4. create one disposable profile through the real API, invoke real `POST /api/browser/:id/start`, wait boundedly for `running`, and assert only public DTO fields;
5. from **inside the server container only**, verify the instance has loopback CDP and loopback stream target through trusted/runtime test seam; never print the addresses and never map those ports to host;
6. invoke real stop, assert profile is stopped/PID null and process groups/resources are gone; verify no stale Xvfb/x11vnc/websockify/CloakBrowser process for the disposable instance;
7. restart container with `docker compose down` then `up -d` (without `-v`) and prove `/data` persistence using the disposable profile marker; then teardown only this smoke project and its temporary files. Named smoke volumes may be removed only by their exact generated project name after assertions;
8. capture exact commands, Docker/Compose/OS versions, image ID, container health, pass/fail counts and sanitized logs in result report. No secrets, endpoint/port values, proxy data or browser argv.

No unit fake can replace this smoke. Failure on a required Linux Docker host is `BLOCKED`, not `READY_FOR_REVIEW`.

## 6. Tests and checks

Keep current Local runtime behavioural suite green and add focused tests for config/entrypoint/Compose behavior where executable without Docker. No source-text assertions, placeholder tests or `expect(true)`.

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
docker compose config --quiet
git diff --check
git diff --stat
git status --short
```

Then run the repository Docker smoke from section 5 on the target Linux Docker machine. `typecheck` baseline is TS18003; lint baseline has warnings but zero errors. All other required failures block acceptance.

## 7. Acceptance criteria

- [ ] AC-01: one non-root server container builds reproducibly with Node, pinned CloakBrowser, Xvfb, x11vnc and websockify; runtime resolver finds executable browser inside it.
- [ ] AC-02: Compose has one server service, only loopback API publication, no public CDP/VNC/WS/X11, no host networking, privileged mode or Docker socket.
- [ ] AC-03: `/data` and `/logs` persist; `/config` and `/automation` are read-only; only explicit runtime writable paths exist; no source/secret/runtime artifact enters image.
- [ ] AC-04: Local runtime executes inside the container with existing scoped lifecycle, strict child env, private ports/display and no profile/lock deletion.
- [ ] AC-05: container health and backend startup are bounded; graceful SIGTERM stops runtime before DB close; no orphan component process remains.
- [ ] AC-06: all non-Docker unit/regression/build checks pass with factual results and no regression to `18e5b28` runtime coverage.
- [ ] AC-07: real Docker smoke runs on final SHA, proves build/start/API/browser chain/stop/persistence/teardown, and leaks no internal endpoint or secret.
- [ ] AC-08: docs describe actual Docker contract, prerequisites, mounts, safe local command and limitations; exact SHA/counts/versions recorded; diff clean and no generated artifacts/secrets committed.

## 8. Documentation and handoff

Update `docs/DEPLOY.md`, `.env.example`, `docs/LOCAL_XVFB_RUNTIME_RESULT.md` or a dedicated Docker result report, `CHANGELOG.md`, and `README.md` only where observed behavior changes. Do not present Phase-0 open-port Docker as production config.

`READY_FOR_REVIEW` includes task/revision/full TASK SHA/full result SHA, changed files, all check outputs/counts, Docker/Compose/Linux versions, image ID, smoke evidence for the same SHA, volume persistence proof, security/mount evidence and known limitations. Absence of real Docker smoke means `BLOCKED`.

Rollback only by separately agreed `git revert`; no reset, force push, volume deletion outside generated smoke project or migration rollback.
