# MultiManager Server — будущие задачи

## Правила списка

- Это кандидаты, а не утверждённый порядок и не разрешение на реализацию
- Текущая согласованная задача хранится в [TASK.md](TASK.md)
- Реализованные изменения переносятся в [CHANGELOG.md](CHANGELOG.md)

## Порты из десктопного MultiManager (референс-реализация — соседний репозиторий MM, ветка main)

> Ниже — проверенные в MM задачи с итогами приёмки. Пути файлов и номера строк — MM-ные, в wmm маппить на местную структуру (`src/api/proxies.js` с distribute-схемами и `src/scheduler/` тут уже есть, `src/notify/`, `profile_data`, `trigger-now` — нет). Брать по одной в TASK.md.

### P-1. Фоновая проверка прокси при распределении (порт MM ТЗ-2, релиз MM v1.7.1)
- Проблема MM: `POST /api/proxies/distribute/preview` был синхронным и последовательным (rotate 10с + sleep 3с + check до 20с + timezone 5с на прокси), клиент рвал запрос через 30с уже при 50–200 прокси.
- Решение MM: фоновая операция как account-setup — `POST → 202 {id, ...}` + `GET /:id` polling ~1.5с + `POST /:id/stop`; пул воркеров шириной из конфига `proxy_check_parallel` (1..10, дефолт 5, `system_config` + Settings); суммарный бюджет `ceil(N × 10с / parallel) + 60с`, при исчерпании — `completed + truncated:true` с частичным списком; повторный старт при активной — `409 ALREADY_RUNNING + operation_id`; идемпотентность по `id`; timezone в preview пропускается (только одиночный check); credentials ни в ответах, ни в логах.
- Что сверить в wmm: есть ли тот же суммарный таймаут (клиентский таймаут GUI + последовательный цикл в `src/api/proxies.js`); где лежат настройки (аналог `GET/PUT /api/settings/automation`); нужен ли GUI-порогресс или только API.
- Приёмка (как в MM): 200 прокси без клиентского таймаута; медленный → `failed`, счётчики сходятся; parallel из настроек со следующего preview; stop останавливает взятие новых; `POST /distribute` без изменений; unit+integration зелёные.

### P-2. KV-хранилище внешних данных на профиль (порт MM ТЗ-3, релиз MM v1.7.2)
- Нужно MM: внешний автоматизатор (stAuto0) хранит в MM произвольный JSON на профиль (последние даты, флаги разовых функций) — MM не интерпретирует, только хранит; читает только автоматизатор.
- Контракт MM: одна запись на профиль, три операции без листинга — `GET/PUT/DELETE /api/internal/profile-data/:profileId`; лимит 256 КБ в байтах UTF-8 → `400 VALUE_TOO_LARGE`; различать `404` «нет профиля» vs `404 NO_DATA` «не писали»; PUT возвращает только `{profile_id, updated_at}`; таблица `profile_data(profile_id PK FK → profiles ON DELETE CASCADE, value TEXT, updated_at)` + миграция для существующих БД (создание если нет); localhost-guard + auth как у internal; в логах только profileId+размер.
- Что решить в wmm: кто потребитель (какой внешний агент), тот же скоп `profile_id → JSON` или нужен другой; тот же лимит или свой.
- Приёмка (как в MM): PUT→GET round-trip; граница 262144/262145; каскад при удалении профиля; 401 без токена, 403 не-localhost; 13 integration-кейсов образцом.

### P-3. Внятные ошибки сохранения профиля (порт MM ТЗ-7, релиз MM v1.7.3)
- Проблема MM: дубль email на другом профиле (`409 EMAIL_ALREADY_ASSIGNED` с `details.owner.{id,name}` уже был в API) глотался GUI — кнопка «не работала» без сообщения. Корень: `handleSave` без `try/catch` + интерсептор `client.js` отбрасывал `details`.
- Решение MM: интерсептор прокидывает `details`; общий хелпер `showProfileSaveError(err)` — дубль показывает `notification.error` «Email уже занят аккаунтом "<name>" (<email>)», остальное — текст сервера + первая деталь 400, без технических кодов; оба пути сохранения (страницы Profiles и Proxies) + one-click create обёрнуты, модалка при ошибке не закрывается; i18n ru/en/zh; аудит всех профильных сохранений.
- Что сверить в wmm: есть ли profile_id/email-уникальность и 409 с details на бэке; какие формы сохраняют профили в GUI wmm и все ли показывают ошибки.
- Приёмка (как в MM): дубль → всплывашка с именем владельца, модалка открыта; backend-тесты email-дубля зелёные без правок.

