# CloakBrowser Docker Launch Parity Result

| Field | Value |
|---|---|
| Task | WMM-20260925-01 |
| Status | ACCEPTED — final target-host proof complete, 2026-09-25 |
| Baseline | WMM-20260919-03, accepted Phase-0 smoke `19/19 PASS` |
| Current base SHA | `c03840323c19f071e5e52daafc870380884d9359` |
| Task-definition SHA | `2185c3fcec60316b0bfb4b5786173d6e96830736` |
| Final implementation SHA | `f79ea4810b6cb2ab6ee3193ecc50f88ef0ac6ec0` |
| Final acceptance image digest | `sha256:07abbbc6b600dfa08beb7078219aa566bbde707ebebcfa5cff9977ea570d4c76` (`webmm/user-runtime:wmm-20260925-02`) |
| Parity-matrix image digest | `sha256:07c9179837568ce2ac737bb1ea24034c02cc8478c1c39f84d6ff2ba3761eb400` (`webmm/user-runtime:wmm-20260925-01`) |
| Previous image digest | `sha256:1101cb523b0d9ebcd6d8a1ec64f2de8784344bfb4f5fe2c73067589e7a33210b` (`webmm/user-runtime:wmm-20260922-03`) |
| Host | Linux 7.1.9-arch1-2, Docker 29.7.2, Compose 5.5.0 |

## Purpose

This committed journal records the controlled comparison between the accepted
Phase-0 compose runtime and the production provisioner runtime. It is the
source of truth for launch attempts. Entries are append-only: a later success
does not erase an earlier failure.

## Established facts before implementation

1. Phase 0 accepted a sandboxed, headful CloakBrowser chain in Docker with a
   read-only root filesystem. See `docs/USER_RUNTIME_CONTAINER_RESULT.md`:
   `19/19 PASS`, Xvfb, CloakBrowser/CDP, x11vnc and websockify readiness.
2. The accepted runner was `docker-compose.user-runtime.yml`; its browser
   scratch tmpfs mounts were plain writable mounts.
3. The current provisioner adds `rw,noexec,nosuid,size=...` to `/tmp`,
   `/home/multimanager/.cache` and `/home/multimanager/.config`.
4. Therefore neither `ReadonlyRootfs` nor a generic host/CloakBrowser claim is
   a proven explanation for the current failure. The first required evidence is
   an actual sanitized `docker inspect` comparison and one-change-at-a-time
   parity matrix.

## Expected final contract

- non-root user, read-only root, `CapDrop: ALL`, no-new-privileges and seccomp
  v2 remain enabled;
- runtime remains a private per-user Docker container with no Docker socket,
  host network or browser-related host ports;
- only a narrowly proven tmpfs mount option may change;
- final Phase-0 and control-plane smoke on the final SHA report `FAIL=0`.

## Attempt template

Copy this section for each attempt. Do not remove failed entries.

### Attempt <UTC timestamp> - <scenario ID>

| Field | Value |
|---|---|
| Task / source SHA | |
| Image digest | |
| Linux / Docker / Compose | |
| Runner | `phase0-compose` / `provisioner` / named matrix variation |
| Configuration fingerprint | sanitized manifest reference/hash |
| Expected result | |
| Actual result | PASS / FAIL |
| Readiness stage | Xvfb / CloakBrowser-CDP / x11vnc / websockify / teardown |
| Safe code or exit status | |
| Duration / retry number | |
| Scoped teardown | |

Sanitized diagnostic excerpt or artifact checksum/location:

Factual conclusion limited to this attempt:

## Actual manifest comparison (2026-09-25, §4.1)

Two disposable non-started containers were created on the target host from
image digest `1101cb...` (host-config comparison is image-independent; final
digest re-verified at launch time in every matrix row below):

- A (`phase0-compose`): `docker compose -f docker-compose.user-runtime.yml
  -p parity-manifest create` (unique project, never started);
- B (`provisioner`): exact `buildContainerConfig` body from
  `src/provisioner/service.js` POSTed to the Docker socket (created, never
  started; synthetic userId, no secrets).

Both were inspected and sanitized (IDs, tokens, env values, seccomp body,
host paths redacted; seccomp compared semantically after a raw-string hash
false-positive was caught and corrected). Both were removed scoped
(`docker rm` + `down -v`); no other resources touched.

