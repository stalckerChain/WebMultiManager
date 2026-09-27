# Shared trusted automation catalogue (`/automation:ro`)

This directory is bind-mounted read-only into the user runtime container as
`/automation` (see `docker-compose.user-runtime.yml`).

Contract (Task WMM-20260919-03, per `TS.md` §5.3/§14):

- operator-approved, versioned, trusted automation projects shared by all
  user runtimes; it does NOT belong to any single user;
- automation processes MUST NOT modify catalogue code; run output, run state,
  configuration and logs are written only to user-specific `/data`/`/logs`;
- catalogue format version is recorded in `VERSION`; project layout follows
  the future executor contract (server-resolved directory + entrypoint).

Each project uses `projects/<projectId>/project.json`; its Python entrypoint
must accept exactly `--webmm-context-file <path>`. The private JSON file is
mode `0600` and contains the selected run/task/profile, internal CDP endpoint
and task output directory. It is removed after the process settles and must
not be copied to logs.

`projects/webmm-fixture` is the harmless Docker smoke project. It performs no
network or filesystem operation outside its private context read and stdout.

Only this readme and the safe `VERSION` marker live here. Real projects are
delivered by the operator at deploy time, outside Git.
