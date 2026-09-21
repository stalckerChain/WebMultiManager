# Control Plane Provisioning Result

| Field | Value |
|---|---|
| Task ID | WMM-20260921-01 |
| Revision | 1 |
| Base commit | `b83423e` (предшественник `WMM-20260919-03` принят: image `webmm/user-runtime`, Docker smoke, seccomp v2) |
| Branch | `main` |
| Environment | Linux localai 7.1.9-arch1-2 x86_64 / Node v26.8.1 / npm 11.19.0 / Docker 29.7.2 / Compose 5.5.0 |
| Runtime image | `webmm/user-runtime:wmm-20260919-03` (тег на проверенной сборке из того же Dockerfile; digest `sha256:61b175125c58ed46dc04c4ad562bbd10a68dcf312ff79555f4f206c39b9b4dbb`) |
| Seccomp profile | `seccomp/webmm-user-runtime-v2.json`, SHA-256 `714509dc48bd55cdae9999d0e93cd4d0fbf3c228d1b29a3013ca8977ed3c5d0a` |
| Smoke | `42/42 PASS`; sanitized evidence: см. §4 |
| Result status | `ACCEPTED` (архитектор: проверочный прогон smoke на финальном SHA — 42/42 PASS, принимается без доработок) |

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

Финальный проверочный прогон архитектора на чистом checkout финального SHA:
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
- Статус: **ACCEPTED**.