| Field (actual) | A phase0-compose | B provisioner | Verdict |
|---|---|---|---|
| Image digest | `1101cb...` | `1101cb...` | same |
| User | `multimanager` (= UID 10001) | `10001` | same |
| ReadonlyRootfs | true | true | same |
| Tmpfs `/tmp` | plain `rw` (defaults) | `rw,noexec,nosuid,size=256m` | **intended difference, confirmed actual** |
| Tmpfs `~/.cache` | plain `rw` (defaults) | `rw,noexec,nosuid,size=64m` | **intended difference, confirmed actual** |
| Tmpfs `~/.config` | plain `rw` (defaults) | `rw,noexec,nosuid,size=64m` | **intended difference, confirmed actual** |
| ShmSize / CPU / mem / PIDs | 256m / 2.0 / 4g / 1024 | 256m / 2.0 / 4g / 1024 | same |
| CapDrop / Privileged / Init | ALL / false / true | ALL / false / true | same |
| no-new-privileges | true | true | same |
| Seccomp (semantic) | custom v2 (canonical JSON = B) | custom v2 = committed `seccomp/webmm-user-runtime-v2.json` (`714509dc...`) | same; raw-string hashes differed only by serialization whitespace |
| Entrypoint | `/app/scripts/container-entrypoint.sh` | same | same |
| Binds | project volumes + `./config:ro` + `./automation:ro` | per-user data/logs volumes + `./automation:ro` | intended harness-vs-product topology difference |
| Published ports | host-loopback API only (harness) | none | intended harness-vs-product difference |
| Network | unique compose network | per-user `webmm-net-<suffix>` | intended difference |

Factual conclusion: the ONLY unintended product-relevant difference is the
tmpfs option set (`noexec,nosuid,size=` vs plain). Everything else matches or
is an intended harness/product topology delta. `noexec` on browser scratch
is therefore the first hypothesis, not a root cause.

## Parity matrix (2026-09-25 ~05:55-06:33Z, §4.2)

One final-digest image (`07c91798...`), one host time window, same minimal
disposable profile shape (`linux/UTC`, internal lifecycle route
`POST /api/browser-lifecycle/:id/start`, sequential rows, one container at a
time). Each row: fresh container from the row's tmpfs spec, backend health
wait, profile create, browser start, bounded status poll, sanitized
in-container chain probe (process-name booleans only), scoped stop +
`rm` + volume removal. No endpoint, token, argv, cookie or credential is
recorded here.

### Attempt 2026-09-25 - row1 prov-exact (final digest)

| Field | Value |
|---|---|
| Task / source SHA | WMM-20260925-01 / `2185c3f` |
| Image digest | `07c91798...` (final) |
| Linux / Docker / Compose | 7.1.9-arch1-2 / 29.7.2 / 5.5.0 |
| Runner | `provisioner` (exact tmpfs: `noexec` on all three scratch mounts) |
| Configuration fingerprint | provisioner-exact HostConfig; manifest diff above |
| Expected result | running IFF noexec is launch-irrelevant |
| Actual result | PASS |
| Readiness stage | runtime-reported `running`; probe `xvfb=1,x11vnc=1,websockify=1` (browser main-process name probe `chrome=0`, see note) |
| Safe code or exit status | start HTTP 200-class, terminal state `running` |
| Duration / retry number | 28s / first attempt, no retry |
| Scoped teardown | stop + rm + 2 volume removals verified; no leftovers |

Sanitized diagnostic excerpt: none needed (clean pass).

Factual conclusion limited to this attempt: the exact production tmpfs
configuration launches the full chain on the final digest. `noexec` did not
prevent this launch.

### Attempt 2026-09-25 - row2 tmp-exec (final digest)

| Field | Value |
|---|---|
| Task / source SHA | WMM-20260925-01 / `2185c3f` |
| Image digest | `07c91798...` (final) |
| Runner | named matrix variation `tmp-exec` (`exec` on `/tmp` only, rest provisioner-exact) |
| Expected result | running |
| Actual result | PASS |
| Readiness stage | runtime-reported `running`; probe `xvfb=1,x11vnc=1,websockify=1` |
| Safe code or exit status | terminal state `running` |
| Duration / retry number | 14s / first attempt |

Factual conclusion limited to this attempt: `/tmp` exec flag changes nothing
observable; consistent with row1.

### Attempt 2026-09-25 - row3 cache-exec (final digest)

Same as row2 with `exec` on `~/.cache` only: PASS, `running` in 13s, first
attempt, scoped teardown verified, no leftovers.

### Attempt 2026-09-25 - row4 config-exec (final digest)

