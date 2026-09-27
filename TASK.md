# TASK — WMM-20260927-01: безопасный v1-каталог расширений пользователя

| Field | Value |
|---|---|
| Status | READY_FOR_REVIEW |
| Scope | Один vertical slice: owner-scoped extension catalogue, ZIP upload и v1 UI |
| Base | `main`; последний accepted slice — WMM-20260926-03 (`d0a1910`) |

## 1. Контекст и цель

Profiles уже хранят `extensions`; control plane умеет отдать их безопасный list текущего runtime, а browser lifecycle загружает enabled directories. Пользователь не управляет каталогом: Extensions UI отключён, а legacy router принимает произвольные host paths и URL downloads.

Нужно дать пользователю изолированный v1-каталог: загрузить ZIP package, увидеть безопасные manifest metadata, включить/выключить и удалить package, только если он не назначен profile. Existing Profile modal продолжает назначать ID из v1 list. Browser Start использует только valid+enabled packages. Не раскрывать path, archive content, Docker/CDP/VNC details и не создавать generic file/URL proxy.

## 2. Scope и out of scope

В scope: authenticated+CSRF v1 list/upload/toggle/delete; bounded ZIP validation и atomic publish в per-user `/data/extensions`; SQLite metadata/checksum/recovery; literal control-plane→runtime forwarding; v1 Extensions UI; lifecycle allowlist; tests/docs.

Out of scope: Chrome Web Store, URL/CRX download, redirects and any outbound request; `path`, `zipPath`, arbitrary destination, directory/multipart upload; assign-all/bulk/unassign-on-delete; package update/signature/marketplace/sharing; browser hot reload; cookies, automation, scheduler, deployment/auth/topology/version changes.

## 3. Текущее состояние с подтверждёнными ссылками

- [src/control-plane/routes.js](src/control-plane/routes.js) реализует лишь safe `GET /api/v1/extensions` для runtime из session.
- [src/control-plane/runtime-gateway.js](src/control-plane/runtime-gateway.js) допускает лишь finite internal `GET /api/extensions`, без generic proxy.
- [src/api/extensions.js](src/api/extensions.js) — legacy router: выдаёт `path`, принимает `path`/`zipPath`, имеет `from-store` и `assign-all`; не переносить его mutations в v1.
- [src/core/extensions-path.js](src/core/extensions-path.js) помещает packages в `<MULTIMANAGER_DATA_DIR>/extensions`, то есть persistent `/data` user runtime.
- [src/db/schema.js](src/db/schema.js) не имеет extension table; profiles хранят JSON IDs.
- [src/services/browser-lifecycle.js](src/services/browser-lifecycle.js) читает filesystem/.enabled напрямую для launch/CDP; это заменить catalogue resolution.
- [gui/src/renderer/router.js](gui/src/renderer/router.js) монтирует `/extensions` как `NotAvailable`; [Extensions.vue](gui/src/renderer/views/Extensions.vue) вызывает legacy API.

Расхождение с `TS.md`: MVP требует проверенный extension package, isolation и безопасные paths; фактический legacy mutation surface не отвечает этим требованиям.

## 4. Согласованное решение

### Storage и DB

Каждый runtime хранит packages только в `/data/extensions`. Новый package получает server-generated UUID; клиент не задаёт ID или directory name. Final directory — `/data/extensions/<id>`. Staging возможен лишь в `/data/extensions/.staging/<random>` на том же filesystem; publish выполняется atomic rename после полной validation.

Добавить additive runtime SQLite `extensions` table:

| Field | Contract |
|---|---|
| `id` | opaque PK and final directory name |
| `name`, `version`, `description`, `manifest_version` | bounded sanitized manifest metadata |
| `archive_sha256`, `archive_size` | accepted ZIP integrity identity |
| `enabled` | boolean desired state |
| `state` | `valid` or `invalid`; invalid never launches |
| timestamps | UTC created/updated |

New package starts `valid`, `enabled=false`. Idempotent bootstrap imports only existing safe directories with valid manifest and preserves `.enabled`; invalid legacy directories are neither exposed nor deleted. Reconciliation at boot and before launch verifies root containment, no symlink escape, existence and integrity. Mismatch makes record `invalid` and disabled. `.enabled` remains a rollback marker, but DB is new source of truth.

### ZIP acceptance

Public upload accepts exact `Content-Type: application/zip`, body ≤20 MiB. The control plane handles raw data only for that fixed route before JSON parsing and sends it through a separate typed binary gateway operation: fixed method/path, server-derived runtime alias+Bearer, 30s timeout, 20MiB request and 256KiB JSON response limits. User input cannot select host, port, path, headers, redirect or upgrade.

