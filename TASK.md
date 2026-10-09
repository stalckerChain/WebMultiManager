# TASK — WMM-20261009-02: Hold/heartbeat API + индикаторы арбитра в UI

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-09 (поручена самоприёмка), final SHA `860c41f` |
| Completed | 2026-10-09, evidence in §15 below |
| Scope | Read-only dispatch-статус: свои гранты (`holdUntil`) + свой heartbeat + слоты/pause для себя; liveness всех раннеров для admin; hold-обратный отсчёт в drawer, runner-плашка в Schedules, таблица liveness у админа |
| Baseline | `9e205f6` on main (после закрытия WMM-20261009-01) |
| Architecture | CP read-only: новые SELECT-хелперы поверх существующих таблиц (`cp_dispatch_grants`, `cp_runner_heartbeat`, `cp_schedule_offers`), без смены схемы; userId — только из сессии; join occurrence→grant по `grantId` (протокол 07-01). UI — поверх нового API + имеющегося `occDto` |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

WMM-20261009-01 дорисовал стадии из `occDto`, но два куска диагностики висят:
`hold_until` (когда слот освободят) живёт только в CP `cp_dispatch_grants`, а
heartbeat раннера (`idle|waiting|running`, alive <90с) — только в CP
`cp_runner_heartbeat`; публичного API нет, UI их показать не может. Цель:
минимальный read-only срез — self-статус + admin-liveness + три UI-индикатора,
без изменения dispatch-механики.

## 2. Scope

In scope:

- `src/control-plane/scheduler-arbiter.js`: три чистых ридера (без смены схемы):
  `getActiveGrantsForUser(database, userId)` →
  `[{grantId, offerId, profileId, holdUntil, issuedAt}]` (state `active`,
  `released_at IS NULL`; `profileId` — join по `cp_schedule_offers.offer_id`);
  `getHeartbeat(database, userId)` → `{state, updatedAt, alive}` (`alive` =
  существующий `isHeartbeatAlive`); `listRunners(database)` → все строки
  heartbeat + `alive` + `activeGrants` (для admin); экспорт в module.exports;
- `src/control-plane/routes.js`: `GET /api/v1/dispatch/status` (session, без
  CSRF — read-only GET по образцу `/operator/dispatch` GET): 
  `{grants: [...], heartbeat: {...}|null, slots: {used, max}, paused, limits: {manual, scheduled}}`;
  `paused` = `!loadGateOpen` из существующего `getDispatchConfig`;
  расширить `GET /operator/dispatch` (admin): `+ {runners: [{loginDisplay, state,
  updatedAt, alive, activeGrants}]}` (login — join `cp_users`, без userId-наружу?
  admin уже видит logins в `/operator/users` — разрешено); audit обоих чтений
  без секретов; ошибки — существующие `FORBIDDEN`/`CONTROL_PLANE_UNAVAILABLE`;
- store: `dispatch.js` (pinia) `fetchStatus()` + расширение `admin-users.js`
  `fetchDispatch` полем `runners`; только safe DTO;
- UI: drawer grant-строка += `hold <HH:MM> (<N>s)` — клиентский обратный отсчёт
  от `holdUntil` (1с интервал пока drawer открыт, матчится по `grantId`);
  шапка Schedules — runner-плашка (`state · alive · slots used/N · paused`);
  AdminUsers dispatch-блок — таблица liveness;
- i18n `dispatch` ключи en/ru/zh; тесты (§7); `docs/API.md`, `docs/DATABASE.md`
  (ридеры, не схема), `CHANGELOG.md`.

Out of scope:

- смена схемы/миграции; изменение hold-длительностей, лимитов, tick-интервалов,
  arbiter-логики, ручной revoke грантов;
- runtime-изменения (`scheduler-v1*`, `automation-runtime.js`, offer/heartbeat
  протокол); provisioner/envelope; WS-push (только refresh при открытии drawer
  + после мутаций + кнопка refresh плашки);
- cron UI; runs/history/matrix; legacy scheduler-экраны.

