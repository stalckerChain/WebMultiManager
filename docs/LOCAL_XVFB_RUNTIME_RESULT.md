# LocalXvfbRuntime Result

| Field | Value |
|---|---|
| Task ID | WMM-20260919-01 |
| Revision | 1 |
| TASK SHA | `6ceb4fb6f193ca5a151c5bfd625972d99d6dc700` |
| Branch | `main` |
| Base commit | `6ceb4fb` (code base `91097f8`) |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |
| Result status | `BLOCKED` (AC-08: no Linux smoke binaries on this machine) |

## Goal

Production Linux composition uses `LocalXvfbRuntime` instead of the
temporary `CurrentProcessBrowserRuntime`: one profile start creates an
isolated headful chain `Xvfb (private display) -> CloakBrowser (same
DISPLAY, private loopback CDP) -> x11vnc (loopback-only) -> websockify
(loopback-only WS target)`. `running` requires all four readiness probes.
Public DTOs/events/logs expose no PID/display/CDP/VNC/WS/argv/path/stack/
credential data. Lifecycle/projection ownership from WMM-20260917-01 is
preserved.

## Changes

### `src/runtime/browser-runtime.js`

- Added `RuntimeErrorCode.RUNTIME_UNSUPPORTED_PLATFORM` and
  `RUNTIME_RESOURCE_EXHAUSTED` with typed errors
  `RuntimeUnsupportedPlatformError` / `RuntimeResourceExhaustedError`
  (safe messages, empty details).

### `src/runtime/local-xvfb-config.js` (new)

- Single runtime-specific config resolver `resolveLocalXvfbConfig(env)`:
  `MM_XVFB_BIN` (`Xvfb`), `MM_X11VNC_BIN` (`x11vnc`),
  `MM_WEBSOCKIFY_BIN` (`websockify`), display range `99..199`, private TCP
  range `13000..13999`, screen `1280x800x24`, start/stop budgets
  `30000/15000` ms. Strict validation (integers, ranges, `WIDTHxHEIGHTxDEPTH`,
  no shell metacharacters in binary names).
- `preflightLocalXvfb()` verifies platform/config/executables/browser
  binary/capacity before any reservation or spawn; returns safe codes only.

### `src/runtime/local-xvfb-allocator.js` (new)

- Scoped `LocalXvfbAllocator`: one display + three distinct ports per
  instance, in-memory reservations plus real OS collision probes
  (`/tmp/.X11-unix/X<N>`, loopback TCP connect), bounded retry, deterministic
  sweep fallback, typed `RUNTIME_RESOURCE_EXHAUSTED` on exhaustion, explicit
  per-instance `release()` / `clear()`. Never fixed `:99`/`9222`/`5900`/`6080`.

### `src/runtime/local-xvfb-runtime.js` (new)

- `LocalXvfbRuntime extends BrowserRuntime` reusing `BrowserInstanceRegistry`,
  the terminal-event contract and bounded idempotency semantics
  (`MAX_TERMINAL_RESULTS = 128`, FIFO).
- Start order exactly `Xvfb -> display -> browser -> CDP (trusted client
  probe, TCP alone insufficient) -> x11vnc -> listener -> websockify ->
  listener`; `running` only after all succeed; internal `cdpEndpoint`
  (`http://127.0.0.1:<port>`) and `streamTarget` (`ws://127.0.0.1:<port>`)
  written only then. Terminal/stopped/failed records reject endpoint reads
  with `InstanceNotFoundError`.
- Spawn: `shell:false`, explicit argv, `detached:true` process groups,
  loopback-only bindings, sanitized env (secret keys stripped, `DISPLAY`
  never inherited — set only for browser/x11vnc; global `process.env`
  untouched). `stripInfrastructureArgs()` removes legacy
  `--remote-debugging-port=0`, `--remote-debugging-address`, `--headless*`,
  `--display=`, `--no-sandbox`, `--disable-gpu`; exactly one effective
  `--remote-debugging-port=<allocated>` + `--remote-debugging-address=
  127.0.0.1` is appended.
