# API MultiManager Server

## Статус

Стабильный server API ещё не реализован. Целевой prefix `/api/v1`
взят из [TS.md](../TS.md). Точные endpoints появляются в этом файле
только одновременно с кодом и tests.

## Целевые принципы

- REST + WebSocket (same-origin WS для Web UI браузера)
- аутентификация (Bearer token / session)
- input validation
- стабильные DTO и error codes
- HTTP API не возвращает внутренние CDP endpoints, PID, proxy credentials
- Web UI теперь browser-based: тот же origin, что и API; WebSocket использует тот же TLS/authentication layer

Общий целевой error envelope зафиксирован в [TS.md](../TS.md).

## Планируемые группы ресурсов

Перечисление без выдуманных DTO. Точные endpoints определяются задачей
реализации:

- auth
- profiles
- browser instances / stream tickets
- proxies
- extensions
- cookies
- projects
- runs / tasks
- schedules
- logs
- health

## Правила документирования

- Новый endpoint документируется только после появления кода и tests
- Точные DTO и коды ошибок фиксируются в этом файле реализацией
- Изменения API отражаются в `TASK.md` и `CHANGELOG.md`

## Переходное состояние API

В рамках задачи `WMM-20260910-01` удалены legacy desktop API:
- `/api/multi-control/**` — все endpoints удалены, авторизованный запрос получает стандартный 404 Express
- `/api/window-arranger/**` — все endpoints удалены, авторизованный запрос получает стандартный 404 Express

Остальные API groups (profiles, browser, proxies, extensions, cookies, runs, schedules) сохраняют текущее поведение.

### Browser API transition

`POST /api/browser/:id/start` и `GET /api/browser/:id/status` возвращают новые DTO без раскрытия внутренней информации:

**Start response** (вместо pid/cdp_port/ws_endpoint):
```json
{ "status": "success", "profile_id": "...", "browser_instance_id": "uuid-v4" }
```

**Status response** (вместо pid):
```json
{ "id": "...", "status": "running", "browser_instance_id": "uuid-v4" }
```

Trusted in-process CDP access выполняется через `runtime-provider.getCdpPort(profileId)` (для `profile-tabs`, `executor`, `internal`).

### Browser runtime errors (WMM-20260919-01)

Публичные browser DTO не изменились (`browser_instance_id` — opaque UUID
или `null`, без PID/CDP/VNC/display/argv/путей). Добавлен наблюдаемый
маппинг новых runtime-ошибок:

- `RUNTIME_UNSUPPORTED_PLATFORM` → `503` (non-Linux, без silent fallback);
- `RUNTIME_RESOURCE_EXHAUSTED` → `503` (исчерпаны display/ports, без spawn);
- остальные маппинги (`404`/`409`/`400`/`502`) без изменений.

### Control-plane lifecycle (WMM-20260921-01)

Только следующие control-plane endpoints существуют:

- `POST /api/v1/auth/login { login, password }` → `{ user, csrfToken }`
  (cookie `webmm_session`: `HttpOnly+Secure+SameSite=Lax+Path=/`);
- `POST /api/v1/auth/logout` → `{ ok: true }` (требует сессию + CSRF);
- `GET /api/v1/auth/me` → `{ user }` (требует сессию);
- `POST /api/v1/runtime/ensure` → `{ state }` (сессия + CSRF);
- `GET /api/v1/runtime` → `{ state }` (сессия);
- `POST /api/v1/runtime/stop` → `{ state }` (сессия + CSRF);
- узкий admin `POST /api/v1/operator/users`
  `{ action: 'create'|'disable', ... }` (сессия admin + CSRF).

`state` — только `absent|starting|running|stopping|failed`. Ответы runtime
не содержат container ID, hostname, портов, labels, mounts и внутренних
ошибок. `userId` выводится только из сессии; ни один параметр/query/header/
body не выбирает пользователя, image или Docker-опции.

### Authenticated runtime gateway (WMM-20260922-01)

Единственная маршрутизируемая операция (не generic reverse proxy):

- `GET /api/v1/runtime/health` (требует сессию; read-only, CSRF не нужен).

Поведение:

- registry отсутствует либо state ≠ `running` → `409`
  `{ "error": { "code": "RUNTIME_NOT_READY" } }` без upstream-вызова
  (ничего не создаёт/стартует/останавливает);
- upstream фиксирован: `GET http://runtime-<suffix>:3000/health`, где
  `<suffix>` — детерминированный `sha256(userId)`-суффикс, выведенный
  сервером только из session-`userId` (уникальный alias на пользователя;
  общий alias `runtime` не используется — Docker DNS для него неоднозначен
  на multi-homed singleton), timeout 5s, тело до 16 KiB,
  `Authorization: Bearer <derived>` (HMAC-SHA-256 от
  `WEBMM_RUNTIME_AUTH_KEY`, в памяти, никогда в ответах/логах/БД);
- успех — ровно `200 { "status": "ok" }` (без endpoint/IP/портов/ID/labels);
- DNS/connect/timeout/malformed/oversized/non-2xx → `503`
  `{ "error": { "code": "RUNTIME_UNAVAILABLE" } }`;
- пользователь A не может достичь B никаким полем ввода; disabled/expired
  сессия отклоняется до внутреннего соединения.

Явно НЕ exposed: `/api/profiles`, `/api/browser`, cookies, extensions, logs,
`/profile-info`, WebSocket, CDP, VNC, websockify. GUI/API-клиент не менялся.
Профильные API поверх этого канала — отдельная следующая задача.

### Authenticated profile management (WMM-20260922-02, accepted)

Существующее Profile Management перенесено на принятую серверную модель
`web Profile UI → authenticated control plane → только runtime текущего
session-пользователя`. Второй profile-подсистемы нет: runtime остаётся
единственным владельцем данных (`src/api/profiles.js`,
`src/api/validate.js`, `src/db/queries.js`, генерация fingerprint), control
plane — типизированный конечный allowlist поверх того же приватного канала.

Web-граница сессии (тот же контракт, что lifecycle-срез): renderer создаёт
сессию только через `POST /api/v1/auth/login { login, password }` →
`{ user, csrfToken }` (cookie `webmm_session` HttpOnly; CSRF — только в
памяти), восстанавливает через `GET /api/v1/auth/me` → `{ user, csrfToken }`
(успешный restore ротирует CSRF — хранится только хэш, прошлый токен умирает,
last-writer-wins между вкладками), завершает через
`POST /api/v1/auth/logout` (CSRF). Views профилей рендерятся только при
существующем `user` (router guard + store gate); без сессии store получает
`401` и ничего не запрашивает. Web UI никогда не читает, не хранит и не
отправляет runtime Bearer credential: `Authorization`-заголовков нет ни в
клиенте, ни в сторах, ни в Settings/StatusBar. Пакетный импорт — диалог
«Batch import» в Profiles (JSON-массив 1..500, клиентская проверка формы)
через тот же `POST /api/v1/profiles/batch`.

Публичные операции (все требуют сессию; мутации — дополнительно CSRF;
`userId` только из `req.cpUser.user_id`; registry не `running` → `409
RUNTIME_NOT_READY` без upstream-вызова и без автостарта):

- `GET /api/v1/profiles` → `[{...}]` (только свои записи);
- `GET /api/v1/profiles/:profileId` (UUID, иначе `400
  INVALID_PROFILE_INPUT`);
- `POST /api/v1/profiles` → `201` (строгая схема; `profile_path`/
  fingerprint-внутренности/неизвестные поля → `400`);
- `POST /api/v1/profiles/batch` → `201` (1..500 записей, тело до 1 MiB);
- `PUT /api/v1/profiles/:profileId` → `200` (смена `platform` —
  существующая серверная регенерация fingerprint; несвязанные поля её не
  вызывают; `profileId`/номер/состояние стабильны);
- `POST /api/v1/profiles/:profileId/regenerate` → `200`;
- `POST /api/v1/profiles/:profileId/assign-email { email }` → `200`;
- `DELETE /api/v1/profiles/:profileId` → `204` (удаление запущенного —
  `409 PROFILE_CONFLICT`, как в domain);
- `POST/PUT /api/v1/profiles...` при дубле email → `409 EMAIL_ALREADY_ASSIGNED`
  с `details: { email, owner: { id, name } }` (только непустые строки; GUI
  показывает «Email уже занят аккаунтом "<name>" (<email>)», модалка остаётся
  открытой);
- `GET /api/v1/proxies` — reference-данные текущего runtime (без credentials).
- `GET /api/v1/extensions` — owner-scoped каталог расширений;
  `POST /api/v1/extensions` принимает только raw `application/zip` до 20 MiB;
  `PATCH /api/v1/extensions/:id` принимает только `{ "enabled": boolean }`;
  `DELETE /api/v1/extensions/:id` возвращает `409 EXTENSION_IN_USE` для
  назначенного профилю пакета. Все mutation требуют CSRF. DTO не содержит
  archive, checksum, путь или runtime endpoint.

Upstream фиксирован на операцию: метод и runtime-путь выбираются из
литерального map (`RUNTIME_PROFILE_OPS`), `profileId` подставляется только
как один encoded сегмент после UUID-валидации; форвардятся только
`Authorization` (derived Bearer), `Accept: application/json`,
`Content-Type: application/json` и `Connection: close`. Тело — до 64 KiB
(1 MiB для batch), ответ — до 256 KiB с JSON-валидацией. Query, redirect,
upgrade, WebSocket и wildcard запрещены. Пагинация runs-history кодируется
в сам путь (`GET /api/automation-runtime/runs/list/:limit/:offset`), поэтому
и list-операция проходит этот же канал без query (сегменты — только
canonical-целые в bounds, подставляются сервером из валидированных чисел).

Сериализатор сохраняет всё нужное существующему UI (номер, имя, platform,
timezone, tags, notes, идентификаторы email/username/адресов, `proxy_id`,
extension IDs, статус, безопасные fingerprint-поля) и опускает секреты
(`email_password`, `twitter_password`, `twitter_auth_token`,
`discord_password`, `discord_token`, `wallet_password`), proxy-credentials,
`profile_path`/пути, PID/display/CDP/VNC-эндпоинты, Docker-метаданные и
токен. Ответ несёт только `has_*` presence-флаги. Семантика записи
секретов: поле отсутствует — значение сохраняется; непустая строка —
замена; явный `null` — очистка (UI шлёт `null` только по явному «clear»,
пустой ввод сохраняет).

Стабильные ошибки — envelope `{ "error": { "code", "message" } }`:
`RUNTIME_NOT_READY` (409), `INVALID_PROFILE_INPUT` (400: тело/UUID/лимит/
неизвестное поле), `PROFILE_NOT_FOUND` / `PROFILE_REFERENCE_NOT_FOUND`
(404: чужой UUID просто отсутствует в своём runtime), `PROFILE_CONFLICT`
(409: running-delete, прочие конфликты), `EMAIL_ALREADY_ASSIGNED`
(409: дубль email с `details: { email, owner: { id, name } }`),
`RUNTIME_UNAVAILABLE` (503:
timeout/disconnect/malformed/oversized/non-allowlisted ответ; без токена,
URL, IP, container ID, raw body и stack).

Явно НЕ exposed этим срезом: proxy CRUD/import/check/rotation, extension
upload/toggle/delete/assign-all и standalone `Proxies.vue`/`Extensions.vue`,
cookies/account-setup/synchronizer, browser start/stop/clean/type/stream и
bulk-действия (в мигрированном UI скрыты/disabled с нейтральным «not
available yet»), `profile_path`-редактирование, generic proxy и Docker
lifecycle.

### Manual browser lifecycle (WMM-20260922-03 + WMM-20260925-01, ACCEPTED)

Первый ручной lifecycle-срез через ту же модель: web UI → authenticated
control plane → только runtime session-пользователя → существующие
`BrowserLifecycleService` / `LocalXvfbRuntime`. Второй profile/borrow-системы
нет.

Публичные операции (все требуют сессию; Start/Stop — дополнительно CSRF;
`userId` только из `req.cpUser.user_id`; registry не `running` → `409
RUNTIME_NOT_READY` без upstream и без автостарта; query/redirect/upgrade/
WebSocket запрещены):

- `POST /api/v1/profiles/:profileId/browser/start` (`{}` до 4 KiB) →
  `200 running` после синхронной готовности либо `202 starting`;
- `POST /api/v1/profiles/:profileId/browser/stop` (`{}`) → `200`
  (идемпотентен: повторный stop возвращает safe `stopped`-DTO);
