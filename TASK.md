# TASK — WMM-20260930-01: trusted automation single-task execution

| Field | Value |
|---|---|
| Status | APPROVED FOR IMPLEMENTATION |
| Scope | One enabled trusted project on one profile, with safe process, lease, cancellation and result retrieval |
| Prerequisite | WMM-20260929-01 accepted (`c94e4da`) |
| Persistent Goal | Activate §12 in the developer task before implementation |

## 1. Context and goal

WMM-20260929-01 provides the operator-managed, read-only catalogue and a global enabled-project policy. Users can discover approved project metadata, but cannot run any project. This task delivers the smallest complete execution vertical slice: an authenticated user starts exactly one approved project against exactly one of their profiles and can obtain the resulting status and bounded log view.

The implementation MUST NOT publish or adapt inherited desktop automation surfaces as v1. `src/api/projects.js`, `src/api/runs.js`, `src/api/internal-runs.js`, `src/executor/*`, `src/scheduler/*`, Settings automation configuration and their GUI views derive executable locations and Python settings from legacy runtime state, use the old API token/process protocol, and do not satisfy the current control-plane/runtime trust boundary. They remain legacy-only.

## 2. Scope

In scope:

- a new v1 Run and exactly one RunTask in the requesting user's runtime SQLite;
- creation, snapshotting, dispatch, read/status and idempotent cancellation through the authenticated control plane and a fixed runtime-internal adapter;
- execution only of a currently valid and enabled catalogue manifest;
- an `automation` profile lease, browser lifecycle, fixed Python project protocol, bounded timeout, process-group cleanup, log/output isolation and restart reconciliation;
- minimal UI: select one eligible profile from an enabled project, start it, observe its status and open its bounded text log;
- focused unit/integration/UI tests and Linux Docker proof with a harmless fixture project.

Out of scope:

- matrix/batch selection; more than one profile/project per Run; queues, configurable concurrency, retry, history pagination, WebSocket events, schedules, templates and scheduled dispatch;
- project-specific user configuration, secrets, account/wallet setup, uploads, code editing, git operations, downloads, callbacks from the child process or arbitrary child commands;
- using an existing manual browser session; a task owns its browser instance and closes it on a terminal outcome;
- changing control-plane topology, user-runtime Docker privileges, global resource admission policy, shared catalogue policy, browser stream behavior, proxy/extensions/cookies contracts, or legacy API behavior.

## 3. Confirmed current state

- The accepted catalogue exposes metadata through `GET /api/v1/projects`. It validates manifests in `src/control-plane/catalogue-policy.js`; a runtime has the same `/automation:ro` source mount but never the writable policy root. The v1 catalogue intentionally has no execution endpoint.
- `scripts/webmm-control-plane.js` mounts `createControlPlaneRouter()` at `/api/v1`. `src/control-plane/runtime-gateway.js` already enforces literal fixed-target operations and derives runtime host/Bearer only from the session owner.
- `src/core/app.js` runs in each user runtime and mounts the narrow private browser adapter at `/api/browser-lifecycle`, alongside legacy `/api/runs` and desktop routes. The latter are not mounted by the control plane.
- `BrowserLifecycleService` and `profile_leases`/`browser_instances` in runtime SQLite already enforce one active profile lease and recovery. The service accepts an owner type, but its durable acquisition currently records `ownerType: 'manual'` unconditionally; this must be corrected, not bypassed with another lock.
- TS.md §§5.3, 6.8, 9, 14, 15, 17–18 and 22 require server-resolved trusted source, an automation lease, an isolated process context, timeout/cancel cleanup and no secrets/CDP endpoint in argv, URLs or logs.

## 4. Agreed design

### 4.1 Run model and project snapshot

One `POST /api/v1/runs` creates one immutable user-runtime Run plus exactly one RunTask. Its strict request body is:

```json
{ "projectId": "example-project", "profileId": "canonical-uuid" }
```

Before contacting the runtime, the control plane reloads the catalogue and policy and requires `projectId` to be valid and enabled. It constructs a safe execution snapshot from the validated manifest: `projectId`, manifest version, catalogue format/version, `timeoutSeconds`, and a server-resolved entrypoint identity. The client never submits or overrides an entrypoint, path, command, environment, timeout, catalogue revision or CDP target.

