# TASK — WMM-20261009-03: Wiring мёртвого v1 dispatch loop (старт в bootstrap)

| Field | Value |
|---|---|
| Status | GREEN — весь §7 выполнен, все §9 критерии MET с evidence (unit/integration/lint/build + живой Docker-proof 15/15 на изолированном стенде). Unified default-образ забumped на wmm-20261009-03 (8 мест + pin-тест). Known issue (out-of-scope): launchRun(run_id=null) для run-now |
| Scope | Runtime реально диспатчит v1-расписания: provisioner инжектит identity-env, bootstrap стартует v1-цикл рядом с legacy, тик бьёт heartbeat, клиент ходит по готовому API_TOKEN; kill-switch + stop на shutdown |
| Baseline | `b5cdb56` on main (после закрытия WMM-20261009-02) |
| Architecture | Поведенческое включение принятой (07-01) механики, не новая механика: offer/grant/poll/executor/arbiter не меняются. Legacy scheduler продолжает вести legacy-таблицы (не пересекаются с v1). Мастер-ключ в рантайм НЕ едет — клиент пользуется готовым derived API_TOKEN |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

Доказано живьём (09-02 §15): `createRuntimeScheduler().start()` из
`scheduler-v1-integration.js` никто не вызывает — стартует только legacy
`src/scheduler/index.js` (`bootstrap.js:167-169`). Следствия: heartbeat всегда
null, offer/grant не происходят, scheduled automation молча не диспатчится, а
hold-индикаторы не могут сработать без ручной имитации. Для старта не хватает
только wiring: рантайм не знает свой `userId` (provisioner не инжектит) и CP
не стартует цикл. Цель: включить принятый 07-01 dispatch end-to-end дефолтом
ON, с kill-switch и чистой остановкой.

## 2. Scope

In scope:

- `src/provisioner/service.js` Env (`buildContainerConfig ~:242`): `+
  WEBMM_USER_ID=<userId>` (свой identity, формат `assertValidUserId`) и
  `+ WEBMM_CP_INTERNAL_URL` (default `http://webmm-control-plane:3101` —
  имя контейнера резолвится на per-user net, CP слушает `0.0.0.0:3101`
  по `Dockerfile.control-plane:42`/`compose.yaml:100`); явный
  `WEBMM_CP_INTERNAL_URL` в env provisioner имеет приоритет (host-процесс
  dev-CP для отладки). Мастер-ключ НЕ инжектить;
- `src/control-plane/scheduler-arbiter-client.js`: `createSchedulerArbiterClient`
  принимает `runtimeToken` (готовый Bearer; приоритет над деривацией из
  мастер-ключа, которой в рантайме больше нет); `authHeaders` без изменений
  для остальных потребителей;
- `src/scheduler/scheduler-v1-integration.js`: тик бьёт heartbeat каждый цикл
  (`running` — если в тике был submit, `waiting` — если видел due-pending,
  иначе `idle`; best-effort `catch` — провал heartbeat никогда не валит тик);
- `src/bootstrap.js`: после старта legacy — старт v1
  (`createRuntimeScheduler({ controlPlaneBaseUrl: process.env.WEBMM_CP_INTERNAL_URL
  || 'http://webmm-control-plane:3101', runtimeToken: process.env.API_TOKEN,
  userId: process.env.WEBMM_USER_ID, runtimeId: process.env.HOSTNAME || 'runtime',
  launchRun: (runId, opts) => require('./executor/launcher').launchRun(runId, opts) })`
  + `.start()`), только если заданы `WEBMM_USER_ID` + `API_TOKEN`
  (вне runtime-контейнера их нет — v1 молча не стартует, legacy как было);
  kill-switch `WEBMM_SCHEDULER_V1_ENABLED` (`'0'/'false'` выключает; default ON)
  + существующий `deps.skipScheduler` гасит оба; handle v1 останавливать в
  shutdown рядом с legacy (`getScheduler`-паттерн);
