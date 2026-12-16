# Changelog — MultiManager Server

Все существенные изменения нового проекта документируются в этом файле.
История desktop MultiManager сохранена в
[legacy changelog](docs/legacy/desktop/CHANGELOG.md).

## Unreleased

### Added (WMM-20261216-02: «Log retention» — конфигурируемая очистка логов, TS §23.4)

- **Runtime** `cleanupLogs` (`src/logger/index.js`): единица удаления —
  каталог в `logs/runs/` (семантика прежнего `cleanupRunLogs`, удалён)
  и `profile_*.log`; два прохода — возрастной отсеч по
  `log_retention_days`, затем size-cap самых старых, пока сумма ≤
  `log_retention_max_bytes`; активные исключения из БД (non-terminal
  раны `queued|running|cancelling|waiting_lease|starting_browser`,
  профили `starting|running`) не удаляются ни одним проходом
  (`skipped_active`); `core.log*` и `profiles/` — не кандидаты;
  realpath-containment внутри log root + symlink → skip (жертва
  снаружи переживает прогон); `freed_bytes` — сумма stat-размеров
  **до** rm (каталог — рекурсивная `dirSizeBytes`); KV-стамп
  `log_cleanup_last {at, removed, freed_bytes}`; `logger.info` при
  removed > 0. Триггеры: boot, луп 24 ч (константа, `getConf()` на
  каждом тике, unref + stop в shutdown), ручной запуск; single-flight
  `runLogCleanup` → 409 `CLEANUP_IN_PROGRESS`.
- **Runtime API** `src/api/settings.js`: `GET/PUT /api/settings/retention`
  (DTO `log_retention_days`/`log_retention_max_bytes`/`last_cleanup`,
  границы 1..3650 и 10 МиБ..1 ТиБ, частичный PUT, иначе 400
  `INVALID_RETENTION`) и `POST /api/settings/retention/run` (пустое
  тело, `{removed, freed_bytes, skipped_active, last_cleanup}`).
  Политика — mutable application config в KV (`system_config`), не env:
  переживает рестарт, дефолты = старые константы (30 д / 1 GiB).
- **CP** `GET|PUT /api/v1/settings/retention` +
  `POST /api/v1/settings/retention/run` (`src/control-plane/routes.js`,
  session-owner, не admin-only; CSRF на мутациях; валидация до апстрима;
  upstream-down → **502 `RUNTIME_UNAVAILABLE`**, апстрим-ошибки 400/409
  транслируются; audit `log_retention_read`/`log_retention_update`/
  `log_retention_run` без путей). Gateway-slice
  `runtime-gateway.js`: ops `getLogRetention`/`updateLogRetention`/
  `runLogCleanup` (GET/PUT `/api/settings/retention`, POST `…/run`;
  таймауты 5с/30с, лимит 16 КиБ, литеральный allowlist
  `isAllowedRetentionPath/Method`, тело только у PUT/пустое у POST,
  массив-апстрим → malformed).
- **GUI**: store `log-retention.js` (`fetch/save/clean`, 409 ≠ ошибка
  стора) + карточка **Log retention** в Settings (дни/MiB input-number,
  Save, Clean now, строка last_cleanup, тосты saved/cleaned, 409 →
  warning), i18n en/ru/zh, видна всем ролям.
- **Тесты**: `tests/unit/log-retention.test.js` (5 инвариантов §23.4 +
  отсутствие каталогов/per-entry try/catch + луп), 
  `settings-retention.test.js`, `control-plane-retention-gateway.test.js`,
  `log-retention-store.test.js`,
  `tests/integration/control-plane-settings-retention.test.js`
  (200-shape/401/403/400/502/audit); `logger.test.js` переведён на
  `cleanupLogs`. Итог: 171 файл / 2007 тестов / 0 FAIL (baseline
  166/1951), lint 0 ошибок / 43 предупреждения (baseline).
- **Наблюдение (не acceptance)**: `<dataDir>/automation-v1/runs/**`
  не чистится — кандидат на отдельную retention-задачу (см. ToDo.md).

### Added (WMM-20261216-01: «Metrics MVP» — диагностический снимок системы)

- **Runtime** `GET /api/internal/system/stats` (`src/api/system-stats.js`,
  mount `/api/internal/system` в `core/app.js`, Bearer глобального
  `authMiddleware`, без query/тела): FR1-снимок — COUNT GROUP BY по
  `browser_instances`/`profile_leases`/`automation_run_tasks_v1`/
  `automation_runs_v1` (`src/db/metrics-queries.js`), scheduler
  (`last_tick_at`/`tick_age_ms` из KV `scheduler_last_tick_at`,
  `pending_occurrence_lag_ms` по non-terminal occurrences,
  `active_schedules`), duration-агрегаты `avg/max/samples`
  (`browser_start` по `running_at−started_at`, `task` по
  `completed_at−started_at`), `process` (loadavg/free/total/rss/cpu),
  `disk` (`fs.statfs`, недоступен → `null`), `streams.bridge_active`
  (`activeStreamBridgeCount()` в `api/stream-bridge.js`). Каждый блок со
  своим try/catch: сбой источника → блок `null`, не 500. Значения —
  числа/enum/ISO без путей, env и строк ошибок (§21.1/§23.2).
- **CP** `GET /api/v1/system/status` (`src/control-plane/routes.js`,
  `requireSession`, только admin → 403, без query → 400, без CSRF, audit
  `system_status_read` только userId/correlation/result): агрегация
  CP-локального (registry GROUP BY, dispatch slots/heartbeat, CP streams,
  CP-диск, KV `runtime_crash_count`) + runtime-снимок через новый
  типизированный gateway-op `systemStats` (`runtime-gateway.js`:
  литеральный `GET /api/internal/system/stats`, timeout 5с, лимит 16 КиБ,
  без wildcard; массив/мусор → `RUNTIME_UNAVAILABLE`). Апстрим упал →
  **200** с `runtime: null` + `runtime_error` + `degraded: true` (AC3, не
  409/5xx). `degraded = runtime === null || runtimes.failed > 0 ||
  slots_max === 0`. Allowlist-сериализатор
  `src/control-plane/system-serializers.js` (чистая функция, malformed →
  null, лишние ключи вырезаются).
- **Миграции**: additive-колонка `browser_instances.running_at`
  (pragma-guard ALTER в `migrateTables` + guard в `ensureTables`;
  пишется в `markRunning` — start-duration), KV-счётчик
  `runtime_crash_count` в CP `cp_system_config` (инкремент в
  `registry.setState` при входе в `failed` из другого состояния —
  переживает рестарт CP), KV `scheduler_last_tick_at` (штамп в конце
  успешного `tick()`).
- **GUI**: Settings → секция **System status** (admin-only, без
  авто-поллинга, Refresh, `degraded` → warning; CP-блок + runtime-блок),
  store `system-status.js`, i18n en/ru/zh; `npm run build` PASS.
- **Тесты**: интеграция CP-роута (9: 401/403/400, absent/running/upstream-
  fail/малформ, allowlist DTO без утечки строк, streamRegistry, crash-счётчик),
  сериализатор (11), gateway-оп-пин (9), metrics-queries (11, in-memory
  SQLite), GUI-store (5), штамп KV `scheduler_last_tick_at` в wiring-тесте
  тика; полный suite трижды **166 файлов 1951/0 FAIL** (последний прогон
  после всех правок), lint **0 errors/43 warnings** = baseline.
- **Доки**: `docs/API.md` (+en/zh) — раздел «System status»; `TS.md`
  §23.3/§25.9 — статус-правки (9/10 пунктов закрыты, container-CPU
  out-of-scope, прюнинг terminal-строк → «текущий срез»).
  Out of scope: Prometheus/Grafana/алертинг, container-level CPU/Docker
  stats, персистентные duration-агрегаты, WS-рассылка метрик,
  изменения `/health*`-контрактов.

### Added (WMM-20261215-01: «Check selected» — массовый check выделенных строк через CP fan-out)

- **CP** `POST /api/v1/proxies/check-selected {proxy_ids}` (`src/control-plane/routes.js`,
  session + CSRF, без query, строгая zod-схема 1..1000 canonical int,
  byte-limit 64 КиБ, дедуп ids с сохранением порядка): фан-аут на уже
  существующий gateway-op `checkProxy` — ни одного нового gateway-op,
  runtime-роута, кода ошибки или миграции. Серверный пул параллелизма 5 +
  **дедлайн 120с** (оба инжектируемы опцией роутера для тестов): что не
  успело — `truncated: true`, недопроверенные ids не входят в `results`.
  Ответ 200 — ровно `{results, selected_count, checked_count, ok_count,
  failed_count, truncated}`, элемент — ровно `{id, ok, ip, timezone, error}`
  в порядке входа; per-id 404/502 → `ok:false` без обрыва батча, infra
  сбой/timeout/malformed → fail-closed `503 RUNTIME_UNAVAILABLE`. Audit
  `proxy_check_selected` — только счётчики (без ids/ip/timezone/тела).
- **Сериализатор** `serializeProxyCheckSelectedResult(id, body)` в
  `src/control-plane/proxy-serializers.js` — обёртка над
  `serializeProxyCheckResult`, malformed → `null`.
- **GUI**: row-selection (чекбоксы, паттерн Profiles) + счётчик выделенных
  + кнопка **Check Selected** в toolbar страницы Proxies (disabled при
  пустом выделении, loading), store-экшен `checkSelected(ids)` с таймаутом
  180с; итоговый тост со счётчиками, отдельный warning при `truncated`
  (выделение сохраняется — хвост можно повторить), затем `fetchAll`;
  i18n en/ru/zh (`checkSelectedResult/checkSelectedTruncated/
  checkSelectedError/selectedCount`; кнопка переиспользует существующий
  `checkSelected`).
- **Тесты**: CP-интеграция (негативы до runtime-контакта, happy-path,
  дедуп, per-id 404/502, malformed/infra → 503, 409 без контакта, пул ≤2
  инжекцией, `budgetMs=0` → truncated, audit со счётчиками), сериализатор
  (11), GUI-store `checkSelected` (2); обновлены два legacy-теста,
  утверждавших отсутствие bulk-check.
- **Доки**: `docs/API.md` (+en/zh) — раздел Bulk check selected, сняты
  утверждения «bulk-проверки нет» и «check selected вне скоупа»; `TS.md`
  §11.1 (остаётся только rotation URL); `ToDo.md` п.11.

### Added (WMM-20261214-01: proxy export text/JSON через CP + GUI Export)

- **CP** `GET /api/v1/proxies/export/text` и `GET /api/v1/proxies/export/json`
  (`src/control-plane/routes.js`, session, без CSRF — safe method, без
  query → `400 INVALID_PROXY_INPUT`): оба собраны поверх существующего
  `listProxies` — ни одного нового gateway-op, runtime-роута или кода
  ошибки; registry не `running` → `409 RUNTIME_NOT_READY` до upstream,
  malformed upstream → `503 RUNTIME_UNAVAILABLE`. Ответы: `text/plain` и
  `application/json` c `Content-Disposition: attachment;
  filename="webmm-proxies-YYYY-MM-DD.txt|.json"` (UTC-дата) и
  `Cache-Control: no-store`; text — строки `type://user:pass@host:port` /
  `type://host:port` c trailing newline (пустой список → пустое тело),
  JSON — массив ровно с шестью ключами `{type, host, port, username,
  password, is_active}` (пустой список → `[]`). Audit `proxy_export` —
  только `{format, result}` (в том числе на ошибках: `sendProxyError`
  получил необязательный `format`), без тела, credentials и URL;
  `proxy_rotation_url`/`last_ip`/`location`/id/timestamps не включаются.
- **Форматтеры** `serializeProxyExportText`/`serializeProxyExportJson` в
  `src/control-plane/proxy-serializers.js` — чистые функции, malformed →
  `null` (роут маппит в `RUNTIME_UNAVAILABLE`), как у остальных
  serializer'ов.
- **GUI**: dropdown **Export** (Text/JSON) в toolbar страницы Proxies +
  store-экшен `exportProxies(format)` (`gui/src/renderer/stores/proxies.js`:
  GET blob → anchor по паттерну `stores/backups.js` download, имя файла из
  `Content-Disposition` c fallback на UTC-дату, guard `text|json`) + i18n
  `proxies.export*` en/ru/zh; ошибка скачивания — `message.error`.
- **Тесты**: `tests/unit/control-plane-proxy-serializers.test.js` (6 unit),
  экспорт-блок в `tests/integration/control-plane-proxy-api.test.js`
  (заголовки/тело обоих форматов, пустой список, allowlist 6 ключей, негатив
  query/401, 409/503, audit без credentials), GUI-store
  `tests/unit/gui-proxy-store.test.js` (5).
- **Доки**: `docs/API.md` (+en/zh) — раздел Proxy export, снято утверждение
  «экспорт отсутствует»; `TS.md` §11.1; `ToDo.md` п.11 (rotation URL и
  «check selected» остаются).
- Ограничение (документировано, не чинится): text round-trip через
  `parseProxy` работает для стандартных credentials и DNS/IPv4-хостов;
  для прочих случаев — точная копия через JSON.

### Added (WMM-20261212-01: runs history — list API runtime→gateway→CP + GUI History)

- **Runtime list-роут** `GET /api/automation-runtime/runs/list/:limit/:offset`
  (Bearer, `rejectQuery`): сегменты пути — canonical unsigned integer без
  ведущих нулей в bounds (`limit` 1..100, `offset` 0..999999), иначе
  `400 INVALID_RUN_INPUT`; ответ `{ runs, total }`, элемент —
  `runSummaryDto` (поля `safeRunDto` без `tasks`, `failure` — объект,
  `retriedFrom` только при non-null). Новые DB-запросы
  `listRuns`/`countRuns` (`src/db/automation-v1.js`): allowlist колонок без
  `manifest_snapshot`, `ORDER BY created_at DESC, id DESC`, clamp по
  образцу `listRecentRuns`.
- **Gateway** (`src/control-plane/runtime-gateway.js`): op `listRuns`,
  параметры `limit`/`offset` в `requestRuntime` — `Number.isInteger` +
  bounds до подстановки `String(n)` (по образцу `:runId`), «unexpected»
  для op без `:limit`; allowlist path (`\d{1,4}/\d{1,6}`) + метод GET.
  Пагинация кодируется в путь, поэтому канал остаётся **без query**
  (инвариант `docs/API.md` сохранён); новых констант таймаутов/лимитов нет
  (дефолты `requestAutomationRuntime` 45с/256КБ).
- **CP** `GET /api/v1/runs?limit=&offset=` (`src/control-plane/routes.js`,
  session, без CSRF, audit не пишется): строгая query-валидация — ровно 2
  canonical-ключа в bounds, default 20/0, иначе `400 INVALID_RUN_INPUT`
  (`parseRunListQuery`); ответ `{ runs, total }`, каждый элемент через
  новый `safeRunSummaryDto` (общий с `safeRunDto` хелпер
  `runScalarFields` — сериализаторы не расходятся), малформенный upstream →
  `503 RUNTIME_UNAVAILABLE`.
- **GUI History** на странице Projects: секция с a-table и **серверной**
  пагинацией (первый прецедент: `total` из API, клиентского нарезания
  нет), колонки run/project/status/created/failure-code; pageSize через
  `createPageSizeStore('multimanager.projects.pageSize')` (default 20);
  обновление при загрузке страницы, смене страницы/размера, после
  terminal-перехода активного рана и по кнопке Refresh. Секция не трогает
  блок активного рана и его polling. Store-экшен `fetchRunsHistory({limit,
  offset})` в `stores/catalogue.js`; i18n-ключи `projects.history*` в
  ru/en/zh.
- **Тесты**: HTTP-кейсы list-роута (`tests/unit/scheduler-runtime-api.test.js`),
  новый `tests/unit/control-plane-automation-gateway.test.js` (allowlist +
  requestFn-seam), db-кейсы `listRuns`/`countRuns`
  (`tests/unit/automation-v1.test.js`), list-кейсы и regression-фиксы в
  `tests/integration/control-plane-automation-v1.test.js`, новый
  `tests/unit/gui-catalogue-store.test.js` (params/total/снимок + i18n).

### Fixed (WMM-20261212-01: failure-объект → реальный код; retriedFrom:null → 503 на POST /runs)

- **Фикс A — `failure`**: CP-сериализатор (`safeRunDto`) делал
  `String(body.failure)`, поэтому объект `{ code, message }` из runtime
  превращался в `"[object Object]"` и всегда бакетился в
  `EXECUTION_FAILED`. Теперь `normalizeRunFailure` принимает и строку, и
  объект: код из закрытого CP-набора с фиксированным сообщением, неизвестный
  код → `EXECUTION_FAILED`, невалидная форма → ключ `failure` отсутствует.
  Работает и в detail, и в новом list.
- **Фикс B — `retriedFrom: null`**: runtime `dto()` всегда включает
  `retriedFrom: null` у обычного рана, а CP-валидатор отклонял null как
  не-строку — `POST /api/v1/runs` (и retry) отвечали `503
  RUNTIME_UNAVAILABLE` вместо `201`, ручной запуск рана был сломан (с
  ввода `7d22b51`, док-smoke с тех пор не гонялся). null теперь принят;
  ключ `retriedFrom` появляется только у retry-ранов (прежняя семантика).

### Added (WMM-20261207-03: Proxies check/timezone/import через CP + GUI)

- **Runtime-адаптер `src/api/proxy-ops.js`** (`/api/internal/proxy-ops`,
  Bearer): две литеральные операции — `POST /:proxyId/check` (rotate по уже
  заполненному `proxy_rotation_url` → 3с sleep → check → персист
  `last_ip`/`is_active`/`type` → timezone → `location`) и `POST /import`
  (построчный парс ≤100000 симв., дедуп по `host:port`, без сети). Ответы —
  allowlist `{ok, ip, timezone, error}` и `{count, duplicate_count}`; legacy
  `/api/proxies` по-прежнему не смонтирован (check/import/timezone там
  остаются 404, старые контракт-тесты не ослаблены).
- **Общая логика check** — новый `src/services/proxy-check.js`
  (`performProxyCheck` + `persistProxyCheckResult` с опцией timezone);
  `src/services/proxy-distribute.js` переиспользует её без изменения
  поведения (distribute по-прежнему без timezone).
- **Gateway** (`src/control-plane/runtime-gateway.js`): op-мап `checkProxy`/
  `importProxies`, литеральный allowlist путей/методов (канонический
  positive integer для check), per-op таймауты `RUNTIME_PROXY_CHECK_TIMEOUT_MS
  =45000` / `RUNTIME_PROXY_IMPORT_TIMEOUT_MS=15000` (прецедент
  browserStart) и отдельный body-limit `RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES
  =128 КиБ`.
- **CP-роуты** (`src/control-plane/routes.js`): `POST /api/v1/proxies/
  :proxyId/check` и `POST /api/v1/proxies/import` — session+CSRF, строгий
  zod (`proxyImportSchema`), allowlist-сериализаторы
  (`serializeProxyCheckResult`/`serializeProxyImportResult` — без
  credentials/`last_ip`/rotation URL), audit `proxy_check`/`proxy_import`
  (TS.md §21.5); `sendProxyError` получил ветку upstream 502 →
  `PROXY_CHECK_FAILED` (нерабочий прокси остаётся 200 `ok:false`, не 503).
- **GUI**: store-экшены `check(id)` (per-request axios-таймаут 60с > серверных
  45с) и `importProxies(text)`; кнопка Check в колонке actions и кнопка
  Bulk Import в шапке `Proxies.vue`; новая модалка
  `components/ProxyBulkImportModal.vue` (по образцу `BatchImportModal`);
  i18n-ключи ru/en/zh. Row-selection не добавляется (bulk-чек — distribute
  preview), export и задание `proxy_rotation_url` — out of scope по
  согласованию.
