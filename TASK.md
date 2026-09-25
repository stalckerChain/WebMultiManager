# TASK — Authenticated noVNC Stream Gateway

| Field | Value |
|---|---|
| Task ID | WMM-20260925-02 |
| Revision | 1 |
| Status | IMPLEMENTATION COMPLETE — READY FOR REVIEW (uncommitted) |
| Branch | main |
| Required predecessor | WMM-20260922-03 + WMM-20260925-01 — accepted manual lifecycle and final Docker launch proof |

## 1. Цель

Реализовать первый безопасный интерактивный просмотр уже запущенного браузера:

```text
Vue browser view
  -> authenticated REST stream-ticket
  -> same-origin WSS control-plane gateway
  -> authenticated private runtime WebSocket bridge
  -> runtime-local websockify -> x11vnc -> active browser
```

Пользователь видит и управляет **только** браузером своего running profile.
CDP/VNC/websockify address, Docker/IP/port, filesystem path и runtime credential
не покидают сервера.

Это stream-only vertical slice. Он не меняет start/stop/status, profile lease,
Docker topology, image, seccomp и sandbox.

## 2. Подтверждённая исходная база

Перед изменениями разработчик обязан сверить это с кодом:

- Публичный lifecycle: `POST|GET /api/v1/profiles/:profileId/browser/{start|stop|status}`
  в `src/control-plane/routes.js`; server-derived runtime routing и literal
  `RUNTIME_BROWSER_OPS` находятся в `src/control-plane/runtime-gateway.js`.
- Runtime adapter `src/api/browser-lifecycle.js` намеренно выдаёт только
  start/stop/status; stream target пока наружу не выдаёт.
- `BrowserRuntime.getStreamTarget(browserInstanceId)` и реализация
  `LocalXvfbRuntime` существуют; target доступен только running instance и
  является внутренним runtime data.
- x11vnc и websockify привязаны к runtime loopback. Это MUST remain true:
  control plane напрямую к такому адресу подключаться не может и не должен.
- `ws` уже есть в root dependencies. В GUI noVNC пока нет.
- Предшествующая задача сохранила container-per-user, no host runtime ports,
  non-root, read-only rootfs, `CapDrop: ALL`, no-new-privileges и seccomp v2.

Если любой факт выше отличается, остановиться и сообщить архитектору — не
перепридумывать архитектуру внутри задачи.

## 3. Scope и запреты

Входит: persistent one-use ticket, public WSS gateway, private runtime bridge,
Vue/noVNC view, тесты, Docker smoke и документация.

Не входит: WebRTC, видео/recording, clipboard sync, file transfer, browser
clean/type/bulk actions, automation/scheduler, stream multi-viewer policy,
новый lease, generic proxy/tunnel, reverse-proxy redesign, container-per-browser,
host network, published VNC/CDP/websockify, root/privileged mode, sandbox flags,
изменение image/Chromium/seccomp/ресурсной policy.

## 4. Зафиксированный security design

### 4.1 Ticket

Публичный endpoint:

```text
POST /api/v1/profiles/:profileId/browser/stream-ticket
```

- Нужны valid session + CSRF. Принимается только `{}`, тело <=4 KiB, query
  запрещён; UUID валидируется тем же валидатором, что lifecycle.
- Сначала сервер через существующий узкий status route подтверждает running
  instance профиля. Ticket никогда не запускает/ensure/stop/reconcile runtime.
- Нет instance/running: `409 BROWSER_NOT_RUNNING`; отсутствующий/чужой profile:
  existing safe `404 PROFILE_NOT_FOUND`; registry not running: existing
  `409 RUNTIME_NOT_READY` без upstream call; недоступный upstream:
  `503 RUNTIME_UNAVAILABLE`.
- Token: минимум 32 cryptographically random bytes, base64url без padding.
  TTL ровно 60 s. Один upgrade атомарно его consumes; даже неудачный последующий
  bridge уже не разрешает replay. Reconnect всегда получает новый ticket.
- Нельзя хранить token в SQLite, URL/query, browser history, local/session
  storage, Pinia persistence, cookie, logs, audit, exception, report или
  screenshot. В SQLite хранится только SHA-256 hash.

Ответ строго:

```json
{
  "browserInstanceId": "UUID",
  "expiresAt": "ISO-8601 UTC",
  "wsPath": "/api/v1/browser-stream",
  "protocol": "webmm.stream.<opaque-token>"
}
```

GUI хранит `protocol` только в локальной переменной до создания сокета и
передаёт его единственным `Sec-WebSocket-Protocol`. `wsPath` не имеет query.

### 4.2 Ticket storage