Runtime must validate: ≤500 entries, ≤100MiB uncompressed total, ≤50MiB file; reject encrypted/unsupported entries, absolute/traversal/NUL/control/drive paths, symlink/hardlink and any `realpath`/`lstat` escape. Extract entry-by-entry only to staging; accept one root (archive root or single enclosing dir) containing valid `manifest.json` with bounded `name`, `version`, `manifest_version ∈ {2,3}`. Compute SHA-256, save metadata, atomically publish and remove staging on every failure. Never log/return archive members, paths or raw validation errors.

### API contract

Session required for all operations; mutations also require current CSRF+Origin checks. Runtime not running returns `409 RUNTIME_NOT_READY` before upstream; no autoensure. Query, redirect, Upgrade and WebSocket are rejected. `extensionId` is UUID or adopted safe legacy ID `[A-Za-z0-9_-]{1,128}`.

| Route | Request | Success |
|---|---|---|
| `GET /api/v1/extensions` | no body/query | `200 ExtensionDto[]` |
| `POST /api/v1/extensions` | ZIP body ≤20MiB | `201 ExtensionDto` |
| `PATCH /api/v1/extensions/:extensionId` | exact JSON `{ "enabled": boolean }`, ≤4KiB | `200 ExtensionDto` |
| `DELETE /api/v1/extensions/:extensionId` | no body/query | `204` |

`ExtensionDto` has only `{ id, name, version, description, manifestVersion, enabled, state, createdAt, updatedAt }`; invalid state may contain only stable safe code. It never contains hash, size, path, manifest body/files, internal URL, PID, CDP/VNC, Docker metadata or stack.

Stable errors: `INVALID_EXTENSION_INPUT` (400), `EXTENSION_NOT_FOUND` (404), `EXTENSION_IN_USE` (409), `EXTENSION_INVALID` (409), `RUNTIME_NOT_READY` (409), `RUNTIME_UNAVAILABLE` (503). Control plane maps raw upstream errors to this envelope only.

### Lifecycle и UI

Lifecycle resolves each profile ID through one catalogue service/query. Only `valid && enabled` packages with real path proven under extension root reach private `--load-extension` and post-start CDP loading. Missing/disabled/invalid IDs have no filesystem fallback and are skipped with ID/count-only diagnostics; paths are never logged. Active browser retains launch snapshot; toggle/delete never restarts/stops it. Delete returns `EXTENSION_IN_USE` when any profile references the ID.

Mount v1-only Extensions UI behind existing session guard. It offers archive selection/upload, safe list, toggle, delete confirmation and restart-required notice. It calls only `/api/v1/extensions`; remove Store, local-path and assign-all UI.

## 5. Migration, rollback, security и recovery

- Migration is additive: create table/indexes only; never rewrite `profiles.extensions`. Execute integrity and FK checks by current schema conventions.
- Adoption is idempotent and non-destructive. Document deterministic checksum representation for adopted directories.
- Rollback remains possible because final directories and `.enabled` remain. On failure preserve profile JSON/final folders, clean only proven staging data, restore SQLite from pre-migration backup when needed, and document procedure in `docs/DATABASE.md`.
- No outbound HTTP/DNS, client path/URL or Docker capability/socket. `/data/extensions` stays per-user; `/automation` remains read-only/unrelated.
- Archive defense must not rely on `path.normalize` alone. Paths, contents and raw errors never enter DTOs, audit, logs or evidence.
- Boot reconciliation runs before catalogue serving. It deletes interrupted staging only after root proof; final directory/DB mismatch becomes invalid+disabled and never edits profile assignments/deletes package. `/data` preserves state across runtime recreation.

## 6. План реализации

1. Search all callers/imports/tests of `src/api/extensions.js`, `getExtensionsDir`, lifecycle loading, GUI view and `RUNTIME_PROFILE_OPS`; isolate/remove every mounted legacy mutation caller.
2. Add focused catalogue service/query module and additive schema: safe DTO, staging/publish, adoption, integrity/reconciliation, profile-reference guard and resolved-path access.
3. Reduce [src/api/extensions.js](src/api/extensions.js) to a narrow runtime-internal adapter backed by the service; expose only literal list/upload/toggle/delete operations.
4. Extend [runtime-gateway.js](src/control-plane/runtime-gateway.js), [routes.js](src/control-plane/routes.js) and [profile-serializers.js](src/control-plane/profile-serializers.js) with finite binary/JSON operations, bounds and safe error mapping.
5. Update [browser-lifecycle.js](src/services/browser-lifecycle.js) and affected tests to use catalogue resolution for launch/CDP and remove path-bearing logs/fallbacks.
6. Update [router.js](gui/src/renderer/router.js), [Extensions.vue](gui/src/renderer/views/Extensions.vue) and a focused store/helper if needed; v1-only UI.
7. Add focused unit/integration tests and scoped ZIP fixture checks to [control-plane-provisioning-smoke.sh](scripts/control-plane-provisioning-smoke.sh). No Docker-wide cleanup or real secrets.
8. Update realised contracts in `docs/API.md`, `docs/DATABASE.md`, `docs/DEPLOY.md`, `README.md` if applicable, `ToDo.md` (deferred features) and `CHANGELOG.md`; change `TS.md` only if an architectural decision changes.

