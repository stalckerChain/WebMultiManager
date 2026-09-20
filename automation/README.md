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

Only this readme and the safe `VERSION` marker live here. Real projects are
delivered by the operator at deploy time, outside Git.
