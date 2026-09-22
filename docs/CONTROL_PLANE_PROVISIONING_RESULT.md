# Control Plane Provisioning Result

| Field | Value |
|---|---|
| Task ID | WMM-20260922-01 (gateway) atop accepted `WMM-20260921-01` |
| Revision | 1 |
| Base commit (task) | `ca692465486b2e16aad72f3a7329562ac548599e` |
| Branch | `main` |
| Environment | Linux 7.1.9-arch1-2 x86_64 / Node v26.8.1 / Docker 29.7.2 / Compose 5.5.0 |
| Runtime image | `webmm/user-runtime:wmm-20260919-03`, digest `sha256:61b175125c58ed46dc04c4ad562bbd10a68dcf312ff79555f4f206c39b9b4dbb` |
| Control-plane image | `webmm/control-plane:wmm-20260922-01`, digest `sha256:45d4ffdf44f0935bec8b54c79873fd0b62086d856e2d90443065082fa22a114d` (пересобран без кэша в финальном smoke на `d9b3baa`) |
| Seccomp profile | `seccomp/webmm-user-runtime-v2.json`, SHA-256 `714509dc48bd55cdae9999d0e93cd4d0fbf3c228d1b29a3013ca8977ed3c5d0a` |
| Tests | 13 files / 67 tests PASS (8 новых gateway/alias + предшественники) |
| Smoke | `60/60 PASS` (прежние 42 + 18 gateway/P1); sanitized evidence: см. §4 gateway и §8 P1 |
| Result status | `ACCEPTED` by architect (2026-09-22) |

> Предшественник `WMM-20260921-01` (42/42, rev 1–3) описан ниже в §§1–7 без
> изменений. Gateway-срез (`WMM-20260922-01`) — в §8. Он принят
> архитектором 2026-09-22 на основании точного финального smoke evidence.

## 1. Цель и граница

Первый control-plane lifecycle vertical slice: доверенный control-plane
компонент обеспечивает, проверяет, останавливает, удаляет и согласовывает
ровно один Docker user runtime на внутренний `userId`, плюс минимальный web
identity путь (login → операции только со своим runtime). Без GUI-экранов,
без проброса profile/browser API в runtime, без noVNC-маршрутизации и без
полного user administration.

Граница доступа к Docker:

```text
Linux host
  -> webmm-provisioner (host-side, единственный владелец Docker socket)
      -> restricted Unix socket API (/run/webmm/provisioner.sock)
          -> control plane (non-root, без Docker socket)
              -> registry: userId -> one runtime identity/state
                  -> Docker user runtime container
```

## 2. Изменения

### `src/control-plane/` (новое)

- `password.js` — `crypto.scrypt` с явными текущими параметрами
  (`N=16384, r=8, p=1, keylen=64`, соль 16 байт, формат
  `scrypt$v1$...`), constant-time verification, bound враждебных параметров.
  Без новых зависимостей.
- `user-ids.js` — строгий канонический `userId` (`^[0-9a-f]{16,64}$`,
  генерация сервером) и детерминированная деривация безопасных имён ресурсов
  из `sha256(userId)` (никакой конкатенации сырого ID в Docker-имена/пути).
- `db.js` — ОТДЕЛЬНАЯ persistent SQLite (`cp_users`, `cp_sessions`,
  `cp_runtime_registry`), WAL+FK. Никогда не монтируется в user runtime.
  Путь: `WEBMM_CP_DB_PATH` либо `<dataDir>/control-plane.db`.
- `users.js` — нормализованный уникальный login, роли `admin|user`,
  bootstrap admin только на пустой БД из `WEBMM_BOOTSTRAP_ADMIN_LOGIN/_PASSWORD`
  (missing/unsafe → fail closed; повторное использование пароль не сбрасывает),
  узкие `createUser`/`disableUser` (disable отзывает сессии, runtime НЕ удаляет).
- `sessions.js` — случайный 32-байтный session ID (хранится только sha256),
  cookie `HttpOnly + Secure + SameSite=Lax + Path=/`, CSRF-токен на сессию
  (хранится хэш), TTL 24h, мгновенный revoke при logout/disable.
