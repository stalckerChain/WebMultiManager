# TASK — WMM-20261019-01: Техдолг — profile-path.test.js (Windows-пути) + smoke-env

| Field | Value |
|---|---|
| Status | **COMPLETED 2026-12-07** — acceptance 4/4: profile-path 22/22 (0 FAIL), оба smoke PASS, lint 0 errors/43 warnings (= baseline), соседи без новых падений (FAIL воспроизводятся на baseline `0b65722`); CHANGELOG Unreleased записан |
| Baseline | `0b65722` on main (health split COMPLETED) |
| Scope | Починить 5 pre-existing FAIL в `profile-path.test.js` (Windows-пути `C:\...` на Linux) и восстановить smoke-сценарии `scheduler-runtime-loop-smoke`/`scheduler-v1-handoff-smoke` (env-фикстура `WEBMM_CATALOGUE_ROOT`+`WEBMM_CP_POLICY_PATH`) |

## 1. Context

В ToDo.md зафиксированы два техдолга:
- `profile-path.test.js` — 5 pre-existing FAIL из-за Windows-путей `C:\...` на Linux.
- Smoke-сценарии `scheduler-runtime-loop-smoke` и `scheduler-v1-handoff-smoke` требовали env-фикстуры (10-03 gate читает каталог оттуда); восстановлено в slice 2 — при правках gate'а держать синхронно.

## 2. Scope

In scope:
- `profile-path.test.js`: адаптировать тесты к Linux-путям (или удалить Windows-only кейсы) — 5 FAIL → 0.
- Smoke-сценарии: env-фикстура синхронизирована, оба smoke зелёные.
- Доки: CHANGELOG Unreleased.

Out of scope:
- Любые изменения production-кода логики путей (только тесты/env).
- Новые фичи.

## 3. Acceptance

1. `npx vitest run tests/unit/profile-path.test.js` — 0 FAIL.
2. Оба smoke-сценария зелёные.
3. `npm run lint` — 0 errors, warnings = baseline.
4. Соседи без новых падений.

## 4. Verification

```bash
npx vitest run tests/unit/profile-path.test.js
npm run lint
```
