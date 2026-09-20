# Custom seccomp profile for the user runtime container

Task WMM-20260919-03, option C: minimal profile derived from the Docker
default — no sandbox workarounds. `--no-sandbox`,
`--disable-namespace-sandbox`, `--disable-setuid-sandbox` and
`seccomp=unconfined` are forbidden by task decision, and no knob/fallback
enables them anywhere in this repository.

## Files

| File | Purpose | SHA-256 |
|---|---|---|
| `docker-default.json` | Pinned reference: Docker default seccomp profile, vendored from `moby/moby@8acb5b54a82714397e3d1f9696f843e7526d1f93` (`vendor/github.com/moby/profiles/seccomp/default.json`, module `github.com/moby/profiles/seccomp`); running daemon is Docker 29.7.2. Never edited; audit baseline. | `536529b665dd0972c37bfb569f5d4ac8a53592e7b00752bc39ff063ca9864c74` |
| `docker-default.source` | Upstream commit pin of the reference above. | — |
| `webmm-user-runtime-v1.json` | Superseded first attempt (user-namespace gates only). Proved insufficient — kept as audit trail, NOT wired anywhere. | `128c335ac6fbbdf54763159e64e001f22e83bdeaf7a1ad965199af0501f22e36` |
| `webmm-user-runtime-v2.json` | Production profile (36 default blocks + 6 added). Wired via Compose `security_opt: seccomp=./seccomp/webmm-user-runtime-v2.json`. | `714509dc48bd55cdae9999d0e93cd4d0fbf3c228d1b29a3013ca8977ed3c5d0a` |

## Why a custom profile is required (evidence)

CloakBrowser (Stealth Chromium 146) runs its namespace sandbox: the zygote
creates an unprivileged user namespace. Docker default denies exactly that
for processes without `CAP_SYS_ADMIN` (our runtime is non-root UID 10001 +
`cap_drop: ALL`):

- `unshare` / `setns` / `clone3` — allowed only with `CAP_SYS_ADMIN`;
- unprivileged `clone` — allowed only with zero namespace flags
  (`(flags & 0x7E020000) == 0`, i.e. none of
  `NEWNS/NEWCGROUP/NEWUTS/NEWIPC/NEWUSER/NEWPID/NEWNET`);
- `chroot` — allowed only with `CAP_SYS_CHROOT`.

Verified step by step (throwaway containers, same image, hardened flags):

1. `unshare -U`: host ok, any default-seccomp container `EPERM`,
   `seccomp=unconfined` ok → the blocker is the default profile.
2. Sandboxed Chrome under default profile:
   `FATAL: .../zygote_host_impl_linux.cc:128 No usable sandbox!`
3. v1 (below) fixed userns creation (`unshare(CLONE_NEWUSER) = 0` in
   strace), and Chrome advanced to the next gate:
   `chroot("/proc/self/fdinfo/") = -1 EPERM`. This call is upstream
   Chromium's `ChrootToSafeEmptyDir` (`sandbox/linux/services/credentials.cc`,
   tag `146.0.7680.177`): the sandbox chroots a helper into a dead fdinfo
   dir as a filesystem-confinement primitive. It cannot be arg-gated —
   seccomp sees only a path pointer.
4. After allowing `chroot`, strace showed exactly one remaining denial:
   `clone(child_stack=..., flags=CLONE_NEWPID|SIGCHLD) = -1 EPERM` —
   the zygote forks sandboxed children into a PID namespace
   (`Zygote could not fork` without it). `clone3` denials in the trace are
   `ENOSYS` (the default profile's `errnoRet: 38`), which glibc transparently
   falls back from — no action needed.

## Minimal diff v2 vs Docker default (6 inserted blocks, nothing else)

Inserted after the existing unprivileged `clone` rules; privileged
(`CAP_SYS_ADMIN` / `CAP_SYS_CHROOT`) paths and the default `ERRNO` action
are untouched:

1. `unshare` — `ALLOW` when unprivileged **and** `(flags & CLONE_NEWUSER) == CLONE_NEWUSER`
   (`CLONE_NEWUSER = 0x10000000`, `SCMP_CMP_MASKED_EQ`, `value` = mask,
   `valueTwo` = expected).
2. `clone` non-s390 (flags at arg 0) — same `CLONE_NEWUSER` gate.
3. `clone` s390/s390x (flags at arg 1) — same gate, mirroring the default
   arch split. (These three were v1.)
4. `chroot` — `ALLOW` when the caller lacks `CAP_SYS_CHROOT`. Ungated by
   path (impossible with seccomp); justified because it is a required
   sandbox-setup primitive of the confined browser itself, and for a
   cap-less, `no-new-privileges` process it grants no privilege escalation
   — the sandbox it enables is the actual confinement.
5. `clone` non-s390 — same shape, `CLONE_NEWPID (0x20000000)` gate.
6. `clone` s390/s390x — same, arg 1.

Deliberately NOT included: `clone3` (struct-pointer arg, unfilterable;
proven unnecessary — `ENOSYS` fallback works), `setns` (fd arg,
unfilterable; proven unnecessary), `pivot_root`, `mount`, `bpf`.
If Chrome provably needs any of them, the task stays `BLOCKED` with
syscall evidence instead of widening the profile blindly.

Note on gate strictness: each `MASKED_EQ` gate requires its namespace bit
set but permits combinations (e.g. `NEWUSER|NEWPID`). Creating a user
namespace is unprivileged-safe by kernel design and combinations stay
confined inside it; an exact-single-flag match is not expressible with one
`MASKED_EQ` comparison.

## Verification

- `docker compose config` validates the `security_opt` reference.
- Daemon embeds the profile content in `HostConfig.SecurityOpt`; smoke
  asserts the v2-distinctive markers (`268435456`, `536870912`,
  `"chroot"`) and the absence of `unconfined`.
- Smoke (`scripts/user-runtime-docker-smoke.sh`) additionally asserts: the
  browser cmdline contains none of `--no-sandbox`,
  `--disable-namespace-sandbox`, `--disable-setuid-sandbox`,
  `--disable-seccomp-filter-sandbox`; CDP/VNC/websockify stay loopback-only;
  `docker port` exposes only the backend API.
