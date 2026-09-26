# TASK — User Proxy Catalogue: CRUD, Protected Credentials and Profile Assignment

| Field | Value |
|---|---|
| Task ID | WMM-20260926-02 |
| Revision | 1 |
| Status | PLANNED |
| Branch | main |
| Required predecessor | WMM-20260925-02 and WMM-20260926-01 accepted stream gateway |

## 1. Goal

A signed-in user can create, view, edit and delete only their own HTTP, HTTPS and SOCKS5 proxy configurations in browser UI, then assign one to only their own profile. Proxy password never returns to browser, API response, UI, log or URL; it is encrypted in runtime SQLite. When proxy changes on a running profile, UI states it applies only after Stop then Start; current browser retains its start-time proxy snapshot.

This is the first proxy vertical slice. Network check, rotation and import are intentionally not included: they require a separate SSRF and outbound-network threat model.

## 2. Verified current base

- Control plane publishes only the safe reference read GET /api/v1/proxies through the fixed allowlist in src/control-plane/routes.js and src/control-plane/runtime-gateway.js.
- src/control-plane/profile-serializers.js serializeProxy excludes username, password, rotation URL and last_ip. ProfileModal already reads refs via gui/src/renderer/stores/profiles.js.
- Legacy src/api/proxies.js, src/db/queries.js createProxyQueries and old Proxies.vue, ProxyModal.vue, stores/proxies.js use legacy /api/proxies, return raw credentials, and invoke import/check/distribution. They are desktop material, not server API; they cannot be mounted or forwarded.
- gui/src/renderer/router.js currently maps /proxies to NotAvailable.vue.
- TS section 11 requires CRUD and assignment; sections 11.2 and 23.2 require redaction, no credentials in argv and SSRF protection for check/rotation; section 11.3 requires start-time snapshot. docs/DATABASE.md requires encrypted secrets with a key outside DB and backup.
- Profile API already accepts proxy_id as positive integer or null and validates references only in the owner runtime. Preserve that behaviour.

## 3. Scope

### In scope

1. Session and CSRF protected proxy CRUD over a narrow, fixed control-plane to current-user-runtime channel.
2. Runtime-local repository, validation and duplicate policy.
3. Write-only username/password; read DTO exposes has_auth only.
4. Encryption at rest for proxy credentials only, using a new required fail-closed deployment key; decryption happens only inside trusted runtime immediately before use.
5. Browser /proxies catalogue and v1-only form/store. Existing profile picker remains compatible.
6. Assignment using existing profile create/update, PROXY_IN_USE delete protection and restart-required UX for running profile.
7. Tests, Linux Docker smoke extension and factual API, DB, deployment and user docs.

### Explicitly out of scope

- Availability check, external IP/timezone/location, rotation URL or call, redirects, DNS policy, trusted-private setting and all SSRF egress. Do not expose old check, import, distribute, distribute preview, rotateProxy or getTimezoneByIp operations.
- Bulk import/export/deletion/distribution, proxy sharing, operator catalogue, quota or billing.
- Extensions, cookies, automation, browser lifecycle redesign and one-browser-per-user product limit.
- Migration of unrelated legacy profile/account secrets. Do not claim that all inherited DB data becomes encrypted.

## 4. Public contract

Add exactly these v1 routes. Owner and runtime target derive only from verified session. Mutations require existing CSRF. If runtime is not running, return existing 409 RUNTIME_NOT_READY and never start it.

| Method/path | Request | Success |
|---|---|---|
| GET /proxies | none | 200 Proxy list |
| GET /proxies/:proxyId | none | 200 Proxy |
| POST /proxies | ProxyWrite | 201 Proxy |
| PUT /proxies/:proxyId | ProxyUpdate | 200 Proxy |
| DELETE /proxies/:proxyId | none | 204 |

proxyId must be canonical positive decimal integer. Reject signs, whitespace, decimals, zero, overflow, path tricks and query routes as 400 INVALID_PROXY_INPUT before runtime contact. Caller cannot select user, runtime host/port, bearer, path, method, query, forwarded headers or URL.

The only read DTO contains id, type, host, port, has_auth, is_active, created_at and updated_at. Never return username, password, cipher/key version, rotation URL, last_ip, last_checked_at, filesystem/process/runtime data or raw legacy row, including errors and audit logs.

