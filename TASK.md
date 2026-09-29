# TASK — WMM-20260930-03: measured browser cold-start readiness budget

| Field | Value |
|---|---|
| Status | COMPLETED — accepted, final SHA `4dfb5c1` (implementation) |
| Completed | 2026-09-29, evidence below in §12 |
| Scope | Server-owned, bounded CDP readiness budget for first CloakBrowser start in a fresh Linux runtime |
| Baseline | c7451f1d71d4b69f8573a4e7f96e576a4f5a4db4 on origin/main |
| Architecture | Preserve desktop ownership: lifecycle starts browser and confirms CDP-ready before a trusted script receives its endpoint |
| Persistent Goal | Developer activates §11 before implementation — done, see §12 |

## 1. Context and goal

WMM-20260930-02 excluded a product-owned container, volume, Xvfb, spawn and
cleanup defect. Three no-cache fresh-image samples instead showed a valid first
CloakBrowser launch taking from roughly 3 to 20 seconds. The current lifecycle
uses a hardcoded 15-second CDP readiness budget, so valid cold starts can be
settled as BROWSER_START_FAILED before the browser becomes ready.

Preserve the desktop contract:

    lifecycle starts browser -> lifecycle verifies CDP-ready -> profile is running
    -> executor passes the internal endpoint to the trusted Python script
    -> script performs its own automation through that ready connection

Determine the observed minimum and maximum first-start readiness time on the
approved Linux Docker host, select the smallest justified finite server budget,
and make the current lifecycle use it. This is a bounded readiness-policy task,
not a transfer of CDP readiness to scripts.

## 2. Scope

In scope:

- measure first-launch elapsed time from lifecycle start request to verified
  internal CDP readiness for new profiles in fresh Linux user-runtime images;
- collect a reproducible sample set and record observed minimum, maximum,
  sample count, failed samples and measurement method using only sanitized data;
- select and implement one server-owned finite readiness budget derived from
  the observed maximum plus an explicit, small safety margin;
- keep the total browser-start path bounded below all relevant upstream/client
  bounds, or request a scope decision if that is impossible;
- preserve terminal failure, durable browser-instance state, profile lease,
  process-group cleanup and safe public BROWSER_START_FAILED behavior;
- extend Linux-only cold-start verification and run the full existing automation
  v1 smoke after the change;
- document the observed range as host-specific evidence, not a capacity or
  availability guarantee.

Out of scope:

- moving CDP readiness or endpoint discovery into Python automation scripts;
- changing context.json format, Python protocol, trusted project source,
  executor ownership, Run/RunTask semantics, cancellation, timeout or scheduler;
- generic retries, unbounded polling, browser warming before a measurement,
  hidden automatic re-run of a failed smoke, or arbitrary global sleeps;
- Docker topology/privileges, runtime non-root posture, API/DB schema, public
  error-code redesign, host Docker restart/prune or Windows/desktop support.

## 3. Confirmed current state

- Desktop behavior is the required model: the browser profile is marked running
  only after lifecycle discovers readiness; the script subsequently connects
  over the supplied CDP endpoint.
- src/services/automation-v1-executor.js awaits browser.start(), then obtains
  the internal endpoint, writes context.json mode 0600 and only then spawns
  Python. The script cannot wait for an endpoint it has not received.
- src/services/browser-lifecycle.js currently calls runtime.start with a
  server-owned cdpReadyTimeoutMs value of 15000 milliseconds.
- The cold-start diagnostic evidence on be23225 shows process preparation,
  UID 10001 ownership, Xvfb/display allocation and CloakBrowser spawn healthy;
  terminal failure correctly releases the lease and cleans state. The remaining
  observed issue is readiness exceeding the 15-second budget.
- Existing scripts/cold-start-docker-smoke.sh is Linux-only, uses fresh images,
  avoids browser warming and produces scoped sanitized PASS/FAIL evidence.

## 4. Required design

### 4.1 Measurement protocol

Measure readiness inside the approved Linux Docker acceptance environment.
A sample begins immediately before the lifecycle browser-start request for a
new profile in a newly provisioned runtime and ends only when the existing
trusted lifecycle/runtime readiness check succeeds.

For every sample record only:

- integer elapsed milliseconds or seconds;
- outcome: ready, bounded terminal failure, or harness/environment failure;
- a stable phase/error code where applicable; and
- final image identity and commit SHA for the sample set.