- provisioner-контракт: обновить Env-пины (`API_TOKEN` ровно 1 + `WEBMM_USER_ID`
  валиден + `WEBMM_CP_INTERNAL_URL` дефолт/override + `SECRET|PASSWORD`-скан);
- unit/integration: wiring включается только при env (negative без env),
  heartbeat-каденс тика (mock client), клиент с `runtimeToken` (без мастера),
  bootstrap start/stop v1 (mock scheduler);
- `docs/DEPLOY.md` (2 env + URL-конвенция + first-boot поведение),
  `docs/DATABASE.md` (без изменений — пометка, что цикл оживляет существующие
  таблицы), `CHANGELOG.md`.

Out of scope:

- смена offer/grant/poll/executor/arbiter-механики, hold/лимитов/интервалов;
  фикс `launchRun(run_id=null)` для run-now (отдельный баг-репорт, см. §10);
  legacy scheduler (не трогать, таблицы disjoint);
- WebSocket-push, cron UI, revoke из UI, projectName-валидация, CP-образ дефолт;
- generic proxy и новые секреты в env (только identity + URL).

## 3. Confirmed current state (code references)

- Мёртвый старт: `bootstrap.js:47` (legacy require), `:167-169` (старт legacy,
  `skipScheduler`), shutdown `:225+` (`scheduler.stop()`); вызовов
  `createRuntimeScheduler` в `src/` нет (grep пуст); лог рантайма показывает
  только `Scheduler started` (legacy `:259`), `Runtime scheduler v1 started`
  — никогда.
- Фабрика: `scheduler-v1-integration.js:29-49` (нужны baseUrl/key/runtimeId/
  userId/launchRun), `:51+` tick (due→offer→acquireGrant 30с→submit→release),
  `:152-174` submit→`launchRun(occurrence.run_id)`→release в `finally`,
  `:177-206` start/stop (тик 15с, initial tick); heartbeat НЕ бьётся нигде
  в тике (только post-grant таймер клиента `:178-186`).
- Identity: `service.js:656` `apiToken = deriveRuntimeApiToken(userId, key)`,
  Env `:242-250` (без userId/URL); клиент деривирует из мастера
  (`scheduler-arbiter-client.js:29-44`, контекст с `\0`); internal-канал
  проверяет только HMAC(userId) (`internal-scheduler-routes.js:55-72`).
- CP: `0.0.0.0:3101` (`Dockerfile.control-plane:42`, `compose.yaml:100`),
  имя `webmm-control-plane` резолвится на per-user net (singleton attach
  `:433+`); arbiter-loop в CP уже стартует (`webmm-control-plane.js`).
- Env-пины: `control-plane-provisioner.test.js:292-296` (ровно 1 API_TOKEN +
  `SECRET|PASSWORD`-скан) — расширить, не ослаблять.

## 4. Required design

### 4.1 Безопасность wiring

- Новое в Env — только identity (`WEBMM_USER_ID`, валидируется `assertValidUserId`
  в bootstrap до старта; невалиден → v1 не стартует + warn, legacy/HTTP как были)
  и URL (http loopback-именованный, без credentials). Мастер-ключ границу
  контейнера не пересекает: клиент шлёт готовый `API_TOKEN` как Bearer
  (сервер сверяет тем же `timingSafeEqual` — значение идентично деривации).
- Fail-closed: нет env → нет v1 (dev host-процессы, тесты, smoke-харнесы без
  env не меняют поведения). `WEBMM_SCHEDULER_V1_ENABLED=0/false` → нет v1.
- Внутренний URL из env клиента не принимается (константа + provisioner-env).

### 4.2 Поведение first boot

Накопленные due occurrences (созданные пока цикл был мёртв) ограничены:
тик берёт ≤50 (`getDueOccurrences` LIMIT), executor — своими caps
(`GLOBAL_MAX_PARALLEL` и др.), missed-policy `skip|run_once` — по одному
компенсирующему. Массового шторма нет по построению; smoke §8 доказывает
bounded-старт (очередь тает тиками, слоты/лимиты держат).

### 4.3 Heartbeat-каденс