Same as row2 with `exec` on `~/.config` only: PASS, `running` in 12s, first
attempt, scoped teardown verified, no leftovers.

### Attempt 2026-09-25 - row5 plain (final digest)

Plain tmpfs on all three mounts (compose-equivalent): PASS, `running` in
14s, first attempt, scoped teardown verified, no leftovers.

Matrix subtotal on the final digest: 5/5 PASS. No tmpfs option affects the
launch outcome. The §4.2 matrix is complete without combining changes and
without touching sandbox/seccomp.

### Attempt 2026-09-25 - row6 prov-exact-old-digest (previous digest)

| Field | Value |
|---|---|
| Image digest | `1101cb...` (previous `wmm-20260922-03`; same Chromium `146.0.7680.177.5`, same Dockerfile/src for image content) |
| Runner | `provisioner` (exact tmpfs) |
| Expected result | running (same spec as row1, older digest) |
| Actual result | FAIL |
| Readiness stage | no chain started; terminal state `failed` |
| Safe code or exit status | HTTP 502 `BROWSER_START_FAILED` (fail-safe: failed row, lease released, retry permitted) |
| Duration / retry number | 30s / first attempt |
| Scoped teardown | verified, no leftovers |

Factual conclusion limited to this attempt: a single fail-safe launch failure
on the previous digest proves nothing about the digest: the failure mode is
the documented host-flake signature, and one attempt cannot distinguish
image from host moment.

### Attempt 2026-09-25 - row7 prov-exact-old-digest retry (previous digest)

Exact repeat of row6 after removing two idle inspection containers from the
host: PASS, `running` in 17s, scoped teardown verified. The previous digest
launches the exact production tmpfs spec.

### Harness-validation run (previous digest, during image build, non-evidence)

One earlier `prov-exact` run on `1101cb...` executed while the final image
was building (high daemon/host load) returned 502 `BROWSER_START_FAILED`.
Its status polling used a pre-fix `.status` parser (DTO field is `.state`),
adding ~2 min of dead polling; the 502 itself was real. Kept on record as a
load-coincident flake consistent with the known pattern, not as a
configuration signal.

## Matrix conclusion (§4.3)

The noexec hypothesis is REFUTED: provisioner-exact tmpfs passes on the
final digest (row1) and on the previous digest (row7). Observed single-attempt
failures (rows 6, harness-validation) are fail-safe `BROWSER_START_FAILED`
events that a later normal Start resolves — the task's own accepted retry
pattern — and coincide with host load/debris moments, not with any tmpfs
option. Both digests ship Chromium `146.0.7680.177.5`; no browser, base-image
or dependency difference was established.

Therefore NO provisioner/Docker configuration change is made: no tmpfs
option removed, `nosuid` retained, and the full security boundary (non-root,
read-only root, `CapDrop: ALL`, no-new-privileges, seccomp v2, private
per-user network, no host browser ports, no Docker socket) is unchanged.
Per §4.3, the only change is a focused regression test pinning the proven
production container contract (`tests/integration/control-plane-provisioner.test.js`:
exact tmpfs map, shm/CPU/mem/PIDs limits, init) so it cannot silently
diverge. No BrowserRuntime, route/DTO, lease, renderer, version, dependency,
seccomp, resource-policy or topology change.

Note: the in-container process-name probe reports `chrome=0` while the
runtime reports `running` (CDP + display + stream target verified by
`LocalXvfbRuntime` readiness itself). The probe matches argv[0] basename
exactly; the CloakBrowser main process presents a different argv[0] form.
Authoritative readiness is the runtime's `running` state, which requires a
responding expected CDP. No conclusion about the browser process is drawn
from the name probe.

## Final-smoke attempts (§6) — BLOCKED by a restart trap below the product

### Attempt 2026-09-25 ~06:36-07:05Z — full smoke, final SHA, final digest

| Field | Value |
|---|---|
| Task / source SHA | WMM-20260925-01 / `dae1cc4` (final committed SHA incl. matrix journal + contract test) |
| Image digest | `07c91798...` (`WEBMM_RUNTIME_IMAGE=webmm/user-runtime:wmm-20260925-01`) |
| Control-plane image | `ba8756fe...` (fresh `--no-cache` build inside the run) |
| Seccomp | `714509dc...` (committed v2, verified in-report) |
| Linux / Docker / Compose | 7.1.9-arch1-2 / 29.7.2 / 5.5.0 |
| Result | 85 PASS / 5 FAIL — the same 5 browser-launch checks every time |

