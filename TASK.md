# TASK — нет активной задачи

| Field | Value |
|---|---|
| Status | NO_ACTIVE_TASK |
| Last accepted task | WMM-20260928-01 — hardening v1 extension catalogue integrity contract |
| Accepted implementation SHA | `a4e13f6` |
| Branch | `main` |

WMM-20260928-01 принята как завершённый extension-catalogue hardening slice.
Реализованы ZIP directory-entry compatibility, idempotent adoption existing
legacy packages, canonical `content_sha256` integrity reconciliation и
behavioural negative/recovery coverage.

Evidence, recorded by the implementation task:

- focused tests: **46/46 PASS**;
- control-plane integration: **17/17 PASS**;
- GUI production build: PASS;
- full `npm test`: **1188 passed, 7 skipped, 5 failed**. Все пять —
  pre-existing Windows-path failures, воспроизведённые на clean baseline
  `2593018`; slice regressions не обнаружены;
- final fresh-image Docker smoke был выполнен дважды и оба раза дошёл до
  **104 PASS / 5 FAIL**. Пять падений происходят исключительно в существующем
  forced-stop/recreate/reconcile stage из-за Docker daemon timeout/409
  (`POST /containers/create`, removal did not settle, `RUNTIME_NOT_READY`)
  до extension checks. Это принят как внешний Docker-host blocker для
  smoke-gate, не как regression extension slice.

Отдельный будущий follow-up: расследовать forced runtime
recreate/reconcile на доступном чистом Docker host или отдельным сравнением с
accepted baseline. Он не должен менять уже принятый v1 extension contract без
новой согласованной задачи.
