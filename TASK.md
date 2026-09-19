# TASK — LocalXvfbRuntime: первый реальный browser vertical slice

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260919-01 |
| Редакция | 1 |
| Статус | Согласована, готова к выполнению |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `91097f8e607d90f355314cd76f8e7307020749a2` |
| Репозиторий | `stalckerChain/WebMultiManager` |

TASK SHA передаётся после публикации. Разрешены commit/push только реализации этой задачи в `origin/main`. Не включать чужие изменения, не менять dependencies/lock files/version/schema, не начинать следующую задачу и не выдавать mock за Linux smoke test.

## 2. Цель и пользовательский результат

Вместо временного `CurrentProcessBrowserRuntime` production composition на Linux использует `LocalXvfbRuntime`. При успешном `POST /api/browser/:id/start` один profile получает изолированный, headful экземпляр:

```text
Xvfb (private display)
  -> CloakBrowser (same DISPLAY, private CDP)
  -> x11vnc (loopback-only VNC)
  -> websockify (loopback-only WebSocket target)
```

`running` означает, что все четыре обязательных компонента действительно готовы: X display поднят, CloakBrowser отвечает по CDP, x11vnc жив, websockify слушает свой private endpoint. Runtime возвращает обычный opaque `browser_instance_id`; CDP/VNC/stream addresses, process IDs, display number, argv, profile paths и credentials не попадают в HTTP, WebSocket events, browser DTO, error details или обычные logs.

`stop`, crash одного компонента и graceful shutdown затрагивают только process groups данного instance и сохраняют принятый в `WMM-20260917-01` lifecycle/projection contract. Persistent browser profile directory сохраняется. После задачи на целевой Linux-машине можно выполнить реальный opt-in smoke start/stop и убедиться, что внутренний stream target создан; публичный viewer/UI появится отдельной задачей.

## 3. Scope и строгий out of scope

### В scope

1. Реальная Linux-only реализация `LocalXvfbRuntime` существующего `BrowserRuntime` contract.
2. Изолированные private display, CDP, VNC и websockify endpoint на instance; lifecycle, bounded cleanup и terminal events.
3. Явный preflight и безопасная конфигурация путей/binary/ranges/timeouts без DB migration.
4. Behavioral tests с injected process/network/readiness doubles и opt-in real Linux smoke harness.
5. Обновление текущих runtime/API/deployment/result документов и CHANGELOG с фактическими проверками.

### Явно не делать

- stream gateway, stream ticket, noVNC HTTP endpoint, WebSocket proxy, UI viewer или UI login/token flow;
- public exposure CDP/VNC/websockify, reverse proxy, TLS, web auth/session/CSRF;
- Dockerfile, Compose, container image, systemd, Kubernetes или deployment automation;
- DB `browser_instances`, profile leases, persistent OS-process recovery, orphan discovery beyond current in-memory reconcile;
- executor/scheduler redesign, automation policy, resource quotas, metrics/monitoring, schema/version/dependency changes;
- поддержку Windows/macOS runtime, удаление profile data или удаление Chromium `SingletonLock`;
- запуск production credentials/proxies или реального CloakBrowser вне explicit opt-in Linux smoke.

## 4. Подтверждённое исходное состояние

1. `src/runtime/current-process-runtime.js` — временный adapter. Он не создаёт Xvfb/x11vnc/websockify, а `getStreamTarget()` возвращает `null`.
2. `src/runtime/browser-runtime.js` и `src/runtime/registry.js` уже являются обязательной границей и registry source of truth: state, internal `processIdentity`, `cdpEndpoint`, `streamTarget` не публичны.
3. `src/browser-composition.js` и `src/bootstrap.js` уже создают единственный singleton runtime/lifecycle composition до scheduler/listen. Их terminal handler identity-safe; не создавать второй composition path.
4. `src/services/browser-lifecycle.js` разрешает profile snapshot, browser path, persistent `getBrowserDataDir(profile)`, proxy/fingerprint/extensions/cookies и владеет DB/WebSocket projection. Runtime не импортирует Express, DB, router или lifecycle service.
5. `src/runtime-provider.js` — trusted in-process CDP adapter. Он получает port только из active runtime record. Этот contract сохраняется.
6. Phase 0 доказал на Linux цепочку CloakBrowser + Xvfb + x11vnc + noVNC/CDP. Его root Docker setup, port 9222/5900/6080 и старое удаление lock-файла — эксперимент, а не шаблон реализации. [TS.md](TS.md) имеет приоритет: не удалять active Chromium lock и не публиковать VNC/CDP.

