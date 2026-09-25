# TASK - CloakBrowser Docker launch parity and final acceptance

| Field | Value |
|---|---|
| Task ID | WMM-20260925-01 |
| Revision | 1 |
| Status | ACCEPTED — 2026-09-25 |
| Branch | main |
| Verified base commit | `c03840323c19f071e5e52daafc870380884d9359` |
| Required predecessor | WMM-20260922-03 implementation complete: public manual lifecycle, durable runtime lease/reconcile, renderer migration, legacy post-start parity and race fixes |
| Final implementation SHA | `f79ea4810b6cb2ab6ee3193ecc50f88ef0ac6ec0` |
| Review/evidence SHA | `5ecf041d96e79c9746b7563a3ddcb371383ede82` |

## 1. Closed predecessor scope

The following WMM-20260922-03 work is complete and MUST NOT be redesigned,
removed or reimplemented in this task:

- authenticated public `start`, `stop` and `status` browser routes through the
  session user's existing Docker runtime only;
- runtime SQLite `browser_instances` and `profile_leases`, transactional
  profile exclusivity, terminal cleanup and boot reconciliation;
- safe lifecycle DTO/error boundary, ownership isolation and renderer controls;
- legacy post-start behavior for cookies, extensions, autologin and profile
  tabs when a browser is started through the v1 adapter;
- process-wide serialization of concurrent runtime starts and safe concurrent
  Stop behavior;
- one Docker user-runtime per user, private per-user networks, persistent
  profile data and no host launch of a user's browser.

Automated unit/integration checks for that code are green. Its final live
CloakBrowser Docker proof is deliberately moved to this task because the
previous evidence contains unresolved, contradictory claims about the actual
runtime configuration. Do not mark the predecessor's live acceptance as passed
or failed again; this task owns the remaining deployment proof.

## 2. Goal

Make the current Docker-first product path reliably start the pinned
CloakBrowser chain and prove it on the target Linux Docker host:

    web UI -> authenticated control plane -> current user's runtime container
      -> LocalXvfbRuntime -> Xvfb -> CloakBrowser -> x11vnc -> websockify

The required outcome is not a plausible explanation or a successful manual
command. It is a reproducible final-SHA smoke with every browser-launch check
passing through the public control-plane API.

Phase 0 already proved the intended image/runtime concept: WMM-20260919-03
recorded `19/19 PASS` for a sandboxed headful CloakBrowser in a read-only
container, using `docker-compose.user-runtime.yml`. In particular, that
working compose runner used plain writable tmpfs mounts for `/tmp`,
`/home/multimanager/.cache` and `/home/multimanager/.config`.

The production provisioner currently specifies those tmpfs mounts with
`rw,noexec,nosuid,size=...`. This is a concrete configuration difference from
the accepted Phase-0 runner. It is the first hypothesis to test, not an
established root cause. The developer MUST compare actual `docker inspect`
results before drawing any conclusion about the browser, Docker daemon or host.

## 3. Non-negotiable security and topology boundary

Docker remains mandatory. The host and control plane MUST NOT directly launch
Xvfb, CloakBrowser, x11vnc or websockify for a user. Do not introduce
container-per-browser, host networking, public runtime/CDP/VNC/websockify
ports, Docker socket access, privileged mode, root browser execution,
`--no-sandbox`, `--disable-namespace-sandbox`, `--disable-setuid-sandbox`,
`seccomp=unconfined`, a generic gateway or a user-controlled Docker option.

The final runtime MUST retain all of these unless this task explicitly proves a
different value is irrelevant to the investigated mount only:

- non-root `multimanager` user;
- `ReadonlyRootfs: true`;
- `CapDrop: ALL` and `no-new-privileges:true`;
- versioned seccomp v2 (same profile SHA or an explicitly reviewed successor);
- private per-user network and no host ports except the existing control-plane
  boundary;
- persistent `/data` and `/logs`; read-only `/config` and `/automation`.

It is permitted to change *only a proven necessary tmpfs mount option* after a
controlled A/B result. For example, if and only if evidence shows that `noexec`
on one named browser scratch directory prevents the launch, remove `noexec`
from that directory alone. Do not replace it with a writable root filesystem,
wide writable home directory or a global security relaxation. `nosuid` remains
unless separately proven incompatible.

## 4. Required implementation and investigation

### 4.1 Establish the actual baseline

