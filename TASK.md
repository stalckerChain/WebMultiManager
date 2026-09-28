# TASK — WMM-20260930-02: stable CloakBrowser cold-start in fresh Linux runtime

| Field | Value |
|---|---|
| Status | APPROVED FOR IMPLEMENTATION |
| Scope | Runtime/container conditions for the first CloakBrowser launch of a new profile on Linux |
| Baseline | 77c0a4467fc60c9bf479e1e396ab3112d93471ad on origin/main |
| Predecessor | WMM-20260930-01 is functionally accepted |
| Persistent Goal | Developer activates §11 before implementation |

## 1. Context and goal

WMM-20260930-01 has complete Linux fresh-image evidence: the same final commit
passed the two-user automation smoke 22/22. One earlier fresh-image run reached
21/22 because the first browser launch for a newly created profile did not
become ready. The existing lifecycle correctly settled a safe failure, cleaned
up and released the lease; a rerun of the same SHA subsequently passed 22/22.

Investigate and remove the confirmed cold-start cause in the Linux runtime or
container launch environment. The target is a reliable first CloakBrowser
process launch for a new profile on a fresh user-runtime image, not a redesign
of browser automation.

## 2. Scope

In scope:

- reproduce or characterize the first launch of a valid new profile in a fresh
  Linux Docker runtime;
- trace the production start path through profile preparation, persistent
  data/log ownership, runtime environment, Xvfb, CloakBrowser spawn and
  process/lifecycle cleanup;
- identify and fix only an evidenced runtime, container setup, launch command,
  filesystem ownership, display allocation or process-lifecycle defect;
- retain correct terminal settlement, profile lease release and exact cleanup
  on an unsuccessful launch;
- add focused regression tests for the proven cause;
- add a Linux fresh-image first-launch verification and produce evidence from
  three independent fresh runs;
- rerun the existing full automation-v1 smoke after the fix.

Out of scope:

- CDP timeout, retry, readiness semantics, endpoint format or protocol changes;
- Python automation scripts, their CDP behavior, executor, Run/RunTask,
  cancellation, timeout, scheduler or catalogue changes;
- public browser/API error contract, DB schema or migration;
- Docker network/provisioning topology, host Docker cleanup/prune, Docker daemon
  settings, resource capacity work, Windows/desktop support or vendor upgrades.

If evidence shows that the browser process and runtime environment are healthy
and the only remaining condition is CDP-level waiting/behavior, record the
sanitized evidence and stop for a separate script-system decision. Do not
change the core CDP policy in this task.

## 3. Confirmed current state

- TS.md requires Docker-first Linux deployment, a separate non-root runtime per
  user, persistent user data/logs, internal browser endpoints and independent
  browser lifecycle.
- The user runtime runs as UID/GID 10001; its data and log volumes are prepared
  by the provisioner-owned bounded initializer. Runtime does not receive Docker
  socket or host browser ports.
- src/services/browser-lifecycle.js owns profile lifecycle, durable state and
  profile lease transitions. Runtime adapters own the actual local
  Xvfb/CloakBrowser process start and cleanup.
- scripts/automation-v1-docker-smoke.sh builds fresh images without source bind
  mounts, provisions two isolated users, creates profiles and has exact
  invocation-scoped cleanup plus a sanitized final PASS/FAIL total.
- The prior failed smoke did not prove the cause. No timeout or retry tuning is
  authorized by this task.

## 4. Required approach

### 4.1 Diagnose launch, do not tune CDP

On the approved Linux Docker host, inspect the actual fresh-profile start path.
Establish which of these product-owned phases fails or prove they all succeed:

1. profile directory and required runtime state preparation;
2. UID/GID 10001 access to own data, logs and temporary locations;
3. display/resource allocation and Xvfb startup;
4. CloakBrowser command construction and child-process spawn;
5. immediate child exit, signal, filesystem/permission or launch dependency
   failure;
6. attempt-owned terminal cleanup and lease release.

Diagnostics must use server-controlled phase names and safe error classes only.
Do not publish CDP URL/port, PID, full command line, Docker ID, host path,
cookie, token, request body or raw browser/daemon output.

### 4.2 Fix only the confirmed product-owned cause

