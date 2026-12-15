# TASK — WMM-20261216-01: «Metrics MVP» — системный статус/метрики по TS §23.3

| Field | Value |
|---|---|
| Status | **DONE — реализовано 2026-12-16, все гейты §9 закрыты (vitest ×3 = 166 файлов/1951 тестов 0 FAIL, последний прогон после всех правок; lint 0 errors/43 warnings = baseline; build PASS; smoke ×2 PASS; E2E на стенде: 200 + sqlite-сверка 15/12/1/4613/running=1, негативы 401/403/400, AC3 при убитом runtime → 200 `runtime:null`+`degraded:true`; GUI-E2E CDP 16/16, `/tmp/opencode/gui-e2e-system-status-report.json` + скриншот); доки API.md(+en/zh), TS.md §23.3/§25.9, CHANGELOG, ToDo обновлены; коммит/пуш — по указанию владельца** |
| Baseline | `8c52fe5` on main (WMM-20261215-01 COMPLETED) + незакоммиченные правки ToDo/TS (defer rotation) — рекомендуется закоммитить их отдельно до старта |
| Scope | Runtime `GET /api/internal/system/stats` + CP `GET /api/v1/system/status` (агрегация CP+runtime) + миграция `running_at` + счётчик крашей + GUI-блок System (опц.) + тесты/доки/E2E |

## 1. Context

`TS.md §23.3` (Metrics MVP) требует минимум: active/starting/failed browser
instances; active manual/automation leases; queued/running/completed/failed
tasks; scheduler lag; browser start duration; task duration; process/container
CPU и memory; disk usage data/logs; runtime crash count; stream connections.
Backend MAY отложен, но обязательны **health state и структурированные
measurements, пригодные для диагностики** (TS.md:1216).

Фактическое состояние (проверено кодом, исследование 2026-12-16):

- **Metrics endpoint нет вообще**: grep `metrics|/metrics|prometheus` по `src/` —
  только комментарий в `scheduler-arbiter.js:51`.
- **Health уже есть и не трогаем**: runtime — `GET /health|/health/live|/health/ready`
  (`src/core/app.js:61–87`); CP — те же три (`scripts/webmm-control-plane.js:176–191`);
  CP→runtime health — gateway `fetchRuntimeHealth` (`runtime-gateway.js:470`),
  контракт жёстко требует ровно `{status:'ok'}` → **расширять /health нельзя**,
  нужен отдельный op.
- **Источники данных по §23.3** (готовность):
  1. instances — `browser_instances.state` (`db/schema.js:20–33`), COUNT-агрегата
     нет; **внимание: терминальные строки прюнятся** (20/профиль,
     `db/browser-instances.js:23,232–248`) → счётчик failed «текущий срез»;
  2. leases — `profile_leases.owner_type × state` (`schema.js:35–46`), COUNT нет;
  3. tasks/runs — статусы в `schema.js:60,73`, per-run агрегаты есть
     (`db/automation-v1.js:90–95,170–190`), глобального GROUP BY нет;
  4. scheduler lag — **полей нет**: runtime-тик 15с
     (`scheduler-v1-integration.js:427–437`), CP-arbiter 5с
     (`scheduler-arbiter.js:23,535–568`), heartbeat есть
     (`cp_runner_heartbeat.updated_at`, liveness 90с), `planned_start_at`
     у occurrences (`scheduler-v1.js:86–94`);
  5. browser start duration — durable-момента «стал running» **нет**:
     `started_at` пишется при acquire (`browser-instances.js:131–136`),
     `markRunning` перезаписывает `updated_at` (`:151–163`); elapsedMs есть
     только в логах (`local-xvfb-runtime.js:357–360,1010–1041`);
  6. task duration — данные готовы: `started_at/completed_at`
     (`schema.js:78–79`), агрегата нет;
  7. CPU/mem — только load-gate у CP (`scheduler-arbiter.js:33–55`,
     `os.loadavg/freemem/totalmem`), числовых снимков нет;
  8. disk — `dirSizeBytes` только для run-логов (`logger/index.js:131–144`),
     statSync пофайлово в backup; total/free не читаются (`fs.statfs` в Node —
     доступен, проверено);
  9. runtime crash count — **нет**: `cp_runtime_registry` хранит текущее
     состояние + `last_error_code` (`control-plane/db.js:59–68`),
     `generation` — idempotency-версия, не счётчик;
  10. stream connections — **готово, не экспонировано**:
      CP `streamRegistry.activeCount()` (`stream-gateway.js:181–185`,
      объект в области видимости `webmm-control-plane.js:171`),
      runtime bridge `activeCount()` (`api/stream-bridge.js:458`).
