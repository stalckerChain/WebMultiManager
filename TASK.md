# TASK — завершение LocalXvfbRuntime vertical slice

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260919-01 |
| Редакция | 2 |
| Статус | Согласована, требует доработки и финальной Linux-проверки |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный result | `0a5aab6e4cc0e054a22c2b26a9f81dadc66e15ee` |
| Предыдущий TASK SHA | `6ceb4fb6f193ca5a151c5bfd625972d99d6dc700` |

TASK SHA этой редакции передаётся после публикации. Разрешены commit/push только реализации этой задачи в `origin/main`. Не менять dependencies/lock files/version/schema, не брать следующий roadmap item, не делать public stream/UI/gateway, Docker/deployment automation, leases/recovery или migrations.

## 2. Когда задача считается закрытой

Production Linux runtime использует `LocalXvfbRuntime`; один profile проходит полный lifecycle:

```text
reserve resources -> Xvfb ready -> headful CloakBrowser CDP-ready
-> loopback x11vnc ready -> loopback websockify ready -> running
-> scoped stop or scoped crash cleanup -> stopped/failed -> release all resources
```

Закрытие требует одновременно:

1. выполнить все обязательные доработки из раздела 5;
2. получить зелёные unit/regression проверки из раздела 7;
3. выполнить реальный opt-in smoke на назначенной Linux-машине по разделу 8;
4. передать фактический `READY_FOR_REVIEW` с SHA, командами и результатами.

Успешный mock, документация или push не являются закрытием. Пока отсутствует хотя бы один пункт, статус `BLOCKED`/`CHANGES_REQUIRED`, а не `READY_FOR_REVIEW`.

## 3. Сохраняемые границы

`LocalXvfbRuntime` запускает изолированную private цепочку:

```text
Xvfb private display
-> CloakBrowser with same DISPLAY and CDP on 127.0.0.1
-> x11vnc on 127.0.0.1 VNC port
-> websockify on 127.0.0.1 WS port forwarding only to that VNC port
```

Сохранить контракты `WMM-20260917-01`: один production composition root, registry as runtime source of truth, identity-safe terminal events, lifecycle-owned DB projection/WebSocket events, bounded idempotent stop/cleanup/shutdown, opaque public `browser_instance_id`, trusted in-process CDP only.

Out of scope: stream ticket/gateway/noVNC HTTP route/UI viewer, auth/TLS/reverse proxy, Docker/Compose/systemd, resource quotas/monitoring, DB browser instances/leases, restart recovery/orphan discovery, executor redesign, Windows/macOS implementation, profile-data/`SingletonLock` deletion, real proxies/credentials and global process kill. Never use `pkill`, `killall`, shell interpolation or fixed `:99`/`9222`/`5900`/`6080`.

## 4. Verified state of `0a5aab6`

Previous result added Local runtime, allocator, config, tests and docs but is not accepted:

1. `sanitizeEnv()` copies all `process.env`; independent check proved `AWS_ACCESS_KEY_ID` and `DATABASE_URL` reach the browser process.
2. Required independent unit run is red: **5 failed, 77 passed**. Crash paths leave registry records/reservations live while cleanup is pending.
3. Allocator only probes availability. It does not hold an OS resource, and start does not retry an actual post-allocation bind/display collision.
4. `tests/unit/local-xvfb-runtime.test.js` uses `readFileSync` source-text assertion, explicitly forbidden by the task.
5. Real Linux smoke did not run. Its absence is an operational step to complete, not a reason to claim ready.

## 5. Mandatory implementation

### 5.1 Environment isolation: replace denylist with strict allowlist

`sanitizeEnv()` must construct an empty env object. Do not clone `process.env`.