ProxyWrite accepts exactly type, host, port, optional username, optional password and optional is_active; unknown keys reject. Type is http, https or socks5; host is normalized DNS name or IP literal only, without scheme/path/userinfo/control chars/whitespace; port is integer 1 through 65535; is_active is boolean. Validation performs no DNS or network I/O. Normalized host plus port is unique inside one runtime, never globally.

For PUT, omitted fields remain unchanged. Credential fields change only when present; null explicitly clears. Username and password must both be present or absent; reject one-sided request or result. Do not interpret empty string as unchanged.

Stable errors: 400 INVALID_PROXY_INPUT, 404 PROXY_NOT_FOUND, 409 PROXY_DUPLICATE, 409 PROXY_IN_USE, and existing 503 RUNTIME_UNAVAILABLE. Error message cannot echo supplied host or credentials.

## 5. Security, persistence and routing

Implement a runtime-private proxy adapter/service. Do not publish or mutate legacy src/api/proxies.js. Its routes require derived runtime Bearer and allow exactly the five operations above. Extend RUNTIME_PROFILE_OPS, isAllowedRuntimePath and isAllowedRuntimeMethod only with literal proxy mappings. Preserve existing profile/browser/stream allowlists. Control plane revalidates path, method and body bound no greater than profile CRUD 64 KiB, then uses a dedicated safe proxy serializer for every upstream response.

Repository is local to each user runtime. No user_id, cross-runtime lookup or generic reverse proxy. Before delete, check profiles with equal proxy_id; return PROXY_IN_USE and never clear assignments implicitly. A foreign user's numeric ID is simply absent from current runtime.

New or updated credentials cannot use plaintext proxies.username/password. Implement a small internal crypto module using Node built-ins and authenticated encryption, AES-256-GCM or equally reviewable AEAD, fresh random nonce and versioned ciphertext envelope. WEBMM_DATA_ENCRYPTION_KEY is required in runtime environment only, documented as strict base64 or hex containing at least 32 random bytes. Missing, malformed or short key fails configuration/startup closed. Never derive it from WEBMM_RUNTIME_AUTH_KEY.

Use additive, idempotent SQLite migration following existing conventions: encrypted credentials plus envelope/key version, legacy columns retained only for read compatibility. New writes never write plaintext legacy columns. Do not bulk rewrite legacy rows. On explicit successful authenticated update of legacy plaintext credentials, transactionally encrypt and clear old columns. Legacy credentials without usable data key fail closed; never return or launch them as plaintext.

Document key-loss recovery: encrypted values cannot be recovered without external retained key. Do not log key, plaintext, nonce or ciphertext. Browser process argv remains credential-free; preserve or fix internal proxy authentication instead of user:password at proxy-server argv.

## 6. UI and lifecycle

Replace /proxies NotAvailable route with server-compatible catalogue. Refactor/rewrite proxy store/form to use shared client and only v1 routes. No Electron, Node, localStorage or legacy API imports.

Screen provides refresh, create, edit and guarded single delete only. Form has type, host, port, optional username/password and active. Edit shows blank credentials plus has_auth; submit preserves them unless user explicitly chooses clear credentials. Do not render check, rotation, import, distribution, external IP/location, bulk actions or working state. Map stable errors without request data.

Keep profile picker on GET v1 proxies. When running profile changes proxy_id, show translated restart-required notice; never auto-stop/start. Verify active browser keeps old proxy snapshot after proxy record edit.

## 7. Ordered implementation plan

1. Record clean baseline; search every caller of proxy queries/router, launch/auth, validators/serializers, adapter, provisioner env/compose and smoke helpers.
2. Write failing focused tests for contracts and negative cases below.
3. Add encryption config/module and additive migration. Wire WEBMM_DATA_ENCRYPTION_KEY into runtime provisioner, compose and .env.example by variable name only.
4. Add runtime-private repository/service and five literal authenticated routes. Use transactions for legacy secret transition and in-use delete.
5. Add public validators, safe serializer, error mapper and five routes; extend only literal gateway operation map.
6. Preserve profile routes for assignment; add restart UX and reference refresh.
7. Replace web proxy screen/store/form with v1-only flow. Do not delete legacy code unless imports/tests prove unused.
8. After actual verification update docs/API.md, docs/DATABASE.md, docs/DEPLOY.md, README.md, ToDo.md, CHANGELOG.md and sanitized evidence if needed. Do not mark accepted.
9. Commit implementation, then run final target Linux smoke at that SHA. Rerun if smoke-covered source/config changes.

