# TASK - Authenticated migration of existing Profile Management

| Field | Value |
|---|---|
| Task ID | WMM-20260922-02 |
| Revision | 2 |
| Status | Accepted and closed by architect (2026-09-22) |
| Branch | `main` |
| Verified base commit | `ec2c32fcfb07d780adb098da161776884f2202e5` |
| Required predecessor | `WMM-20260922-01` accepted: per-user Docker runtime, authenticated control-plane gateway, unique `runtime-<suffix>` alias, HMAC-derived runtime token, Linux Docker smoke `60/60 PASS` |

Commit and push only this task's implementation to `origin/main`. Do not change
dependencies, lock files, version metadata, Docker security model, provisioner
protocol, runtime image topology, `BrowserRuntime`, `LocalXvfbRuntime`,
browser lifecycle semantics, profile lease, CDP, VNC/noVNC, WebSocket,
automation, scheduler, TLS/reverse proxy, resource-limit policy, database
encryption, Kubernetes, remote workers, billing, or self-service user
administration.

## 1. Goal

Move the **existing Profile Management** from its current direct desktop/runtime
API use to the accepted server model:

```text
web Profile UI
  -> authenticated control plane
  -> only the current session user's private runtime
  -> existing profile domain logic and that runtime's SQLite data
```

This task must preserve and reuse the existing profile functionality instead of
creating a second profile subsystem. In particular, reuse the existing profile
SQLite schema/query layer, profile validation and fingerprint generation,
existing runtime profile router behavior where it is compatible, and the
existing Vue profile screen/modal/store.

The work is an explicit authenticated routing adapter plus UI migration:

- control plane identifies the user from the server-side session;
- every allowed operation maps to a fixed runtime method/path;
- the runtime remains the sole owner of that user's profile data;
- the existing profile UI calls `/api/v1/*`, never a direct runtime API;
- the browser cannot select a user, container, network, hostname, port, token,
  arbitrary upstream path/method/header, or another user's profile.

This is **not** a rewrite of profiles, a new database, a generic reverse proxy,
or a desktop-compatibility shim. The desktop API may remain internally for
legacy/runtime callers during migration, but it must not be exposed through
control plane as a wildcard route.

## 2. What the user receives

For a logged-in web user whose runtime is explicitly running, the existing
Profiles screen supports the normal profile-management workflow:

1. List and open own profiles.
2. Create one profile or import/create a batch using the existing batch
   workflow.
3. Edit existing profile configuration: name, tags, platform/fingerprint,
   timezone, notes, proxy assignment, installed-extension assignment, account
   identifiers and credentials, wallet addresses and wallet password.
4. Regenerate fingerprint and use the existing email-assignment operation.
5. Delete a stopped profile using the existing domain rule.
6. Select from the user's existing proxies and installed extensions in the
   profile modal. Their IDs and assignments are resolved only inside that
   runtime.

Credentials remain manageable but are **write-only in responses**: the logged
in user may set, replace, or explicitly clear them, yet API list/detail/update
responses never contain password, token or secret values. The UI displays
presence/masked state and sends only fields the user intentionally changed.
This follows `TS.md` §10.5; it does not remove the existing ability to store
and update credentials.

## 3. Scope and non-goals

### 3.1 In scope

#### Profile operations

Route and support these existing logical operations for the session user's
runtime only:

```text
GET    /api/v1/profiles
GET    /api/v1/profiles/:profileId
POST   /api/v1/profiles
POST   /api/v1/profiles/batch
PUT    /api/v1/profiles/:profileId
POST   /api/v1/profiles/:profileId/regenerate
POST   /api/v1/profiles/:profileId/assign-email
DELETE /api/v1/profiles/:profileId
```

The corresponding runtime-facing allowlisted paths may be the existing
`/api/profiles/*` endpoints or a thin dedicated adapter that delegates to the
same profile domain/router. The developer must choose the smallest approach
that preserves legacy behavior and keeps a finite, tested public allowlist.
It is forbidden to implement a second profile CRUD/query model.

#### Profile-modal reference data

Route the read-only reference operations needed by the existing profile modal:

```text
GET /api/v1/proxies
GET /api/v1/extensions
```

They provide only the current runtime's proxy choices and installed-extension
metadata required to configure a profile. Proxy credentials are never returned.
Extension response data never exposes server filesystem paths outside the
existing safe metadata contract.

#### Web UI migration