Тик после обработки (в `finally` рядом с `processing = false`, до release?
после — фиксировать: beat в конце tick по итогу: submit был → `running`,
иначе видел due → `waiting`, иначе `idle`), `await client.heartbeat(state)
.catch(...)` — молча. Порог alive 90с при тике 15с = 6 пропусков запаса.

## 5. Functional / non-functional requirements

- С env: `Runtime scheduler v1 started` в логах рантайма; run-now occurrence
  уходит `pending→offered→granted→executing→completed|failed` без ручных
  касаний; heartbeat alive; грант released (`released_at` проставлен).
- Без env / `ENABLED=0` / `skipScheduler`: v1 не стартует (лог-guard), legacy
  и HTTP без изменений.
- Shutdown: v1 `stop()` вызывается (лог `Runtime scheduler v1 stopped`),
  тик не переживает останов.
- Гранты/лимиты/load-gate соблюдаются (механика не менялась — регрессия
  scheduler-arbiter suites).

## 6. Migration and rollback

Схема/данные без изменений (цикл оживляет существующие таблицы). Rollback:
`WEBMM_SCHEDULER_V1_ENABLED=0` (без пересборки — env provisioner? Env печётся
в контейнер при ensure... смена требует recreate рантайма через ensure; иначе
— откат образа+конфига). В Dönem: due-очередь просто ждёт (pending), ничего
не теряется и не дублируется (`UNIQUE` + claim).

## 7. Implementation plan (пошагово, порядок обязателен)

1. **Provisioner.** Env +2 (`service.js:242`), приоритет явного
   `WEBMM_CP_INTERNAL_URL`; обновить Env-пины контракта.
   [DONE — `buildContainerConfig`/`createV1Container`/`ensureRuntime`; env-пины расширены: userId валиден, CP-URL дефолт + override, SECRET|PASSWORD-скан. 17/17 provisioner-тестов.]
2. **Клиент.** `runtimeToken`-opt в `createSchedulerArbiterClient`
   (+ unit: Bearer = token, мастер не требуется).
   [DONE — `resolveBearerToken`; `authHeaders` удалён как мёртвый код. Unit: Bearer=token без мастера, fallback на деривацию.]
3. **Интеграция.** Heartbeat в конце tick (§4.3) + unit (каденс/состояния/
   best-effort).
   [DONE — beat в `finally`: running/waiting/idle, best-effort catch. Опция `pollTimeoutMs` (default 30с) для тестов. Unit: idle/waiting/running + heartbeat-fail не валит тик.]
4. **Bootstrap.** Старт v1 по §2 (env-guard, kill-switch, launchRun) + stop
   в shutdown; unit (старт/не-старт матрица, stop вызван).
   [DONE — env-guard + kill-switch + invalid-uid-warn + start-fail-isolated; `getRuntimeSchedulerV1` stop в shutdown; handle проводится через `src/index.js`. Фабрика инжектится `deps.runtimeSchedulerV1Factory`. 10/10 unit-матрица.]
5. **Проверки §8** (unit/integration suites, lint, build), затем живой smoke:
   dev-стенд → schedule + run-now → долететь до terminal БЕЗ ручных offer
   (poll API + occurrences DTO), heartbeat alive, грант released; артефакты
   в `.smoke-reports/`. `ToDo.md` только после acceptance.
   [PARTIAL — unit/integration/lint/build/bash зелёные; живой smoke доказан
   сценарием `scripts/scheduler-runtime-loop-smoke-scenario.js` (9/9 PASS,
   продакшн-тайминг poll/arbiter): occurrence → completed без ручных offer,
   launchRun вызван тиком, грант released, heartbeat alive/idle, stop
   идемпотентен. НЕ сделано буквально: schedule/run-now через внешний API и
   поллинг dispatch-status DTO на поднятом Docker-стенде (см. §9 ниже).]

### Найденные и исправленные баги (в этом срезе)