Добавить additive/idempotent migration control-plane SQLite по существующему
паттерну и отдельный repository (никакого raw SQL в routes/WS handlers).
Минимум полей: opaque ticket UUID, unique `token_hash`, `user_id`,
`session_id`, `profile_id`, `browser_instance_id`, `created_at`,
`expires_at`, `used_at`, `revoked_at`.

Consumption — transaction/conditional UPDATE по hash + user/session/profile/
instance + unexpired + unused + unrevoked. Ровно один конкурентный upgrade
выигрывает. Unknown/expired/used/revoked дают одинаковый `STREAM_UNAUTHORIZED`.
Bounded cleanup запускается при creation/consumption/startup; retention <=24 h.

Logout/session invalidation отзывает unused tickets этой session и закрывает её
active streams. Успешный Stop отзывает unused tickets и закрывает streams только
остановленного `browser_instance_id`. Control-plane restart сохраняет unused
tickets, но рвёт active sockets; browser не стартует и не останавливается.

### 4.3 Public WSS gateway

Единственный public upgrade на same control-plane HTTP(S) server:

```text
GET /api/v1/browser-stream
```

Использовать `ws` в режиме `noServer`, не Express router. До обращения к
runtime строго отклонять: иной path, query, неправильный method/headers, ноль/
несколько/невалидный protocol, invalid session, bad Origin/Host, rate limit.
Origin — configured public app origin; wildcard запрещён. Host — existing
trusted-host policy. Dev origin возможен только явной config.

После session validation atomically consume ticket; сверить session/user/ticket.
Runtime alias и derived HMAC Bearer берутся только из существующего resolver.
Browser не передаёт host/port/path/container/runtime token.

Таймауты: upgrade/auth <=5s, private bridge connect <=10s, close handshake
<=30s. Failure: close 1008 + только fixed reason
`STREAM_UNAUTHORIZED`, `STREAM_UNAVAILABLE` или `BROWSER_NOT_RUNNING`.
Не выдавать JSON, stack, endpoint или token. В памяти допустим registry active
sockets по ticket ID/instance ID для scoped close; это не auth source, очищается
при close/error/shutdown и не хранит token string.

### 4.4 Private runtime bridge

Control plane **не** dial `getStreamTarget()` напрямую: это loopback runtime.
Добавить private-only upgrade route, например:

```text
GET /api/browser-lifecycle/:profileId/stream-bridge/:browserInstanceId
```

Это не public API и не попадает в GUI/docs API как пользовательский endpoint.
Он требует тот же derived runtime Bearer, принимает no query/redirect/foreign
headers, валидирует оба UUID, доказывает profile-instance ownership/running
state через lifecycle-owned state, затем вызывает `runtime.getStreamTarget`.

Returned target дополнительно проверяется: только generated `ws://127.0.0.1`,
allowed runtime port range, без credentials и client-controlled path. Затем
bridge открывает ровно один runtime-local WebSocket к websockify и pipe binary/
control frames в обе стороны с bounded close/error cleanup.

Control plane передаёт сюда fixed profile/instance из consumed ticket и derived
Bearer. Ticket в runtime не передаётся. Запрещены generic HTTP proxy/tunnel,
`CONNECT`, wildcard WS route и forwarding пользовательских host/port/path/
headers/subprotocols. Bind x11vnc/websockify не менять.

### 4.5 Lifecycle

Ticket/viewer не меняют lease/process/state. Закрытие вкладки не stop и не
release lease. Stop закрывает только own instance streams; crash/runtime
recreate/bridge end безопасно закрывают affected stream; reconnect просит новый
ticket и никогда не вызывает Start.

## 5. UI

1. Добавить protected Vue route/view по profile UUID, не по доверенному instance
   ID. Open browser виден только для existing `running` status.
2. Через shared API client запрашивать ticket, строить same-origin WSS URL из
   `wsPath` (wss under HTTPS; ws только явный local dev) и передавать protocol.
3. Подключить официальный noVNC package только в browser build. До добавления
   dependency проверить, что его API передаёт **один** custom WebSocket
   subprotocol. Если это невозможно без token в URL/query — STOP и report
   blocker, insecure fallback запрещён. Зафиксировать dependency/lockfile.
4. Состояния и переводы: connecting, connected, reconnecting, disconnected,
   browser stopped/unavailable, access denied. Raw close reason не показывать.
5. Один bounded auto-reconnect и manual Reconnect сначала получают fresh ticket.
   On unmount/route change cancel timers and close RFB/socket.
6. Stop через existing lifecycle client + confirmation; после safe stop выйти к
   profile. Viewer close/navigation только disconnect.
7. Manual noVNC clipboard panel разрешён, но показать i18n notice, что clipboard
   manual/may be unavailable. Automatic clipboard sync не делать.

## 6. Пошаговый план