- `web-auth.js` — `requireSession`, `requireCsrf` (токен + Origin/Referer vs Host),
  login rate limit 20/15min (существующий `express-rate-limit`).
- `registry.js` — `userId → runtime` с UNIQUE, per-user сериализация операций,
  generation/error-code; restart/reconcile ничего не дублируют и не воскрешают.
- `provisioner-client.js` — только Unix socket, bounded timeout 60s,
  correlation ID, коды `INVALID_USER_ID/RUNTIME_NOT_FOUND/RUNTIME_CONFLICT/PROVISIONER_UNAVAILABLE/PROVISIONING_FAILED`.
- `routes.js` — ТОЛЬКО `POST /api/v1/auth/login|logout`, `GET /api/v1/auth/me`,
  `POST /api/v1/runtime/ensure`, `GET /api/v1/runtime`, `POST /api/v1/runtime/stop`
  плюс узкий `POST /api/v1/operator/users` (admin, `create|disable`).
  `userId` — только из сессии; ответы runtime — только public state;
  аудит без секретов.
- `reconcile.js` — boot-сверка registry с точечно размеченными Docker-ресурсами;
  сироты — только диагностика, автоудаления нет.

### `src/provisioner/` (новое)

- `protocol.js` — версионированный allowlist-протокол (5 методов, params только
  `{userId}` или пусто; неизвестные поля/методы/Docker-параметры — fail closed).
- `docker.js` — минимальный Docker Engine клиент на Node built-ins (`http` over
  Unix socket), bounded timeouts, без shell и новых зависимостей.
- `service.js` — host-side сервис: только он открывает Docker socket; слушает
  приватный Unix socket (TCP нет); peer-защита (режим директории + deployment
  `authToken` в constant-time); server-owned конфигурация контейнера
  (pinned image, UID 10001, read-only root, tmpfs, shm 256m, CPU 2.0/mem 4g/PID 1024,
  `cap_drop: ALL`, `no-new-privileges`, встроенный seccomp v2 JSON,
  per-user bridge network, volumes data/logs, `/automation:ro`,
  `/config:ro` только из operator root, без портов/socket/флагов песочницы);
  idempotent concurrency-safe ensure; scoped cleanup только новых ресурсов;
  idempotent scoped remove; reconcile — только диагностика. Секретов не логирует.

### Wiring и deployment

- `src/core/app.js` — control-plane код УБРАН (rev 2): этот файл исполняется
  внутри каждого user runtime, поэтому v1 API и его SQLite существуют только
  в `scripts/webmm-control-plane.js` (отдельный Express app, отдельная БД).
- `scripts/webmm-provisioner.js`, `scripts/webmm-control-plane.js`
  (loopback, boot bootstrap + reconcile), `scripts/webmm-operator.js`
  (bootstrap/create/disable/remove-runtime/list — последний с registry-check
  через `src/control-plane/runtime-remove.js`) — repository-owned, executable.
- `deploy/webmm-provisioner.service` + `deploy/webmm-provisioner-tmpfiles.conf` —
  host-сервис (dedicated user, только он в `docker` group, secrets из
  `/etc/webmm/provisioner.env`; shared socket group `webmm-plane` 12000).
- `Dockerfile.control-plane` — воспроизводимый образ (pinned base,
  `npm ci --omit=dev` внутри, non-root 10001, без bind-mount исходников).
- `compose.yaml` — production deployment из собранного образа (non-root +
  только supplementary socket group, read-only, БЕЗ Docker socket, только
  mount provisioner socket, loopback ingress, обязательный токен, healthcheck);
  `docker compose config --quiet` зелёный.
- `scripts/control-plane-provisioning-smoke.sh` — executable, 42 проверки
  (§5.1–5.10 + socket 0770/group NEG-POS + containerized image + in-image
  operator remove), вне Linux/Docker — `BLOCKED` без side effects.

### Тесты (48 новых, без real Docker кроме smoke)