- `GET /api/v1/profiles/:profileId/browser/status` → `200` safe DTO.

Safe DTO — только `{ profile_id, browser_instance_id, state,
updated_at, failure? }`, где `state ∈
starting|running|stopping|stopped|failed`, `failure` отсутствует вне
`failed` и несёт только стабильный код (`BROWSER_START_REJECTED |
BROWSER_START_FAILED`) с фиксированным сообщением. Никаких
PID/display/портов/CDP/VNC/websockify-URL/argv/путей/credentials/
Docker-метаданных/raw-ошибок.

Upstream — узкий runtime-адаптер `POST|GET
/api/browser-lifecycle/:profileId/{start|stop|status}` (Bearer, тот же
приватный per-user канал; наследованный `/api/browser/*` wholesale не
публикуется). Литеральный map `RUNTIME_BROWSER_OPS`; bounded timeouts:
Start 45s (полная Xvfb→CDP→x11vnc→websockify readiness), Stop 20s, Status
5s; ответы до 256 KiB с JSON-валидацией и сериализацией. Внутри Start-бюджета
lifecycle ждёт CDP-ready по server-owned константе
`BROWSER_CDP_READY_TIMEOUT_MS=26000` (замер WMM-20260930-03: 10 fresh
first-start сэмплов, observed max ~20–25с + margin 5с; значение — не client
input, скрипты его не переопределяют). Desktop handoff сохранён: профиль
`running`, а CDP endpoint — executor/скрипту только после verified readiness;
формат `context.json` и Python-протокол не менялись. Исчерпание бюджета даёт
ровно один safe `BROWSER_START_FAILED` с release lease и scoped cleanup.

Durable-инвариант — максимум один нетерминальный lease на профиль в
runtime-SQLite (`browser_instances` + `profile_leases`, PK на `profile_id`
как транзакционный guard; `ownerId` — opaque identity, не cookie/token):
второй Start (включая конкурентный и automation-фиxture) → `409
PROFILE_BUSY` без spawn; каждый failed-start — reverse-order cleanup,
`failed`, release lease, данные сохранены, повтор разрешён; Stop —
`releasing/stopping` → scoped cleanup → терминальный коммит → release;
active lease блокирует delete профиля; boot reconcile (до приёма трафика)
селит незавершённые записи в safe terminal + release (идемпотентно, без
pkill/wildcard).

Стабильные ошибки: `INVALID_BROWSER_INPUT` (400: UUID/body/query),
`PROFILE_NOT_FOUND` (404: чужой UUID отсутствует в своём runtime),
`PROFILE_BUSY` (409), `BROWSER_START_REJECTED` (409: известная невалидная
локальная конфигурация), `BROWSER_START_FAILED` (503), `RUNTIME_NOT_READY`
(409), `RUNTIME_UNAVAILABLE` (503: timeout/disconnect/malformed/
oversized/non-allowlisted; без токена/URL/IP/container ID/raw body/stack).

### Interactive browser stream (WMM-20260925-02 + WMM-20260926-01, ACCEPTED)

`POST /api/v1/profiles/:profileId/browser/stream-ticket` требует session,
CSRF, UUID и строго пустой JSON-object до 4 KiB; query запрещён. Маршрут
сначала читает узкий runtime status и не запускает, не останавливает и не
reconcile runtime. Если instance не `running`, ответ `409 BROWSER_NOT_RUNNING`;
чужой/отсутствующий profile сохраняет `404 PROFILE_NOT_FOUND`, неготовый runtime
— `409 RUNTIME_NOT_READY`, upstream недоступен — `503 RUNTIME_UNAVAILABLE`.

Успешный `201` содержит ровно `{ browserInstanceId, expiresAt, wsPath,
protocol }`. `protocol` имеет вид `webmm.stream.<opaque-token>`; token — 32
random bytes base64url, TTL 60 s, однократный, хранится в SQLite только как
SHA-256 hash. Он не передаётся в URL/query/cookie/storage/log/error. Клиент
передаёт единственный protocol как `Sec-WebSocket-Protocol` в same-origin
`GET /api/v1/browser-stream`.

Публичный WSS gateway требует настроенный exact `WEBMM_CP_PUBLIC_ORIGIN`:
production принимает только один HTTPS origin, а локальный HTTP loopback
допустим только при `WEBMM_CP_DEV_MODE=true`. Gateway валидирует
path/query/protocol/Origin/Host/session
до runtime-контакта и atomically consumes ticket. Unknown/expired/used/revoked
ticket дают одинаковое закрытие `1008 STREAM_UNAUTHORIZED`; bridge failure —
`1008 STREAM_UNAVAILABLE`, не-running browser — `1008 BROWSER_NOT_RUNNING`.
Любой другой или query-bearing public Upgrade получает bounded HTTP `404` с
`Connection: close`, не создавая session/ticket/runtime work.
Gateway получает runtime alias и Bearer только server-side, затем обращается к
private-only runtime bridge. Он не является generic proxy и не раскрывает
CDP/VNC/websockify address, Docker/IP/port, path или runtime credential.

Private runtime bridge не является public API: он требует derived runtime
Bearer, сверяет running profile-instance и только затем открывает один
валидированный loopback WebSocket к websockify. Preliminary Linux Docker smoke
записал `94 PASS / 0 FAIL`, включая два одновременных isolated stream и replay
rejection. До production acceptance остаются обязательные исправления
final-SHA Linux proof в `WMM-20260926-01`. Детали:
`docs/STREAM_GATEWAY_RESULT.md`.

### User proxy catalogue (WMM-20260926-02 rev3 + check/import WMM-20261207-03 + export WMM-20261214-01 + bulk check WMM-20261215-01, accepted)

Первый proxy vertical slice поверх той же модели (сессия + CSRF, только
runtime session-пользователя, литеральный map gateway). Distribution добавлен
WMM-20261013-02 (см. раздел «Proxy distribution»); check/timezone/import —
WMM-20261207-03 (см. ниже); export text/JSON — WMM-20261214-01 (см. ниже);
массовый check выделенных строк — WMM-20261215-01 (см. ниже).
Задание `proxy_rotation_url` по-прежнему отсутствует — для него нужен
отдельный SSRF/outbound threat model.

Публичные операции (`userId` только из сессии; registry не `running` →
`409 RUNTIME_NOT_READY` без upstream и без автостарта; query запрещён):

- `GET /api/v1/proxies` → `[{...}]` (только свои записи);
- `GET /api/v1/proxies/:proxyId` (канонический положительный integer, иначе
  `400 INVALID_PROXY_INPUT`);
- `POST /api/v1/proxies` → `201` (строгая схема; неизвестные поля, в том
  числе `proxy_rotation_url`, → `400`);
- `PUT /api/v1/proxies/:proxyId` → `200` (опущенные поля сохраняются;
  credentials меняются только парой, явный `null`/`null` — очистка);
- `DELETE /api/v1/proxies/:proxyId` → `204` (назначенный профилям —
  `409 PROXY_IN_USE` без неявной очистки назначений);
- `POST /api/v1/proxies/:proxyId/check` → `200 {ok, ip, timezone, error}`
  (WMM-20261207-03, без тела; см. threat model ниже);
- `POST /api/v1/proxies/import {text}` → `201 {count, duplicate_count}`
  (WMM-20261207-03, текст до 100000 симв.);
- `GET /api/v1/proxies/export/text` → `200 text/plain` attachment
  (WMM-20261214-01, без CSRF — safe method, см. раздел ниже);
- `GET /api/v1/proxies/export/json` → `200 application/json` attachment
  (WMM-20261214-01, те же условия входа);
- `POST /api/v1/proxies/check-selected {proxy_ids}` → `200 {results,
  selected_count, checked_count, ok_count, failed_count, truncated}`
  (WMM-20261215-01, 1..1000 ids, session + CSRF, см. раздел ниже).

Owner read DTO — `{ id, type, host, port, username, password, has_auth,
is_active, created_at, updated_at }`: аутентифицированный владелец видит и
редактирует свою пару в своём runtime. `id` — AUTOINCREMENT runtime-SQLite:
уникален только внутри своего runtime, чужой числовой ID в своём runtime
просто отсутствует (404) и никогда не отдаёт чужие данные. Шифротекст,
версия ключа, rotation URL, `last_ip`, пути, PID/CDP/VNC/argv и
Docker-метаданные не возвращаются никогда, включая ошибки и логи; сама пара
не попадает в логи, audit, ошибки, URL, события и evidence. Единственные
намеренные места с credentials — owner-ответ API и приватный argv
CloakBrowser-процесса. `ProxyWrite` принимает ровно `type` (`http|https|
socks5`), `host` (нормализованное DNS-имя или IP-литерал без схемы/пути/
userinfo/пробелов), `port` (`1..65535`), опциональную пару
`username`/`password` (только вместе) и `is_active`. Валидация не выполняет
DNS или сетевых вызовов; `host+port` уникален в пределах одного runtime.
Сообщения ошибок не повторяют host и credentials.

Стабильные ошибки: `INVALID_PROXY_INPUT` (400), `PROXY_NOT_FOUND` (404),
`PROXY_DUPLICATE` (409: нормализованный `host:port` занят),
`PROXY_IN_USE` (409), `PROXY_CHECK_FAILED` (502: ошибка ротации/транспорта
check), `RUNTIME_NOT_READY` (409), `RUNTIME_UNAVAILABLE` (503).

Upstream — семь литеральных операций runtime-адаптера (`getProxy`,
`createProxy`, `updateProxy`, `deleteProxy`, существующий `listProxies` плюс
`checkProxy`/`importProxies` на отдельном internal-адаптере
`/api/internal/proxy-ops`); тела до 64 KiB (import — до 128 KiB), ответы до
256 KiB, фиксированные заголовки, без query/redirect/upgrade/WebSocket/
wildcard. Назначение `proxy_id` — существующие profile create/update
(owner-scoped, `PROFILE_REFERENCE_NOT_FOUND` для чужих ID). Смена proxy у
запущенного профиля не останавливает/стартует браузер: активный instance
хранит стартовый snapshot, UI показывает restart-required уведомление.

Явно НЕ exposed: задание/вызов `proxy_rotation_url` (поле отклоняется
zod-схемой `ProxyWrite`; check уважает уже заполненное поле), sharing,
quota/billing, bulk-операции по выделенным строкам кроме массовой проверки
(массовая проверка выделенных — WMM-20261215-01, раздел ниже; distribute
preview — по режимам `used|all`, не по ids), отдельный `GET /:proxyId/timezone`
(таймзона возвращается в ответе check).

#### Proxy export (WMM-20261214-01, implemented)

Два литерального GET поверх уже существующего `listProxies`: CP собирает
тело сам — новых gateway-op, runtime-роутов и ошибок нет. Вход: session, без
CSRF (safe method), query → `400 INVALID_PROXY_INPUT`; registry не `running`
→ `409 RUNTIME_NOT_READY` до upstream; malformed upstream → `503
RUNTIME_UNAVAILABLE`. Оба пути содержат два сегмента после `/proxies` и не
пересекаются с `GET /proxies/:proxyId`.

- `GET /api/v1/proxies/export/text` → `200 text/plain; charset=utf-8`;
  тело — по одной строке `type://username:password@host:port` (без пары —
  `type://host:port`) в порядке `listProxies`, `\n`-разделители, trailing
  newline; пустой список → 200 с пустым телом;
- `GET /api/v1/proxies/export/json` → `200 application/json; charset=utf-8`;
  тело — массив элементов ровно с шестью ключами `{type, host, port,
  username, password, is_active}` (`username`/`password` — string|null,
  `is_active` — boolean); пустой список → `[]`;
- оба: `Content-Disposition: attachment; filename="webmm-proxies-YYYY-MM-DD.txt|.json"`
  (только UTC-дата, filename детерминирован) и `Cache-Control: no-store`.

Security contract: это тот же owner-scoped read DTO, что владелец получает в
`GET /api/v1/proxies` — новых субъектов доступа нет. `proxy_rotation_url`,
`last_ip`, `location`, id и timestamps не включаются в оба формата;
credentials в теле ответа — осознанное owner-исключение (TS.md §11.2), но
не попадают в логи, audit, ошибки, URL и evidence: audit `proxy_export`
пишет только `{format, result}`. Сетевых вызовов при экспорте нет (outbound
policy не затрагивается). Форматтеры — чистые функции
`serializeProxyExportText`/`serializeProxyExportJson` в
`src/control-plane/proxy-serializers.js`, malformed → `null`.

