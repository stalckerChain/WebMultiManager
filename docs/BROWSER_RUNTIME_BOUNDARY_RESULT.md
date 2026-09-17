# Browser Runtime Boundary Result

|| Field | Value |
|---|---|
| Task ID | WMM-20260917-01 |
| Revision | 1 |
| TASK SHA | `8b2e9559c8c9e77e075abe7f0bfa03df9e8d8c1a` |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |

## Goal

Fix acceptance defects for WMM-20260912-01 (BrowserRuntime boundary extraction): stop/exit race conditions, DB projection sync, status DTO correctness, top-level await incompatibility, brittle source-text tests.

## Architecture

Preserves all boundaries from WMM-20260912-01:

- `src/runtime/browser-runtime.js` — contract, states, errors (7 operations)
- `src/runtime/registry.js` — in-memory instance registry (browserInstanceId-indexed)
- `src/runtime/current-process-runtime.js` — temporary process adapter with `onTerminalEvent` hook
- `src/runtime/index.js` — factory/DI/singleton
- `src/services/browser-lifecycle.js` — application orchestration (start/stop/status/cleanup/projection sync)
- `src/api/browser.js` — thin HTTP router delegating to lifecycle service
- `src/runtime-provider.js` — backward-compatible provider for callers

## Changes (WMM-20260917-01)

### `src/runtime/current-process-runtime.js`
- `stop()` captures `stoppedAt` BEFORE cleanup removes record (fixes InstanceNotFoundError on normal stop)
- `_handleUnexpectedExit()` treats exit during `STOPPING` as expected (not unexpected failure)
- Added `onTerminalEvent({type, browserInstanceId, profileId, ...})` DI hook for DB projection sync
- Terminal events fire for `unexpected_error` and `unexpected_exit` (but NOT expected stop)

### `src/services/browser-lifecycle.js`
- Unified `_resetProjectionToStopped(profileId, profileLogger, logQueries)` for all failure paths
- `runtime.start()` failure after `starting` state: resets `profiles.status` to `stopped`, clears PID, emits event
- Post-start errors (cookie/extensions/autologin) don't reset projection — browser stays running

### `src/api/browser.js`
- `GET /:id/status` delegates to `BrowserLifecycleService.getStatus()` (returns real opaque `browser_instance_id`, not `profile.id`)
- Public DTO: `{id, status, browser_instance_id}` — no PID/CDP/VNC/argv/stack

### `src/index.js`
- `runtime.reconcile()` called via `.then()` (no top-level await — CommonJS-incompatible)

### Tests
- `tests/unit/browser-runtime.test.js`: 27 behavioral tests (stop/exit/error/onTerminalEvent/isolation/cleanup)
- `tests/unit/browser-lifecycle.test.js`: 2 structural tests
- Removed source-text assertions from `browser-start-await.test.js`, `cdp-port-capture.test.js`, `browser-cleanup.test.js`

## Public DTO (status response)

```json
{ "id": "...", "status": "running", "browser_instance_id": "uuid-v4" }
```

No PID, CDP endpoint, VNC target, or process arguments.

## Internal record

```
browserInstanceId, profileId, ownerType,
state: starting|running|stopping|stopping|stopped|failed,
createdAt, startedAt, stoppedAt,
processIdentity?, cdpEndpoint?, streamTarget?, failure?
```

Internal fields never leave trusted boundary.

## Verification

Targeted (63 tests across 6 files):
```bash
npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-start-await.test.js tests/unit/cdp-port-capture.test.js tests/unit/browser-shutdown.test.js
# 63 passed
```

Acceptance criteria:
- [x] AC-01: normal stop and repeated stop/cleanup don't throw from premature record deletion; one profile doesn't stop another
- [x] AC-02: expected child exit during `stopping` is not `failed`; unexpected exit/error transitions only its own instance
- [x] AC-03: start failure after `starting`, unexpected exit/error, normal stop and shutdown leave `profiles.status = stopped` and `pid = NULL`
- [x] AC-04: `GET /:id/status` returns real opaque `browser_instance_id` or `null`; no PID/CDP/VNC/argv
- [x] AC-05: entry point loads in CommonJS; `reconcile()` called on startup; in-memory limitation documented
- [x] AC-06: affected tests verify behavior of production modules; no `ws_endpoint` requirements
- [x] AC-07: concurrent start of same profile doesn't create duplicate child; boundaries preserved
- [x] AC-08: docs/result match verified fact; scope not extended; `git diff --check` succeeds

## Limitations

- `LocalXvfbRuntime` with real Xvfb/noVNC is NOT this runtime — separate task
- DB-backed `browser_instances`/`profile_leases`, restart recovery — separate tasks
- Source-level tests in `browser-start-await.test.js` and `cdp-port-capture.test.js` kept as behavioral (not source-text) assertions