The minimal repair may modify the owning runtime/lifecycle/container setup only
when the failure phase proves it necessary. It must:

- keep the runtime non-root and preserve its no-Docker/no-host-port boundary;
- keep data and logs per-user and persistent across runtime recreation;
- avoid global sleeps, arbitrary repeat loops, smoke-only workarounds or
  changes to unrelated control-plane/provisioner timeouts;
- create no duplicate browser instance, profile lease, display reservation or
  child process group;
- make final unsuccessful launch leave a clean, retryable profile state without
  affecting another profile or user.

Do not alter CDP policy. If a proposed repair would require changing CDP
timeout/retry/protocol, stop and report the evidence instead.

### 4.3 Fresh-image verification

Create or extend a Linux-only verification stage that starts one valid newly
created profile in a fresh runtime image. It must use the existing safe
browser/profile API, retain the current sanitized reporting discipline and
remove only resources created by its invocation.

Each run must prove:

- a newly created profile reaches the existing successful browser lifecycle
  state;
- runtime remains UID/GID 10001, with no published browser ports or Docker
  capability;
- a forced/exercised process-launch failure leaves no active lease, orphan child
  or stale durable instance; and
- the script prints one aggregate PASS/FAIL result and exits nonzero on failure.

The harness must not warm the browser first, restart Docker, prune Docker
resources or remove volumes/networks outside its exact namespace.

## 5. Functional and security requirements

1. The first valid profile launch in a fresh Linux runtime starts reliably when
   the runtime/container prerequisites are healthy.
2. Process start, terminal cleanup and lease lifecycle stay exactly scoped to
   the profile/user that initiated the start.
3. A failed product-owned launch never appears as running and leaves no active
   process, orphan reservation or leaked lease.
4. Existing safe public browser errors remain unchanged and contain no internal
   runtime, Docker, path, credential or browser-process data.
5. Automation and manual browser lifecycle retain their shared profile-lease
   behavior.

## 6. Implementation plan

1. Identify active Linux runtime composition and all product-owned launch phases
   listed in §4.1. Record a compact sanitized failure-phase map before code
   changes.
2. Reproduce or collect three independent fresh-image first-launch samples.
   Distinguish an environment/process-start failure from a script-side CDP
   condition.
3. Add focused tests for the evidenced failure and cleanup invariant.
4. Implement the smallest repair in the owning runtime/lifecycle/container
   setup; do not modify CDP policy or automation code.
5. Extend/add the Linux cold-start verification from §4.3.
6. Run focused tests, lint, GUI build, three fresh-image first-launch runs and
   the complete existing automation-v1 smoke.
7. Update README.md, docs/DEPLOY.md, CHANGELOG.md and ToDo.md only for verified
   runtime-start behavior. Do not claim a CDP policy change.

## 7. Verification

Developer must report the exact focused suite names and run:

    npx vitest run <focused lifecycle/runtime suites>
    npm run lint
    npm run build

On the approved Linux Docker host:

    bash -n scripts/automation-v1-docker-smoke.sh
    bash scripts/<cold-start-verification>.sh
    bash scripts/<cold-start-verification>.sh
    bash scripts/<cold-start-verification>.sh
    bash scripts/automation-v1-docker-smoke.sh

Evidence must include the final commit SHA, fresh image identity if available,
aggregate PASS/FAIL totals and sanctioned safe phase/error codes only.

## 8. Acceptance criteria

1. The actual Linux production launch path is traced and the root cause is
   either repaired or proven to be outside this task's runtime/container scope.
2. Three independent fresh-image first-launch verifications pass completely for
   valid fixtures.
3. Focused regression tests cover the proven launch failure and exact cleanup;
   lint and GUI build pass.
4. A failure-path check proves release of the profile lease and absence of
   orphan process/state without changing safe public error behavior.
5. Full bash scripts/automation-v1-docker-smoke.sh passes its final total on the
   final SHA.
6. No CDP timeout/retry/protocol, Python automation script, executor, public
   API, DB schema, Docker privilege or topology change is included.

## 9. Risks and decisions

- The observed 21/22 result may be host/cache variability. Evidence must
  distinguish that from a product-owned runtime launch defect.
- A vendor/CloakBrowser defect is not a reason to weaken isolation, run the
  runtime as root or hide failure. Preserve safe behavior and report a
  sanitized reproduction instead.