- `tests/unit/control-plane-{password,users,sessions,protocol}.test.js` (22) +
  `tests/unit/provisioner-socket.test.js` (3): scrypt; bootstrap fail-closed/
  idempotency; disable→revoke; cookie-атрибуты; строгий userId; allowlist;
  Origin; socket GID resolve/apply/fail-closed.
- `tests/integration/control-plane-{runtime,provisioner,ratelimit,boundary,remove}.test.js` (23):
  конкурентный ensure; только public state; ownership через сессию;
  `PROVISIONER_UNAVAILABLE`; reconcile; disable→revoke; fake-Docker:
  singularity, hardening, exact-label ownership (ensure/remove/foreign),
  auth fail-closed, rate limit 429; runtime-backend boundary (нет /api/v1
  и БД); compose deployment-контракт; registry-checked remove.

## 3. Проверки §6 (фактические)

```
npm test -- 7 файлов (runtime группа)        # 7 passed, 86 passed (baseline)
npm test -- 7 файлов (exec/api группа)       # 7 passed, 114 passed, 6 skipped (baseline)
npm test -- 10 новых (5 unit + 5 integration) # 10 passed, 48 passed
npm --prefix gui run build                   # exit 0
npm run lint                                 # 0 errors, 73 warnings (baseline)
npm run typecheck                            # TS18003 (baseline, без входов)
node --check src/index.js                    # OK
docker compose config --quiet                # OK (с токеном; без токена — fail closed)
git diff --check                             # clean
```

## 4. Smoke §5 (фактический, эта машина): 42/42 PASS

Доказано на финальном коде: изолированная БД + bootstrap + 2 пользователя
через operator CLI; real login обоих, cookie-атрибуты, rate-limit 429,
отсутствие внутренних полей; CP без Docker fd/credentials; конкурентный
double ensure → 1 runtime/2 volumes/1 network; B изолирован (контейнер/volumes/
сеть, без портов, сети не shared); cross-user подмена — без эффекта;
hardening по host-inspect (10001, RO root, ALL-drop, NNP, seccomp v2 маркеры,
без unconfined/socket/флагов); `/automation` RO в обоих; рестарт CP →
сессии/registry целы (2 строки); provisioner-down → 503
`PROVISIONER_UNAVAILABLE` без side effects; disable A → revoke + запрет ensure,
B цел; двойной trusted remove A (только его метки), финальный remove B,
scoped teardown. Отчёт санитизирован (секретов/endpoint/argv/inspect нет).

По пути пойманы и исправлены в scope: bash `${4:-{}}` даёт `{}}`
(→ INTERNAL_ERROR на ensure); `docker inspect` отсутствующего объекта печатает
пустую строку в stdout (→ `ctr_state` сравнивал `\nabsent`); голый `wait` до
`kill` второго демона (deadlock); таймауты stop/drain (service 45s, client 60s,
smoke 90s) и poll вместо однократных проверок удаления.

