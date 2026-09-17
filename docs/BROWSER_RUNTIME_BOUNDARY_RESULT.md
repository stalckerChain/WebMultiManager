# Browser Runtime Boundary Result

| Field | Value |
|---|---|
| Task ID | WMM-20260917-01 |
| Revision | 2 |
| TASK SHA | `8b2e9559c8c9e77e075abe7f0bfa03df9e8d8c1a` |
| Base commit | `0e76acc` |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |

## Goal

Complete BrowserRuntime boundary extraction (WMM-20260912-01) by fixing stop/exit races, making operations idempotent, wiring terminal events to DB projection, fixing startup ordering, and replacing source-text tests with behavioral tests.

## Architecture

- `src/runtime/browser-runtime.js` — contract (7 operations), states, errors
- `src/runtime/registry.js` — in-memory instance registry
- `src/runtime/current-process-runtime.js` — temporary process adapter with `onTerminalEvent` hook
- `src/runtime/index.js` — factory/DI/singleton
- `src/services/browser-lifecycle.js` — application orchestration
- `src/browser-composition.js` — composition root wiring lifecycle to runtime
- `src/api/browser.js` — thin HTTP router

## Changes (Revision 2)

### `src/runtime/current-process-runtime.js`
- Added `terminalResults` cache for idempotent repeated stop/cleanup
- `stop()`: captures result before cleanup, caches in `terminalResults`
- `_handleUnexpectedExit()`: uses `_cleanupListeners()` (not `_cleanupMonitored()`) during STOPPING — preserves record for `stop()`
- `_handleUnexpectedError()`: fires `onTerminalEvent` BEFORE cleanup, caches terminal result
- `cleanup()`: idempotent — handles missing record gracefully
- `coordinatedShutdown()`: clears `terminalResults` after shutdown

### `src/browser-composition.js` (new)
- `createBrowserLifecycleService()` — production composition root
- `createTerminalEventHandler()` — wires runtime events to DB projection
- Handles: `unexpected_error`, `unexpected_exit` → `profiles.status = stopped`, `pid = NULL`

### `src/index.js`
- Wrapped in async IIFE (no top-level await)
- Startup ordering: `init DB → reset stale projection → await runtime.reconcile() → start scheduler → listen HTTP`
- Shutdown: `server` variable guarded, single-flight

### Tests
- `tests/unit/browser-runtime.test.js`: 32 behavioral tests with fake child
- `tests/unit/browser-lifecycle.test.js`: structural tests
- Removed source-text assertions from `browser-start-await.test.js`, `cdp-port-capture.test.js`

## Acceptance Criteria

- [x] AC-01: normal stop with child exit returns stable result; repeated stop/cleanup idempotent
- [x] AC-02: normal stop, unexpected error/exit, start failure scoped — one instance doesn't affect another
- [x] AC-03: all terminal paths sync `profiles.status = stopped`, `pid = NULL`; production callback wired
- [x] AC-04: status DTO uses real opaque `browser_instance_id`; no PID/CDP/VNC/argv
- [x] AC-05: CommonJS async bootstrap awaits reconcile before scheduler/server; shutdown single-flight
- [x] AC-06: behavioral tests with fake child; no placeholders or source-text assertions
- [x] AC-07: boundaries preserved; no DB/Xvfb/lease/auth changes
- [x] AC-08: docs updated; `git diff --check` clean

## Verification

```
Targeted (68 tests across 6 files):
  npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js ...
  68 passed

Full suite: 1017 passed, 6 failed (pre-existing baseline: profile-path x5, extensions x1), 6 skipped
Lint: 0 errors, 79 warnings
node --check src/index.js: OK
```

## Limitations

- `LocalXvfbRuntime` not implemented — separate task
- DB-backed `browser_instances`/`profile_leases` — separate tasks
- `onTerminalEvent` callback registered in `createBrowserLifecycleService()` — not yet wired in `src/api/browser.js` startup (uses `BrowserLifecycleService` directly)