## 5. Архитектурное решение и точные контракты

### 5.1. Runtime selection и platform policy

1. Добавить `src/runtime/local-xvfb-runtime.js`, наследующий `BrowserRuntime`; он использует тот же `BrowserInstanceRegistry`, terminal-event contract, bounded idempotency и shutdown semantics, что приняты в предыдущей задаче.
2. `src/runtime/index.js` создаёт `LocalXvfbRuntime` по умолчанию для production Linux. `CurrentProcessBrowserRuntime` остаётся export только для совместимости и focused legacy tests, но не должен быть default production runtime.
3. На `process.platform !== 'linux'` production `start()` завершается до spawn с явной typed runtime ошибкой `RUNTIME_UNSUPPORTED_PLATFORM`; API маппит её в безопасный `503`. Windows/macOS не получают silent fallback к `CurrentProcessBrowserRuntime`.
4. Test injection (`runtime`, registry, spawn, allocator, readiness probes, clock/timers, configuration, logger) обязателен. Unit tests не зависят от реальных Xvfb/CloakBrowser/network ports.

### 5.2. Configuration и preflight

Создать один runtime-specific config resolver (предпочтительно `src/runtime/local-xvfb-config.js`) с явными defaults и validation. Не читать произвольные user-controlled paths и не использовать shell interpolation.

| Параметр | Назначение | Требование |
|---|---|---|
| `MM_XVFB_BIN` | путь/имя Xvfb | default `Xvfb`; executable preflight |
| `MM_X11VNC_BIN` | путь/имя x11vnc | default `x11vnc`; executable preflight |
| `MM_WEBSOCKIFY_BIN` | путь/имя websockify | default `websockify`; executable preflight |
| `MM_XVFB_DISPLAY_MIN`, `MM_XVFB_DISPLAY_MAX` | inclusive display range | integers, `1..65535`, min <= max; default documented in code/docs |
| `MM_RUNTIME_PORT_MIN`, `MM_RUNTIME_PORT_MAX` | inclusive private TCP range for CDP/VNC/WS | integers, `1024..65535`, min <= max; enough for 3 ports per concurrent instance |
| `MM_XVFB_SCREEN` | Xvfb screen spec | server config only; strict `WIDTHxHEIGHTxDEPTH`, no raw command fragment |
| `MM_RUNTIME_START_TIMEOUT_MS`, `MM_RUNTIME_STOP_TIMEOUT_MS` | bounded readiness/stop budgets | positive bounded integers; defaults documented |

Rules:

- Browser binary remains server-resolved by current lifecycle service; it must be an existing executable on Linux. Runtime validates it again before spawn.
- `getBrowserDataDir(profile)` remains the sole resolver for persistent profile data. Never call `rm`, `unlink`, `rmSync`, shell cleanup or remove `SingletonLock`.
- Preflight occurs before registry reservation/spawn and verifies platform, configuration, executables and usable display/port capacity. Failure has no child process, no leaked reservation and maps to typed safe error.
- No config value, resolved absolute path, process command, proxy credential, endpoint or token is exposed by public response/event/log. Safe logs may contain `profileId`, `browserInstanceId`, component name and error code only.

### 5.3. Reservation, component start and readiness

For every `start(startSpec)`:

