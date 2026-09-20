# Operator configuration mount (`/config:ro`)

This directory is bind-mounted read-only into the user runtime container as
`/config` (see `docker-compose.user-runtime.yml`).

Contract (Task WMM-20260919-03):

- read-only deployment configuration only — never settings mutated via UI;
- contains NO credentials, tokens, user data or browser profiles;
- the backend currently reads `PORT`, `API_TOKEN`, `MULTIMANAGER_DATA_DIR`
  and `MM_*` runtime tuning from the environment; `/config` is reserved for
  the future control-plane delivery of operator configuration and is checked
  for presence (not content) by the container entrypoint.

Only safe examples and this readme live here. Real operator files are
provided at deploy time, outside Git.
