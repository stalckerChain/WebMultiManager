# TASK - Manual browser lifecycle and profile lease through user runtime

| Field | Value |
|---|---|
| Task ID | WMM-20260922-03 |
| Revision | 1 |
| Status | Approved, ready for implementation |
| Branch | main |
| Verified base commit | 5710f1edd32c73dc3266e8d780d8526e6f3e8efd |
| Required predecessor | WMM-20260922-02 accepted: authenticated profile management through session-derived per-user Docker runtimes; final Linux Docker smoke 77/77 PASS |

Commit and push only this task's implementation to origin/main. Do not change
dependencies, lock files, version metadata, Docker security model, provisioner
protocol, runtime image topology, container-per-user model, reverse proxy/TLS,
resource-limit policy, shared automation mount, proxy/extension management,
cookies, scheduler/automation, browser stream gateway/noVNC UI, CDP exposure,
or self-service administration.

Docker is mandatory. Production execution is only:

    web browser -> authenticated control plane -> current user's runtime container
      -> LocalXvfbRuntime -> Xvfb -> CloakBrowser -> x11vnc -> websockify

Control plane and host MUST NOT launch CloakBrowser/Xvfb for a user. Each user
has one isolated runtime container; its browser processes, SQLite data,
profiles, leases and internal endpoints belong only to it.

## 1. Goal

Deliver the first complete manual browser lifecycle vertical slice. A logged-in
web user can start, observe and stop one browser session for one own profile.
The operation is authenticated at control plane, routed only to that user's
running runtime container, and executed there through the existing
BrowserRuntime / LocalXvfbRuntime boundary.

The slice makes profile exclusivity durable: one profile has at most one active
lease. A second manual Start must never launch a second browser, including
concurrent requests or a runtime restart. Stop and every failed-start path do
scoped cleanup and release the lease only after a terminal cleanup result.

Reuse rather than rewrite:

- src/services/browser-lifecycle.js;
- src/runtime/browser-runtime.js, local-xvfb-runtime.js, allocator, config,
  and registry;
- safe lifecycle behavior from src/api/browser.js;
- existing runtime profile SQLite and existing Profiles UI.

The public surface is a narrow typed adapter, not exposure of the legacy
runtime browser router or a generic HTTP proxy.

## 2. User-visible result

For a logged-in user with explicitly running runtime and an own profile:

1. Profiles shows derived lifecycle state for every own profile.
2. Start begins a session for a stopped profile.
3. UI observes starting, then running, or safe terminal failed. Running means
   Xvfb, CloakBrowser, CDP and internal stream target are ready, not merely
   that a PID exists.
4. Stop is safe to repeat and reaches stopped.
5. Browser data remains in persistent runtime volume for next start and after
   runtime recreation.
6. UI never receives Docker/container data, filesystem path, PID, display,
   port, CDP/VNC/websockify URL, process argv, runtime token, proxy credential
   or raw runtime error.

This task does not provide browser viewing. x11vnc and websockify start as
internal runtime components, but no stream ticket, WebSocket bridge, noVNC
route/iframe, browser page, clipboard or public VNC/CDP link is implemented.
The secured stream gateway/noVNC integration is the next task.

## 3. Scope

### 3.1 Public API

Implement only these authenticated control-plane routes:

    POST /api/v1/profiles/:profileId/browser/start
    POST /api/v1/profiles/:profileId/browser/stop
    GET  /api/v1/profiles/:profileId/browser/status

profileId is a validated UUID. Each operation maps to one literal internal
runtime method/path. Browser input cannot choose a user, instance ID,
container, host, port, method, header, token or upstream path.

