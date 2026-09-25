# CloakBrowser Docker Launch Parity Result

| Field | Value |
|---|---|
| Task | WMM-20260925-01 |
| Status | Evidence journal initialized; implementation and target-host smoke pending |
| Baseline | WMM-20260919-03, accepted Phase-0 smoke `19/19 PASS` |
| Current base SHA | `c03840323c19f071e5e52daafc870380884d9359` |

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