### P-4. Telegram-мониторинг + управление из чата (порт MM ТЗ-4 + ТЗ-9 одним куском, релиз MM v1.8.0/v1.8.2)
- Модуль MM `src/notify/telegram.js`: raw Bot API через глобальный `fetch` (без новых npm-зависимостей), long polling с backoff 1→60с и прерыванием по `stop()`; подписка на события через in-process реестр поверх broadcast (WS-клиентам ничего нового); конфиг `telegram_enabled/bot_token/chat_ids` в `system_config` + Settings (токен в GET не отдаётся, только `has_token`); allowlist chat_id, чужие — игнор; токен маскируется, ошибки обрезаются; без токена — ноль сетевых вызовов; hot-reload настроек через `reload()` из PUT settings (без рестарта Core).
- Уведомления: missed-слот с кнопками «Выполнить / Отклонить» (зеркало десктопного окна; общая логика с HTTP без self-HTTP), финиш прогона, провал задачи, сбой шедулера; идемпотентность по id+статус.
- Управление (ТЗ-9): `/status` — статистика + до 5 последних прогонов (статус, всего/успешно/неуспешно) + активные расписания, кнопки: старт расписания, Run (pending), Дублировать/Повторить неуспешные, Стоп (running), Детали (клетки, первые 30), Что упало (partial); `/profiles` — только статусы без кнопок (running/starting списком, stopped счётчиком); `/help` — все команды с описаниями. Для кнопок общая логика вынесена из HTTP-хендлеров (`cloneRun/cancelRun/triggerScheduleNow/executeMissedRun` — контракты HTTP не меняются).
- Что решить в wmm: есть ли аналог broadcast/шедулерных слотов и run-таблицы со счётчиками; где стартует фоновый цикл (аналог `src/index.js`); нужна ли hot-reload стратегия wmm.
- Приёмка (как в MM): без токена тишина и штатная работа; missed → одно сообщение с рабочими кнопками; чужой chat игнор; секретов в сообщениях/логах нет; 32 теста образцом (моки fetch, колбэки ↔ HTTP одинаковый результат).

## Ближайшие кандидаты после текущей задачи