Известное ограничение text-формата (фиксируется, не чинится): regex
`parseProxy` не пропускает `:` в username и `@` в password и не
percent-decode'ит, а форма `host:port` несовместима с IPv6-хостами, поэтому
round-trip export→import работает для стандартных credentials и
DNS/IPv4-хостов; для прочих случаев точная копия — JSON-формат. GUI:
dropdown **Export** (Text/JSON) в toolbar страницы Proxies скачивает файл
через store-экшен `exportProxies` (GET blob → anchor), ошибка скачивания —
`message.error`.

#### Bulk check selected (WMM-20261215-01, implemented)

Один CP-роут фан-аутит на уже существующий gateway-op `checkProxy` —
новых gateway-op, runtime-роутов, ошибок и миграций нет. Вход: session +
CSRF, без query (`400 INVALID_PROXY_INPUT`), строгая zod-схема
`{proxy_ids}` — 1..1000 положительных canonical integer
(`1..2147483647`), unknown keys и пустой массив → 400, byte-limit 64 КиБ;
дубликаты дедуплицируются с сохранением порядка первого вхождения.
Порядок: session → CSRF → query → валидация → `profileContext`
(`409 RUNTIME_NOT_READY` до upstream) → фан-аут; все негативы не порождают
runtime-контактов.

- `POST /api/v1/proxies/check-selected` → `200` с ровно шестью ключами
  `{results, selected_count, checked_count, ok_count, failed_count,
  truncated}`; `results` — элементы ровно с пятью ключами `{id, ok, ip,
  timezone, error}` (`ip` ≤200, `timezone` ≤64, `error` ≤500 симв.) в
  порядке дедуплицированного входа; `selected_count` — размер входа после
  дедупа, `checked_count` — `results.length`, `truncated` — boolean;
- параллелизм — пул из 5 вызовов на стороне CP (константа, инжектируемая
  опцией роутера; runtime-настройка `proxy_check_parallel` не читается),
  per-op таймаут gateway 45с; **дедлайн ответа 120с**: что не успело —
  `truncated: true`, недопроверенные ids не включаются в `results`
  (худший суммарный ответ ≤ 120с + 45с in-flight);
- per-id маппинг: `200` + валидный body → элемент; `404 PROXY_NOT_FOUND`
  (устаревшая строка выборки) и `502` (rotation/check transport, код из
  upstream) → элемент `ok:false`, батч не валяется; любой другой статус /
  `RUNTIME_UNAVAILABLE` (timeout, connect, malformed body) → **503
  fail-closed** на весь запрос (уже персистнутые проверки остаются в
  runtime, повторный клик безопасен — check идемпотентен по эффекту).

Security contract: fan-аут идёт только в runtime сессионного пользователя
(чужие ids → per-id `PROXY_NOT_FOUND` из его же БД, owner-scoped, как у
одиночного check); outbound-пробы — та же модель threat model ниже
(сохранённый `host:port`, фиксированные цели, rotation только при уже
заданном поле), количество и скорость ограничены пулом 5 + дедлайном 120с
+ bound ≤1000. Ответ — allowlist `{id, ok, ip, timezone, error}`: никаких
credentials, `proxy_rotation_url`, `last_ip`, хостов/портов. Audit
`proxy_check_selected` — только счётчики `{selected, checked, ok, failed,
truncated}` + `result`, без ids/ip/timezone/тела; ошибки входа —
`result:'invalid_input'`. Сериализатор — чистая функция
`serializeProxyCheckSelectedResult` (malformed → `null` → 503).

GUI: колонка чекбоксов (row-selection, паттерн Profiles) + счётчик
выделенных + кнопка **Check Selected** в toolbar (disabled при пустом
выделении, loading во время запроса, store-экшен `checkSelected` с
таймаутом 180с); успех — итоговый тост со счётчиками, `truncated` —
дополнительное предупреждение «повторите», затем `fetchAll`; выделение
после проверки сохраняется (позволяет проверить хвост повторным кликом).

#### System status (WMM-20261216-01, implemented)

Диагностический снимок метрик (TS §23.3 Metrics MVP): два read-only
эндпоинта, `/health` не меняется (§21.1 — health раскрывает минимум).

**Runtime `GET /api/internal/system/stats`** — Bearer (глобальный
`authMiddleware`, тот же internal-класс, что `proxy-ops`), без query/тела,
mount `/api/internal/system` в `core/app.js`. Ответ — ровно эти ключи,
значения числа либо `null`, состояния — enum schema:

```
{ collected_at,
  browser_instances: {starting,running,stopping,stopped,failed,orphaned},
  leases: {manual:{acquiring,active,releasing,failed}, automation:{...}},
  tasks: {queued,waiting_lease,starting_browser,running,completed,cancelling,cancelled,failed,timed_out},
  runs: {queued,running,completed,partial,cancelling,failed,cancelled,timed_out},
  scheduler: {last_tick_at|null, tick_age_ms|null, pending_occurrence_lag_ms|null, active_schedules},
  durations: {browser_start_avg_ms|null, browser_start_max_ms|null, browser_start_samples,
              task_avg_ms|null, task_max_ms|null, task_samples},
  process: {load_avg_1m, free_mem_bytes, total_mem_bytes, rss_bytes, cpu_user_ms, cpu_system_ms},
  disk: {data_total_bytes, data_free_bytes, logs_total_bytes, logs_free_bytes},
  streams: {bridge_active} }
```

Каждый блок собирается независимо (свой try/catch): сбой одного источника
→ блок `null`, не 500. `disk` — `fs.statfs` (недоступен → `null`, не
ошибка); `process` — уровень процесса, container-level CPU вне scope.

**CP `GET /api/v1/system/status`** — `requireSession`, только admin
(иначе `403 FORBIDDEN`), без query (`400 INVALID_STATUS_INPUT`) и без
CSRF (GET); audit `system_status_read` несёт только userId/correlation/
result. Ответ (allowlist-сериализатор `system-serializers.js`, чистая
функция: только числа/enum/ISO — никаких путей, env, строк ошибок):

```
{ collected_at, version, degraded: bool,
  control_plane: { runtimes:{absent,starting,running,stopping,failed},
                   runtime_crash_count, dispatch:{slots_used,slots_max,paused,heartbeat_age_ms|null},
                   streams:{active}, process:{...}, disk:{cp_total_bytes,cp_free_bytes} },
  runtime: <FR1-снимок> | null,
  runtime_status: absent|starting|running|stopping|failed,
  runtime_error: 'RUNTIME_UNAVAILABLE'|null }
```

- `degraded = runtime === null || runtimes.failed > 0 || slots_max === 0`.
- Runtime-часть идёт через типизированный gateway-op `systemStats`
  (`GET /api/internal/system/stats`, Bearer, timeout 5000 мс, лимит
  ответа 16 КиБ); апстрим недоступен/малформен → **200** с
  `runtime: null` + `runtime_error` (не 409/5xx — метрики нужны именно
  когда всё упало, AC3), в отличие от CRUD-роутов.
- `runtime_crash_count` — персистентный KV `cp_system_config`,
  инкрементируется в `registry.setState` при переходе **в** `failed` из
  другого состояния (повторный `failed→failed` не двойной счёт).
- `heartbeat_age_ms` — now − самый свежий `cp_runner_heartbeat.updated_at`;
  `tick_age_ms`/`pending_occurrence_lag_ms` — из runtime KV
  `scheduler_last_tick_at` (штампуется в конце успешного `tick()`) и
  non-terminal occurrences соответственно.
- Семантика среза: terminal-строки `browser_instances` прюнятся
  (20/профиль), поэтому `failed`-счётчики и `durations.*` описывают
  текущий срез/недавние строки, а не накопленную историю.
- GUI: Settings → секция **System status** (admin, без авто-поллинга,
  кнопка Refresh, `degraded` → warning), store `system-status.js`,
  i18n en/ru/zh.

#### Log retention (WMM-20261216-02, implemented)

Конфигурируемая очистка логов (TS §23.4): policy — mutable application
config в KV (`system_config`: `log_retention_days`,
`log_retention_max_bytes`, стамп `log_cleanup_last`), **не env** —
настройка переживает рестарт (TS §26.1). Дефолты равны прежним
константам: 30 дней / 1 073 741 824 байт (1 GiB) — до первого PUT
поведение не меняется.

**Runtime `GET /api/settings/retention`** — Bearer (глобальный
`authMiddleware`), без query/тела:

```
{ log_retention_days: 30,          // 1..3650, integer
  log_retention_max_bytes: 1073741824,  // 10 MiB..1 TiB, integer
  last_cleanup: null | { at: ISO8601, removed: int, freed_bytes: int } }
```

**Runtime `PUT /api/settings/retention`** — частичный body (присланные
ключи валидируются и сохраняются, остальные не трогаются); вне
диапазона / не-integer / пустой body → **400 `INVALID_RETENTION`** с
границей в message. Ответ — тот же DTO, что GET.

**Runtime `POST /api/settings/retention/run`** — ручной запуск, body
должен быть пустым (`{}`), иначе 400; ответ
`{removed, freed_bytes, skipped_active, last_cleanup}`. Параллельный
запуск (single-flight) → **409 `CLEANUP_IN_PROGRESS`**. Очистка
запускается также на boot и лупом каждые 24 ч (интервал — константа,
не конфиг).

Движок (`cleanupLogs`, `src/logger/index.js`) соблюдает инварианты
§23.4: кандидаты — каталоги в `logs/runs/` (единица удаления —
каталог, семантика прежнего `cleanupRunLogs`) и `profile_*.log`;
`core.log*` и `profiles/` не кандидаты; активные исключения читаются
из БД (non-terminal раны `queued|running|cancelling|waiting_lease|
starting_browser`, профили `starting|running`) и не удаляются ни
возрастным проходом, ни size-cap (`skipped_active`); удаление только
внутри realpath(log root), symlink → skip (жертва снаружи
переживает прогон); `freed_bytes` — сумма stat-размеров **до** rm
(для каталога — рекурсивная сумма); возрастной отсеч по дням, затем
size-cap самых старых, пока сумма ≤ `log_retention_max_bytes`.
Ответы не содержат файловых путей.

**CP `GET /api/v1/settings/retention`** — `requireSession` (аноним →
401), без query → 400 `INVALID_RETENTION`, без CSRF (GET); апстрим —
gateway-op `getLogRetention` (GET, timeout 5000 мс, лимит 16 КиБ);
недоступен/малформен/вне диапазона → **502 `RUNTIME_UNAVAILABLE`**
(не 503: runtime жив, но срез не прочитан); audit `log_retention_read`.

**CP `PUT /api/v1/settings/retention`** — `requireSession` + CSRF
(иначе 403); валидация **до** апстрима (невалидный → 400
`INVALID_RETENTION`, вызов не уходит); gateway-op `updateLogRetention`
(PUT, 5000 мс); ошибки апстрима транслируются: 400 → 400
`INVALID_RETENTION`, 409 → 409 `CLEANUP_IN_PROGRESS`, сбой/таймаут →
502 `RUNTIME_UNAVAILABLE`; audit `log_retention_update`.

**CP `POST /api/v1/settings/retention/run`** — `requireSession` + CSRF,
непустое тело → 400 `INVALID_RETENTION`; gateway-op `runLogCleanup`
(POST, timeout 30000 мс, тело только `{}`); апстрим 409 → 409
`CLEANUP_IN_PROGRESS`, недоступен → 502 `RUNTIME_UNAVAILABLE`; ответ
`{removed, freed_bytes, skipped_active, last_cleanup}`; audit
`log_retention_run`. Все три op-path — литеральный allowlist
(`isAllowedRetentionPath/Method`), в общий `requestRuntime`-мап не
пробрасываются.

Доступ CP — session-owner, **не** admin-only: GUI-карточка видна всем
ролям. GUI: Settings → секция **Log retention** (input-number дней
1..3650 и MiB 10..1048576, Save, Clean now, строка last_cleanup,
409 → warning), store `log-retention.js`, i18n en/ru/zh; без
авто-поллинга.

#### Check/import threat model (SSRF/outbound, WMM-20261207-03)

Требование TS.md §11.1: standalone check/import допустим только с явной
outbound-моделью. Зафиксированная модель:

- **Исходящая цель check** — только сохранённый `host:port` самого прокси
  (та же reachability, что уже используется browser start) плюс фиксированный
  `api.ipify.org`. Пользователь не выбирает URL/порт назначения: из ввода
  CP-слоя в путь попадает только канонический положительный integer id.