Migrate the existing profile client path, not redesign it:

- `gui/src/renderer/stores/profiles.js`;
- `gui/src/renderer/views/Profiles.vue`;
- `gui/src/renderer/views/ProfileModal.vue`;
- profile-modal components for accounts, wallets, proxy and extensions;
- the shared HTTP client/auth state where required.

The Profile UI must authenticate through the accepted control-plane session,
use `/api/v1/profiles`, `/api/v1/proxies`, and
`/api/v1/extensions`, send the CSRF token for mutations, and show stable
control-plane errors. It must never read/store the runtime token or construct
runtime URLs.

### 3.2 Explicitly not in scope

1. Proxy CRUD/import/check/rotation/distribution and standalone
   `Proxies.vue` migration. This task supports choosing an existing proxy in
   a profile; full proxy management is a later bounded task.
2. Extension upload/from-store/from-zip/toggle/delete/assign-all and standalone
   `Extensions.vue` migration. This task supports choosing an already
   installed extension for a profile; extension catalogue management is later.
3. Cookies, account-setup automation, synchronizer, projects, runs, scheduler,
   logs, matrix, browser typing, or internal automation endpoints.
4. Browser start/stop/clean/type, bulk browser actions, active-instance status,
   profile lease, recovery, CDP, VNC/noVNC and stream UI. These require the
   separate browser lifecycle/lease vertical slice. The migrated Profile UI
   must not call legacy browser endpoints; unavailable browser actions must be
   hidden or disabled with a neutral “not available yet” state.
5. `profile_path` editing, external local profile directories, or exposing
   runtime filesystem paths.
6. New profile storage, data migration, encryption scheme, generic gateway,
   arbitrary URL forwarding, or any Docker lifecycle behavior.

## 4. Current verified state

1. The accepted predecessor is
   `ec2c32fcfb07d780adb098da161776884f2202e5`. It proves two simultaneous
   users route deterministically to their own Docker runtimes through
   `runtime-<suffix>`, without host runtime ports or Docker socket in
   control plane/runtime.
2. `src/control-plane/routes.js` already derives `userId` only from
   `req.cpUser.user_id`, requires a session/CSRF where appropriate, reads
   registry state, derives the runtime token/alias server-side, and provides
   `GET /api/v1/runtime/health`.
3. `src/control-plane/runtime-gateway.js` is deliberately restricted today
   to fixed health traffic. Its connection mechanics are reusable, but its
   public behavior must become a typed finite operation allowlist, not a
   pass-through proxy.
4. `src/core/app.js` mounts the inherited `src/api/profiles.js` under
   `/api/profiles` after runtime Bearer authentication. Its data live in the
   individual runtime's persistent SQLite volume.
5. `src/api/profiles.js`, `src/api/validate.js` and
   `src/db/queries.js#createProfileQueries` already implement list/get,
   single and batch create, update, regenerate, assign-email, stopped-only
   delete, fingerprint generation and profile persistence. Do not replicate
   their domain/SQL semantics.
6. The existing renderer contains an actual Profiles screen and edit modal:
   `gui/src/renderer/views/Profiles.vue`,
   `gui/src/renderer/views/ProfileModal.vue`,
   `gui/src/renderer/stores/profiles.js`,
   `gui/src/renderer/components/AccountsTab.vue`, and
   `gui/src/renderer/components/WalletsTab.vue`. They currently call direct
   `/api/profiles` and must be migrated rather than replaced.
7. `TS.md` §10 requires stable `profileId`, server-side profile paths,
   reproducible stored fingerprints, no accidental fingerprint regeneration,
   and no secret in list responses. §8–9 reserve browser lifecycle and lease
   semantics for the next task.

## 5. Public and runtime contracts

### 5.1 Control-plane routing rules

For every endpoint in §3.1 control plane must:

1. Require the verified control-plane session; mutations require existing CSRF
   validation. The `userId` comes exclusively from `req.cpUser.user_id`.
2. Require registry state `running`. If not running, return
   `409 RUNTIME_NOT_READY` without upstream contact and without calling
   `ensureRuntime`. Runtime start remains the explicit existing
   `POST /api/v1/runtime/ensure` workflow.
3. Derive the HMAC Bearer and `runtime-<suffix>` only in server code. Keep
   `agent: false`, a five-second timeout and the accepted private Docker
   topology. No browser input affects them.