1. The only inherited variables allowed by default are nonempty `PATH`, `HOME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `XDG_RUNTIME_DIR`. Each future allowed name must have a code comment naming the component that needs it.
2. Add private `DISPLAY=:<allocated display>` only to CloakBrowser and x11vnc. Xvfb and websockify receive no `DISPLAY`. Never mutate global `process.env`.
3. Child env must not contain `API_TOKEN`, `MM_*` secrets, `AWS_*`, cloud credentials, `DATABASE_URL`, `REDIS_URL`, `GITHUB_TOKEN`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, or arbitrary `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_KEY`, `*_COOKIE` values.
4. Never log, return or emit child environment or its values.
5. Add behavioural test: seed representative allowed and forbidden parent variables; capture actual spawn env for all four components; assert exact allowlist and `DISPLAY` placement; restore parent environment in `finally`.

### 5.2 Deterministic terminal cleanup

Unexpected `error`/`exit` of any Xvfb/browser/x11vnc/websockify component after `running` creates exactly one terminal transaction for that instance.

1. Mark the emitting child as exited immediately, so reverse teardown never waits for an `exit` event that already happened.
2. Mark only this record failed; cache terminal result with the existing bounded policy; call one safe terminal event while identity exists; reverse-stop the remaining components; then remove only this instance's listeners, timers, registry record and allocator tuple.
3. Exits/errors caused by teardown are expected: no second terminal event, no second cleanup/signals, no unhandled rejection.
4. Because EventEmitter does not await async handlers, expose a deterministic internal terminal/cleanup promise or equivalent test seam. Tests await it; arbitrary `setTimeout`, sleeps and timing guesses are forbidden.
5. Once the terminal promise settles: no registry record, no monitored entry, no reservation/display/ports; `getCdpEndpoint` and `getStreamTarget` reject; a second running instance is untouched.
6. Preserve normal stop/cleanup/shutdown contracts: repeat stop before explicit cleanup returns cached result/no new signal; cleanup twice is safe; post-cleanup stop is `InstanceNotFoundError`; stopped HTTP profile remains `409`.

### 5.3 Real resource-race recovery

The in-memory allocator prevents own-process duplication but cannot reserve an OS port after a probe. Implement bounded retry for an external race before `running`.

1. Each attempt owns one display and three distinct ports. Release its tuple on partial failure, crash, cleanup and shutdown.
2. Recognize concrete resource collision (`EADDRINUSE`, already-used X display, or equivalent explicit injected collision result) as retryable only before `running`.
3. On retryable collision: reverse-stop children from that attempt only; remove their listeners/timers; release the tuple; allocate a fresh tuple; restart the entire chain from Xvfb. Never reuse a child or mix attempts.
4. Bound attempts through validated config. On exhausted tuple/range/attempts, throw typed `RUNTIME_RESOURCE_EXHAUSTED` with no child, active record or reservation leak. Do not retry generic browser/CDP/config errors.
5. Add tests for: post-allocation collision that succeeds on a later tuple; collisions exhausting every attempt; clean error/no leak; two concurrent instances stay isolated. The initial `isPortTaken` probe test does not satisfy this requirement.

### 5.4 Compliant behavioural tests

1. Remove all source-text/read-file/regex-import tests, including the existing `readFileSync` boundary test. Do not replace it with another source inspection.
2. Prove boundaries by running production composition/runtime with injected doubles: lifecycle public DTO/event is a key whitelist with no PID/display/CDP/VNC/WS/argv/path/stack/credential; runtime works without DB/router dependency injection.
3. The Local suite must behaviourally cover: happy chain/order/readiness; env allowlist; two instances; pre-allocation collision; post-allocation race; each partial-start component; error/exit of every component; deterministic terminal cleanup; normal stop; repeat stop/cleanup; bounded cache; shutdown single-flight/allSettled; platform gate; public-data leak.
4. Do not skip, weaken, delete or mark red tests expected. Every replacement must retain direct behavioural coverage.

### 5.5 Preserve public/runtime contracts

1. Linux factory default is `LocalXvfbRuntime`; non-Linux `start()` fails before spawn with typed `RUNTIME_UNSUPPORTED_PLATFORM` mapped to safe HTTP `503`. `CurrentProcessBrowserRuntime` is explicit test/compatibility `kind` only.
2. `running` only after all four readiness probes. CDP/VNC/websockify bind only `127.0.0.1`; no public API/WS/event/log/error/docs reveal endpoint, port, PID, display, argv, path, credential or stack.
3. Runtime owns infrastructure flags: exactly one allocated `--remote-debugging-port`, exactly one `--remote-debugging-address=127.0.0.1`; remove conflicting incoming flags. Do not add `--headless`, `--headless=false`, `--disable-gpu` or `--no-sandbox`.
4. Never remove persistent profile data/Chromium lock. Runtime imports no Express, DB, router or lifecycle service and never writes profile projection.

## 6. Files and order

1. Read `TASK.md`, `TS.md`, `docs/AGENTS_COMMON.md`, `docs/AGENTS_DEVELOPER.md`; inventory Local runtime callers/tests. Start from `0a5aab6`; leave unrelated worktree data untouched.
2. Correct `src/runtime/local-xvfb-runtime.js`: env allowlist, exit bookkeeping, deterministic terminal cleanup, retryable collision transaction.
3. Correct `src/runtime/local-xvfb-allocator.js` and `src/runtime/local-xvfb-config.js` only for tuple lifecycle and bounded attempt policy.
4. Touch `src/runtime/browser-runtime.js`, `src/runtime/index.js`, lifecycle/provider/router only when needed for typed error/test injection. Preserve one production composition root and lifecycle DB/event ownership.
5. Rewrite focused Local tests as behavioural tests. Keep real smoke solely in `tests/integration/local-xvfb-runtime.smoke.test.js`.
6. After checks, update `docs/DEPLOY.md`, `docs/API.md`, `docs/LOCAL_XVFB_RUNTIME_RESULT.md` and `CHANGELOG.md`. Report only actual command results for the final SHA.

## 7. Mandatory checks before smoke

From clean checkout, report every exit code and pass/fail/skip count:

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm test -- tests/unit/local-xvfb-runtime.test.js tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-shutdown.test.js tests/unit/browser-composition.test.js tests/unit/bootstrap-ordering.test.js
npm test -- tests/unit/browser-start-await.test.js tests/unit/cdp-port-capture.test.js tests/unit/executor.test.js tests/unit/executor-queue.test.js tests/integration/profile-launch.test.js tests/integration/api-real.test.js tests/integration/websocket.test.js
npm --prefix gui run build
npm run lint
npm run typecheck
node --check src/index.js
node -e "const fs=require('fs'); new Function(fs.readFileSync('src/index.js','utf8')); console.log('CommonJS parse: OK');"
git diff --check
git diff --stat
git status --short
```