- Partial-start failure: only its record `failed`, strict reverse teardown,
  reservations released, exactly one identity-bearing terminal event before
  identity is discarded, persistent profile untouched (no `rm`, no
  `SingletonLock` removal).
- Crash: any component `error`/`exit` after running fails only its instance,
  one safe terminal event, scoped reverse cleanup; second exit during cleanup
  is expected and ignored (no duplicate event, no unhandled rejection).
- `stop()`: `running -> stopping -> stopped` in reverse order (websockify,
  x11vnc, browser via bounded CDP `Browser.close` then TERM/KILL of its own
  groups, Xvfb); no `pkill`/`killall`/global ports. Repeat stop before
  cleanup returns the cached `StopResult` with no second signal; `cleanup()`
  idempotent; post-cleanup stop is `InstanceNotFoundError` (HTTP stop of a
  stopped profile keeps the compatible `409` via the service).
- `coordinatedShutdown()`: blocks new starts, snapshots managed instances,
  `allSettled` scoped stops, per-instance `shutdown` terminal details for
  lifecycle projection, clears allocator/registry/timers/cache,
  single-flight, never closes DB.
- Imports no Express/DB/router.

### `src/runtime/index.js`

- `createBrowserRuntime()` defaults to `LocalXvfbRuntime` (real CDP client,
  config, allocator; `kind`/`platform`/`spawnFn`/`readiness` injectable).
  `CurrentProcessBrowserRuntime` only via explicit `kind: 'current-process'`
  for compatibility and focused legacy tests — never a silent fallback.

### `src/services/browser-lifecycle.js`

- `_buildArgs()` no longer emits `--remote-debugging-port=0`; application
  args only, infrastructure flags owned exclusively by the runtime.
  DB projection, post-start order (CDP -> cookies -> extensions -> autologin)
  and `transitionProfileToStopped()` ownership unchanged.

### `src/api/errors.js`, `src/api/browser.js`

- Added `serviceUnavailable` (503). `mapLifecycleError()` maps
  `RUNTIME_UNSUPPORTED_PLATFORM` and `RUNTIME_RESOURCE_EXHAUSTED` to safe
  `503` without internals. Public DTOs unchanged.

### Tests

- `tests/unit/local-xvfb-runtime.test.js` (new, 27 behavioral tests with
  injected spawn/readiness/process-group doubles): happy path
  (order/readiness/isolation/loopback/headful/DTO whitelist), env
  sanitization, infra-flag stripping, two-instance isolation, collision
  retry, exhaustion, partial-start at every step (reverse order asserted via
  signal pids), crash of every component, idempotency/bounded cache,
  shutdown (single-flight/allSettled/projection details), platform gate,
  factory default, no-Express/DB imports.
- `tests/integration/local-xvfb-runtime.smoke.test.js` (new, opt-in only):
  gated exactly by `LOCAL_XVFB_RUNTIME_SMOKE=1`; fails closed with a clear
  reason when Linux/binaries/CloakBrowser are absent; never runs in ordinary
  `npm test`; disposable temp root only; loopback-only asserts; no
  endpoint/credential output.
- Updated: `browser-runtime.test.js` (production-default assertion),
  `browser-composition.test.js` (legacy singleton path pinned to explicit
  `kind: 'current-process'`), `browser-start-await.test.js` (service emits no
  infra flags; runtime owns them).

### Docs

- `docs/DEPLOY.md`: runtime prerequisites, configuration table, preflight,
  explicit no-public-CDP/VNC statement.
- `docs/API.md`: observed `503` mapping for the two new runtime errors;
  DTOs unchanged.
- `CHANGELOG.md`: Unreleased entry (see below).

## Production-caller inventory (verified before change)