The runtime repeats manifest/path validation against its own `/automation:ro` mount before spawn and requires it to match the supplied snapshot. A changed/missing/invalid manifest or mismatch fails the Run with `PROJECT_SOURCE_CHANGED`/`PROJECT_UNAVAILABLE`; it must not run whatever file appeared after creation. Define and document a bounded snapshot identity (at minimum SHA-256 of manifest bytes plus project ID/version), and compare it at dispatch. No source code or paths are returned.

Runtime SQLite receives additive v1 tables/queries, separate from legacy `projects`, `runs` and `run_tasks`: use names such as `automation_runs_v1` and `automation_run_tasks_v1`. No destructive migration or reinterpretation of legacy rows is allowed. A Run has a random opaque UUID, profile/project snapshot, terminal timestamps and stable state. A task has its UUID, internal lease/browser identity, timestamps, bounded stable failure code and log path. Never persist CDP URLs, tokens, raw argv, secrets or raw stderr as DB fields.

```text
Run:     queued -> running -> completed | failed | cancelled | timed_out
RunTask: queued -> waiting_lease -> starting_browser -> running
                    -> completed | failed | cancelled | timed_out
```

Dispatch is immediate. A profile with a manual lease yields `409 PROFILE_BUSY` at creation and creates no Run. There is no waiting queue: `waiting_lease` is only a durable race transition and must settle to a terminal result, never wait indefinitely.

### 4.2 Public and private API contracts

All public routes require a control-plane session; mutations also require current CSRF. They reject query parameters and unknown body keys. `userId`, runtime host, Bearer credential and private route derive only server-side.

| Public route | Request / response | Semantics |
|---|---|---|
| `POST /api/v1/runs` | strict body above → `201` safe Run DTO | validates enabled project, profile UUID and a running owner runtime, then creates/starts one task |
| `GET /api/v1/runs/:runId` | no body → safe Run DTO | reads only the requesting user's runtime record |
| `POST /api/v1/runs/:runId/cancel` | `{}` → safe Run DTO | idempotent; terminal Run is unchanged |
| `GET /api/v1/runs/:runId/log` | no body → `text/plain; charset=utf-8` | bounded safe tail of this task log |

Safe DTO: `{ runId, projectId, profileId, status, createdAt, startedAt|null, completedAt|null, failure? }`. `failure` contains only a documented stable code and fixed safe message. It never includes an upstream response, source path, argv, env, stack, raw stderr, CDP address, Docker detail, token, cookie or secret.

Add exactly four matching literal operations in `RUNTIME_AUTOMATION_OPS` in `src/control-plane/runtime-gateway.js`, targeting one new private adapter such as `/api/automation-runtime/...`. Each has its own bounded JSON request/response size and timeout. The gateway accepts no arbitrary path, method, headers, redirects, upgrade or runtime target, and relays only validated safe DTOs/errors. Create responds after durable acceptance/dispatch, never child completion.

Stable errors: `INVALID_RUN_INPUT` (400), `PROJECT_NOT_FOUND` (404), `PROJECT_NOT_ENABLED` (409), `PROFILE_NOT_FOUND` (404), `PROFILE_BUSY` (409), `RUN_NOT_FOUND` (404), `RUNTIME_NOT_READY` (409), `RUNTIME_UNAVAILABLE` (503), `RUN_CONFLICT` (409), `CSRF_FAILED` (403), `RUN_LOG_UNAVAILABLE` (503 only for unrecoverable log read). Disabled versus unknown projects must be non-enumerating for normal users.

### 4.3 Fixed Python protocol and isolation

The runtime image supplies one operator-configured absolute Python interpreter (`WEBMM_AUTOMATION_PYTHON`), validated at startup as an executable regular file. No UI/runtime Settings override or fallback to host/home/legacy `stAuto0_path` or `python_path` is allowed. Docker build/deployment docs state how interpreter and dependencies are supplied.

For an accepted task the executor:

1. atomically records the lease with owner `automation:<runId>:<runTaskId>`;
2. starts an isolated browser via `BrowserLifecycleService` with `ownerType: 'automation'`;
3. creates a private `0600` context file under a runtime temporary root containing only `runId`, `runTaskId`, `profileId`, internal CDP endpoint and resolved output directory;
4. launches the fixed interpreter with validated entrypoint and exactly `--webmm-context-file <path>`; child `cwd` is per-task writable output/work, never `/automation`;
5. captures stdout/stderr in `/logs/runs/<runId>/<runTaskId>/` with a documented maximum size;
6. on exit/cancel/timeout/start failure/shutdown, terminates only the child process group (bounded graceful then forced cleanup), removes the context file, stops its browser, releases the lease and commits exactly one terminal state.

The child receives a minimized allowlisted environment: no control-plane session, runtime Bearer, API token, Docker credential, proxy password, cookie values or host filesystem paths. CDP exists only in the `0600` file, not argv/env/log/events. Source is read-only; profile data and other user mounts are inaccessible; no Docker/socket/capability/seccomp weakening is permitted. Exit `0` completes; nonzero fails. Manifest `timeoutSeconds` is the task timeout. No child callback/status API is created.

### 4.4 Ownership, recovery and logs

`BrowserLifecycleService` must pass validated `ownerType` to durable lease acquisition rather than hard-code `manual`. Its stop path needs owner-aware authorization: public manual lifecycle cannot stop an automation lease; executor cleanup can stop only matching run/task-owned instance. Owner IDs never enter public browser DTOs.

Before accepting private automation traffic on boot, reconcile nonterminal v1 tasks. Prove child ownership via recorded scoped identity; otherwise kill only that group, remove context, clean up its browser/lease and mark `failed` with `INTERRUPTED_BY_RESTART`. This is idempotent; never PID-only matching, `pkill`, wildcard kill/broad delete, or manual-instance cleanup. Persistent profile data and completed logs survive restart.

Log retrieval is owner-scoped at both boundaries, follows no symlink, reads only the resolved task log below run-log root, returns a capped tail as `text/plain; charset=utf-8`, and never becomes generic file API. Context/private endpoints must never appear in logs. UI renders logs as text, not HTML.

### 4.5 UI

Extend the accepted v1 Projects experience. For each enabled project, user selects one own profile and starts a run. Disable action while runtime unavailable/request in flight. Show only safe status/timestamps/bounded log; cancel only while nonterminal. Do not re-enable legacy Matrix/Runs/Scheduler views, APIs or stores.

## 5. Functional and security requirements

1. User launches only one valid enabled project in their running runtime on one existing own profile.
2. Successful request creates one v1 Run/Task; failure before durable creation creates none; later error yields one terminal record.
3. Task owns an `automation` lease and new browser; it never attaches to a manual browser, and manual operations cannot steal/stop it.
4. Source change/invalidity, browser or child failure, cancel, timeout and restart always settle stable terminal status and scoped cleanup.
5. User can read/cancel only their Run; another user cannot infer its Run/log/status/source.
6. Repeated cancel racing natural exit/timeout produces one terminal commit; late events never overwrite it.
7. Use strict schemas, body limits, literal maps and DB transactions for atomic state/lease changes. Treat catalogue files and output as untrusted for parsing/rendering.
8. Audit only safe `runId`, `runTaskId`, `projectId`, `profileId`, user/action/outcome; never context/log body/path/credentials/CDP/argv.

## 6. Implementation plan and affected areas

1. Add focused v1 manifest snapshot validation shared only by control plane/runtime-safe code; scanning never imports/executes a project.
2. Add additive v1 Run/Task schema and persistence in `src/db/schema.js` and a dedicated runtime module, including migration/reconciliation queries. Leave legacy tables untouched.
3. Add runtime executor, process-group controller, bounded log/context helpers and narrow authenticated router; mount only this router from `src/core/app.js`.
4. Correct `src/services/browser-lifecycle.js` and persistence only for true automation ownership and owner-aware cleanup; extend lifecycle tests.
5. Add `RUNTIME_AUTOMATION_OPS` transport/serializers to `src/control-plane/runtime-gateway.js`; wire four public routes and error mapping in `src/control-plane/routes.js`.
6. Add fixed runtime-image/deployment configuration for `WEBMM_AUTOMATION_PYTHON` and a harmless fixture catalogue project using `--webmm-context-file`, without external calls/secrets.
7. Extend v1 Projects client/store/view only; no legacy automation fallback.
8. Add tests/smoke and update `README.md`, `docs/API.md`, `docs/DATABASE.md`, `docs/DEPLOY.md`, `CHANGELOG.md`, `ToDo.md` strictly by implementation fact.