- **Gateway-op для runtime-статистики нет**: `/health` живёт вне op-карт
  (`RUNTIME_GATEWAY_PATH`, `runtime-gateway.js:28`); op-карты — литеральные
  allowlists (`:59–172`), «triple allowlist, pinned by tests at every layer»
  (`:1151–1152`). Нужен новый op с тестами-пинами на всех слоях.
- **GUI**: отдельного health-виджета нет; `Settings.vue` — port/theme/language/
  backups; частичные статусы — dispatch-полоска (`Schedules.vue:244–257`) и
  runners-таблица (`AdminUsers.vue:78–97`); `GET /api/v1/runtime/health` GUI
  не вызывается вообще. TS §25.9 (System: health summary, resource warning,
  version info) — не закрыт.
- **Auth-паттерн admin-only**: инлайн `req.cpUser.role !== 'admin'` → 403
  (`routes.js:2454` и др.); audit-хелпер `audit(event, {userId, correlation,
  result, gateway})` (`routes.js:127`).

## 2. Scope

In scope:
- runtime-адаптер `GET /api/internal/system/stats` (Bearer, внутренний
  контракт) + новые gateway-op `systemStats` в allowlist CP→runtime;
- CP-роут `GET /api/v1/system/status` — агрегация CP-локальных +
  runtime-метрик, allowlist-сериализатор;
- additive-миграция `browser_instances.running_at` + KV-ключ
  `scheduler_last_tick_at` (runtime `system_config`) + персистентный счётчик
  `runtime_crash_count` (CP `cp_system_config`);
- **решения по data-семантике** (см. §4): определение scheduler lag,
  browser start duration через `running_at`, crash count через transition
  в `failed`;
- GUI: блок System/health-summary в Settings (см. решение D2);
- тесты: CP-интеграция, сериализатор, gateway-allowlist-пин, runtime-адаптер,
  GUI-store (если GUI в scope);
- документация: `docs/API.md`(+en/zh), `TS.md` §23.3/§25.9, `CHANGELOG.md`,
  `ToDo.md`.

Out of scope:
- Prometheus/текстовый `/metrics`, scrape-конфиги, алертинг, Grafana —
  backend отложен TS-ом (§23.3), вернёмся отдельной задачей;
- container-level CPU/mem через Docker stats — provisioner умеет только
  `inspectContainer` (`provisioner/docker.js:65`), нет stats-API; process-level
  достаточно для MVP;
- персистентные агрегаты browser start/task duration (история, p95-окна) —
  только current-snapshot агрегаты по имеющимся строкам;
- WS-рассылка метрик в GUI (рефреш по кнопке/таймеру достаточно);
- изменения `/health*`-контрактов.

## 3. Ожидаемое пользовательское поведение

1. Администратор в GUI (если D2 = GUI) видит блок System: версию, health
   summary (runtime registry state, slots, heartbeat age), счётчики
   instances/leases/tasks, scheduler lag, длительности, CPU/mem, disk,
   crash count, stream connections; кнопка Refresh; при упавшем runtime —
   состояние показано как degraded, а не пустота/ошибка.
2. `GET /api/v1/system/status` (admin, сессия) возвращает единый JSON-снимок
   CP + runtime; runtime недоступен → **200 с `runtime: null` и
   `runtime_status` из registry** (метрики нужны именно когда runtime упал —
   в отличие от CRUD-роутов, где 409).
3. Оператор может снять снимок curl'ом и сверить числа с SQLite напрямую
   (E2E-проверка).
4. Прочие пользователи/аноним — 403/401, тело без данных.

## 4. Согласованное решение (гейт №1 — рекомендации архитектора, подтвердить при ОК)