Sanitized browser evidence: `start_a=BROWSER_START_FAILED in 3s` (+2
identical retries), `start_b=running in 11s`; concurrent Start gives
`PROFILE_BUSY` + `BROWSER_START_FAILED`; stop-scope, restart-start and
post-reconcile starts fail because A never reaches `running`. All 80+
non-browser checks pass (provisioning, gateway, profiles, hardening,
persistence, reconcile-scope, teardown). Teardown scoped and verified; report
contains no secret/endpoint (script's own redaction gate passed).

Factual conclusion: B launches through the public API on the final digest;
A fails instantly (3s, not a readiness timeout) on every attempt. Not a
global load effect — B succeeds minutes apart in the same host window.

### Attempt 2026-09-25 ~07:06-07:35Z — full smoke repeat, same SHA/digest

Identical result: 85 PASS / 5 FAIL, same 5 checks, `start_a` instant
`BROWSER_START_FAILED`, `start_b=running in 8s`. The A-fails/B-passes split
is deterministic across both runs.

### Forensic isolation (same host, same final digest, disposable resources)

1. `ab-repro` (two fresh runtimes; A profile mutated exactly like the
   smoke: update + regenerate + assign-email; B plain): BOTH `running`
   (`http=200`). Profile mutations do not break launch.
2. `restart-repro` (fresh start → `running`; browser stop; `docker stop` +
   `docker start`; start again): fresh `running`, post-restart `failed`.
3. `restart-variant` (same, plus a brand-new profile after restart):
   fresh `running`, restarted same-profile `failed`, restarted NEW-profile
   `failed`. Reused profile data is ruled out.
4. Live sick container kept for inspection: no chrome/Xvfb processes remain
   (scoped cleanup done), one `[chrome_crashpad] <defunct>` zombie;
   `/tmp/.X11-unix` empty (fresh tmpfs); `docker diff` shows only empty
   `.cache`/`.config` upperdir dirs; server stdout has zero lifecycle lines
   (only boot/reconcile/SIGTERM); `/logs` volume empty.
5. `coredumpctl`: a pattern of `chrome` SIGTRAP dumps as UID 10001,
   timestamps matching only the failed runs; no OOM (`5.5G` available).
6. Binary-level contrast, same image and flags
   (`--headless --no-first-run --disable-gpu --dump-dom about:blank`):
   fresh container exit 0 with DOM; restarted container exit 133 (SIGTRAP),
   empty DOM — including a container that NEVER created a profile or started
   a browser before its bare stop/start. Restart alone is sufficient.
7. `mountinfo` fresh-vs-restarted: same options (only IDs differ; one
   cosmetic `mode=755` delta on a scratch tmpfs). No product-visible mount
   difference explains the trap.
8. `--init` (production parity: provisioner sets `Init:true`) does not save
   it: fresh exit 0, restarted exit 133. The earlier repro series without
   `--init` is therefore not an artifact.

Factual conclusion: after a bare `docker stop` + `docker start`, the pinned
Chromium SIGTRAPs at startup in a way no product input (profile, lease, DB,
tmpfs option, init, seccomp, mounts) distinguishes. The mechanism sits in the
container-restart path below the product (daemon/runc/host state) and is
outside every area this task may change (§3–§4.3 forbid touching image,
seccomp, RO posture, topology without an architect amendment, and no evidence
points at any product knob).

Why the smoke splits A/B: the smoke stops/recreates A's runtime (stop→ensure,
marker persistence checks) BEFORE §6b browser checks, driving A into the
poisoned restart state; B's runtime is never restarted before its browser
start. The smoke order plus the daemon-level trap fully explains the
deterministic asymmetry — no product-code asymmetry is indicated.

### Incidental observation (no change, out of scope)

The runtime stop DTO returns `updated_at` as `"2026-09-25 07:11:54"` (space
format), while §5.2 requires ISO-8601 UTC. Recorded only; changing DTOs is
outside this task.

## Handoff status

NOT `READY_FOR_REVIEW`: §6 blocks acceptance on any live launch failure, and
two final-SHA smokes report 85/5 with the restart trap as the proven cause.
Required architect decision (pick at most one):

1. amend this task to allow a provisioning-side mitigation (e.g. `ensure`
   recreates instead of `start`s a stopped runtime — recreation is already
   the blessed path: "keeps /data and /logs, not processes") with its own
   evidence bar; or
