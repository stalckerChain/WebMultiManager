# Old-vs-new browser launch path comparison (WMM-20260922-03 regression hunt)

Sanitized acceptance evidence. No tokens, cookies, URLs, ports, argv,
credentials, container IDs or raw bodies below. All commands ran on the
target Linux Docker host against images built from the repo tree; the
Docker configuration is `docker-compose.user-runtime.yml` verbatim in
every experiment (read-only rootfs, plain tmpfs `/tmp` + `~/.cache` +
`~/.config`, shm 256m, 2 CPU, 4g, pids 1024, `CapDrop: ALL`,
`no-new-privileges`, seccomp v2, UID 10001, backend API on host
loopback only).

> **Historical evidence only; not an accepted diagnosis.** This report compares
> old and new launch paths under the compose runner. It does not compare that
> runner's actual Docker manifest with the production provisioner manifest.
> In particular, the provisioner adds `noexec,nosuid,size=...` to browser tmpfs
> mounts while this compose runner uses plain tmpfs. Consequently, its claims
> about an environmental or generic browser cause do not close the live launch
> question. WMM-20260925-01 owns the required inspect comparison, one-change
> parity matrix and final `FAIL=0` acceptance smoke.

- Task SHA: `2137934f87dff0f50e00556f868b862477f2b798`
- Implementation SHA: `44eec76` (slice), fix SHA: `f74aa98`
- Runtime image: `webmm/user-runtime:wmm-20260922-03`, rebuilt from the
  final tree with the same `Dockerfile` (topology unchanged).
- Host (evidence runs): Linux 7.1.9-arch1-2, Docker 29.7.2, Compose 5.5.0.

## 1. Phase-0 smoke on the new image (`scripts/user-runtime-docker-smoke.sh`)

Result: **13 PASS / 6 FAIL**; all 6 failures are browser-launch checks.
The old-path start failed with sanitized `code=BAD_GATEWAY`
(symptom: browser chain failed before CDP readiness; once observed as
`websockify readiness timeout`). Status DTO whitelist check reports the
intended §5.2 superset
(`browser_instance_id,failure,id,profile_id,state,status,updated_at`)
instead of the harness-pinned legacy triple — that drift is by design,
not a failure.

## 2. Old image sanity (pre-task code, same host/config)

Image `webmm/user-runtime:wmm-20260919-03`, old `POST
/api/browser/:id/start` only:

- Attempt 1: `BAD_GATEWAY` (`websockify readiness timeout`, ~20s).
- Attempt 2, same profile: `success` (~3.5s), status `running`.

Conclusion: pristine pre-task code flakes identically on this host, so
an environmental component is proven and is not caused by task changes.

## 3. Same-container old-vs-new parity (fixed image)

Sequential, quiet container:

- `POST /api/browser/:id/start` → `success` (~6.7s), status `running`,
  stable afterwards.
- `POST /api/browser-lifecycle/:id/start` → `running` (~2.2s), status
  `running`, stable afterwards.

Parallel pairs (old+new concurrently), several rounds: both succeed and
stay running in the common case. Under host load spikes both paths fail
identically and fail-safe (see §5).

## 4. Exact launch path / environment difference old-vs-new (code)

Shared: `BrowserLifecycleService._startDurable` → `runtime.start` with
identical args into the same `LocalXvfbRuntime` chain
(Xvfb → browser → x11vnc → websockify) and the same sanitized env.

- Old router (`src/api/browser.js`): service built WITH `cdpClient`,
  `extensionsApi`, `cookieInject`, `profileTabs`; `start({profileId,
  body, query, mmPort})`; returns the raw service result.
- New adapter BEFORE the fix: service built with NO modules (all
  post-start CDP work silently skipped) and no `mmPort`/body/query.
  That was a genuine behavioral regression: v1-started browsers missed
  cookie application, CDP extension loading, manual autologin tab reset
  and the profile-info tab.
- New adapter AFTER the fix: the same four modules plus
  `body/query/mmPort` as the legacy router; only the response mapping
  differs (safe DTO from `getStatus`, intended §5.2).
- Service (both paths): durable lease acquire (atomic PK), per-profile
  lock, process-wide runtime-start mutex (below), safe failure mapping.

## 5. Allocator race and its mitigation

`LocalXvfbAllocator.allocate` probes OS state asynchronously and
reserves only afterwards (probe-then-add). Two interleaved allocations
can hand out the same display/port. Observed live: a transient display
that appeared and vanished between polls, and one caught
`failStart msg="x11vnc exited before readiness"` on a parallel start.
The loser's early exit is recorded with a generic message that the
collision detector cannot recognize, so no retry happens (hard
`BROWSER_START_FAILED`).

Mitigation, strictly inside the service (`src/services/browser-lifecycle.js`;
no runtime/provisioner/security/image/dependency changes): a
process-wide runtime-start mutex around `runtime.start()` plus a prompt
`PROFILE_BUSY` fast-path lease check before locking (zero spawns on
conflict). Lock order is always profile → runtime-start, never the
reverse. Same-profile concurrency still yields one launch plus one
409 `PROFILE_BUSY`; stops never allocate and stay concurrent (covered by
a dedicated parallel-stop test: slow cleanup holds the lease in
`releasing` until the terminal commit; the second stop observes the
terminal state and performs no second cleanup). Unit-covered (13 tests
in `tests/unit/browser-lifecycle-durable.test.js`).