4. Choose HTTP method and runtime path from a literal operation definition.
   `profileId` is validated as UUID and inserted only as one encoded path
   segment. Query strings, redirects, upgrades, WebSocket and wildcard routes
   are forbidden.
5. Forward only `Authorization`, `Accept: application/json`,
   `Content-Type: application/json` for JSON bodies, and
   `Connection: close`. Never forward browser cookies, CSRF,
   `Host`, `X-Forwarded-*`, arbitrary headers or a browser token.
6. Bound each body to 64 KiB, except batch create which may be 1 MiB because
   it is an existing bounded import workflow. Define and enforce a maximum
   batch count from the existing schema/behavior; do not accept unbounded
   arrays. Bound every upstream response to 256 KiB and validate JSON before
   it reaches the public response.
7. Audit only action, session-derived user ID, correlation ID and stable
   result code. Do not log request body, profile name/notes, credentials,
   proxy URL/credentials, runtime token, hostname, container ID or raw
   upstream response/error.

### 5.2 Reuse and sanitization

The runtime may return inherited profile objects internally, but control plane
must use explicit serializers before responding to the web client. Do not
blindly relay JSON. The serializer must preserve all values required by the
existing profile UI and omit:

- `email_password`, `twitter_password`, `twitter_auth_token`,
  `discord_password`, `discord_token`, `wallet_password`;
- proxy password/URL credentials;
- `profile_path`, filesystem paths, PID, display, CDP/VNC/websockify
  endpoints, Docker metadata and runtime token;
- internal stack traces/raw errors.

For every secret write field, distinguish:

- field absent: leave stored value unchanged on update;
- non-empty valid string: replace stored value;
- explicit `null`: clear stored value;
- a response: never returns its value; return only an unambiguous boolean
  presence flag where the current UI needs it.

Account identifiers, addresses, profile configuration, `proxy_id`,
extension IDs, fingerprint display fields and status may be returned to the
owner after validating their response shape. Existing list/get presentation
must retain needed fields such as profile number, name, platform, timezone,
tags, notes, email/username/address identifiers, assignments, status and safe
fingerprint display fields.

The existing profile create/update/batch schemas must be tightened at the
public boundary where they currently use open values: known fields and their
types/limits are explicit, unknown public fields are rejected. Do not broaden
the legacy runtime router just to make forwarding easy.

### 5.3 Stable public errors

Public errors use the existing envelope:

```json
{ "error": { "code": "STABLE_CODE", "message": "Safe message" } }
```

At minimum map to these stable outcomes:

| Condition | HTTP | Code |
|---|---:|---|
| Session invalid/expired/disabled | existing auth result | existing auth code |
| Mutation without valid CSRF | existing CSRF result | existing CSRF code |
| Runtime registry not `running` | 409 | `RUNTIME_NOT_READY` |
| Invalid body, unknown field, invalid UUID, invalid JSON, limit exceeded | 400 | `INVALID_PROFILE_INPUT` |
| Profile/proxy/extension reference missing in this runtime | 404 | `PROFILE_NOT_FOUND` or `PROFILE_REFERENCE_NOT_FOUND` |
| Existing domain conflict, including running-profile delete or email conflict | 409 | `PROFILE_CONFLICT` |
| Timeout, connection failure, malformed/oversized/non-allowlisted runtime response, bad runtime credential | 503 | `RUNTIME_UNAVAILABLE` |

No response tells a user whether data exists in another runtime. A guessed
foreign profile UUID is simply absent from that user's own runtime.

## 6. UI requirements

1. Update the shared renderer HTTP client for control-plane cookie session and
   CSRF token usage. Do not place tokens/secrets in localStorage, URL, logs or
   runtime config.
2. `profilesStore` must use only the public `/api/v1/*` endpoints and
   preserve the existing create/edit/delete/regenerate UI flow.
3. `ProfileModal` must preserve existing tabs and fields that are in scope:
   basic data, proxy selection, accounts, wallets, extensions, fingerprint and
   notes. It must use proxy/extension reference reads from the public API.
4. On opening an existing profile, secret inputs are blank and accompanied by
   their masked/presence state. Saving blank inputs must not erase a secret.
   The UI sends `null` only for an explicit user “clear” action.
5. Batch creation/import already exposed from Profiles must use the public
   batch route. Do not reimplement client-side fingerprint generation.
6. Remove, hide or disable all actions outside this task (start, stop, clean,
   type, stream, bulk browser actions, account setup/synchronizer) so they do
   not call legacy endpoints or imply a supported feature.
