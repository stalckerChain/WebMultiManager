# TASK — WMM-20260929-01: operator-managed trusted automation catalogue

| Field | Value |
|---|---|
| Status | ACCEPTED — implementation complete |
| Scope | One global catalogue policy and read-only project discovery; no execution |
| Prerequisites | WMM-20260928-02 accepted (`ba33363`) |
| Accepted implementation | `8a24e9c`, review fixes `20130cf`, `9a843cd`, final durability fix `acfe9ac` |

## Acceptance record

The implementation is accepted after architecture review. Independently
verified on the final commit:

- targeted catalogue unit and control-plane integration tests: **15/15 PASS**;
- scoped lint of changed production modules: PASS;
- root `npm run build`: PASS, with `gui/dist/index.html` produced.

Developer evidence from the approved Linux Docker host: scoped
`scripts/catalogue-policy-docker-smoke.sh` **20/0 PASS**. It covers the
admin allowlist update, owner-filtered public list, restart persistence,
invalid-update rollback, stale revision conflict and runtime-shaped mount
isolation. The host-only smoke was not rerun from this Windows review host.

The full repository lint still reports two pre-existing `no-control-regex`
errors in `src/services/extension-catalogue.js`; neither lies in this slice.

## 1. Контекст и цель

В user runtime уже монтируется общий operator-owned каталог `/automation:ro`,
но в репозитории он содержит только `VERSION` и `README.md`; public v1 API
не предоставляет automation projects. Унаследованные `src/api/projects.js` и
`src/api/runs.js` читают произвольный `stAuto0_path`, меняют runtime SQLite и
могут запускать Python с API token. Они не соответствуют server trust boundary
и не являются кандидатом на публикацию.

Оператор должен иметь возможность сделать `git pull` каталога проектов,
просмотреть все корректные project manifests в своей панели и глобально
разрешить подмножество проектов. Обычный пользователь должен через web UI и
`/api/v1` видеть только разрешённые метаданные, не получая путь, исходный код,
entrypoint или возможность выбрать/исполнить неразрешённый проект.

## 2. Scope

Входит:

- versioned, декларативный manifest каждого operator-supplied проекта;
- полный admin-only просмотр валидных и невалидных manifest records;
- глобальный текстовый allowlist `enabled-projects.txt`, изменяемый только
  admin через control-plane API/UI;
- user-facing read-only `GET /api/v1/projects`, возвращающий только enabled +
  valid records;
- минимальные admin и user UI views для управления policy и просмотра
  доступных проектов;
- atomic write, persistence и audit policy changes;
- unit, API integration, GUI build и Docker smoke для данного контракта;
- точное обновление `README.md`, `docs/API.md`, `docs/DATABASE.md`,
  `docs/DEPLOY.md`, `ToDo.md` и `CHANGELOG.md` по факту реализации.

Не входит:

- `Run`, `RunTask`, executor, Python process, CDP context, leases,
  cancellation/timeout, logs, scheduler или matrix;
- загрузка кода пользователем, редактирование source, `git pull` из UI,
  repository credentials и external downloads;
- per-user allowlist, marketplace, sharing, signing/update packages;
- публикация legacy `/api/projects`, `/api/runs`, `/api/matrix`,
  `/api/schedules`, Settings automation или их legacy stores/views;
- изменение Docker socket, provisioner privilege, topology, resource policy,
  browser lifecycle, runtime SQLite или version проекта.

## 3. Подтверждённое текущее состояние

- `automation/README.md` и `automation/VERSION` задают общий read-only
  versioned catalogue, но executable projects отсутствуют.
- `src/provisioner/service.js` монтирует automation root в каждый user runtime
  как `/automation:ro`; `scripts/container-entrypoint.sh` только проверяет
  наличие mount. Runtime не может безопасно записывать policy.
- Control plane имеет isolated SQLite (`src/control-plane/db.js`), web sessions
  и существующие роли ровно `admin|user` (`src/control-plane/users.js`).
  `POST /api/v1/operator/users` уже проверяет admin session + CSRF в
  `src/control-plane/routes.js`.
- Публичный control-plane allowlist сейчас ограничен health, profiles,
  proxies, extensions, manual browser lifecycle, stream и cookies.
  `src/control-plane/runtime-gateway.js` не должен становиться generic proxy.
- GUI маршруты automation намеренно unavailable
  (`gui/src/renderer/router.js`), а legacy Projects/Runs routes смонтированы
  только внутри user runtime (`src/core/app.js`).