- **Rotation** — только при уже заполненном `proxy_rotation_url` (задать его
  через CP нельзя): протокол только http/https, `isPrivateAddress` → отказ,
  ≤5 редиректов, ответ ≤10 МБ, таймаут 10с. Ошибка ротации → 502
  `PROXY_CHECK_FAILED`, значение URL не попадает в ответы/логи/audit.
- **Timezone** — фиксированный `ip-api.com`; `ip` валидируется как IP-литерал
  перед подстановкой (защита от «злого» proxy, вернувшего мусорный ip).
- **Import** — без сетевых вызовов вообще: строгий построчный парс
  (`parseProxyList`), дедуп по нормализованному `host:port`, bounded input
  (100000 симв. / 128 KiB), битая строка → 400.
- **Ответы** — allowlist: check `{ok, ip, timezone, error}`, import
  `{count, duplicate_count}`; никаких credentials, `last_ip`, `location`,
  rotation URL; ошибки coarse; runtime rate-limit (500/min) покрывает
  серийные check; per-op таймауты gateway: check 45с, import 15с.

### Profile cookie queue (WMM-20260928-02, accepted)

Cookies перенесены с legacy `/api/cookies/:profileId` (общий `os.tmpdir()`,
raw parser/CDP `details`) на ту же модель: web UI → authenticated control
plane → только runtime session-пользователя. Импорт остаётся одноразовой
очередью существующего CDP apply при browser start (`src/cookie/inject.js`
без изменений): второго store нет, browser не запускается, lifecycle
(`BrowserLifecycleService`, lease, noVNC, provisioning) не затрагивается.

Публичные операции (`userId` только из сессии; мутации — дополнительно CSRF;
`profileId` — canonical UUID, иначе `400 INVALID_COOKIE_INPUT`; registry не
`running` → `409 RUNTIME_NOT_READY` без upstream-вызова и без автостарта;
query запрещён; чужой/отсутствующий profile → `404 PROFILE_NOT_FOUND`):

- `GET /api/v1/profiles/:profileId/cookies` → pending queue `[{...}]`;
- `POST /api/v1/profiles/:profileId/cookies/import`
  `{ format: "json"|"netscape", content: string }` (строго два ключа, content
  до 500 KiB на каждой boundary) → `200 { count }`;
- `GET /api/v1/profiles/:profileId/cookies/export/json` → JSON array;
- `GET /api/v1/profiles/:profileId/cookies/export/netscape` → `text/plain`;
- `DELETE /api/v1/profiles/:profileId/cookies` → `204` (идемпотентен).

Форматы экспорта — отдельные литеральные пути, не query. Export запущенного
профиля читает CDP через `Target.attachToTarget`-сессию page target
(`src/cookie/inject.js`), остановленного — pending queue; GET не меняет
lifecycle и не запускает/останавливает browser (export вкладок не открывает:
без page target — `503`, а не создание вкладки). Причина: browser-level
CDP-сессия CloakBrowser chromium-146 не предоставляет `Network.setCookies` /
`Network.getAllCookies`. Live-цепочка доказана scoped smoke 33/33.
Парсинг строго in-memory (JSON-массив или `{ cookies: [...] }`, Netscape
TSV; лимиты count/fields/bytes): malformed/unknown/over-limit/invalid даёт
`400 INVALID_COOKIE_INPUT`, очередь при этом неизменна; валидный импорт
транзакционно заменяет её (`replaceQueue`). Untrusted content никогда не
пишется в tmp/data/log/audit.

Owner read DTO — `{ name, value, domain, path, expires, http_only, secure,
same_site }`: аутентифицированный владелец видит данные своих cookies.
Значения, source, raw parser/CDP ошибки, runtime Bearer, upstream URL/IP/
container metadata не попадают в логи, audit, ошибки, UI-консоль и evidence;
в lifecycle-лог пишется только count.

Upstream — пять литеральных операций runtime-адаптера
`/api/cookies-runtime/:profileId`, `/import`, `/export/json`,
`/export/netscape`, `DELETE` (Bearer, тот же приватный per-user канал;
`RUNTIME_COOKIE_OPS`; тела до 513 KiB, ответы до 1 MiB, фиксированные
заголовки, per-op timeouts 5s/10s(import)/15s(export), без query/redirect/
upgrade/WebSocket/wildcard). Наследованный `/api/cookies/*` wholesale не
публикуется и остаётся только in-runtime/desktop материалом. `CookieImportModal`
использует только v1 session/CSRF client без fallback на legacy и без
`console.error` ответов.

Стабильные ошибки: `INVALID_COOKIE_INPUT` (400), `PROFILE_NOT_FOUND` (404),
`RUNTIME_NOT_READY` (409), `RUNTIME_UNAVAILABLE` (503: timeout/disconnect/
malformed/oversized/CDP failure без raw cause).

Явно НЕ exposed: synchronizer, account setup, individual cookie editing,
bulk actions, URL/file-path upload, external storage, outbound HTTP/DNS,
sharing, automation.

### Выгрузка бэкапов (WMM-20261014-06, implemented)

Пользователь забирает СВОИ бэкапы (`app_<YYYYMMDD>_<HHMMSS>[-N].db`, из
WMM-20261014-05) через единую точку control plane; админ — бэкапы самого
control plane. Runtime отдаёт файл стримом с диска (`createReadStream`,
в память целиком не грузится); CP ретранслирует bounded-буфером до
64 МиБ; CP-local admin читает каталог `<WEBMM_CP_DB_PATH dir>/backups`
тем же shared-модулем. Restore/удаление/sidecar-эндпоинт — вне этого
среза (follow-ups).

Контур пользователя (сессия; registry не `running` → `409
RUNTIME_NOT_READY` без upstream-вызова; GET, CSRF не нужен — safe-метод,
прецедент cookies-export; query запрещён → `400 INVALID_BACKUP_INPUT`):

- `GET /api/v1/backups` → массив `[{ filename, size, created_at,
  integrity }]` (allowlist-сериализатор; без sidecar — `integrity:
  'unknown'`; чужих имён/путей нет; каталог вне listing);
- `GET /api/v1/backups/:filename` → бинарный attachment
  (`Content-Type: application/x-sqlite3`, `Content-Disposition:
  attachment; filename="<то же имя>"`, `Content-Length`); байт-в-байт
  равен файлу; gateway-буфер до 64 МиБ, таймаут 30с, свыше → `503
  RUNTIME_UNAVAILABLE`.

Контур админа (admin-сессия; не-админ → `403 FORBIDDEN`; те же query/404-
правила):

- `GET /api/v1/operator/backups` → тот же DTO-формат поверх каталога CP;
- `GET /api/v1/operator/backups/:filename` → тот же attachment (стрим с
  диска, без буферизации).

Filename-allowlist (единая для всех трёх слоёв):
`/^app_\d{8}_\d{6}(-\d+)?\.db$/` + `realpath`-containment (симлинк внутри
каталога наружу → отказ). Любой отказ (regex, traversal, null-байт,
абсолютный путь, encoded-slash, symlink-escape, отсутствующий файл) даёт
неотличимый `404 BACKUP_NOT_FOUND` — причина не различается. Путей,
имён каталогов и содержимого sidecar нет ни в одном ответе, логе, ошибке
или audit; audit скачивания — `userId + filename + size`.

Аудит: `backup_list`, `backup_download`, `backup_admin_list`,
`backup_admin_download`. Ошибки: `INVALID_BACKUP_INPUT` (400),
`BACKUP_NOT_FOUND` (404), `RUNTIME_UNAVAILABLE` (503). Явно НЕ exposed:
удаление, скачивание sidecar отдельно, CSRF на GET, S3/offsite,
шифрование.

### Восстановление из бэкапа (WMM-20261014-07, implemented)