Закрыты: **WMM-20261007-03 guest-safe shell** COMPLETED 2026-10-07
(голый логин для гостей, чистые Settings, redraw 9/9),
**WMM-20261007-02 Scheduler CRUD UI** COMPLETED 2026-10-07 (store 5/5,
lint 0 errors, build PASS, redraw 6/6), **WMM-20261007-04 ensure-рантайм
в Profiles** COMPLETED 2026-10-08 (контракт 6/6, lint 0 errors, build
PASS, живой redraw PASS — баннер ушёл на t+15с),
**WMM-20261008-01 единый RUNTIME_IMAGE-дефолт** COMPLETED 2026-10-08/09
(pin 4/4, lint 0 errors, build PASS, dev-стенд без override PASS) и
**WMM-20261009-01 grant-индикаторы в Scheduler UI** COMPLETED 2026-10-09
(матрица 6/6, store 7/7, recent-50 API-фикс, redraw 5/5) и
**WMM-20261009-02 hold/heartbeat API + индикаторы арбитра** COMPLETED
2026-10-09 (ридеры 3/3, CP-изоляция 4/4, store 3/3, живой hold-countdown
`13:20`, strip alive, admin liveness) и **WMM-20261009-03 wiring v1
dispatch loop** COMPLETED 2026-10-09 по варианту А (loop доказан: unit
1179, lint 0, Docker smoke 15/15, heartbeat alive, грант released;
исполнение pending — run при handoff не создаётся) и **WMM-20261009-04
handoff v1-тика на v1-executor** COMPLETED 2026-10-10 (первый autonomous
`completed`: snapshot pins, legacy 0/0/0, грант released, heartbeat alive;
review re-proof лично) и **WMM-20261010-01 legacy freeze slice 1**
COMPLETED 2026-10-10 (410-матрица 25/25, Docker autonomous `completed` со
snapshot-pin, legacy COUNTs 0/0/0/0/0 до/после равны, opt-in rollback 200,
`db/schema.js` не тронут) и **WMM-20261010-02 projectName-валидация**
COMPLETED 2026-10-10 (CP 404/409-матрица, runtime 404/409, tick failed без
гранта, autonomous `completed` цел, policy CP-only, схема нетронута; review
re-proof лично) и **WMM-20261010-03 offer-time policy-check**
COMPLETED 2026-10-10 (offer 400/404/409 до upsert, тик маппит отказ, live
disable→failed→re-enable→completed, миграция аддитивна; review re-proof
лично). Кандидаты на следующие срезы: task-probe побочка (закрыта в
WMM-20261011-05), deploy hardening. **WMM-20261010-04 legacy slice 2
(дроп кода/схемы)** COMPLETED 2026-10-10/11 (split queue-модуля
побайтово, дроп кода/GUI/схемы с backup-гейтом и FK-safe порядком,
live-стенд: legacy-таблицы ушли, 404-матрица, reservation acquire/release,
schedule→completed + disabled→failed без гранта; 1081/5 pre-existing,
lint 0, build PASS; review re-proof + стендовое evidence) и
**WMM-20261011-01 scheduler first-pass ensure** COMPLETED 2026-10-11
(quirk доказан stash-тестом до/после, no-op второго прохода, widening цел;
1086/5 pre-existing, lint 0; review re-proof лично) и
**WMM-20261011-02 полный cron UI** COMPLETED 2026-10-11 (грамматика
ranges/steps + Vixie OR + стена-зона с DST, cronExpr в API со строгим
режимом, preview endpoint, GUI toggle + i18n; live: ICU-in-image,
completed с пинами, disabled→failed без гранта; 1123/5 pre-existing,
lint 0, build PASS; review re-proof лично) и
**WMM-20261011-03 cronExpr-null микрофикс** COMPLETED 2026-10-11 (`null` =
отсутствие ключа на обоих слоях, бывший 503 закрыт живьём; 1124/5
pre-existing, lint 0; review re-proof лично) и
**WMM-20261011-04 унификация CP-тегов** COMPLETED 2026-10-11
(INVALID_USER_INPUT ×4, fallback 500, audit-имя, каталог кодов; 1124/5 +
profiles 4/4 pre-existing доказаны лично, lint 0, build PASS; review
re-proof лично) и **WMM-20261011-05 чистка зондов** COMPLETED 2026-10-11
(savepoint + родитель, ноль мусора, красный/зелёный stash-тестом; 1111/5
pre-existing, provisioner 17/17, lint 0; review re-proof лично;
§8-phantom-путь исправлен на реальный arbiter-файл) и
**WMM-20261011-08 чистка мёртвых ключей** COMPLETED 2026-10-11
(pre-check + backup-гейт + DELETE + integrity, лимиты не тронуты; новый
тест 4/4, suites без новых падений, lint 0; review re-proof лично) и
**WMM-20261013-01 profile-data KV (порт MM P-2)** COMPLETED 2026-10-13
(таблица + 3 internal-операции + profileData в context.json automation-v1;
18/18, соседи 56/56, lint 0 errors, CP/GUI не тронуты; review re-proof
лично) и
**WMM-20261013-02 фоновая проверка прокси (порт MM P-1)** COMPLETED 2026-10-13
(runtime bg-op 202/poll/stop + apply + CP v1 + proxy_check_parallel + GUI
модалка; suites без новых падений, lint 0 errors, build PASS; review
re-proof лично) и
**WMM-20261013-03 внятные ошибки сохранения профиля (порт MM P-3)** COMPLETED 2026-10-13
(CP-проброс EMAIL_ALREADY_ASSIGNED + details, интерсептор, хелпер, обёртки
трёх путей сохранения; backend без изменений; suites без новых падений,
lint 0 errors, build PASS; review re-proof лично). Остаётся кандидат P-4 (срез 1 — one-way Telegram-уведомления — COMPLETED 2026-10-14: реестр событий + финиш рана/сбой тика + settings + lifecycle; 84/84, lint 0 errors; review re-proof лично; срезы 2–3 — входящие/команды/кнопки) и
**WMM-20261014-02 Telegram входящие + команды (порт MM P-4, срез 2)** COMPLETED 2026-10-14
(getUpdates-цикл + /status /profiles /help read-only + allowlist + backoff;
suites без регрессий, lint 0 errors; review re-proof лично).
Остаётся P-4 срез 3 (кнопки/управление из чата, после missed-политики).
**WMM-20261014-04 Telegram-кнопки управления (порт MM P-4, срез 3)** COMPLETED 2026-10-14
(callback_query-ветка + 6 действий + proactive skipped + /missed + shared
run-now/executor-holder без смены HTTP; suites без регрессий, lint 0 errors;
review re-proof лично). Порты MM P-1..P-4 закрыты целиком.
**Бэкапы внутри контейнеров (MVP №19, rev.2)** COMPLETED 2026-10-14
(in-process loop 24ч + verify + sidecar + retention в runtime и CP,
данные не покидают volume; suites без новых падений, lint 0 errors;
review re-proof лично). Follow-ups: выгрузка пользователем, restore.
**Выгрузка бэкапов пользователем (runtime + CP)** COMPLETED 2026-10-14
(runtime-стрим + gateway binary-op 64МиБ + 4 CP-эндпоинта user/admin +
Settings-карточка; suites без новых падений, lint 0 errors, build PASS;
review re-proof лично). Остаётся restore.
**Restore из бэкапа (self-restore on boot)** COMPLETED 2026-10-14
(staged-upload с валидацией + boot-apply до init + pre-restore копия +
GUI upload/stop/start; suites без новых падений, lint 0 errors;
review re-proof лично). Backup-история закрыта (live-пруф — за владельцем).
**Restart-policy (hardening-1)** COMPLETED 2026-10-15
(`unless-stopped` в compose/harness/provisioner + reconcile-аудит;
suites без новых падений, lint 0 errors; review re-proof лично).
**Повтор неуспешных задач рана (долг P-4 среза 3)** COMPLETED 2026-10-15
(`retryFailed` + POST retry + `retried_from_run_id` + GUI-кнопка; suites
без новых падений, lint 0 errors, build PASS; review re-proof лично).
**Missed-политика шедулера (предусловие кнопок P-4)** COMPLETED 2026-10-14
(`missed_policy` skip/run_once + терминальный `skipped` с CHECK-widening
под backup-гейтом + классификация в тике + поле в API/CP/GUI; suites без
новых падений, lint 0 errors, build PASS; review re-proof лично).
**i18n бота (ru/en/zh, follow-up P-4)** COMPLETED 2026-10-15
(словарь + `telegram_lang` + перевод всех user-facing строк; suites без
новых падений, lint 0 errors; review re-proof лично, словарь вычитан).
**WMM-20261019-01 техдолг profile-path + smoke-env** COMPLETED 2026-12-07
(5 FAIL Windows-путей → 0, 22/22; оба scheduler-smoke PASS с env-фикстурой;
lint 0 errors/43 warnings = baseline `0b65722`; полный прогон — только
pre-existing FAIL, доказанные на baseline в чистом worktree; CHANGELOG
Unreleased записан).
**WMM-20261207-01 полный suite без FAIL** COMPLETED 2026-12-07
(quota-штабы `listProfiles` в control-plane-profiles ×4, удалённый legacy
DELETE в profile-launch, `waitForTerminal` в proxy-distribute, детерминизация
хостового load-gate spy'ем `os` в 3 файлах; полный прогон 155/155
0 FAIL дважды подряд, lint 0 errors/43 warnings = baseline, оба smoke PASS;
CHANGELOG Unreleased записан).
**WMM-20261207-02 dev-стенд без Docker** COMPLETED 2026-12-07
(ланчер: CP → userId админа из БД → runtime с тем же токеном →
`registry.setState('running')`, пароль переживает рестарт; `withLoopback`
на все gateway-транспорты + stream-bridge по `WEBMM_DEV_RUNTIME_URL`;
host-пререквизиты browser-цепочки установлены (Xvfb/x11vnc/websockify +
CloakBrowser 0.5.10 pin) с preflight'ом в ланчере; E2E: profiles 200/201,
proxies 200, browser/start→CDP Chrome/146→stop чистый, GUI-прокси 200;
vitest 0 FAIL ×2, lint = baseline, оба smoke PASS;
CHANGELOG Unreleased записан).

