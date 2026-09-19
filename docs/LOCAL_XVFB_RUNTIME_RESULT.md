# LocalXvfbRuntime Result

| Field | Value |
|---|---|
| Task ID | WMM-20260919-01 |
| Revision | 2 |
| TASK SHA | `6b0593a960d87b6fa685359ab9d808ef40b7ad2a` |
| Previous TASK SHA | `6ceb4fb6f193ca5a151c5bfd625972d99d6dc700` |
| Previous result | `0a5aab6e4cc0e054a22c2b26a9f81dadc66e15ee` (not accepted, see §4 of TASK rev 2) |
| Branch | `main` |
| Base commit | `6b0593a` (code base includes `0a5aab6`) |
| Environment | Linux localai 7.1.9-arch1-2 / Node v26.8.1 / npm 11.19.0 |
| Result status | `BLOCKED` (AC-09: no Xvfb/x11vnc/websockify on this machine) |

## Goal

Close the LocalXvfbRuntime vertical slice: strict child-env allowlist, one
deterministic terminal transaction per crash, bounded post-allocation
collision retry with a fresh full chain, and a fully behavioural Local suite
(no source-text assertions, no arbitrary sleeps). Contracts from
WMM-20260917-01 (single composition root, registry source of truth,
identity-safe terminal events, lifecycle-owned projection, bounded
idempotent stop/cleanup/shutdown, opaque instance IDs, trusted in-process
CDP only) are preserved.

## Changes (revision 2, on top of `0a5aab6`)

### `src/runtime/local-xvfb-runtime.js`

- `sanitizeEnv()` builds env from an empty object: only nonempty `PATH`
  (binary lookup), `HOME` (browser/fontconfig home), `LANG`/`LC_ALL`/
  `LC_CTYPE` (locale rendering), `TZ` (timezone behavior),
  `XDG_RUNTIME_DIR` (X/socket runtime dir). `DISPLAY` is never inherited;
  CloakBrowser and x11vnc receive the instance-private value explicitly;
  global `process.env` is untouched. Exported `ALLOWED_ENV_KEYS`.
- Synchronous exit bookkeeping (`entry.exited`): the emitting child is
  marked exited immediately, so reverse teardown never waits for an `exit`
  event that already happened (`_terminateGroup`, `_waitForChildExit`).
- Exactly one terminal transaction per crash (`entry.terminal` +
  `terminalPromise`): mark failed, bounded cache, one identity-bearing
  terminal event while identity exists, reverse-stop of the remaining
  components, then removal of only this instance's listeners/timers/record/
  allocator tuple. Teardown exits are expected and suppressed.
- Deterministic seam `whenTerminated(browserInstanceId)`: resolves when the
  terminal transaction (or lifecycle release) fully settles; resolves
  immediately for an already-gone instance.
- Post-allocation race recovery: `start()` runs bounded chain attempts
  (`config.chainAttempts`). Each attempt owns one allocator tuple; on a
  concrete collision signal (`EADDRINUSE`/`RESOURCE_COLLISION` code or
  display/port-busy message from spawn, early exit/error, or readiness
  probe) the attempt's children are reverse-stopped, listeners/timers
  dropped, the tuple released, and the entire chain restarts from Xvfb with
  a fresh tuple — never reusing a child or mixing attempts. Generic
  browser/CDP/config errors never retry. Exhaustion of tuples/attempts
  throws typed `RUNTIME_RESOURCE_EXHAUSTED` with no child, active record or
  reservation leak. Exported `isCollisionSignal()`.

### `src/runtime/local-xvfb-config.js`

- Added `MM_RUNTIME_CHAIN_ATTEMPTS` (default `3`, validated `1..10`).

### `src/runtime/local-xvfb-allocator.js`

- Unchanged (tuple lifecycle already explicit; retry loop lives in runtime).

### Tests

- `tests/unit/local-xvfb-runtime.test.js` rewritten to 31 behavioural tests:
  env allowlist with seeded forbidden/allowed parent variables and exact
  per-component key asserts (parent env restored in `finally`); all crash
  waits via `await whenTerminated()` (zero arbitrary sleeps); post-
  allocation race (spawn `EADDRINUSE` retry with fresh chain, readiness
  `RESOURCE_COLLISION` retry, every-attempt collision exhausts typed with
  zero leak, generic failure never retries); production-composition
  boundary proof (real composition + real Local runtime, DTO key whitelist,
  opaque ID, one safe broadcast, PID cleared) — the forbidden
  `readFileSync` source-text test is removed with no replacement by
  inspection.

