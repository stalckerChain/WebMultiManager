# TASK — WMM-20260930-02: stable CloakBrowser cold-start in fresh Linux runtime

| Field | Value |
|---|---|
| Status | CLOSED — diagnostic outcome; no runtime/container repair accepted |
| Scope | Runtime/container conditions for the first CloakBrowser launch of a new profile on Linux |
| Baseline | 77c0a4467fc60c9bf479e1e396ab3112d93471ad on origin/main |
| Predecessor | WMM-20260930-01 is functionally accepted |
| Follow-up | Script-system CDP readiness policy requires a separately approved task |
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

## 12. Closure and Definition of Done

This task is closed under the explicit permitted-stop condition in §11:
evidence rules out a product-owned runtime/container launch failure and leaves
only script-system CDP readiness behavior. It is **not** an acceptance of the
cold-start reliability criterion and does not change the existing CDP policy.

### Verified evidence

- `be23225964505a6de2f6b6e91c4585bdaf34025b` adds a real process-failure
  harness: it SIGKILLs the disposable runtime's actual browser child mid-start,
  then checks terminal settlement, read-only `lease=0 active=0`, orphan-chain
  absence and a clean retry. The prior proxy pre-check was removed because it
  failed before browser spawn.
- Three independent fresh-image, no-cache runs of
  `scripts/cold-start-docker-smoke.sh` on `be23225` all reached the same first
  launch failure: `start_call_s=20`, `BROWSER_START_FAILED`. Each completed the
  12 pre-gate checks: fresh images, provisioner, control plane, user/runtime
  readiness, no published browser ports, UID 10001 volume ownership, no Docker
  capability and profile creation.
- The full `scripts/automation-v1-docker-smoke.sh` run on `be23225` reached
  21/22; its only failure was `v1 create/status/log completes`. The following
  manual lease-conflict check passed, showing the profile is launchable on a
  subsequent attempt.
- Focused suites: 70 passed. `npm run lint` reported 0 errors, `npm run build`
  passed, and `bash -n` passed for both smoke scripts.
- Safe phase evidence shows profile preparation, UID 10001 ownership,
  Xvfb/display allocation and CloakBrowser spawn are healthy. A terminal
  failure releases the lease and cleans runtime state. Direct starts on the
  same image lineage ranged from about 3 to 20 seconds; the remaining failure
  is the script-side CDP waiting budget, outside this task's scope.

### Closed outcome

No production runtime/container, CDP policy, automation script, API, schema,
Docker privilege or topology change was accepted by this task. The added
failure-path harness is intentionally not represented as end-to-end PASS,
because the first-launch gate prevents reaching it in the observed runs.

A future task may change the script-system CDP readiness policy only after a
separate architecture decision. It must not reopen or weaken the runtime
security and cleanup boundaries established here.