## 3. Confirmed current state (code references)

- Таблицы: `db.js:91-124` (`cp_schedule_offers` со статусами
  offered/granted/cancelled/expired; `cp_dispatch_grants` state
  active/released/expired/cancelled + `hold_until` + индексы; `cp_runner_heartbeat`
  PK user_id, state idle/waiting/running).
- Примитивы: `scheduler-arbiter.js:79,91` (count grants),
  `:132-138` (`getDispatchConfig` + `loadGateOpen`), `:190-228`
  (`recordHeartbeat`/`isHeartbeatAlive`, alive <90с), `:234-247` (`pollGrant`
  → `{grantId, holdUntil}`); константы `:23-26` (arbiter 5с, hold 900с,
  heartbeat-timeout 900с, alive 90с); экспорты `:515-535` (ридеров
  grants/heartbeat/runners нет — добавить).
- Связка occurrence→grant: runtime poll отдаёт `{grantId, holdUntil}`
  (`internal-scheduler-routes.js:17,178`), runtime кладёт `grant_id` в строку
  occurrence (`scheduler-v1-integration.js:125`), `occDto` отдаёт `grantId`
  (`automation-runtime.js:232-242`) — join-ключ готов с 07-01.
- Роуты: `routes.js:1950-1988` (`PUT/GET /operator/dispatch`, admin+403,
  audit, 503/500-паттерн); gateway-allowlist `RUNTIME_SCHEDULER_OPS`
  (`runtime-gateway.js:139-148`) — новый API идёт напрямую в CP (не через
  runtime-прокси), allowlist не трогать.
- UI: drawer grant-строка и колонка queue (09-01); AdminUsers dispatch-блок
  (`admin-users.js:53-60` GET/PUT N); i18n-паттерн по фичам.

## 4. Required design

### 4.1 DTO

```jsonc
// GET /api/v1/dispatch/status (self)
{
  "grants": [{ "grantId": "uuid", "profileId": "uuid", "holdUntil": "ISO", "issuedAt": "ISO" }],
  "heartbeat": { "state": "idle|waiting|running", "updatedAt": "ISO", "alive": true } | null,
  "slots": { "used": 1, "max": 2 },
  "paused": false,
  "limits": { "manualLimit": 1, "scheduledLimit": 1 }
}
// GET /api/v1/operator/dispatch (admin, + к {maxConcurrentRuntimes,...})
{ "runners": [{ "login": "dev-admin", "state": "running", "updatedAt": "ISO", "alive": true, "activeGrants": 1 }] }
```

Никаких `user_id` наружу для self не нужно (свои — и так свои); у admin —
только `login` (как в `/operator/users`), без суффиксов/контейнеров/портов/путей.
`holdUntil` в прошлом + state active = reclaim висит на arbiter-loop (UI так и
показывает: `hold passed`); клиент ничего не решает.

### 4.2 UI-поведение

- Drawer: если у occurrence есть `grantId` и статус в `granted|executing` —
  ищем его в `dispatchStore.status.grants`; совпал → `hold 12:33 (748s)`,
  тикает 1с; не совпал/grant кончился → прежний текст без hold (деградация
  вместо ошибки). Ошибки статуса — тихий `—` в плашке, drawer не ломается.
- Плашка: `state · alive <age>s ago · slots used/max · paused?` + refresh-кнопка.
- Админ-таблица: login/state/updatedAt/alive/activeGrants; stale (>90с) —
  warning-бейдж.

### 4.3 Тесты

- CP unit (supertest по образцу `scheduler-runtime-api.test.js`, но против CP
  routes с fixture-БД): self видит только свои гранты/heartbeat (два юзера,
  cross-check 0 чужих); без heartbeat — `null`; admin видит runners обоих;
  non-admin на operator — 403; DTO-скан без секретов/путей/портов.
- Store-контракт (mock client): пути/методы `GET /api/v1/dispatch/status`,
  маппинг runners.