1. Reject during shutdown and duplicate active profile using existing error contracts. Create exactly one registry record in `starting` after preflight.
2. Allocate one display plus distinct CDP/VNC/websockify ports from configured private ranges. Allocation is scoped per instance, never global fixed `:99`, `9222`, `5900`, `6080`. It must retry boundedly on actual address/display collision and release every reservation on every terminal path. Never select a port by blind `random`/`Math.random` without collision handling.
3. Spawn children with `shell: false`, explicit argument arrays, `detached: true` (or an equally testable per-component process-group mechanism), loopback-only bindings and sanitized environment. `DISPLAY` is set only in env of components requiring it; do not mutate process-global `process.env.DISPLAY`.
4. Start order is exactly: Xvfb -> wait display readiness -> CloakBrowser -> wait CDP readiness -> x11vnc -> wait listener readiness -> websockify -> wait listener readiness.
5. CloakBrowser is headful. Preserve application-owned safe profile/fingerprint/proxy/extension args, but runtime owns infrastructure flags. Ensure exactly one effective `--remote-debugging-port=<allocated>` and `--remote-debugging-address=127.0.0.1`; remove/replace the legacy `--remote-debugging-port=0` before spawn. Add `--display` only through `DISPLAY` env or one documented argument, never both ambiguously. Do not add `--headless=false`, `--headless`, `--disable-gpu`, `--no-sandbox`, or arbitrary flags merely because Phase 0 used them.
6. x11vnc listens only on `127.0.0.1:<allocated VNC port>` and connects only to this instance display. websockify listens only on `127.0.0.1:<allocated WS port>` and forwards only to this instance VNC endpoint. It is an internal WebSocket stream target, not a public noVNC web server.
7. CDP readiness must use the existing trusted CDP client/probe against loopback and must complete before `running`; TCP listen alone is insufficient. Xvfb/x11vnc/websockify readiness uses bounded injected probes. A child exit/error while awaiting readiness is a component failure, never a hanging promise.
8. Only after all readiness checks pass write `processIdentity` for all component group leaders, internal `cdpEndpoint` and internal `streamTarget`, then mark registry `running` and return the existing `StartResult`. `getCdpEndpoint()` and `getStreamTarget()` work only for a running record; terminal/stopped/failed records reject with the existing typed instance contract.

### 5.4. Failure, crash, stop, cleanup and shutdown

1. Any partial-start failure marks only that record `failed`, records a safe code/reason, tears down already started components in strict reverse order (`websockify`, `x11vnc`, browser, Xvfb), releases display/ports and emits exactly one identity-bearing terminal event before identity is discarded. Persistent profile data stays untouched.
2. Monitor `error` and `exit` for every required child. Once `running`, unexpected exit/error of any component marks the one instance failed, triggers one reverse scoped cleanup and one safe terminal event. A second component exit during that cleanup is expected and must not create a duplicate event/unhandled rejection.
3. `stop(instanceId)` follows the established transition `running -> stopping -> stopped`: first stop/close websockify and x11vnc, then try bounded CDP Browser.close for browser, then TERM/KILL only process groups belonging to this instance, then stop Xvfb. Do not use `pkill`, global `killall`, matching by browser name, global ports or another profile's PID.
4. Repeat stop before explicit cleanup returns the same cached `StopResult` and sends no additional signal. `cleanup()` is idempotent, releases only this instance reservations/listeners/timers/cache and has the documented post-cleanup behavior. Reuse or port the prior bounded terminal cache policy; it cannot grow for process lifetime.
5. `coordinatedShutdown()` blocks new starts, snapshots managed instances, runs scoped shutdowns with `allSettled`, preserves per-instance details for `bootstrap` lifecycle projection, clears allocator reservations/registry/timers/cache, and remains single-flight. It must not close DB or exit itself.
6. Existing `BrowserLifecycleService.transitionProfileToStopped()` remains the exclusive owner of `profiles.status`, `pid` and safe status event. Do not add DB writes to runtime or duplicate broadcasts. Existing late-event identity guard must remain valid when Local runtime cleans records.

### 5.5. Public/trusted boundary

- Existing public browser start/status/stop DTOs and routes remain unchanged. `browser_instance_id` is opaque UUID; `GET status` is `null` after terminal state.
- Public HTTP/WS never receives CDP/VNC/WS URL, ports, display, PID, command/argv, profile path, X auth data, proxy credentials, stack or raw child stderr.
- `runtime-provider.getCdpPort(profileId)` remains available only to existing trusted in-process callers and derives the port from the active Local runtime record. Do not create public endpoint exposing it.
- `getStreamTarget(instanceId)` is internal only. There is no new browser stream route, no direct noVNC URL and no GUI change in this task.

## 6. Required files and work order