- **Threat model (SSRF/outbound)** зафиксирован в `docs/API.md`: исходящая
  цель check — только сохранённый `host:port` прокси + фиксированный
  `api.ipify.org`; timezone — `ip-api.com` с валидацией ip как IP-литерала;
  rotation — только по уже заполненному полю (http/https, приватные адреса
  под запретом, ≤5 редиректов, 10 МБ, 10с); import — без сети. `TS.md`
  §11.1/§11.2 обновлены.

### Added (WMM-20261207-02: dev-стенд без Docker — CP ↔ runtime сквозняком)

- **Ланчер `scripts/webmm-stand.js`** — host-стенд из трёх процессов без
  Docker daemon: CP loopback:3101 → runtime loopback:3000 → Vite GUI 5173,
  все секреты одноразовые в gitignored `.stand/`, production-пути
  (/srv, /run/webmm, /etc/webmm) не трогаются. Порядок исправлен под
  реальный сквозной путь: CP стартует первым (bootstrap до listen), затем
  из БД читается **фактический userId bootstrap-админа**, под него
  выводится HMAC-токен runtime (`deriveRuntimeApiToken`) и
  `WEBMM_USER_ID`, после health runtime — строка
  `registry.setState('running')` (в production её пишет provisioner;
  без неё каждый профильный запрос — 409 RUNTIME_NOT_READY). Пароль
  админа сохраняется между рестартами (БД переживает стенд, regenerate
  сломал бы логин). Однопользовательский стенд: допользователи без
  provisioner — 409 по дизайну.
- **Loopback-транспорт CP → runtime** (`src/control-plane/routes.js` +
  `src/control-plane/webmm-dev-host-runtime.js`): `withLoopback`
  подменяет только транспорт (`requestFn`) у ВСЕХ gateway-клиентов —
  profile/browser/cookie/backup/automation, плюс health-проба
  `gatewayFetch`, `distributeRequest` и `schedulerRequest`. Включается
  исключительно env `WEBMM_DEV_RUNTIME_URL` (loopback-only, без
  учётных данных/пути; не-loopback цели отвергаются): allowlist
  операций, body/response-капы, HMAC-bearer и error-mapping остаются
  байт-в-байт production. В tests/production env не задан → поведение
  прежнее.
- **Stream-gateway** (`src/control-plane/stream-gateway.js`): при
  `WEBMM_DEV_RUNTIME_URL` bridge диалится на loopback-хост/порт вместо
  `runtime-<alias>` (alias, bearer, путь — без изменений; test-seam
  `deps.dialBridge` приоритетен).
- **GUI dev**: Vite bind `127.0.0.1` (IPv4 loopback; default `localhost`
  на части хостов резолвится в ::1), прокси бэкенд-префиксов на CP —
  работает; `.stand/` в `.gitignore`.
- **Host-пререквизиты browser-цепочки установлены и проверены E2E**:
  `xorg-server-xvfb` + `x11vnc` (pacman), `websockify` (AUR),
  CloakBrowser `cloakbrowser@0.5.10` → `~/.cloakbrowser/chromium-146.0.7680.177.5/chrome`
  (тот же pin, что в production Dockerfile; ldd — 0 missing libs).
  Ланчер на старте делает **preflight** этих четырёх и пишет в лог
  `browser prerequisites: ... OK` либо WARNING с командами установки.
  E2E-цикл через CP после рестарта: `browser/start` 200 → цепочка
  Xvfb :99 → chrome (CDP `/json/version` = Chrome/146) → x11vnc →
  websockify → `browser/stop` 200, teardown чистый (0 процессов).