- **D1. Два эндпоинта, не расширять /health.** Runtime-счётчики живут в
  runtime-БД/процессе, CP-счётчики (registry, dispatch, arbiter, CP streams) —
  в CP; единая точка — CP `GET /api/v1/system/status`, который фетчит новый
  op `systemStats` (`GET /api/internal/system/stats`, Bearer, timeout 5с,
  константа инжектируемая) и вшивает результат. Контракт `/health` не
  меняется (§21.1: health раскрывает минимум).
- **D2. GUI — включить минимальный блок** (Settings → System section или
  отдельная вкладка по паттерну dispatch-полоски): показывает снимок +
  Refresh. Альтернатива «backend-only сейчас, GUI отдельной задачей» —
  обсуждается при согласовании.
- **D3. Доступ — admin-only** (`role !== 'admin'` → 403), как у
  `operator/dispatch`: снимок раскрывает ёмкость/диски/счётчики. GET без
  CSRF; audit `system_status_read` только с userId/correlation/result.
- **D4. Scheduler lag — две числовые величины** (честно и просто):
  - CP: `heartbeat_age_ms = now − cp_runner_heartbeat.updated_at` (liveness
    90с уже зашит в arbiter);
  - runtime: `tick_age_ms = now − scheduler_last_tick_at` (KV `system_config`,
    пишется на каждом тике — 1 запись/15с) + `pending_occurrence_lag_ms =
    max(0, now − min(planned_start_at))` по non-terminal occurrences.
- **D5. Browser start duration — additive-колонка `running_at`** в
  `browser_instances` (ALTER TABLE add-column с pragma-guard, паттерн
  `schema.js:380`); пишется в `markRunning`; агрегаты `avg/max/samples` по
  строкам, где `running_at AND started_at` (прюнинг → «по живым/недавним»).
- **D6. Runtime crash count — персистентный счётчик** `runtime_crash_count`
  в CP `cp_system_config`: инкремент в `registry.setState` при переходе **в**
  `failed` из любого другого состояния (survives CP-restart). Плюс в ответе —
  текущие `runtimes.failed` (snapshot).
- **D7. Снимок — allowlist-сериализатор** чистой функцией (паттерн
  `proxy-serializers.js`): только числа/enum/ISO, **никаких путей, имён
  файлов, env, строк ошибок с путями** (§21.1/§23.2). `fs.statfs` — только
  байты total/free.

## 5. Функциональные требования

- **FR1.** Runtime `GET /api/internal/system/stats` — Bearer (глобальный
  `authMiddleware`, паттерн `api/proxy-ops.js`), без query/тела, mounted в
  `src/core/app.js` рядом с `/api/internal/*`. Ответ (ровно эти ключи,
  значения — числа либо `null`, состояния — enum из schema):
  ```
  { collected_at, browser_instances: {starting,running,stopping,stopped,failed,orphaned},
    leases: {manual:{active,acquiring,releasing,failed}, automation:{...}},
    tasks: {queued,waiting_lease,starting_browser,running,completed,cancelling,cancelled,failed,timed_out},
    runs: {queued,running,partial,cancelling,completed,cancelled,failed,timed_out},
    scheduler: {last_tick_at|null, tick_age_ms|null, pending_occurrence_lag_ms|null, active_schedules},
    durations: {browser_start_avg_ms|null, browser_start_max_ms|null, browser_start_samples,
                task_avg_ms|null, task_max_ms|null, task_samples},
    process: {load_avg_1m, free_mem_bytes, total_mem_bytes, rss_bytes, cpu_user_ms, cpu_system_ms},
    disk: {data_total_bytes, data_free_bytes, logs_total_bytes, logs_free_bytes},
    streams: {bridge_active} }
  ```
  Каждый блок собирается с try/catch независимо: сбой одного источника →
  блок `null`, не 500 (снимок должен переживать локальные сбои).