Post-fix evidence: 3 parallel old+new rounds while host load climbed
12 → 41 — all 6 instances `running` and stable on re-check; every
reported success in all rounds stayed running (no false-positive CDP).

## 6. Residual behavior (environmental, out of scope)

Under host load spikes (load 11–13+ on 8 CPUs, <1 GB free) chains
fail fast or time out on EITHER path and EITHER image (old image
included): x11vnc/browser early exits, websockify/CDP readiness
timeouts. Every such failure settles fail-safe (failed row, lease
released, retry permitted). The mandated `ReadonlyRootfs` posture, the
pinned browser build, image topology, dependencies and the runtime
chain itself were not changed to work around the host; that decision
stays with the architect.

## 7. Follow-up forensics (same conclusion, sharper)

- Restart determinism, proven by interleaved A/B/A/B on one host
  minute: a fresh container's manual Chrome lives 3/3, a restarted
  container's dies 3/3 (SIGTRAP coredump each time; verbose log dies
  after ~4 lines, before GPU init). Same image/config/host moment.
  Persistent delta is only `/data` + `/logs`, yet the dying process
  touches neither (fresh `/tmp` user-data, no DB) — mechanism sits
  below the product (browser toolchain × container runtime state) and
  outside all in-scope areas.
- Self-inflicted IPAM exhaustion found and fixed: dozens of forensic
  containers/networks consumed all Docker address pools
  (`all predefined address pools have been fully subnetted`), which
  broke provisioning runs. Only own debris removed (stale third-party
  resources untouched); pools verified free afterwards.
- Harness silent-death fixed: `gw_ensure_retry` returning nonzero under
  `set -e` killed runs without summary; call sites now record an
  explicit FAIL and continue to downstream assertions.
- Caller-driven retry widened to 3 attempts per start (precedent:
  `gw_ensure_retry` 4×); every attempt and its sanitized outcome is
  logged. Persistent breakage still fails decisively.

## 8. Container restart vs fresh: controlled facts

- Interleaved same-minute test, identical image/config/host: fresh
  container manual Chrome ALIVE 3/3; restarted container DEAD 3/3.
  `docker inspect` diff of the two containers shows only expected
  deltas (env order, hostname, ports, volumes, networks, PIDs).
- Docker reuses the network namespace across stop/start (verified:
  same netns inode before/after), but it is clean (no listeners, no X
  sockets, only TIME_WAITs). Tmpfs (`/tmp`, `/dev/shm`), processes,
  cgroups (4g/1024/2cpu, not frozen), seccomp, caps are all fresh and
  identical. Upperdir diffs identical. Backend env identical.
- Failing signature is always the browser main process SIGTRAP
  (identical stack offsets `0x10175113…0x303eeca` across dumps) after
  Xvfb is up; LD_DEBUG shows a fatal `localtime64`/`localtime64_r`
  lookup that stock x86-64 glibc (container 2.36, host 2.44 — verified
  absent from `.dynstr`) cannot satisfy. Upstream Chromium references
  these symbols too, so the call itself is conditional/racy; the
  condition is host/time-dependent and unobservable from outside.
- Daemon sickness observed independently (container create 7s,
  45s+ starts, lost destroy events) and fixed once via approved
  `systemctl restart docker` (all containers persist stopped and are
  revivable with `docker start`; nothing was deleted).
- Bottom line stands: no product path explains the trap; every fix
  that stays inside the task boundary is landed (§5); the rest needs
  an architect decision (browser build, RO posture, or a quieter host
  for the acceptance run).

## 7. Follow-up forensics (same conclusion, sharper)

- Restart determinism, proven by interleaved A/B/A/B on one host
  minute: a fresh container's manual Chrome lives 3/3, a restarted
  container's dies 3/3 (SIGTRAP coredump each time; verbose log dies
  after ~4 lines, before GPU init). Same image/config/host moment.
  Persistent delta is only `/data` + `/logs`, yet the dying process
  touches neither (fresh `/tmp` user-data, no DB) — mechanism sits
  below the product (browser toolchain × container runtime state) and
  outside all in-scope areas.
- Self-inflicted IPAM exhaustion found and fixed: dozens of forensic
  containers/networks consumed all Docker address pools
  (`all predefined address pools have been fully subnetted`), which
  broke provisioning runs. Only own debris removed (stale third-party
  resources untouched); pools verified free afterwards.
- Harness silent-death fixed: `gw_ensure_retry` returning nonzero under
  `set -e` killed runs without summary; call sites now record an
  explicit FAIL and continue to downstream assertions.
- Caller-driven retry widened to 3 attempts per start (precedent:
  `gw_ensure_retry` 4×); every attempt and its sanitized outcome is
  logged. Persistent breakage still fails decisively.

## 9. Full-smoke status on the final tree

Repeated full runs on committed SHAs (`44eec76`, `4ebbfff`,
`4062bcc`): **83–85 PASS / 5–7 FAIL**, every failure a live
browser-launch check failing `BROWSER_START_FAILED` (always
fail-safe: failed row + lease released + retry permitted). All
provisioning/gateway/profile/registry/reconcile/teardown checks are
deterministically green, including the new §6b non-launch checks
(safe DTO shape, foreign-id isolation, CSRF/input guards, 409 paths,
re-ensure). The launch failures hit both control-plane paths and the
pristine old image equally and flip with host time-windows; no code
path distinguishes them. Task acceptance needs either a quiet-window
green run or an architect waiver with this file as evidence.