Do not write CDP endpoint/port, PID, command line, Docker ID, host path,
cookie, token, raw browser output or request body to output, source-controlled
fixtures or documentation.

Use at least 10 independent fresh first-start samples. Each must use a new
profile and a new disposable runtime container from a freshly built image;
no browser may be started before the measured launch in that sample. A
no-cache image rebuild is required at the beginning of the measurement set.
If a host/environment failure prevents a sample, record it distinctly and
replace it only after fixing the harness environment without changing the
measurement result.

Report observed minimum, observed maximum and all sample outcomes. These are
empirical bounds for the tested host/image, not mathematical global bounds.

### 4.2 Budget selection

After measurement, choose the smallest whole-second readiness budget that:

1. is strictly greater than the observed maximum;
2. includes a stated finite safety margin for ordinary host jitter;
3. remains below the proven control-plane/gateway/request bound; and
4. remains consistent with the automation task's existing finite timeout.

The developer must state the formula and selected value in evidence. Do not
choose a value solely because it is a round number or silently change an
unrelated gateway timeout. If the measured maximum plus the minimum safe margin
cannot fit below an existing upstream bound, stop and request an explicit
architecture decision with sanitized evidence.

The budget is a lifecycle-owned server configuration/constant. It is not
client input and scripts cannot override it.

### 4.3 Lifecycle invariants

- No browser instance becomes running and no CDP endpoint reaches the executor
  or script before existing readiness verification succeeds.
- A budget exhaustion produces exactly one safe BROWSER_START_FAILED terminal
  outcome, releases the same profile lease, cleans only attempt-owned state and
  permits a later legitimate start.
- Existing manual and automation starts keep one shared profile lease.
- No retry is added. A subsequent user/run start remains a new explicit start,
  not a hidden retry of the failed attempt.
- Public DTOs, logs and smoke summaries remain redacted. Internal CDP endpoint
  stays in runtime/executor private context only.

## 5. Implementation plan

1. Locate the active Linux runtime adapter and the exact existing 15-second
   value/caller chain. Confirm every applicable upstream bound from code.
2. Add or extend a Linux-only measurement stage in
   scripts/cold-start-docker-smoke.sh or a focused companion harness. It must
   follow §4.1 and retain exact invocation-scoped teardown.
3. Collect and commit sanitized baseline evidence for at least 10 samples
   before selecting the new budget.
4. Implement the measured finite budget in the lifecycle-owned configuration or
   constant. Do not change Python scripts, context handoff or CDP protocol.
5. Add focused unit/integration tests proving the value is server-owned,
   successful readiness becomes running before executor handoff, and exhausted
   budget preserves failure/lease/cleanup behavior.
6. Re-run the 10-sample fresh-image verification under the selected budget,
   then run the existing full automation-v1 Docker smoke.
7. Update README.md, docs/API.md, docs/DEPLOY.md, CHANGELOG.md and ToDo.md only
   with verified behavior, observed range and the explicitly non-guaranteed
   nature of the measurement.

## 6. Verification

Developer must report exact added/changed suite names and run:

    npx vitest run <focused browser lifecycle, runtime and automation-v1 suites>
    npm run lint
    npm run build

On the approved Linux Docker host:

    bash -n scripts/cold-start-docker-smoke.sh
    bash scripts/cold-start-docker-smoke.sh --measure-samples 10
    bash scripts/cold-start-docker-smoke.sh --measure-samples 10
    bash scripts/automation-v1-docker-smoke.sh

The first measurement run establishes baseline evidence; the second verifies
the selected budget. If implementation uses another explicit harness argument
or companion script, document its exact command and retain identical scope.

Evidence must include final SHA, image identity if available, ten result values
or sanitized aggregate, observed min/max, formula, selected budget, final
PASS/FAIL totals and no secrets/internal endpoints.

## 7. Acceptance criteria

1. The final documentation records at least 10 valid fresh first-start samples,
   their observed minimum and maximum, the chosen formula and the final finite
   readiness budget.
2. The selected budget is the smallest justified finite value above observed
   maximum plus stated margin and below all verified upstream bounds.
3. Ten fresh-image first-start samples pass under the final budget without a
   false BROWSER_START_FAILED for a valid fixture.
4. Full scripts/automation-v1-docker-smoke.sh passes its complete final total
   on the final SHA.
5. Focused lifecycle/runtime/automation tests, lint and GUI build pass.
6. Python receives the CDP endpoint only after lifecycle readiness; context.json
   format and trusted script protocol remain unchanged.
