# TASK — Коррекция proxy catalogue: проверенный запуск с auth и отказ от proxy-only encryption

| Field | Value |
|---|---|
| Task ID | WMM-20260926-02 |
| Revision | 3 |
| Status | PLANNED — correction of implementation under review |
| Branch | main |
| Current implementation baseline | 2f8fdf022315e248dec8b0fe7de5d48b801f57a4 |
| Predecessor | Accepted WMM-20260925-02 + WMM-20260926-01 stream gateway |

## 1. Зачем нужна revision 3

Разработчик уже реализовал user proxy catalogue на свежем baseline. Его control-plane isolation, fixed runtime allowlist, CSRF, v1 GUI and deletion protection являются базой этой revision и не должны переписываться.

После реализации владелец продукта уточнил два обязательных решения:

1. Proxy credentials не требуют encryption-at-rest в текущем новом Docker-first продукте. Proxy-only encryption key не нужен и должен быть полностью удалён.
2. Любой фактически используемый proxy имеет username/password. Пользователь видит и редактирует свои credentials. При browser Start CloakBrowser получает проверенный Phase-0 inline proxy argument, включая credentials. Start-time proxy check сохраняется.

Это не новая задача и не новый proxy design. Это точечное исправление WMM-20260926-02 до приемки. Не создавать новый каталог, вторую CRUD-модель, отдельный DB migration framework или отдельную задачу.

## 2. Что уже сделано и сохраняется

Следующее существует на baseline и должно остаться функционально эквивалентным:

- Public v1 CRUD routes under /api/v1/proxies in src/control-plane/routes.js.
- Runtime-private CRUD adapter src/api/proxies-runtime.js mounted in src/core/app.js instead of legacy src/api/proxies.js.
- Literal operation map and fixed method/path validation in src/control-plane/runtime-gateway.js. No generic reverse proxy or caller-selected upstream is allowed.
- Session-derived owner runtime target, derived runtime Bearer, current session CSRF for mutations, 409 RUNTIME_NOT_READY without implicit runtime start.
- Per-user container and per-user runtime SQLite. Numeric proxy ids are local to a runtime; control plane must always route by current verified session.
- Strict proxy id, host, port, scheme, unknown-field and body-size validation; one-sided username/password input remains invalid.
- PROXY_IN_USE: deleting a proxy assigned to a profile returns 409 and never silently clears profile proxy_id.
- Standalone browser proxy screen, v1-only client/store/routes and profile reference picker; legacy desktop /api/proxies and its import/check/distribute UI remain unmounted.
- Running profile proxy reassignment does not stop/restart browser; UI says Stop then Start is required. Active instance retains start-time configuration.
- No direct CDP, VNC, websockify, runtime host port, Docker metadata or generic runtime API becomes public.

Do not remove, weaken or rename any of these contracts while making this correction.

## 3. Required final user behaviour

### 3.1 Owner proxy CRUD

An authenticated user can create, list, open, edit and delete only proxies in their own runtime. The owner proxy response and form contain:

- id, type, host, port, username, password, has_auth, is_active, created_at, updated_at.

The owner sees existing username/password when editing, can change both, and can clear both. Credentials remain a pair: both non-empty or both null/absent. A proxy without credentials remains technically allowed but is not the normal product flow.

Another user never receives these records because their request routes to their own container/runtime DB. Control plane session routing and runtime Bearer checks remain mandatory defence of that container boundary.

Credentials and complete proxy URL are never written to:

- Pino, audit or profile logs;
- HTTP/WebSocket error body;
- query string, location, browser-stream ticket, frontend localStorage or browser console;
- public events, status DTOs, CDP/VNC/noVNC data;
- process-error diagnostics or smoke evidence.

The owner API response and the exact private CloakBrowser argv are the only intentional places that contain credentials.

### 3.2 Browser Start and proxy auth

Keep the existing browser Start sequence. When profile has proxy_id:

1. Read the proxy only from that same runtime SQLite.
2. Run existing checkProxy using type, host, port, username and password.
3. If check fails, do not start browser; preserve existing safe BROWSER_START_FAILED result and never include credentials in message/log metadata.
4. If check succeeds, build CloakBrowser argument:
   - with credentials: --proxy-server=<type>://<username>:<password>@<host>:<port>
   - without credentials: --proxy-server=<type>://<host>:<port>
5. Pass the computed argument unchanged to the CloakBrowser child. Do not log the argument or expose argv through API/runtime event.
6. Existing rotation does not apply to v1-created proxy because v1 does not accept/store rotation URL. Do not add rotation/check buttons or endpoints in this correction.

This exact inline credential form was proven in docs/history/phase0/SPIKE_RESULT_PHASE0B.md on the project CloakBrowser setup: credentialed HTTP proxy changed browser external IP; wrong credentials caused predictable auth failure. Restore the same source-level construction from baseline fdaa06c in src/services/browser-lifecycle.js; do not substitute an untested wrapper or invented auth transport.

### 3.3 Encryption removal

This is a new product. There are no production customer records, no legacy compatibility requirement and no data migration.

Remove completely:

- src/db/proxy-crypto.js;
- WEBMM_DATA_ENCRYPTION_KEY from runtime/provisioner/compose/environment templates, smoke scripts, tests, docs and code;
- username_enc, password_enc and enc_version from new schema and schema migration logic;
- encrypted create/update/query helpers and crypto-specific errors/tests;
- encrypted-at-rest claims in README, API, DB, DEPLOY, ToDo and Changelog.

Use existing proxies.username and proxies.password plaintext fields for v1 create, read and update. The new runtime proxy repository may reuse normal query helpers but must preserve the v1 validation, ownership boundary and safe error handling.

Do not write an upgrade migration, decrypt existing ciphertext, retain unused cipher columns or add fallback/key-loss behaviour. A fresh runtime schema must have no encryption fields. No destructive conversion or compatibility feature is needed.

## 4. Exact implementation plan

1. Record git status and baseline SHA. Read the files named in sections 2 and 3 before editing.
2. Remove crypto module/imports, key validation, key propagation and all cipher columns/migration logic. Search repository for WEBMM_DATA_ENCRYPTION_KEY, username_enc, password_enc, enc_version, createSecure, updateSecure, getProxyAuth and proxy crypto error codes; remove every production, test, smoke and documentation reference.
3. Make runtime CRUD use plaintext username/password fields. GET list/detail returns the complete owner DTO. POST and PUT store/update the pair according to existing strict pair semantics. Clear pair only on explicit null/null update.
4. Restore original credentialed proxy string in BrowserLifecycleService build args exactly as section 3.2. Start-time check passes same credentials. Check errors and all process logs must stay sanitized.
5. Keep the narrow runtime adapter and control-plane fixed mappings. Update dedicated serializer so it intentionally includes username/password only in owner proxy list/detail response; error mapper and audit payload never include them.
6. Update proxy form: owner sees prefilled credentials in edit mode; can change/clear them; no browser storage. Keep only refresh/create/edit/single-delete controls.
7. Update all factual documentation to the final model: owner-readable plaintext credentials in per-user runtime SQLite; inline auth argv private to process; credentials absent from logs/errors/URLs/cross-user API; start-time check remains; standalone check/rotation/import/distribution remain deferred.
8. Run required tests. Commit implementation before final Linux Docker smoke. Smoke must use disposable test credentials, sanitize output and prove auth proxy argument/result without emitting the pair.

## 5. Forbidden changes

- Do not expose legacy desktop router src/api/proxies.js or its check/import/distribute endpoints.
- Do not add a generic runtime gateway, arbitrary host, port, URL, query, method, header or user selection.
- Do not make proxy rows shared across users or move them to control-plane DB.
- Do not reintroduce proxy-only encryption, KMS, key rotation or DB encryption framework.
- Do not remove start-time check, PROXY_IN_USE, CSRF, session isolation, runtime auth, Docker hardening or restart notice.
- Do not log credentials or complete credentialed URL to prove that launch works.
- Do not modify unrelated profile/account secret storage in this task.
- Do not run destructive Docker cleanup, Docker prune, reset or migration commands.