- `TS.md` §§5.3, 14, 17–18, 20–21 требуют read-only trusted catalogue,
  server-resolved paths, owner authorization и отсутствие произвольного
  executable/path от client.

## 4. Согласованное решение

### 4.1. Layout source catalogue

Оператор обновляет исходный каталог вне browser UI (например, своим `git
pull`). Внутри shared automation root каждый проект обязан иметь:

```text
/automation/projects/<projectId>/project.json
```

`projectId` — ASCII slug `[a-z0-9][a-z0-9-]{0,62}`. `project.json` — UTF-8
JSON, bounded по размеру, с manifest format/version, `projectId`, display name,
project version, относительным entrypoint, bounded timeout и optional declared
configuration schema/defaults. Реализация валидирует JSON и все поля, не
загружает module, не запускает executable и не следует symlink за catalog root.

Entry point проверяется как нормализованный относительный путь внутри
соответствующего project directory. Он не возвращается обычному пользователю
и не является командой этой задачи.

### 4.2. Global textual policy

Единственный source of truth включения — `enabled-projects.txt` в отдельном
control-plane-owned persistent policy root, **не** в `/automation` и никогда
в user runtime. Непустая некомментируемая строка — один `projectId`; blank
lines и строки после optional `#` comment игнорируются. Дубликаты
нормализуются. Невалидные IDs или IDs без valid manifest сохраняться не могут.

Control plane читает catalogue source read-only и policy file из explicitly
configured absolute path under the policy root. Admin update:

1. получает desired full ordered list IDs;
2. заново сканирует и валидирует manifests;
3. проверяет list, uniqueness и существование каждого valid project;
4. пишет temporary sibling file с restrictive permissions;
5. fsync + atomic rename заменяют `enabled-projects.txt`;
6. возвращает sanitized policy DTO и пишет audit event.

Ошибка до rename оставляет старый allowlist доступным. В read path malformed
или отсутствующий policy означает fail-closed empty enabled list и safe health/
diagnostic для admin; source files и internal paths в ответ не попадают.

Deployment добавляет отдельный persistent control-plane policy mount и exact
validated configuration variables для catalogue root и policy path. Этот mount
не передаётся provisioner или user runtimes; `/automation` остаётся одинаковым
read-only source mount во всех runtime.

### 4.3. API and authorization

Новые literal control-plane operations (all require authenticated session):

| Endpoint | Access | CSRF | Contract |
|---|---|---|---|
| `GET /api/v1/projects` | `admin` or `user` | no | enabled + valid public project DTOs only |
| `GET /api/v1/operator/projects` | `admin` | no | all manifest records plus `enabled`, bounded safe validation status/code |
| `PUT /api/v1/operator/projects/enabled` | `admin` | yes | replaces complete global allowlist with `{ projectIds: string[] }` |

Public DTO contains only `projectId`, `displayName`, `version`, allowed
configuration descriptor/defaults where safe, `timeoutSeconds` and catalogue
format version. Operator DTO MAY include bounded validation `code`, but never
source path, raw parse error, entrypoint, source content, environment,
credentials or Docker/runtime detail.

The `PUT` request rejects query parameters, unexpected keys, oversized body,
invalid/duplicate IDs and unknown/invalid projects with stable error codes.
It does not call a runtime, does not provision a container and is not a
runtime-gateway operation. Admin-only authorization is server-side; hiding a
button is not a security control.

### 4.4. UI

Add a read-only Projects route for authenticated users. It lists only
`GET /api/v1/projects` data and has clear empty/unavailable states. Add an
admin-only catalogue-management route/view that lists operator records and
edits enabled checkboxes as one complete replacement. The role from
`GET /api/v1/auth/me` controls navigation visibility, but direct navigation
still relies on API authorization. Do not re-enable legacy automation matrix,
Runs, History or Scheduler routes.

## 5. API/DB/security contracts

- Policy is global to one installation, not user-scoped and not stored in a
  user runtime database.
- No schema migration is required unless an audit persistence mechanism is
  necessary; prefer existing structured audit facility. If a table is added,
  make it additive, documented, WAL/foreign-key compatible, with migration
  checks and restore procedure.
- Catalogue and policy paths are deployment configuration, absolute,
  canonicalized and fail closed outside their configured roots. Requests never
  contain a filesystem path, URL, command or project executable.
- Never expose code, full filesystem paths, manifest raw content, entrypoint,
  repository metadata, internal mounts, token or secret in responses/logs.
- No user runtime, browser or automation process gains write access to source
  or policy; no Docker socket/capability changes.