1. Записать git status/SHA и baseline. Прочитать server bootstrap, control-plane
   DB/session/auth/logout/shutdown, runtime gateway, lifecycle adapter, router,
   GUI router/API/profile view и существующие tests; найти imports/callers.
2. Добавить migration + ticket repository + unit/integration tests: entropy,
   hash-only, 60 s, atomic race, binding, cleanup, revocation.
3. Реализовать runtime private bridge в `src/api/browser-lifecycle.js` либо
   столь же узком dedicated module. Покрыть success, bad Bearer, mismatch,
   terminal/malformed target, target failure, one-side close.
4. Реализовать отдельный control-plane stream-gateway module и attach именно к
   server upgrade path. Реиспользовать existing auth/resolver; не копировать
   lifecycle logic. Покрыть strict handshake, safe failures, scoped cleanup
   Stop/logout/shutdown.
5. Добавить REST ticket route/serializer с existing validation/error conventions
   и integration tests: auth/CSRF/body/query/UUID/running/runtime/A-B isolation/
   exact DTO/redaction.
6. Реализовать GUI и noVNC; build и suitable component/browser scenario.
7. Расширить, не заменять, `scripts/control-plane-provisioning-smoke.sh`.
   Добавить public REST+WSS+private bridge two-user proof, replay/expiry/stop/
   reconnect/redaction/security checks. Не удалять foreign Docker resources.
8. Обновить документацию (§8), запустить проверки (§7), commit и отправить
   `READY_FOR_REVIEW` с final SHA/totals/blockers. Developer не называет
   задачу accepted.

## 7. Проверки

Запустить и указать точные результаты:

```text
npm test
npm run lint
npm run typecheck
npm --prefix gui run build
docker compose config --quiet
git diff --check
scripts/control-plane-provisioning-smoke.sh
```

Последний smoke обязателен на target Linux Docker host, final committed SHA и
immutable image digest. Skipped/failed live WSS/noVNC blocks review.

Автотесты обязаны покрыть: token/replay/expiry/hash redaction; concurrent use
(один success); wrong session/user/profile/instance; logout; all invalid
handshakes before upstream; bridge auth/target validation; binary pipe/close;
two simultaneous isolated users; Stop only own stream; reconnect without
browser restart; runtime/control-plane stop/recreate; retained no-public-port/
non-root/read-only-root/CapDrop/no-new-privileges/seccomp/no-Docker-socket.

## 8. Документация

Обновить фактически реализованное:

- `docs/API.md` — REST ticket DTO/errors и WSS contract (token only protocol,
  never URL);
- `docs/DEPLOY.md` — public gateway/private bridge boundary и reverse-proxy
  WebSocket forwarding; retained non-exposure;
- `README.md` — new user-visible stream and limitations;
- `docs/DATABASE.md` — ticket table/indexes/expiry;
- `CHANGELOG.md` — only after completion under Unreleased;
- `docs/STREAM_GATEWAY_RESULT.md` — sanitized final Linux evidence: SHA/image,
  exact totals, A/B proof, replay/expiry, teardown/security;
- `ToDo.md` — only after architect acceptance.

Do not edit `TS.md` unless a real contradiction is found; then stop for an
architecture decision.

## 9. Acceptance criteria

Ready for review only if all are true:

1. User A starts profile A and opens/controls it via noVNC; no raw internal
   target is exposed.
2. Ticket is session+CSRF protected, 60 s, one-use, hash-only and absent from
   URLs/history/logs/errors/reports.
3. Public WSS accepts only strict path/protocol/origin/host and validates before
   runtime contact; routing derives only from server session/ticket.
4. Runtime bridge alone dials validated loopback target under derived Bearer;
   no generic tunnel and no published runtime/CDP/VNC/websockify port exists.
5. User B cannot ticket/view/inject/replay User A instance; authorised A+B
   streams work concurrently and stay isolated.
6. Logout, Stop, expiry, replay, crash, recreate, bridge failure and shutdown
   close/revoke only affected streams; viewer close does not stop browser.
7. GUI uses fresh ticket for reconnect, no persistent secret/runtime details,
   safe states, working Stop and cleanup.
8. All §7 checks pass; final Linux smoke has FAIL=0 and documents exact totals.
9. Security posture is unchanged: per-user runtime, non-root/read-only root,
   CapDrop ALL, no-new-privileges, seccomp v2, no Docker socket and no runtime
   host ports.

## 10. Definition of Done

Implementation, migration, tests, GUI, smoke and docs are complete; developer
sends `READY_FOR_REVIEW` with SHA/results. Live failure, token/endpoint leak,
security regression, unavailable target host or noVNC secure-subprotocol
incompatibility is a blocker, never a reason for a workaround.