7. Handle `RUNTIME_NOT_READY` by showing the normal runtime-not-ready state;
   do not silently target a direct runtime or retry into another user context.
8. Keep all user-visible strings within existing i18n conventions. Do not
   redesign unrelated pages or migrate Proxies/Extensions standalone screens.

## 7. Data, lifecycle and compatibility

1. No control-plane DB schema change and no profile SQLite migration is
   required. A profile remains stored solely in the runtime's existing data
   volume.
2. Reuse existing IDs, numbering, relationships and domain checks. Do not
   create duplicate profile records, a mirror database or an import/export
   conversion.
3. Existing values, including legacy secrets and profile directories, remain
   stored unchanged unless the authenticated owner explicitly changes/clears
   them. The new public API must redact them, not delete them.
4. Existing explicit runtime stop/recreate retains the data volume. A profile
   created through the new web path must survive stop and explicit
   `runtime/ensure`; profile traffic must never auto-provision a runtime.
5. Browser buttons and lifecycle semantics are deferred. The task must not
   call or alter `src/api/browser.js`, `BrowserRuntime`, Xvfb, CloakBrowser
   or profile lease code.
6. Docker socket, capabilities, seccomp, user namespace policy, private
   networks, runtime host-port prohibition and shared automation mount are not
   changed.

## 8. Implementation plan

1. Map every route in §3.1 to its existing runtime route/domain behavior and
   document the exact method, path, request schema, response schema and error
   translation in code/tests. This map is finite and literal; no `/*`,
   user-supplied URL, generic method, header forwarding or generic proxy API.
2. Extend `src/control-plane/runtime-gateway.js` into a typed profile
   operation client while preserving the accepted health operation. Keep
   network connection details, byte/time limits and response parsing there.
3. Extend `src/control-plane/routes.js` with only the public operations in
   §3.1. Reuse session/CSRF/registry/token/alias/audit behavior. Do not place
   Docker or raw HTTP plumbing in the router.
4. Add the smallest runtime adapter/serializer necessary to preserve existing
   profile domain behavior while making response redaction and secret update
   semantics unambiguous. Reuse `src/api/profiles.js`,
   `src/api/validate.js`, `src/db/queries.js`, fingerprint generation and
   existing proxy/extension lookup. Do not create competing SQL CRUD.
5. Update renderer client/store/profile components in §6. Existing views are
   the implementation base; no replacement profile page or unrelated visual
   redesign.
6. Add focused unit/integration tests and extend the Linux Docker smoke as
   required below. Preserve predecessor tests.
7. Update factual documentation only after implementation and final smoke.

Expected areas: `src/control-plane/runtime-gateway.js`,
`src/control-plane/routes.js`, narrowly scoped runtime profile adapter/
serializer modules, existing validation where public input needs strict
mapping, `gui/src/renderer/api/client.js`, profile store/views/components,
focused tests, `scripts/control-plane-provisioning-smoke.sh`, and docs.
Unexpected production-code refactors require an explanation in the result
report.

## 9. Verification

### 9.1 Required automated checks

Run at minimum:

```powershell
npm test
npm run lint
node --check src/control-plane/routes.js
node --check src/control-plane/runtime-gateway.js
node --check src/core/app.js
node --check scripts/webmm-control-plane.js
node --check scripts/webmm-provisioner.js
docker compose config --quiet
git diff --check
```

Add focused tests proving:

1. All allowed profile operations route to exactly their fixed runtime
   method/path with only derived Bearer/hostname and allowed headers.
2. Attempted user/host/port/path/method/header/token injection through URL,
   query, params or JSON cannot alter the upstream target.
3. Runtime and control-plane auth/CSRF fail before any profile access.
4. Existing single create, batch create, get/list, update, fingerprint
   regenerate, assign-email and stopped-only delete semantics are preserved.
5. A safe serializer redacts every secret/path/runtime field from list, get,
   create, update, batch and regenerate responses, including rows seeded with
   all legacy secret values.
6. Secret update semantics are correct: omit retains, set replaces, explicit
   clear removes, response remains redacted.
7. Proxy and extension references are resolved only in the current runtime;
   unavailable/malformed assignment is rejected with a stable safe error.
8. Platform change performs existing fingerprint regeneration; unrelated
   updates do not. Existing profile ID/number/persistent state remain stable.