- **FR2.** CP `GET /api/v1/system/status` — `requireSession` + admin → 403,
  без query/CSRF, `profileContext` не нужен (runtime-контакт идёт через op,
  не через user-context). Ответ:
  ```
  { collected_at, version, degraded: bool,
    control_plane: { runtimes:{absent,starting,running,stopping,failed}, runtime_crash_count,
                     dispatch:{slots_used, slots_max, paused, heartbeat_age_ms|null},
                     streams:{active}, process:{...}, disk:{cp_total_bytes,cp_free_bytes} },
    runtime: <FR1-снимок> | null,
    runtime_status: <registry state enum> , runtime_error: 'RUNTIME_UNAVAILABLE'|null }
  ```
  `degraded = runtime === null || runtimes.failed > 0 || !dispatch.slots_max`.
  Upstream: timeout 5000мс (`SYSTEM_STATS_TIMEOUT_MS`, инжектируемый),
  любой сбой/малформ → `runtime: null, runtime_error:'RUNTIME_UNAVAILABLE'`
  (200, не 5xx — см. §3.2); **не** 409, в отличие от CRUD.
- **FR3.** Runtime-сбор (FR1): COUNT-запросы GROUP BY по `browser_instances`,
  `profile_leases`, `automation_run_tasks_v1`, `automation_runs_v1`
  (одним prepared-запросом на таблицу, паттерн `db/automation-v1.js:170`);
  `durations` — `AVG/MAX(running_at−started_at)` и
  `AVG/MAX(completed_at−started_at)` по терминальным строкам; scheduler — KV
  `scheduler_last_tick_at` (запись в конце успешного `tick()`,
  `scheduler-v1-integration.js`), occurrence-lag по non-terminal;
  `process` — `os.loadavg()[0]`, `os.freemem/totalmem`,
  `process.memoryUsage().rss`, `process.cpuUsage()`; `disk` — `fs.statfs`
  (fallback: при недоступности — байты `null`); `streams.bridge_active` —
  `activeCount()` (`api/stream-bridge.js:458`).
- **FR4.** CP-сбор (FR2): registry counts — `GROUP BY state` по
  `cp_runtime_registry` (`control-plane/db.js`), `runtime_crash_count` —
  чтение KV, инкремент в `registry.setState` при входе в `failed`
  (`control-plane/registry.js:54–67`, только если прошлое состояние ≠ failed);
  dispatch — существующие `countActiveGlobalGrants`/`getDispatchConfig`/
  `getHeartbeat` (`scheduler-arbiter.js:79–141`); CP streams —
  `streamRegistry.activeCount()` (объект уже в области видимости
  `webmm-control-plane.js:171` — пробросить в createControlPlaneRouter);
  CP process/disk — как FR3, диск по каталогу CP-БД.
- **FR5.** Сериализатор `serializeSystemStatus(...)` — чистая функция в
  новом `src/control-plane/system-serializers.js`; malformed upstream →
  `null` (роут маппит в `runtime:null`); отсутствующие/нечисловые значения →
  `null`, не `undefined`/NaN (JSON-stable).
- **FR6.** Миграции: (а) `browser_instances.running_at TEXT NULL` — ensure
  колонки с pragma-guard (паттерн `schema.js:380`); (б) runtime KV
  `scheduler_last_tick_at` (ленивая запись); (в) CP KV `runtime_crash_count`
  (ленивая инициализация 0, паттерн `control-plane/db.js:152–154`).
- **FR7.** GUI (если D2 подтверждён): блок в `Settings.vue` (секция System
  над backups) + store-экшен `fetchSystemStatus()` →
  `client.get('/api/v1/system/status')` + `refresh`-кнопка; i18n ×3 языка;
  `degraded` — warning-стиль (паттерн dispatch-полоски). Без авто-поллинга.
- **FR8.** Лимиты/защита: один admin-запрос = 1 CP-запрос к runtime
  (опционально внутренний rate-limit не нужен — admin-only GET);
  ответ ≤16 КиБ по построению (allowlist чисел); никаких `error.message`
  с путями в ответе.

## 6. API / DB / Security contracts

- **Новый op**: `systemStats: { method:'GET', path:'/api/internal/system/stats' }`
  в новой карте `RUNTIME_SYSTEM_OPS` (`runtime-gateway.js`), + записи в
  `isAllowedRuntimePath/Method` (или новый `isAllowedSystemPath/Method` по
  образцу cookie/distribute-слайсов, `:183–200,308–324`) — **без wildcard**.
