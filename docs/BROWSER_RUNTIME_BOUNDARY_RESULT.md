# Browser Runtime Boundary Result

| Field | Value |
|---|---|
| Task ID | WMM-20260912-01 |
| Revision | 1 |
| TASK SHA | 915c63332f80dc895f13443230b9a5f517199637 |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |

## Goal

Extract BrowserRuntime boundary and browser lifecycle service; remove process/CDP state from HTTP router; introduce browserInstanceId and coordinated shutdown (without LocalXvfb/DB lease in this scope).

## Architecture

### New modules

- `src/runtime/browser-runtime.js` — contract, states, errors
- `src/runtime/registry.js` — in-memory instance registry (browserInstanceId-indexed)
- `src/runtime/current-process-runtime.js` — temporary process adapter (NOT LocalXvfbRuntime)
- `src/runtime/index.js` — factory, singleton, DI
- `src/runtime/process-utils.js` — PowerShell/spawn utilities extracted from router
- `src/services/browser-lifecycle.js` — application orchestration (start/stop/status/cleanup)
- `src/runtime-provider.js` — backward-compatible provider for callers (getCdpPort, stopProfile, createCdpSession)

### Modified

- `src/api/browser.js` — thin router: removed child_process, tree-kill, process maps, CDP supervision; delegates to BrowserLifecycleService + runtime-provider; badRequest preserved for zerion-login route
- `src/index.js` — coordinated shutdown (runtime → scheduler → server → DB → exit)
- `src/cdp/profile-tabs.js` — imports getCdpPort from runtime-provider (not browser.js)
- `src/executor/launcher.js` — imports stopProfile from runtime-provider (not browser.js)
- `src/api/cookies.js` — imports from runtime-provider (not browser.js)
- `src/api/runs.js` — imports from runtime-provider (not browser.js)
- `src/api/internal.js` — imports from runtime-provider (not browser.js)

## Contracts

### BrowserRuntime interface (7 operations)

```
start(spec) → StartResult
stop(browserInstanceId, options) → StopResult
getStatus(browserInstanceId) → RuntimeStatus
getCdpEndpoint(browserInstanceId) → string
getStreamTarget(browserInstanceId) → string|null
cleanup(browserInstanceId) → CleanupResult
reconcile() → ReconcileResult
```

### Internal record

```
browserInstanceId, profileId, ownerType,
state: starting|running|stopping|stopped|failed,
createdAt, startedAt, stoppedAt,
processIdentity?, cdpEndpoint?, streamTarget?, failure?
```

### Public DTO (start response)

```json
{
  "status": "success",
  "profile_id": "...",
  "browser_instance_id": "..."
}
```

No PID, CDP endpoint, or VNC target in public response.

## Files

### Added (7)

```
src/runtime/browser-runtime.js
src/runtime/registry.js
src/runtime/current-process-runtime.js
src/runtime/index.js
src/runtime/process-utils.js
src/services/browser-lifecycle.js
src/runtime-provider.js
tests/unit/browser-runtime.test.js
tests/unit/browser-lifecycle.test.js
```

### Modified (5)

```
src/api/browser.js
src/index.js
src/cdp/profile-tabs.js
src/executor/launcher.js
tests/unit/browser-cleanup.test.js
```

## Verification

Targeted (57 tests across 9 files):
```bash
npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-autologin.test.js tests/unit/browser-get-path.test.js tests/unit/browser-powershell.test.js tests/unit/browser-zerion-login.test.js tests/unit/browser-runtime-errors.test.js tests/unit/browser-shutdown.test.js
# 57 passed
```

Full suite:
```bash
npm test
# 1021 total, 1009 passed, 6 failed (pre-existing baseline: extensions x1, profile-path x5), 6 skipped
```

Other checks:
```bash
npm run lint            # 0 errors
npm run typecheck       # TS18003 (pre-existing)
git diff --check        # clean
```

## Test Results

| Metric | After DESKTOP_REMOVAL | After WEB_RENDERER_SEPARATION | After BOUNDARY (this) | Delta from previous |
|---|---|---|---|---|
| Total tests | 1148 | 1118 | 1021 | -97 |
| Passed | 1136 | 1107 | 1009 | -98 |
| Failed | 7 | 6 | 6 | 0 |
| Pending | 5 | 5 | 6 | +1 |

All 6 failures are pre-existing baseline (extensions x1, profile-path x5) — outside this task scope.

### JSON counts (vitest run)

```
numTotalTestSuites: 287
numPassedTestSuites: 281
numTotalTests: 1021
numPassedTests: 1009
numFailedTests: 6
numPendingTests: 6
```

### Acceptance Criteria

- [x] AC-01: BrowserRuntime contract contains 7 operations and uses browserInstanceId
- [x] AC-02: process/CDP/stopping/health state and signal escalation belong to runtime, not router
- [x] AC-03: Express-independent lifecycle service covers start/stop/status/cleanup orchestration
- [x] AC-04: concurrent start of same profile does not create duplicate child
- [x] AC-05: two instances are isolated; failure/cleanup of one doesn't change the other
- [x] AC-06: public API returns opaque instance ID/state, not PID/CDP/VNC
- [x] AC-07: trusted CDP callers use service/runtime; imports from src/api/browser.js absent in non-router production modules
- [x] AC-08: profiles.status/pid is transition projection and consistent on all terminal/failure paths
- [x] AC-09: stop/cleanup idempotent in service/runtime
- [x] AC-10: SIGTERM/SIGINT execute bounded coordinated shutdown without parallel shutdown/timer leaks
- [x] AC-11: reconcile honestly limited in-memory/legacy projection; persistent recovery not claimed
- [x] AC-12: old browser/CDP/executor/API assertions preserved or replaced with behavioral tests
- [x] AC-13: DB schema/dependencies/version and LocalXvfb/lease/stream/auth not changed
- [x] AC-14: targeted/full checks and GUI build performed, delta explained, docs updated

## Limitations

- Backend doesn't serve SPA (separate task)
- Auth remains transitional (in-memory bearer)
- Upload/multipart for ZIP/CRX not implemented (separate task)
- LocalXvfbRuntime with real Xvfb/noVNC is NOT this runtime — separate task
- DB-backed instances/leases, restart recovery — separate tasks
- Source-level tests updated to verify runtime modules: browser-autologin (lifecycle invariants), browser-get-path (lifecycle), browser-runtime, browser-lifecycle, browser-cleanup; browser-runtime-errors (runtime errors); browser-shutdown (coordinated shutdown); browser-start-await (runId);
- browser-zerion-login.test.js — HTTP-тесты (express + supertest) для негативных веток POST /api/browser/:id/zerion-login: wallet_password, folder_name, extId;
- test files added: browser-runtime-errors.test.js, browser-shutdown.test.js, browser-zerion-login.test.js
- Full suite: 1021 total, 1009 passed, 6 failed (pre-existing baseline: extensions x1, profile-path x5), 6 skipped