9. Two concurrent authenticated users A/B can create, import, edit and delete
   only their own records and references without Docker network switching.
   A cannot observe or mutate B, even with B's known UUID.
10. Timeout, disconnect, malformed or oversized runtime response exposes only
    `RUNTIME_UNAVAILABLE`; no token, URL, IP, container ID, raw body or
    stack leaks.
11. Renderer profile store and modal use only public v1 endpoints, attach CSRF
    for mutations, never retain runtime credential, preserve secret fields on
    blank edit, and do not issue browser/legacy direct requests.
12. Existing health gateway, control-plane, legacy profile domain and renderer
    tests remain green.

### 9.2 Mandatory final Linux Docker smoke

Extend `scripts/control-plane-provisioning-smoke.sh`. It runs only on target
Linux Docker host; elsewhere it remains
`BLOCKED: Linux Docker host required` without side effects. On the final
published implementation SHA, preserve all accepted 60 checks and prove:

1. Create users A and B, explicitly ensure both runtimes, then concurrently
   create and list profiles through the public control-plane endpoints.
2. Both profile lists/detail responses contain only that user's records and
   contain no password, token, proxy credential, profile path, fingerprint
   seed, runtime address or Docker detail.
3. Exercise public single create, batch create, update, regenerate,
   assign-email and stopped-only delete against one user's runtime. Verify
   stored profile data persists after stop plus explicit recreate.
4. Verify proxy/extension selection only sees the current runtime's reference
   data and cannot be used to read another runtime.
5. Known B profile ID cannot be read, updated, regenerated, assigned or
   deleted by A. The request cannot induce a route to B.
6. Missing CSRF and malformed/injected body/query/header fail safely. No
   profile API auto-starts a stopped runtime; stopped A gives
   `409 RUNTIME_NOT_READY` while B continues to work.
7. Direct host access to runtime remains unavailable. Smoke output/logs are
   sanitized: no credentials, cookie, token, endpoint URL, raw inspect or
   browser argv. Teardown remains strictly scoped.

Record factual pass/fail/skip results, total count, Linux/Docker/Compose
versions, image refs/digests and seccomp SHA. A new unexplained failure blocks
the task.

## 10. Acceptance criteria and documentation

The task is ready for architect review only when:

1. Existing Profile Management is available from the web renderer through
   authenticated control plane into the session owner's runtime; no second
   profile subsystem was written.
2. All §3.1 profile operations plus proxy/extension reference reads work with
   their existing domain behavior, except the explicitly stated response
   redaction and write-only secret behavior.
3. No generic proxy, Docker/internal endpoint leak, host runtime port,
   cross-user data path, automatic runtime ensure or runtime credential
   exposure exists.
4. Browser lifecycle actions are not accidentally exposed through migrated UI
   or public routes.
5. The full automated suite, lint, syntax/config checks, diff check and final
   Linux Docker smoke pass on the final SHA.
6. Documentation is factual and updated:
   - `docs/API.md`: public allowlist, route/DTO/error contracts, secret
     redaction and explicit exclusions;
   - `docs/DEPLOY.md`: private profile traffic and no new public runtime
     ports/secrets;
   - `README.md`, `ToDo.md`, `CHANGELOG.md`: completed boundary and
     remaining lifecycle, standalone proxy/extensions, stream and automation;
   - result report: task SHA, final implementation SHA, exact evidence,
     environment/images/seccomp, totals and sanitized results.
7. Before architect review the developer's result report states
   `READY_FOR_REVIEW`; acceptance is a later architect decision recorded below.

Done means the working tree contains only scoped implementation and factual
documentation, no generated smoke artefacts or secrets, and all acceptance
criteria above are demonstrably met.

## 11. Acceptance record

`WMM-20260922-02` is accepted and closed by the architect on 2026-09-22.

- Task SHA: `6b29056ac043beccc014a0a1279dca827d50f620`.
- Final implementation SHA: `c9053d7`.
- Final evidence SHA: `c6e10b071b979267723bcf40fea636715133d1d6`.
- Final target-Linux Docker smoke: `77/77 PASS`, including two-user isolation,
  secret redaction, profile persistence after runtime recreation, and the live
  `login -> auth/me reload -> CSRF-protected mutation` proof.

The next product boundary is browser lifecycle with profile lease. Standalone
proxy/extension management, stream gateway/noVNC, cookies and automation UI
remain separate tasks.
