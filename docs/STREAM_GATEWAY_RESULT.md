# Stream Gateway Result

## Review status — not accepted

`WMM-20260925-02` implementation was committed as `32b51d9` and `ef3f5d5`.
The smoke below was executed from the preceding implementation working tree,
not a final committed SHA, so it is retained as preliminary evidence only.
Independent review found two acceptance blockers: production must fail closed
when `WEBMM_CP_PUBLIC_ORIGIN` is absent, and every foreign public Upgrade path
must be explicitly rejected and closed. The closure and final target-host proof
are scoped to current task `WMM-20260926-01`. No production acceptance is
claimed by this document.

## Scope

`WMM-20260925-02` adds authenticated interactive noVNC viewing for an already
running profile. The browser receives only a one-use stream ticket protocol;
it never receives a runtime address, CDP/VNC/websockify port, Docker identity
or runtime credential.

## Linux Docker Evidence

- Verification runtime image: `webmm/user-runtime:wmm-stream-smoke`
- Runtime image digest: `sha256:7ec6982ba18ba913a5dc917aef82993ea36c5016f196e3f20c1cce77371957b6`
- Control-plane image digest: `sha256:1bfa2d3170e3472b6f2bebb9c28a456fb33c205384a9f1a648fb11f7d68e1d87`
- Base HEAD at smoke start: `41d321a9fb0b29eb4f889ca5416eddf052cdd8d3`
- The implementation was verified from the uncommitted working tree; no final
  implementation commit existed at that time.
- Command: `WEBMM_RUNTIME_IMAGE=webmm/user-runtime:wmm-stream-smoke scripts/control-plane-provisioning-smoke.sh`
- Result: `94 PASS / 0 FAIL`

The public proof created two sessions and running profiles. Both independently
obtained tickets and reached the private bridge (`a=bridged,b=bridged`). A
second use of a consumed ticket closed as `STREAM_UNAUTHORIZED`. The smoke also
retained no-public-runtime-port, non-root, read-only-root, `CapDrop: ALL`,
no-new-privileges, seccomp, no-Docker-socket, scoped Stop/recreate and teardown
checks.

The temporary verification tag was built from the repository Dockerfile and
was not a change to runtime topology, Dockerfile policy or the existing image.
Ticket values and private endpoints are absent from this record.