## 6. Tests and evidence required

Add or update tests for all of the following:

1. Owner list/detail response includes correct username/password; other user cannot read the owner proxy even if their own runtime has same numeric id.
2. Owner creates, edits and explicitly clears complete credential pair; one-sided, empty, malformed and unknown-field inputs reject before runtime contact.
3. UI edit form is prefilled only from owner response, saves pair correctly and never puts credentials in localStorage/query/browser console.
4. BrowserLifecycleService builds exactly the two forms from section 3.2. Unit test asserts credentialed argv is supplied to spawn and no logging call contains username, password or full credentialed URL.
5. Start-time check receives pair; check failure blocks start with safe generic message. Tests never contact real proxy.
6. Pino/audit/profile logs, public error DTOs, stream ticket paths and smoke output omit credentials/full URL. Test both a successful auth proxy start double and a failed check.
7. Existing cross-user route isolation, CSRF before runtime contact, canonical ID/path allowlist, RUNTIME_NOT_READY, duplicate handling, PROXY_IN_USE and profile assignment/restart-notice tests remain green.
8. Fresh SQLite schema test proves no WEBMM_DATA_ENCRYPTION_KEY requirement and no username_enc, password_enc or enc_version columns/migration paths remain.
9. Existing profile, browser lifecycle and stream gateway focused tests remain green.

Run and report exact totals:

    npx vitest run <proxy CRUD and owner-credential tests> tests/unit/browser-start-await.test.js tests/unit/runtime-gateway.test.js tests/integration/control-plane-proxy-api.test.js tests/integration/control-plane-browser.test.js tests/unit/stream-gateway.test.js
    npm test
    npm run lint
    npm run typecheck
    npm --prefix gui ci
    npm --prefix gui run build
    docker compose config --quiet
    git diff --check
    WEBMM_RUNTIME_IMAGE=<final-immutable-image> scripts/control-plane-provisioning-smoke.sh

Final target Linux Docker smoke is mandatory, runs from final committed SHA and reports FAIL=0. It must prove two-user isolation, owner credential CRUD, browser Start with disposable credentialed proxy and no credentials/full URL in its captured output. If source/config changes after smoke, rerun it.

## 7. Acceptance criteria

Developer may return READY_FOR_REVIEW only when every item is true:

1. Existing v1 CRUD/control-plane isolation/CSRF/fixed allowlist/PROXY_IN_USE/UI/profile assignment behaviour from section 2 still works.
2. Owner sees and edits their own username/password. Other session/container cannot receive those credentials or proxy rows.
3. New product uses only plaintext username/password fields in per-user runtime SQLite. No proxy crypto module, encryption key, cipher field, migration, configuration, deployment wiring, smoke probe, test or documentation claim remains.
4. Credentialed proxy browser launch uses the exact proven inline CloakBrowser argument and start-time check uses same pair. No-auth form still works.
5. Credentials and complete proxy URL never appear in logs, audit, errors, query strings, stream, browser storage, public events or final evidence. Browser argv itself is never logged/exposed.
6. Standalone check/rotation/import/distribution stay unavailable. Existing check only runs as part of browser Start.
7. Docker-first constraints remain unchanged: one runtime container/user, no Docker socket in runtime, non-root, read-only rootfs, CapDrop ALL, no-new-privileges, seccomp, no public runtime/CDP/VNC/websockify ports.
8. All required verification passes and Linux Docker smoke final result is FAIL=0.

## 8. Handoff

    READY_FOR_REVIEW
    Task: WMM-20260926-02 revision 3
    Branch: main
    Final SHA: <full SHA>
    Kept from baseline: <v1 isolation/CSRF/allowlist/UI list>
    Removed: <all encryption-key/cipher pieces>
    Restored: <credentialed inline CloakBrowser argv and start check>
    Verification: <each command and exact total>
    Linux smoke: <immutable image digest, PASS/FAIL>
    Blockers: none | <explicit list>

Do not write ACCEPTED. Any credential leak outside the owner response/private argv, cross-user routing failure, omitted start check, retained proxy encryption artefact or failed target smoke is a blocker.