1. Inventory all current `createBrowserRuntime`, `getBrowserRuntime`, `CurrentProcessBrowserRuntime`, `getCdpPort`, `getStreamTarget`, `coordinatedShutdown` and runtime test callers before changing code. Record all production callers in the result report.
2. Add the config resolver/validator and Local runtime implementation under `src/runtime/`. Reuse `browser-runtime.js`, `registry.js`, CDP client and current terminal contract; do not copy lifecycle/DB logic.
3. Update `src/runtime/index.js` selection/exports and only the minimal supporting contract/error-code definitions needed for Local runtime. Keep backward test injection explicit.
4. Adjust `src/services/browser-lifecycle.js` only to remove conflicting infrastructure launch flags and pass immutable runtime input; preserve its profile validation, application-owned args, DB projection and post-start order.
5. Adjust `src/runtime-provider.js`, `src/browser-composition.js`, `src/bootstrap.js` or `src/api/browser.js` only where needed to preserve singleton Local runtime, trusted CDP lookup and safe typed error mapping. Router must not learn Xvfb/process details.
6. Add/replace focused tests. Do not use `expect(true)`, source-text regex/read-file assertions, a local copy of production orchestration, hard-coded global test ports, sleep-only readiness or real host binaries in unit suite.
7. Update `docs/API.md` only if public observed contract changes (expected: no change); update `docs/DEPLOY.md` with runtime prerequisites/configuration and explicitly state no public CDP/VNC; update `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md`, add a Local runtime result report if clearer, and update `CHANGELOG.md`.

Likely touched files: `src/runtime/browser-runtime.js`, `src/runtime/index.js`, new `src/runtime/local-xvfb-runtime.js`, new config/allocator helper(s), `src/services/browser-lifecycle.js`, `src/runtime-provider.js`, `src/browser-composition.js`, `src/bootstrap.js`, focused runtime/lifecycle/provider tests, `docs/DEPLOY.md`, `docs/API.md`, `CHANGELOG.md`. Do not change unrelated legacy modules.

## 7. Required behavioral tests

All unit tests execute the actual Local runtime module with injected fakes. Fakes model child `on/once/removeListener/kill/exit/error`, process groups, reservation, readiness and controlled time; assertions test effects and call order, not source text.

1. **Happy path:** distinct display/CDP/VNC/WS reservations; exact component order/readiness; `running` only after all succeed; record has internal endpoints; public lifecycle DTO contains only allowed fields.
2. **Two instances:** parallel profiles receive different resources; stop, crash, cleanup and shutdown of A do not signal, free, overwrite, remove listener from or alter endpoint/state of B.
3. **Collision/exhaustion:** occupied display/port retries within bounds; exhausted range returns typed safe resource error; no child/record/reservation leak.
4. **Partial start:** failure at each Xvfb/browser/CDP/x11vnc/websockify step performs reverse cleanup exactly once, emits one terminal event, leaves persistent profile and lock untouched, and leaves another running instance intact.
5. **Crash:** unexpected error/exit from every required component after running transitions only its instance to failed, publishes one safe terminal event before cleanup, has no unhandled rejection and rejects internal endpoint reads after terminal state.
6. **Stop/idempotency:** normal stop uses required reverse order and browser CDP fallback; no global kill; repeat stop has stable result/no second signal; cleanup twice is safe; post-cleanup behavior is explicit and consistent with existing HTTP `409` stopped-profile contract.
7. **Shutdown:** new start is rejected, all managed Local instances are stopped with `allSettled`, per-instance terminal details reach lifecycle projection before DB close, duplicate signal is single-flight, reservations/timers/cache are empty afterward.
8. **Boundary/security:** fake spawn receives `shell:false`, explicit args, loopback-only CDP/VNC/WS, per-instance `DISPLAY`; no prohibited headless/unsafe flags; test generated HTTP/WS payloads/log fields for forbidden process/endpoint/path/credential leakage.
9. **Regression:** current browser lifecycle/composition/bootstrap, trusted CDP port, cookies/extensions/autologin ordering, executor queue and API/WebSocket suites still pass. Replace fragile CurrentProcess-specific tests only where Local runtime is now production; keep a minimal explicit compatibility suite if CurrentProcess remains exported.
10. **Linux opt-in smoke:** add a separate test/script gated exactly by `LOCAL_XVFB_RUNTIME_SMOKE=1`. It fails closed with a clear skip/reason unless Linux and all configured binaries/CloakBrowser are present. With opt-in it creates disposable test profile data under a test-owned temporary root, starts one real instance, asserts CDP readiness and loopback stream target only, stops it, asserts no child/listener/reservation remains, and removes only that temporary root. It must never run in ordinary `npm test`, never contact external network/proxy and never print endpoints/credentials.

## 8. Checks