Обратная дорога выгрузки: пользователь заливает файл → останавливает и
стартует runtime → процесс стартует на восстановленной БД с pre-restore
страховкой. Живая замена без рестарта запрещена конструктивно (хендл
writer'а существует только после init) — upload только stage'ит,
применение делает сам процесс на следующем старте ДО initDatabase
(runtime) / initControlPlaneDb (CP), когда writer'а ещё нет.

Три эндпоинта stage (все POST, CSRF, raw `application/x-sqlite3` ≤64 МиБ;
пустое тело / чужой content-type → `400 INVALID_RESTORE_INPUT`; свыше
лимита → `413`):

- `POST /api/v1/backups/restore-stage` — пользовательский контур
  (сессия + CSRF, registry не `running` → `409 RUNTIME_NOT_READY`;
  бинарная оп через тот же restricted gateway с лимитом 64 МиБ);
- `POST /api/v1/operator/backups/restore-stage` — admin-local (admin →
  201, иначе `403`; валидация по таблице `cp_users`);
- runtime-internal `POST /api/internal/backups/restore-stage` — Bearer
  (не публичный, достигается только через gateway).

Валидация ДО сохранения (битый staged никогда не ломает старт):
размер>0 → `PRAGMA integrity_check` ok → обязательные таблицы приложения
(runtime: `profiles`; CP: `cp_users`). Любая неудача → `400
INVALID_RESTORE_INPUT`, файл не сохраняется. Имя staged генерирует
сервер (`staged-<YYYYMMDD>_<HHMMSS>[-N].db` в `<backups>/restore/`);
имя клиента не используется никак. Маркер `restore.json`
`{filename, requested_at}`; перезаливка заменяет (один staged, один
маркер). Успех → `201 {staged, restore_pending: true, size}`.

List-DTO обоих list'ов расширен: `restore_pending: bool` +
`pending_filename` (только серверное staged-имя или null).

Применение при старте (boot-хук, до init):

- маркера нет → ноль поведения (регрессия bootstrap сохранена);
- staged verify fail (порча после upload) → error-лог, маркер съеден
  (не ретраит каждую загрузку), staged оставлен для разбора, старт на
  живой БД;
- verify ok → pre-restore копия живого (`<backups>/pre-restore-<stamp>.db`,
  читается обычным restore вручную) → замена → verify живого:
  ok → маркер съеден, staged удалён, обычный boot; fail → громкий
  error-лог «restore target failed integrity» (pre-restore на месте,
  чинить руками по DEPLOY.md), boot продолжается (migrate упадёт громко —
  наблюдаемость важнее зомби-бута).

Retention-проход (каждый boot) чистит `restore/` старше 7 дней
(staged без маркера, tmp-файлы, старые маркеры).

Аудит: `backup_restore_stage`, `backup_admin_restore_stage` (userId +
staged-имя + размер, без содержимого). Ошибки: `INVALID_RESTORE_INPUT`
(400), `RUNTIME_NOT_READY` (409), `RUNTIME_UNAVAILABLE` (503). Явно НЕ
exposed: живая замена без рестарта, хост-доступ, удаление staged из UI,
шифрование, выбор среди нескольких staged.

### Trusted automation catalogue policy (WMM-20260929-01, implemented)

Операторский read-only каталог (`/automation`, `WEBMM_CATALOGUE_ROOT`)
содержит проекты вида `/automation/projects/<projectId>/project.json`
(`projectId` — slug `[a-z0-9][a-z0-9-]{0,62}`; manifest
`webmm-automation-project` v1: `displayName`, `version`, относительный
`entrypoint` внутри project dir, `timeoutSeconds` 1..86400, optional
`config.schema/defaults`; лимит файла 32 KiB; symlink/traversal за корень
каталога отвергаются; модули не загружаются, executables не запускаются).
Единственный source of truth включения — `enabled-projects.txt` в отдельном
control-plane-owned root (`WEBMM_CP_POLICY_PATH`, по умолчанию
`<control-plane DB dir>/policy/enabled-projects.txt`): непустая
некомментируемая строка — один `projectId`; blank/`#`-комментарии
игнорируются, дубликаты нормализуются при чтении. Запись — temp sibling
(0600) + fsync + atomic rename; ошибка до rename оставляет старый allowlist.
Отсутствующая/повреждённая policy читается как fail-closed пустой enabled
list. Миграции схемы БД нет: policy — файл, audit — существующий
структурированный лог.

Три литеральные control-plane операции (без runtime/provisioner-вызовов,
без путей/URL/команд в запросах):

- `GET /api/v1/projects` (сессия `admin|user`, без CSRF) → только enabled +
  valid публичные DTO `[{ projectId, displayName, version, timeoutSeconds,
  catalogueFormat, catalogueFormatVersion, configSchema, configDefaults }]`
  (без entrypoint, путей, исходников, секретов);
- `GET /api/v1/operator/projects` (сессия `admin`, без CSRF) →
  `{ projects: [{ projectId, valid, code, enabled, project|null }], enabled,
  revision, malformed }` (`code` — bounded safe статус, без raw ошибок и
  путей);
- `PUT /api/v1/operator/projects/enabled` (сессия `admin` + CSRF,
  optional `If-Match: <revision>`) заменяет весь список телом строго
  `{ projectIds: string[] }` → `{ enabled, revision }`.

Стабильные ошибки: `INVALID_CATALOGUE_INPUT` (400: query, чужие ключи,
oversize до 32 KiB, неверная форма), `INVALID_PROJECT_ID` (400),
`DUPLICATE_PROJECT_ID` (400), `INVALID_PROJECT` (400: известный ID без
valid manifest), `UNKNOWN_PROJECT` (404), `POLICY_CONFLICT` (409: stale
`If-Match`), `FORBIDDEN` (403: не admin), `CSRF_FAILED` (403),
`CATALOGUE_UNAVAILABLE` (503). UI: read-only `/projects` для всех и
admin-only `/operator/projects` (видимость по `role` из
`GET /api/v1/auth/me`, enforcement — только API). Legacy
`/api/projects`, `/api/runs`, `/api/matrix`, `/api/schedules` в публичный
 v1 не монтируются.

### Trusted automation runs (WMM-20260930-01, multi-profile WMM-20260930-04)

`POST /api/v1/runs` (session + CSRF) принимает:

- **Multi-profile**: `{ "projectId": "...", "profileIds": ["uuid", ...], "maxParallel"?: number }`
  — один Run + N RunTask атомарно с общим manifest snapshot.
- **Legacy single-task**: `{ "projectId": "...", "profileId": "uuid" }` — один Run + один Task.

`maxParallel` — необязательная подсказка `1..MAX_TASKS_PER_RUN` (server constant = 10),
clamped server-side до `min(maxParallel, MAX_PARALLEL_LIMIT)` (10). Отсутствует → серверный
default (2). Фактическая параллельность = `min(maxParallel, globalCap)`, где
`globalCap = WEBMM_AUTOMATION_MAX_PARALLEL` (default 2 — host-specific policy, не SLO). Strict shape: ровно 2–3 ключа;
дубликаты, foreign UUIDs, oversize (> 10 профилей) и non-integer `maxParallel < 1` →
`400 INVALID_RUN_INPUT`, запуск не создаётся. Control plane preflight каждый `profileId`
через `getProfile`; `PROFILE_NOT_FOUND` (404) для foreign/absent UUID, Run не создаётся.

Control plane повторно проверяет enabled manifest и передаёт runtime только
server-generated snapshot. `GET /api/v1/runs/:runId`, `POST /api/v1/runs/:runId/cancel`
(CSRF) и `GET /api/v1/runs/:runId/log` доступны только владельцу runtime. Log возвращает
bounded `text/plain` tail, не является file API. Safe DTO (всегда включает `maxParallel`
и `tasks`):

```
{ runId, projectId, profileId, maxParallel, status, createdAt, startedAt, completedAt, tasks[], failure? }
```

Каждый task в `tasks[]` имеет: `{ taskId, profileId, status, exitCode, createdAt, startedAt, completedAt, failure? }`.
DTO не содержит source path, argv, CDP, token, cookie или secret.

Допустимые terminal run statuses: `completed`, `partial`, `failed`, `cancelled`,
`timed_out`; transient `cancelling` после `POST /runs/:id/cancel`. Terminal task
statuses: `completed`, `failed`, `cancelled`, `timed_out` (`waiting_lease` и
`starting_browser` — internal-only, не публикуются); late callbacks from
cancelled/timed-out tasks never change the final run state.
Стабильные ошибки: `INVALID_RUN_INPUT`, `PROJECT_NOT_FOUND`,
`PROJECT_NOT_ENABLED`, `PROJECT_SOURCE_CHANGED` (409: source не совпал со
snapshot на момент создания — Run не создан, процесс не запущен),
`PROJECT_UNAVAILABLE` (409: source нечитаем/невалиден в runtime),
`PROFILE_NOT_FOUND`, `PROFILE_BUSY` (409: профиль занят manual lease —
Run не создан), `RUN_NOT_FOUND`, `RUN_CONFLICT`, `RUNTIME_NOT_READY`,
`RUNTIME_UNAVAILABLE`, `CSRF_FAILED`, `RUN_LOG_UNAVAILABLE` (503: только
невосстановимое чтение лога; известный Run без готового лога вне этого
кода не бывает — `run.log` создаётся синхронно при создании).

Snapshot identity: `SHA-256(manifest bytes) + SHA-256(entrypoint bytes) +
projectId/version`; control plane строит snapshot из валидного enabled
manifest, runtime повторно сверяет его со своим `/automation:ro` до spawn
и требует совпадения. Очереди ожидания нет: занятый профиль даёт
`409 PROFILE_BUSY` сразу; durable `waiting_lease` как состояние не
хранится. Поле `failure` — только стабильный код из закрытого набора
(`BROWSER_START_FAILED`, `EXECUTION_SETUP_FAILED`, `PROCESS_START_FAILED`,
`PROCESS_FAILED`, `TIMED_OUT`, `INTERRUPTED_BY_RESTART`,
`EXECUTOR_UNAVAILABLE`, `PROJECT_SOURCE_CHANGED`, `PROJECT_UNAVAILABLE`,
`PROFILE_BUSY`, иначе `EXECUTION_FAILED`) с фиксированным сообщением.
Приватный адаптер `/api/automation-runtime/*` возвращает те же стабильные
коды (`INVALID_RUN_INPUT` 400, `RUN_NOT_FOUND` 404, `PROFILE_BUSY` /
`PROJECT_SOURCE_CHANGED` / `PROJECT_UNAVAILABLE` 409,
`RUN_LOG_UNAVAILABLE` 503).

`GET /api/v1/runs` — bounded-страница истории (session, GET без CSRF,
audit не пишется — read-only, как detail):

- query строго ровно `limit`/`offset`: canonical unsigned integer (без
  ведущих нулей), `limit` 1..100 (default 20), `offset` 0..999999
  (default 0); любой лишний/невалидный ключ → `400 INVALID_RUN_INPUT`;
- ответ `200 { "runs": [RunSummary], "total": <все раны> }`; `total` —
  серверный общий счётчик, не длина страницы; порядок `created_at DESC,
  id DESC` (тай-брейк по `id` держит страницы стабильными при одинаковом
  `created_at`);
- `RunSummary` — те же поля, что safe DTO, **без** `tasks`:
  `{ runId, projectId, profileId, maxParallel, status, createdAt,
  startedAt, completedAt, failure?, retriedFrom? }`; `manifest_snapshot`
  и per-task строки из БД не покидают слой запросов;
- upstream идёт gateway-op'ом `listRuns` на path-encoded путь
  `/api/automation-runtime/runs/list/:limit/:offset` (инвариант «канал без
  query» сохранён); bounds и canonical-форма проверяются в gateway до
  подстановки в путь и повторно в runtime-роуте; runtime-роут также
  отклоняет query (`400 INVALID_RUN_INPUT`);
- малформенный upstream (не `{runs: [], total: integer}`) →
  `503 RUNTIME_UNAVAILABLE`, дыра в контракте не отдаётся.

Нормализация `failure` (WMM-20261212-01, фикс A): значение приходит из
runtime либо строкой (legacy `dto()`), либо объектом `{ code, message }`
(сериализаторы detail/list). Обе формы сводятся к стабильному коду из
закрытого CP-набора с фиксированным сообщением (`Automation task failed`);
неизвестный код бакетится в `EXECUTION_FAILED`, а невалидная форма
(например, `failure: { code: 42 }`) — ключ `failure` просто отсутствует,
сбой не выдумывается. `retriedFrom: null` из runtime-`dto()` принят и не
отклоняется (WMM-20261212-01, фикс B): `POST /api/v1/runs` и retry
отвечают `201` с валидным DTO, а ключ `retriedFrom` появляется только у
retry-ранов (non-null provenance).

### Run retry (WMM-20261015-01, implemented)

`POST /api/v1/runs/:runId/retry` (session + CSRF, пустое тело обязательно)
повторяет неуспешные задачи терминального рана. Retry — это **новый ран**, а
не продолжение: тот же snapshot-объект, таски только упавших профилей
(`failed`/`timed_out`), `maxParallel` наследуется от исходника. Исходный ран
иммутабелен (статусы/таски не переписываются). Executor сам никогда не
ретраит — этот роут единственный вызывающий `retryFailed`.

Возвращает `201` с DTO нового рана (та же форма, что `POST /runs`, плюс
`retriedFrom` — UUID исходного рана, присутствует только у retry-ранов).

Условия и стабильные коды:

- `404 RUN_NOT_FOUND` — ран не существует.
- `409 NO_RETRYABLE_TASKS` — нет задач в статусе `failed`/`timed_out`
  (включая all-ok `completed`).
- `409 RETRY_PROFILE_MISSING` — профиль упавшей задачи удалён;
  `details.profiles` содержит UUIDs отсутствующих профилей.
- `409 RUN_NOT_RETRYABLE` — ран не в терминальном retryable-состоянии:
  `queued`/`running`/`cancelling` (ещё идёт) или `cancelled` (отмена была
  намеренной — не воскрешаем).
- `400 INVALID_RUN_INPUT` — невалидный UUID или непустое тело.
- `409 PROFILE_BUSY` / `PROJECT_SOURCE_CHANGED` / `PROJECT_UNAVAILABLE` —
  пробрасываются из submit (занятость/изменение/недоступность источника).
- `503 RUNTIME_UNAVAILABLE` — runtime недоступен.

**Неидемпотентность**: повторный POST создаёт ещё один новый ран (как
`POST /runs`). Retry-of-retry работает естественно: `retriedFrom` нового
рана — непосредственный родитель, цепочки не строятся. Авто-ретраи и
ретрай-политики в executor/scheduler явно запрещены (out of scope).

### Profile data KV (WMM-20261013-01, implemented)

Непрозрачное per-profile хранилище для automation state. Runtime хранит
значение побайтово как канонический JSON (`parse` + `JSON.stringify`) и не
интерпретирует его. Единственный потребитель — исполнитель automation-v1:
чтение через инжекцию в `context.json` задачи (поле `profileData`, parsed
JSON или `null`, если запись не создавалась), запись — только через Bearer
API ниже. Только `/api/internal/*`; control-plane `/api/v1` не расширяется;
GUI нет; листинга нет. Localhost-guard нет (осознанное отклонение от MM:
все internal-роуты wmm используют только глобальный Bearer).

| Метод/путь | Успех | Ошибки |
|---|---|---|
| `GET /api/internal/profile-data/:profileId` | 200 `{profile_id, value, updated_at}` | 401 без/с чужим Bearer; 404 `NOT_FOUND` нет профиля; 404 `NO_DATA` нет строки |
| `PUT /api/internal/profile-data/:profileId` `{value}` | 200 `{profile_id, updated_at}` | 401; 404 `NOT_FOUND`; 400 `BAD_REQUEST` (нет ключа `value` / не-объектный body); 400 `VALUE_TOO_LARGE` |
| `DELETE /api/internal/profile-data/:profileId` | 204 пусто | 401; 404 `NOT_FOUND`; 404 `NO_DATA` |

- `value` — любой JSON-тип (объект/массив/строка/число/boolean/явный `null`);
  отсутствие собственного ключа `value` → 400. Лимит 262144 байта UTF-8
  канонического JSON → иначе `400 VALUE_TOO_LARGE` (проверка побайтовая).
- PUT-ответ не содержит значения; лог PUT содержит только `{profileId, size}`.
- Удаление профиля каскадом удаляет строку (`ON DELETE CASCADE`).
- Секреты автоматизаций (wallet/токены) в значение класть запрещено
  документационно (TS §10.5/§12). Дочернему Python-процессу Bearer не
  выдаётся — чтение только через инжекцию в `context.json`.

### Proxy distribution (WMM-20261013-02, implemented)

Фоновая операция распределения прокси (порт MM P-1). Preview-проверка
распараллелена и живёт в памяти процесса: `POST /preview` отвечает 202 за
миллисекунды, прогресс опрашивается, операция останавливается, применять
(apply) — синхронно. Проверка ходит через тот же SSRF-guarded примитив
(`src/proxy/index.js`: rotate 10с + sleep 3с + check 10с, фиксированная
цель `api.ipify.org`, reject private-URL/редиректов/10МБ); timezone в
preview не вызывается. Пула шириной `proxy_check_parallel` (1..10, дефолт
5, `GET/PUT /api/settings/automation`, оба нейминга, clamp как у лимитов),
бюджет дедлайна `ceil(N×10с/parallel)+60с` → `truncated:true` при
частичном результате.

Runtime (Bearer глобальный, `/api/internal/distribute`):

- `POST /preview {mode: used|all[, operation_id: UUID]}` → 202
  `{operation_id, mode, profiles_count, proxy_count, parallel, state}`;
  активная операция → 409 `{error, code:'ALREADY_RUNNING', operation_id}`
  (operation_id — топ-поле).
- `GET /preview/active` → 200 снимок | 404 `NO_DATA`.
- `GET /preview/:operationId` → 200 снимок; 404 `NOT_FOUND` для unknown.
- `POST /preview/:operationId/stop` → 200 терминальный снимок
  (идемпотентно); 404 unknown.
- `POST /apply {mode, working_proxy_ids}` → 200 `{assigned_profiles,
  used_proxies}`; subset-валидация (чужой id / пустой список) → 400
  `BAD_REQUEST`.

Снимок: `{operation_id, mode, state(running|completed|stopped),
checked_count, working_count, failed_count, profiles_count, proxy_count,
parallel, truncated, updated_at[, working_proxy_ids]}`. Инвариант:
`checked_count == working_count + failed_count`. `working_proxy_ids`
только в terminal states. Ни один ответ и ни один лог не содержат
credentials, proxy-строк, `username/password/rotation_url` (только
ids/счётчики; grep-регресс).

Control-plane (`/api/v1`, session-пользователь, CSRF на POST; пять
зеркальных операций):

- `POST /proxies/distribute/preview {mode}` → 202 passthrough; 409
  `{error:{code:'DISTRIBUTE_ALREADY_RUNNING',...}, operation_id}`;
- `GET /proxies/distribute/preview/active` → 200 | 404 `DISTRIBUTE_NOT_FOUND`;
- `GET /proxies/distribute/preview/:id` (UUID) → 200 | 404 `DISTRIBUTE_NOT_FOUND`;
- `POST /proxies/distribute/preview/:id/stop` → 200 | 404;
- `POST /proxies/distribute {mode, working_proxy_ids≤10000}` → 200 |
  400 `INVALID_PROXY_INPUT`.

Валидация строгая (zod `.strict()`, режим enum, UUID v4, byte-limit
64КБ, max 10000 ids); каждый ответ проходит allowlist-сериализатор
(`src/control-plane/distribute-serializers.js` — только ids/счётчики).
Прочее из upstream — fallback 503 `RUNTIME_UNAVAILABLE`. Реестр операций
in-memory: рестарт runtime теряет операцию → poll 404 → GUI закрывает
модалку (документированное reconcile-поведение). Одиночный check, timezone
и импорт текстом реализованы отдельным срезом WMM-20261207-03 (раздел
«User proxy catalogue»); массовый check выделенных строк — WMM-20261215-01
(там же); rotation URL — вне скоупа. GUI: кнопка «Распределить» (used/all), модалка
прогресса (poll 1.5с, счётчики, стоп, truncated-нотис, resume через
`/active` при mount), confirm apply.

## Legacy API

Старый desktop API сохранён в
[legacy API](legacy/desktop/docs/API.md). Он не является
поддерживаемым server contract и будет удалён отдельной задачей.

### Admin users and profile quota (WMM-20261006-01, implemented)

Admin-only (`role: admin` + CSRF; остальные получают `403 FORBIDDEN`):

- `GET /api/v1/operator/users?limit=&offset=` → `{ users, total }`.
  Элемент: `{ userId, login, role, maxProfiles (null = безлимит, только
  admin), createdAt, disabledAt }`. Пароли и host-пути не возвращаются.
- `POST /api/v1/operator/users { action: 'create', login, password,
  role?, maxProfiles? }` → `201 { user }` (`LOGIN_CONFLICT` 409,
  `INVALID_MAX_PROFILES` 400). Дефолт: user → 10, admin → null.
- `POST /api/v1/operator/users { action: 'disable'|'enable', userId }` →
  `{ user }` (`USER_NOT_FOUND` 404). Disable отзывает сессии и stream
  tickets; хост-данные сохраняются.
- `PATCH /api/v1/operator/users/:userId { loginDisplay?, password?,
  maxProfiles? }` → `{ user }`. Смена пароля отзывает все сессии цели.
- `PATCH /api/v1/auth/me { loginDisplay?, password? }` — пользователь правит
  себя; смена пароля отзывает все остальные его сессии.

Квота: `POST /api/v1/profiles` и `POST /api/v1/profiles/batch` считают
профили в собственном runtime до создания; превышение →
`409 { error: { code: 'PROFILE_QUOTA_EXCEEDED', details: { used, limit } } }`.
Недоступный runtime → `503 RUNTIME_UNAVAILABLE` (fail-closed, не пропуск).

### Host-arbiter scheduler (WMM-20261007-01, implemented)

Рантайм offer-ит due-ids хосту, хост выдаёт гранты (FIFO + round-robin, слоты
N, per-user `manual/scheduled` лимиты default 1/1, load-gate, hold 900с,
poll/sleep 30с). Ручной `POST /api/v1/runs` требует грант (`manual_limit`),
считается ЖИВЬЁМ — активные scheduled-гранты + live manual runs во всех
running-рантаймах (терминал ничего не держит, сиквенс не сериализуется):
нет слота → `409 MANUAL_QUOTA_EXCEEDED { used, limit }`; все слоты заняты →
`429 DISPATCH_BUSY`; хост перегружен → `503 DISPATCH_PAUSED_OVERLOAD`
(текущие runs не убиваются).

- `POST /api/v1/schedules { projectName, profileId, timeOfDay, daysOfWeek, timezone?, isActive?, missedPolicy? }` → `201` schedule
  (`missedPolicy: skip|run_once`, default `skip`; одна bounded компенсация).
  Create-time project gate (WMM-20261010-02): `projectName` валидируется
  server-side тем же policy-gated `buildSnapshot(requireEnabled:true)`, что и
  manual-путь — `404 PROJECT_NOT_FOUND` (неизвестный проект), `409
  PROJECT_NOT_ENABLED` (валидный, но выключен оператором), `409
  PROJECT_UNAVAILABLE` (невалидный checkout). Прямой runtime-create
  (`POST /api/automation-runtime/schedules`) защищён scan-гейтом
  (`404 PROJECT_NOT_FOUND` / `409 PROJECT_UNAVAILABLE`) как defense in depth
  против дрейфа каталогов CP↔runtime.
- **Cron-режим (WMM-20261011-02)** — расписание задаётся либо недельной
  парой (`timeOfDay` + `daysOfWeek`), либо cron-выражением (`cronExpr`),
  строго один режим: оба поля одновременно или ни одного → `400
  INVALID_SCHEDULE_INPUT`. `POST /api/v1/schedules { projectName,
  profileId, cronExpr, timezone?, isActive? }` — `cronExpr` (≤64 символа)
  парсится и проверяется на «хотя бы одно срабатывание в пределах 366
  дней» в wall-clock зоны `timezone`; провал любой проверки → тот же
  `400 INVALID_SCHEDULE_INPUT`. Ответ-схема (и `schedDto`, и CP
  `safeScheduleDto`) несёт `cronExpr: string|null`; `nextFireAt` считается
  по cron-курсору в зоне расписания. Валидация дублируется на CP
  (fail-fast) и runtime (defense in depth) — как `projectName` в 10-02.
- **Грамматика cron**: 5 полей `минута час день-месяца месяц день-недели`
  (границы: минута 0-59, час 0-23, день 1-31, месяц 1-12, день-недели 0-6;
  `7` — алиас воскресенья, нормализуется в 0). Каждое поле: `*`, число,
  диапазон `a-b`, шаг `*/n` или `a-b/n`, списки через запятую, комбинации
  (`1-5,7`). Отклоняются: 4 или 6 полей, имена (`MON`), `L/W/#`,
  секундное поле, шаг без базы (`/15`), `*/0`, инверсия (`5-1`), выход за
  границы поля, пустые сегменты, выражение длиннее 64 символов.
- **Семантика dom/dow (Vixie)**: если оба поля ограничены (не `*`),
  день подходит при совпадении ЛЮБОГО из них (OR); если одно `*` — решает
  другое. Прод-строк с `cron_expr` до этого среза не существовало
  (API всегда писал `null`), смена семантики безопасна.
- **Timezone и DST**: cron матчится против wall-clock в IANA-зоне
  расписания (`timezone`, stdlib `Intl`, без зависимостей). DST-gap
  (несуществующее wall-время при переводе стрелок вперёд) — запуск
  пропускается (нет failed); DST-overlap (повторяющееся wall-время при
  переводе назад) — срабатывают оба инстанта (разные UTC, детерминированно).
  Недельный режим на wall-матчинг НЕ переведён (ограничение, отдельный
  срез).
- `GET /api/v1/schedules` → `{ items[] }`; `GET /api/v1/schedules/:id`,
  `PATCH /api/v1/schedules/:id { timeOfDay?, daysOfWeek?, timezone?, isActive?, cronExpr?, missedPolicy? }`,
  `DELETE /api/v1/schedules/:id` → `{ status: 'deleted' }`. PATCH умеет
  переключать режим: `cronExpr: string` — перевод в cron (недельные поля
  сбрасываются в sentinel), `cronExpr: null` + `timeOfDay`/`daysOfWeek` —
  возврат в недельный; `nextFireAt` пересчитывается зеркально create.
- **Missed-политика (WMM-20261014-03)**: `missedPolicy: skip|run_once`
  (default `skip`) — допустимое поле в create и PATCH расписания
  (strict enum, иначе `400 INVALID_SCHEDULE_INPUT`); отдаётся в
  schedule-DTO. Просроченный occurrence (pending, `planned_start_at` старше
  `now - 60с`, без run) классифицируется в тике ДО offer по политике:
  `skip` — все просроченные в терминальный статус `skipped` (не
  предлагаются, видны в occurrence-листе и счётчиках); `run_once` — самая
  старая просрочка остаётся pending и идёт обычным offer-путём (одна
  bounded компенсация), остальные → `skipped`. Предполётных лавин catch-up
  больше нет; повторный тик — no-op. Кнопки missed — следующий срез.
- `POST /api/v1/schedules/preview { cronExpr | timeOfDay+daysOfWeek, timezone? }`
  → `{ fires: ISO[0..5], truncated: boolean }` — CP-local превью следующих
  срабатываний до сохранения (без БД, каталога и рантайма; та же
  `requireSession`, без изменений auth-модели). `fires` пуст для редких
  валидных расписаний (напр. 29 февраля вне окна); `truncated=true` —
  список достиг предела 5 (окно НЕ исчерпано; false — срабатываний
  меньше пяти или ни одного).
- PATCH-семантика (WMM-20261011-02 review): смешанный body
  (`cronExpr`-строка + `timeOfDay`/`daysOfWeek`) — неоднозначен, `400
  INVALID_SCHEDULE_INPUT`; легальные переключения режима —
  `{ cronExpr }` (в cron) и `{ cronExpr: null, timeOfDay, daysOfWeek }`
  (в недельный). `nextFireAt` пересчитывается только при смене
  определяющих полей (режим/выражение/`timezone`); `isActive`-toggle
  хранит прежнее значение (как до среза).
- `GET /api/v1/schedules/:id/occurrences` → `{ items[] }` (статусы
  `pending→offered→granted→executing→completed|failed|cancelled|skipped`).
- `POST /api/v1/schedules/:id/run-now` → `201` occurrence (идемпотентность
  `UNIQUE(schedule, plannedStartAt)` → `409 SCHEDULE_CONFLICT` при дубле).
- `POST /api/v1/occurrences/:id/cancel` → cancelled (только `pending|offered`).
- Ошибки: `400 INVALID_SCHEDULE_INPUT`, `404 SCHEDULE_NOT_FOUND`,
  `409 SCHEDULE_CONFLICT`, create-time gate: `404 PROJECT_NOT_FOUND`,
  `409 PROJECT_NOT_ENABLED`, `409 PROJECT_UNAVAILABLE`.
- Tick pre-offer gate (WMM-20261010-02): occurrence с неизвестным или
  невалидным `project_name` переводится в `failed` (`PROJECT_NOT_FOUND` /
  `PROJECT_UNAVAILABLE`) ДО `acquireGrant` — грант не берётся, executor не
  вызывается, глобальные слоты/лимиты/hold-окно не потребляются.
- Operator: `PATCH /operator/users/:id { manualLimit?, scheduledLimit? }`
  (1..1000, только admin; видно и в `GET /operator/users`, `POST create`,
  `/auth/me`); `GET|PUT /operator/dispatch { maxConcurrentRuntimes }`
  (1..1000, default 2, только admin).
- Dispatch status (WMM-20261009-02, read-only, схемы без изменений):
  `GET /api/v1/dispatch/status` (своя сессия) →
  `{ grants[] {grantId, offerId, profileId, holdUntil, issuedAt}, heartbeat
  {state, updatedAt, alive}|null, slots {used, max}, paused, limits }`;
  `GET /api/v1/operator/dispatch` (admin) дополнительно отдаёт
  `runners[] {login, state, updatedAt, alive, activeGrants}`.
  Ошибки: `401` без сессии, `403 FORBIDDEN` на operator для non-admin.
  DTO без userId наружу у self, без суффиксов/контейнеров/портов/путей/секретов.
- Внутренний runtime→CP канал (HMAC, fixed ops, без host/path input):
  `POST /internal/scheduler/offer|heartbeat|release`,
  `GET /internal/scheduler/poll?offer_id=`.
  WMM-20261010-03: `POST /internal/scheduler/offer` принимает **опциональное**
  `projectName` (строка). Когда поле присутствует, CP применяет политику
  оператора (тот же `buildSnapshot(requireEnabled:true)`, что и manual-путь)
  ДО `upsertOffer`: disabled/unknown/invalid проект отклоняется с теми же
  кодами, что manual/create-gate, и ни offer-строки, ни гранта, ни hold-окна
  для него не создаётся. Матрица отказов: `400 INVALID_PROJECT_NAME`
  (bad-shape), `404 PROJECT_NOT_FOUND`, `409 PROJECT_NOT_ENABLED`,
  `409 PROJECT_UNAVAILABLE`; тело — `{ error: { code, message } }`.
  Без `projectName` поведение прежнее (201 compat, backstop — tick-gate 10-02).
  Отказ маппится тиком в occurrence `failed` с тем же кодом.
- Scheduled runs исполняются v1-движком (WMM-20261009-04, API не меняется):
  granted occurrence делает submit в локальный `AutomationV1Executor` через
  тот же внутренний entry (`submitRun`), что и manual-путь; snapshot
  строится server-side из каталога `/automation` (клиентский snapshot не
  принимается). `automation_schedule_occurrences_v1.run_id` заполняется
  `automation_runs_v1.id`; occurrence-статусы и grant/hold-механика те же.
  Legacy `runs`/`run_tasks` не трогаются.
- Scheduler CRUD UI не входит (только API+dispatch); Admin Users UI показывает
  лимиты и блок dispatch N.

## Каталог кодов ошибок control-plane (WMM-20261011-04)

Единая таблица публичных кодов control-plane. Коды вне таблицы — либо
internal-граница (см. ниже), либо неизвестный локальный код, попадающий
в fallback `500 INTERNAL_ERROR` (WMM-20261011-04: неизвестный баг — не
«runtime недоступен»).

### Auth / session

| Код | Статус | Значение |
|---|---|---|
| `UNAUTHORIZED` | 401 | Сессия отсутствует, невалидна или истекла |
| `USER_DISABLED` | 403 | Пользователь отключён оператором |
| `INVALID_CREDENTIALS` | 401 | Неверный логин или пароль |
| `LOGIN_CONFLICT` | 409 | Логин уже занят |
| `CSRF_FAILED` | 403 | Origin/CSRF-проверка не пройдена |
| `RATE_LIMITED` | 429 | Слишком много login-попыток (20 / 15 мин / IP) |

### Users / operator

| Код | Статус | Значение |
|---|---|---|
| `USER_NOT_FOUND` | 404 | Пользователь не найден |
| `INVALID_USER_INPUT` | 400 | Некорректный пользовательский ввод (WMM-20261011-04: заменяет generic `INVALID_INPUT`) |
| `INVALID_LOGIN` | 400 | Невалидный логин |
| `UNSAFE_PASSWORD` | 400 | Пароль не соответствует политике |
| `INVALID_ROLE` | 400 | Недопустимая роль |
| `INVALID_DISPLAY_NAME` | 400 | Невалидное отображаемое имя |
| `INVALID_MAX_PROFILES` | 400 | Невалидный лимит профилей |
| `INVALID_RUN_LIMIT` | 400 | Невалидный лимит запусков |
| `INVALID_ACTION` | 400 | Неизвестное действие оператора |
| `PROFILE_QUOTA_EXCEEDED` | 409 | Превышена квота профилей |

### Profiles / browser

| Код | Статус | Значение |
|---|---|---|
| `PROFILE_NOT_FOUND` | 404 | Профиль не найден |
| `PROFILE_REFERENCE_NOT_FOUND` | 404 | Связанная сущность профиля не найдена |
| `PROFILE_CONFLICT` | 409 | Конфликт состояния профиля |
| `PROFILE_BUSY` | 409 | Профиль занят активным lease |
| `INVALID_PROFILE_INPUT` | 400 | Невалидный ввод профиля |
| `BROWSER_NOT_RUNNING` | 409 | Браузер профиля не запущен |
| `BROWSER_START_REJECTED` | 409 | Запуск браузера отклонён (lease/лимит) |
| `BROWSER_START_FAILED` | 503 | Запуск браузера не удался (системный маппинг, вне задачи WMM-20261011-04) |

### Proxies / cookies / extensions

| Код | Статус | Значение |
|---|---|---|
| `PROXY_NOT_FOUND` | 404 | Прокси не найден |
| `PROXY_DUPLICATE` | 409 | Дубликат прокси |
| `PROXY_IN_USE` | 409 | Прокси используется профилем |
| `PROXY_CHECK_FAILED` | 502 | Ошибка ротации/транспорта при check прокси |
| `INVALID_PROXY_INPUT` | 400 | Невалидный ввод прокси |
| `INVALID_COOKIE_INPUT` | 400 | Невалидный ввод cookies |
| `INVALID_EXTENSION_INPUT` | 400 | Невалидный ввод расширения |
| `INVALID_BROWSER_INPUT` | 400 | Невалидный ввод browser-операции |

### Projects / runs / schedules

| Код | Статус | Значение |
|---|---|---|
| `PROJECT_NOT_FOUND` | 404 | Проект каталога не найден |
| `UNKNOWN_PROJECT` | 404 | Проект каталога неизвестен (scan-gate) |
| `PROJECT_UNAVAILABLE` | 409 | Источник проекта недоступен/изменён |
| `POLICY_CONFLICT` | 409 | Конфликт политики каталога |
| `INVALID_PROJECT_NAME` | 400 | Невалидное имя проекта |
| `INVALID_RUN_INPUT` | 400 | Невалидный ввод запуска |
| `RUN_NOT_FOUND` | 404 | Запуск не найден |
| `RUN_LOG_UNAVAILABLE` | 503 | Лог запуска недоступен |
| `INVALID_SCHEDULE_INPUT` | 400 | Невалидный ввод расписания |
| `SCHEDULE_NOT_FOUND` | 404 | Расписание не найдено |
| `SCHEDULE_CONFLICT` | 409 | Конфликт расписания |
| `DISPATCH_BUSY` | 429 | Нет свободных dispatch-слотов |
| `DISPATCH_PAUSED_OVERLOAD` | 503 | Dispatch приостановлен: перегрузка хоста |
| `MANUAL_QUOTA_EXCEEDED` | 409 | Превышена квота ручных запусков |
| `SCHEDULED_QUOTA_EXCEEDED` | 409 | Превышена квота scheduled-запусков |

### Runtime / infrastructure

| Код | Статус | Значение |
|---|---|---|
| `RUNTIME_NOT_READY` | 409 | Runtime пользователя не запущен |
| `RUNTIME_NOT_FOUND` | 404 | Runtime не найден в registry |
| `RUNTIME_CONFLICT` | 409 | Конфликт состояния runtime |
| `RUNTIME_UNAVAILABLE` | 503 | Runtime недоступен (единственный публичный 503 для runtime-сбоев) |
| `CONTROL_PLANE_UNAVAILABLE` | 503 | Control plane не инициализирован |
| `CATALOGUE_UNAVAILABLE` | 503 | Каталог автоматизации недоступен |
| `PROVISIONER_UNAVAILABLE` | 503 | Provisioner (host-side) недоступен |
| `PROVISIONING_FAILED` | 503 | Provisioning runtime не удался |
| `INTERNAL_ERROR` | 500 | Неизвестная локальная ошибка (fallback WMM-20261011-04) |
| `REQUEST_TOO_LARGE` | 413 | Тело запроса превышает лимит |

### Internal-граница (осознанно не унифицирована)

Внутренние endpoint'ы (`/internal/*`, scheduler runtime API) возвращают
плоский envelope `{ error, code }` (без вложенного `error`-объекта) —
это внутренний контракт между control-plane и runtime внутри приватной
Docker-сети, а не публичный API. Унификация с публичным envelope не
требуется и не выполняется (решение зафиксировано в WMM-20261011-04).
Коды этих путей (`INTERNAL_ERROR`, `RUNTIME_UNAVAILABLE` и другие)
используются в внутреннем виде и не входят в таблицу выше как
гарантированный публичный контракт.

Регресс-якорь: spot-check тест `tests/integration/control-plane-error-contract.test.js`
проверяет, что изменённые коды (INVALID_USER_INPUT, fallback 500) и
genuine-пути отвечают заявленными статусами.

## Legacy automation removed (WMM-20261010-04, slice 2)

С 2026-10-10 legacy desktop-автоматизация удалена полностью (slice 2,
после freeze slice 1): код, схема и GUI-хвосты вырезаны. Env-флаг
`WEBMM_LEGACY_AUTOMATION_ENABLED` больше не существует — opt-in rollback
эпохи freeze прекращён.

### Удалённые endpoints → `404`

| Префикс | Поведение |
|---|---|
| `GET/POST/PUT/DELETE /api/projects/*` | 404 (роутер удалён) |
| `GET/PUT /api/matrix/*` | 404 (роутер удалён) |
| `GET/POST /api/runs/*` (включая `POST /:id/start`) | 404 (роутер удалён) |
| `POST /api/internal/runs/:id/task-status` | 404 (роутер удалён) |
| `GET/POST/PUT/DELETE /api/schedules/*` | 404 (роутер удалён) |
| `*/api/account-setup/*` | 404 (роутер удалён; bulk account-setup не восстанавливается — вердикт владельца 2026-10-11) |

404 (не 410) — freeze-эпоха закончилась, префиксы больше не существуют;
дефолтный Express 404. Тела ошибок нет.

### Удалённые таблицы БД

`projects`, `project_profile_config`, `runs`, `run_tasks`, `schedules`,
`scheduled_runs` + индексы `idx_runs_*`/`idx_run_tasks_*`/`idx_schedules_*`/
`idx_scheduled_runs_*`/`idx_project_profile_config_*` + триггеры
`update_projects_timestamp`/`update_schedules_timestamp`. Процедура дропа
и restore — в `docs/DATABASE.md`.

### Изменённый endpoint

`GET /api/settings/automation` жив в урезанном виде: возвращает только
`{ parallelLimit, globalParallelLimit }` (лимиты читает живая slot-очередь
`services/profile-slot-queue.js`); stAuto0-поля (`stAuto0Path`,
`pythonPath`, `availableProjects`) удалены. `PUT` принимает только лимиты.

**Не затронуто:** `GET/PUT /api/settings/cloakbrowser-version`,
`POST /api/settings/api-token/regenerate`, `POST /api/internal/profiles/:id/
setup-reservation` (живая reservation-очередь на выделенном модуле),
весь v1-контракт (`/api/v1/*`, `/api/automation-runtime/*`,
control-plane v1). v1 dispatch loop (`AutomationV1Executor`,
scheduler-v1) работает без изменений.

### Telegram-уведомления (WMM-20261014-01, срез 1, реализовано)

One-way уведомления в Telegram на raw Bot API (без npm-зависимостей).
Срез 1: только `sendMessage`. Long polling входящих, чат-команды и
кнопки — срезы 2–3; missed-слоты отдельным срезом политики. GUI/CP
не тронуты — настройка операторская, через runtime settings API.

`GET/PUT /api/settings/automation` дополнились полями (оба нейминга не
нужны — snake-only, как у `proxy_check_parallel`):

- GET отдаёт `telegram_enabled` (bool), `telegram_has_token` (bool —
  токен **никогда** не возвращается, только признак наличия),
  `telegram_chat_ids` (массив строковых chat_id).
- PUT принимает `telegram_enabled` (bool), `telegram_bot_token` (строка
  ≤500 символов, write-only; **пустая строка = явный сброс** токена,
  задокументировано), `telegram_chat_ids` (CSV-строка или массив
  числовых chat_id, ≤20 чатов, формат `^-?\d{5,20}$`, дубли
  схлопываются). Ошибки валидации — 400 с текстовой причиной.
- После успешной записи вызывается `telegram.reload()` (best-effort
  try/catch — как `notifyQueueConfigChanged`): настройки применяются
  без рестарта процесса.

Поведение:

- Включено + токен + чаты: на каждый финиш рана (любой терминальный
  статус) — ровно одно сообщение в каждый chat_id (дедуп по
  `runId+status`, cap 1000 FIFO); на каждый сбой шедулер-тика — одно
  сообщение с обрезанной ошибкой (≤200 символов).
- Выключено / без токена / пустые чаты — ноль сетевых вызовов (тест на
  моке fetch).
- Сообщение содержит только allowlist: статус, projectId, runId,
  счётчики, упавшие таски с кодами ошибок. Никогда: токен, CDP,
  cookies, env, proxy-credentials, пути профилей (grep-тесты).
- Токен хранится в `system_config` plaintext — та же граница, что
  `api_token` (отклонение от TS §20.4 до внешнего production-доступа,
  зафиксировано в TASK.md).
- Endpoint — константа модуля `https://api.telegram.org`, не из
  конфига/входящих (SSRF-guard). Единственная точка выхода в src/
  (`grep -rn "api.telegram.org" src/ | grep -v notify/telegram` — пусто).
- Уведомления best-effort: сбой отправки логируется обрезанно и не
  меняет статусы ранов и не валит executor/scheduler.
- Lifecycle: `start()` из bootstrap (рядом с шедулером; no-op при
  выключенном/без токена), `stop()` на shutdown-пути — отправки
  прекращаются.
- Схема БД не менялась (kv-ключи `telegram_enabled`,
  `telegram_bot_token`, `telegram_chat_ids` появляются первой записью).
  Откат: ключи в `system_config` безвредны; токен при откате стереть
  вручную (`DELETE FROM system_config WHERE key='telegram_bot_token'`).

События in-process (не WS — контракт WS не расширялся):
`run.finished {runId, projectId, profileId?, status, totals:{total,
completed, failed, cancelled}, failedTasks:[{taskId, profileId,
errorCode}]}` из терминальной ветки `_finalizeRun` (ранний выход для
уже-терминальных не эмитит — идемпотентность) и
`scheduler.tick_failed {error}` из catch тика. Реестр
`src/notify/events.js`: синхронный fan-out, изоляция исключений
подписчиков (чужой throw не роняет эмит и других подписчиков),
без хранения истории.

### Telegram входящие + команды (WMM-20261014-02, срез 2, реализовано)

Владелец пишет боту → получает read-only сводки. Новых settings-полей,
миграций, GUI/CP и WS-трансляции нет. Срез 3 (кнопки, мутации из чата,
общая логика с HTTP-хендлерами) — не входит.

Команды (текстовые, RU; i18n — follow-up):

- `/status` — активные расписания (имя + next_fire, до 10, остаток
  «…и ещё N») + последние 5 ранов (проект, статус, всего/успешно/
  неуспешно по таскам, error_code при сбое); пустая БД — явная строка
  «ранов нет»; сбой чтения деградирует секцию, не весь ответ.
- `/profiles` — running/starting: имя + статус (до 30, остаток
  «…и ещё N»), stopped — только счётчик «Остановлено: N».
- `/help` — три команды с описаниями. Неизвестная `/команда` →
  короткий хинт. Не-команда (обычный текст) → тишина, без ответа
  и без лога.
- Суффикс `@имябота` срезается (`/Status@my_bot` = `/status`).

Цикл входящих (`getUpdates`):

- Long poll `timeout=30`, `allowed_updates=["message"]` (callback_query
  и кнопки игнорируются — срез 3); offset = последний update_id + 1.
- Дедуп `update_id` (cap 1000 FIFO): ределивери после рестарта не
  вызывает повторного ответа.
- Успешный полл сбрасывает backoff; ошибка сети/API — backoff ×2
  от 1с до 60с; сон abortable — `stop()`/`reload()` выходят немедленно,
  не ожидая 60с. Межполловый пол 1с защищает от горячего цикла при
  мгновенно отвечающем getUpdates (реальный long poll держит соединение
  ~30с server-side, пол — страховка).
- HTTP 401/403 (битый/отозванный токен) → error-лог и halt: новых
  запросов нет; повторный старт только через `reload()` (settings PUT
  или restart процесса).

Безопасность:

- Auth чата = серверный allowlist `telegram_chat_ids` (клиент выбрать
  не может). Чужой chat_id → ноль send, одинаковое молчание (оракула
  наличия бота нет); в лог идёт только `{chatId}` — текст и username
  чужих НЕ логируются (могут содержать секреты).
- Команды read-only структурно: роутер (`src/notify/commands.js`)
  получает инжектированный фасад чтения и `send`; db-хендла у модуля
  нет (`grep -rn "require.*db" src/notify/commands.js` пуст), мутация
  невозможна. `listRecentRuns` в query-слое — allowlist колонок
  (id/project_id/status/error_code/создан/завершён), БЕЗ
  `manifest_snapshot`; проекция профилей — только id/name/status.
- Ответы ≤4096 (обрезка 4000 + «…»). Токен только в URL пути Bot API;
  никогда в сообщениях, логах и ошибках (grep-тесты на оба endpoint).
- Токен живёт в `system_config` (срез 1). Компрометация: BotFather →
  `/revoke` → новый токен через `PUT /api/settings/automation`
  `telegram_bot_token` (пустая строка = сброс, новая = установка;
  после записи best-effort `reload()` — halt снимается).
- Схема БД не менялась. Rollback: удаление цикла/команд; срез 1
  продолжает слать one-way. Offset/de dup — in-memory, теряются
  безвредно.

### Telegram i18n — язык бота (WMM-20261015-02, реализовано)

Язык всех исходящих бота — один глобальный ключ `telegram_lang`
(`ru|en|zh`, дефолт `ru`). GUI/CP не тронуты: ключ правится через
runtime settings API. Per-chat/per-user языка нет by design — chat_id
ни к чему не привязан (сырые ID из allowlist), единственный источник —
серверный конфиг.

- GET `/api/settings/automation` отдаёт `telegram_lang` как есть;
  отсутствующий ключ читается как `ru`.
- PUT принимает `telegram_lang` — **строгий lowercase-энум**, без
  нормализации: `'de'`, `'RU'`, число, `null` → 400, значение не
  меняется. После записи — тот же best-effort `telegram.reload()`.
- Чтение при каждой отправке (`loadConfig` в `_send*`): переключение
  применяется со следующего сообщения, без рестарта процесса.
- Словарь `src/notify/i18n.js`: `STRINGS = {ru, en, zh}` (frozen),
  `t(lang, key, params)` — total (неизвестный ключ/язык → ru-значение,
  ещё отсутствующий → сам ключ; никогда не бросает и не пуст).
  `{name}`-плейсхолдеры; пропущенный параметр → `''` (в пользовательское
  сообщение никогда не попадает сырой `{name}`).
- Переведены все user-facing строки: финиш рана, сбой тика,
  команды `/status /profiles /missed /help` + хинт неизвестной,
  тосты действий, подписи кнопок, missed-тексты. Коды/статусы/UUID/
  числа внутри строк не переводятся (обёртка только).
- Фолбэк `ru` при любом мусоре в ключе: отправка никогда не падает.
- Plain text как раньше: parse_mode/Markdown не используется
  (переводы не содержат управляющих последовательностей — тест).
- Логи и аудит не тронуты (не user-facing; grep-гейт: кириллица вне
  `i18n.js` только в logger-строках).
- Схема БД не менялась (kv-ключ `telegram_lang`). Rollback: ключ
  игнорируется старым кодом; удалить:
  `DELETE FROM system_config WHERE key='telegram_lang'`.

### Telegram callback-кнопки (WMM-20261014-04, срез 3, реализовано)

Чат стал пультом точечных действий. Новых settings-полей, миграций,
GUI/CP и WS-трансляции нет. Внутренних HTTP-путей нет — действия
выполняются in-process через общую логику с HTTP-хендлерами (без
self-HTTP).

Цикл входящих расширен: `allowed_updates=[\"message\",\"callback_query\"]`.
Формат callback_data — `action:UUID` (≤64 байта Bot API; единая точка
построения — `buildButton(action, id)` в `src/notify/buttons.js`,
grep-гейт: `callback_data` не композится больше нигде):

| action | Кнопка | Действие | Идемпотентность |
|---|---|---|---|
| `mr` | ▶ Вып. | in-place re-pend skipped occurrence (status→pending, planned=scheduled=now, attempt+1) | условный UPDATE: `changes==1` → тост «Запущен обычным offer-путём» + снятие клавиатуры, `0` → «Уже обработано» (клавиатура остаётся — она уже снята) |
| `md` | ✖ Откл. | терминальный ack (БД не трогаем) | всегда тост «Отклонено» + снятие клавиатуры |
| `sr` | ▶ Старт | shared createManualOccurrence (тот же row, что run-now роут) | UNIQUE(schedule, planned) → «Уже запущено в эту минуту»; нет расписания → «Расписание не найдено» |
| `rs` | ⏹ Стоп | cancel через holder живого executor (общий код с HTTP cancel) | holder null → «Стоп недоступен»; терминальный ран → «Уже завершён» |
| `rd` | Детали | текст клеток рана (≤30) новым сообщением | ран не найден → «Ран не найден» |
| `rf` | Что упало | текст упавших клеток (≤30) новым сообщением | нет упавших → «✅ Неуспешных тасков нет» |

Каждый callback: `answerCallbackQuery` ВСЕГДА первым (спиннер),
затем действие; `mr`/`md` снимают клавиатуру после успешного
терминального действия (`editMessageReplyMarkup` пустой — текст
сообщения не редактируется, история сохраняется; дабл-тап `mr` →
«Уже обработано» без повторного снятия); `rd`/`rf` — новые сообщения.

Критический инвариант (TASK §4): re-pend обязан сдвигать
`planned_start_at/scheduled_for` на now — иначе missed-классификатор
следующим тик снова скипнет (время старое). Регресс-тест: классификатор
поверх re-pended occurrence → остаётся pending.

Крепления кнопок:

- Proactive skipped-уведомление: новое событие `occurrences.skipped
  {scheduleId, skippedIds[]}` из tick-классификации; нотифаер шлёт 1
  сообщение на schedule (≤5 пар кнопок + «…и ещё N»), дедуп по scheduleId.
- `/status`: [▶ Старт] на расписание, [⏹ Стоп] на живой ран,
  [Детали]/[Что упало] на failed/partial (fail-soft: невалидный id в
  фикстуре пропускает свою кнопку, не весь ответ).
- Финишное сообщение failed/partial рана: [Детали]/[Что упало].
- `/missed`: skipped ≤10 с теми же парами; пусто → «Пропущенных нет»,
  без кнопок.

Безопасность:

- Auth чата = тот же allowlist. Чужой callback → ноль действий,
  пустой answer, в лог только `{chatId}` (callback_data — id only).
- Мусорный data (не формат, неизвестное действие, лишние сегменты,
  >64 байт) → пустой answer + игнор; цикл жив.
- Каждое действие перечитывает состояние в момент выполнения
  (дабл-тап и гонка с GUI-оператором безопасны — условные апдейты).
- Кнопки не несут секретов (id only); ответы — allowlist проекции
  (run: id/project/статус/таски с кодами; без manifest, CDP, путей,
  токенов, credentials — grep-тесты).
- Стоп идёт через holder живого executor (`router.getActiveExecutor`,
  регистрация в lazy `getExecutor`, wiring в bootstrap) — тот же
  инстанс, что роутит HTTP; без holder — fail-soft тост.
- Rollback: удаление ветки колбэков; срезы 1–2 шлют и отвечают как
  раньше (кнопки в старых сообщениях дадут «уже обработано»/тишину —
  Telegram покажет пустой answer, приемлемо). Состояния кнопок нигде
  не персистятся. Схема БД не менялась (re-pend использует `attempt_count`,
  `planned_start_at`, `scheduled_for` — существующие колонки).