Финальный Linux Docker smoke выполнен разработчиком на SHA
aeff1414b22e5db50d6162c7d4f2c0d69ccf04cf, результат 42/42 PASS:
`.smoke-reports/control-plane-cp-smoke-20260921-220543-2723297.log` —
`SMOKE RESULT: PASS (42 passes)`, санитизирован (cookie/сессий/паролей/токенов
нет; только публичные digest'ы и audit userId). Дерево после прогона чистое:
0 webmm-контейнеров/volumes/networks, чужие ресурсы не тронуты.

## 5. Acceptance criteria

| AC | Статус | Доказательство |
|---|---|---|
| AC-01 | done | Только provisioner открывает Docker socket; CP (проверен fd/env) и runtime (inspect+exec) без socket/CLI/credentials |
| AC-02 | done | Unix socket, allowlist-протокол, canonical userId, произвольные Docker-параметры невозможны (unit+integration+smoke) |
| AC-03 | done | scrypt, server-side revocable sessions, Secure cookie, CSRF/Origin, rate-limited login; runtime только из сессии |
| AC-04 | done | UNIQUE registry, per-user сериализация, конкурентный ensure без дубликатов, reconcile без воскрешений |
| AC-05 | done | Accepted image hardening + seccomp v2 + non-root + приватные endpoints + без портов (host-inspect smoke) |
| AC-06 | done | Per-user data/log volumes и private network различны; общий только `/automation:ro` (доказан RO) |
| AC-07 | done | stop/remove/reconcile bounded+idempotent+ownership-scoped; чужие ресурсы недостижимы |
| AC-08 | done | §6 выше: новые 33 + существующие без регрессий |
| AC-09 | done | Final Linux Docker smoke 42/42: две сессии, изоляция, cross-user denial, idempotency, restart/reconcile, fail-closed, disable, registry+label-scoped remove, socket-group NEG/POS, containerized image, scoped teardown |
| AC-10 | done | DEPLOY/README/ToDo/RESULT/CHANGELOG описывают реальную границу; артефактов/секретов/ресурсов smoke в Git нет |

## 6. P1-блокеры ревью (rev 2, устранены)

1. **Control plane в user runtime.** `src/core/app.js` больше не монтирует
   `/api/v1` и не создаёт control-plane SQLite (этот файл исполняется внутри
   каждого user runtime). Остался только boundary-комментарий. Control plane
   живёт исключительно в `scripts/webmm-control-plane.js` с отдельным Express
   app и отдельной БД. Покрыто `tests/integration/control-plane-boundary.test.js`
   (нет endpoint + нет файла БД).
2. **Production Compose.** `compose.yaml`: внутри-контейнерный listen
   `0.0.0.0:3101`, наружу — host-loopback `127.0.0.1:${WEBMM_CP_HOST_PORT:-3101}:3101`
   для TLS-терминирующего reverse proxy; `WEBMM_PROVISIONER_TOKEN` обязателен
   (`config` fails closed без него); bootstrap env проброшены опционально.
   Проверено `docker compose config` (с токеном — OK, без — понятная ошибка).
3. **Ownership-scoped cleanup.** `webmmLabelsMatch` — точное совпадение всех
   `webmm.*` labels; `ensureVolume/ensureNetwork` переиспользуют существующий
   ресурс только при exact match (чужой/немаркированный → `RUNTIME_CONFLICT`,
   монтировать запрещено); `removeRuntime` инспектирует каждый volume/network
   и удаляет только при exact match (иначе пропускает и завершается
   `RUNTIME_CONFLICT`); контейнер сверяется так же строго (включая
   `component` и отсутствие лишних `webmm.*`). Registry-подтверждение делает
   слой-владелец registry: smoke trusted cleanup проверяет строку registry
   перед вызовом remove (метки provisioner и registry выводятся из одного
   canonical userId). Покрыто 4 новыми ownership-тестами на fake Docker Engine
   , 2 registry-check, проверкой socket 0770 и контейнерным stage (NEG/POS) — итого smoke 42/42.

## 7. Handoff

- Task/revision: `WMM-20260921-01` / 1; task SHA `867dce1`;
  result SHAs `4e40f6b` → `f8cf616` → `aeff141` (все в `origin/main`).
- Изменённые файлы: `src/control-plane/*` (12), `src/provisioner/*` (3),
  `src/core/app.js`, `scripts/webmm-{provisioner,control-plane,operator}.js`,
  `scripts/control-plane-provisioning-smoke.sh`, `deploy/webmm-provisioner.service`,
  `Dockerfile.control-plane`, `compose.yaml`, `deploy/webmm-provisioner-tmpfiles.conf`,
  `tests/unit/control-plane-*.test.js` (5),
  `tests/unit/provisioner-socket.test.js`,
  `tests/integration/control-plane-*.test.js` (5), docs (`DEPLOY.md`,
  `README.md`, `ToDo.md`, `CHANGELOG.md`, `CONTROL_PLANE_PROVISIONING_RESULT.md`),
  `.env.example`.
- Ограничения: GUI, проброс profile/browser API в runtime, stream gateway,
  self-service администрация пользователей — отдельные поздние задачи;
  TLS termination — на reverse proxy (CP слушает loopback);
  capacity/density не доказывались.
- Rollback: `git revert` по согласованию; reset/force-push/global Docker
  cleanup запрещены.
- Статус: **READY_FOR_REVIEW**.

## 8. Gateway slice (WMM-20260922-01): факты реализации и evidence

### Что реализовано

- `src/runtime-auth.js` — общий доверенный модуль (только Node `crypto`):
  `HMAC-SHA256(WEBMM_RUNTIME_AUTH_KEY, "webmm-runtime-api-v1\\0" + userId)`,
  hex; `≥32` байт энтропии, fail closed; значение — только имя в
  `.env.example`/`compose.yaml`/`docs`.
- `src/control-plane/runtime-gateway.js` — per-user upstream
  `GET http://runtime-<suffix>:3000/health` (suffix серверно из session
  userId; 5s, 16 KiB, `Connection: close`, `agent: false` — без keep-alive
  reuse между пользователями), host валидируется `^runtime-[0-9a-f]{12}$`;
  успех только `{status:"ok"}` → `200 {"status":"ok"}`, остальное → `503
  RUNTIME_UNAVAILABLE`; никаких IP/портов/ID/labels/токенов наружу.
  Общий alias `runtime` не используется (P1: Docker DNS для него на
  multi-homed singleton неоднозначен — A попадал в runtime B).
- `GET /api/v1/runtime/health` в `src/control-plane/routes.js`:
  `requireSession` обязателен, CSRF не нужен (read-only GET); registry не
  `running` → `409 RUNTIME_NOT_READY` без upstream; токен и alias выводятся
  в памяти для session-пользователя; ввод пользователя/пути/хоста/порта
  невозможен.
- Provisioner v1 (`src/provisioner/service.js`): labels + gateway-contract,
  `API_TOKEN=<derived>`, уникальный alias `runtime-<suffix>` только в сети
  данного пользователя, проверка exact singleton (`webmm-control-plane` +
  labels, чужой → `RUNTIME_CONFLICT`), join в `ensure` обеспечиваемого
  пользователя; `remove` — disconnect-then-delete только exact сети;
  `reconcile` — диагностика + безопасное восстановление attach singleton ко
  всем exact v1-сетям (exact labels + derived имена; foreign/unlabelled —
  никогда; missing/foreign singleton — fail closed); v0→v1 миграция с
  сохранением volumes/сети и новым уникальным alias.
- `compose.yaml`: `container_name: webmm-control-plane` + exact labels,
  обязательный `WEBMM_RUNTIME_AUTH_KEY` (fail closed), без runtime-портов.
  Образ control plane включает новый код (пересобран без кэша в smoke).

### Проверки (фактические результаты)

- Unit/integration: 13 файлов / 67 тестов PASS:
  `runtime-auth` (4), `control-plane-gateway` (9: +simultaneous +fail-closed),
  `provisioner-gateway` (6: +distinct-alias/simultaneous/reconcile-restore),
  `control-plane-provisioner` (8, exact unique alias),
  `control-plane-runtime` (6), `control-plane-password/protocol/sessions/users`,
  `provisioner-socket`, `control-plane-boundary/ratelimit/remove`.
- `npm run lint`: 0 errors (73 warnings — известный baseline без новых).
- `node --check` для `src/index.js`,
  `scripts/webmm-{control-plane,provisioner}.js` и новых модулей: OK.
- `docker compose config` (с обоими токенами): OK; без них — понятный
  fail-closed. `git diff --check`: OK.
- Linux Docker smoke `scripts/control-plane-provisioning-smoke.sh`:
  **60/60 PASS** (прежние 42 intact + 18 новых: singleton exact name/labels,
  distinct-alias инвариант, `200 {"status":"ok"}` двум пользователям
  одновременно — sequential + parallel без изменения membership, no internals,
  host-недоступность, injection-proof, stop→409 + recreate с data-маркером и
  живым peer (stop-peer изоляция в обе стороны), restart/reconcile с
  одновременной доступностью без дубликатов, v0 с уникальным alias и
  сохранением volumes + foreign-reject). Smoke падает при совпадении alias
  или cross-routing. Финальный smoke выполнен на точном checkout
  `d9b3baa233b72575961968d89d281743f97a5659` (detached HEAD; `task_sha` в
  логе `control-plane-cp-smoke-20260922-134230-3223152.log` буквально
  `d9b3baa...`, `passes=60 failures=0`); image digests
  и версии — в паспорте выше; отчёт sanitized (без токенов/cookie/паролей/
  endpoint/raw inspect/browser argv — проверено grep-fail-closed в скрипте).

### Известные ограничения (честно)

- Provisioner scope в reconcile — exact labels + derived имена (та же
  деривация, что identity registry); cross-DB orphans с exact labels
  технически неотличимы на этом слое, их join DNS-безопасен благодаря
  уникальным alias; control-plane boot reconcile мутирует только registry,
  никогда Docker. Ручных docker network connect/disconnect нет нигде.
- GUI, проброс profile/browser API в runtime, stream gateway/noVNC,
  self-service администрация — отдельные поздние задачи (как требует TASK).
- Никаких сгенерированных артефактов, credentials и smoke-ресурсов не
  коммитится; teardown smoke — только scoped (свои процессы, temp dir,
  exact labelled ресурсы через provisioner).

### Handoff (gateway)

- Task/revision: `WMM-20260922-01` / 1 (+ P1 alias fix той же задачи);
  task SHA `ca69246`; предшествующий result `cc0117f` (59/59, sequential,
  предварительный); финальный smoke 60/60 выполнен на точном опубликованном
  `d9b3baa233b72575961968d89d281743f97a5659`; final evidence report SHA
  `1332d1ef2ee0422ec68da311c8482ae73e14fe3b` (только отчёт, код идентичен
  `d9b3baa`).
- Изменённые файлы P1: `src/control-plane/user-ids.js`
  (`runtimeAliasForUser`/`assertValidRuntimeAlias`), `src/control-plane/runtime-gateway.js`
  (per-user `host` + `agent:false`), `src/control-plane/routes.js` (alias из
  сессии), `src/provisioner/service.js` (уникальный alias, reconcile restore),
  `tests/integration/control-plane-gateway.test.js` (simultaneous + fail-closed),
  `tests/integration/provisioner-gateway.test.js` (distinct alias, simultaneous
  attach, reconcile-restore, foreign-net untouched),
  `tests/integration/control-plane-provisioner.test.js` (exact unique alias),
  `scripts/control-plane-provisioning-smoke.sh` (без detach/attach: alias-инвариант,
  parallel health A+B, stop-peer изоляция, restart с одновременной доступностью),
  docs (`API.md`, `DEPLOY.md`, `README.md`, `CHANGELOG.md`,
  `CONTROL_PLANE_PROVISIONING_RESULT.md`).
- Rollback: только `git revert`; reset/force-push/global Docker cleanup запрещены.
- Статус: **ACCEPTED** архитектором 2026-09-22. Multi-user product readiness
  сверх узкой gateway-границы остаётся предметом отдельных задач.

## 9. Profile management slice (WMM-20260922-02): факты реализации и evidence

- Task/revision: `WMM-20260922-02` / 2; base `ec2c32fcfb07d780adb098da161776884f2202e5`;
  branch `main`. Статус: **ACCEPTED** архитектором 2026-09-22.
- Что сделано: существующее Profile Management идёт через control plane
  только в runtime session-пользователя; второй CRUD-подсистемы нет.
  `src/control-plane/runtime-gateway.js` — типизированный `requestRuntime`
  (литеральный `RUNTIME_PROFILE_OPS` из 10 операций, перепроверка метода/пути
  в gateway, тела 64 KiB / 1 MiB batch, ответы 256 KiB + JSON-валидация);
  `src/control-plane/profile-validation.js` (строгие схемы,
  unknown/`profile_path`/fingerprint rejected, пустые секреты rejected);
  `src/control-plane/profile-serializers.js` (redaction + `has_*`-флаги);
  `src/control-plane/routes.js` — только 10 операций §3.1 (сессия + CSRF на
  мутациях, registry `running` иначе 409 без upstream/ensure, reference-проверки
  внутри текущего runtime); runtime-адаптер — трёхстадийный update
  (`src/api/profiles.js` + `src/db/queries.js`: absent сохраняет, `null`
  очищает, значение заменяет; platform→регенерация, чужое untouched);
  `scripts/webmm-control-plane.js` — парсер 1 MiB (маршруты сами режут
  64 KiB / 1 MiB через `INVALID_PROFILE_INPUT`); GUI — cookie+CSRF клиент,
  store только на `/api/v1/*`, modal с presence/clear без `profile_path` и
  client-side fingerprint, browser/cookies/account-setup/proxy-check скрыты
  или disabled «not available yet».
- Неожиданных production-рефакторов нет; запрет TASK (зависимости, lock,
  provisioner-протокол, топология, BrowserRuntime, lease/CDP/VNC, scheduler,
  TLS, шифрование БД, k8s, billing) соблюдён. `git diff --check` чист.
- Unit/integration (факт этой машины): новые файлы
  `control-plane-profile-serializers` (5), `control-plane-profile-validation`
  (5), `profile-secret-update` (2), `control-plane-profiles` (14),
  `gui-profiles-store` (7) — 33 новых теста PASS; предшественники зелёные:
  полный `npm test` — 1146 passed / 6 failed / 7 skipped, где все 6 падений
  (`profile-path` 5 + `extensions` 1) — предсуществующие на чистом базовом
  дереве этой же машины (проверено `git stash`), к задаче не относятся.
  `npm run lint` — 0 errors (73 warnings, предсуществующие);
  `node --check` всех затронутых entry — OK; `docker compose config --quiet`
  — OK (с плейсхолдерами секретов; без них — ожидаемый fail-closed).
- Smoke (факт, эта машина, финальный прогон на опубликованном SHA):
  **76/76 PASS** (`passes=76 failures=0`, `SMOKE RESULT: PASS (76 passes)`),
  принятые 60 + 16 новых profile-проверок §6p (concurrent create, per-user
  списки, redaction + presence-флаги, single/batch/update/regenerate/
  assign-email/stopped-delete, scoped proxy/extension refs без credentials,
  чужой UUID → 404 read/update/delete, CSRF/input/injection guards,
  stop→409 без автостарта + persist после recreate, B-пир жив всё время).
  Лог `.smoke-reports/control-plane-cp-smoke-20260922-143848-3256802.log`
  (в Git не коммитится): `task=WMM-20260922-02`,
  `task_sha=6d421a0731ba07a65da5bb98796c45b4c27ecbc1`;
  Linux 7.1.9-arch1-2 / Node v26.8.1 / Docker 29.7.2 / Compose 5.5.0;
  runtime image `webmm/user-runtime:wmm-20260919-03` digest
  `sha256:61b175125c58ed46dc04c4ad562bbd10a68dcf312ff79555f4f206c39b9b4dbb`;
  control-plane image `webmm/control-plane:wmm-20260922-02` (пересобран без
  кэша в этом прогоне) digest
  `sha256:d3ee67cd5f0ed1950515a0657949c304776ba72ff602fdd7b64c49fd88d349b0`;
  seccomp SHA-256
  `714509dc48bd55cdae9999d0e93cd4d0fbf3c228d1b29a3013ca8977ed3c5d0a`;
  отчёт sanitized (grep-fail-closed в скрипте, `FATAL` не сработал, без
  токенов/cookie/паролей/endpoint/raw inspect/browser argv). Teardown —
  только scoped (свои процессы, temp dir, exact labelled ресурсы через
  provisioner/operator; чужой `webmm-control-plane` не трогался, старые
  чужие `webmm-runtime-*` от прошлых прогонов не трогался).
- Handoff (profile), точные SHA раздельно:
  - task SHA (постановка `TASK.md` WMM-20260922-02 rev 2): `6b29056`;
  - implementation SHA (код + тесты + smoke-скрипт + docs): `6d421a0`;
  - evidence SHA (коммит этого отчёта с итогами smoke 76/76): `154dd1a`.
- Web-boundary fix P1 (рецензия): renderer создаёт сессию только через
  `POST /api/v1/auth/login`, восстанавливает через `GET /api/v1/auth/me`,
  завершает через `POST /api/v1/auth/logout`; CSRF только в памяти; views
  профилей — только при существующем `user` (router guard + store gate);
  web-клиент/сторы/Settings/StatusBar не читают, не хранят и не отправляют
  runtime Bearer (`Authorization` удалён полностью,
  `api-token/regenerate` из Settings убран); диалог «Batch import» в
  Profiles через `POST /api/v1/profiles/batch` (клиентский парсинг
  `utils/batch-accounts.js` + серверная строгая валидация).
  - fix SHA: `1785926`;
  - повторный финальный Linux Docker smoke на fix SHA: **76/76 PASS**
    (`passes=76 failures=0`), лог
    `.smoke-reports/control-plane-cp-smoke-20260922-154110-3301801.log`
    (в Git не коммитится), `task_sha=1785926...`;
    Linux 7.1.9-arch1-2 / Node v26.8.1 / Docker 29.7.2 / Compose 5.5.0;
    runtime image `webmm/user-runtime:wmm-20260919-03` digest
    `sha256:61b175125c58ed46dc04c4ad562bbd10a68dcf312ff79555f4f206c39b9b4dbb`;
    control-plane image `webmm/control-plane:wmm-20260922-02` (пересобран
    без кэша) digest
    `sha256:d8ea5d79f2082c29305b314784f51bb779a606d1321bf9dd2241fd02dbfebde7`;
    seccomp SHA-256
    `714509dc48bd55cdae9999d0e93cd4d0fbf3c228d1b29a3013ca8977ed3c5d0a`;
    sanitized, teardown scoped.
- CSRF-reload fix (P1 рецензии): `GET /api/v1/auth/me` при успехе ротирует
  CSRF (`sessions.rotateCsrf`, хранится только хэш; прошлый токен умирает,
  last-writer-wins между вкладками); `restore()` сохраняет его — мутации
  после reload работают. Отложенные Proxies/Extensions/Automation не
  монтируются: нейтральный `NotAvailable.vue` + в меню только Profiles и
  Settings. Тесты: `rotateCsrf` unit, integration
  login → me → stale-403 + mutation-201, `restore` хранит CSRF.
  - fix SHA: `aa9dd01` (CSRF-ротация + NotAvailable) + `c9053d7`
    (живая reload-проверка в smoke);
  - финальный Linux Docker smoke на `c9053d7`: **77/77 PASS**
    (`passes=77 failures=0`), лог
    `.smoke-reports/control-plane-cp-smoke-20260922-165941-3342080.log`
    (в Git не коммитится), включая вживую
    «reload restores CSRF via auth/me; stale rejected, mutation succeeds»;
    то же окружение и runtime-образ, control-plane image
    `webmm/control-plane:wmm-20260922-02` digest
    `sha256:58c50fcc65062f1feaa836c5e5703155953c303c2a52f55f55be7a2e59142c81`,
    seccomp SHA выше, sanitized, teardown scoped;
  - evidence SHA этого абзаца: `c6e10b071b979267723bcf40fea636715133d1d6`;
    rollback — только `git revert`; reset/force-push/global Docker cleanup
    запрещены.
- Acceptance record (architect, 2026-09-22): task SHA
  `6b29056ac043beccc014a0a1279dca827d50f620`; final implementation SHA
  `c9053d7`; final evidence SHA
  `c6e10b071b979267723bcf40fea636715133d1d6`; Linux Docker smoke
  **77/77 PASS**. This closes `WMM-20260922-02`; browser lifecycle/lease and
  the deferred standalone management/stream/automation slices remain separate.