1. ~~Установить зависимости и зафиксировать test baseline унаследованного кода~~ ✅ ([docs/TEST_BASELINE.md](docs/TEST_BASELINE.md))
2. ~~Удалить Multi-Control, OS input и window arranger~~ ✅ ([docs/DESKTOP_REMOVAL_RESULT.md](docs/DESKTOP_REMOVAL_RESULT.md))
3. ~~Отделить browser-compatible Vue renderer от Electron~~ ✅ ([docs/WEB_RENDERER_SEPARATION_RESULT.md](docs/WEB_RENDERER_SEPARATION_RESULT.md))
4. ~~Выделить `BrowserRuntime` boundary и browser lifecycle service~~ ✅ ([docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md](docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md))
5. ~~Docker-first control plane: первый lifecycle slice (auth/sessions, restricted provisioner, per-user volumes/networks, reconcile)~~ ✅ ([docs/CONTROL_PLANE_PROVISIONING_RESULT.md](docs/CONTROL_PLANE_PROVISIONING_RESULT.md))
6. ~~Authenticated runtime gateway: `GET /api/v1/runtime/health` в свой runtime (singleton + per-user сети + HMAC-токен)~~ ✅ ([docs/CONTROL_PLANE_PROVISIONING_RESULT.md](docs/CONTROL_PLANE_PROVISIONING_RESULT.md), Linux Docker smoke 60/60) — далее: profile/browser API routing в runtime, browser lifecycle, stream gateway/noVNC, GUI, self-service users
7. ~~Authenticated profile management migration: существующие Profiles screen/modal/store через `/api/v1/profiles|proxies|extensions` только в runtime session-пользователя (строгий allowlist, write-only секреты, без browser lifecycle)~~ ✅ ([docs/CONTROL_PLANE_PROVISIONING_RESULT.md](docs/CONTROL_PLANE_PROVISIONING_RESULT.md), Linux Docker smoke 77/77) — далее: browser lifecycle/lease slice, standalone proxy/extension management, stream gateway/noVNC, cookies/automation UI
8. ~~Manual browser lifecycle slice (WMM-20260922-03): `POST|GET /api/v1/profiles/:id/browser/{start|stop|status}` в свой runtime, durable lease + reconcile в runtime-SQLite, safe DTO, миграция Profiles Start/Stop/Status на v1~~ ✅ — public routes/UI, durable lease/reconcile, legacy post-start parity, concurrency fixes и live Docker proof приняты через WMM-20260925-01.
9. ~~Multi-profile automation runs with bounded concurrency (WMM-20260930-04)~~ ✅ — `POST /api/v1/runs` accepts `{ projectId, profileIds[], maxParallel? }`; one Run + N RunTasks atomically; control-plane per-profile preflight; `MAX_TASKS_PER_RUN=10`, `maxParallel` clamped to 10 (default 2), effective = `min(maxParallel, globalCap=2)`; `waiting_lease` transitions for busy profiles; deterministic aggregation (`completed/partial/failed/cancelled`); idempotent cancel; additive SQLite migration preserving 1×1 rows. Evidence: focused 49/49, lint 0, build PASS, Linux Docker smoke **25/26** (multi-create/cancel PASS; lease-conflict FAIL передан runtime-срезу). Evidence: [CHANGELOG.md](CHANGELOG.md).
9. ~~CloakBrowser Docker launch parity and final acceptance (WMM-20260925-01)~~ ✅ — фактический Phase-0 compose/provisioner parity сравнен; `noexec` опровергнут как причина и сохранён. Исправлен restart trap: stopped/failed runtime пересоздаётся с сохранением `/data`, `/logs` и сети, без `docker start` старого контейнера. Final Linux Docker smoke **93/0**, Phase-0 smoke **19/19**; Docker/sandbox boundary не ослаблялся. Evidence: [CLOAKBROWSER_LAUNCH_PARITY_RESULT.md](docs/CLOAKBROWSER_LAUNCH_PARITY_RESULT.md).
10. ~~Authenticated noVNC stream gateway (WMM-20260925-02 + WMM-20260926-01)~~ ✅ — ticket, gateway, private bridge and viewer accepted. Production требует exact HTTPS `WEBMM_CP_PUBLIC_ORIGIN`; foreign/query/malformed public Upgrade закрывается до auth/ticket/runtime. Final Linux Docker smoke **94/0**; evidence: [STREAM_GATEWAY_RESULT.md](docs/STREAM_GATEWAY_RESULT.md).
11. ~~User proxy catalogue CRUD (WMM-20260926-02 rev3)~~ ✅ — owner-scoped
    `GET|POST|PUT|DELETE /api/v1/proxies*`, plaintext `username/password` в
    per-user runtime SQLite, `PROXY_IN_USE`, приватный credentialed argv
    CloakBrowser, start-time check и v1-only UI. Финальный Linux Docker smoke:
    **109/0**; evidence: [PROXY_CATALOGUE_RESULT.md](docs/PROXY_CATALOGUE_RESULT.md).
    Check/rotation/import/export/distribution остаются отдельными задачами с
    SSRF/outbound threat model. ~~Check/timezone/import закрыты
    WMM-20261207-03~~ ✅ — CP `POST /api/v1/proxies/:proxyId/check` +
    `POST /api/v1/proxies/import` поверх internal-адаптера
    `/api/internal/proxy-ops` с зафиксированной outbound-моделью.
    ~~Export прокси закрыт WMM-20261214-01~~ ✅ — CP
    `GET /api/v1/proxies/export/{text,json}` (session, без query, attachment,
    `no-store`, audit только format/result) поверх существующего
    `listProxies` + GUI-dropdown Export на странице Proxies;
    ~~«check selected» закрыт WMM-20261215-01~~ ✅ — CP
    `POST /api/v1/proxies/check-selected {proxy_ids≤1000}` фан-аутом на
    существующий `checkProxy` (пул 5, дедлайн 120с, allowlist-ответ +
    `truncated`) + GUI row-selection/кнопка Check Selected. Задание
    `proxy_rotation_url` **отложено** — перенесено в «Отложенные
    архитектурные решения» (неактуально для ближайшего горизонта).