| Symbol | Production callers |
|---|---|
| `createBrowserRuntime`/`getBrowserRuntime`/`getRuntime` | `src/browser-composition.js`, `src/runtime-provider.js`, `src/bootstrap.js` (lazy), `src/api/browser.js` (via provider) |
| `CurrentProcessBrowserRuntime` | `src/runtime/index.js` only (now behind `kind`) + unit tests |
| `getCdpPort` | `src/api/browser.js` (`type`, `zerion-login`, compat), `src/cdp/profile-tabs.js` |
| `getStreamTarget` | none (internal only, no new route) |
| `coordinatedShutdown` | `src/bootstrap.js` shutdown handler, `src/api/browser.js` `POST /shutdown` |
| `stopProfile` | `src/api/browser.js`, `src/api/internal.js`, `src/api/runs.js`, `src/executor/launcher.js`, `src/executor/index.js` (via options) |
| `BrowserLifecycleService` | `src/browser-composition.js`, `src/runtime-provider.js`, `src/api/browser.js` |

No caller needed changes: provider trust boundary (`getCdpPort` from the
active record) and singleton composition work unchanged with Local runtime.

## Verification (factual)

```
node --version                              # v26.8.1
npm --version                               # 11.19.0
npm test -- 6 required files                # 55 passed
npm test -- local-xvfb-runtime              # 27 passed
npm test -- browser-start-await + cdp-port  # 10 passed
npm test -- executor/queue + profile-launch # 27 passed, 5 skipped
npm test -- api-real + websocket            # 77 passed, 1 skipped
npx vitest run (full)                       # 1042 passed, 7 skipped, 6 failed
                                            # failures are pre-existing baseline:
                                            # extensions.test.js (1) + profile-path.test.js (5),
                                            # proven identical on pristine HEAD via git stash
npm --prefix gui run build                  # exit 0, built in ~9s
npm run lint                                # 0 errors, 73 warnings (baseline)
npm run typecheck                           # pre-existing TS18003 (no TS inputs), unchanged
node --check src/index.js                   # OK
CommonJS parse                              # OK
git diff --check                            # clean
LOCAL_XVFB_RUNTIME_SMOKE=1 npm test -- smoke # fails closed: no Xvfb/x11vnc/websockify/CloakBrowser here
```

## Acceptance criteria

| AC | Status | Evidence |
|---|---|---|
| AC-01 | done | factory default is Local; non-Linux start typed `503`, no spawn/record; injection works |
| AC-02 | done | distinct private display/CDP/VNC/WS; exact order + 4 probes before `running`; loopback-only; headful |
| AC-03 | done | scoped stop/crash/cleanup/shutdown; two-instance tests; idempotency + bounded cache preserved |
| AC-04 | done | every partial/crash path reverses, releases, preserves profile/lock, one safe event, no unhandled rejection |
| AC-05 | done | no Express/DB imports; DTO/event/log leak tests; trusted CDP internal only |
| AC-06 | done | 27 Local + updated legacy behavioral tests, production modules with doubles, no placeholders |
| AC-07 | done | no gateway/UI/leases/schema/deps/version/Docker changes; no global kill or profile/lock deletion |
| AC-08 | **BLOCKED** | no Xvfb/x11vnc/websockify/CloakBrowser on this machine; smoke fails closed, not faked |
| AC-09 | done | docs/CHANGELOG match actual checks; `git diff --check` clean; no secrets/artifacts |

## Limitations

- Real Linux smoke (`AC-08`) not executed here: `which Xvfb x11vnc
  websockify` empty, no `~/.cloakbrowser`. Result is `BLOCKED`, not
  `READY_FOR_REVIEW`, until the designated Linux machine runs
  `LOCAL_XVFB_RUNTIME_SMOKE=1 npm test --
  tests/integration/local-xvfb-runtime.smoke.test.js`.
- Proxy credentials in `--proxy-server=` args are pre-existing lifecycle
  behavior, intentionally untouched (separate security task).
- `reconcile()` stays in-memory (`{ resetCount: 0 }`); DB leases/instances,
  recovery, stream gateway and deployment automation remain out of scope.
- Untracked `cookies.txt` and `~/` in the working tree are foreign files,
  not part of this task.