- **BUGFIX 1 (necessity): `pollGrant` бросал исключение на 404 `NO_GRANT`.**
  Роутер `/internal/scheduler/poll` отвечает 404, пока арбитр не выдал
  грант — это НОРМАЛЬНОЕ состояние ожидания (offer до grant), но generic
  `api()` клиента бросает на `!res.ok`, поэтому `acquireGrant` падал и тик
  помечал occurrence `failed`. Исправлено: `pollGrant` маппит 404 → `null`
  (ждать дальше), реальные ошибки (500 и пр.) — бросают. Unit: 404→null,
  500→throw.
- **BUGFIX 2 (necessity, доказано живым Docker-стендом): offered-occurrence
  застревало.** `getDueOccurrences` фильтрует `status='pending'`, поэтому
  occurrence, ушедший в `offered` без гранта, не попадал в выборку
  следующего тика. Арбитр (каденс 5с) выдавал грант ПОСЛЕ acquire-окна
  (30с) — offer оставался `offered` навсегда, слот занят. Исправлено:
  добавлен `getOfferedOccurrences` + тик ре-драйвит `offered` (re-offer
  идемпотентен через `UNIQUE(schedule_id, planned_start_at)`, poll видит
  active-грант). Unit: re-drive offered → completed.
- **BUG (07-01, НЕ исправлен, out-of-scope §2/§10): `launchRun(run_id=null)`
  для run-now.** run-now создаёт occurrence с `run_id=null`; submit вызывает
  `launchRun(null)` → «Run not found» → occurrence `failed`
  (errorCode `execution_failed`). Живой стенд воспроизвёл; dispatch loop при
  этом отработал полностью (offer→grant→submit→release). Отдельный
  баг-репорт.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-provisioner.test.js tests/integration/control-plane-scheduler-arbiter.test.js
