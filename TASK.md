# TASK - Authenticated user-runtime REST gateway vertical slice

## 1. Passport

| Field | Value |
|---|---|
| Task ID | WMM-20260922-01 |
| Revision | 1 |
| Status | Accepted and closed by architect (2026-09-22) |
| Branch | `main` |
| Verified base commit | `7df86598d048944950bf24fff7e19083cbe4f51c` |
| Required predecessor | `WMM-20260921-01` accepted: authenticated control plane, restricted host provisioner, one isolated runtime per user, Linux Docker smoke `42/42 PASS` |

Commit and push only this task's implementation to `origin/main`. Do not change dependencies, lock files, GUI, profiles/proxies/browser CRUD semantics, BrowserRuntime, LocalXvfbRuntime, stream/noVNC, WebSocket, scheduler, executor, resource-limit policy, TLS/reverse proxy, database encryption, Kubernetes, remote workers, billing or user self-service administration.

## 2. Goal

Close the missing connection between a logged-in web user and the WebMM backend inside that same user's Docker runtime container.

The completed vertical slice exposes exactly one routed operation:

```text
GET /api/v1/runtime/health
```

It requires a valid control-plane web session. Control plane derives the user only from that session, reaches only the matching runtime through its private Docker network, authenticates with a per-runtime credential, and returns a small stable DTO. A web client must be unable to select another user, container, network, hostname, port, URL, method, request header or runtime API path.

This is a gateway foundation, not a generic reverse proxy and not profile/browser functionality. The next task may use this proven channel for profile APIs.

## 3. Current verified state

1. `scripts/webmm-control-plane.js` and `src/control-plane/routes.js` own web login/session/CSRF and lifecycle endpoints. `req.cpUser.user_id` is the only web identity source.
2. `src/provisioner/service.js` is the sole Docker Engine client. It creates one named runtime, data/log volumes and private bridge network per canonical `userId`; it never publishes a runtime port. Runtime HTTP binds `0.0.0.0:3000` only inside its container network namespace.
3. A provisioned runtime has only itself on `webmm-net-<suffix>`, therefore control plane cannot currently reach its API.
4. Runtime backend (`src/core/app.js`) protects `/health` and legacy per-user APIs with `Authorization: Bearer <API_TOKEN>`. Provisioner-created containers currently lack a control-plane-readable per-runtime credential.
5. Control-plane registry stores no Docker credentials or browser secrets. Do not add plaintext runtime tokens, Docker inspect output, IP addresses, hostnames or ports to SQLite, labels, logs, browser responses or CLI output.

## 4. Mandatory architecture

### 4.1 Network topology

For every user retain one private bridge network:

```text
web user -> HTTPS -> control-plane
                       |
                       v
             webmm-net-<user hash>
                 |- control-plane singleton (trusted member)
                 `- matching user runtime (alias: runtime)
```

Control plane joins every managed per-user network. A runtime joins only its own network. No two user runtimes share a network and no runtime port is published on host. Joining/disconnecting networks remains an allowlisted host-provisioner action; control plane never receives Docker socket.

Compose must assign the control-plane singleton fixed Docker name `webmm-control-plane` and exact labels:

```text
webmm.component=control-plane
webmm.managed-by=operator
webmm.gateway-contract=v1
```

Provisioner may inspect only that fixed name and must require those labels before connecting/disconnecting it. A same-named foreign or unlabelled container is `RUNTIME_CONFLICT` and must never join a user network. Browser input never contains a control-plane container identifier.

Every v1 runtime must have existing exact ownership labels plus:

```text
webmm.gateway-contract=v1
```

Its endpoint alias is literal `runtime`. Control plane reaches fixed `http://runtime:3000` only through the current user's network. It must not use Docker IP, host port, externally supplied hostname, browser DNS value or runtime container name.

### 4.2 Per-runtime service credential

Add required deployment secret `WEBMM_RUNTIME_AUTH_KEY`.

- It is operator-generated with at least 32 bytes entropy. It exists only in `/etc/webmm/provisioner.env` and ignored Compose environment for control plane. It is never committed or sent to a browser.
- Provisioner and control plane independently derive a runtime API token with Node `crypto` HMAC-SHA-256:

  ```text
  HMAC-SHA256(WEBMM_RUNTIME_AUTH_KEY, "webmm-runtime-api-v1\\0" + canonical userId)
  ```

  Encode the 32-byte result as lowercase hex. There is no fallback, random generation, shared token, database record, label or log. Missing/invalid/too-short key fails startup/ensure closed.
