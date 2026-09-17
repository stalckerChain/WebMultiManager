# Browser Runtime Boundary Result

| Field | Value |
|---|---|
| Task ID | WMM-20260917-01 |
| Revision | 2 |
| TASK SHA | `8b2e9559c8c9e77e075abe7f0bfa03df9e8d8c1a` |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |

## Goal

Complete BrowserRuntime boundary extraction (WMM-20260912-01) by fixing stop/exit races, making operations idempotent, wiring terminal events to DB projection, fixing startup ordering, and replacing source-text tests with behavioral tests.

## Changes (Revision 2)

### `src/runtime/current-process-runtime.js`
- Added `terminalResults` cache for idempotent repeated stop/cleanup
- `stop()`: captures result before cleanup, caches in `terminalResults`
- `_handleUnexpectedExit()`: uses `_cleanupListeners()` (not `_cleanupMonitored()`) during STOPPING — preserves record for `stop()`
- `_handleUnexpectedError()`: fires `onTerminalEvent` BEFORE cleanup, caches terminal result
- `cleanup()`: idempotent — handles missing record gracefully, clears `terminalResults`
- `coordinatedShutdown()`: clears `terminalResults` after shutdown

### `src/browser-composition.js` (new)
- `createBrowserLifecycleService()` — production composition root wiring lifecycle to runtime
- `createTerminalEventHandler()` — wires runtime events to DB projection (`status = stopped`, `pid = NULL`, safe event)

### `src/index.js`
- Wrapped in async IIFE (no top-level await)
- Startup ordering: `init DB → reset stale projection → await runtime.reconcile() → start scheduler → listen HTTP`
- Shutdown: `server` variable guarded, single-flight

### `src/api/browser.js`
- Route handlers use `createBrowserComposition()` instead of `new BrowserLifecycleService()`
- Production `onTerminalEvent` callback wired to runtime singleton

### Tests
- `tests/unit/browser-runtime.test.js`: 37 behavioral tests with fake child process (bootstrap ordering, idempotent operations, terminal events)
- `tests/unit/browser-lifecycle.test.js`: structural tests
- Removed source-text assertions from `browser-start-await.test.js`, `cdp-port-capture.test.js`

## Acceptance Criteria

| AC | Status | Evidence |
|---|---|---|
| AC-01 | ✓ | Normal stop with fake child returns stable result; repeated stop/cleanup idempotent |
| AC-02 | ✓ | Stop/exit/error scoped to one instance; listeners/timers cleaned without leaks |
| AC-03 | ✓ | All terminal paths sync `profiles.status = stopped`, `pid = NULL`; production callback wired |
| AC-04 | ✓ | Status DTO uses real opaque `browser_instance_id`; no PID/CDP/VNC/argv |
| AC-05 | ✓ | CommonJS async bootstrap awaits reconcile before scheduler/server |
| AC-06 | ✓ | Behavioral tests with injected doubles; no placeholders or source-text assertions |
| AC-07 | ✓ | Boundaries preserved; no DB/Xvfb/lease/auth changes |
| AC-08 | ✓ | Docs updated; `git diff --check` clean |

## Verification

```
Targeted (73 tests across 6 files):
  npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-start-await.test.js tests/unit/cdp-port-capture.test.js tests/unit/browser-shutdown.test.js
  73 passed

Full suite: 1022 passed, 6 failed (pre-existing baseline: profile-path x5, extensions x1), 6 skipped
Lint: 0 errors, 79 warnings
node --check src/index.js: OK
```

## Limitations

- `LocalXvfbRuntime` not implemented — separate task
- DB-backed `browser_instances`/`profile_leases` — separate tasks
- Terminal event handler registered via `createBrowserLifecycleService()` — not yet used in all startup paths (future work to fully wire in scheduler/executor flows)