- Удалён мёртвый дубль `scripts/webmm-dev-host-runtime.js` (никем не
  require'ился; единственный источник — `src/control-plane/`).
- Rollback: revert коммита возвращает WIP-состояние стенда; на
  production-код влияния нет (env-gated), revert безопасен.
- Тесты: E2E стенда — login 200, GET /profiles 200 (was 409),
  POST /profiles 201, повторный GET видит профиль, GET /proxies 200,
  `browser/status` → runtime-DTO 200 через loopback, GUI `/api/v1/*`
  через Vite-прокси 200; `npx vitest run` **0 FAIL дважды подряд**
  (155/155, 1824 passed, 7 skipped opt-in); `npm run lint`
  **0 errors / 43 warnings** (= baseline `2ea121d`); оба smoke **PASS**.

### Fixed (WMM-20261207-01: полный test-suite без FAIL — pre-existing падения)

- **`control-plane-profiles` ×4 — quota preflight в штабах**
  (`tests/integration/control-plane-profiles.test.js`): create/batch-штабы
  четырёх тестов не отвечали на `listProfiles` (WMM-20261006-01
  `checkProfileQuota` зовёт его первым; у тестовых юзеров `max_profiles=10`)
  → `serializeProfileList(runtimeRow())` → null → 503 вместо 201/404.
  В штабы добавлен `listProfiles → []` («quota: used=0», по образцу
  соседних тестов) + `listProxies`/`listExtensions → []`; в тесте create
  `seen[0]` → `find(op==='createProfile')` (quota-вызов идёт первым).
- **`profile-launch` — DELETE по удалённым legacy-таблицам**
  (`tests/integration/profile-launch.test.js`): `beforeAll` чистил
  `run_tasks`/`runs`/`project_profile_config`/`projects`, удалённые
  slice-2 дропом WMM-20261010-04 → `no such table` до запуска тестов.
  Остались только живые таблицы (`profiles`/`cookies`/`profile_logs`).
- **`proxy-distribute` — гонка poll/restart (флейк)**
  (`tests/unit/proxy-distribute.test.js`): тест реального прогона не ждал
  терминального `state` — poll ловил `running` (счётчики 0=0+0 — равенство
  тривиально), restart → 409 ALREADY_RUNNING, а соседний
  `GET /preview/active` мог увидеть ещё бегущую операцию. Добавлен
  `waitForTerminal` (poll до `state !== 'running'`) перед restart и перед
  завершением тестов, стартующих реальную операцию.
- **Load-gate хоста — детерминизация тестов** (`scheduler-arbiter`,
  `control-plane-error-contract`, `control-plane-automation-v1`):
  `isHostLoadGateOpen()` читает реальные `os.loadavg()`/`freemem()` — при
  параллельном прогоне suite нагрузка ≥ числа ядер (4) закрывала gate →
  `paused`/`503 DISPATCH_PAUSED_OVERLOAD` вместо контрактных статусов
  (второй прогон подряд вскрыл 13 FAIL, первый — нет). В тестах гейт
  детерминирован spy'ем `os.loadavg`/`os.freemem` (restore в afterEach);
  ветки `paused`/`DISPATCH_PAUSED_OVERLOAD` остаются покрыты
  `scheduler-manual-gate.test.js` (явный `loadOpen: false`). Production
  не тронут.
- Rollback: revert коммита возвращает прежние падения — полезного rollback
  нет (чистые тестовые правки).
- Тесты: полный `npx vitest run` — **155/155 файлов, 1824 passed,
  7 skipped (opt-in CloakBrowser), 0 FAIL**, дважды подряд;
  `npm run lint` **0 errors / 43 warnings** (= baseline `d6708f9`);
  оба smoke **PASS**.

### Fixed (WMM-20261019-01: техдолг — profile-path Windows-пути + smoke-env)

- **`tests/unit/profile-path.test.js` переведён на Linux-пути**: 5
  pre-existing FAIL (Windows-фикстуры `C:\...` падали валидацией путей на
  Linux) → 0. Изменены только тестовые данные и ожидания
  (`C:\BrowserProfiles\...` → `/home/test/BrowserProfiles/...`, кейсы
  traversal/max-length/valid-absolute); production-код
  `src/core/profile-path.js` не тронут (scope задачи — только тесты/env).
- **Smoke-сценарии `scheduler-runtime-loop-smoke` и
  `scheduler-v1-handoff-smoke` — зелёные**: env-фикстура
  `WEBMM_CATALOGUE_ROOT` + `WEBMM_CP_POLICY_PATH` присутствует в обоих
  сценариях и синхронна с offer-gate WMM-20261010-03 (восстановлена ещё
  срезом 10-04 slice 2; в этой задаче — проверка, а не правка).
- Rollback: revert коммита возвращает тестовые фикстуры к Windows-путям —
  5 FAIL на Linux восстанавливаются; полезного rollback нет.
- Тесты: `profile-path` **22/22**; оба smoke **PASS**; `npm run lint`
  **0 errors / 43 warnings** (= baseline `0b65722`); полный прогон без
  новых падений — остающиеся FAIL (`control-plane-profiles` ×4,
  `profile-launch` suite, одиночный флак `proxy-distribute`)
  воспроизводятся на baseline `0b65722` (проверено в чистом worktree).

### Added (WMM-20261016-01: health split — live vs ready)

- **`GET /health/live` и `GET /health/ready`** в обоих процессах (user
  runtime `src/core/app.js`, control plane `scripts/webmm-control-plane.js`),
  форматы ответов 1:1 между ними. `/health/live` — процесс жив и
  обслуживает: обработчик структурно не обращается к БД (grep-гейт в
  тестах), probe остаётся зелёным при неинициализированной/закрытой БД.
  `/health/ready` — процесс жив и БД открыта: единичный `SELECT 1`,
  `200 {status:'ok', checks:{database:'ok'}}` либо fail-closed
  `503 {status:'unavailable', checks:{database:'error'}}` (без stack,
  путей, версий). Ни `integrity_check`, ни сканов, ни scheduler-state —
  проверка O(1).
- **Rate-limit skip ×3**: точный набор `HEALTH_SKIP_PATHS`
  (`/health`, `/health/live`, `/health/ready`) — пробы оркестратора не
  тратят бюджет `500/60s` на `/api/*`. Доказано тестом: 505+ запросов к
  live без единого `429`, при этом не-health путь под тем же предикатом
  по-прежнему лимитируется.
- **Auth-границы не двигались**: runtime — все три health-пути за
  `authMiddleware` (Bearer, без/с неверным токеном `401`); control plane —
  публичные на loopback, как прежний `/health`.
- **Legacy `/health` не тронут**: runtime `{status:'ok'}`,
  CP `{status:'ok', component:'control-plane'}` — форма, статус и auth
  1:1 (пины в тестах). Compose-пробы продолжают бить в legacy `/health`:
  переход проб на `/ready` — отдельное решение (ready-fail ≠ повод
  рестарта).
- **Тесты**: `tests/unit/health-split.test.js` — live без БД
  (`200`), ready ok/fail (503 до init, 200 с живым хендлом, 503 после
  `db.close()`), 401-матрица ×2 (без токена / неверный токен), legacy-пины,
  отсутствие утечек в телах, поведение предиката skip на отдельном
  мини-приложении (health-пути не лимитятся, `/api/...` — лимитится).
- **Доки**: `docs/DEPLOY.md` — раздел «Health checks: live vs ready»
  (семантика, auth-позиции, rate-limit skip, статус compose-проб).
- Rollback: удалить 4 роута (по 2 на процесс) — legacy `/health`
  остаётся. Миграций, новых зависимостей и schema-изменений нет.

### Added (WMM-20261015-03: restart-policy — самоподъём после ребута хоста)

- **`restart: unless-stopped`** в трёх точках: сервис `control-plane` в
  `compose.yaml`, harness `user-runtime` в
  `docker-compose.user-runtime.yml`, и `HostConfig.RestartPolicy`
  (`{ Name: 'unless-stopped' }`) provisioner'а при создании user runtime
  (`buildContainerConfig`, `src/provisioner/service.js`). Раньше политики
  не было нигде — после ребута хоста не поднималось ничего.
- **Порядок подъёма после ребута (документирован, не менялся)**: Docker воскрешает
  контейнеры раньше, чем стартует control plane → `reconcileOnBoot`
  сверяет registry с фактом через `reconcileRuntimes` и записывает
  правду (`running` остаётся `running`, `src/control-plane/reconcile.js`
  — ветка `found` только вызывает `setState`, без recreate/remove) →
  provisioner `ensure` дотягивает отсутствующих. Registry — источник
  правды; удаление только через явный trusted cleanup.
- **`unless-stopped`, не `always`**: ручной `docker stop` / `compose stop`
  уважается — операторский стоп не воскресает. Ноль изменений поведения
  при нормальной работе (политика срабатывает только на daemon-restart).
  Reconcile-логика, эндпоинты, зависимости, миграции, capability'ы не
  затронуты.
- **Тесты**: `RestartPolicy` в hardening-контракте создаваемых контейнеров
  (`control-plane-provisioner`), grep-гейт `unless-stopped`/не-`always`
  для обоих compose-файлов (`control-plane-boundary`), сценарий ребута —
  Docker-воскрешённый running-рантайм записывается как правда без единой
  мутирующей provisioner-операции (`control-plane-runtime`).
- Rollback: убрать 2 строки в compose-файлах и `RestartPolicy` из
  HostConfig (контейнеры остаются как были).

### Added (WMM-20261015-02: i18n бота — ru/en/zh из settings)

- **Словарь** `src/notify/i18n.js`: `STRINGS = {ru, en, zh}` (frozen,
  плоские snake_case-ключи), `t(lang, key, params)` — total
  (неизвестный язык → ru, неизвестный ключ → ru-значение, ещё
  отсутствующий → сам ключ; никогда не бросает/пуст).
  `{name}`-плейсхолдеры; пропущенный параметр → `''` (сырой `{name}` в
  пользовательское сообщение не попадает). `normalizeLang` — санитайзер
  конфига (вне allowlist → ru). 35 ключей × 3 языка, композит-гейт
  тестом (каждый ключ во всех языках непустой, плейсхолдеры
  идент-формата, freeze, total, no-Markdown).
- **Settings**: `telegram_lang` в `GET/PUT /api/settings/automation`
  (kv `system_config`, миграций нет). GET — как есть, отсутствующий
  ключ = `ru`; PUT — строгий lowercase-энум (`ru|en|zh`, `'RU'`/`'de'`/
  число/null → 400, значение не меняется), hot: reload не нужен —
  чтение при каждой отправке. После записи тот же best-effort
  `telegram.reload()`.
- **Миграция строк**: все user-facing места бота на `t()` — финиш
  рана, сбой тика, `/status /profiles /missed /help` + хинт неизвестной,
  тосты mr/md/sr/rs (фасад в telegram.js), rd/rf-сообщения, missed-
  тексты, подписи всех кнопок (▶ Вып./✖ Откл./▶ Старт/⏹ Стоп/Детали/
  Что упало). Коды/статусы/UUID/числа не переводятся. Логи не тронуты
  (1:1, §5.7 — grep-гейт: кириллица вне i18n.js только в logger).
- **Тесты**: `tests/unit/notify-i18n.test.js` (16 — комплектность,
  фолбэк, интерполяция, total, freeze, no-Markdown); en/zh-кейсы в
  notify-commands (7), notify-buttons (10 + 2 grep-гейта), notify-
  telegram (5 — hot-переключение без reload), settings-telegram (6 —
  400-матрица, дефолт, hot). GUI/CP не тронуты.
- Rollback: revert; kv-ключ `telegram_lang` игнорируется старым кодом
  (`DELETE FROM system_config WHERE key='telegram_lang'` при
  необходимости).

### Added (WMM-20261015-01: повтор неуспешных задач рана, run retry)

- **Executor `retryFailed(runId)`** (`src/services/automation-v1-executor.js`):
  явный повтор неуспешных одной операцией. Retry — новый ран (не
  продолжение): тот же snapshot, таски только упавших профилей
  (`failed`/`timed_out`), `maxParallel` наследуется. Исходный ран
  иммутабелен. Guards: `RUN_NOT_FOUND` (404), `RUN_NOT_RETRYABLE` (409 —
  non-terminal или cancelled), `NO_RETRYABLE_TASKS` (409), 
  `RETRY_PROFILE_MISSING` (409 + `details.profiles` UUIDs). Каждый вызов —
  новый ран (неидемпотентно, как create). Executor сам никогда не ретраит
  (единственный вызывающий — роут).
- **Миграция**: `ALTER TABLE automation_runs_v1 ADD COLUMN
  retried_from_run_id TEXT` (nullable, без FK — provenance only). Аддитивна,
  backup-гейт не нужен, integrity_check после. Rollback: код мимо колонки.
- **Runtime route**: `POST /api/automation-runtime/runs/:runId/retry`
  (пустое тело обязательно, stable-коды, 201 с DTO нового рана + 
  `retriedFrom`).
- **Gateway op + CP route**: `retryRun` (RUNTIME_AUTOMATION_OPS),
  `POST /api/v1/runs/:runId/retry` (session + CSRF, proxyRun-паттерн, 1:1
  маппинг кодов, 201).
- **GUI**: кнопка «Повторить неуспешные» в `Projects.vue` при hasRetryable
  (terminal failed/partial/timed_out с failed/timed_out тасками, cancelled —
  нет), store-action `retryRun`, i18n×3.
- **Тесты**: `tests/unit/automation-retry.test.js` (11 — миграция,
  setRetriedFrom, retryFailed guards-матрица, provenance, grep-control),
  интеграционные retry-тесты в `control-plane-automation-v1.test.js`
  (4 — 201 DTO, 409-маппинг, CSRF, bad UUID).
- Rollback: revert кода; колонка игнорируется, `retried_from_run_id`
  теряется только у новых ранов (приемлемо).

### Added (WMM-20261014-07: восстановление из бэкапа, MVP №19 закрыт)

- **Staged-модуль** `src/backup/restore.js`: `stageUploadedBackup`
  (валидация ДО сохранения: размер>0 → `integrity_check` → таблицы
  приложения; серверное имя `staged-<stamp>.db`; маркер `restore.json`;
  перезаливка заменяет), `verifyStagedBackup`, `readRestoreMarker`/
  `consumeRestoreMarker`, `applyPendingRestore` (boot-хук: pre-restore
  копия → замена → verify → съеденный маркер; fail-safe живого старта),
  `sweepRestoreDir` (retention 7 дней). App-таблицы: runtime —
  `profiles`, CP — `cp_users`.
- **Boot-хуки до init**: runtime (`src/bootstrap.js` перед
  `initDatabase`, seam `deps.applyPendingRestore` + `deps.skipRestore`)
  и CP (`scripts/webmm-control-plane.js` перед `initControlPlaneDb` —
  именованная функция `applyCpRestoreOnBoot({cpDbPath, getBackupDir,
  logger})` с top-level `path`, экспортирована для тестов).
  Маркера нет → ноль поведения (bootstrap-регрессия сохранена);
  битый staged → error-лог, маркер съеден (не ретраит), staged цел, boot
  на живой; verify ok → pre-restore + замена + съеденный маркер; битая
  цель после замены → громкий лог «restore target failed integrity»,
  boot продолжается.
- **Pre-restore sidecar** (review D): страховочная копия дополняется
  sidecar (`checkBackupIntegrity` + `writeSidecar`) — аудируема, как
  обычный бэкап.
- **Upload ×3**: `POST /api/internal/backups/restore-stage` (runtime,
  Bearer, raw `application/x-sqlite3` 64МиБ) + CP user
  `POST /api/v1/backups/restore-stage` (сессия+CSRF, бинарная оп
  `restoreStageBackup` в gateway, `BACKUP_UPLOAD_MAX_BYTES = 64 МиБ`) +
  CP admin-local `POST /api/v1/operator/backups/restore-stage` (admin,
  валидация по `cp_users`).
- **List-DTO**: `restore_pending: bool` + `pending_filename` в обоих
  list'ах (runtime + CP, allowlist-сериализатор).
- **GUI**: кнопка «Восстановить из файла» (a-upload, `.db`, before-upload
  → store.stageRestore через axios+CSRF) + кнопки Стоп/Старт runtime в
  карточке + тег «Ожидает применения» + хинт последовательности; i18n
  ru/en/zh.
- **Ошибки**: `INVALID_RESTORE_INPUT` (400), 413 (oversize — scoped
  error-middleware `entity.too.large` на обоих restore-путях, общий
  хендлер не тронут), `RUNTIME_NOT_READY` (409),
  `RUNTIME_UNAVAILABLE` (503). Audit: `backup_restore_stage`,
  `backup_admin_restore_stage`.
- **Доки**: API.md/API.en.md/API.zh.md (эндпоинты + staged-семантика +
  pending + pre-restore + границы), DEPLOY.md (полная restore-процедура
  для пользователя и оператора CP + ручной откат через pre-restore).
- Тесты: `backup-restore.test.js` (27), `backup-restore-boot.test.js`
  (14: +3 CP-boot функция, +2 413-мидлварь, +1 pre-restore sidecar),
  `control-plane-backups-restore.test.js` (11),
  `gui-backups-store.test.js` (+5 restore = 12). Review-фиксы (A–D):
  CP-boot именованной функцией с тестами; 413 через scoped
  `entity.too.large` middleware; load-флейки (backup-loop poll-until-
  present ×3, bootstrap-ordering `vi.waitFor`) — только тесты;
  pre-restore sidecar+integrity. Соседи: backup/export/
  gateway/runtime-adapter/CP-backups — адаптированы к новому list-DTO,
  без новых падений.

### Added (WMM-20261014-06: выгрузка бэкапов пользователем, runtime + CP)

- **Shared export-модуль** `src/backup/export.js`: `listBackups(dir)`
  (только `app_*.db` + метаданные sidecar: filename/size/created_at/
  integrity; без sidecar — `integrity: 'unknown'`) и
  `resolveBackupPath(dir, filename)` — двойной барьер: строгий regex
  `/^app_\d{8}_\d{6}(-\d+)?\.db$/` + realpath-containment (симлинк
  наружу → отказ). Любой отказ — неотличимый 404. Путей и содержимого
  sidecar в DTO нет.
- **Runtime**: `src/api/backups.js` на `/api/internal/backups` (Bearer,
  глобальный authMiddleware): `GET /` — JSON-список, `GET /:filename` —
  стрим `fs.createReadStream().pipe(res)` с `application/x-sqlite3` +
  `Content-Disposition: attachment`; файл в память целиком не грузится;
  error-mapping ENOENT→404.
- **Gateway**: `RUNTIME_BACKUP_OPS` (list + download) +
  `requestBackupRuntime` + `normalizeUpstreamBinaryResult` — binary-
  response операция: Buffer до `BACKUP_DOWNLOAD_MAX_BYTES = 64 МиБ`,
  таймаут 30с (list 5с), свыше/пусто → `RUNTIME_UNAVAILABLE`.
- **CP user**: `GET /api/v1/backups` (allowlist-сериализатор
  `src/control-plane/backup-serializers.js`) и
  `GET /api/v1/backups/:filename` (валидация имени сервером, релей
  Buffer → attachment, audit userId+filename+size). Registry не running
  → 409 без upstream-вызова; GET без CSRF (safe-метод).
- **CP admin-local**: `GET /api/v1/operator/backups[/:filename]` —
  admin-сессия, тот же shared-модуль поверх `<WEBMM_CP_DB_PATH dir>/
  backups`; не-админ → 403; download стримит с диска (буфер 64МиБ —
  только гейтвей-релей, не этот путь).
- **GUI**: карточка «Бэкапы» в `Settings.vue` — две секции (Мои
  бэкапы / CP) с видимостью по факту ответов (401/403/404 → секция
  скрыта, не ошибка), store `backups.js` (blob + object URL + a[download]),
  i18n ru/en/zh.
- **Ошибки**: `INVALID_BACKUP_INPUT` (400), `BACKUP_NOT_FOUND` (404),
  `RUNTIME_UNAVAILABLE` (503). Restore/upload/удаление/sidecar-эндпоинт
  — вне среза (follow-ups).
- Тесты: `backup-export.test.js` (16), `backups-runtime-adapter.test.js`
  (8: байты/404-матрица/симлинк/6МиБ), `backup-gateway.test.js` (14),
  `gui-backups-store.test.js` (7), `control-plane-backups.test.js` (11).
  56 новых кейсов, все зелёные; полный npm test — 13 pre-existing
  failures (baseline через git stash идентичен), 0 новых.

### Added (WMM-20261014-05 rev.2: бэкапы внутри контейнеров, MVP №19)

- **In-process backup loop**: `startBackupLoop({ db, getBackupDir,
  intervalMs })` в `src/backup/index.js` — тик раз в 24ч (дефолт), первый
  снапшот по-прежнему сразу при bootstrap. Best-effort: ошибка прогона →
  warn, цикл живёт; перекрытие — тик при незаконченном прогоне скипается
  (очереди нет); таймер `unref`; `stop()` при shutdown обоих процессов.
- **Verify + sidecar**: каждый бэкап после `db.backup()` проходит
  `PRAGMA integrity_check` (`integrity != ok` → файл удаляется, throw →
  warn в loop) + sidecar JSON (`created_at`, `source`, `version`,
  `integrity`). `checkBackupIntegrity`/`writeSidecar`/`sidecarPathFor`
  экспортированы из модуля.
- **Retention-параметр**: `cleanupOldBackups(dir, days)` — пары
  `app_*.db`+sidecar старше N дней (дефолт 7) удаляются; чужие файлы и
  исторические бэкапы без sidecar целы. Каталог бэкапов `0700`,
  sidecar `0600`.
- **Wiring двух процессов**: runtime (`src/bootstrap.js` рядом с
  boot-вызовом, `getBackupLoop` в `createShutdownHandler` +
  `src/index.js`) и control plane (`scripts/webmm-control-plane.js`,
  каталог `<WEBMM_CP_DB_PATH dir>/backups`, stop в его shutdown). Один
  модуль, два процесса; вызывающее поведение boot-бэкапа не менялось.
- **Политика**: только SQLite (profile-директории не бэкапятся), данные
  не покидают per-user volume (нет API/монтирования/egress —
  egress-гейт `grep require net|http|fetch src/backup/` пуст).
- Тесты: `tests/unit/backup-loop.test.js` (19 кейсов: тик/stop/ошибка/
  unref/перекрытие/concurrent-writes/verify/sidecar/retention-параметр).

### Added (WMM-20261014-04: Telegram callback-кнопки управления, порт MM P-4 срез 3)

- **Callback-кнопки в чате**: `allowed_updates` расширен до
  `["message","callback_query"]`; формат данных `action:UUID` (≤64 байта)
  через единый билдер `buildButton(action, id)` (`src/notify/buttons.js`,
  grep-гейт: `callback_data` не композится больше нигде). Строгая
  валидация: мусор → пустой `answerCallbackQuery` + игнор, цикл жив.
- **6 действий** (все идемпотентны, `answerCallbackQuery` первым):
  `mr` — in-place re-pend skipped occurrence (status→pending,
  planned=scheduled=now, attempt+1; условный UPDATE = атомарная
  идемпотентность; при успехе снимает клавиатуру (зеркально `md`),
  дабл-тап → «Уже обработано» без повторного снятия; свежие времена —
  load-bearing: re-pended occurrence НЕ скипается missed-классификатором
  следующим тиком, регресс-тест); `md` — терминальный ack без записи в
  БД + снятие клавиатуры; `sr` —
  старт расписания через shared `createManualOccurrence` (тот же row,
  что run-now роут, тот же 409 на UNIQUE); `rs` — стоп рана через
  holder живого executor (`router.getActiveExecutor`, регистрация в
  lazy `getExecutor`, wiring в bootstrap; null → fail-soft тост);
  `rd`/`rf` — детали/упавшие клетки (≤30) новым сообщением.
- **Proactive skipped-уведомление**: новое событие `occurrences.skipped
  {scheduleId, skippedIds[]}` из tick-классификации; 1 сообщение на
  schedule с ≤5 пар кнопок + «…и ещё N», дедуп по scheduleId.
- **Крепления кнопок**: [▶ Старт]/[⏹ Стоп]/[Детали]/[Что упало] в
  ответах `/status`, [Детали]/[Что упало] на финишных failed/partial
  сообщениях, `/missed` — skipped ≤10 с парами кнопок (пусто →
  «Пропущенных нет», без кнопок).
- **Query-хелперы** (`createSchedulerV1Queries`): `rependSkipped(id,
  atIso)` (условный UPDATE, возвращает `{changes, occurrence}`) и
  `createManualOccurrence(scheduleId, {now})` (вынос тела run-now
  роута; роут — тонкая обёртка, HTTP-поведение 1:1, роут-регрессия
  зелёная без правок).
- **Тесты**: `tests/unit/notify-buttons.test.js` (37 кейсов) —
  parse/validate (все 6 action round-trip, мусор/null/лишние сегменты/
  >64 байт), роутер (answer-first, fail-soft на throwing action,
  дабл-тап), форматы (caps 30/4000, «…и ещё N»), /missed пусто/полно,
  proactive-агрегат ≤5 пар + дедуп, финишные кнопки, чужие колбэки
  (chatId-only лог), trash-выживание цикла, re-pend-не-скипается
  end-to-end, grep-гейты (единый билдер кнопок, нет db-хендла у
  роутеров, секреты не утекают).

### Added (WMM-20261014-03: missed-политика шедулера, предусловие P-4 срез 3)

- **Колонка `missed_policy`** на `automation_schedules_v1` (ADD COLUMN
  `TEXT NOT NULL DEFAULT 'skip'` CHECK `('skip','run_once')`, аддитивно,
  backup-гейт не нужен, integrity_check после): политика обработки
  пропущенных срабатываний расписания; pre-срез строки читаются как
  `skip` (поведение до среза — без компенсации).
- **Терминальный статус `skipped`** в `automation_schedule_occurrences_v1`:
  CHECK-widening rebuild copy→drop→rename в одной транзакции (паттерн
  `migrateAutomationV1Statuses`), FK OFF вокруг drop, строки 1:1,
  индексы + UNIQUE восстановлены; детект узкого CHECK — статическим
  чтением `sqlite_master.sql` (токен `'skipped'`, без probe-строк);
  backup-гейт fail-closed (`createSchedulerBackupSync` +
  `checkBackupIntegrity` до rebuild, file-DB; memory-DB без бэкапа);
  integrity_check + foreign_key_check после.
- **Классификация просрочки в тике** (`scheduler-v1-integration.js`,
  после генерации, ДО offer): pending occurrence старше
  `MISSED_GRACE_MS` (60с, 4×15с тик) и без run → по политике
  расписания: `skip` — все в `skipped`; `run_once` — самая старая
  остаётся pending (обычный offer→grant→run, без спецпутей), остальные
  в `skipped`. Чистая функция `classifyOverdue(occurrences, policy,
  now)` + запросы `getSchedulesWithOverduePending` /
  `getOverduePendingBySchedule` / `markSkipped` (одна транзакция на
  расписание). Идемпотентно (skipped терминален); лавин catch-up до
  100 occurrences больше нет; `next_fire_at` двигается как раньше.
- **API**: `missedPolicy` (`skip|run_once`, strict enum → 400
  `INVALID_SCHEDULE_INPUT`) в create и PATCH `/api/v1/schedules`
  (CP fail-fast + runtime defense-in-depth), в schedule-DTO
  (`safeScheduleDto` + `schedDto`); статус `skipped` в occurrence-DTO
  (список, счётчики, `getByStatus('skipped')` — потребитель кнопок
  среза 3). Gateway без изменений (новых путей нет).
- **GUI**: селект политики в модалках создания И редактирования
  расписания (по умолчанию `skip`), store passthrough
  (`patchSchedule`), бейдж `skipped` в drawer occurrences
  (`occStatusMeta`), i18n ru/en/zh (`missedPolicy`, `missedSkip`,
  `missedRunOnce`, `stSkipped`).
- **Тесты**: `tests/unit/scheduler-missed.test.js` (11 —
  skip/run_once/граница 59|61с/cutoff/идемпотентность/camelCase),
  `tests/unit/migration-missed.test.js` (3 — fresh + pre-срез no-op +
  pre-срез default-policy), `tests/unit/scheduler-missed-tick.test.js`
  (7 — skip-3h-idle + второй тик no-op + run_once kept→offer + в
  grace не классифицируется + mixed + getByStatus read-back),
  `tests/unit/scheduler-runtime-api.test.js` (+3 — round-trip через
  PATCH + strict enum), `tests/unit/gui-schedules-store.test.js` (+2 —
  patch passthrough + i18n×3), `tests/unit/gui-schedule-status.test.js`
  (обновление матрицы на 8 стадий). Соседи: handoff/wiring-фикстуры
  сеются внутри grace-окна (10с вместо 60с).
- **Документация**: `docs/DATABASE.md` (раздел с обеими миграциями и
  семантикой skipped), `docs/API.md` + `.en` + `.zh` (поле, дефолт,
  grace 60с, skipped-бейдж), этот файл.
- **Rollback**: revert кода — колонка игнорируется, skipped-строки
  старый код не создаёт (прочитанные отдаёт как есть; degrade
  задокументирован). Откат данных не требуется (аддитивно +
  терминальный статус); при аварии — restore из backup (TS §20/§24).
- **Scope**: без Telegram-кнопок (срез 3), без run_many/догона всех
  пропусков (запрещено TS §16.3), без правок offer-flow/грантов,
  `computeDue` cap 100 остаётся backstop'ом.

### Added (WMM-20261014-02: Telegram входящие + команды, порт MM P-4, срез 2)

- **Цикл входящих `getUpdates`** в `src/notify/telegram.js`: long poll
  `timeout=30`, `allowed_updates=["message"]`, offset = update_id+1,
  дедуп update_id (cap 1000 FIFO — ределивери после рестарта не
  дублирует ответ); backoff ×2 1с→60с со сбросом при успехе; abortable
  sleep — `stop()`/`reload()` выходят немедленно; HTTP 401/403 → halt
  (новых запросов нет, рестарт только через `reload()`); межполловый
  пол 1с против горячего цикла. Токен — только в URL-пути Bot API.
- **`src/notify/commands.js`**: `createCommandRouter({queries, send})` —
  чистый роутер на инжектированном read-only фасаде (db-хендла нет —
  мутация структурно невозможна, grep-гейт `require.*db` пуст);
  `/status` (расписания до 10 + 5 ранов со счётчиками тасков и
  error_code), `/profiles` (running/starting до 30 + счётчик stopped),
  `/help`; unknown → хинт, не-команда → тишина; суффикс `@имябота`
  срезается; ответы ≤4096; RU-строки (i18n — follow-up).
- **Query**: `listRecentRuns(limit)` в `src/db/automation-v1.js` —
  read-only allowlist колонок (id/project_id/status/error_code/создан/
  завершён) БЕЗ `manifest_snapshot`; DESC LIMIT. Миграций нет.
- **Stranger-policy**: чат вне allowlist → ноль send, одинаковое
  молчание (оракула наличия бота нет); лог только `{chatId}` — текст
  и username чужих не логируются.
- **Проекция профилей** в фасаде: id/name/status — никогда profile_path,
  credentials, fingerprint.
- **Документация**: `docs/API.md` + `.en` + `.zh` — раздел команд,
  allowlist-auth, 401-halt, процедура компрометации токена, явные
  «нет» среза 3.
- Тесты: `tests/unit/notify-commands.test.js` (14 — контент команд,
  caps, хинт, тишина, truncate, secret-grep, read-only facade),
  `tests/unit/notify-telegram.test.js` (27 — было 16; +offset, дедуп
  ределивери, backoff-лестница с фейковыми часами, cap 60с, stop во
  сне, 401-halt + reload, stranger без текста в логе),
  `tests/unit/automation-v1.test.js` (25 — +listRecentRuns allowlist).
  Живой Telegram не используется (только мок fetch).

### Added (WMM-20261014-01: Telegram-уведомления one-way, порт MM P-4, срез 1)

- **In-process реестр событий** `src/notify/events.js`: `on/emit/off`,
  синхронный fan-out, изоляция исключений подписчиков (чужой throw не
  роняет эмит и других подписчиков), без хранения истории; process-wide
  singleton `getEventRegistry()` для эмиттеров без инъекции (tick-catch).
- **Две эмиссии**: `run.finished` из терминальной ветки `_finalizeRun`
  (`automation-v1-executor.js`, после `markRun`, до `_drainChildren`;
  ранний выход для уже-терминальных не эмитит — идемпотентность; single
  legacy-путь эмитит после своего `markRun`) и `scheduler.tick_failed`
  из catch тика (`scheduler-v1-integration.js`, рядом с существующим
  logger.error — поведение лога сохранено).
- **`src/notify/telegram.js`**: raw Bot API (ноль npm-зависимостей),
  только `sendMessage` (long polling/команды/кнопки — срезы 2–3);
  `start()/stop()/reload()`; endpoint — константа `https://api.telegram.org`
  (единственная точка выхода в src/, SSRF-guard); allowlist chat_ids из
  серверного конфига; дедуп `Set(runId+status)` cap 1000 FIFO; ошибки
  сети/API обрезаются (≤200 символов) и никогда не содержат токена;
  уведомления best-effort — сбой не роняет executor/scheduler.
- **Settings**: `GET/PUT /api/settings/automation` += `telegram_enabled`,
  `telegram_has_token` (токен write-only, в GET никогда), `telegram_chat_ids`
  (CSV/массив, ≤20, `^-?\d{5,20}$`); пустая строка токена в PUT = явный
  сброс (задокументировано); после записи best-effort `telegram.reload()`
  (паттерн `notifyQueueConfigChanged`). Без токена/выключено — ноль
  сетевых вызовов.
- **Lifecycle**: `start()` из `bootstrap.js` рядом со стартом шедулера
  (no-op при выключенном/без токена), `stop()` на shutdown-пути
  (`createShutdownHandler`, перед teardown рантайма).
- **Bugfix рядом (в scope)**: `createSystemConfigQueries` экспортирует
  `delete`, а не `del` — PUT cloakbrowser-version и новый сброс токена
  роняли 500 при удалении ключа; исправлено в обеих точках.
- **Схема БД без изменений** (kv-ключи `telegram_enabled`,
  `telegram_bot_token`, `telegram_chat_ids`). Rollback: модуль не
  стартует, ключи безвредны; токен стереть вручную
  (`DELETE FROM system_config WHERE key='telegram_bot_token'`).
- Тесты: `tests/unit/notify-events.test.js` (9),
  `tests/unit/notify-emission.test.js` (5),
  `tests/unit/notify-telegram.test.js` (16 — ноль-вызовов, allowlist,
  grep-секреты в сообщениях и логах, дедуп, reload, stop),
  `tests/unit/settings-telegram.test.js` (12),
  `tests/unit/notify-tick-emission.test.js` (3). Живой Telegram в тестах
  не используется (только мок fetch).

### Added (WMM-20261013-03: внятные ошибки сохранения профиля, порт MM P-3)

- **CP-проброс `EMAIL_ALREADY_ASSIGNED`**: ветка в `sendProfileError`
  (`src/control-plane/routes.js`) до generic 409 — upstream-код сохраняется,
  `details` проходят закрытый allowlist (`email`, `owner.id`, `owner.name` —
  только непустые строки, иначе поле опускается; секретам неоткуда взяться),
  audit `email_conflict`. Остальные 409 без изменений → `PROFILE_CONFLICT`.
- **GUI-интерсептор**: `extractError` (`gui/src/renderer/api/client.js`)
  аттачит `details` в нормализованную ошибку (опционально; поведение
  остальных мест 1:1).
- **Общий хелпер** `gui/src/renderer/utils/profile-errors.js`: чистая
  `formatProfileSaveError` (дубль → «Email уже занят аккаунтом "<name>"
  (<email>)», иначе текст сервера + первая 400-деталь; технические коды в UI
  не попадают) + `showProfileSaveError` (message.error). Обёртки всех путей
  сохранения: `handleSave`/`handleOneClick` (`Profiles.vue`, модалка
  остаётся открытой, `modalOpen=false` только в try) и `BatchImportModal.vue`
  (инлайн через `format`, без двойного показа). i18n `profiles.emailConflict`
  + `saveErrorFallback` в ru/en/zh.
- **Backend без изменений**: `src/db/`, `src/api/profiles.js`,
  `profile-email.test.js` не тронуты (runtime 409 с details уже был).
- Rollback: удаление ветки/хелпера/обёрток возвращает тишину дубля
  (деградация к текущему, данные не затрагиваются).
- Тесты: `tests/unit/profile-save-errors.test.js` (12),
  `tests/unit/gui-profile-save-errors.test.js` (5, source-контракт),
  3 интеграционных в `control-plane-profiles.test.js` (409+details,
  кривые details, regression generic 409).

### Added (WMM-20261013-02: фоновая проверка прокси при распределении, порт MM P-1)

- **Фоновая операция preview-check** (`src/services/proxy-distribute.js`):
  in-memory реестр операций (single-flight) + воркер-пул шириной
  `proxy_check_parallel` без новых зависимостей. `POST /preview` → 202 за
  миллисекунды, poll `GET /:id` с монотонными счётчиками
  (инвариант `checked == working + failed`), `POST /:id/stop`
  (идемпотентно), бюджет `ceil(N×10с/parallel)+60с` → `truncated:true`.
  Инжектируемый checker-seam: тесты гоняют стабы, живых вызовов
  `api.ipify.org` в тестах нет. Персист `is_active/last_ip` (+type fix-up),
  timezone в preview не вызывается.
- **Runtime-роутер** `/api/internal/distribute` (5 операций, Bearer
  глобальный): 409 `ALREADY_RUNNING` несёт `operation_id` топ-полем
  (GUI-интерсептор отбрасывает details), 404 `NO_DATA`/`NOT_FOUND`,
  синхронный `apply` с subset-валидацией (порт legacy-цикла без сети).
- **CP `/api/v1`** — пять зеркальных операций (сессия, CSRF на POST,
  строгий zod, allowlist-сериализаторы): 202 passthrough, 409
  `DISTRIBUTE_ALREADY_RUNNING` + топ-`operation_id`, 404
  `DISTRIBUTE_NOT_FOUND`, 400 `INVALID_PROXY_INPUT`, fallback 503.
  Gateway: `RUNTIME_DISTRIBUTE_OPS` + `requestDistributeRuntime`
  (строгий UUID v4, allowlist путей/методов, bounded JSON).
- **`proxy_check_parallel`** (1..10, дефолт 5) в runtime
  `GET/PUT /api/settings/automation` (оба нейминга, clamp как у лимитов);
  читается на старте операции.
- **GUI**: кнопка «Распределить» (used/all), модалка прогресса
  (`DistributeProgressModal.vue`: poll 1.5с, счётчики, стоп,
  truncated-нотис, resume через `/active` при mount), confirm apply,
  store-акции, i18n ru/en/zh.
- Rollback: операции in-memory, отката данных нет; персист
  `is_active/last_ip` правится обычными средствами. `system_config.
  proxy_check_parallel` после отката игнорируется старым кодом (безвреден).
- Тесты: `tests/unit/proxy-distribute.test.js` (23),
  `tests/unit/control-plane-distribute-gateway.test.js` (9),
  `tests/integration/control-plane-distribute.test.js` (8) + блок
  distribute-кодов в `control-plane-error-contract.test.js` (4) + GUI
  store-акции (5). Grep-регресс: credentials/rotation_url отсутствуют в
  ответах/логах обоих слоёв; `api.ipify.org` не вызывается тестами.

### Added (WMM-20261013-01: profile-data KV для automation-v1)

- **KV-хранилище `profile_data`** в per-user runtime SQLite
  (`profile_id PK FK → profiles ON DELETE CASCADE, value TEXT, updated_at`):
  непрозрачный канонический JSON (лимит 262144 байт UTF-8), runtime не
  интерпретирует. DDL в `createTables` + безусловный ensure
  `ensureProfileDataTable` в `migrateTables` (аддитивно, идемпотентно,
  `integrity_check`/`foreign_key_check` после ensure). Query-слой —
  `src/db/profile-data.js` (`get/upsert/remove`).
- **Три runtime-internal операции** `GET/PUT/DELETE /api/internal/profile-data/:profileId`
  (глобальный Bearer; коды `NOT_FOUND`/`NO_DATA`/`BAD_REQUEST`/`VALUE_TOO_LARGE`;
  PUT-ответ без значения, лог только `{profileId, size}`; листинга нет).
- **Инжекция `profileData` в `context.json`** задачи automation-v1
  (parsed JSON или `null`; fail-closed на невалидной строке —
  `EXECUTION_SETUP_FAILED`). Дочернему Python-процессу Bearer не выдаётся.
- Rollback: откат кода оставляет таблицу безвредной для старого кода;
  ручной rollback данных — `DELETE FROM profile_data` / `DROP TABLE profile_data`
  при остановленном writer.
- Тесты: `tests/unit/profile-data.test.js` (16) + контекст executor в
  `tests/unit/automation-v1.test.js` (3).

### Fixed (WMM-20261011-08: мёртвые system_config ключи stAuto0_path/python_path)

- **Условная миграция удаления мёртвых ключей** (`src/db/schema.js`):
  `dropDeadConfigKeys` в `migrateTables` — pre-check наличия
  `stAuto0_path`/`python_path` (grep-доказано: ноль живых читателей/писателей
  в src/, scripts/, gui/src после slice-2 дропа 10-04), backup-гейт
  (`createSchedulerBackupSync` + `checkBackupIntegrity`, fail-closed как дроп
  10-04) → DELETE двух ключей → integrity_check. Идемпотентно: чистый проход
  — один SELECT, no-op. Живые ключи (`parallel_limit`,
  `global_parallel_limit` — читатели slot-queue/settings) не тронуты
  (вне скоупа с фиксацией причины).
- **Чистка тестовых фикстур**: убраны INSERT'ы мёртвых ключей в
  `tests/integration/api-real.test.js` и
  `tests/unit/browser-zerion-login.test.js`.
- Rollback: значения восстанавливаются из backup вручную (тривиальные
  пути); revert кода без restore оставляет БД чище — допустимо.
- Тесты: `tests/unit/dead-config-keys-migration.test.js` (4).

- **Зонды `migrateAutomationV1Statuses` отвечают ровно на один вопрос**
  (`src/db/schema.js`): task-зонд раньше вставлял строку с
  `run_id='__migrate_probe__'` без родителя — при `foreign_keys=ON`
  (всегда, `src/db/index.js:43`) падал по FK, а не по CHECK, поэтому
  `needsTaskWidening` был `true` на каждом проходе уже-широкой БД и каждый
  старт процесса холосто перестраивал tasks-таблицу (`DROP + CREATE + reindex`;
  с данными — полное копирование). Чистка шла DELETE-ом: краш между INSERT и
  DELETE оставлял мусорные `__migrate_probe__` строки и ломал следующие зонды
  (родитель есть → FK проходит). Теперь оба зонда идут в одном
  `SAVEPOINT probe; ... ROLLBACK TO probe; RELEASE probe`, task-зонд
  использует родительскую строку того же savepoint; при любом исходе —
  ноль строк `__migrate_probe__`, rebuild-путь/semantics fail-closed не
  изменены. Тесты: no-rebuild на пустой wide-БД (FK ON/OFF), 1:1 widening на
  узкой CHECK, отсутствие probe-мусора (`migration-automation`).

### Added (WMM-20261011-02: cron-режим расписаний end-to-end)

- **Парсер cron** (`src/scheduler/scheduler-v1.js`): полная грамматика —
  диапазоны (`1-5`), шаги (`*/15`, `0-23/2`, `1-10/3`), списки и
  комбинации (`1-5,7`), `7` как алиас воскресенья; Vixie-семантика
  dom/dow (OR при обоих ограниченных полях). Границы полей, инверсии,
  `*/0`, шаг без базы, имена (`MON`), 4/6 полей и >64 символов
  отклоняются с прежним контрактом ошибок (`invalid cron expression`).
- **Wall-clock timezone**: новый хелпер `getWallParts` (stdlib `Intl`,
  новых зависимостей нет) — cron матчится против стены IANA-зоны
  расписания; DST-gap пропускается, DST-overlap даёт оба инстанта
  (детерминировано). `nextCronMatch` — day-coarse скан (≤367 проверок
  дня + минутный скан внутри дня) вместо минутного на 31 день.
- **API**: `cronExpr` в runtime create/patch/DTO и CP
  `safeScheduleDto`; строго один режим (cron XOR `timeOfDay`+
  `daysOfWeek`), never-fires ≤366д → `400 INVALID_SCHEDULE_INPUT`;
  валидация дублируется CP (fail-fast) и runtime (defense in depth).
  NOT NULL weekly-полей решён sentinel'ами без миграции
  (`cron_expr IS NOT NULL` — источник истины). PATCH переключает режим в
  обе стороны и пересчитывает `nextFireAt`.
- **CP-local preview**: `POST /api/v1/schedules/preview` → 5 ближайших
  срабатываний (ISO) без БД/каталога/рантайма, та же `requireSession`.
- **GUI**: toggle week/cron в create+edit, cron-поле с примером-плейсхолдером
  и подсказкой, живой debounced preview (400мс) с серверной валидацией,
  колонка таблицы показывает cron или время/дни; i18n ru/en/zh.
- Тесты: грамматика/семантика/DST-матрица (`scheduler-cron-grammar`),
  тик-покрытие cron-цепочки (`scheduler-cron-tick`), API-матрица
  (`scheduler-runtime-api`), preview (`control-plane-automation-v1`),
  store (`gui-schedules-store`).
- **Живой smoke (docker, свежий образ `webmm/user-runtime:wmm-20261011-02-072308`,
  пересборка обязательна — runtime печёт код парсера)**: ICU-in-image
  `77.1` full (Europe/Berlin wall верна); cron `30 9 * * 1-5` Berlin →
  run-now → completed (snapshot pins = sha256 каталога, legacy-таблицы
  отсутствуют, грант released, heartbeat alive); disabled-project create
  → 409; preview: 5 дат (truncated) + пустой Feb-29. Evidence:
  `.smoke-reports/wmm-20261011-02-final.log`, скрипт
  `scripts/smoke-20261011-02.sh`.
- Review-фиксы: семантика флага `truncated` в доке/комменте приведена к
  коду (список достиг PREVIEW_MAX, окно не исчерпано); смешанный PATCH
  (`cronExpr` + weekly) → 400 (CP fail-fast + runtime defense, тестами);
  `nextFireAt` пересчитывается только при смене определяющих полей
  (isActive-only хранит прежнее, как до среза — тест закрыт).

### Changed (WMM-20261011-04: унификация CP-тегов ошибок, каталог кодов)

- **`INVALID_INPUT` → `INVALID_USER_INPUT` (breaking для внешних интеграций,
  контрактная чистка)**: четыре HTTP-точки control-plane — PATCH `/auth/me`
  (nothing to update), operator enable (userId required), operator PATCH user
  (nothing to update) и `users.setLimits` (nothing to update, через
  catch-список operator PATCH) — отвечают `400 INVALID_USER_INPUT`
  вместо generic-`INVALID_INPUT`, нарушавшего конвенцию
  `INVALID_<RESOURCE>_INPUT`. Тексты message 1:1. Внешние интеграции,
  матчившие `INVALID_INPUT`, получат новый код (GUI на кодах не завязан —
  generic display, проверено grep'ом).
- **Fallback неизвестного локального кода: 503 → 500** (`sendRunError` /
  `sendScheduleError`, `src/control-plane/routes.js`): ранее любой
  неизвестный код маппился в `503 RUNTIME_UNAVAILABLE` — баг выглядел как
  «runtime недоступен». Теперь неизвестный локальный код даёт
  `500 { code: INTERNAL_ERROR, message: 'Internal error' }` (оба sender'а);
  genuine `RUNTIME_UNAVAILABLE` остаётся 503, неизвестный upstream
  (`RUNTIME_UPSTREAM`, непонятный статус) — 503 как раньше (апстрим
  действительно недоступен). Явные карты кодов/статусов не тронуты.
- **Audit-имя**: `audit('profile', ...)` (`routes.js`, profileTarget упал)
  → `audit('profile_target_unavailable', ...)` — согласовано с
  `profile_create/get/update/...`; allowlist нет, payload тот же.
- **Каталог кодов ошибок control-plane** в `docs/API.md`: единая таблица
  код → статус → значение по всем публичным CP-ответам + фиксация
  internal flat-shape границы (`{error, code}` в `/internal/*` —
  осознанно не унифицируется). Регресс-якорь для дрейфа контракта.
- Тесты: `tests/integration/control-plane-error-contract.test.js` —
  HTTP-матрица 4 переименованных точек, fallback-синтетика 500 (оба
  sender'а), genuine-паритет (503 upstream / explicit RUNTIME_UNAVAILABLE /
  map spot-check). Проверки §8: vitest (9 failed vs 33 на baseline —
  только pre-existing profile-path/control-plane-profiles), lint 0 errors,
  gui build PASS.

### Fixed (WMM-20261011-03: cronExpr:null в create = отсутствие ключа)

- **Семантика `null` в create выровнена с PATCH/preview**: `cronExpr: null`
  трактуется как отсутствие ключа, а не как значение режима
  (`automation-runtime.js` `schedInputError` + `routes.js` CP-create:
  эффективное присутствие = ключ есть && `!== undefined` && `!== null`).
  Бывшие кейсы: прямой runtime create `{cronExpr: null}` с валидным
  проектом — 503 `RUNTIME_UNAVAILABLE` (TypeError в
  `computeNextFromTimeOfDay`) → детерминированный 400; CP
  `{cronExpr: null, timeOfDay, daysOfWeek}` — 400 → 201 weekly
  passthrough. `undefined`, PATCH (`null` = clear) и preview (`hasCron`)
  не тронуты. Тесты: матрица 2×2 на runtime-слое
  (`scheduler-runtime-api`) и CP gateway e2e
  (`control-plane-automation-v1`).

### Fixed (WMM-20261011-01: scheduler-v1 таблицы создаются с первого прохода)

- **Migration-order quirk закрыт** (`src/db/schema.js`): создание
  `automation_schedules_v1` / `automation_schedule_occurrences_v1`
  (`SCHEDULER_V1_TABLES_SQL` + unique-индекс `uq_occurrences_v1_schedule_planned`)
  вынесено из `migrateAutomationV1Statuses` (widening-ветка) в новый
  безусловный шаг `ensureSchedulerV1Tables`, вызываемый из `migrateTables`
  после v1 if/else, до extensions-ветки. Pre-v1 БД (старый volume,
  минимальная фикстура) за один проход `initDatabase` получают полный
  scheduler-набор; `createSchedulerV1Queries` больше не падает
  `no such table` до первого рестарта. Widening-логика, integrity-чеки и
  прочие ветки не изменены; аддитивный ensure, rollback = ignore.
  Регрессионные тесты — `tests/unit/migration-automation.test.js`
  (quirk-кейс, no-op второго прохода, конструктор queries, widening).

### Removed (WMM-20261010-04: legacy-вывод из эксплуатации, slice 2 — дроп кода и схемы)

- **Legacy automation code deleted** (после freeze slice 1 10-01):
  `src/executor/` целиком (`RunExecutor`, `launcher.js`),
  `src/api/{runs,matrix,projects,schedules,internal-runs,account-setup}.js`,
  `src/config/stauto0-config.js`, `src/scheduler/index.js`. Freeze-проводка
  (`WEBMM_LEGACY_AUTOMATION_ENABLED`, `legacy-automation-flag.js`,
  `legacy-gone-stub.js`, 410-маунты, `legacyAutomationGate`, bootstrap-gates)
  удалена. Legacy-префиксы теперь отвечают дефолтным Express **404**
  (не 410).
- **Slot-queue split**: живое (`acquireProfileSlot`, `processQueue`,
  `notifyQueueConfigChanged`, `removeQueuedGroupsForProfile`,
  `getGlobalParallelLimit`) выделено в `src/services/profile-slot-queue.js`
  (move + rename, поведение 1:1); импортёры переведены
  (`api/internal.js`, `api/profiles.js`, `api/settings.js`). Паритет
  доказан тестами (`profile-slot-queue.test.js`, живые setup-reservation /
  delete-profile / settings-limits пути).
- **Legacy schema dropped** (`src/db/schema.js`):
  `projects`, `project_profile_config`, `runs`, `run_tasks`, `schedules`,
  `scheduled_runs` + индексы + триггеры `update_projects_timestamp` /
  `update_schedules_timestamp`. Миграция `dropLegacyAutomationTables` —
  TS §20: backup-гейт → drop в транзакции → `integrity_check` +
  `foreign_key_check`. Restore-процедура шагами — в `docs/DATABASE.md`.
  Legacy query-factories (`createProjectQueries`, `createRunQueries`,
  `createRunTaskQueries`, `createMatrixQueries`, `createScheduleQueries`,
  `createScheduledRunQueries`) удалены из `src/db/queries.js` и
  `src/db/index.js`.
- **GUI cleanup**: `stores/automation.js` (все методы бросали `LEGACY_GONE`),
  missed-modal в `App.vue`, legacy-хуки `useWebSocket.js`
  (`fetchSchedules/fetchMissed`, `scheduled_run_update`, `schedule_update`),
  views `Automation{Matrix,Runs,History}.vue` + роуты
  `/automation/matrix|runs|history`, `NotAvailable.vue`,
  `AccountSetupModal.vue`, i18n `legacyFreeze.*` и orphan stAuto0-строки
  удалены. v1 Scheduler/Projects flows не тронуты.
- **Settings automation shoulder урезан**: `GET /api/settings/automation`
  возвращает только `{ parallelLimit, globalParallelLimit }` (stAuto0-поля
  удалены); `PUT` принимает только лимиты + queue-notify.
- Тесты freeze-эпохи заменены drop-assert'ами
  (`legacy-drop-asserts.test.js`: 404-матрица, MODULE_NOT_FOUND,
  отсутствие таблиц, grep-proofs).

### Breaking notes (WMM-20261010-04)

- **Bulk account-setup удалён** (`/api/account-setup*` роутер и
  `AccountSetupModal.vue`): фича была мертва с 10-01 (410). Reservation-путь
  `POST /api/internal/profiles/:id/setup-reservation` жив на выделенном
  модуле. Перепроектирование без stAuto0 — отдельный продуктовый срез.
- **Missed-modal удалён** без замены: в v1-концепции missed нет; v1 UI
  использует `Schedules.vue` + `stores/schedules.js`.
- **`WEBMM_LEGACY_AUTOMATION_ENABLED` удалён**: opt-in rollback эпохи
  freeze прекращён. Кодовый rollback — revert коммита; rollback схемы —
  только restore из backup.

### Added (WMM-20261010-03: offer-time policy-check в CP-арбитре — disabled проект не получает грант)

- **CP offer-gate** (`src/control-plane/internal-scheduler-routes.js`,
  `POST /internal/scheduler/offer`): опциональное поле `projectName` в теле
  offer. Когда присутствует — CP применяет политику оператора
  (`buildSnapshot(requireEnabled:true)`, тот же вызов, что create-gate 10-02;
  snapshot выбрасывается) ДО `upsertOffer`. Отказ: `400
  INVALID_PROJECT_NAME` (bad-shape), `404 PROJECT_NOT_FOUND`, `409
  PROJECT_NOT_ENABLED`, `409 PROJECT_UNAVAILABLE` — тело
  `{ error: { code, message } }`, тексты в байт-паритет с manual-путём.
  Отказ детерминирован и идемпотентен: строк в `cp_schedule_offers` /
  `cp_dispatch_grants` 0, hold-окно и слоты не потребляются. Без
  `projectName` — прежнее поведение (201 compat; backstop — tick-gate 10-02).
  Отказ логируется `warn` с `userId/projectName/code` (без путей/секретов).
- **Аддитивная колонка** `cp_schedule_offers.project_name TEXT NULL`
  (`migrateControlPlaneTables`, PRAGMA+ALTER; NULL = pre-projectName-эра,
  backfill не нужен, индекса нет). `upsertOffer` пишет `projectName`
  (insert + re-offer refresh-ветка — old→new runtime переход фиксирует имя);
  SELECT `arbiterStep` включает колонку (audit/наблюдаемость, решения не
  читают). Runtime DB и `automation_schedules_v1` без миграций; rollback =
  revert кода (колонка игнорируется старым кодом).
- **Клиент + тик** (`scheduler-arbiter-client.js`,
  `scheduler-v1-integration.js`): `offer()` отправляет `projectName` только
  непустой строкой; `occurrenceData` несёт `occ.project_name`; catch-ветка
  тика маппит отказ offer (`{ error: { code } }` и плоский `{ code }`) в
  occurrence `failed` с ТЕМ ЖЕ кодом — `PROJECT_NOT_FOUND/PROJECT_NOT_ENABLED/
  PROJECT_UNAVAILABLE`; всё остальное → `dispatch_failure` как раньше.
  `releaseGrant` не вызывается (грант не выдавался; вызов только в
  `submitRun.finally`), heartbeat-каденс не меняется.
- **Семантика disable/re-enable**: disable проекта оператором →
  следующий тик по его schedule: offer отклонён, occurrence
  `failed PROJECT_NOT_ENABLED`, `grant_id` NULL, heartbeat alive; re-enable →
  автономный `completed` (регрессий нет). Уже выданный грант дорабатывает
  (hold 900с, отмена на середине запрещена архитектурой 07-01).
- Живой smoke (стенд, образ `webmm/user-runtime:wmm-20261010-03`):
  disable→failed→re-enable→completed PASS; pins = sha256 каталога, legacy
  COUNTs 0, гранты 0 active / все released.

### Added (WMM-20261010-02: валидация `projectName` в трёх точках schedule-пути)

- **CP create-time gate** (`src/control-plane/routes.js`, `POST
  /api/v1/schedules`): после shape-проверок, до proxy — server-side
  `buildSnapshot(projectName, { catalogueRoot, policyPath, requireEnabled:
  true })` (тот же `catalogueConfig()`, что manual-путь). Snapshot
  выбрасывается (валидация only). Коды байт-в-байт как manual: `404
  PROJECT_NOT_FOUND`, `409 PROJECT_NOT_ENABLED`, `409 PROJECT_UNAVAILABLE`.
- **Runtime create scan-gate** (`src/api/automation-runtime.js`, `POST
  /api/automation-runtime/schedules`): defense in depth против дрейфа
  каталогов CP↔runtime — `scanCatalogue(catalogueRoot)` (тот же резолв
  `WEBMM_CATALOGUE_ROOT`, что тик). Нет записи → stable `404
  PROJECT_NOT_FOUND`; запись невалидна → stable `409 PROJECT_UNAVAILABLE`.
  Без policy (файл CP-only by design).
- **Tick pre-offer gate** (`src/scheduler/scheduler-v1-integration.js`):
  для каждого occurrence из `driveQueue`, до `acquireGrant` — scan-проверка
  `occ.project_name` (exists && valid). Не прошёл → occurrence `failed` с
  `errorCode PROJECT_NOT_FOUND | PROJECT_UNAVAILABLE`, `continue` — грант не
  берётся, executor не трогается, слоты/лимиты/hold-окно не потребляются.
  Scan на каждый тик (свежесть важнее perf; каталог маленький).
- **CP passthrough** (`sendScheduleError`): upstream runtime-коды
  `404 PROJECT_NOT_FOUND` / `409 PROJECT_UNAVAILABLE` пробрасываются вместо
  схлопывания в `SCHEDULE_CONFLICT`.
- `submitRun` внутри тика не изменён (`requireEnabled:false` — политика
  create-time concern; тик policy-файл не читает и не монтирует). Схема БД
  без изменений (`project_name TEXT NOT NULL` без FK — валидация кодом).
  Ограничение: schedule, созданный при enabled-проекте, исполнится после
  disable проекта (тик политики не видит — CP-only); лечится follow-up
  offer-time check (отдельный срез).
- `run-now` без правок — созданный occurrence проходит тот же tick-gate
  естественным путём.

### Added (WMM-20261010-01: legacy automation freeze, slice 1 — отключение трафика без дропа схемы)

- **Freeze-флаг** `WEBMM_LEGACY_AUTOMATION_ENABLED` (default off): один env-флаг
  (`src/core/legacy-automation-flag.js`), читается один раз на старте процесса
  (не из запроса/БД). `unset/''/'0'/'false'` → freeze; `'1'/'true'` → legacy ON
  (rollback без пересборки образа).
- **410 LEGACY_GONE** (`src/core/legacy-gone-stub.js`): legacy-префиксы
  `/api/projects`, `/api/matrix`, `/api/runs`, `/api/internal/runs`,
  `/api/schedules`, `/api/account-setup`, `GET|PUT /api/settings/automation`
  при default отвечают `410 { error, code: 'LEGACY_GONE', docs }` (тело без
  секретов, лог — только префикс). v1-контракт (`/api/v1/*`,
  `/api/automation-runtime/*`, control-plane v1) и `cloakbrowser-version` /
  `api-token/regenerate` не затронуты.
- **Bootstrap** (`src/bootstrap.js`): legacy `scheduler.start()` и
  `resetStaleTasks` не вызываются при default (лог `Legacy automation
  scheduler skipped (freeze slice 1)`); v1 dispatch loop работает без
  изменений. `deps.legacyAutomationEnabled` для тестов.
- **Executor-deprecate**: `launcher.js` / `executor/index.js` помечены
  `@deprecated`, вход `launchRun`/`resetStaleTasks` логирует
  `frozen: true` для детекта обходов. Grep-регресс-тест allowlist
  (`legacy-freeze-launcher-allowlist.test.js`) против новых импортёров.
- **GUI freeze** (`stores/automation.js`): legacy-методы бросают
  `LEGACY_GONE` до сети (0 http-calls); навигация Matrix/Runs/History уже
  ведёт на deprecation-баннер (i18n ru/en/zh), scheduler-v1 UI не тронут.
- Схема/данные не мигрируются и не удаляются — freeze-before-drop: байт-в-байт
  данные и legacy-код/таблицы сохранены для тривиального rollback (`=1`) и
  slice 2 (дроп — отдельная задача с backup/restore). Rollback: env-флаг +
  recreate рантайма.

### Added (WMM-20261009-04: handoff v1-тика на v1-executor — первый автономный scheduled run)

- **Snapshot-модуль** `src/automation-snapshot.js`: `buildSnapshot(projectId,
  { catalogueRoot, requireEnabled })` вынесен из manual-пути
  `routes.js:1339`. Manual сохраняет policy-гейт (`requireEnabled: true`);
  тик v1 вызывает с `requireEnabled: false` (policy — create-time concern).
  Hash-pins `manifestSha256`/`entrypointSha256` обязательны; клиентский
  snapshot не принимается.
- **Submit seam**: `AutomationV1Executor.submitRun({ snapshot, profileIds,
  maxParallel })` — тонкий публичный делегат к `_submitMulti` (без рефакторинга
  executor). Тик и gateway op используют один внутренний entry.
- **Тик** `scheduler-v1-integration.js` `submitRun`: вместо legacy `launchRun`
  (который всегда падал, `run_id` всегда NULL → `failed execution_failed`) —
  локальный `AutomationV1Executor` submit → backfill
  `occurrence.run_id = automation_runs_v1.id` → bounded poll
  (`manifest.timeoutSeconds + 60с`, каждые 2с) → terminal mapping:
  `completed`→occurrence completed; `partial|failed|timed_out`→failed
  (errorCode ранa, fallback `EXECUTION_FAILED`); `cancelled`→`RUN_CANCELLED`;
  poll-timeout→`EXECUTION_TIMEOUT` (run НЕ убивается). Grant release в `finally`
  без изменений.
- Bootstrap (`src/bootstrap.js`): tick opts больше не передают `launchRun` —
  вместо этого инъектируется `AutomationV1Executor` (`deps.automationExecutor`)
  и `catalogueRoot`. Legacy launcher не трогается.
- Тесты: `tests/unit/scheduler-v1-handoff.test.js` (snapshot-модуль, submit
  seam, полная mapping-матрица terminal, poll-timeout, MANIFEST_* → failed,
  legacy `runs`/`run_tasks` пусты). Обновлены `bootstrap-scheduler-v1` и
  `scheduler-v1-wiring` под новый контракт (executor вместо launcher).
- Живой smoke: `scripts/scheduler-v1-handoff-smoke.sh` + scenario — 10/10
  PASS (autonomous `completed` через v1-executor, run_id backfill,
  hash-pins совпадают, legacy пусты, грант released, heartbeat alive).
  Обновлён `scripts/scheduler-runtime-loop-smoke-scenario.js` (03) под
  executor-контракт (9/9 PASS). Handoff-тесты: teardown дожидается idle
  executor перед закрытием БД (0 unhandled rejections).
- **Docker-proof (WMM-20261009-04 wiring-fix)**: provisioner
  `buildContainerConfig` инжектит `WEBMM_CATALOGUE_ROOT=/automation` (без него
  тик фолбэчился на `/app/automation`, отсутствующий → `PROJECT_NOT_FOUND` на
  каждом scheduled occurrence). Env-пин в `control-plane-provisioner.test.js`
  + unit-кейс «нет env → failed PROJECT_NOT_FOUND». Живой dev-стенд
  (`WEBMM_RUNTIME_IMAGE=wmm-20261009-04`, образ пересобран со свежим тиком):
  автономный `pending→offered→executing→completed`, run_id backfill, snapshot
  hash-pins = `/automation`, legacy `runs`/`run_tasks`/`projects` = 0, грант
  released, heartbeat alive. Лог: `.smoke-reports/scheduler-handoff-docker-proof-*`.
- Доки: `docs/API.md` (пометка), `docs/DATABASE.md` (v1 run-таблицы для
  scheduled). Схема без изменений; rollback `WEBMM_SCHEDULER_V1_ENABLED=0`.

### Added (WMM-20261009-03: wiring мёртвого v1 dispatch loop — старт в bootstrap)

- **Unified default image bumped** `wmm-20261008-01` → `wmm-20261009-03` во
  всех 8 статичных местах (provisioner `RUNTIME_IMAGE`, `scripts/webmm-dev.sh`,
  `.env.example` ×2, `docker-compose.user-runtime.yml`, `docs/DEV.md`,
  `docs/DEPLOY.md`, `scripts/cookie-v1-docker-smoke.sh`,
  `scripts/control-plane-provisioning-smoke.sh`) + pin-тест
  `tests/unit/provisioner-runtime-image.test.js`. Без этого v1-фича была бы
  мертва на дефолтном стенде (старый образ = старый `src/`).
- Provisioner (`src/provisioner/service.js`) печёт в контейнер рантайма
  identity-env: `WEBMM_USER_ID` (валидный userId) + `WEBMM_CP_INTERNAL_URL`
  (default `http://webmm-control-plane:3101`; явный env provisioner-процесса
  имеет приоритет). Мастер-ключ границу контейнера не пересекает.
- `createSchedulerArbiterClient` принимает `runtimeToken` — готовый Bearer
  (provisioner-injected `API_TOKEN`, байт-в-байт совпадает с деривацией
  `deriveRuntimeApiToken`); приоритет над деривацией из мастер-ключа,
  которой в рантайме больше нет. `authHeaders` удалён как мёртвый код.
- Тик v1 (`scheduler-v1-integration.js`) бьёт heartbeat каждый цикл
  (`running` — был submit, `waiting` — видел due-pending, иначе `idle`;
  best-effort, провал heartbeat не валит тик). `pollTimeoutMs`-опция
  (default `POLL_INTERVAL_MS` 30с) для тестов.
- Bootstrap (`src/bootstrap.js`): после старта legacy scheduler стартует
  `createRuntimeScheduler().start()` — только при заданных `WEBMM_USER_ID` +
  `API_TOKEN` (fail-closed вне runtime-контейнера), kill-switch
  `WEBMM_SCHEDULER_V1_ENABLED=0|false` (default ON), `skipScheduler` гасит
  оба; handle v1 останавливается в shutdown рядом с legacy
  (`getRuntimeSchedulerV1`, `src/index.js` проводит результат runBootstrap).
  Фабрика инжектится через `deps.runtimeSchedulerV1Factory` (конвенция
  проекта: тесты не мокают CJS-модули).
- Тесты: env-пины provisioner (userId валиден, CP-URL дефолт + override,
  без новых секретов), Bearer `runtimeToken` без мастер-ключа,
  heartbeat-каденс (idle/waiting/running + best-effort), bootstrap
  start/stop матрица (env-guard, kill-switch, skipScheduler, invalid uid,
  start-failure, shutdown). Проверки: unit+integration 1176 pass
  (5 baseline-фейлов `profile-path.test.js` — предсуществующие, на `a357000`),
  lint 0 errors, build PASS, `bash -n` скриптов PASS.
- Живой smoke (`scripts/scheduler-runtime-loop-smoke-scenario.js` +
  обёртка `scripts/scheduler-runtime-loop-smoke.sh`, встроен как tier в
  `scheduler-arbiter-docker-smoke.sh`): настоящий CP-роутер + настоящий
  arbiter + настоящий runtime scheduler через HTTP — occurrence доходит
  до `completed` БЕЗ ручных offer/grant, `launchRun` вызван тиком,
  грант `released` (`released_at`), heartbeat alive + `idle` на пустой
  очереди, `stop()` идемпотентен. SMOKE RESULT: PASS 9/9
  (`.smoke-reports/scheduler-runtime-loop-20261009-*.log`).
  Образ `webmm/user-runtime:wmm-20261009-03` (id `5929242374ae`)
  пересобран из HEAD с этим `src/` (`COPY src`).

### Fixed (WMM-20261009-03: два dispatch-loop багфикса)

- `scheduler-arbiter-client.pollGrant` использовал generic `api()`, который
  бросает на любом `!res.ok`. Роутер `/internal/scheduler/poll` штатно
  отвечает `404 NO_GRANT`, пока арбитр не выдал грант (нормальное ожидание
  offer→grant), из-за чего `acquireGrant` падал и тик помечал occurrence
  `failed` вместо ожидания. Исправлено: 404 маппится в `null` (ждать
  дальше), реальные ошибки (500 и пр.) по-прежнему бросают. Unit: 404→null,
  500→throw.
- Offered-occurrence застревало (доказано живым Docker-стендом):
  `getDueOccurrences` фильтрует `status='pending'`, поэтому occurrence в
  `offered` не попадал в выборку следующего тика; арбитр (каденс 5с) выдавал
  грант после acquire-окна (30с) — offer оставался `offered` навсегда и держал
  слот. Добавлен `getOfferedOccurrences` + тик ре-драйвит `offered`
  (re-offer идемпотентен через `UNIQUE(schedule_id, planned_start_at)`).
  Unit: re-drive offered → completed.

### Docker proof (WMM-20261009-03 §8/§9.1)

- `scripts/scheduler-dispatch-docker-smoke.sh`: изолированный стенд
  (disposable provisioner fixture + control plane с read-only host `src`
  mount + user-runtime из `wmm-20261009-03`, clean CP DB) — schedule +
  run-now через API → occurrence доходит до terminal АВТОНОМНО (без ручных
  offer/grant), `/api/v1/dispatch/status` heartbeat alive (running),
  `cp_dispatch_grants.released_at` set, рантайм-лог
  `Runtime scheduler v1 started`. SMOKE RESULT: PASS 15/15
  (`.smoke-reports/scheduler-dispatch-20261009-*.log`).

### Known issues (WMM-20261009-03, НЕ исправлены — out-of-scope §2/§10)

- `launchRun(run_id=null)` для run-now: run-now создаёт occurrence с
  `run_id=null`; submit вызывает `launchRun(null)` → «Run not found» →
  occurrence `failed` (`execution_failed`). Живой стенд воспроизвёл;
  dispatch loop при этом отработал полностью (offer→grant→submit→release).
  Отдельный баг-репорт.

### Added (WMM-20261009-02: hold/heartbeat API + индикаторы арбитра)

- Read-only dispatch-статус без смены схемы: `GET /api/v1/dispatch/status`
  (свои active-гранты с `holdUntil`/`profileId`, свой heartbeat+alive, слоты
  used/max, paused, лимиты) и `runners[]` в `GET /api/v1/operator/dispatch`
  (admin). UI: hold-обратный отсчёт в drawer occurrences (матч по `grantId`,
  1с тик, деградация без гранта), runner-плашка в Schedules, таблица liveness
  у админа; i18n-блок `dispatch` en/ru/zh.

### Added (WMM-20261009-01: grant-индикаторы в Scheduler UI)

- Occurrences drawer показывает dispatch-стадии арбитра из имеющегося `occDto`:
  бейдж статуса (7 значений + fallback через чистую `occStatusMeta()`),
  блок гранта (`grantId`/`grantedAt`), `runId`, `attempts`, `errorCode`;
  в таблице — колонка `queue` со счётчиками (`store.occCounts`, best-effort
  добор, один упавший schedule не роняет load). Только GUI + i18n
  (12 ключей en/ru/zh); бэкенд не тронут.

### Fixed (WMM-20261009-01: scope-решение владельца — occurrences recent-50)

- `GET /schedules/:id/occurrences` отдавал только `pending` (`getPendingBySchedule`),
  и drawer физически не мог показать offered/granted/terminal стадии:
  добавлен `getRecentBySchedule` (последние 50 по `updated_at`, без фильтра
  статуса, тот же `occDto`). Тик/run-now/cancel и схема без изменений.
  Образ `wmm-20261008-01` пересобран под этот фикс (тот же локальный тег):
  digest `sha256:18a5d749d79f2e313b7db2465e133bda9e83531f28ed1542f37ff493c6587547`.

### Fixed (WMM-20261008-01: единый RUNTIME_IMAGE-дефолт)

- Один дефолтный тег `webmm/user-runtime:wmm-20261008-01` (собран из HEAD,
  digest `sha256:4d6766766128bd219bc880a9bb32ae1dd164632c704f15642a886a51d423e1eb`,
  внутри запечён свежий `src/` с host-root binds, Pids 4096 и scheduler-арбитром)
  вместо пяти рассинхронных (`wmm-20260919-03` в provisioner, `wmm-20260926-02r3ui`
  в dev-стенде и др.): `src/provisioner/service.js`, `scripts/webmm-dev.sh`,
  `.env.example` (×2), `docker-compose.user-runtime.yml`, `docs/DEV.md`,
  `docs/DEPLOY.md`, статичные смоки `cookie-v1` и `control-plane-provisioning`
  (последний остаётся гардированным). Env-override `WEBMM_RUNTIME_IMAGE` /
  `WEBMM_IMAGE_TAG` сохраняет приоритет. Добавлен pin-тест
  `tests/unit/provisioner-runtime-image.test.js` (4/4) против молчаливого
  расхождения. Проверки: unit 1128 passed + 5 предсущих win-path `profile-path`
  (scheduler-arbiter load-flake при loadavg ~10 — доказан и на чистом дереве),
  provisioner-integration 16/16, lint 0 errors, GUI build PASS,   `bash -n` чистый.
  Живой dev-стенд без override: PASS — ensure → running на
  `wmm-20261008-01`, browser start/status/stop/delete зелёные
  (`.smoke-reports/runtime-image-dev-stand-20261009-003118.log`).

### Added (WMM-20261007-04: ensure-рантайм в Profiles)

- Self-service кнопка «Запустить рантайм» в баннере Profiles при
  `RUNTIME_NOT_READY`: `profiles.js ensureRuntime()` →
  `POST /api/v1/runtime/ensure` (timeout 70с) + опрос
  `GET /api/v1/runtime` до `running` (`waitForRuntimeRunning` 36×5с —
  ensure обычно отвечает `starting`, registry синхронизируется только
  опросом), `ensuring`-флаг, после успеха `fetchAll()`, ошибки
  `[code] message`. Проверки: контракт 6/6, lint 0 errors, build PASS,
  живой redraw PASS (баннер ушёл на t+15с, скриншоты до/после).
  Бэкенд не тронут.

### Fixed (WMM-20261007-03: guest-safe shell)

- Гость на `/login` видит только форму: меню, Settings, WS-статус и футер
  скрыты без сессии. Из Settings удалена мёртвая automation-карточка
  (legacy `PUT /api/settings/automation` → 404). Проверки: lint 0 errors,
  GUI build PASS, живой redraw 9/9 со скриншотами.

### Added (WMM-20261007-02: Scheduler CRUD UI)

- Экран расписаний на public v1 API: `Schedules.vue` (таблица, create/edit
  модалки, occurrences-drawer с run-now/cancel, пикеры проекта/профиля),
  `schedules.js` store, роут `/automation/scheduler`, пункт меню Scheduler,
  i18n en/ru/zh. Проверки: store-контракт 5/5, lint 0 errors, GUI build
  PASS, живой redraw 6/6 со скриншотом.

### Added (WMM-20261007-01: host-arbiter scheduler)

- Per-user `manual_limit/scheduled_limit` (default 1/1, admin-only) + глобальные
  слоты `max_concurrent_runtimes` (default 2, `PUT /operator/dispatch`);
  Admin Users UI: колонки/формы лимитов + блок dispatch N.
- Offer/grant/heartbeat диспетчеризация: runtime tick вычисляет due и offer-ит
  только ids, CP-арбитр раздаёт гранты FIFO + round-robin с load-gate
  (poll/sleep 30с, heartbeat 30с, hold/reclaim 900с); offer без гранта executor
  не стартует. Ручной `POST /api/v1/runs` требует грант живьём (`409
  MANUAL_QUOTA_EXCEEDED { used, limit }`, `429 DISPATCH_BUSY`, `503
  DISPATCH_PAUSED_OVERLOAD`).
- Public v1 schedules API через scheduler-gateway (`GET/POST/PATCH/DELETE
  /api/v1/schedules*`, occurrences, `run-now`, `occurrences/:id/cancel`;
  `missed: skip|run_once`, `UNIQUE(schedule, plannedStartAt)`, ошибки
  `SCHEDULE_*`); runtime endpoints + `RUNTIME_SCHEDULER_OPS` allowlist (HMAC,
  fixed ops, без host/path input). Ручной гейт считает живьём (hold 900с —
  только scheduled-гранты): первый tier-3 поймал сериализацию сиквенса
  hold-моделью (`manual lease conflict` FAIL), исправлено на live-подсчёт
  через `GET /runs/active`.
- Проверки: scheduler suites 48/48 (arbiter 13, v1 13, schema 9, manual-gate 6,
  runtime-api 7), live-сценарий 16/16 (4 юзера+N=2→гранты 2, round-robin, 409,
  heartbeat, reclaim, load-gate pause, restart без дублей),
  `scripts/scheduler-arbiter-docker-smoke.sh` PASS 3/3 (tiers 1-2 + regression
  `automation-v1` 29/0 на fresh образах, вкл. lease-conflict и quota),
  Admin Users redraw 5/5 в живом браузере (headless chromium, CDP).

### Added (WMM-20261006-01: admin users/quota + host-root storage)

- Единый `WEBMM_HOST_ROOT`: control-plane DB/policy, shared `/automation` и
  per-user `data/logs/config` — binds (`<ROOT>/users/<suffix>/...`, суффикс из
  `userId`); named volumes удалены, хост-директории provisioner не удаляет.
- `cp_users.max_profiles` (default 10, `NULL`=безлимит только admin) +
  enforcement `409 PROFILE_QUOTA_EXCEEDED { used, limit }` на создании
  профилей (fail-closed 503 при недоступном runtime).
- Operator API: `GET /operator/users`, `enable`, `PATCH
  /operator/users/:userId`, self-service `PATCH /auth/me`; Admin Users UI
  `/admin/users` (таблица, create/edit/enable/disable, used/limit).

### Added (WMM-20261002-01: runtime spawn headroom and start-failure diagnostics)

- `PidsLimit: 1024 → 4096` для user runtime (`src/provisioner/service.js`;
  ~300–500 pids/threads worst case при двух конкурентных холодных Chromium,
  запас ~8×, bound сохранён). Контракт-тест обновлён.
- Smoke-диагностика `spawn_env` (`pids.current/max`, zombies, X11-сокеты,
  `/tmp`+`/dev/shm` usage, OOMKilled): baseline, pre-multi, on-failure.
  Первый же замер убил PID-теорию (`15/4096, zombies=0, oom=false`).
- Рантайм больше не немой в проде: default Pino-логер в композиции;
  майлстоуны цепочки (`xvfb/browser/x11vnc/websockify` + elapsedMs);
  warn-лог отказа с `component/code/signal/elapsedMs`; bounded (4 KiB)
  redacted stderr-tail умершего компонента (заодно draining pipe-буферов).
  По пути исправлен порядок захвата детали (`_abortAttempt` стирал её).
- Корень late-run `BROWSER_START_FAILED`: Crashpad handler не стартует
  (`--database is required` + `socket reset`), браузер падает в SIGTRAP
  ~1.7с. Фикс: `--disable-crash-reporter --no-crash-upload` в `_buildArgs`
  (не трогает fingerprint/sandbox/CDP; закрывает exfil дампов памяти).
  Доказано быстрыми циклами: **30/30 старт/стоп OK**, 120 майлстоунов,
  ноль crashpad/SIGTRAP. Финальное доказательство — полный smoke (в работе).
- Тесты: `local-xvfb-runtime` 35/35 (detail/milestone/tail/default-logger),
  `browser-start-await` + `automation-v1` без регрессий; lint 0 errors.
- Приёмка: полный Linux Docker smoke **26/26 PASS** (включая multi
  lease-conflict: `timed_out:LEASE_WAIT_TIMEOUT` + `completed` → `partial`);
  пик `pids.current` 123/4096, zombies 0, OOMKilled false; в `core.log` —
  36 стартовых майлстоунов, ноль crashpad/SIGTRAP/`Local browser start
  failed`. Корень late-run смертей доказан и устранён: root-owned 755
  `$HOME/.config` делал Crashpad-БД незаписываемой → SIGTRAP; фикс
  `uid/gid` в tmpfs опциях (живое доказательство: рестарт перестал убивать).

- `POST /api/v1/runs` accepts `{ projectId, profileIds[], maxParallel? }` (or legacy
  `{ projectId, profileId }`); creates one Run + N RunTasks atomically with a shared
  manifest snapshot. `MAX_TASKS_PER_RUN = 10`; `maxParallel` hint clamped to
  `MAX_PARALLEL_LIMIT` (10), default 2; effective parallelism =
  `min(maxParallel, globalCap)` where `globalCap = WEBMM_AUTOMATION_MAX_PARALLEL`
  (default 2 — host-specific policy for full Xvfb+CloakBrowser instances, not a
  capacity SLO).
- Control plane preflights every profile (`getProfile`); `PROFILE_NOT_FOUND` for
  foreign/absent UUIDs creates no run. Duplicates, oversize sets and non-integer
  `maxParallel < 1` → `400 INVALID_RUN_INPUT`.
- Executor `AutomationV1Executor.executeMulti()` — worker-pool with
  `min(maxParallel, globalCap)` slots, `waiting_lease` transitions for busy profiles,
  per-task browser lifecycle via existing `_runTask` path (CDP only after
  readiness), deterministic run aggregation (`completed/partial/failed/cancelled`).
- `safeRunDto` extended with always-present `maxParallel` + `tasks[]` (task DTOs
  with `taskId/profileId/status/exitCode/timestamps/failure`); task failures
  bucketed to `PUBLIC_RUN_FAILURES`; internal states (`waiting_lease`,
  `starting_browser`, `cancelling`) never published.
- Additive SQLite migration: `max_parallel` column on `automation_runs_v1`; widened
  CHECK constraints (runs: +`partial`,`cancelling`; tasks:
  +`waiting_lease`,`starting_browser`,`cancelling`). Existing 1×1 rows preserved;
  integrity_check + foreign_key_check after migration. FK disabled during table
  rebuild (DROP TABLE would cascade-delete child tasks via ON DELETE CASCADE).
- `scripts/automation-v1-docker-smoke.sh` extended with multi-profile section:
  one Run × N profiles (maxParallel 2), lease conflict (PROFILE_BUSY), cancel
  mid-run idempotent across two rapid cancels, sanitized PASS/FAIL.
- Tests: `tests/unit/automation-v1.test.js` (multi submit, claim/skip scheduling,
  aggregateRun, claim-row identity, public status bucketing, caps 10/2/2,
  cancelling→cancelled, no-spin beat), `tests/unit/migration-automation.test.js`
  (widening preserves 1×1 rows, idempotent, integrity/FK checks),
  `tests/integration/control-plane-automation-v1.test.js` (N-profile submit,
  clamping, duplicate/oversize rejection, preflight, DTO shape).
- `npm run lint` 0 errors; focused suites 49/49 PASS; GUI build PASS.
- Review-фиксы: маппинг внутренних статусов на runtime-границе, claim
  `UPDATE...RETURNING` через `.get()`, single-ownership `_pollLease`, запрет
  client-`snapshot`, cancel-доминирование над `partial`, backstop-sleep против
  100% CPU спина, `runDir/run.log` в `_submitMulti`.
- Приёмка: Linux Docker smoke 20261001-070146 — **25/26 PASS** (multi-create и
  multi-cancel PASS, весь 1×1 регресс PASS). Один FAIL (`lease-conflict`: все
  старты браузеров в конце прогона) передан отдельным runtime-срезом
  (подозрения: PID-лимит/zombie/X11-stale/утечка аллокатора; улики в
  `webmm-fa6206108140-data`).

### Added (WMM-20260930-03: measured browser cold-start readiness budget)

- Server-owned `BROWSER_CDP_READY_TIMEOUT_MS=26000` в
  `src/services/browser-lifecycle.js` (экспорт для тестов; fallback
  `CDP_READY_TIMEOUT_MS` в `current-process-runtime` выровнен): формула
  `ceil(observed_max 20.28s) + margin 5s`, строго выше observed max, ниже
  gateway Start 45s, совместимо с automation fixture 30s. Значение — не
  client input; desktop handoff (endpoint только после verified readiness),
  `context.json`, Python-протокол, лимиты и safe `BROWSER_START_FAILED`
  (один терминал, release lease, scoped cleanup, retry разрешён) не менялись.
- Измерительный режим `scripts/cold-start-docker-smoke.sh
  --measure-samples 10`: один fresh no-cache image set, N независимых
  first-start сэмплов (новый пользователь/runtime + новый профиль, без
  warming), elapsed_ms/min/max, посэмпловый disposal своих runtime-сетей,
  один aggregate PASS/FAIL. Baseline 9/10 (max 20280ms при бюджете 15с);
  верификация дважды 10/10; полный automation-v1 smoke 22/22.
- Self-inflicted Docker IPAM exhaustion (`all predefined address pools have
  been fully subnetted`) от зависших сетей прошлых прогонов: удалены только
  17 собственных debris-сетей (чужие не тронуты), pools verified free.
- Tests: `tests/unit/browser-cold-start-budget.test.js` (6: константа и
  границы, server-ownership, handoff-порядок, exhaustion lease/cleanup/retry,
  изоляция профилей); смежные lifecycle/runtime/automation сюиты 74/74;
  `npm run lint` 0 errors; GUI build PASS.

### Added (WMM-20260930-01: trusted automation single-task execution)

- v1 control-plane/runtime Run routes, additive runtime SQLite records,
  manifest SHA-256 snapshot validation, owner-aware automation lease and
  bounded text log retrieval.
- Fixed Python process contract using `WEBMM_AUTOMATION_PYTHON`, a `0600`
  context file, task-specific writable output and scoped timeout/cancel cleanup.
- Stable private/public error contract: runtime adapter returns
  `INVALID_RUN_INPUT`/`RUN_NOT_FOUND`/`PROFILE_BUSY`/`PROJECT_SOURCE_CHANGED`/
  `PROJECT_UNAVAILABLE`/`RUN_LOG_UNAVAILABLE`; control plane maps them 1:1
  (plus `RUN_CONFLICT`, `RUNTIME_NOT_READY`, `RUNTIME_UNAVAILABLE`,
  `CSRF_FAILED`); public `failure` is a closed code set with
  `EXECUTION_FAILED` fallback; missing fixed interpreter fails safely as
  `EXECUTOR_UNAVAILABLE`/`RUNTIME_UNAVAILABLE`.
- Tests: `tests/unit/automation-v1.test.js` (9), `tests/unit/lifecycle-owner.test.js`
  (4), `tests/integration/control-plane-automation-v1.test.js` (7);
  `npm run lint` 0 errors; GUI production build PASS; v1 Projects view polls
  nonterminal status and shows safe timestamps/failure (i18n en/ru/zh).

### Added (WMM-20260929-01: operator-managed trusted automation catalogue)

- Control-plane модуль `src/control-plane/catalogue-policy.js`: versioned
  manifests `/automation/projects/<projectId>/project.json` (slug,
  bounded JSON 32 KiB, относительный entrypoint внутри project dir,
  symlink/traversal rejection, без загрузки модулей и исполнения),
  глобальный `enabled-projects.txt` в отдельном control-plane-owned root
  (комментарии/дубликаты нормализуются, temp+fsync+atomic rename, ошибка
  до rename сохраняет старый allowlist, чтение fail-closed, optimistic
  `If-Match`/409).
- Три литеральные операции без runtime/provisioner-вызовов:
  `GET /api/v1/projects` (admin|user, только enabled+valid, без
  entrypoint/путей), `GET /api/v1/operator/projects` (admin: все records +
  `enabled/revision/malformed`, bounded safe `code`) и
  `PUT /api/v1/operator/projects/enabled` (admin+CSRF, строго
  `{ projectIds }`, стабильные `INVALID_* / UNKNOWN_PROJECT /
  POLICY_CONFLICT / FORBIDDEN / CATALOGUE_UNAVAILABLE`).
- Web UI: read-only `/projects` для всех и admin-only `/operator/projects`
  (checkbox-полная замена, `role` из `GET /api/v1/auth/me` только скрывает
  навигацию); legacy automation matrix/runs/history/scheduler не включались.
- Deployment: `compose.yaml` bind-mountит обязательный абсолютный host source
  `${WEBMM_AUTOMATION_ROOT}` как `/automation:ro` в control
  plane, который provisioner монтирует в каждый user runtime (единый
  источник; отдельного named volume нет), плюс control-plane-only
  `control-plane-policy:/var/lib/webmm/policy`
  (`WEBMM_CATALOGUE_ROOT`, `WEBMM_CP_POLICY_PATH`); policy mount в runtime
  не передаётся. Review-фикс `8a24e9c`: относительные
  `WEBMM_CATALOGUE_ROOT`/`WEBMM_CP_POLICY_PATH` отвергаются до `resolve()`,
  file и directory fsync игнорируют только documented unsupported ошибки
  (`EPERM`, `EINVAL`, `ENOTSUP`, `EOPNOTSUPP`): Windows EPERM больше не
  превращает успешный PUT в 503, но Linux `EIO`/`ENOSPC` до rename прерывают
  write и сохраняют старый allowlist; stale tmp sibling подчищается, корневой
  `npm run build` собирает GUI в `gui/dist/index.html`; обязательный
  `WEBMM_AUTOMATION_ROOT` теперь absolute и передаётся как один и тот же
  Compose bind source/startup marker и provisioner env.
- Tests: `tests/unit/catalogue-policy.test.js` **11/11**,
  `tests/integration/control-plane-catalogue.test.js` **4/4**, GUI
  production build PASS, scoped Linux Docker smoke
  `scripts/catalogue-policy-docker-smoke.sh` **20/0 PASS** на чистом
  `webmm/control-plane:wmm-20260929-01` (admin update, user filtered list,
  restart persistence, invalid rollback, stale 409, :ro source + отсутствие
  policy в runtime-shape; evidence только с IDs/counts).

### Added (WMM-20260928-02: безопасная v1 миграция profile cookies)

- Пять owner-scoped операций `GET /api/v1/profiles/:profileId/cookies`,
  `POST .../cookies/import`, `GET .../cookies/export/json`,
  `GET .../cookies/export/netscape`, `DELETE .../cookies` через control plane
  только в runtime session-пользователя (сессия обязательна, мутации + CSRF,
  canonical UUID, без query/generic proxy; чужой profile — `404
  PROFILE_NOT_FOUND`; неготовый runtime — `409 RUNTIME_NOT_READY` без upstream
  и без автостарта).
- Runtime-приватный адаптер `src/api/cookies-runtime.js` (`/api/cookies-
  runtime/*`, Bearer через global authMiddleware): строгий in-memory
  JSON/Netscape парс (`src/cookie/parse-cookies.js`, 500 KiB/5000 записей/
  field caps, без записи в tmp/data/log/audit), транзакционная замена очереди
  (`replaceQueue`), export running — CDP, stopped — pending queue, без
  start/stop/reconcile; стабильные `INVALID_COOKIE_INPUT`/`PROFILE_NOT_FOUND`/
  `RUNTIME_UNAVAILABLE` без raw details. Одноразовая CDP queue-семантика
  (`src/cookie/inject.js`) и lifecycle (lease/noVNC/provisioning) не менялись;
  legacy `src/api/cookies.js` остался in-runtime материалом и не публикуется.
- `CookieImportModal` переведён на v1 session/CSRF client без legacy fallback,
  local preview с 500 KiB guard, safe ошибки без `console.error` ответов.
- Tests: `tests/unit/cookie-import-parse.test.js` **8/8**, новый
  `tests/unit/cookies-runtime-adapter.test.js` **8/8**,
  `tests/integration/control-plane-cookies.test.js` **5/5** (allowlist, CSRF,
  A/B isolation, atomic replacement, stopped/running export, redaction);
  legacy `cookie*.test.js` + `control-plane-profiles.test.js` **55/55**,
  `control-plane-*.test.js` **81/81**, `profile-launch` переведён на
  target-контракт, GUI production build PASS, full suite
  (`npm test`, Linux 7.1.9-arch1-2, node v26.8.1): **1213 passed / 7 skipped /
  5 failed** — все 5 в предсуществующем `tests/unit/profile-path.test.js`
  (те же 5 на чистом дереве; слайс регрессий не добавляет). Full suite не
  называется зелёным. Windows baseline по внешнему отчёту: дополнительно 3
  failures в `tests/unit/provisioner-socket.test.js` (тест дёргает
  `process.getegid/getuid`, отсутствующие на win32, плюс unix-socket
  timeout); на Linux эти 3 проходят; продуктовый код (`typeof`-гарды в
  `src/provisioner/service.js`) слайсом не тронут.
- Fresh-image Linux Docker smoke: базовый
  `scripts/control-plane-provisioning-smoke.sh` на
  `webmm/user-runtime:wmm-20260928-02` + `webmm/control-plane:wmm-20260928-02`:
  **104 PASS / 5 FAIL** — та же сигнатура, что до изменения (первый browser
  start A, `container remove 409` на recreate, каскадный `RUNTIME_NOT_READY`);
  cookie-зона им не затронута. Новый scoped
  `scripts/cookie-v1-docker-smoke.sh` (цепочка control-plane image без bind
  mounts → свежий runtime → 5 ops, isolation, guards, отсутствие
  `cookies_*.txt` в live `/tmp`): **27/27 PASS** в двух прогонах, cookie values в evidence
  отсутствуют.
- Live-цепочка running browser → v1 export → CDP подтверждена на свежих
  образах (runtime digest `sha256:23c139c5…`): browser-level CDP CloakBrowser
  chromium-146 не предоставляет `Network.setCookies/getAllCookies`, поэтому
  `src/cookie/inject.js` (`applyCookiesToCdp`, `getCookiesFromCdp`) переведён
  на `Target.attachToTarget`-сессию page target (`about:blank` — только для
  apply на старте; export вкладок не открывает; one-shot семантика и
  count-only лог сохранены). Вживую: import 200, start 200 running, export
  running 200 с обеими cookies, очередь потреблена, stop/clear/remove —
  норма; scoped smoke **33/33 PASS**, evidence без values
  (`.smoke-reports/cookie-v1-ck-smoke-20260927-185311-3250273.log`).

### Added (WMM-20260928-01: extension catalogue hardening)

- ZIP с explicit directory entries и single enclosing directory принимаются
  без ослабления traversal/symlink/hardlink/size/count защиты; wire-отклонения
  (traversal, absolute/drive/NUL/control paths, symlink mode, malformed
  manifest, entry/file/total limits) не публикуют пакет и не оставляют staging
  residue.
- Non-destructive adoption валидных pre-existing package directories в SQLite
  с сохранением safe legacy ID, manifest metadata, `.enabled` и profile
  assignments; unknown/invalid каталоги не публикуются и не удаляются,
  `profiles.extensions` JSON не переписывается.
- Канонический `content_sha256` пакета (аддитивная nullable колонка,
  идемпотентная миграция с integrity/foreign-key checks, backfill после
  containment/lstat проверок); mismatch/missing manifest/escape переводят
  запись в `invalid` + disabled и исключают её из launch/CDP, включая проверку
  в `resolve()` на launch gate. Toggle `.enabled` digest не инвалидирует.
- Public v1 API/DTO/error codes без изменений; tenant/Docker/auth архитектура
  без изменений; outbound network не добавлялся.
- Tests: `tests/unit/extensions.test.js` **25/25** (wire security, adoption,
  integrity, backfill, DTO redaction, migration), control-plane gateway bounds
  и A/B isolation в `control-plane-profiles.test.js` **17/17**.
- Final fresh-image Linux Docker smoke (runtime image
  `webmm/user-runtime:wmm-20260928-01`, control-plane `--no-cache` rebuild):
  **104 PASS / 5 FAIL** в двух прогонах. Все extension-проверки зелёные; 5
  FAIL — только forced-stop/recreate/reconcile stage (`Docker request timeout:
  POST /containers/create`, `Container removal did not settle`, `Docker
  container remove failed with status 409`, каскадный `RUNTIME_NOT_READY`).
  Граница provisioner/Docker этим изменением не затронута (diff: только
  extension catalogue, аддитивная DB-колонка, тесты, docs) — внешний блокер
  перегруженного Docker host, не регрессия slice. См. `TASK.md`.

### Added (WMM-20260927-01: v1 user extension catalogue)

- Owner-scoped v1 extension catalogue: bounded raw ZIP upload, manifest
  metadata DTO, enable/disable and reference-protected delete through the
  session-derived runtime gateway. Paths, archive content and checksums are
  never public API fields.
- Runtime SQLite extension metadata, atomic staging/publish and launch-time
  valid+enabled catalogue resolution. Legacy Store, URL, local-path and
  assign-all surfaces are unmounted.
- Final fresh-image Linux Docker smoke: **109 PASS / 0 FAIL**.
- Two earlier intermittent forced runtime recreate failures are recorded as an
  un-attributed follow-up; the accepted final smoke is the evidence for this
  slice and does not classify their cause.

### Added (WMM-20260926-03, ACCEPTED: fast Docker development workflow)

- `compose.dev.yaml` overrides only the existing control-plane service with
  read-only `src`/entry mounts, a disposable user-owned provisioner fixture
  and real `node --watch`; production `compose.yaml` and Dockerfile remain
  self-contained and unchanged.
- `scripts/webmm-dev.sh` provides scoped `up|logs|status|down|production`.
  It uses temporary per-user secrets with `umask 077`, validates exact
  container ownership and never prunes, deletes volumes or touches foreign
  Docker resources. Cleanup does not depend on a runtime image being present.
- Host Vite proxies same-origin `/api` HTTP and WebSocket traffic only to a
  validated loopback control-plane target. `docs/DEV.md` and developer rules
  define the fast-loop versus clean-production-acceptance boundary.
- Evidence: live Linux watch reload `PID 13 → 63 → 113` with scoped cleanup;
  focused workflow tests **10/10**. Clean production proof remains the
  unchanged Docker smoke **109 PASS / 0 FAIL** from `51c4e87` because later
  commits modify only dev-only files and tests.

### Added (WMM-20260926-02 rev3, ACCEPTED: user proxy catalogue)

- Owner-scoped `GET|POST|PUT|DELETE /api/v1/proxies*` через существующий
  session-derived, fixed-operation runtime gateway; numeric IDs остаются
  локальными для per-user runtime SQLite, а CSRF, allowlist и `PROXY_IN_USE`
  сохранены.
- Proxy `username/password` — plaintext в isolated per-user runtime SQLite:
  proxy-only encryption, `WEBMM_DATA_ENCRYPTION_KEY`, cipher schema и
  migration/fallback logic удалены. Владелец видит, заменяет или явно очищает
  свою пару; credentials не попадают в logs, audit, errors, URLs, events,
  browser storage или smoke evidence.
- Browser Start сохраняет проверку proxy и передаёт доказанный Phase-0 private
  CloakBrowser argv `--proxy-server=<type>://<user>:<pass>@<host>:<port>`;
  argv никогда не логируется и не экспонируется. Отдельные check, rotation,
  import/export и distribution не добавлялись.
- Финальное доказательство на Linux Docker: implementation SHA
  `446cbb269ea30d95280561c26bc086b74f6d9284`, runtime image digest
  `sha256:afb2318353903c1bf233f1728a6b8a4c832f9e4aad3d4e5913f05eb62e8481cd`,
  `control-plane-provisioning-smoke.sh` — **109 PASS / 0 FAIL**. Подробности:
  `docs/PROXY_CATALOGUE_RESULT.md`.

### Added (WMM-20260925-02 + WMM-20260926-01, ACCEPTED: authenticated noVNC stream gateway)

- One-use 60-second stream tickets, stored only as SHA-256 hashes in additive
  control-plane SQLite migration; session/user/profile/instance binding,
  atomic consumption, bounded cleanup and scoped logout/Stop/disable revocation.
- Same-origin `GET /api/v1/browser-stream` gateway and private Bearer-protected
  runtime bridge. Only the runtime bridge dials its validated loopback
  websockify target; no CDP/VNC/websockify port, target or credential is public.
- Vue noVNC browser view with fresh-ticket reconnect, manual disconnect and
  scoped Stop; `@novnc/novnc` is pinned in the GUI lockfile.
- Tests cover ticket storage, gateway handshake, private bridge binary piping
  and close behaviour. Preliminary Linux Docker smoke from the implementation
  working tree recorded `94 PASS / 0 FAIL`: two isolated streams bridged
  concurrently and replay was rejected.
- WMM-20260926-01 closed review findings: one exact `WEBMM_CP_PUBLIC_ORIGIN`
  is mandatory before public listener startup (HTTPS in production; explicit
  loopback development mode only), and every foreign/query/malformed public
  Upgrade is rejected with bounded `404 + Connection: close` before gateway
  work. Final target Linux Docker evidence on `28a1139` is **94 PASS / 0 FAIL**.
- Accepted evidence: `docs/STREAM_GATEWAY_RESULT.md`.

### Added (WMM-20260925-01, ACCEPTED: launch parity + restart-trap fix)

- `docs/CLOAKBROWSER_LAUNCH_PARITY_RESULT.md`: append-only evidence journal — actual sanitized `docker inspect` manifests (`phase0-compose` vs exact provisioner `buildContainerConfig` body) and the one-change-at-a-time tmpfs matrix on the target Linux Docker host (final image `webmm/user-runtime:wmm-20260925-02`, digest `07abbbc6...`, Chromium `146.0.7680.177.5`)
- Matrix result: tmpfs options are the only unintended manifest difference; all five rows (`provisioner-exact` with `noexec` everywhere, per-dir `exec` variants, plain) reach `running` — the `noexec` hypothesis is refuted, `nosuid` retained, full Docker security boundary unchanged (non-root, read-only root, `CapDrop ALL`, no-new-privileges, seccomp v2, private per-user nets, no browser host ports/socket)
- Variant-1 fix (architect decision, same task): `ensureRuntime()` recreates — never `docker start`s — a stopped exact-owned v1 runtime (exact labels/volumes/network re-verified under the per-user lock, only that container removed, `/data` + `/logs` + network retained, patient verified removal for a sluggish daemon); no image/seccomp/sandbox/topology change. Covers the host-level restart trap (bare stop/start SIGTRAPs Chromium, proven below product control)
- Lifecycle DTO: `updated_at` always ISO-8601 UTC (`src/core/iso-time.js` applied in runtime `toSafeDto` and control-plane serializer, fail-closed on unknown shapes)
- In-container chain probe (`scripts/runtime-chain-probe.js`, both smokes): kernel-attested comm/exe/status/sockets + loopback CDP, never argv (CloakBrowser rewrites titles, argv matching was blind)
- Tests: container-contract pin + 7 provisioner recreate/removal cases (remove+create order, volumes/network preserved, parallel single replacement, foreign untouched, late-DELETE converge, stuck-removal hard fail, 404 race) + iso-time/DTO cases; no BrowserRuntime/route/lease/renderer/version/dependency change
- Acceptance: final implementation `f79ea4810b6cb2ab6ee3193ecc50f88ef0ac6ec0`; target Linux final smoke `control-plane-provisioning-smoke.sh` **93 PASS / 0 FAIL** and `user-runtime-docker-smoke.sh` **19 PASS / 0 FAIL**. Public A/B launch, post-stop recreate, durable lease/reconcile, scoped cleanup, browser-chain/sandbox proof and redaction gates are green.
- Baseline warnings on this host (unchanged, pre-existing): 6 Windows-path unit failures (`profile-path` 5, `extensions` 1 — same on clean tree), lint 0 errors / 73 warnings

### Added (WMM-20260922-03, implementation complete: manual browser lifecycle)

- Control-plane browser slice: `POST /api/v1/profiles/:profileId/browser/start|stop` (сессия + CSRF, тело только `{}`, timeouts Start 45s / Stop 20s) и `GET .../browser/status` (сессия, 5s); `userId`/Bearer/`runtime-<suffix>` только из сессии, registry не `running` → `409 RUNTIME_NOT_READY` без upstream и без автостарта; query/redirect/upgrade/WebSocket запрещены
- `RUNTIME_BROWSER_OPS` + `requestBrowserRuntime` в `runtime-gateway.js` (3 литеральные операции на узкий адаптер `/api/browser-lifecycle/:profileId/{start|stop|status}`, gateway перепроверяет метод/путь, только derived `Authorization/Accept/Content-Type/Connection`, ответы 256 KiB + JSON-валидация + safe-сериализация); наследованный `/api/browser/*` wholesale не публикуется
- Safe DTO `{ profile_id, browser_instance_id, state, updated_at, failure? }` (`starting|running|stopping|stopped|failed`; `failure` только при `failed` с `BROWSER_START_REJECTED|BROWSER_START_FAILED`); stable errors `INVALID_BROWSER_INPUT` (400), `PROFILE_NOT_FOUND` (404, чужой UUID отсутствует), `PROFILE_BUSY` (409), `BROWSER_START_REJECTED` (409), `BROWSER_START_FAILED` (503), `RUNTIME_UNAVAILABLE` (503) — без PID/display/портов/CDP/VNC/argv/путей/credentials/Docker/raw
- Durable lease в runtime-SQLite (`browser_instances` + `profile_leases`, PK-гарант единственности нетерминального lease; ownerId opaque): атомарный acquire до launch, `409 PROFILE_BUSY` без spawn (включая concurrent и automation-fixture), failed-пути с reverse-cleanup + release + сохранением данных + retry, идемпотентный Stop с терминальным коммитом до release, active lease блокирует delete, boot reconcile (до приёма трафика, без pkill/wildcard) селит stale/orphan в safe terminal + release
- Runtime-адаптер `src/api/browser-lifecycle.js` (Bearer, делегат к существующему сервису; Stop уже-остановленного возвращает `200 stopped`-DTO), реестр `createInstance` переиспользует durable ID, bootstrap вызывает `service.reconcile()` после `runtime.reconcile()`
- GUI: `browser` store только на v1 (CSRF через общий клиент, runtime-токенов/URL нет, bounded `waitForSettled`-polling), `Profiles.vue` — Start/Stop по derived-состоянию, компактный safe-статус (`starting|running|stopping|stopped|failed`), i18n `stopping/failed/browserBusy/*Failed/runtimeNotReady` (en/ru/zh); legacy `/api/browser`-вызовов в renderer не осталось; stream/Open-действий нет
- Тесты: durable lease (uniqueness, parallel 1+409, независимость профилей, automation-fixture, stop/status/reconcile/redaction), control-plane slice (сессия/CSRF/409, литеральная цель + derived bearer, injection, маппинг ошибок, redaction сериализатора, gateway-пути), adapter DTO; предшественники зелёные (2 whitelist-обновления под §5.2-DTO; остаются только 6 предсуществующих падений `profile-path`/`extensions` этого хоста — те же на чистом дереве)
- Smoke: секция 6b (+14 проверок: A+B start, safe DTO, foreign `PROFILE_NOT_FOUND`, concurrent 1+409, idempotent scoped stop, CSRF/input guards, forced-stop reconcile→failed + retry, stop→409 + re-ensure) и `IMAGE_REF` по умолчанию `webmm/user-runtime:wmm-20260922-03` (тот же Dockerfile, собран из финального `src`); санитизированная форензика каждой попытки (state/error-code + длительность) и явный FAIL вместо тихой set -e смерти. Реализация и non-launch проверки завершены; незавершённый live launch proof перенесён в WMM-20260925-01, потому что прежняя форензика не сравнила фактические provisioner и Phase-0 compose Docker manifests.
- Regression hunt по поручению (старый vs новый launch path в одном compose-образе/конфиге, санитизированные свидетельства — `docs/BROWSER_PATH_COMPARE_RESULT.md`): (1) Phase-0 smoke на новом образе: 13 PASS, браузерные проверки падают и на старом пути; это зафиксировало симптом, но НЕ доказало environmental root cause, потому что фактический compose manifest не был сопоставлен с production provisioner manifest; закрытие перенесено в WMM-20260925-01; (2) НАЙДЕНА И ИСПРАВЛЕНА настоящая регрессия: новый адаптер не передавал production-модули (`cdpClient/extensionsApi/cookieInject/profileTabs`) и `mmPort` — v1-старты молча пропускали cookies/extensions/autologin/info-tab; теперь паритет с legacy-роутером; (3) НАЙДЕН И ЗАКРЫТ в скоупе pre-existing allocator race: `LocalXvfbAllocator.allocate` делает probe-then-add, параллельные старты получали дубли display/port (поймано живьём: transient X109; `x11vnc exited before readiness`; generic early-exit message неузнаваем для collision-детектора — ретрая нет); фикс — process-wide runtime-start mutex + prompt `PROFILE_BUSY` fast-path в `BrowserLifecycleService` (runtime/provisioner/security не тронуты; порядок локов profile→runtime-start, deadlock-free); доказательство: 3 параллельных old+new раунда (нагрузка хоста 12→41) — все 6 running и стабильны; (4) остаточные failures fail-safe, но их причина до parity-матрицы не считается установленной
- Тесты: +3 (`never overlap runtime.start` для разных профилей через разные инстансы сервиса; `busy promptly with zero spawns`; `parallel stops serialize, lease held in releasing through slow cleanup, single scoped stop`)

### Added (WMM-20260922-02, ACCEPTED: authenticated profile management)

- Control-plane profile slice: только `GET|POST /api/v1/profiles`, `GET|PUT|DELETE /api/v1/profiles/:profileId` (UUID), `POST .../batch` (1..500, 1 MiB), `POST .../regenerate`, `POST .../assign-email`, `GET /api/v1/proxies|extensions` — всё требует сессию (мутации + CSRF), `userId`/Bearer/`runtime-<suffix>` только из сессии, registry не `running` → `409 RUNTIME_NOT_READY` без upstream и без автостарта
- `src/control-plane/runtime-gateway.js`: типизированный `requestRuntime` поверх того же приватного канала (литеральный map `RUNTIME_PROFILE_OPS` из 10 операций, gateway перепроверяет метод/путь, только `Authorization/Accept/Content-Type/Connection`, тела 64 KiB / 1 MiB batch, ответы 256 KiB + JSON-валидация; `RUNTIME_UPSTREAM` vs `RUNTIME_UNAVAILABLE`)
- `src/control-plane/profile-validation.js` (строгие public-схемы, unknown/`profile_path`/fingerprint-поля rejected, пустые секреты rejected) и `src/control-plane/profile-serializers.js` (redaction секретов/путей/PID/endpoint-ов, `has_*` presence-флаги, tags/extensions — массивами, proxy без credentials, extensions без путей)
- Runtime-адаптер без второй CRUD-модели: `PUT /api/profiles/:id` + `queries.update` — трёхстадийная семантика (absent сохраняет, `null` очищает, значение заменяет) для timezone/email/секретов/адресов; смена `platform` — существующая регенерация fingerprint, несвязанные поля — нет; proxy/extension-привязки проверяются только внутри текущего runtime (`404 PROFILE_REFERENCE_NOT_FOUND`)
- GUI: cookie-сессия + CSRF в `api/client.js` (Bearer-совместимость сохранена), `profiles` store только на `/api/v1/*` (blank сохраняет, `null` только по явному clear, `RUNTIME_NOT_READY`-состояние, batch/regenerate/assign-email/reference reads), `ProfileModal`/Accounts/Wallets (presence/clear, без `profile_path` и client-side fingerprint, timezone вручную), `Profiles.vue` (browser/cookies/account-setup/proxy-check скрыты или disabled «not available yet», PID убран)
- Web-boundary P1 fix: `Login.vue` + router guard + store `login/restore/logout` (сессия только через control plane, CSRF в памяти, профили только при `user`); `Authorization`/токен полностью удалены из web-пути (`client.js`, store, Settings, StatusBar, `useWebSocket` следит за `user`); диалог «Batch import» (`BatchImportModal` + `utils/batch-accounts.js`) через `POST /api/v1/profiles/batch`
- Web-boundary P1/P2 fix 2: `GET /api/v1/auth/me` при успехе ротирует CSRF (`sessions.rotateCsrf`, хранится только хэш; прошлый токен умирает) — мутации работают после reload; отложенные Proxies/Extensions/Automation не монтируются (нейтральный `NotAvailable.vue`, в меню только Profiles + Settings); smoke +1 reload-проверка (итог 77)
- Тесты: serializers (все legacy-секреты), validation (unknown/пустые секреты/UUID/batch), runtime three-state update, integration (сессия/CSRF/409 без upstream, фиксированная цель, redaction, injection, A↔B изоляция, reference checks, 409/404/400/503-маппинг, конечность allowlist), profiles store (v1-маршруты, sanitize, `RUNTIME_NOT_READY`); предшественники зелёные (кроме 6 предсуществующих падений `profile-path`/`extensions` на этом хосте — те же на чистом дереве)
- Smoke `control-plane-provisioning-smoke.sh`: +17 profile-проверок поверх принятых 60 (итог 77/77 PASS: concurrent create, per-user списки, redaction + presence, single/batch/update/regenerate/assign-email/stopped-delete, scoped refs без credentials, чужой UUID → 404, CSRF/input/injection guards, stop→409 без автостарта + persist после recreate, B-пир жив, live reload CSRF rotation); отчёт санитизирован
- Остаются следующими задачами: browser lifecycle/lease slice, standalone proxy/extension management, stream gateway/noVNC, cookies/automation UI

### Fixed (WMM-20260922-01 P1: multi-user gateway DNS)

- Shared alias `runtime` убран: на multi-homed singleton Docker DNS для него возвращал один неоднозначный IP — запрос A мог попасть в runtime B (401 → 503). Введён детерминированный уникальный alias `runtime-<suffix>` (серверная деривация из валидированного `userId`, `runtimeAliasForUser`; браузерный ввод невозможен, формат `^runtime-[0-9a-f]{12}$` валидируется; gateway ходит `GET http://runtime-<suffix>:3000/health`)
- Provisioner назначает уникальный alias только в сети данного пользователя (v0→v1 миграция тоже); singleton остаётся подключённым ко всем exact labelled сетям одновременно — никаких ручных docker network disconnect/connect ни в production-коде, ни в smoke
- `reconcileRuntimes` безопасно восстанавливает attach singleton ко всем exact v1-сетям после restart/replacement (exact labels + derived имена; foreign/unlabelled/divergent не трогает, missing/foreign singleton — fail closed); `removeRuntime` по-прежнему disconnect-ит только exact сеть удаляемого пользователя
- Тесты: simultaneous two-user gateway (оба health без переключения сетей, distinct bearers/aliases, alias coincidence fails), alias fail-closed, provisioner distinct-alias + simultaneous attach + reconcile-restore + foreign-net untouched; smoke 60/60 (alias-инвариант, parallel health A+B, stop-peer изоляция, restart с одновременной доступностью)
- Docker socket boundary, HMAC-токен, отсутствие host-портов, exact labels, scoped cleanup и публичный gateway-контракт (кроме hostname derivation) не менялись

### Added (WMM-20260922-01, ACCEPTED: gateway smoke 60/60)

- Authenticated runtime gateway: только `GET /api/v1/runtime/health` (сессия обязательна, `userId` только из сессии, registry `running` иначе `409 RUNTIME_NOT_READY`, фиксированный upstream `GET runtime-<suffix>:3000/health` 5s/16KiB/`Connection: close`/`agent: false`, derived Bearer, успех ровно `200 {"status":"ok"}`, остальное `503 RUNTIME_UNAVAILABLE`; без user/path/host/port-ввода, без legacy proxies/cookies/logs/WebSocket/CDP/VNC)
- Per-runtime credential: `src/runtime-auth.js` (Node `crypto` HMAC-SHA-256 `WEBMM_RUNTIME_AUTH_KEY` + `"webmm-runtime-api-v1\0" + userId`, hex; ≥32 байт энтропии, fail closed; только имя ключа в `.env.example`/`compose`/`docs`)
- Provisioner v1: runtime labels + `webmm.gateway-contract=v1`, `API_TOKEN=<derived>` в Env, уникальный alias `runtime-<suffix>`, singleton `webmm-control-plane` (exact labels) join/disconnect только через allowlisted provisioner; `ensure` идемпотентен (миграция v0 с сохранением volumes/сети, чужое → `RUNTIME_CONFLICT`); `remove` — disconnect-then-delete scoped; `reconcile` восстанавливает только exact singleton attach к принадлежащим v1-сетям
- Control-plane singleton в `compose.yaml` (`container_name`, exact labels, обязательный `WEBMM_RUNTIME_AUTH_KEY`, без runtime-портов); `scripts/webmm-{provisioner,control-plane}.js` требуют ключ (fail closed)
- Тесты: `runtime-auth` (детерминизм/изоляция/короткий ключ), gateway (сессия/409 без upstream/503/изоляция A→B/disabled/CSRF intact/константы), fake-Docker (v1 env/alias/labels + join, foreign singleton reject, reconnect через re-ensure, scoped disconnect, v0-миграция + foreign untouched); legacy provisioner-тесты обновлены под v1 (singleton + токен)
- Smoke `control-plane-provisioning-smoke.sh` 60/60 (прежние 42 + singleton/labels, одновременный `200 {"status":"ok"}` двум пользователям через distinct aliases, no internals, host-недоступность, injection-proof, stop→409 + recreate с data-маркером, restart без дубликатов, v0 + foreign-reject)
- Docs: `docs/API.md` (gateway endpoint/DTO/не-generic граница), `docs/DEPLOY.md` (топология/секрет/reconcile-нота/DNS), `README.md`, `docs/CONTROL_PLANE_PROVISIONING_RESULT.md` (rev gateway, accepted evidence), `ToDo.md`, `CHANGELOG.md`
- Остаются следующими задачами: profile/browser API routing в runtime, browser lifecycle, stream gateway/noVNC, GUI, self-service users

### Fixed (WMM-20260921-01 rev 3, блокеры ревью второго круга)

- Socket permission model: provisioner создаёт socket как `webmm-prov:<shared-group>` mode `0770` (`WEBMM_SOCKET_GID`, default `12000`, fail closed); control plane достаёт его ТОЛЬКО через supplementary group (compose `group_add`); любой другой UID/GID — `EACCES` → `PROVISIONER_UNAVAILABLE`. `deploy/webmm-provisioner.service` + `deploy/webmm-provisioner-tmpfiles.conf` с install-инструкцией
- Воспроизводимый образ control plane: `Dockerfile.control-plane` (pinned base, `npm ci --omit=dev` внутри сборки, non-root 10001, без bind-mount исходников); `compose.yaml` собирает его (проверено без кэша, login/ensure работают из образа)
- Registry-match в удалении: `src/control-plane/runtime-remove.js` (без записи registry provisioner не вызывается) + `remove-runtime` в operator CLI (единственный production trusted cleanup); provisioner дополнительно сверяет exact labels
- Плюс rev 2: `src/core/app.js` без control-plane кода; `compose.yaml` с loopback ingress и обязательным токеном; ownership-scoped volumes/networks; smoke 42/42

### Added (WMM-20260921-01, READY_FOR_REVIEW: provisioning smoke 42/42)

- Control-plane lifecycle slice: `src/control-plane/` — отдельная SQLite (users/sessions/registry), `crypto.scrypt` (`N=16384,r=8,p=1,k=64`), server-side сессии (cookie `HttpOnly+Secure+SameSite=Lax+Path=/`, CSRF/Origin, login rate limit 20/15min), bootstrap admin (fail closed на пустой БД), только `POST /api/v1/auth/login|logout`, `GET /api/v1/auth/me`, `POST /api/v1/runtime/ensure`, `GET /api/v1/runtime`, `POST /api/v1/runtime/stop` + узкий admin `POST /api/v1/operator/users`; `userId` только из сессии, ответы runtime — только public state
- Restricted provisioner: `src/provisioner/` — host-side allowlist-сервис на приватном Unix socket (5 методов, params `{userId}` строгого формата, без Docker-параметров от вызывающего), Docker Engine клиент на Node built-ins; server-owned контракт контейнера (UID 10001, RO root, tmpfs, shm/CPU/mem/PID limits, `cap_drop: ALL`, `no-new-privileges`, seccomp v2, per-user сеть/volumes, `/automation:ro`); idempotent ensure/remove, scoped cleanup, reconcile-диагностика
- `scripts/webmm-provisioner.js`, `scripts/webmm-control-plane.js` (loopback, boot bootstrap+reconcile), `scripts/webmm-operator.js` (bootstrap/create/disable/remove-runtime/list), `deploy/webmm-provisioner.service` + `deploy/webmm-provisioner-tmpfiles.conf`, `Dockerfile.control-plane`, `compose.yaml` (сборка образа, без bind-mount, без Docker socket), `scripts/control-plane-provisioning-smoke.sh` (42 проверки, PASS 42/42)
- Тесты: 5 unit + 5 integration (48) — scrypt, bootstrap, сессии, CSRF/Origin, allowlist, registry/concurrency/remove, socket ownership, fake-Docker hardening+ownership, rate limit, runtime-backend boundary, compose deployment
- Docs: `docs/CONTROL_PLANE_PROVISIONING_RESULT.md`, `docs/DEPLOY.md` (provisioning boundary), `README.md`, `ToDo.md`, `TS.md` (§6.1: реализованный механизм), `.env.example` (без секретов)

### Added (WMM-20260919-03, READY_FOR_REVIEW: smoke 19/19)

- User runtime container: `Dockerfile` (pinned `node:22.21.0-bookworm-slim` — Node 22 обязателен из-за `engines: node>=22` у `better-sqlite3@13`; `cloakbrowser@0.5.10` → Chromium `146.0.7680.177.5` при сборке; non-root `multimanager` 10001; только backend API наружу), `.dockerignore`, `scripts/container-entrypoint.sh` (`set -eu`, проверки бинарей/CloakBrowser/writable roots, отказ от root, `exec node src/index.js`)
- `docker-compose.user-runtime.yml` — harness ровно одного `user-runtime`: loopback-only API, отдельные `/data`/`/logs` volumes, `:ro` mounts, read-only root + tmpfs, CPU/mem/PID/shm limits, `cap_drop`, `no-new-privileges`, custom seccomp v2, healthcheck существующего `/health`
- `seccomp/webmm-user-runtime-v2.json` — versioned профиль от Docker default: CLONE_NEWUSER-gated `unshare`/`clone`, CLONE_NEWPID-gated `clone`, `chroot` для песочницы Chromium; без `--no-sandbox`/`unconfined` (запрещены решением)
- `scripts/user-runtime-docker-smoke.sh` — 19-пунктовый Linux Docker smoke (build/health/API/sandboxed browser/CDP-proof/stop/persistence/RO-каталог/scoped teardown), PASS 19/19
- `docs/USER_RUNTIME_CONTAINER_RESULT.md`, `seccomp/README.md`, `.env.example`, `config/` + `automation/` safe placeholders

### Changed (WMM-20260919-03)

- `src/bootstrap.js` — listen host `deps.host ?? MM_LISTEN_HOST ?? '127.0.0.1'` (дефолт host-запуска неизменен; контейнер ставит `0.0.0.0` против DNAT на eth0); CDP/VNC-биндинги не тронуты

### Fixed (WMM-20260919-01 revision 2, BLOCKED: Linux smoke pending)

- `src/runtime/local-xvfb-runtime.js`: строгий env allowlist вместо denylist (`PATH`, `HOME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `XDG_RUNTIME_DIR` + приватный `DISPLAY` только browser/x11vnc); синхронный exit bookkeeping; ровно одна детерминированная terminal-транзакция на crash (`whenTerminated()` seam); bounded post-allocation retry свежей цепочки при `EADDRINUSE`/display-busy (`MM_RUNTIME_CHAIN_ATTEMPTS`, default 3); generic-ошибки не повторяются
- `src/runtime/local-xvfb-config.js`: `MM_RUNTIME_CHAIN_ATTEMPTS` (`1..10`)
- `tests/unit/local-xvfb-runtime.test.js`: 31 behavioral test без source-text assertions и sleeps; allowlist с restore окружения; race recovery; boundary через production composition
- `docs/DEPLOY.md`, `docs/LOCAL_XVFB_RUNTIME_RESULT.md`: allowlist, chain attempts, фактические проверки rev 2

### Added (WMM-20260919-01, BLOCKED: Linux smoke pending)

- `src/runtime/local-xvfb-config.js` — `MM_XVFB_BIN`/`MM_X11VNC_BIN`/`MM_WEBSOCKIFY_BIN`, display range `99..199`, private TCP range `13000..13999`, screen `1280x800x24`, start/stop budgets; strict validation и preflight без spawn/reservation
- `src/runtime/local-xvfb-allocator.js` — scoped display/port allocator с OS collision probes, bounded retry и typed `RUNTIME_RESOURCE_EXHAUSTED`
- `src/runtime/local-xvfb-runtime.js` — `LocalXvfbRuntime`: `Xvfb -> CloakBrowser headful -> x11vnc -> websockify` только на loopback, `running` после 4 readiness probes, reverse scoped stop/crash/cleanup/shutdown, bounded terminal cache, sanitized env, `DISPLAY` только у browser/x11vnc
- `tests/unit/local-xvfb-runtime.test.js` — 27 behavioral tests с injected doubles
- `tests/integration/local-xvfb-runtime.smoke.test.js` — opt-in smoke только при `LOCAL_XVFB_RUNTIME_SMOKE=1`
- `docs/LOCAL_XVFB_RUNTIME_RESULT.md` — отчёт с фактическими проверками

### Changed

- `src/runtime/index.js` — production default `LocalXvfbRuntime`; `CurrentProcessBrowserRuntime` только через явный `kind: 'current-process'`, без silent fallback
- `src/runtime/browser-runtime.js` — коды `RUNTIME_UNSUPPORTED_PLATFORM` / `RUNTIME_RESOURCE_EXHAUSTED` и typed errors
- `src/services/browser-lifecycle.js` — `_buildArgs` больше не задаёт `--remote-debugging-port=0`; infra-флаги принадлежат runtime
- `src/api/errors.js`, `src/api/browser.js` — новые runtime-ошибки маппятся в безопасный `503`; публичные DTO без изменений
- `docs/DEPLOY.md` — prerequisites и конфигурация runtime, явный запрет публичных CDP/VNC; `docs/API.md` — наблюдаемый `503` маппинг

### Changed

- **BrowserRuntime boundary**: выделен контракт `BrowserRuntime` и browser lifecycle service; состояние процессов/CDP/health/stopping перенесено из HTTP router во временный runtime adapter (`CurrentProcessBrowserRuntime`); каждый start создаёт отдельный `browserInstanceId`; router стал thin wrapper, делегирующим lifecycle service и runtime provider; callers (`profile-tabs`, `executor/launcher`) теперь импортируют из `runtime-provider`, не из router; `src/index.ts` выполняет coordinated shutdown (runtime → scheduler → server → DB → exit)

### Removed

- `src/api/browser.js` больше не содержит: `child_process`, `tree-kill`, `runningProfiles`, `profileWindows`, `cdpPorts`, `stoppingProfiles`, `spawnBrowserWithCdp`, `gracefulCloseBrowser`, `CDP_CLOSE_TIMEOUT_MS`, `PROCESS_EXIT_TIMEOUT_MS`, `SIGNAL_FALLBACK_TIMEOUT_MS`, `CDP_READY_TIMEOUT_MS`, `HEALTH_CHECK_INTERVAL_MS`

### Fixed (WMM-20260917-01 revision 3)

- `src/runtime/browser-runtime.js`: explicit `TerminalEventType`/`TerminalEvent` contract (identity without PID/CDP/argv/paths/credentials); normal stop emits no terminal event
- `src/runtime/current-process-runtime.js`: bounded terminal-result cache (`MAX_TERMINAL_RESULTS = 128`, FIFO, cleared on cleanup/shutdown); `setOnTerminalEvent()`; repeat stop stable with no second signal; post-cleanup stop defined as `InstanceNotFoundError`; unexpected paths cache+notify before identity destruction; `coordinatedShutdown()` emits per-instance `shutdown` events and returns `{ stopped, details }`, single-flight
- `src/browser-composition.js`: single production composition root `createProductionBrowserComposition()` with eager singleton wiring before first start/scheduler/server; identity-safe handler delegating to lifecycle helper
- `src/services/browser-lifecycle.js`: single owner `transitionProfileToStopped()` (identity guard, duplicate-safe, one safe event) used by start failure, normal stop, terminal events and shutdown
- `src/runtime-provider.js`: `stopProfile()` is a thin trusted adapter of the lifecycle service (no duplicated DB logic, broadcast included, stable `not_found`/`already_stopped` mapping)
- `src/api/browser.js`: stable error mapping for start/status (404/409/400/502); DTOs unchanged (opaque `browser_instance_id` or null)
- `src/bootstrap.js` (new) + `src/index.js`: injectable `runBootstrap()` (awaited reconcile before scheduler/server, documented reject policy) and single-flight bounded `createShutdownHandler()` (projections before DB close); entry point stays CommonJS
- Tests: 63 behavioral tests across 8 files with fake child/runtime/DB/broadcaster/scheduler/server doubles; removed all `expect(true)` and source-text assertions from affected coverage

### Fixed (WMM-20260917-01 revision 2)

- `src/runtime/current-process-runtime.js`: `stop()` кэширует terminal result для idempotent repeated stop; `_handleUnexpectedExit()` использует `_cleanupListeners()` (не удаляет record при STOPPING); `_handleUnexpectedError()` вызывает `onTerminalEvent` до cleanup; `cleanup()` idempotent — обрабатывает отсутствующий record
- `src/browser-composition.js` (new): `createBrowserLifecycleService()` — production composition root; `createTerminalEventHandler()` — связывает runtime events с DB projection
- `src/index.js`: async IIFE bootstrap с awaited reconcile до scheduler/server ready; shutdown single-flight с guarded server variable
- `tests/unit/browser-runtime.test.js`: 32 behavioral tests с fake child process
- Заменены source-text assertions на behavioral tests production modules

### Added

- `src/runtime/browser-runtime.js` — контракт, состояния, ошибки
- `src/runtime/registry.js` — in-memory instance registry с индексацией по `browserInstanceId`
- `src/runtime/current-process-runtime.js` — временный process adapter (NOT LocalXvfbRuntime)
- `src/runtime/index.js` — factory/DI/singleton
- `src/runtime/process-utils.js` — PowerShell/spawn utilities
- `src/services/browser-lifecycle.js` — Express-independent lifecycle orchestration
- `src/runtime-provider.js` — обратно совместимый provider для callers
- `tests/unit/browser-runtime.test.js`, `tests/unit/browser-lifecycle.test.js` — behavioral tests
- `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md` — отчёт о границе