7. Failure-path tests prove bounded failure, one terminal state, lease release,
   exact cleanup, safe public error and no cross-user impact.
8. No Docker privilege/topology, API/DB schema, desktop compatibility or
   generic retry change is included.

## 8. Risks and stop conditions

- A 10-sample maximum is empirical rather than absolute. The task must state
  this limitation; a later load/capacity task may revise it with new evidence.
- A busy/failed Docker host is not evidence that a browser needs an unbounded
  readiness budget. Repair or distinguish harness environment first.
- If required budget exceeds an existing gateway/client/task bound, do not
  widen all timeouts independently. Stop with the measured values and request a
  scope decision.
- A vendor browser defect remains a permitted blocker only with sanitized,
  reproducible evidence after product-owned diagnosis is exhausted.

## 9. Documentation requirements

Describe the desktop-compatible readiness ownership, measurement command,
observed min/max and finite budget policy. Explicitly state that scripts own
automation after handoff, while lifecycle owns startup readiness. Do not expose
CDP details or imply a capacity SLO.

## 10. Definition of Done

All acceptance criteria have final-commit evidence. The lifecycle, executor
handoff, runtime security posture, Linux smoke harness and documentation agree.
No script-side CDP protocol or unrelated production change is included.

## 11. Persistent Goal

Complete WMM-20260930-03: experimentally measure at least ten first-start
CloakBrowser readiness samples in fresh Linux runtimes, record empirical
minimum and maximum, then implement the smallest safe finite lifecycle-owned
budget that covers the observed range with a stated margin and remains inside
upstream bounds. Preserve the desktop handoff: lifecycle verifies CDP ready
before Python receives the private endpoint. Preserve bounded failure, durable
state, lease cleanup, non-root isolation and redaction. After any failed test
or smoke, perform the next concrete safe diagnostic, measurement, repair or
verification step; do not end with a status-only report while a code-owned
next step exists. Completion requires final sample evidence, focused tests,
lint/build and full automation-v1 smoke PASS. Stop only for an unavailable
required Linux/Docker environment, a proven vendor blocker, or a measured
upstream-bound conflict requiring an explicit decision; provide sanitized
evidence and the exact next safe action.

## 12. Completion evidence (final, commit `4dfb5c1`)

- [x] Measurement: `bash scripts/cold-start-docker-smoke.sh --measure-samples 10`
  on fresh no-cache Linux image; per-sample new user/runtime + new profile,
  no warming, per-sample disposal of own runtime network.
- [x] Baseline at prior 15s budget: 9/10 ready, min 3303ms, max 20280ms
  (1 bounded `BROWSER_START_FAILED`, lease released, scoped cleanup, retry allowed).
- [x] Formula: `ceil(observed_max 20.28s) + margin 5s = 26s`;
  `BROWSER_CDP_READY_TIMEOUT_MS=26000` in `src/services/browser-lifecycle.js`
  (exported for tests; `CDP_READY_TIMEOUT_MS` fallback in
  `current-process-runtime` aligned). 26s > observed max, < gateway Start 45s,
  compatible with automation 30s fixture phase. Server-owned constant, not client input.
- [x] Lifecycle invariants preserved: `running` + CDP handoff to executor/Python
  only after verified readiness; `context.json`/Python protocol unchanged;
  exhaustion = exactly one safe `BROWSER_START_FAILED`; shared manual/automation lease.
- [x] Verification under 26s: twice 10/10 fresh-image first-start PASS;
  full `scripts/automation-v1-docker-smoke.sh` 22/22 PASS.
- [x] Tests: `tests/unit/browser-cold-start-budget.test.js` 6/6
  (constant/bounds, server-ownership, handoff order, exhaustion lease/cleanup/retry,
  profile isolation); adjacent lifecycle/runtime/automation suites PASS;
  closure re-check 2026-09-29: focused 7 suites 56/56, `npm run lint` 0 errors,
  `npm run build` PASS, `bash -n` both smoke scripts OK.
- [x] Docs: `README.md`, `docs/API.md`, `docs/DEPLOY.md`, `CHANGELOG.md`
  (Unreleased, WMM-20260930-03), `ToDo.md` (item 16 CLOSED) updated.
  Observed range stated as host-specific evidence, not a capacity/availability SLO.
- [x] Scope kept: no Docker topology/privilege, API/DB schema, desktop-compat,
  generic retry, or script-side CDP change.