12. ~~Dev Docker workflow для UI/API (WMM-20260926-03)~~ ✅ — стабильный
    runtime image, read-only source bind mount + Node watch для control plane,
    host Vite same-origin proxy и обязательный clean production build/smoke
    перед приёмкой. [DEV.md](docs/DEV.md) и `AGENTS_DEVELOPER.md` задают
    постоянный fast-loop/final-gate порядок.
13. ~~Безопасный v1-каталог пользовательских extensions (WMM-20260927-01)~~ ✅
    — owner-scoped raw ZIP upload, bounded validation, runtime SQLite
    catalogue, valid+enabled launch allowlist и v1-only UI. Финальный fresh
    image Linux Docker smoke: **109/0**. Future: signed/update packages,
    Chrome Web Store/URL download, marketplace и sharing.
14. ~~Extension catalogue hardening (WMM-20260928-01)~~ ✅ —
    совместимость ZIP с directory entries, non-destructive adoption legacy
    packages, проверяемая directory-integrity и полноценные negative/recovery
    checks реализованы и покрыты тестами (unit 25/25, gateway 17/17, full suite
    без регрессий кроме предсуществующих profile-path 5). Финальный
    fresh-image smoke: 104/5 в двух прогонах, 5 FAIL только в
    forced-recreate/reconcile stage по таймаутам Docker daemon —
    зафиксированный внешний blocker. Отдельно остаётся расследование
    forced runtime recreate/reconcile.
