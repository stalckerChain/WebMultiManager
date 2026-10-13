# TASK — WMM-20261013-02: Фоновая проверка прокси при распределении (порт MM P-1, всё с GUI)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-13 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон §9 + diff-review; ToDo P-1 закрыть при коммите) |
| Baseline | `503fd4f` on main (WMM-20261013-01 COMPLETED) |
| Scope | Runtime фоновая операция preview-check (202 + poll + stop) + синхронный apply + проброс CP `/api/v1` + `proxy_check_parallel` в runtime settings + GUI модалка прогресса. Без single-check, без timezone в preview, без смены axios-таймаута |
| Architecture | Пула и операции в wmm нет — это возврат фичи, не фикс: воркер-пул без новых зависимостей, in-memory реестр операций (прецедент `setupReservations`), gateway строго allowlist-операциями, GUI polling 1.5с поверх существующих i18n-ключей |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

MM P-1 (порт ТЗ-2, релиз MM v1.7.1, зафиксировано в `ToDo.md:13-17`): `POST /api/proxies/distribute/preview` был синхронным и последовательным (rotate 10с + sleep 3с + check до 20с + timezone 5с на прокси) — клиент рвал запрос через 30с уже при 50–200 прокси. Решение MM: фоновая операция `POST → 202 {id}` + polling `GET /:id` ~1.5с + `POST /:id/stop`, пул шириной `proxy_check_parallel` (1..10, дефолт 5), бюджет `ceil(N×10с/parallel)+60с` с `truncated:true`, повторный старт → `409 ALREADY_RUNNING + operation_id`, credentials ни в ответах, ни в логах.

Состояние wmm (проверено grep/read 2026-10-13): медленного живого preview **нет** — legacy `src/api/proxies.js:57-135` (последовательный цикл, до ~38с/прокси) отключён от production (`src/core/app.js:9-13` монтирует `proxies-runtime` CRUD-only); тесты фиксируют 404 distribute-путей (`tests/unit/proxies-runtime.test.js:139-143`, `tests/integration/api-real.test.js:473`); GUI-кнопок нет, только i18n-остатки (`distribute*` в `ru/en/zh.json`); GUI axios-таймаут 30с (`gui/src/renderer/api/client.js:21`) — та же стена, что в MM. Примитивы с таймаутами и rotation-SSRF-guard уже есть (`src/proxy/index.js`: check 10с, rotate 10с, timezone 5с; reject private-URL/протокола/редиректов/10МБ).

Согласованные решения пользователя 2026-10-13: срез целиком с GUI; персист `is_active/last_ip` + пропуск timezone (как MM); apply внутри среза; пул/бюджет как в MM.

Цель: 200 прокси без клиентского таймаута — старт за миллисекунды (202), прогресс polling-ом, стоп и apply из GUI.

## 2. Scope

In scope:

- Runtime: новый `src/services/proxy-distribute.js` (реестр операций + воркер-пул, инжектируемый checker-seam) и новый роутер `src/api/distribute.js`, монтируемый в `src/core/app.js` на `/api/internal/distribute` (Bearer глобальный, как у всего internal).
- 5 runtime-операций: `POST /preview` (старт → 202), `GET /preview/active`, `GET /preview/:operationId` (poll), `POST /preview/:operationId/stop`, `POST /apply` (синхронный, логика legacy без сети).
- `proxy_check_parallel` (1..10, дефолт 5) в runtime `GET/PUT /api/settings/automation` (оба нейминга, как лимиты); чтение — на старте операции («parallel из настроек со следующего preview»).
- CP `/api/v1`: 5 зеркальных эндпоинтов `POST /proxies/distribute/preview`, `GET /proxies/distribute/preview/active`, `GET /proxies/distribute/preview/:id`, `POST /proxies/distribute/preview/:id/stop`, `POST /proxies/distribute` (сессия; CSRF на POST; строгая zod-валидация; allowlist-сериализатор; audit) + `requestDistributeRuntime` и `RUNTIME_DISTRIBUTE_OPS` в gateway + маппинг новых кодов в `sendProxyError` + расширение error-contract теста.
- GUI: кнопка «Распределить» (режимы used/all) в `Proxies.vue`, модалка прогресса (poll 1.5с, счётчики, стоп, truncated-нотис, resume при mount через active), confirm apply (существующие i18n-ключи), store-акции, новые i18n-ключи ru/en/zh, правка `gui-proxies-store.test.js:79` и `gui-fixed-table-layout.test.js:85-92` (сейчас фиксируют отсутствие distribute).
- SSRF/outbound-политика разделом (§6) + негативные тесты; доки `docs/API.md`+`.en`+`.zh`, `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Single-check `/:id/check`, timezone-операции, import/rotation UI — отдельные SSRF-срезы; сюда входит только то, что нужно preview/apply (check-примитив переиспользуется, новых одиночных эндпоинтов нет).
- Смена axios-таймаута 30с — запрещена: фоновая операция и есть фикс; таймаут остаётся как страховка.
- CP settings-поверхность (`/api/v1/settings/...`) — её нет в продукте; parallel правится через runtime settings API оператора, GUI показывает effective `parallel` read-only из операции.
- Удаление legacy `src/api/proxies.js` — файл остаётся (его покрывает `proxy-distribution.test.js`); legacy `/api/proxies/distribute/*` пути остаются 404.
- `docs/DATABASE.md` — без изменений: схема не меняется (реестр in-memory), миграций нет.
- Смена error-envelope (TS §18.1) и интерсептор `details` (проблема P-3): 409 несёт `operation_id` топ-полем (§4), details не используются.

## 3. Confirmed current state

- `src/api/proxies.js:8-26` — `performProxyCheck` (rotate + 3с sleep + check); `:57-93` — последовательный preview-цикл с персистом (`persistProxyCheckResult`, timezone внутри); `:95-135` — синхронный apply (subset-валидация, non-empty, random-no-repeat cycle, `updateProxyAssignments`).
- `src/api/validate.js` — `distributePreviewSchema` (`mode: used|all`), `distributeSchema` (`mode` + `working_proxy_ids: positive int[]`) — переиспользовать в runtime-роутере как есть.
- `src/db/queries.js` — `createProxyQueries`: `getUsedIds/getAll/getById/updateLastIp/updateActive/updateLocation`, `createProfileQueries.updateProxyAssignments` — переиспользовать (проверить имена геттеров при реализации по файлу, а не по памяти).
- `src/api/internal.js:15` — прецедент in-memory реестра операций (`setupReservations` Map); `src/api/errors.js` — `ApiError` + хелперы, runtime-ответ `{error, code}`.
- `src/api/settings.js:40-91` — прецедент лимитов (`global_parallel_limit`/`parallel_limit`, оба нейминга, clamp 1..20, GET возвращает оба) — новый ключ той же формой, clamp 1..10, дефолт 5.
- `src/core/app.js:28` — `express.json 1mb`; `:30-37` — apiLimiter 500/мин (poll 1.5с проходит с запасом).
- Gateway: `RUNTIME_PROFILE_OPS`/`isAllowedRuntimePath/isAllowedRuntimeMethod` (`runtime-gateway.js:44-62,199-249`), `requestSchedulerRuntime` (`:524-591`) — образец новой `requestDistributeRuntime` с `:operationId`-подстановкой; `normalizeUpstreamResult` пропускает 2xx включая 202 (`:890-919`).
- CP: `sendProxyError` (`routes.js:757-788`) — маппинг по `upstreamStatus/upstreamCode`, неизвестное → 503; `proxyValidation` (zod, строгие схемы, `parseProxyIdOrThrow` — образец для `parseDistributeModeOrThrow/parseOperationIdOrThrow`); `requireSession/requireCsrf` на мутациях; `audit()` на действиях.
- GUI: `stores/proxies.js` (pinia + `client`, только v1); `Proxies.vue` (Ant Design, `ProxyModal`/`ConfirmDeleteModal` — образец модалок); `client.js:37-60` — **интерсептор отбрасывает `details`** (поэтому §4 везёт `operation_id` топ-полем + `active`-эндпоинт вместо чтения details); i18n `distribute*` ключи живы в трёх языках.
- Тесты-пины отсутствия: `proxies-runtime.test.js:139-143`, `api-real.test.js:473`, `gui-proxies-store.test.js:79`, `gui-fixed-table-layout.test.js:85-92`, `proxy.test.js` (примитивы с моками сокетов — образец стаббинга сети).

## 4. Required design

```text
RUNTIME (/api/internal/distribute, Bearer):
POST /preview {mode: used|all, operation_id?: UUID}
  -> snapshot: sourceIds(mode), profiles_count; parallel = settings@start
  -> active non-terminal exists -> 409 {error,code:'ALREADY_RUNNING',operation_id} (топ-поле!)
  -> else create {id: client-or-random UUID, deadline: now+ceil(N*10s/parallel)+60s}
  -> 202 {operation_id, mode, profiles_count, proxy_count, parallel, state:'running'}
GET /preview/active -> 200 op | 404 NO_DATA
GET /preview/:id -> 200 {operation_id,mode,state,checked_count,working_count,
  failed_count,profiles_count,parallel,truncated,updated_at[,working_proxy_ids]} | 404
  (working_proxy_ids — ТОЛЬКО в terminal states; никаких proxy-строк/credentials)
POST /preview/:id/stop -> 200 terminal snapshot (идемпотентно; unknown -> 404)
POST /apply {mode, working_proxy_ids} -> subset+non-empty валидация (legacy) -> 200 {assigned_profiles, used_proxies}

Per-proxy step (worker): rotation_url? rotate(<=10s)+sleep 3s : skip;
  check(<=10s http + fallback <=10s, timezone НЕ вызывается);
  persist is_active/last_ip (+type fix-up как legacy); ok->working else failed.
  checked_count == working+failed всегда. stop/deadline -> новых не брать;
  in-flight добегает (ограничен таймаутами). Финал: completed | completed+truncated | stopped.
  Логи: {operationId, mode, counts} — ни credentials, ни proxy-строк.

CP (/api/v1, session; CSRF на POST):
POST /proxies/distribute/preview {mode} -> 202 passthrough (+audit)
GET /proxies/distribute/preview/active -> 200 | 404 DISTRIBUTE_NOT_FOUND
GET /proxies/distribute/preview/:id (UUID) -> 200 | 404 DISTRIBUTE_NOT_FOUND
POST /proxies/distribute/preview/:id/stop -> 200 | 404
POST /proxies/distribute {mode, working_proxy_ids<=10000} -> 200 | 400 INVALID_PROXY_INPUT
409 upstream ALREADY_RUNNING -> 409 {error:{code:'DISTRIBUTE_ALREADY_RUNNING',...}, operation_id} (топ-поле! GUI аттачится через active, details не читает)
Schemas: mode enum used|all strict; operationId UUID; apply-body byte-limit 64КБ.

GUI (Proxies.vue + stores/proxies.js):
Кнопка distribute (used/all) -> startPreview -> модалка прогресса (poll 1.5с;
  checked/working/failed; Stop; truncated-нотис; 404 при poll -> закрыть + distributePreviewError) ->
  terminal -> confirm apply (существующие ключи) -> applyDistribute -> success + fetchAll.
409 при старте -> getActivePreview -> resume модалки. При mount -> active? показать resume-кнопку.
Settings.vue НЕ трогать (parallel read-only из операции).
```

Checker-seam (обязательно для тестов): движок принимает `checkFn` (дефолт — production `performProxyCheck`-эквивалент на примитивах `src/proxy/index.js`); тесты гоняют только стабы, живых вызовов `api.ipify.org` в тестах нет. Реестр in-memory: рестарт теряет операцию → poll 404 → GUI закрывает модалку (документировано, как reconcile-потеря).

## 5. Requirements

Функциональные:

1. Старт 200 прокси отвечает 202 за миллисекунды (никаких сетевых ожиданий в хендлере).
2. Poll показывает монотонные счётчики; инвариант `checked == working + failed` на каждом опросе.
3. Медленный прокси (таймаут) → `failed`, операция завершается, счётчики сходятся.
4. `parallel` effective равен настройке на момент старта; смена настройки mid-run не влияет на запущенную операцию, применяется со следующего preview.
5. Повторный старт при активной → 409 + `operation_id` (топ-поле, CP и runtime); attach через `active` даёт ту же операцию.
6. Stop: новых взятий нет (доказать: stopped-операция при живых стабах — взятые после stop отсутствуют), частичный результат appliable (working ids термального stopped).
7. Дедлайн: при исчерпании — `completed + truncated:true` с частичным списком; необработанные остаются failed==0 и checked<proxy_count.
8. Apply: subset-валидация (чужой id → 400), пустой список → 400, назначение покрывает все профили циклически без повторов внутри цикла (legacy-алгоритм).
9. Ни один ответ/лог не содержит credentials, proxy-строк, `username/password/rotation_url` (ids/счётчики только).
10. GUI: полный цикл старт→прогресс→стоп/завершение→apply→toast→refresh (component/store-тесты + build PASS).

Нефункциональные:

- Без новых npm-зависимостей (пул — ~30 строк своего кода; UUID — `crypto.randomUUID`, как `internal.js:10`).
- Миграций БД нет; better-sqlite3 sync-записи из воркеров сериализуются event loop (проверить тестом параллельности).
- Poll-нагрузка: 1.5с/клиент под лимитом 500/мин с запасом 10×.

## 6. API/DB/security contracts

API — §4 (runtime коды: `ALREADY_RUNNING` 409, `NO_DATA` 404, `NOT_FOUND` 404 unknown id, `BAD_REQUEST` 400; CP коды: `DISTRIBUTE_ALREADY_RUNNING` 409 + топ-`operation_id`, `DISTRIBUTE_NOT_FOUND` 404, `INVALID_PROXY_INPUT` 400, остальное — существующий fallback).

DB: изменений нет. Персист preview: `is_active/last_ip` (+`type` fix-up как legacy, `location` НЕ пишется в preview).

Security — SSRF/outbound threat model среза (требование TS §11.1, закрыть здесь для preview/apply пути):

- Угрозы: (а) rotation_url на internal-адреса/перегруженный ответ; (б) check как SSRF-оружие; (в) утечка credentials в ответы/логи; (г) DoS пулом/размером.
- Решения: (а) существующий guard `rotateProxy` (протокол http(s), reject private-hostname на каждом редиректе, ≤5 редиректов, 10МБ cap, 10с) + негативные тесты; (б) check ходит только через пользовательский прокси к фиксированному `api.ipify.org` (цель не из input), `getTimezoneByIp` в preview не вызывается; (в) allowlist-сериализаторы обоих слоёв (ids/счётчики; grep-регресс); (г) пул ≤10, бюджет-дедлайн, body-лимиты (64КБ), rate-limit существует.
- Ослаблений auth/TLS/network binding нет; дочерним процессам ничего не выдаётся (пул in-process).

## 7. Implementation plan

1. [x] **Engine**: `src/services/proxy-distribute.js` — реестр (Map, single-flight), `start({mode, operationId?, checkFn?})`, `get/getActive/stop`, воркер-пул, дедлайн, персист через `createProxyQueries`, логи без секретов. Чистая transaction-логика apply — рядом (`applyDistribution`, порт legacy-цикла).
2. [x] **Runtime routes**: `src/api/distribute.js` (5 операций §4, `validate()` со схемами из `validate.js`, `asyncHandler`/`ApiError`), mount в `src/core/app.js` (`/api/internal/distribute`); settings GET/PUT `proxy_check_parallel` в `src/api/settings.js` (оба нейминга, clamp, дефолт в GET).
3. [x] **Gateway**: `RUNTIME_DISTRIBUTE_OPS` + `requestDistributeRuntime` (+UUID-валидация, allowlist-пути/методы) в `src/control-plane/runtime-gateway.js`.
4. [x] **CP routes**: 5 эндпоинтов + `src/control-plane/distribute-serializers.js` (allowlist) + ветки `sendDistributeError` (409 с топ-`operation_id`, 404) + audit + расширение `control-plane-error-contract.test.js`.
5. [x] **GUI**: store-акции, кнопка + модалка прогресса + confirm apply в `Proxies.vue`, i18n-ключи ru/en/zh, правка `gui-proxies-store.test.js:79` и `gui-fixed-table-layout.test.js:85-92`, новые component/store-тесты.
6. [x] **Tests backend**: engine-юнит со стаб-чекером (ширина пула ≤ parallel под замером concurrency, счётчики, stop, truncated, 409-матрица, apply-валидация); router-интеграция со стабом; CP-интеграция через `requestFn`-стаб (202 passthrough, 409/404 маппинг, CSRF); SSRF-негативы (private rotation URL, oversize, timeout→failed). Живой сети в тестах нет.
7. [x] **Docs**: `docs/API.md`+`.en`+`.zh` (операции, коды, бюджет, SSRF-политика, «single-check вне скоупа»), `CHANGELOG.md` (Unreleased + rollback «операции in-memory, отката данных нет; персист is_active/last_ip правится обычными средствами»).

## 8. Migration and rollback

Миграций нет. Rollback кода — полное удаление поверхности (реестр in-memory, следов в БД кроме `is_active/last_ip/location`-метаданных, которые продукт пишет и сегодня через browser Start). `system_config.proxy_check_parallel` после отката игнорируется старым кодом (безвреден). Backup-гейт не требуется (не деструктивно).

## 9. Verification

```bash
npx vitest run tests/unit/proxy-distribute.test.js tests/unit/proxies-runtime.test.js tests/unit/proxy-distribution.test.js
npx vitest run tests/integration/control-plane-proxy-api.test.js tests/integration/control-plane-error-contract.test.js
npm run lint
npm --prefix gui run build
```

### Фактические результаты (2026-10-13, Linux, node 26)

Round 1:

- `npx vitest run tests/unit/proxy-distribute.test.js tests/unit/proxies-runtime.test.js tests/unit/proxy-distribution.test.js` → 3 files, **52 passed** (новый engine/router: 23).
- `npx vitest run tests/unit/control-plane-distribute-gateway.test.js tests/integration/control-plane-distribute.test.js` → 2 files, **17 passed** (gateway allowlist 9 + CP 8).
- `npx vitest run tests/integration/control-plane-proxy-api.test.js tests/integration/control-plane-error-contract.test.js tests/integration/control-plane-distribute.test.js` → 3 files, **29 passed** (error-contract расширен блоком distribute-кодов: +4).
- `npx vitest run tests/unit/gui-proxies-store.test.js tests/unit/gui-fixed-table-layout.test.js tests/unit/settings-automation.test.js` → 3 files, **43 passed** (store-акции +5, пины отсутствия переписаны).
- `npm run lint` → **0 errors, 43 warnings** — идентично baseline (`git stash`: те же 43 warnings).
- `npm --prefix gui run build` → **PASS** (vite build, 3378 modules).
- `npm test` (полный suite): 28 failed | 1401 passed | 11 skipped. Baseline через `git stash` (дважды, файловый diff `FAIL`): те же pre-existing падения — profile-path (5), control-plane-profiles (4), control-plane-automation-v1 (6), error-contract map-spot-check (4), scheduler-arbiter (9), profile-launch (1). **Новых падений — ноль**; distribute-тесты на stash-прогоне падали артефактно (untracked не stash-ится), после `stash pop` — все зелёные.
- Grep-регресс §10 п.4: `username|password|rotation` отсутствуют в `src/control-plane/distribute-serializers.js`, `src/api/distribute.js`; `api.ipify.org` не вызывается ни одним тестом среза (grep по новым тест-файлам пуст).

Round 2 (ревью-правки A–G, 2026-10-13):

- A: `operation_id: z.string().uuid().optional()` в `distributePreviewSchema` (`src/api/validate.js`) — zod strips unknown keys, клиентский идемпотентный старт теперь работает через HTTP. Тесты: `POST /preview` с `operation_id` → 202 с тем же id + poll; невалидный → 400.
- B: `@click` перенесён с `a-dropdown` на `a-menu` в `Proxies.vue` — режим 'all' достижим (ant-design-vue v4 отдаёт клики меню через a-menu). Тест: контракт `gui-proxies-distribute.test.js` (5 кейсов: @click на a-menu, нормализация key, resume, Add рядом, контракт модалки).
- C: кнопка «Добавить» теперь при любом размере каталога (`v-if canDistribute` + `v-else`); layout-тест: `showAddModal ≥ 2`.
- D: `serializeApplyResult` fail-closed (`!src → null`) + `!dto`-guard в apply-роуте CP → битый upstream = 503, не «успех с нулями». Тест: `body: 'garbage'` → 503.
- E: 409-эхо валидирует UUID (`isOperationUuid` в distribute-validation, единый источник) — невалидное поле дропается. Тест: `operation_id: 'not-a-uuid'` → поле отсутствует.
- F: флейк не воспроизвёлся за 28 прогонов связки из 4 файлов (8 + 10 + 10, 59/59 каждый). Превентивный харденинг по прецеденту scheduler-arbiter: событийные барьеры вместо фиксированных снов (stop-тест: `taken===2`; concurrency-тест: барьер 3 воркеров, `max===3` детерминированно; truncated-тест: часы двигаются внутри checkFn, реальных снов нет).
- G: resume при mount оставлен под `appStore.initialized` — воркер ниже сам фетчит каталог; дублировать проверку active в двух местах дороже, чем одна строка условий (одна активная операция на runtime, повторный `getActivePreview` при mount без initialized дал бы гонку с первичным fetchAll).

Итоговые §9-гейты round 2 (все перепрогнаны):

- `npx vitest run tests/unit/proxy-distribute.test.js tests/unit/proxies-runtime.test.js tests/unit/proxy-distribution.test.js` → **54 passed**.
- `npx vitest run tests/integration/control-plane-proxy-api.test.js tests/integration/control-plane-error-contract.test.js tests/integration/control-plane-distribute.test.js` → **31 passed**.
- `npx vitest run tests/unit/gui-proxies-store.test.js tests/unit/gui-fixed-table-layout.test.js tests/unit/gui-proxies-distribute.test.js tests/unit/settings-automation.test.js` → **48 passed**.
- `npm run lint` → **0 errors, 43 warnings** (baseline).
- `npm --prefix gui run build` → **PASS**.

### Re-proof архитектора (2026-10-13, собственный прогон + diff-review)

- 7 файлов одним прогоном (engine + proxies-runtime + proxy-distribution + gateway + CP distribute/error-contract/proxy-api) — **94/94**.
- `npm run lint` — **0 errors / 43 warnings**; `gui build` — **PASS** (11.23с).
- Правки A–E проверены в diff (validate-схема, `@click` на `a-menu`, Add всегда рядом, fail-closed apply, UUID-валидация 409-эха); G — решение разработчика принято (без гонки с fetchAll).
- F: мой ранний сингл (2 failed, имён нет) после харденинга не воспроизводится; итого ≥36 стабильных прогонов связки (мои + разработчика) — закрыт.
- Grep-регресс §10 п.4 сошёлся с отчётом (секреты только внутри production checkFn-вызова примитива, responses/logs чистые; живой сети в новых тестах нет).

GUI unit-тесты новых экшенов/модалки — командой из `gui/package.json` (проверить `scripts` перед запуском, выполнять только существующие команды). Docker smoke — опционально, не блокер (живых 200 прокси в CI нет; live-доказательство — за владельцем отдельным прогоном). Pre-existing падения (profile-path 5 и др. из ToDo) — сверять с baseline через `git stash`, новых падений ноль.

## 10. Acceptance criteria

1. §5 пп.1–10 — каждый покрыт тестом §7 п.6/п.5, все зелёные.
2. Пины отсутствия legacy-путей (`proxies-runtime` 404, `api-real` 404) — зелёные без правок (новые роуты на других путях).
3. `npm run lint` — 0 errors; `gui build` — PASS.
4. Grep-регресс лично: credentials/`rotation_url` отсутствуют в ответах/логах distribute-путей обоих слоёв; `api.ipify.org` не вызывается ни одним тестом (grep моков).
5. Документация §7 п.7 присутствует; ToDo P-1 остаётся кандидатом до приёмки (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование одиночного check-endpoint/import/rotation UI в этом срезе — стоп, отдельные SSRF-срезы.
- Требование CP settings-поверхности или смены axios-таймаута — стоп (решено §2).
- Требование удалить legacy `src/api/proxies.js` — стоп (покрыт тестами, удаление отдельной задачей).
- Живой читатель `proxy_check_parallel` вне settings/distribute или второй writer `is_active` с конфликтной семантикой — пересмотреть scope.
- Реестр в памяти при multi-worker будущем — зафиксировано ограничение (один writer, TS §20.1); не чинить здесь.
- Стоп: WebSocket-push прогресса вместо polling (polling — контракт MM и проще; push — отдельный срез).

## 12. Documentation requirements

`docs/API.md`+`.en`+`.zh` (5+5 операций обоих слоёв, коды, бюджет/пул, SSRF-политика, отклонения от MM если будут); `CHANGELOG.md` Unreleased (+rollback-строка §7 п.7). `DATABASE.md` не трогать (схема неизменна). Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence (команды §9 + вывод). Живой цикл доказан моками предельных случаев (200 фейковых прокси со стаб-чекером: старт 202 immediate, счётчики сошлись, stop/truncated отработали). CP не отдаёт ничего, кроме allowlist-полей (доказано сериализатором + тестами). GUI-цикл кликабелен (build + тесты).

## 14. Follow-ups (не входят)

- Single-check `/:id/check` и timezone-операции отдельными SSRF-срезами.
- WS-push прогресса вместо polling.
- Удаление legacy `src/api/proxies.js` + orphan i18n-ключей, не вошедших в новый UI.
- Расписание фоновых проверок (только ручной запуск в этом срезе).

## 15. Persistent Goal

Довести WMM-20261013-02 до green: bg-preview + apply + CP v1 + settings-ключ + GUI-цикл, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261013-02 (TASK.md) до green: runtime bg-op preview + apply, CP v1 gateway, proxy_check_parallel, GUI-цикл с модалкой. Evidence: команды §9 зелёные (§10 пп.1-3), grep-регресс §10 п.4, доки §7 п.7. Границы §2/§11 нерушимы (без single-check/timezone-операций, без смены таймаута, без CP-settings, legacy-файл жив). Живой сети в тестах нет (только стаб-checker). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