Internal path names are implementation detail, but must be a small literal
allowlist protected by runtime Bearer authentication and must delegate to the
existing lifecycle service. Do not publish inherited /api/browser/* wholesale.

### 3.2 Runtime lifecycle and persistence

Inside each user runtime:

- production path is LocalXvfbRuntime on Linux in Docker;
- use established order Xvfb -> CloakBrowser -> x11vnc -> websockify;
- retain loopback/internal-only listeners, allocator and bounded runtime logs;
- persist browser-instance and profile-lease state in this runtime SQLite
  volume, never in control-plane SQLite;
- acquire/release the manual lease atomically;
- connect lifecycle/runtime terminal events so all paths reach persisted
  terminal state;
- reconcile unfinished instance/lease records during runtime boot before
  accepting lifecycle operations.

### 3.3 Renderer migration

Migrate gui/src/renderer/stores/browser.js and only existing Profile controls
needed for Start/Stop/Status. Use the shared authenticated control-plane client
exclusively. Show compact status in existing Profiles UI; do not redesign it.

### 3.4 Explicit exclusions

1. Stream gateway, stream ticket, noVNC view, WebSocket forwarding, reconnect,
   clipboard and all endpoint disclosure.
2. Browser type/clean, bulk browser actions, CDP commands, cookie injection,
   autologin, account setup, synchronizer, matrix and desktop multi-control.
3. Automation leases/runs/scheduler. Data may support ownerType, but this task
   creates only manual leases.
4. Proxy/extension CRUD, cookies, profile CRUD/fingerprint redesign.
5. Generic routing, direct renderer-to-runtime calls, runtime host ports,
   Docker socket, no-sandbox, privileged containers or changed seccomp.

## 4. State, lease and recovery contract

### 4.1 Persisted browser instance

Persist one record per start attempt with at least:

    browserInstanceId  UUID generated server-side
    profileId          existing profile UUID
    ownerType          manual
    ownerId            opaque session/user-operation identity, never cookie/token
    state              starting | running | stopping | stopped | failed | orphaned
    startedAt, updatedAt, stoppedAt/failedAt
    runtimeType        LocalXvfbRuntime
    failureCode        stable safe code or null

Process identity/display/ports/CDP/stream target may be persisted only as
runtime-private reconciliation metadata. They are never public or audited.

Legal states:

    starting -> running -> stopping -> stopped
        |          |          |
        +-------> failed <----+
    orphaned -> stopping -> stopped
    orphaned -> failed

Running is written only after full readiness: browser live, expected CDP
responds, display exists, internal stream target accepts, and profile directory
is writable. Terminal records use a bounded documented retention count/time.

### 4.2 Persisted profile lease

Create profile_leases, or an unambiguous equivalent, in runtime SQLite:

    profileId           unique among non-terminal leases
    ownerType           manual
    ownerId             opaque identity
    browserInstanceId
    state               acquiring | active | releasing | failed
    acquiredAt, heartbeatAt, releasedAt/updatedAt

Invariant: at most one non-terminal lease for a profile in one runtime.
Enforce it in SQLite by partial unique index or equivalent transaction-safe
constraint, never merely an in-memory Map or check-then-insert.

Rules:

1. One DB transaction validates local profile ownership, creates instance
   starting and acquires manual lease. Only then may runtime.start run.
2. Conflicting/retried Start returns 409 PROFILE_BUSY. It does not spawn,
   allocate a resource, replace lease or reveal owner data.
3. Stop transitions lease/instance to releasing/stopping, does scoped cleanup,
   commits terminal state, then removes/releases lease in final transaction.
   A lease never disappears before cleanup.
4. Every failed start performs reverse-order cleanup, writes failed, releases
   lease, preserves browser profile data and permits later Start.
5. Profile delete and data clean reject active/non-terminal lease with existing
   safe profile conflict behavior. Do not add public clean endpoint.
6. Manual cannot seize automation-shaped lease fixture and no automation
   placeholder can seize manual lease.

### 4.3 Boot/restart reconciliation

Before runtime lifecycle routes accept traffic:

1. Load every non-terminal instance/lease record.
2. Prove expected process ownership/health via runtime registry identity; row
   age or bare PID is not proof.
3. Proven healthy instance restores running with lease. Proven dead instance
   gets scoped cleanup if needed, safe terminal state, then lease release.
4. Unprovable ownership becomes orphaned; attempt recorded scoped cleanup,
   settle terminally, then release lease.
5. Reconciliation is idempotent and never uses pkill, broad process scans,
   wildcard deletion or lock-file deletion.

Container recreation keeps /data and /logs, not processes. Unfinished old
instances settle safely; persistent profile data remains and may start again.
Do not promise browser process survival across container recreation.

## 5. Public routing and DTO contract

### 5.1 Mandatory control-plane rules

For all three routes:

1. Require server session. Start/Stop require existing valid CSRF before
   registry/upstream work.
2. Derive user only from req.cpUser.user_id.
3. Require user runtime registry state running; otherwise return 409
   RUNTIME_NOT_READY, make no upstream call and never implicit ensureRuntime.
4. Derive runtime-suffix hostname and HMAC Bearer only in server code. Preserve
   private network, no host ports, agent false and bounded timeout.
5. Forward only fixed method/path, derived Authorization, Accept application
   json, JSON Content-Type if needed and Connection close. Never forward
   cookies, CSRF, Host, X-Forwarded headers or arbitrary browser headers.
6. Start/Stop accepts only empty JSON object, limited to 4 KiB. No query,
   redirects, upgrade, WebSocket or user-selected route.
7. Bound and validate upstream JSON before public serialization. Audit only
   operation, session-derived user ID, correlation ID and stable result.

### 5.2 Safe lifecycle DTO

All success responses use one safe shape; exact casing may follow existing API
but must be consistent and documented:

    {
      "profile_id": "uuid",
      "browser_instance_id": "uuid-or-null",
      "state": "starting|running|stopping|stopped|failed",
      "updated_at": "ISO-8601 timestamp",
      "failure": { "code": "SAFE_CODE", "message": "Safe message" }
    }

failure is absent/null unless failed. It never includes executable, argv, path,
host, port, token or raw lower-level error.

| Route | Success | Required result |
|---|---|---|
| Start | 202 starting, or 200 after bounded synchronous readiness | atomically obtain lease before launch; no infrastructure details |
| Stop | 202 stopping, or 200 stopped | idempotent; repeated/concurrent Stop returns safe current/terminal state |
| Status | 200 safe DTO | stopped existing profile without retained current instance returns stopped and null instance ID; no state creation |

Start must not wait indefinitely. Whichever completion mode is used, Status
must deterministically reveal final running/failed result.

### 5.3 Stable public errors

    { "error": { "code": "STABLE_CODE", "message": "Safe message" } }

| Condition | HTTP | Code |
|---|---:|---|
| Invalid/expired/disabled session | existing | existing auth code |
| Invalid CSRF for Start/Stop | existing | existing CSRF code |
| Runtime not running | 409 | RUNTIME_NOT_READY |
| Invalid UUID/body/query | 400 | INVALID_BROWSER_INPUT |
| Profile absent from current runtime | 404 | PROFILE_NOT_FOUND |
| Active/acquiring/releasing lease | 409 | PROFILE_BUSY |
| Known invalid local launch configuration | 409 | BROWSER_START_REJECTED |
| Runtime start/readiness/process failure | 503 | BROWSER_START_FAILED |
| Timeout/disconnect/malformed/oversized runtime response/bad runtime auth | 503 | RUNTIME_UNAVAILABLE |

Known profile UUID of another user always yields only PROFILE_NOT_FOUND; never
disclose existence, lease or running state in another runtime.

## 6. Implementation steps

1. Add typed literal lifecycle operations to src/control-plane/runtime-gateway.js
   while preserving accepted health/profile routes/tests. Do not export generic
   forwarding to control-plane routes.
2. Add only three routes to src/control-plane/routes.js; router owns
   auth/CSRF/input/public DTO, gateway bounded HTTP, runtime state.
3. Add narrow runtime-internal Bearer-authenticated lifecycle adapter if needed.
   It delegates to browser-lifecycle and LocalXvfbRuntime, never exposing
   legacy type/clean/cookie/autologin endpoints.
4. Add runtime SQLite migration/query layer for instance/lease tables and
   transaction-safe uniqueness. Existing profiles/control-plane DB unchanged.
5. Make concurrent Start/Stop safe, wire terminal events and implement
   awaitable/idempotent boot reconciliation.
6. Keep all spawn/stop behavior in runtime. No router shell command, direct
   child-process outside runtime boundary, global kill or broad cleanup.
7. Migrate renderer browser store/Profile controls. Use v1 routes only, CSRF
   for mutation, bounded polling if needed, safe errors. Remove direct
   /api/browser calls from renderer bundle.
8. Do not add Open/Stream action. Legacy control may show neutral unavailable
   state only if it sends no request.
9. Add tests, Linux smoke checks and factual docs after verification.

Expected areas: control-plane routes/gateway, narrow runtime adapter, runtime
SQLite migration/query, lifecycle/runtime wiring, renderer browser store/Profiles
components, tests, scripts/control-plane-provisioning-smoke.sh and factual docs.
Explain unexpected production file in result report.

## 7. Verification

### 7.1 Required automated checks

    npm test
    npm run lint
    node --check src/control-plane/routes.js
    node --check src/control-plane/runtime-gateway.js
    node --check src/services/browser-lifecycle.js
    node --check src/runtime/local-xvfb-runtime.js
    node --check src/core/app.js
    node --check scripts/webmm-control-plane.js
    node --check scripts/webmm-provisioner.js
    docker compose config --quiet
    git diff --check

Focused tests MUST prove:

1. Exact literal upstream method/path and derived Bearer/alias; injection via
   params/body/query/header cannot alter routing.
2. Session/CSRF failure precedes registry/upstream contact.
3. Not-ready runtime does not auto-provision or affect another user.
4. Start records one durable lease before launch and reaches running only after
   simulated full readiness.
5. Parallel Start of one profile yields one launch/lease and one 409 PROFILE_BUSY.
6. Two profiles have independent scoped resources/cleanup.
7. Every component/readiness failure cleans reverse-order, records failed,
   releases lease, preserves data and permits retry.
8. Sequential/concurrent Stop is idempotent, scoped and releases after stop.
9. Crash/boot reconciliation settles stale/orphan state without duplicate
   lease/instance or broad kill; recreation retains data, not process.
10. Active lease blocks profile delete; manual cannot take automation fixture.
11. DTO/errors include no process/display/port/CDP/VNC/websockify, path/argv,
    credential/token, Docker metadata or raw error.
12. Users A/B lifecycle only own profiles; A with B UUID gets PROFILE_NOT_FOUND
    and no contact to B runtime.
13. Renderer uses v1 routes only, sends CSRF, stores no runtime token and makes
    no direct legacy/stream request.
14. Existing profile gateway, health, lifecycle and LocalXvfbRuntime tests pass.

### 7.2 Mandatory final Linux Docker smoke

Extend scripts/control-plane-provisioning-smoke.sh; do not replace it with an
unrun harness. Outside target Linux Docker host it remains exactly
BLOCKED: Linux Docker host required with no side effects. On final SHA preserve
all 77 accepted checks and prove:

1. Create A/B, explicitly ensure both runtimes, create one profile each, start
   both through public API only, and expose no host runtime port.
2. Sanitized in-container proof confirms Xvfb, CloakBrowser/CDP and
   x11vnc/websockify readiness for each; do not print endpoint, argv, token,
   cookie or credential.
3. Status returns only safe DTO. A cannot status/start/stop B known ID.
4. Concurrent Start on same profile creates one instance/lease and one
   PROFILE_BUSY; Stop leaves no scoped resource leak.
5. Stop A is idempotent and releases A only; B continues. A restart survives
   explicit runtime stop/recreate with persistent profile state.
6. Forced component/readiness failure does scoped cleanup, terminal failure,
   lease release and later normal Start.
7. Unfinished persisted lease through restart is reconciled safely, permits new
   Start and cannot touch B.
8. Missing CSRF, malformed UUID/body/query/header injection, stopped runtime,
   malformed upstream response and direct host runtime access fail safely.
9. Output/logs/report contain no cookie, CSRF/runtime token, proxy credential,
   endpoint, argv, raw inspect/container ID or stack trace; teardown scoped.

Record total pass/fail/skip, final SHA, command, Linux/Docker/Compose versions,
image refs/digests and seccomp SHA. Unexplained failure, skipped Linux proof,
leak or security regression blocks acceptance.

## 8. Acceptance and documentation

Ready for architect review only when:

1. Web user Start/Status/Stop reaches only own Docker runtime and LocalXvfbRuntime.
2. One active lease per profile is transactionally enforced in runtime SQLite;
   terminal/failure/reconciliation paths settle it safely.
3. No direct renderer-runtime traffic, generic proxy, user-selected upstream,
   credential/internal endpoint/host port/Docker socket/security-policy leak.
4. Internal x11vnc/websockify readiness exists; no stream is publicly exposed.
5. Profile data survives runtime recreation; process survival is not claimed.
6. Automated checks and final Linux Docker smoke pass on final SHA.
7. Update factual docs:
   - docs/API.md: routes, DTO/errors/lease and no stream access;
   - docs/DEPLOY.md: internal topology, persistence, no public VNC/CDP/
     websockify ports and smoke procedure;
   - README.md, ToDo.md, CHANGELOG.md: completed slice and remaining stream
     gateway/noVNC, automation lease, proxy/extensions/cookies;
   - result report: task/final/evidence SHA, sanitized evidence,
     environment/images/seccomp and totals.
8. Developer report states READY_FOR_REVIEW; only architect later accepts.

Done means scoped implementation and factual docs only: no generated smoke
artifacts, secrets, unrelated refactors or uncommitted work.