## 7. Migration and rollback

- Migration is additive per user runtime SQLite, safe on existing DBs and leaves all legacy records unchanged.
- Rollback stops dispatch, cleans active v1 tasks with this bounded contract, then disables v1 route/image feature. It never deletes profiles, browser data, legacy tables or accepted logs.
- If no validated fixed Python interpreter exists, automation readiness fails safely; do not guess a host/legacy path.

## 8. Verification

Developer must record exact existing commands. At minimum:

```powershell
npx vitest run tests/unit/<automation-v1-tests> tests/unit/<lifecycle-owner-tests> tests/integration/<control-plane-automation-v1-tests>
npm run lint
npm run build
```

On approved Linux Docker host, fresh image scoped smoke must prove:

1. enabled harmless fixture runs on one stopped owner profile and reaches `completed`, with log, browser closure and released automation lease;
2. disabled/unknown/tampered manifest never spawns; manual busy profile creates no run/process;
3. cancel and timeout terminate only task child/browser with no context/lease/process leak; repeat cancel is deterministic;
4. context/CDP/token never appears in argv, DTOs, audit/app logs or returned log;
5. runtime recreation marks active task `INTERRUPTED_BY_RESTART`, releases only its resources, preserves profile data/logs;
6. second user cannot read/cancel/log first user's Run; user runtime has neither policy mount nor Docker capability.

Evidence contains image/source identity and PASS/FAIL totals only, never secrets, CDP, raw manifest/context, host paths or Docker internals.

## 9. Acceptance criteria

1. `POST /api/v1/runs` accepts only one enabled valid project/owner profile, creates one safe v1 Run/Task and returns promptly.
2. Fixture project completes through private CDP context; source is read-only, output/log is user-scoped, and legacy executor/settings/API do not participate.
3. Manual/automation starts conflict through the same durable lease; persisted owner type is accurate and there is no second lock.
4. Cancel, timeout, child/browser failure and restart leave no active task child/context/browser/lease; unrelated work stays intact.
5. Disabled/malformed/changed/unavailable source cannot execute; client selects no path/command/timeout/env/endpoint/runtime/user.
6. APIs reject invalid body/query/upstream data safely, preserve cross-user isolation, return only safe documented DTO/errors.
7. Log is owner-scoped, bounded/text-only and cannot read arbitrary files or expose secrets/endpoints.
8. Targeted tests, lint, GUI build and scoped fresh-image Linux Docker smoke pass; documentation matches contract and exclusions.

## 10. Risks and constraints

- This defines a new project protocol; existing operator scripts must adapt. Legacy stAuto0 flags/token callbacks are forbidden.
- A shared catalogue can change while task waits. Snapshot check fails rather than runs changed code; atomic release pinning is a future task.
- Child has private CDP for its selected browser and remains trusted operator code, not untrusted-code sandbox.
- This proves secure one-task execution, not capacity/fair scheduling; concurrency, matrix, scheduler and multi-host admission are later work.

## 11. Documentation requirements

Document the exact manifest snapshot identity, Python delivery/configuration, public/private routes/DTO/errors, v1 runtime schema, task state/cleanup/recovery, run-log bounds and operator fixture/deployment workflow. Move this candidate in `ToDo.md` only after accepted evidence; do not claim scheduler/batch/retry implemented.

## 12. Persistent Goal

Implement WMM-20260930-01 completely: one authenticated owner safely runs, observes and cancels exactly one currently enabled trusted catalogue project on one own profile through the v1 control-plane/runtime boundary. Preserve read-only catalogue, user isolation, owner-aware durable lease, source snapshot and scoped cleanup. Continue after partial implementation, test failure or investigation with the next clear implementation/verification step; do not end with a status report while one exists. Completion requires every acceptance evidence, targeted tests, lint, GUI build and sanitized fresh-image Linux Docker smoke. Stop only for unavailable required external dependency/secret, a decision expanding scope, unavailable environment, or proven blocker with evidence and next safe action.

## 13. Definition of Done

All acceptance criteria are evidenced on final commit; public/private API, runtime schema, image/deployment and docs agree; legacy automation remains outside v1; and no security boundary or unrelated capability broadened.