15. ~~Безопасная v1 миграция profile cookies (WMM-20260928-02)~~ ✅ — пять
    owner-scoped операций `GET /api/v1/profiles/:profileId/cookies`,
    `POST .../cookies/import`, `GET .../cookies/export/{json|netscape}`,
    `DELETE .../cookies` через control plane только в runtime
    session-пользователя; in-memory bounded парс без tmp-file, транзакционная
    замена one-shot CDP queue, export running — CDP / stopped — queue,
    `CookieImportModal` на v1. CDP-вызовы идут через `Target.attachToTarget`-
    сессию page target (browser-level `Network.*` недоступен на CloakBrowser
    chromium-146); live-цепочка import → start → export 200 → stop → clear
    доказана scoped smoke **33/33**. Future: synchronizer, account setup,
    individual editing, bulk actions, URL/file-path upload, automation.
16. ~~Operator-managed trusted automation catalogue (WMM-20260929-01)~~ ✅ —
    versioned manifests `/automation/projects/<projectId>/project.json`,
    глобальный `enabled-projects.txt` в control-plane-owned root (atomic
    replace, fail-closed read, `If-Match`/409), `GET /api/v1/projects`
    (enabled+valid) и admin-only `GET|PUT /api/v1/operator/projects*`,
    read-only `/projects` + admin `/operator/projects` в UI; исполнение
    (Run/lease/CDP) — следующий срез. Scoped Linux Docker smoke **20/0**.
    Срез исполнения single-task (WMM-20260930-01) реализован с evidence
    (unit 20/20 automation-v1+lifecycle-owner+control-plane, lint 0 errors,
    GUI build PASS, fresh-image Linux Docker smoke **22/22** дважды):
    `POST/GET /api/v1/runs`, idempotent cancel, bounded `log`, automation
    lease, snapshot-идентичность, fixed Python protocol, scoped cleanup;
    acceptance — за ревьюером. Наблюдение для browser-слоя (не acceptance
    automation): холодный первый старт CloakBrowser в свежем контейнере
    периодически превышает CDP-budget 15с (`BROWSER_START_FAILED`, продукт
    при этом корректно терминирует/чистит/освобождает lease) — кандидат
    отдельной задачи, не менять унилатерально. ✅ ЗАКРЫТО срезом
    WMM-20260930-03: замер 10 fresh сэмплов (min ~3с, max ~20–25с),
    server-owned бюджет 26с (`ceil(max)+5s`, внутри gateway 45с),
    верификация дважды 10/10 + automation-v1 22/22; desktop handoff и safe
    ошибки не менялись.
17. ~~Runtime spawn headroom и диагностика стартов (WMM-20261002-01)~~ ✅ —
    `PidsLimit 1024→4096`, `uid/gid` в tmpfs (`/tmp`, `.cache`, `.config`;
    root-owned `.config` убивал Crashpad-БД → SIGTRAP, изнутри не чинится —
    нет CAP_CHOWN), немая раньше диагностика (майлстоуны, detail, redacted
    stderr-tail), `spawn_env` в смоке, чистка per-user сетей + дока IPAM.
    Evidence: suites PASS, lint 0, полный Linux Docker smoke **26/26**,
    ноль crashpad/SIGTRAP в `core.log`.