- **Runtime route**: `src/api/system-stats.js` (router), mount
  `app.use('/api/internal/system', …)` в `src/core/app.js` (Bearer
  authMiddleware глобально, как proxy-ops).
- **CP route**: `src/control-plane/routes.js` — `GET /system/status`
  (router prefix `/api/v1`), admin-inline-403, audit `system_status_read`.
- **DB**: runtime — 1 additive-колонка (FR6а); CP — KV (FR6в); никаких
  DROP/RENAME, никаких правок существующих колонок.
- **Security**: admin-only; allowlist-сериализатор без строковых данных
  окружения; Bearer на internal-адаптере (та же модель, что check/import —
  `proxy-ops.js:6`); op-allowlist pinned tests на всех трёх слоях
  (gateway-op-карта, path, method).

## 7. Пошаговый план (файлы)

1. **Runtime-сбор**: новый `src/db/metrics-queries.js` —
   `createMetricsQueries(db)`: 4× GROUP BY counts, 2× duration-агрегата,
   occurrence-lag, active schedules (чистые, инжектируемый db для тестов).
2. **Миграция**: `src/db/schema.js` — ensure-колонка `running_at`
   (pragma table_info guard); `src/db/browser-instances.js` — `markRunning`
   пишет `running_at` (`:151–163`, UPDATE-предложение расширить).
3. **Scheduler tick KV**: `src/scheduler/scheduler-v1-integration.js` —
   в конце успешного `tick()` `setSetting('scheduler_last_tick_at', nowIso)`
   (`db/queries.js:581–583`); чтение в metrics-запросе.
4. **Runtime-адаптер**: новый `src/api/system-stats.js` — сбор FR3 с
   per-block try/catch, mount в `src/core/app.js`.
5. **Gateway op**: `src/control-plane/system-gateway.js` (fetchSystemStats,
   бюджет 5с, 16 KiB cap, Bearer `deriveRuntimeApiToken` — паттерн
   `routes.js:403–430`) + allowlist-карта и path/method-проверки в
   `runtime-gateway.js` (или реэкспорт оттуда).
6. **CP-сбор**: `control-plane/registry.js` — инкремент `runtime_crash_count`
   на входе в `failed`; `control-plane/db.js` — helpers KV; проброс
   `streamRegistry` в `createControlPlaneRouter` (`routes.js` +
   `scripts/webmm-control-plane.js:171,211`).
7. **CP-роут + сериализатор**: `src/control-plane/system-serializers.js`
   (FR5) + `GET /system/status` в `routes.js` (FR2/FR8).
8. **GUI** (если D2): `gui/src/renderer/views/Settings.vue` (секция),
   `stores/` — экшен, `i18n` en/ru/zh.
9. **Тесты** (см. §9), доки (§12), CHANGELOG/ToDo.

## 8. Migration / rollback

- Runtime: add-column `running_at` — обратима (колонка NULL-овая, старый код
  её не читает); KV-ключи — не требуют отката.
- CP: KV `runtime_crash_count` — удаление ключа обнуляет счётчик (допустимо);
  откат кода не ломает схему (нет DDL на CP).
- Rollback-порядок: revert коммита; данные (колонка/KV) безвредны, могут
  остаться.

## 9. Проверки (точные команды)

- `npx vitest run` ×2 (оба прогона — 0 FAIL);
- `npm run lint` — 0 ошибок, предупреждения = baseline (43);
- `npm run build` — обязателен, если правился GUI;
- smoke ×2: `node scripts/webmm-stand.js` happy-path (как WMM-20261215-01);
- новые тесты:
  - `tests/integration/control-plane-system-status.test.js` — admin 200
    (shape/allowlist, все ключи FR2), non-admin 403, аноним 401, query → 400,
    upstream-timeout → 200 `runtime:null` + `runtime_error`, degraded-флаги,
    audit-запись без тел;
  - `tests/unit/system-serializer.test.js` — allowlist, null-замена
    мусора, отсутствие путей/env-строк (снапшот-инварианты);
  - `tests/unit/control-plane-system-gateway.test.js` — op-пин:
    path/method-allowlist пропускает ровно `GET /api/internal/system/stats`,
    всё прочее — false (паттерн `control-plane-proxy-ops-gateway.test.js`);
  - runtime-адаптер: unit на metrics-запросы (in-memory SQLite, паттерн
    `tests/integration/database.test.js`) + e2e-проба через CP-роут;
  - GUI-store тест (если D2): паттерн `tests/unit/gui-proxy-store.test.js`;