- Provisioner puts only this derived token into matching runtime `API_TOKEN`. Existing `src/api/auth.js` remains verifier; no web-session cookie is forwarded to runtime.
- Control plane derives it only in memory for the current session user and sends it only as `Authorization: Bearer <token>` privately. Never return, log, persist, use in argv, label or smoke report.
- A runtime can learn only its own token; it cannot derive another token and cannot reach another runtime network.

Use constant-time comparison where credentials are compared. A small shared trusted derivation module is permitted; it has no Express/Docker dependency and is not browser code.

### 4.3 Restricted gateway contract

Add only `GET /api/v1/runtime/health` to the control-plane router.

1. `requireSession` is mandatory. There is no `userId` input in parameter/query/header/body. This GET is read-only and needs no CSRF.
2. Read registry first. Missing row or state other than `running` returns `409`:

   ```json
   { "error": { "code": "RUNTIME_NOT_READY", "message": "Runtime is not running" } }
   ```

   It must not create/start/stop/reconcile a runtime.
3. Target is fixed: HTTP `GET`, hostname `runtime`, port `3000`, path `/health`, timeout five seconds. No path parameter, wildcard, generic proxy, redirect, arbitrary method/body/header forwarding, upgrade or WebSocket support.
4. Use Node built-in `http`. Bound response body to 16 KiB. Accept only a successful JSON object with `status === "ok"`; never relay upstream headers/body/errors verbatim.
5. Success is exactly `200 { "status": "ok" }`, with no endpoint, IP, port, container/runtime ID, labels or credential.
6. DNS/connect/timeout/malformed/oversized/non-2xx upstream maps to `503`:

   ```json
   { "error": { "code": "RUNTIME_UNAVAILABLE", "message": "Runtime service is unavailable" } }
   ```

   Audit only event, user ID, correlation ID and stable result code.
7. User A cannot target B by changing any input. Disabled/expired/absent session is rejected before any internal connection.

Do not expose legacy `/api/profiles`, `/api/browser`, proxies, cookies, extensions, logs, `/profile-info`, WebSocket, CDP, VNC or websockify. Do not change GUI/API client.

### 4.4 Provisioner lifecycle changes

Extend the existing allowlisted provisioner; do not expose raw Docker API or caller-supplied network/container target.

1. Under existing per-user lock, `ensureRuntime(userId)` must verify/create exact network/volumes, verify exact control-plane singleton, create/start exact v1 runtime with alias `runtime` and derived `API_TOKEN`, then connect singleton to that network. Repeated call, including already-connected case, is idempotent. Failure cleans only resources created by this call.
2. `reconcileRuntimes()` never creates/removes runtimes. For each exact existing managed runtime it may restore control-plane attachment to its exact labelled network after control-plane replacement/restart. Missing/foreign singleton fails closed; it cannot attach another container.
3. `removeRuntime(userId)` disconnects exact verified singleton from exact user network before deleting it. Existing label/registry safeguards remain and operation is idempotent. Never disconnect a foreign network.
4. Existing WMM-20260921-01 runtimes are v0 (no `webmm.gateway-contract=v1`, no derived explicit token). On next `ensureRuntime` for registry-owned user, safely migrate only an exact v0-owned container: retain exact data/log volumes and network, stop/remove only its container, create v1 container, attach singleton. Foreign/unlabelled/divergent collision is `RUNTIME_CONFLICT`; no automatic recreation. Persistent profile data survives.
5. Protocol remains an allowlist: no TCP listener, generic `connectNetwork`, `inspect`, `proxy`, `exec`, arbitrary Docker method or client-controlled params. Retain five existing request methods and strict schemas.

## 5. Deployment and configuration

1. `compose.yaml` remains self-contained, non-root and without source bind/Docker socket. Add `WEBMM_RUNTIME_AUTH_KEY` as required, singleton labels and `container_name: webmm-control-plane`; retain read-only root, `cap_drop: ALL`, `no-new-privileges`, loopback ingress and socket group.
2. `/etc/webmm/provisioner.env`, `.env.example`, service comments and `docs/DEPLOY.md` document the key name only, never a value. Missing key has clear fail-closed startup/ensure behavior.
3. Update `Dockerfile.control-plane` only if needed to ship trusted source. No runtime build dependency or source bind mount.
4. Never publish runtime `3000`, CDP, VNC, websockify or X11. The single-user compose file remains only a harness.

## 6. Data migration and rollback

- No control-plane SQLite schema change for runtime tokens. Registry remains lifecycle-only.
- v0-to-v1 recreation preserves verified data/log volumes and network, but intentionally replaces old arbitrary runtime API token.
- Rollback is code/image rollback after stopping affected v1 containers. Never use global cleanup, `prune`, wildcard deletion or delete per-user volumes. Pre-v1 image cannot route until recreated by approved lifecycle path.