On the target Linux Docker host, build the current final image once and record
its immutable digest. Run the same minimal disposable profile through both:

1. the exact Phase-0 compose runner (`docker-compose.user-runtime.yml`);
2. a user runtime created by the current production provisioner and reached
   through the public control-plane lifecycle route.

For each, create a sanitized machine-readable inspection manifest. Compare
actual, not source-inferred, values for image digest, UID/GID,
`ReadonlyRootfs`, `ShmSize`, CPU/memory/PIDs limits, every tmpfs target and
option string, `SecurityOpt`, seccomp profile hash, capabilities,
no-new-privileges, mounts, network mode/aliases/published ports, and relevant
environment variable names with redacted values.

The comparison table must identify every intended and unintended difference.
Container IDs, tokens, endpoints, profile contents, credentials, cookies, raw
environment values and full inspect output MUST NOT enter Git or logs.

### 4.2 Controlled parity matrix

Use one image digest, one host time window and the same minimal profile shape.
Start with the two baseline runners above. If compose succeeds and provisioner
fails, vary one actual difference at a time in an explicit matrix:

1. provisioner configuration exactly as committed;
2. one changed tmpfs option on `/tmp` only;
3. one changed tmpfs option on `~/.cache` only;
4. one changed tmpfs option on `~/.config` only.

Do not combine changes, disable sandbox or claim a host issue before this
matrix is complete. Record for every row whether Xvfb, CloakBrowser/CDP,
x11vnc and websockify reached readiness, the safe failure stage/code, duration
and scoped teardown result.

If the current Phase-0 compose runner itself fails under the final image, first
prove that its inspected configuration still equals the accepted runner. Then
repeat on a fresh, quiet target Linux Docker host if the controlled evidence
cannot distinguish a product configuration difference. Do not delete foreign
Docker resources, run `docker system prune`, change daemon-wide settings or
restart Docker without explicit operator approval.

### 4.3 Deliver the smallest proven correction

After the matrix identifies a cause, change only the responsible provisioner
configuration or its parity harness. Add focused automated tests that assert
the production runtime carries the required Docker configuration and cannot
silently diverge from the accepted Phase-0 contract.

Do not change BrowserRuntime semantics, lifecycle routes/DTOs, profile lease
behavior, renderer contract, CloakBrowser version, base image, dependencies,
seccomp policy, resource policy or image topology unless evidence proves the
exact change is required and this task is first amended by the architect. A
retry alone is not a correction and cannot turn a failed launch into acceptance.

## 5. Required evidence journal

Create and commit `docs/CLOAKBROWSER_LAUNCH_PARITY_RESULT.md`. It is a durable
forensic record, not an ignored smoke artifact. Start it with the Phase-0 facts
and expected production contract. Append an immutable subsection for every
meaningful attempt, including failed attempts. Never replace a failed record
with a later success.

Every attempt subsection MUST include:

- UTC timestamp, task SHA, image digest, Linux/Docker/Compose versions;
- scenario ID and runner (`phase0-compose`, `provisioner`, or named matrix
  variation), profile fixture type and public/internal route category;
- sanitized configuration fingerprint and reference to the manifest diff;
- expected result, actual readiness stage, pass/fail, safe code/exit status,
  duration and retry number;
- bounded sanitized diagnostic excerpt or artifact checksum/location;
- teardown result and proof that only task-owned resources were removed;
- a factual conclusion limited to what that attempt proves.

The document MUST state uncertainty as uncertainty. Statements such as
"environmental", "same configuration" or "CloakBrowser incompatibility" are
invalid without the corresponding controlled comparison evidence.

## 6. Final verification

Run on the target Linux Docker host, on the final committed SHA and final image
digest. The existing `scripts/control-plane-provisioning-smoke.sh` must remain
an executable test, not a replaced unrun harness. All its existing checks and
the following must pass with `FAIL=0`:

1. Phase-0 user-runtime smoke passes using the final image.
2. Two users' runtimes are explicitly provisioned; one own profile each starts
   through public control-plane API only and reaches `running`.
3. In-container sanitized proof confirms all four readiness stages: Xvfb,
   CloakBrowser/CDP, x11vnc and websockify. No endpoint, token, argv, cookie,
   credential, container ID or raw inspect is printed.
4. Same-profile concurrent Start results in one instance and one safe
   `PROFILE_BUSY`; different users remain isolated.
