# TASK — WMM-20261207-01: Полный test-suite без FAIL (pre-existing падения)

| Field | Value |
|---|---|
| Status | **COMPLETED 2026-12-07** — acceptance 4/4: полный `npx vitest run` 0 FAIL (155/155 файлов, 1824 passed, 7 skipped opt-in) дважды подряд; lint 0 errors/43 warnings (= baseline `d6708f9`); оба smoke PASS; CHANGELOG Unreleased записан |
| Baseline | `d6708f9` on main (WMM-20261019-01 COMPLETED) |
| Scope | Устранить все pre-existing FAIL полного прогона: `control-plane-profiles` ×4 (503 вместо 201/404), `profile-launch` (suite: `no such table: run_tasks`), `proxy-distribute` (флейк гонки poll/restart) — цель `npx vitest run` 0 FAIL |

## 1. Context

Полный прогон на baseline `d6708f9`: **5 failed + 1 failed suite / 1815 passed**.
Падения не связаны между собой, все — следствия более ранних срезов:

1. **`control-plane-profiles` ×4** — quota preflight (WMM-20261006-01,
   `checkProfileQuota` в `src/control-plane/routes.js`) вызывает
   `listProfiles` перед create/batch. У тестовых юзеров `role='user'` →
   `max_profiles=10` (не NULL) → preflight активен. Штабы четырёх тестов
   не отвечают на `listProfiles` (падают в default-ветку) →
   `serializeProfileList(runtimeRow())` → null → 503 RUNTIME_UNAVAILABLE
   вместо 201/404. Тесты, созданные после среза quota, штабят
   `listProfiles → []` («quota: used=0») — эти четыре нет.
   *Замечание AGENTS.md: комментарий упоминает `listProxies`+`listExtensions`
   и несуществующий `listProxiesSnapshot` — фактически preflight требует
   `listProfiles`; правка по фактическому коду.*
2. **`profile-launch` (suite)** — `beforeAll` делает `DELETE FROM run_tasks`,
   `runs`, `project_profile_config`, `projects`: все четыре таблицы удалены
   slice-2 дропа (WMM-20261010-04) → `SqliteError` до запуска тестов.
3. **`proxy-distribute` (флейк)** — тест «POST /preview → 202, poll, restart»
   не ждёт завершения реальной операции: default `checkFn` — реальная сеть
   (DNS `p1.example.com`), poll ловит состояние `running` (счётчики 0=0+0
   — равенство тривиально), restart получает 409 ALREADY_RUNNING.
   Второй скрытый флейк: restart стартует новую операцию, и
   `GET /preview/active` («нет активной») в соседнем тесте может получить
   ещё бегущую операцию.
4. **Load-gate хоста (обнаружен вторым прогоном)** —
   `isHostLoadGateOpen()` (`src/control-plane/scheduler-arbiter.js`)
   читает реальные `os.loadavg()`/`freemem()`: при параллельном прогоне
   suite нагрузка превышает 4 ядра → gate закрывается → `arbiterStep`
   возвращает `paused` (9 FAIL в `scheduler-arbiter`) и `POST /runs`
   отвечает `503 DISPATCH_PAUSED_OVERLOAD` вместо контрактных статусов
   (4 FAIL в `control-plane-error-contract`; `control-plane-automation-v1`
   — та же зона риска). Тесты обязаны детерминировать гейт.

## 2. Scope

In scope (только тесты):
- `tests/integration/control-plane-profiles.test.js`: в 4 штабах добавить
  обработку `listProfiles → {status:200, body: []}` (по образцу существующих
  «quota: used=0»); в тесте «create rejects unknown fields» поправить
  индексацию `seen[0]` → `find(op==='createProfile')` (quota-вызов идёт
  первым); добавить `listProxies`/`listExtensions → []` по тексту AGENTS.
- `tests/integration/profile-launch.test.js`: убрать `DELETE` по четырём
  удалённым legacy-таблицам из `beforeAll`.
- `tests/unit/proxy-distribute.test.js`: helper ожидания терминального
  `state` перед restart и перед завершением тестов, стартующих реальную
  операцию через роутер (restart в тесте 404-го и operation_id в тесте
  идемпотентного старта).
- Load-gate: в `scheduler-arbiter.test.js`, `control-plane-error-contract.test.js`,
  `control-plane-automation-v1.test.js` — spy `os.loadavg`/`os.freemem`
  (gate всегда открыт); спай возвращается в `afterEach`
  (`vi.restoreAllMocks`). Смысл gate не ослаблен: сами ветки
  `paused`/`DISPATCH_PAUSED_OVERLOAD` покрыты `scheduler-manual-gate.test.js`
  (явные `loadOpen: false`) и не тронуты.
- Доки: CHANGELOG Unreleased, ToDo.md (наблюдения → закрыто), TASK.md.

Out of scope:
- Production-код (`src/`) — не трогаем.
- Расследование forced runtime recreate/reconcile, deploy hardening и пр.

## 3. Acceptance

1. `npx vitest run` — **0 FAIL, 0 failed files** (skipped — только opt-in
   CloakBrowser — допустимы).
2. Повторный полный прогон подряд — стабильно 0 FAIL (флейк устранён).
3. `npm run lint` — 0 errors, warnings = baseline (43).
4. Оба smoke-сценария PASS (регресс не задета).

## 4. Verification

```bash
npx vitest run            # дважды подряд
npm run lint
bash scripts/scheduler-runtime-loop-smoke.sh
bash scripts/scheduler-v1-handoff-smoke.sh
```