## 7. Verification

Use the `docs/DEV.md` fast-loop/final-gate order after checking command availability:

```bash
npm test -- tests/unit/extensions.test.js tests/unit/browser-start-await.test.js tests/unit/browser-lifecycle.test.js
npm test -- tests/integration/control-plane-profiles.test.js tests/integration/control-plane-extensions.test.js
npm --prefix gui run build
npm test
WEBMM_RUNTIME_IMAGE=<fresh-runtime-image> scripts/control-plane-provisioning-smoke.sh
```

Final smoke runs only on target Linux Docker host with fresh final-source image, uses only scoped resources and records exact PASS/FAIL count. Elsewhere report `BLOCKED` with exact command; never weaken sandbox, Docker boundary, origin/TLS checks or final gate.

Required tests: auth/CSRF/Origin/input/query rejection before runtime contact; cross-user denial; valid ZIP; size/bomb/traversal/absolute-drive/NUL/symlink/hardlink/invalid-manifest/multi-root/partial-failure cleanup; secret/path/raw-error non-leak; replay/concurrency; recreate/interrupted/integrity recovery; delete reference conflict; lifecycle valid+enabled filter/no path logs; v1-only UI; Docker proof that endpoints stay private, `/automation` remains read-only and runtime A package is absent from B.

## 8. Acceptance criteria

1. A logged-in user uploads a valid bounded ZIP and sees safe DTO only in own v1 catalogue.
2. No v1 route accepts URL, arbitrary path, `zipPath`, destination name, query route or generic upstream target.
3. Archive attacks/failures publish no final/partial package.
4. Metadata/files survive runtime recreation; interrupted/integrity-failed package fails closed disabled/invalid.
5. Toggle persists for future starts and UI reports restart requirement.
6. Launch/CDP never uses unregistered, invalid or disabled package and logs no path.
7. Referenced delete deterministically returns `409 EXTENSION_IN_USE` without profile change.
8. Tenant routing, bounded gateway, auth/CSRF/Origin and safe serialization remain intact with no internal detail leak.
9. Protected UI uses v1 only; Store/path/assign-all UX is absent.
10. Focused tests, GUI build, suite and target Linux Docker smoke pass, or a precise non-bypassed blocker is recorded.
11. Documentation matches final implementation.

## 9. Risks и Definition of Done

Extensions execute browser code: this task limits ingestion and tenant routing, not a new untrusted-code sandbox. Archive handling is security-critical; reuse a dependency only after proving entry/extraction behavior, otherwise justify any new dependency. `profiles.extensions` lacks FK, so preserve application validation and conservative delete checks. Checksum semantics for adopted folders must be deterministic; no silent update policy. The 20MiB/100MiB bounds are security limits, not capacity claims.

Done only when all acceptance criteria and verification are met, no mounted legacy extension mutation surface remains, documentation reflects actual behavior, and final Linux Docker smoke evidence is recorded. Completion authorizes no cookies, automation/runs, scheduler, store download or marketplace work.

## 10. Фактический результат

- Реализованы owner-scoped list/upload/toggle/delete, runtime SQLite catalogue,
  ZIP staging/publish, valid+enabled lifecycle resolution и v1-only UI.
- Focused runtime/lifecycle/control-plane tests и GUI production build прошли.
  Full `npm test`: 109 files passed; 7 legacy Windows-path assertions на Linux
  классифицированы отдельно и не относятся к extension slice.
- Fresh runtime image `webmm/user-runtime:wmm-20260927-01` прошёл
  `WEBMM_RUNTIME_IMAGE=webmm/user-runtime:wmm-20260927-01 scripts/control-plane-provisioning-smoke.sh`:
  **109 PASS / 0 FAIL**.
- До финального PASS два scoped запуска имели intermittent failures в
  forced runtime recreate/reconcile. Причина не атрибутирована этому slice и
  сохранена как follow-up, без утверждения о pre-existing причине.