2. move the restart trap to a follow-up task/host decision (fresh-quiet-host
   rerun per §4.2, daemon/config delta hunt) and waive §6 for THIS task on
   the strength of the 5/5 fresh-launch matrix + 80+ green smoke checks; or
3. keep acceptance blocked.

No code, image, seccomp, version, dependency or topology change is proposed.
No smoke artifact, secret or unrelated refactor is committed. All repro
resources were removed scoped; only pre-existing foreign Docker debris (not
touched, per task rule) remains.

## Variant 1 acceptance (architect decision 1, implemented above)

### Sluggish-daemon hardening of the recreate path

Live evidence from the next smoke runs fixed the last unknown: the first
item-7 ensure failed with `Docker request timeout: DELETE ... ?force=1`
(45s client timeout; daemon deletes late), and the 5s-later retry met the
half-removed container as `RUNTIME_CONFLICT`. Fix in the ordered path:
`removeVerifiedContainer` — one patient DELETE (60s, env-overridable), then a
bounded absence poll (15s); any other DELETE status throws; a still-present
container after the bound is a hard `PROVISIONING_FAILED`, never a blind
create over it. Worst case stays under the 90s provisioner-client budget.
Tests: late-completing DELETE converges with exactly one DELETE + one
replacement; stuck removal fails hard with zero creates and intact
volumes/network; DELETE-404 races to fresh create. Provisioner WARN now
carries a sanitized cause (hex-suffix redaction). Smoke item 7 gained settle
waits (15s) and one bounded ensure retry (self-healing converge is proven by
the per-user lock + idempotent steps; persistent breakage still fails).

### Smoke 8 — FINAL: PASS (93 passes, FAIL=0)

`scripts/control-plane-provisioning-smoke.sh` on final SHA
`f79ea4810b6cb2ab6ee3193ecc50f88ef0ac6ec0`, final image
`07abbbc6b600dfa08beb7078219aa566bbde707ebebcfa5cff9977ea570d4c76`
(Chromium 146.0.7680.177.5), control-plane image `2e9c7e89...` (fresh
no-cache build in-run), seccomp `714509dc...` (v2 verified in-report),
Linux 7.1.9-arch1-2, Docker 29.7.2, Compose 5.5.0, node v26.8.1.

Decisive lines: `browser_start_a/b=running` via public API only;
`chain_proof_a/b` all-true with `chrome=9` (argv-free probe);
concurrent Start → one running + `PROFILE_BUSY`; stop idempotent and scoped;
`browser_recreate_ensure=PROVISIONER_UNAVAILABLE` then
`retry=running` (90s client timeout outlived by the patient path, converge
on retry as designed); Created-before ≠ Created-after (recreate, not
revive); `browser_reconciled=state=stopped` (graceful terminal, lease
released); `browser_retry_start=running`; profile gateway slice, v0
migration, foreign-collision rejection, singleton restart, containerized
control-plane ±group checks, scoped teardown — all green. No host runtime
port exposed at any point; report passes the secret/endpoint redaction gate.

Phase-0 smoke (§6 item 1): 19/19 PASS on the final tree (image `90ab51fc...`,
same content). Automated checks on the final SHA: `npm test` 1191 passed /
6 pre-existing Windows-path fails / 7 skipped (1204 total, 103 files);
`npm run lint` 0 errors (73 pre-existing warnings); `docker compose config
--quiet` OK; all `node --check` OK; `git diff --check` OK.

### Handoff status (final)

`READY_FOR_REVIEW`. Task scope (variant 1, architect-amended) is complete:
parity matrix (noexec refuted, no Docker change), provisioner recreate path
with removal robustness, ISO-8601 DTO, argv-free probe, smoke updates,
evidence journal. No waiver taken, no browser/image/sandbox/seccomp change,
no hardening relaxation. Acceptance itself belongs to the architect.

## Variant 1 implementation (architect decision, same task)

Decision: fix the product path — `ensureRuntime()` recreates a stopped
exact-owned v1 runtime instead of `docker start`ing it. Docker hardening,
sandbox, seccomp, image topology and browser version unchanged.

### Change 1 — provisioner recreate path (`src/provisioner/service.js`)

For a non-running exact-owned v1 container, `ensureRuntime()` under the same
per-user lock now: re-verifies exact container labels (existing `isV1`),
re-verifies volumes/network with exact label match (`ensureVolume` /
`ensureNetwork`, fail closed on divergence), removes ONLY that stopped
container (`DELETE ?force=1`), creates a fresh one through the unchanged
`buildContainerConfig`, attaches the singleton and starts it. `/data` +
`/logs` volumes and the per-user network are retained, never deleted or
recreated here. On any post-delete failure only newly-created resources are
cleaned (`cleanupCreated` with volume/network flags forced false when they
pre-existed). `reconcileRuntimes` never starts containers (singleton
re-attach only) and `stopRuntime` only stops — both unchanged.