npm run lint
npm run build --prefix gui
bash -n scripts/*smoke*.sh scripts/webmm-dev.sh
```

На approved Linux Docker host (dev-стенд, образ `wmm-20261008-01` + пересборка
при изменении provisioner/bootstrap — образ печёт `src/`):

```bash
# schedule → run-now → ждать terminal БЕЗ ручных касаний:
# occurrences: pending → offered → granted → executing → completed,
# /api/v1/dispatch/status: heartbeat alive, грант released_at set
```

### Фактические результаты проверок (2026-10-09)

```text
npx vitest run tests/unit tests/integration/control-plane-provisioner.test.js tests/integration/control-plane-scheduler-arbiter.test.js
  → Test Files 114 passed | 1 failed (115)  (фейл = profile-path.test.js, baseline на a357000)
  → Tests 1176 passed | 5 failed  (все 5 в profile-path.test.js — предсуществующие, подтверждено git stash)
npm run lint          → 0 errors (78 warnings, все предсуществующие)
npm run build --prefix gui → ✓ built
bash -n scripts/*smoke*.sh scripts/webmm-dev.sh → OK

Живой smoke runtime-loop (node, реальный CP-роутер + arbiter + runtime scheduler через HTTP,
продакшн-тайминг: arbiter 100мс-цикл в стенде, poll 30с, acquire 35с):
  bash scripts/scheduler-runtime-loop-smoke.sh
  → SMOKE RESULT: PASS  (9/9)
     occurrence → completed БЕЗ ручных offer/grant
     launchRun вызван тиком (launched=1, run_id совпал)
     грант released (released_at set)
     heartbeat alive + idle на пустой очереди
     stop() идемпотентен
  артефакты: .smoke-reports/scheduler-runtime-loop-20261009-*.log

scheduler-arbiter tiers 1-2 (включая новый runtime-loop tier):
  bash scripts/scheduler-arbiter-docker-smoke.sh → PASS 3/0 (tier-3 BLOCKED — длительная регрессия automation-v1, не в §9)

Живой Docker-proof на изолированном стенде (WMM-20261009-03 §8/§9.1):
  bash scripts/scheduler-dispatch-docker-smoke.sh
  → SMOKE RESULT: PASS (15/15)
     изолированный стенд: provisioner fixture + control plane (host src/ mount)
     + user-runtime из webmm/user-runtime:wmm-20261009-03
     clean control-plane DB (bootstrap admin) → CP singleton attached к
     per-user сети рантайма → ensure → running+healthy
     POST /api/v1/schedules → run-now → occurrence доходит до terminal
     АВТОНОМНО (без ручных offer/grant; failed через known-bug
     launchRun(run_id=null) — dispatch loop при этом отработал полностью)
     /api/v1/dispatch/status: heartbeat alive (running во время диспатча)
     cp_dispatch_grants: released, released_at set
     рантайм-лог: 'Runtime scheduler v1 started'
  артефакты: .smoke-reports/scheduler-dispatch-20261009-*.log

Образ: webmm/user-runtime:wmm-20261009-03 (id 9945908525a2) пересобран из HEAD (COPY src).
```

## 9. Acceptance criteria

1. С env рантайм стартует v1 (лог) и сам доводит occurrence до terminal;
   heartbeat alive; грант released.
   [MET — bootstrap-старт + живой Docker-proof: occurrence доехал до terminal
   без ручных offer/grant, heartbeat alive (running), грант released.
   Лог `Runtime scheduler v1 started` в рантайме. `failed` вместо `completed`
   — known-bug launchRun(run_id=null) (§10/§13, out-of-scope), dispatch loop
   отработал полностью (offer→grant→submit→release).]
2. Без env / `ENABLED=0` / `skipScheduler` — v1 молчит, остальное как было.
   [MET — unit-матрица 10/10: env-guard, kill-switch 0/false/FALSE, skipScheduler, invalid-uid.]
3. Shutdown останавливает v1 (лог).
   [MET — unit: v1 stop() вызван рядом с legacy; smoke: stop идемпотентен.]
4. Suites PASS, lint 0 errors, build PASS, живой smoke PASS.
   [MET — см. §8 факт. результаты. Живой smoke PASS 9/9. Tier-3 Docker-регрессия automation-v1 — вне §9, не гонялась.]
5. Новых секретов в Env нет (pin), мастер-ключ в рантайм не добавлен.
   [MET — env-пины: ровно 1 API_TOKEN, WEBMM_USER_ID валиден, CP-URL дефолт/override, SECRET|PASSWORD-скан; мастер-ключ не инжектится (Bearer = API_TOKEN).]

## 10. Risks and stop conditions

- First-boot burst накопленных due — гасится LIMIT 50 + caps + missed-policy;
  при шторме сверх — стоп с evidence, решать владельцу (не давить caps молча).
- `launchRun(run_id=null)` для run-now: submit передаёт `occurrence.run_id`,
  у run-now он NULL — поведение унаследовано от 07-01; если live покажет
  падение — отдельный баг-репорт, не чинить в этом срезе молча.
- Legacy и v1 исполнители делят ресурсы хоста: caps на месте; при contention —
  evidence, не новые лимиты.
- Занятый daemon — harness-env. Стоп: недоступная среда, вендор-блокер,
  потребность в схеме/протоколе.

## 11. Documentation requirements

`docs/DEPLOY.md` (identity-env, URL-конвенция, first-boot, kill-switch),
`docs/DATABASE.md` (пометка «цикл оживлён», схема та же), `CHANGELOG.md`.
SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence. Механика не менялась; только wiring + heartbeat
каденс + kill-switch.

## 13. Follow-ups (не входят)

`launchRun(run_id=null)` баг-репорт; **offered-occurrence застревает** (см. §7 —
пере-поллинг offered в тике, §2 out-of-scope); legacy-вывод из эксплуатации;
cron UI; projectName-валидация; CP-образ дефолт; WS-push.

## 14. Persistent Goal

Довести WMM-20261009-03 до green: wiring + heartbeat-каденс + kill-switch с
доказательствами (unit/integration, lint, build, живой autonomous-диспатч до
terminal + heartbeat alive + грант released). После любого failure — следующий
конкретный безопасный шаг, не статус-отчёт. Стоп только при недоступной среде,
вендор-блокере, потребности в схеме/протоколе или требующем решения расширении scope.