- If only script-side CDP behavior remains, this task ends with the evidence
  and a proposed separate script-system task; it does not mutate CDP policy.

## 10. Documentation requirements

Document only proven Linux runtime-start behavior and its verification command.
Do not publish endpoint/process diagnostics, make a capacity promise or claim
Windows support.

## 11. Persistent Goal

Complete WMM-20260930-02: determine and, when product-owned, repair the cause
of unreliable first CloakBrowser process launch for a valid new profile in a
fresh Linux user runtime. Preserve non-root execution, per-user isolation,
persistent volumes, lifecycle cleanup, durable state, shared lease behavior and
safe public errors. Never change CDP timeout, retry, protocol or automation
script behavior in this task. After every partial result or failed run, perform
the next concrete safe diagnostic, repair or verification step; do not end with
a status-only report while a product-owned next step exists. Completion requires
focused tests, lint/build, three independent fresh-image launch PASS totals and
a full automation-v1 smoke PASS on the final SHA. Permitted stop conditions are
unavailable required Linux/Docker access, a proven external/vendor blocker, or
proof that only script-side CDP behavior remains; each requires sanitized
evidence and the exact next safe action.

## 12. Definition of Done

All acceptance criteria have final-commit evidence. Runtime/lifecycle behavior,
security boundaries, regression verification and documentation agree. The
commit contains no unrelated automation, CDP policy, API, schema or host-Docker
cleanup change.

## 13. Developer evidence (2026-09-29; runs on be23225, tip 5f1d828 differs by this text only)

Failure-path harness fixed per review: the proxy pre-check scenario is
replaced by a real browser process failure — the harness SIGKILLs the actual
`chrome` child mid-start inside the disposable runtime, then asserts terminal
settlement, `lease=0 active=0` (read-only), no orphan chain via
`runtime-chain-probe.js`, and clean retry. The new section is committed but
not yet exercised end-to-end: all runs below fail at the first-launch gate
before reaching it.

Three independent fresh-image runs of `scripts/cold-start-docker-smoke.sh`
(`--no-cache` builds, control-plane path, one new profile, no warming) on
be23225 — all FAIL identically:
`first launch of new profile reaches running (start_call_s=20
code=BROWSER_START_FAILED)`. 12/12 pre-gate checks PASS each time (fresh
images, provisioner, control plane, user, runtime ready, no published ports,
UID 10001 ownership, no Docker capability, profile created). Logs:
`.smoke-reports/cold-start-cold-start-20260928-180643-4049201.log`,
`...-182945-4063780.log`, plus the earlier `...-164833-4009852.log`
(SHA bf8cf0a, same signature).

Full `scripts/automation-v1-docker-smoke.sh` on be23225 —
`SMOKE RESULT: FAIL (21 passes, 1 failures)`, failing check
`v1 create/status/log completes`; all 21 other checks PASS, including the
manual lease-conflict check immediately after (profile launchable on retry).
Log: `.smoke-reports/automation-v1-automation-v1-20260928-193324-4101265.log`.

Failure-phase map (§4.1, safe codes only): profile prep, UID 10001
ownership, Xvfb/display, spawn all healthy; terminal cleanup + lease release
healthy (`failed` + `BROWSER_START_FAILED`, covered by
`browser-lifecycle-durable.test.js` "failed start writes failed row…").
Direct-API samples on the same image lineage: OK ~3s, ~10–13s (chain alive
at t+8s), ~17–20s (chain alive at t+6/11/16s, profile init progressing),
offline OK 5.4s. Conclusion unchanged: browser process and runtime
environment healthy, only CDP-level waiting (15s budget vs 3–20s cold
first-run latency) remains. No CDP policy, automation, API, schema or
topology change made. Checks: focused suites 70 passed, `npm run lint`
0 errors, `npm run build` OK, `bash -n` OK both scripts. Note: host Docker
daemon was sluggish (stuck container removal took minutes, one tool-timeout
kill left scoped leftovers that were removed exactly; no prune/restart
performed). Proposed separate task: cold-start readiness budget policy
(lifecycle hardcoded `cdpReadyTimeoutMs: 15000` vs config default 30000 and
gateway 45s; 30s smoke fixture timeout).