- Матрица countdown-форматера (pure `formatHold(ms)` → `12:33 (748s)`/`hold passed`).

## 5. Functional / non-functional requirements

- RUNTIME_NOT_READY/отсутствие рантайма: heartbeat `null`, grants `[]`,
  плашка показывает `no runner` — не FAIL.
- Пауза load-gate: `paused: true` + бейдж, текущие гранты не трогаем.
- N+1 нет: один CP-запрос на плашку/drawer; countdown — клиентский.
- audit чтений без секретов; пагинация не нужна (гранты свои — единицы;
  runners — пользователи инсталляции, как `/operator/users` без пагинации?
  users list — с пагинацией по TS §18; runners маппится 1:1 к users —
  оставить без пагинации только если users <100, иначе скопировать users-паттерн;
  фиксировать при реализации).

## 6. Migration and rollback

Схема без изменений (только SELECT). Rollback: удалить 2 endpoint + ридеры;
UI-блоки прячутся за наличием данных (нет API — нет плашки). Откат безопасен.

## 7. Implementation plan (пошагово, порядок обязателен)

1. **Ридеры.** `scheduler-arbiter.js`: `getActiveGrantsForUser`,
   `getHeartbeat`, `listRunners` + экспорты. Unit на чистой fixture-БД
   (арбитр-тесты как образец).
2. **Роуты.** `GET /api/v1/dispatch/status` + расширение `GET
   /operator/dispatch` (§4.1), audit, error-mapping. CP endpoint-тесты (§4.3).
3. **Store.** `dispatch.js` + `admin-users.js runners` + контракт-тесты.
4. **UI.** Drawer-hold + плашка + admin-таблица + i18n en/ru/zh.
   Pure `formatHold` + его матрица.
5. **Доки.** `API.md` (2 endpoint + DTO + 403), `DATABASE.md` (ридеры поверх
   существующих таблиц), `CHANGELOG.md`.
6. **Проверки §8**, затем живой redraw (throwaway stand, образ `wmm-20261008-01`
   локален): поднять рантайм → heartbeat alive → run-now → offer/grant…
   hold-countdown в drawer живьём поймать трудно (тики быстрые) — убрать грант
   релизом и показать `hold` из только что выданного гранта; минимум: плашка
   alive + drawer базовой стадии + скриншоты. `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit/control-plane-dispatch-status.test.js tests/unit/gui-dispatch-store.test.js tests/unit/gui-dispatch-format.test.js
npm run lint
npm run build --prefix gui
```

Ожидание: PASS, lint 0 errors (warnings = baseline), build PASS.

## 9. Acceptance criteria

1. Self видит только свои гранты/heartbeat; чужих — ноль (negative-тест).
2. Admin видит liveness всех раннеров; non-admin — 403.
3. Drawer показывает hold-countdown для активного гранта, деградирует без него.
4. Тесты §8 PASS, lint/build PASS, redraw PASS со скриншотами.
5. Схема/механика арбитра/рантайм не тронуты (diff: arbiter-ридеры, 2 endpoint,
   store, view, i18n, тесты, доки).

## 10. Risks and stop conditions

- `holdUntil` в прошлом при state active (reclaim ещё не пробежал) — UI
  показывает `hold passed`, не скрывает; это честнее авто-выводов.
- Часы CP vs клиента: countdown считается от серверного ISO против локального
  now — рассинхрон >5с фиксировать в evidence, не чинить NTP в этом срезе.
- Heartbeat stale при живом рантайме (сеть/loop lag) — warning, не FAIL.
- Стоп: потребность в схеме/миграции или runtime-протоколе — scope-решение.

## 11. Documentation requirements

`docs/API.md` (endpoint, DTO, ошибки, scope self/admin), `docs/DATABASE.md`
(какие таблицы читаются, индексы), `CHANGELOG.md` Unreleased. Capacity SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence. Механика не тронута; только чтение + отображение.

## 13. Follow-ups (не входят)

Ручной revoke грантов; смена hold-длительностей из UI; WS-push; cron UI;
валидация `projectName`; CP-образ дефолт.