Run from clean checkout. Report each exact command, exit code and pass/fail/skip counts; do not claim developer output as an independent test.

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-shutdown.test.js tests/unit/browser-composition.test.js tests/unit/bootstrap-ordering.test.js
npm test -- tests/unit/executor.test.js tests/unit/executor-queue.test.js tests/integration/profile-launch.test.js
npm test -- tests/integration/api-real.test.js tests/integration/websocket.test.js
npm --prefix gui run build
npm run lint
npm run typecheck
node --check src/index.js
node -e "const fs=require('fs'); new Function(fs.readFileSync('src/index.js','utf8')); console.log('CommonJS parse: OK');"
git diff --check
git diff --stat
git status --short
```

On the designated Linux integration machine, after ordinary checks and only with safe disposable configuration:

```bash
LOCAL_XVFB_RUNTIME_SMOKE=1 npm test -- tests/integration/local-xvfb-runtime.smoke.test.js
```

The result must state OS, Node/npm versions, installed binary versions, whether the smoke ran, and its actual count. If the Linux machine/binaries are unavailable, unit tests may pass but AC-08 is not satisfied: report `BLOCKED`, do not fake the smoke and do not mark ready for acceptance.

Known baseline: `npm run typecheck` currently exits non-zero with `TS18003` because the JS project has no TS inputs; lint has pre-existing warnings but no errors. Explain any deviation; do not suppress, reconfigure or “fix” those baselines in this task.

## 9. Acceptance criteria

- [ ] **AC-01 Runtime selection:** Linux production composition uses `LocalXvfbRuntime`; non-Linux start fails safe/typed; no silent CurrentProcess fallback; test injection works.
- [ ] **AC-02 Start readiness:** each running instance has distinct private display/CDP/VNC/WS resources; all mandatory components/probes succeed before `running`; no unsafe headless or public bindings.
- [ ] **AC-03 Isolation and lifecycle:** stop/crash/cleanup/shutdown are scoped to one instance's process groups/resources; idempotency, bounded cache, terminal event and lifecycle DB/event ownership from WMM-20260917-01 remain correct.
- [ ] **AC-04 Failure safety:** every partial-start/crash path reverses started components, releases reservations, preserves persistent data/lock, has one safe terminal notification and no unhandled rejection.
- [ ] **AC-05 Boundary/security:** runtime imports no Express/DB/router; public API/WS/logs leak none of PID/display/CDP/VNC/WS/argv/path/credential/stack data; trusted CDP contract remains internal.
- [ ] **AC-06 Behavioral proof:** all listed runtime scenarios use production modules with injected doubles; no placeholder/source-text/sleep-only tests; regressions pass.
- [ ] **AC-07 Scope discipline:** no stream gateway/UI, leases/recovery/schema/dependency/version/Docker/deployment scope expansion; no global kill or destructive profile/lock cleanup.
- [ ] **AC-08 Linux evidence:** opt-in real Linux smoke passes against configured Xvfb/CloakBrowser/x11vnc/websockify with disposable data; report contains factual environment, exact command/counts and full SHAs.
- [ ] **AC-09 Hygiene/docs:** docs/CHANGELOG/result report match actual contracts/checks, `git diff --check` is clean, no secrets, runtime data, binaries or generated artifacts are committed.

## 10. Risks, decisions and rollback

| Risk | Required mitigation |
|---|---|
| Port/display collision between starts | scoped allocator, actual collision retry, bounded exhaustion test; no fixed Phase-0 ports |
| Child leak or one profile kills another | per-instance process groups, reverse scoped cleanup, two-instance tests, never `pkill`/`killall` |
| Browser shown as running before usable | require all four readiness probes, fail/cleanup partial start |
| Crash fan-out produces duplicate DB event | preserve single terminal event + lifecycle identity guard and test repeated child exits |
| VNC/CDP becomes public | loopback binding only; no public route/gateway; payload/log leak tests |
| Phase-0 workaround damages profile | never remove profile data or `SingletonLock`; preserve data on every failure |
| Local mock hides Linux incompatibility | AC-08 requires actual opt-in Linux smoke, otherwise BLOCKED |

Rollback is a separately agreed `git revert` of only result commit(s). No `reset`, force push, profile deletion or migration rollback is allowed.

## 11. Передача результата

`READY_FOR_REVIEW` must include task ID/revision, full TASK SHA, branch, full result SHA, full changed-file list, production-caller inventory, AC-01…AC-09 evidence, each check with command/exit/count, Linux smoke environment/output summary, baseline deltas, result-report path and limitations. Absence of the real opt-in Linux smoke result is `BLOCKED`, not `READY_FOR_REVIEW`.