18. ~~Runs history list API + GUI History + фиксы A/B (WMM-20261212-01)~~ ✅ —
    path-encoded `GET /runs/list/:limit/:offset` в runtime (канал «без query»
    сохранён), gateway-op `listRuns` c allowlist-путём и валидацией
    limit/offset, CP `GET /api/v1/runs?limit=&offset=` (session, default 20/0,
    строгий query → 400 `INVALID_RUN_INPUT`, ровно 2 ключа `{runs, total}`,
    малформенный upstream → 503), DB `listRuns`/`countRuns` (allowlist-колонки,
    `ORDER BY created_at DESC, id DESC`), GUI-секция History на Projects
    (серверная пагинация, pageSize-store, i18n en/ru/zh). Фикс A:
    `normalizeRunFailure` — строка/объект `{code}` → публичный код CP, иначе
    `EXECUTION_FAILED`, невалидная форма → ключ отсутствует (общий для
    detail/list). Фикс B: `retriedFrom:null` принят, ключ только при truthy.
    Evidence: полный suite дважды **159 файлов 1874/0 FAIL**, lint
    **0 errors/43 warnings** = baseline, оба scheduler-smoke **PASS**, GUI
    build PASS, E2E на стенде (201 без `retriedFrom`, list-контракт
    `total=13` без `tasks`/`manifest_snapshot`, негативы → 400, live fix A:
    failed-ран → `failure.code=PROCESS_FAILED`), GUI-E2E **15/15** (CDP:
    default 20 → pageSize 10 → стр.2 offset=10, Refresh, failure-код в
    строке), regression-тесты A/B **красные** при точечном revert хелпера
    (3 FAIL) и зелёные после восстановления; diff чист (нет
    manifest_snapshot/CDP-утечек, package.json/миграции/schema не тронуты).
19. ~~Metrics MVP: system status (WMM-20261216-01)~~ ✅ — два read-only
    эндпоинта: runtime `GET /api/internal/system/stats` (FR1-снимок,
    per-block try/catch, mount `/api/internal/system`) + CP
    `GET /api/v1/system/status` (admin-only, allowlist-сериализатор,
    gateway-op `systemStats` timeout 5с/16 КиБ, runtime упал → **200**
    `runtime:null` + `degraded:true`); миграция `browser_instances.running_at`
    (start-duration), KV `runtime_crash_count` (вход в `failed`),
    KV `scheduler_last_tick_at` (конец `tick()`); GUI-секция System в
    Settings (admin, Refresh, i18n ×3). `/health*` не тронуты, container-CPU
    out-of-scope. Evidence: suite трижды **166/1951 0 FAIL**, lint **0/43**
    = baseline, build PASS, smoke ×2, E2E на стенде (curl + sqlite-сверка,
    негативы 401/403, AC3 → 200 `runtime:null`), GUI-E2E CDP **16/16**;
    доки `docs/API.md`(+en/zh) и TS.md §23.3/§25.9 обновлены.
20. ~~Log retention (WMM-20261216-02, TS §23.4)~~ ✅ — движок
    `cleanupLogs` (каталоги в `runs/` + `profile_*.log`, возрастной
    отсеч + size-cap oldest-first, активные исключения из БД →
    `skipped_active`, realpath-containment + symlink-skip,
    `freed_bytes` = сумме stat до rm, KV-стамп `log_cleanup_last`),
    триггеры boot + луп 24ч + ручной run (single-flight → 409);
    runtime `GET/PUT /api/settings/retention` + `POST …/run` (400
    `INVALID_RETENTION`, политика в KV — переживает рестарт, дефолты =
    старые константы); CP session-owner + CSRF, upstream-down → **502
    `RUNTIME_UNAVAILABLE`**, audit `log_retention_*`; gateway-срез
    `getLogRetention`/`updateLogRetention`/`runLogCleanup` (литеральный
    allowlist, 5с/30с, 16 КиБ); GUI-store + карточка Log retention в
    Settings (все роли, i18n ×3). `cleanupRunLogs` удалён. Evidence:
    suite дважды **171/2007 0 FAIL**, lint **0/43** = baseline, build
    PASS, smoke ×2, E2E на стенде (fixtures 60д → POST run removed 2 /
    freed 34, KV-сверка, boot-очистка после рестарта, victim/core/log
    целы, негативы 401/403/400), GUI-E2E CDP **19/19**; доки
    `docs/API.md`(+en/zh), TS.md §23.4, CHANGELOG обновлены. Наблюдение:
    `automation-v1/runs/**` не чистится — кандидат отдельного среза.

