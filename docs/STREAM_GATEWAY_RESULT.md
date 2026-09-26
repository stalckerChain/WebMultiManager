# Stream Gateway Result

## Review status — accepted

`WMM-20260925-02` implementation was committed as `32b51d9` and `ef3f5d5`.
The smoke below was executed from the preceding implementation working tree,
not a final committed SHA, so it is retained as preliminary evidence only.
Independent review found two acceptance blockers: production must fail closed
when `WEBMM_CP_PUBLIC_ORIGIN` is absent, and every foreign public Upgrade path
must be explicitly rejected and closed. WMM-20260926-01 closed both findings;
the final target-host proof below passed. Architect acceptance was recorded on
2026-09-26. This preliminary record remains intact for forensics.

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

## Final Linux Docker Evidence — ACCEPTED

- UTC timestamp: `2026-09-25T21:35:40Z`
- Final implementation SHA: `28a1139f4b80f9093dce9eeb6823a388969953c3`
- Runtime image digest: `sha256:fc6e43a71cad31fde627820d068eaf3e9f7325a41156f31c28ed18ee66e4d1bf`
- Control-plane image digest: `sha256:d9a51141476494759dbf1a8deaca8076910a593bc185c182690d138721ae5b63`
- Environment: Linux `7.1.9-arch1-2`, Docker `29.7.2`, Compose `5.5.0`, Node `v26.8.1`.
- Command: `WEBMM_RUNTIME_IMAGE=webmm/user-runtime:b9ed53f scripts/control-plane-provisioning-smoke.sh`
- Exact result: `94 PASS / 0 FAIL`.

The final smoke was started from the stated committed SHA. It proved configured
Origin enforcement, authenticated two-user ticket/WSS/private-bridge streaming,
ticket replay rejection, browser Stop/reconnect/recreate behavior, and retained
no-public-CDP/VNC/websockify, non-root, read-only rootfs, `CapDrop: ALL`,
no-new-privileges, seccomp and no-Docker-socket boundaries. Teardown was scoped
to smoke resources. This evidence records no ticket, cookie, endpoint,
credential, raw inspect output, argv or container ID.

This final evidence was independently reviewed and accepted on 2026-09-26.