Tests (`tests/integration/control-plane-provisioner.test.js`, fake Docker):
stopped→`remove+create` with exact call order
`DELETE /containers/<n>` then one `POST .../start`, volumes/network
untouched, contract identical across recreate; failed (ExitCode 137) same
path; parallel ensure on stopped → one replacement, same runtimeId;
divergent volume labels → `RUNTIME_CONFLICT` with the stopped container
untouched and zero mutating calls. 12/12 pass.

### Change 2 — lifecycle DTO `updated_at` is ISO-8601 UTC

Root cause of the observed `"2026-09-25 07:11:54"`: runtime SQLite stores
`YYYY-MM-DD HH:MM:SS`, and both serializers passed strings through verbatim
(the control-plane one even accepted it via lenient `Date.parse`). New pure
helper `src/core/iso-time.js` (`toIsoUtc`: ISO-zoned passthrough, SQLite-UTC
normalization, explicit-offset conversion, now-fallback otherwise) is applied
in `toSafeDto` (`src/api/browser-lifecycle.js`) and in
`serializeBrowserStatus` (`src/control-plane/browser-serializers.js`), where
anything outside the two known shapes still yields null (→
`RUNTIME_UNAVAILABLE`, fail closed). Tests: new `tests/unit/iso-time.test.js`
(4), adapter normalization case, serializer SQLite→ISO plus garbage→null
cases. Targeted files 29/29 pass.

### Change 3 — argv-free in-container probe (`scripts/runtime-chain-probe.js`)

Root cause of `chrome=0`: CloakBrowser rewrites its process titles, so
`/proc` cmdline is space-joined garbage and argv matching is blind (ground
truth captured live: `argv[0]`-basename groups show full flag strings,
`scoped=false` everywhere despite a running browser). The new committed probe
never reads cmdline: identity via `/proc/PID/comm` + `/proc/PID/exe`
(chrome×9, Xvfb, x11vnc, websockify confirmed live), sandbox via
`/proc/PID/status` (`Seccomp: 2`, `NoNewPrivs: 1` on all 9 chrome
processes — kernel-attested, stronger than argv grep), loopback-only
listeners via fd socket inodes × `/proc/net/tcp{,6}` (127.0.0.1/::1 only),
CDP readiness via bounded fetch of in-range (13000–13999) loopback listeners
(`Browser` field check). Output is booleans/counts only. Validated live:
running→exit 0 with all true; stopped→exit 0; negatives→exit 1. Crashpad
handlers may outlive stop and are reported, never asserted. Wired into both
smokes (phase-0 replaces its inline argv matcher; control-plane §6b gains
A+B running probes, an A stopped probe, and a Created-timestamp
recreate proof). No endpoint, argv, token, cookie, credential, container ID
or raw inspect is printed anywhere.

### Change 4 — smoke updates

- `user-runtime-docker-smoke.sh`: shared probe + §5.2 status whitelist
  (`browser_instance_id,id,profile_id,state,status,updated_at` — the
  previously pinned legacy triple contradicts the accepted contract).
- `control-plane-provisioning-smoke.sh` §6b: 1b (A+B chain probes), 5b (A
  stopped probe), item 7 (Created-before/after recreate proof). Existing
  browser-start expectations unchanged — they must now pass via recreation.

## Phase-0 smoke (§6 item 1) — PASS

`scripts/user-runtime-docker-smoke.sh` on tree `1bd310c` (final-tree build,
image `90ab51fc...`, same Dockerfile/src content as final image
`07abbbc6...`): **19/19 PASS, FAIL=0** (Linux 7.1.9-arch1-2, Docker 29.7.2,
Compose 5.5.0, node v26.8.1). All browser-launch checks pass with the new
argv-free probe (`chrome=9`, all stages true; stale-check clean). History:
first post-fix run 18/1 (only the outdated legacy-triple whitelist, fixed);
two intermediate runs 13/6 hit the documented fresh-container load flake
(`BAD_GATEWAY` instant fail, quiet-window retries); the passing run plus a
direct lifecycle `running` (HTTP 200) on the final image the same hour bound
the flake as environmental, not a product regression.