Known baseline only: `npm run typecheck` exits `TS18003`; lint has existing warnings but zero errors. Do not modify tooling to hide these. Any other failed required command means not ready.

## 8. Mandatory Linux smoke closure

This is a final execution step, not optional advice.

### 8.1 Target-machine preflight

On the designated Linux test server, developer runs and reports command status without tokens, paths or endpoints:

```bash
uname -a
node --version
npm --version
command -v Xvfb
command -v x11vnc
command -v websockify
test -x "$HOME"/.cloakbrowser/chromium-*/chrome
```

Required result: Linux and all four binaries available. This task does not install packages or create deployment automation. If a prerequisite is absent, report the exact failed command as `BLOCKED`; prepare that test machine and repeat. Never substitute a mock or declare completion.

### 8.2 Smoke on the final result SHA

After preflight is green, use a clean checkout of the final result and run exactly:

```bash
LOCAL_XVFB_RUNTIME_SMOKE=1 npm test -- tests/integration/local-xvfb-runtime.smoke.test.js
```

Smoke uses only its own temporary profile root and loopback; no proxy/production credentials. It proves `running`, CDP ready, loopback stream target, successful stop/cleanup and zero remaining managed records/reservations. It must not print endpoints, ports, browser args or credentials. A failure requires an in-scope fix, new result SHA, unit rerun and smoke rerun on that new SHA.

## 9. Acceptance criteria

- [ ] AC-01: Linux factory/default/platform error contract is correct; no CurrentProcess fallback.
- [ ] AC-02: four-component private chain reaches running only after all readiness checks; resources are distinct.
- [ ] AC-03: strict child-env allowlist; no server secret reaches a child.
- [ ] AC-04: normal stop, crash, partial start, cleanup and shutdown are isolated, deterministic, bounded and leak no resource; DB/event ownership stays in lifecycle service.
- [ ] AC-05: actual post-allocation display/port collision retries fresh full chain or returns typed exhaustion cleanly.
- [ ] AC-06: public API/WS/log/error boundaries reveal no internals; CDP/stream remain internal loopback-only.
- [ ] AC-07: Local suite is green behavioural coverage; no source-text assertions/placeholders/arbitrary sleeps/weakened skips.
- [ ] AC-08: all required regression/build/lint/CommonJS checks have factual passing evidence, except documented baseline only.
- [ ] AC-09: real `LOCAL_XVFB_RUNTIME_SMOKE=1` passes on designated Linux machine for final result SHA.
- [ ] AC-10: docs/CHANGELOG/result use exact TASK/result SHA, exact counts/environment and no artifacts/secrets; `git diff --check` clean.

## 10. Handoff

Do not send `READY_FOR_REVIEW` until AC-01 through AC-10 are true. Final report must include task/revision, full TASK SHA, full result SHA, branch, changed files, AC evidence, every command/exit/count, Linux preflight summary, Linux smoke result for same SHA, baseline exceptions and result-report path. Rollback only by separately agreed `git revert`; no reset, force push, profile deletion or migration rollback.