## 14. Persistent Goal

Довести WMM-20261009-02 до green: ридеры + 2 endpoint + store + 3 UI-индикатора
с доказательствами (CP-тесты изоляции, store-контракт, матрица countdown,
lint, build, живой redraw со скриншотами). После любого failure — следующий
конкретный безопасный шаг, не статус-отчёт. Стоп только при потребности в
схеме/миграции, runtime-протоколе или требующем решения расширении scope.

## 15. Evidence (developer, 2026-10-09, final SHA `860c41f`)

Acceptance §9 — по пунктам:

1. ✅ Self-изоляция: CP-тест «self sees only own» — alice видит 1 свой грант
   (`profileId` из join), heartbeat `running/alive`, slots `{used:2,max:N}`,
   `paused` bool, лимиты 1/1; чужих (`bob/prof-B`) — ноль; скан без
   секретов/путей/портов. Без heartbeat — `null`; без сессии — 401.
2. ✅ Admin: `GET /operator/dispatch` отдаёт `runners[]` (alice waiting/alive/
   activeGrants 1, bob idle); non-admin — 403. Live: `dev-admin running
   <ts> 1` в таблице.
3. ✅ Drawer hold: live `Grant: 64ba1554… · … · Hold: 13:20 (800s)` при
   `Granted`-бейдже (скриншот); без гранта — прежний текст (деградация);
   cancel виден только на pending-строке (granted без кнопки — проверено).
4. ✅ Ридеры 3/3, CP-endpoint 4/4, store 3/3, матрица countdown в составе 7/7
   status-теста; focused 17/17 GUI; full unit **1137 passed** + 5 предсущих
   win-path (arbiter-флейки в полном прогоне — load-gate при loadavg 11/8);
   lint **0 errors** (78 = baseline); build PASS; redraw: pending 3/3,
   hold 5/5, alive-strip PASS, admin PASS, ноль console/page errors.
   Артефакты: `.smoke-reports/dispatch-02-{table,before,hold,admin,strip-alive}.png`
   + `dispatch-redraw-*.log`.
5. ✅ Схема/механика/рантайм не тронуты: diff — 3 ридера + 2 endpoint/hunk,
   store×2, view×2, i18n×3, 4 теста, API/DATABASE/CHANGELOG.

По пути (все в evidence, поле чистое):

- Починены по ходу 2 тест-бага (mount-префикс `/api/v1` в регистрации роута —
  ловится 404; жадный `:[0-9]{4,5}`-regex против легитимных `5000/900`) и
  3 стенд-грабли (vite https+IPv6 → `WEBMM_DEV_HTTPS=false --host 127.0.0.1`;
  throwaway-CP не проходит singleton-check → штатный `webmm-dev.sh up`;
  двойной curl `-o` в моих скриптах).
- **Продуктовый gap (не входит, HIGH): v1 dispatch loop мёртв** —
  `createRuntimeScheduler().start()` никто не вызывает (стартует только legacy
  `src/scheduler/index.js`): heartbeat всегда null, offer/grant/adapt не
  происходят, scheduled automation молча не диспатчится. Живой грант для
  redraw получен impersonation-скриптом через НАСТОЯЩИЙ internal-канал
  (HMAC настоящим модулем, heartbeat 200 → offer 201 → arbiter выдал грант →
  poll/release; holdUntil/слоты/heartbeat — всё настоящее); runtime-строка
  occurrences помечена тем же grantId одним UPDATE через схему (loop мёртв);
  в evidence это размечено. Wiring loop — отдельная задача с решением владельца.
- Live `offered`-заморозка невозможна: `scheduledLimit: 0` корректно отвергнут
  (`INVALID_RUN_LIMIT`); тик ~15с — честная граница.
- Уборка: грант released (200), schedule/profile удалены, `down` + rm
  runtime/net, порты свободны; остался пустой root-owned `/tmp/webmm-grant-YtQ28b`
  (безвреден, под tmp-cleaner).