5. Stop is idempotent, releases only its own lease/resources, then the profile
   can start again. A runtime recreate preserves data but not a process; boot
   reconcile remains safe.
6. Security checks still prove non-root, read-only root, `CapDrop: ALL`,
   no-new-privileges, seccomp v2, no Docker socket and no runtime host ports.
7. Reports, command output and committed files pass the existing secret and
   endpoint redaction expectations.

Run `npm test`, `npm run lint`, `docker compose config --quiet` and
`git diff --check`. Record commands, exact totals and all baseline warnings in
the evidence journal. A skipped Linux proof, any live launch failure, resource
leak, security regression or undocumented configuration difference blocks
acceptance.

## 7. Documentation and completion

Update only factual docs affected by the result:

- `docs/CLOAKBROWSER_LAUNCH_PARITY_RESULT.md` — required journal and final
  comparison;
- `docs/DEPLOY.md` — final verified provisioner/runtime contract and smoke
  procedure;
- `docs/API.md`, `README.md`, `ToDo.md`, `CHANGELOG.md` — final lifecycle
  status, without claiming a browser failure is explained until proven.

Developer handoff must state `READY_FOR_REVIEW`, final SHA, exact verification
totals and an explicit list of any remaining blocker. Do not call the task
accepted. Only the architect accepts it after reviewing a `FAIL=0` final Linux
Docker smoke and the committed evidence journal.

## 8. Acceptance record

**Architect decision: ACCEPTED, 2026-09-25.** The remaining product path is
closed on the target Linux Docker host. This acceptance does not erase the
earlier failed attempts; their evidence and the causal investigation remain in
`docs/CLOAKBROWSER_LAUNCH_PARITY_RESULT.md`.

### What was proven

1. The accepted Phase-0 runner and the production provisioner were compared by
   sanitized actual `docker inspect`, not source inference. The three browser
   tmpfs option strings were the only unintended difference.
2. The one-change parity matrix passed all five rows on the final runtime
   image: provisioner-exact, `/tmp` exec-only, cache exec-only, config
   exec-only and plain tmpfs. `noexec` is not the cause and was retained.
3. A real host/runtime defect was isolated: bare Docker stop/start of an
   existing container could make pinned Chromium SIGTRAP. The product no longer
   selects that path. Under the per-user lock a non-running exact-owned v1
   runtime is removed, its absence verified, and a fresh container created from
   the same server-owned configuration. Only the container changes; exact-owned
   `/data`, `/logs` and the per-user network remain.
4. Slow Docker deletion is bounded and fail-closed: late completion is polled
   to confirmed absence; a still-present container prevents a replacement.
   No blind create, foreign-resource removal or double stop is permitted.
5. The lifecycle DTO serializes `updated_at` as ISO-8601 UTC. The smoke probe
   uses kernel-attested process identity, sandbox state, loopback listeners and
   loopback CDP readiness, and outputs only booleans/counts.

### Final evidence

- Final implementation: `f79ea4810b6cb2ab6ee3193ecc50f88ef0ac6ec0`.
- Runtime image: `sha256:07abbbc6b600dfa08beb7078219aa566bbde707ebebcfa5cff9977ea570d4c76`;
  Chromium `146.0.7680.177.5`; seccomp v2 SHA `714509dc...`.
- Target: Linux 7.1.9-arch1-2, Docker 29.7.2, Compose 5.5.0, Node v26.8.1.
- `scripts/control-plane-provisioning-smoke.sh`: **93 PASS / 0 FAIL**.
- `scripts/user-runtime-docker-smoke.sh`: **19 PASS / 0 FAIL**.
- Final target checks: `npm test` 1191 pass, 6 documented pre-existing
  Windows-path failures, 7 skips; `npm run lint` 0 errors and 73 pre-existing
  warnings; compose validation, node syntax checks and `git diff --check` pass.

### Security contract retained

Docker remains mandatory and each user remains in one private runtime
container. The accepted implementation retains non-root UID 10001,
`ReadonlyRootfs`, `CapDrop: ALL`, `no-new-privileges`, custom seccomp v2,
private per-user networks, no Docker socket in user runtime, no host network,
no public CDP/VNC/websockify/runtime port and no sandbox-disabling flag.
There was no browser/image/dependency/seccomp/topology downgrade.