- E2E на стенде: `curl -s -b cookies http://127.0.0.1:3101/api/v1/system/status`
  под админом → сверка чисел с `sqlite3`-запросами по тем же таблицам;
  негативы: без сессии 401, обычным юзером 403;
- GUI-E2E через CDP (если D2): скрипт `/tmp/opencode/gui-e2e.mjs` (пересоздать
  под system-status), отчёт JSON + скриншот.

## 10. Acceptance criteria

- AC1. Оба эндпоинта отвечают по контракту FR1/FR2; `/health*` не тронуты
  (существующие health-тесты зелёные).
- AC2. Все 10 пунктов §23.3 представлены в ответе (9 через runtime/CP-снимок,
  container-CPU явно out-of-scope и отражён в доках).
- AC3. Runtime упал/стартует → `GET /api/v1/system/status` = 200,
  `runtime:null`, `runtime_status` из registry, `degraded:true` (не 409/5xx).
- AC4. Gateway-allowlist: новый op работает, любой другой путь/метод —
  отклоняется; пин-тесты зелёные.
- AC5. `running_at` мигрирует без потери данных; start-duration агрегаты
  считаются; crash-count переживает рестарт CP (KV).
- AC6. Ответ не содержит путей/env/`error.message` (проверка сериализатором).
- AC7. Evidence: vitest ×2 0 FAIL; lint = baseline; build PASS (при GUI);
  оба smoke PASS; E2E на стенде; GUI-E2E (при D2) — отчёт/скриншот.

## 11. Риски и ограничения

- **Прюнинг terminal-строк** (`browser-instances.js:23`) → счётчики failed и
  start-duration — «по текущим/недавним», не cumulative-история; честно
  описать в доках (cumulative — отдельная задача).
- **`fs.statfs`** — не везде (macOS старше/Windows): fallback `null`, тест на
  оба пути.
- **Нагрузка**: COUNT по 4 таблицам + 2 агрегата на запрос — пренебрежимо
  мало на текущих объёмах; при росте — добавить кэш (out of scope).
- **KV-запись на каждом тике** (1/15с) — допустимый write-amplification для
  SQLite WAL; альтернатива in-memory с потерей при рестарте — отклонена
  (lag важен и после рестарта).
- **`heartbeat_age_ms`** — это lag CP↔runner, не «опоздание расписания»;
  обе величины (D4) дают полную картину; в доках назвать точно.
- **Admin-only** — метрики недоступны обычному юзеру (осознанно, D3).
- Docker stats out-of-scope → «container CPU/mem» §23.3 закрыт process-level;
  вернуться, если появится stats-API в provisioner.

## 12. Требования к документации

- `docs/API.md` (+en/zh): раздел «System status» — оба эндпоинта, поля,
  admin-only, degraded-семантика, явная пометка «не Prometheus; backend отложен»;
- `TS.md`: §23.3 — статус «реализовано WMM-20261216-01 (JSON snapshot;
  Prometheus отложен)»; §25.9 — частично закрыт (health summary/version,
  если D2);
- `CHANGELOG.md` (Unreleased), `ToDo.md` — пункт кандидата закрыть/перенести.

## 13. Definition of Done

- Код + тесты слоёв (runtime-адаптер, gateway-allowlist, CP-роут,
  сериализатор, миграции, GUI-store) зелёные.
- Evidence-гейты §9 выполнены и зафиксированы (команды ×2, lint baseline,
  build, smoke ×2, E2E, GUI-E2E при D2).
- Доки (API ×3, TS, CHANGELOG, ToDo) обновлены.
- Коммит/пуш — по прямому указанию пользователя (договорённость).
- Рабочее дерево чистое; runtime/gateway-контракты, не относящиеся к задаче,
  не тронуты.
