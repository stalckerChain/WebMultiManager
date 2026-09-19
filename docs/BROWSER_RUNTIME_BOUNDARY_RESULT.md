# Browser Runtime Boundary Result

| Field | Value |
|---|---|
| Task ID | WMM-20260917-01 |
| Revision | 3 |
| TASK SHA | `86883bcf0f984938096c99a43b788401322cc307` |
| Branch | `main` |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |

## Goal

Single verifiable lifecycle contract per `browserInstanceId` (`reservation -> running -> stopping -> stopped -> cleanup`, with `failed` branch). Runtime owns child/listeners/timers/registry; lifecycle owns legacy DB projection, safe events and public DTO; router only adapts HTTP. All manual, trusted automation, crash and shutdown paths share one production composition root.

## Changes (Revision 3)

### `src/runtime/browser-runtime.js`
- Added explicit `TerminalEventType` (`unexpected_error`, `unexpected_exit`, `shutdown`) and `TerminalEvent` contract (`type`, `browserInstanceId`, `profileId`, `state`, safe `reason`, `code`/`signal` only for exit). Normal stop emits no terminal event — lifecycle coordinates it explicitly. Contract forbids PID/CDP/argv/paths/credentials.

### `src/runtime/current-process-runtime.js`
- Bounded terminal-result cache (`MAX_TERMINAL_RESULTS = 128`, FIFO eviction; cleared on explicit cleanup and shutdown, including the empty-managed path).
- `setOnTerminalEvent()` for eager composition wiring.
- `stop()`: cached repeat returns stable `StopResult` with no second signal; post-cleanup stop throws `InstanceNotFoundError` (defined, tested).
- Unexpected error/exit: mark only own record `failed`, cache terminal result BEFORE cleanup (bounded), emit identity-bearing terminal event BEFORE identity destruction, release only own listeners/resources.
- Expected `exit` in `STOPPING` removes listeners only; record stays for `stop()`.
- `cleanup()` idempotent for active/terminal/already-cleaned; active instances stop first (scoped); cache entry removed so post-cleanup behavior is defined.
- `coordinatedShutdown()`: snapshot managed instances, scoped graceful close each, emit explicit `shutdown` event per instance BEFORE destroying identity, return `{ stopped, details }`; single-flight; clears registry/cache/timer.

### `src/runtime/index.js`
- `createBrowserRuntime()` forwards `onTerminalEvent` to the adapter (no silent drop).

### `src/browser-composition.js` (single production root)
- New `createProductionBrowserComposition()` builds singleton runtime + lifecycle service with the same runtime and wires the terminal handler EAGERLY (overwrite, before first start / scheduler / server). Handler delegates to the lifecycle-owned identity-safe helper; stale/foreign events only log.
- `createBrowserLifecycleService()` / `createTerminalEventHandler()` kept as thin backward-compatible wrappers. All dependencies injectable for tests.

### `src/services/browser-lifecycle.js`
- New single helper `transitionProfileToStopped(event)`: identity guard against active registry record (PID never used), `status = stopped` + `pid = NULL`, one safe `broadcastStatus(profileId, 'stopped')`, safe log; duplicate notifications return `alreadyStopped` with no second broadcast; stale/unknown return without mutation.
- `start()` failure paths use the helper; `stop()` performs runtime stop then the single helper (no duplicated DB logic); `start()`/`getStatus()` accept injected DB/queries/broadcaster/logger for behavioral tests.

### `src/runtime-provider.js`
- `stopProfile()` is now a thin trusted adapter of `BrowserLifecycleService.stop()` (same DB/event owner as HTTP stop). Maps `PROFILE_NOT_FOUND -> not_found`, `PROFILE_BUSY (already stopped) -> already_stopped`. No duplicated DB writes, broadcast included.

### `src/api/browser.js`
- Thin router preserved. Added stable error mapping for start/status (`PROFILE_NOT_FOUND -> 404`, `PROFILE_BUSY -> 409`, `PROFILE_DIR_NOT_FOUND -> 400`, `BROWSER_NOT_INSTALLED -> 400`, `BROWSER_START_FAILED -> 502`, `RUNTIME_SHUTTING_DOWN -> 500`). Stop/status DTOs unchanged (`{ id, status, browser_instance_id }`, opaque UUID or null, no internals).