## 7. Tests and Linux Docker smoke

Add focused tests using existing patterns. No source-text assertions, placeholder tests, `expect(true)`, real Docker in unit/integration tests or secrets in fixtures/logs.

### 7.1 Required automated coverage

1. HMAC derivation: deterministic per user, different across users, rejects missing/short key; values never enter registry/public DTOs.
2. Gateway: valid session only; fixed `runtime:3000/health`; derived bearer; success DTO only; no user/path/target input accepted.
3. Missing/not-running registry returns `RUNTIME_NOT_READY` with no upstream call. Upstream timeout/DNS/non-2xx/malformed/oversized returns `RUNTIME_UNAVAILABLE` only.
4. User A cannot reach B; disabled/revoked/no session has no upstream connection; existing CSRF behavior remains intact.
5. Fake Docker: exact singleton label/name validation, v1 runtime env/alias/label, idempotent connect, reconnect after replacement, scoped disconnect-before-delete, foreign resources untouched.
6. v0 migration retains two volumes/network, creates v1 env/alias/labels and rejects foreign collision.

Run relevant WMM-20260921-01 control-plane/provisioner/runtime tests plus:

```text
npm test -- <new gateway tests and WMM-20260921-01 tests>
npm run lint
node --check scripts/webmm-control-plane.js
node --check scripts/webmm-provisioner.js
docker compose config --quiet
git diff --check
```

Record factual pass/fail/skip results. A new unexplained failure blocks task.

### 7.2 Mandatory final Linux Docker smoke

Extend `scripts/control-plane-provisioning-smoke.sh`. It runs only on target Linux Docker host; elsewhere stays `BLOCKED: Linux Docker host required` without side effects. On final SHA preserve prior `42` checks and prove:

1. Exact labelled singleton belongs to A and B private networks; each runtime belongs only to its own network.
2. No provisioned runtime has host port; control plane/runtime have no Docker socket/CLI.
3. Both logged-in users receive only `200 {"status":"ok"}` through `/api/v1/runtime/health`.
4. Direct host runtime API access fails; no response reveals IP, port, container ID, labels, runtime token or master key.
5. Attempts to inject user/path/host/port via header/query/body cannot change upstream or target B.
6. Stop A: health A returns `409 RUNTIME_NOT_READY` without auto-start. Ensure/recreate A restores route and data marker persists; B stays healthy.
7. Replace/restart control-plane, reconcile, then both existing runtimes route again with no duplicate networks/containers.
8. Exercise v0 migration only inside generated smoke namespace; data/log volumes survive and foreign collision is rejected untouched.
9. Sanitized report has final SHA, Linux/Docker/Compose versions, image refs/digests, seccomp SHA, totals, and no token/cookie/password/endpoint/raw inspect/browser argv.

Inspect may be used internally but output only booleans/counts/approved identifiers. Teardown stays scoped; no global Docker cleanup.

## 8. Documentation and Definition of Done

After implementation update factual documents:

- `docs/API.md`: endpoint, stable DTOs/errors, explicit non-generic gateway boundary;
- `docs/DEPLOY.md`, `.env.example`, `README.md`: topology, required secret name, no host runtime ports;
- `docs/CONTROL_PLANE_PROVISIONING_RESULT.md`: new evidence revision, status `READY_FOR_REVIEW`, never invented architect acceptance;
- `CHANGELOG.md` and `ToDo.md`: implemented boundary and remaining profile API/CRUD, browser lifecycle, stream/UI work.

Done means all requirements above are implemented; no generic proxy, Docker leak, public runtime port, stored token or cross-user route exists; tests and final Linux smoke pass; tree is clean; no secrets/smoke artefacts/unrelated refactors are committed; result report carries task SHA, result SHA and factual checks.

## 9. Acceptance record

`WMM-20260922-01` is accepted and closed by the architect on 2026-09-22.

- Task SHA: `ca692465486b2e16aad72f3a7329562ac548599e`.
- Accepted implementation SHA: `d9b3baa233b72575961968d89d281743f97a5659`.
- Reviewed evidence report SHA: `1332d1ef2ee0422ec68da311c8482ae73e14fe3b`.
- Final target-Linux Docker smoke: `60/60 PASS`, including simultaneous routes
  for two users through distinct per-user DNS aliases and the P1 isolation fix.

The accepted boundary is deliberately narrow: only authenticated
`GET /api/v1/runtime/health` to the session user's runtime. Profile/browser API
routing, browser lifecycle, stream gateway/noVNC, GUI and self-service user
management remain separate tasks.