- Concurrent admin updates must have an explicit optimistic revision/ETag or
  serialized write policy; a stale full-list write must return conflict rather
  than silently remove a concurrent change.

## 6. Implementation plan

1. Add a focused control-plane catalogue-policy service (new module under
   `src/control-plane/`) that resolves config, safely scans manifests,
   validates manifest/entrypoint boundaries, parses policy and atomically
   writes it. Keep filesystem details out of Express handlers.
2. Wire control-plane startup/deployment (`scripts/webmm-control-plane.js`,
   `compose.yaml`, `compose.dev.yaml`, relevant Dockerfile/config templates)
   to mount and validate the operator-only policy root; document creation and
   backup behaviour. Keep user-runtime `automation:ro` contract unchanged.
3. Add the three literal control-plane routes in
   `src/control-plane/routes.js`, serializers and stable errors. Do not add a
   generic runtime request operation or mount legacy project router in v1.
4. Add focused control-plane integration and unit tests for manifest validity,
   symlink/traversal rejection, empty/malformed policy fail-closed behaviour,
   atomic replacement/rollback, role/CSRF checks, concurrent stale writes,
   public DTO redaction and absence of runtime/provisioner calls.
5. Add new API client/store and small user/admin catalogue views/routes under
   `gui/src/renderer/`. Show admin management only for `role === 'admin'`;
   leave all legacy automation execution screens unavailable.
6. Extend the scoped Linux Docker smoke to mount a disposable operator
   catalogue/policy root; prove admin update, user filtered list, restart
   persistence, invalid update rollback and that user runtime cannot change
   source/policy. Keep evidence sanitized.
7. Update the named documentation to describe only the implemented contract;
   move this item from `ToDo.md` to `CHANGELOG.md` after accepted evidence.

## 7. Verification

Developer must record exact commands that exist at implementation time. At a
minimum run:

```powershell
npx vitest run tests/unit/<catalogue-policy-tests> tests/integration/<control-plane-catalogue-tests>
npm run build
```

On the approved Linux Docker host, run the new scoped catalogue smoke and the
required clean-image regression smoke. Evidence must include PASS/FAIL totals,
image/source identity and only sanitized metadata; it must not include source
paths, tokens, cookies, manifest bodies or Docker internal endpoints.

## 8. Acceptance criteria

1. A pull-provided valid manifest is visible to admin; disabled projects are
   invisible through the public endpoint and user UI.
2. Admin can atomically replace the global enabled list; the change survives
   control-plane restart and is reflected in subsequent user requests.
3. A normal user cannot list all projects, modify the policy or infer disabled
   project details; direct API calls return the documented authorization error.
4. Bad JSON, oversized file, wrong manifest version/ID, traversal, symlink
   escape, duplicate/invalid ID and missing policy fail safely without code
   execution or a partial policy write.
5. A failed update preserves the previously active allowlist; a stale write
   cannot overwrite a newer revision silently.
6. No request can choose filesystem location, host, port, URL, executable or
   runtime target, and the implementation does not contact a user runtime.
7. `/automation` remains source-only and read-only in every user runtime;
   the policy writable root remains absent from them.
8. Targeted tests, production GUI build and scoped Linux Docker smoke pass;
   required docs describe the result and legacy automation API remains
   unmounted from public v1.

## 9. Risks and constraints

- Operator `git pull` is explicitly outside the web UI. The feature observes
  only a completed checkout; it does not solve update authenticity or signing.
- A globally shared allowlist intentionally grants every user the same project
  choices. Per-user entitlement requires a later separate decision.
- Manifest data is operator-trusted but must still be parsed as untrusted input
  to keep corrupted checkouts from breaking control plane or leaking paths.
- This task does not prove a project can execute. The next automation slice
  must consume only a currently enabled, validated manifest and revalidate it
  when creating a Run.

## 10. Persistent Goal

Implement the operator-managed trusted automation catalogue completely: admin
can atomically maintain the global textual allowlist and users can see only
valid enabled projects through safe v1/UI surfaces. Do not end after a partial
report when a clear implementation or verification step remains. Completion
requires targeted tests, GUI build and sanitized Linux Docker evidence. Stop
only for an unavailable external dependency/secret, a required scope decision,
an unavailable environment, or a proven blocker with evidence and the next
safe action.

## 11. Definition of Done

All acceptance criteria are evidenced; documentation matches the implemented
contract; this acceptance record points to the implementation/evidence; and no
production capability beyond this catalogue-policy slice has been introduced.