### `src/bootstrap.js` (new) + `src/index.js`
- Extracted injectable `runBootstrap()`: init DB/token -> reset stale projection -> eager composition wiring -> `await runtime.reconcile()` -> `await scheduler.start()` -> create/listen HTTP. Reconcile MUST settle before scheduler/listen; reject follows documented policy (safe warn, continue with empty in-memory registry after legacy reset).
- `createShutdownHandler()`: single-flight bounded shutdown — scheduler stop -> `coordinatedShutdown()` -> per-detail lifecycle stopped transitions -> bounded HTTP close -> DB close -> exit. Duplicate signals share one promise.
- `src/index.js` stays CommonJS (async IIFE, no top-level await) and delegates to the production bootstrap/shutdown.

### Tests (all behavioral, injected doubles; no `expect(true)`, no source-text assertions)
- `browser-runtime.test.js` (24): real fake-child stop/exit race with controlled liveness/signal hooks (exit while `stop()` awaits, exactly one SIGTERM, stable `StopResult`), repeat-stop no-second-signal, post-cleanup defined throw, two-instance isolation, bounded FIFO cache, shutdown details/events.
- `browser-lifecycle.test.js` (14): transition helper (single event, duplicate-safe, stale/late guard, foreign isolation), runtime start-failure -> stopped/PID-null/one event, normal stop, 409 contract, opaque DTO.
- `browser-cleanup.test.js` (6): provider adapter delegation/mapping, runtime cleanup idempotency/scoping, DTO key whitelist + secret scan.
- `browser-start-await.test.js` (5): real `_buildArgs` flags, timezone fallback, proxy flag, start ordering (runtime -> CDP -> cookies -> extensions), safe cookie logging.
- `cdp-port-capture.test.js` (4): trusted CDP boundary, refusal for terminal instances, DTO/event CDP-leak checks.
- `browser-shutdown.test.js` (4): start blocking, settle-all, projection-before-DB-close ordering, single-flight.
- `browser-composition.test.js` (3, new): eager singleton wiring via real production factory, crash routing, late-event guard.
- `bootstrap-ordering.test.js` (3, new): real `runBootstrap` with deferred reconcile (no scheduler/listen before settle), reject policy, `node --check` compilation.

## Acceptance Criteria

| AC | Status | Evidence |
|---|---|---|
| AC-01 | done | Fake-child exit-during-stop returns stable `StopResult`, no failed state, one signal; repeat stop cached; post-cleanup throw defined; cache bounded (FIFO, 128) |
| AC-02 | done | Two-instance tests for stop/error/exit/cleanup/shutdown; scoped listeners/timer/cache/resources |
| AC-03 | done | Every terminal path via single `transitionProfileToStopped`; eager singleton wiring proven by production-factory test; identity guard + duplicate-safe; shutdown transitions before DB close |
| AC-04 | done | Status/start DTOs opaque UUID-or-null, key whitelist, secret scan; router owns no process lifecycle; stable error mapping |
| AC-05 | done | Real `runBootstrap` deferred-promise test; CommonJS `node --check` green; shutdown single-flight/bounded with projection before DB close |
| AC-06 | done | 63 behavioral tests across 8 files with injected doubles; no placeholders/source-text assertions in affected coverage |
| AC-07 | done | Boundaries kept (runtime never imports Express/DB/router); no schema/deps/version/lease/Xvfb/stream/auth changes |
| AC-08 | done | This report + CHANGELOG use exact revision-3 TASK SHA and real command outputs; `git diff --check` clean; no secrets/artifacts |

## Verification

```
node --version                              # v26.8.1
npm --version                               # 11.19.0
npm test -- <6 required files>              # 57 passed
npm test -- <8 files incl. new>             # 63 passed
npm test -- executor/queue + profile-launch # 27 passed, 5 skipped
npm test -- api-real + websocket            # 77 passed, 1 skipped
npm --prefix gui run build                  # built in ~10s, exit 0
npm run lint                                # 0 errors, 73 warnings (baseline)
npm run typecheck                           # pre-existing: no inputs in tsconfig (src-only include)
node --check src/index.js                   # OK
CommonJS parse                              # OK
git diff --check                            # clean
```

Non-router production modules never import `src/api/browser.js` (only `src/core/app.js` mounts the router, as intended). No production profiles/credentials, real CloakBrowser/Xvfb/VNC or migrations were run.

## Limitations

- Temporary `CurrentProcessBrowserRuntime` retained (no `LocalXvfbRuntime`, noVNC, stream gateway).
- No DB-backed `browser_instances`/`profile_leases`, persistent OS-process recovery, schema migration, executor redesign, or version bump.
- Post-cleanup `runtime.stop()` defined as `InstanceNotFoundError`; external HTTP stop of a stopped profile stays compatible `409`.
- Reconcile remains in-memory (`{ resetCount: 0 }`); legacy stale-projection reset happens at DB layer before reconcile.