### Docs

- `docs/DEPLOY.md`: allowlist table note, `MM_RUNTIME_CHAIN_ATTEMPTS`,
  collision-retry policy.
- `docs/API.md`: unchanged (no public contract change in rev 2).
- `CHANGELOG.md`: rev-2 entry (see below).

## Production-caller inventory (re-verified, unchanged)

`createBrowserRuntime`/`getBrowserRuntime`: `browser-composition.js`,
`runtime-provider.js`, `bootstrap.js` (lazy), `api/browser.js` (via
provider). `getCdpPort`: `api/browser.js`, `cdp/profile-tabs.js`.
`getStreamTarget`: no production callers (internal only).
`coordinatedShutdown`: `bootstrap.js`, `api/browser.js` (`POST /shutdown`).
`stopProfile`: `api/browser.js`, `api/internal.js`, `api/runs.js`,
`executor/launcher.js`, `executor/index.js`. `BrowserLifecycleService`:
`browser-composition.js`, `runtime-provider.js`, `api/browser.js`. No caller
changes were needed.

## Verification (factual, this checkout)

```
node --version                     # v26.8.1
npm --version                      # 11.19.0
npm ci --no-audit --no-fund        # exit 0
npm --prefix gui ci --no-audit --no-fund  # exit 0
npm test -- 7 files §7.1           # 86 passed (local 31 + runtime 25 +
                                   # lifecycle 14 + cleanup 6 + shutdown 4 +
                                   # composition 3 + bootstrap 3)
npm test -- 7 files §7.2           # 114 passed, 6 skipped
                                   # (start-await 6 + cdp-port 5 + executor +
                                   # executor-queue + profile-launch +
                                   # api-real + websocket)
npm --prefix gui run build         # exit 0, built in ~8s
npm run lint                       # 0 errors, 73 warnings (baseline)
npm run typecheck                  # pre-existing TS18003 (no TS inputs), unchanged
node --check src/index.js          # OK
CommonJS parse                     # OK
git diff --check                   # clean
```

## Linux preflight + smoke (§8, this machine)

```
uname -a                           # Linux localai 7.1.9-arch1-2 x86_64
command -v Xvfb                    # absent -> BLOCKED
command -v x11vnc                  # absent -> BLOCKED
command -v websockify              # absent -> BLOCKED
~/.cloakbrowser/chromium-146.0.7680.177.5/chrome  # present, executable
LOCAL_XVFB_RUNTIME_SMOKE=1 npm test -- tests/integration/local-xvfb-runtime.smoke.test.js
                                   # 1 failed (fails closed: "required binary
                                   # missing: Xvfb"), 1 skipped — by design,
                                   # not faked
```

No packages were installed (out of scope). Smoke must run on the designated
Linux test server with all four binaries for the final result SHA.

## Acceptance criteria

| AC | Status | Evidence |
|---|---|---|
| AC-01 | done | Linux default Local; non-Linux typed `503`; explicit legacy `kind` only |
| AC-02 | done | 4-component chain, exact order, 4 probes before `running`; distinct resources |
| AC-03 | done | strict allowlist test: exact keys, DISPLAY placement, sentinel scan, env restore |
| AC-04 | done | stop/crash/partial/cleanup/shutdown isolated; `whenTerminated` deterministic; zero leak asserts |
| AC-05 | done | spawn/readiness collision retries fresh chain; exhaustion typed clean; generic never retries |
| AC-06 | done | composition DTO whitelist, safe broadcast, loopback-only endpoints; CDP internal |
| AC-07 | done | 31 green behavioural tests; no source-text/placeholder/sleep/skip tricks |
| AC-08 | done | §7 checks factual green except documented baselines (lint warnings, TS18003) |
| AC-09 | **BLOCKED** | Xvfb/x11vnc/websockify absent here; smoke fails closed; needs designated machine |
| AC-10 | done | exact SHAs/counts/env; `git diff --check` clean; no secrets/artifacts |

## Limitations

- Real smoke pending on a fully equipped Linux machine (see above).
- Pre-existing full-suite baseline failures (`extensions`, `profile-path`,
  environment-related, proven identical on pristine HEAD in rev 1) were not
  re-run in full here; all §7-required suites are green.
- Untracked `cookies.txt` and `~/` in the worktree are foreign files, not
  part of this task.