## 8. Required tests and commands

Focused tests must prove:

1. Two users independently CRUD proxies; A cannot list/read/update/delete/assign B guessed ID.
2. Unauthenticated reads and invalid/missing CSRF mutations deny before runtime contact.
3. Strict type/host/port/body/ID validation, unknown key rejection, duplicate normalization, partial update, explicit clear and one-sided auth rejection; no DNS/network call.
4. JSON, errors, Pino sink, DOM and store omit credentials, ciphertext/key material and full proxy URL.
5. Encryption round-trip, fresh nonce, tamper/wrong-key rejection, missing/malformed key fail closed, idempotent migration and explicit legacy update; DB inspection proves submitted plaintext absent after new write.
6. Adapter rejects wrong Bearer, non-allowlisted method/path/query, generic forwarding and oversized body; target remains derived owner alias.
7. Referenced delete returns 409 PROXY_IN_USE; assignment is owner-scoped; running profile shows restart notice and preserves active snapshot.
8. Web form makes v1 calls only; legacy import/check/distribution/rotation remains unmounted.
9. Existing profile, lifecycle, stream ticket/gateway and two-user isolation suites remain green.

Run and report exact totals:

    npx vitest run <new proxy focused unit/integration tests> tests/unit/control-plane-profile-serializers.test.js tests/unit/runtime-gateway.test.js tests/integration/control-plane-profile-api.test.js tests/integration/control-plane-browser.test.js tests/unit/stream-gateway.test.js
    npm test
    npm run lint
    npm run typecheck
    npm --prefix gui ci
    npm --prefix gui run build
    docker compose config --quiet
    git diff --check
    WEBMM_RUNTIME_IMAGE=<final-immutable-image> scripts/control-plane-provisioning-smoke.sh

Final Linux Docker smoke is mandatory and extends accepted checks with sanitized CRUD, owner isolation, no-secret/no-argv and profile-assignment proof. Never use real proxy credentials, Docker prune, foreign cleanup or relaxed sandbox/network policy.

## 9. Acceptance criteria

1. Signed-in user completes scoped CRUD in browser and assigns created proxy to own profile through v1 only.
2. Session, CSRF and tenant isolation are proven; no input selects another runtime or generic upstream.
3. Credentials are write-only and absent from DTO/UI/logs/URLs/argv; new/updated data is authenticated-encrypted under required external key. Tamper or absent key fails closed.
4. Legacy raw proxy API/UI is not exposed by browser/control plane; check/import/rotation/distribution remain unavailable.
5. Referenced delete is refused; active instance retains proxy snapshot and UI tells user to restart.
6. CDP/VNC/websockify/runtime ports and Docker details remain private; Docker-first hardening is unchanged.
7. Focused/full tests, lint/typecheck, GUI build, compose config and diff check pass. Final Linux smoke from final committed SHA reports FAIL=0 and is sanitized.
8. Docs distinguish CRUD slice from deferred check/rotation/import and encryption limitations.

## 10. Risks, rollback and handoff

Key loss makes encrypted credentials unrecoverable; backup/restore instructions are mandatory and key rotation is out of scope. If config/migration fails, fail closed rather than plaintext fallback. Rollback retains additive schema; older runtime fails closed for encrypted rows. Existing plaintext rows are not silently destroyed/bulk-migrated; they encrypt only on explicit successful update.

    READY_FOR_REVIEW
    Task: WMM-20260926-02
    Branch: main
    Final SHA: <full SHA>
    Changes: <short factual list>
    Migration: <schema version/columns and legacy-row behavior>
    Verification: <each command and exact total>
    Linux smoke: <image digest, PASS/FAIL>
    Blockers: none | <explicit list>

Plaintext new credential storage, secret leak, cross-user route, bypassed CSRF, implicit runtime start, generic forwarding, disabled boundary or failed Linux smoke is a blocker.