## Browser runtime

- Контракт `BrowserRuntime` (start/stop/getStatus/getCdpEndpoint/getStreamTarget/cleanup/reconcile)
- `LocalXvfbRuntime` — Xvfb + CloakBrowser + x11vnc/websockify внутри user runtime container
- Profile lease (manual/automation)
- Persistent profile storage
- Crash recovery и orphan cleanup
- Graceful shutdown

## Web UI

- Отделение Vue renderer от Electron
- HTTP/WebSocket client layer
- Login/auth UI
- Profiles, Proxies, Extensions management
- Browser stream (noVNC) integration
- Automation projects, runs, scheduler UI

## Automation и scheduler

- Projects / Runs / Run Tasks
- Executor с concurrency limits
- Scheduler с recovery после restart
- External trusted Python process
- CDP endpoint routing

## Production hardening

- Docker-first provisioning: один runtime container на пользователя
- Restricted control-plane-to-Docker provisioning boundary; Docker socket недоступен user runtime
- Persistent isolated per-user data/log volumes
- Shared operator-approved automation catalogue, read-only и versioned
- Authenticated routing API/WebSocket/stream только в runtime своего пользователя
- TLS termination
- Authentication (API, noVNC)
- Web auth/session/CSRF
- Reverse proxy setup
- Resource limits
- Health checks
- Backup/restore
- Monitoring и alerting
- Security review

## Наблюдения (не acceptance, кандидаты отдельных срезов)

- **`<dataDir>/automation-v1/runs/**` вне log retention** (WMM-20261216-02)
  — очистка `cleanupLogs` покрывает только `logs/` (каталоги в
  `logs/runs/`, `profile_*.log`, не трогая `core.log*`/`profiles/`);
  артефакты ранов в `automation-v1/runs/` (manifest/шаги/вывод) растут
  без возрастного отсеча. Кандидат отдельного среза с той же
  политикой-в-KV и актив-исключениями, **не** acceptance текущей задачи.

- **Migration-order quirk scheduler-v1** — ~~исправлено в WMM-20261011-01~~
  (ensure-хелпер `ensureSchedulerV1Tables` в `migrateTables`, один проход =
  готовая БД; `createSchedulerV1Queries` не падает `no such table`).
  Аддитивный ensure, widening-ветка больше не создаёт таблицы.
- **Smoke-сценарии и offer-gate env**: ~~закрыто WMM-20261019-01~~
  `scheduler-runtime-loop-smoke` и
  `scheduler-v1-handoff-smoke` требовали `WEBMM_CATALOGUE_ROOT` +
  `WEBMM_CP_POLICY_PATH` фикстуры (10-03 gate читает каталог оттуда);
  восстановлено в slice 2 env-фикстурой, проверено зелёным прогоном
  2026-12-07 — при будущих правках gate'а
  сценарии следует держать синхронно.
- **profile-path.test.js** — ~~закрыто WMM-20261019-01~~ (Linux-пути в
  тестах, 22/22, 2026-12-07).
- **Хостовый load-gate в тестах** — ~~закрыто WMM-20261207-01~~:
  `isHostLoadGateOpen()` читает реальные `os.loadavg()`/`freemem()`; тесты,
  проходящие через `arbiterStep`/`POST /runs`, обязаны детерминировать гейт
  (spy `os` в beforeEach + `vi.restoreAllMocks` в afterEach), иначе на
  нагруженной машине или в параллельном прогоне ловим `paused` /
  `DISPATCH_PAUSED_OVERLOAD` вместо контрактных статусов.
- **cronExpr:null на прямом runtime-create** — ~~исправлено в WMM-20261011-03~~
  (`null` = отсутствие ключа на обоих слоях; бывший 503 доказан закрытым
  живьём; suites 1124/5 pre-existing, lint 0).

## Отложенные архитектурные решения
Направления развития согласно [TS.md](TS.md):

- WebRTC streaming (вместо noVNC)
- Distributed workers
- PostgreSQL / multi-host control plane
- Full SaaS tenancy, billing и self-service quotas
- Billing
- Untrusted automation sandbox
- Autoscaling
- Legacy import
- **Rotation URL: задание/вызов `proxy_rotation_url`** (отдельный
  outbound/SSRF threat model, см. TS.md §11.1, §25.5) — отложено
  2026-12-16 как неактуальное: механизм rotate в runtime уже работает
  (автовызов в check/start), закрыто только «задание» поля через CP/GUI.
  Не возвращать в ближайшие кандидаты без прямого запроса владельца.
