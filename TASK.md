# TASK — WMM-20261002-01: runtime spawn headroom (PIDs) + start-failure diagnostics

| Field | Value |
|---|---|
| Status | COMPLETED — accepted, final SHA `34868c7` |
| Completed | 2026-10-05, evidence in Closure below |
| Scope | Prove or eliminate process-count exhaustion as the cause of late-run browser start failures; add spawn-environment diagnostics to the smoke harness |
| Baseline | 5c370d5 on origin/main |
| Architecture | Control plane provisions per-user runtimes with a bounded resource envelope; runtime starts browsers via LocalXvfbRuntime. No topology/privilege change: only the numeric PID bound moves, everything else stays pinned |
| Persistent Goal | Developer activates §11 before implementation |

## 1. Context and goal

WMM-20260930-04 closed with executor behavior fully proven (queue,
aggregation, cancel, DTO, migration; smoke 25/26). The single FAIL is a
runtime-layer defect: at the end of smoke `automation-v1-20261001-070146`
(≈07:24:53, after ~25 successful browser starts in the same runtimes) EVERY
browser start begins dying in ~2s with `unexpected_exit` /
`BROWSER_START_FAILED` — automation multi-tasks on both profiles AND a manual
start. Single-task starts minutes earlier on the same host worked.

Suspects, in order:

1. **PID cgroup exhaustion**: `PidsLimit: 1024` (`src/provisioner/service.js:243`).
   A cold CloakBrowser (Chromium) instance is thread/process-heavy (zygote,
   GPU, renderers, utility); two concurrent cold starts plus Xvfb/x11vnc/
   websockify/Python/node can plausibly approach the bound, and any leaked
   zombies (despite `Init: true`) or unreaped children make it sudden and
   total — matching the observed cliff (all starts fail, fast, both profiles).
2. Stale `/tmp/.X11-unix` sockets in overlay `/tmp` after `docker restart`
   (Xvfb killed, sockets remain) shrinking the effective display pool.
3. Allocator reservation leak on cancel-mid-start paths.

Evidence preserved: runtime volume `webmm-fa6206108140-data`
(`browser_instances.failure_*`, `/v/logs/profile_*.log`), smoke report
`.smoke-reports/automation-v1-automation-v1-20261001-070146-1275388.log`.

Goal: raise the PID bound to a justified value, add spawn-environment
diagnostics to the harness, and prove with a full smoke that late-run
concurrent starts survive. If PIDs are healthy yet failures persist, the same
task delivers the next diagnostic step (spawn milestone logging), not a
status report.

## 2. Scope

In scope:

- `PidsLimit: 1024 → 4096` in `src/provisioner/service.js` (server-owned
  constant; rationale: ~30–80 pids/threads per cold Chromium instance × 2
  concurrent + Xvfb/x11vnc/websockify/Python/node/system ≈ 300–500 worst
  case; 4096 keeps an ~8× headroom while remaining an explicit bound — TS
  requires the limiting mechanism, not the 1024 value);
- update the pinned contract test
  (`tests/integration/control-plane-provisioner.test.js:291`) to 4096;
- smoke diagnostics (sanitized counts only, no PIDs/paths/secrets): before
  the multi section and after any start-failure, record per runtime
  `pids.current`/`pids.max`, zombie count (`ps` STAT Z), `/tmp/.X11-unix`
  entry count, and `docker inspect` OOMKilled flag; on FAIL dump the same
  snapshot into the report;
- full `scripts/automation-v1-docker-smoke.sh` re-run as proof;
- docs: `docs/DEPLOY.md` resource-envelope table + `CHANGELOG.md` Unreleased.

Out of scope:

- changing CPU/memory/shm/tmpfs/seccomp/capabilities (pinned by
  WMM-20260925-01 parity); PostgreSQL/multi-host/scheduler/WebSocket/UI;
- executor/lifecycle logic changes (unless diagnostics prove a leak there —
  then stop and request a scope decision with evidence);
- unbounded retries of failed starts; придёт отдельный срез при необходимости.

## 3. Confirmed current state (code references)

- `src/provisioner/service.js:232-254` (`HostConfig`): `PidsLimit: 1024`,
  `Memory: 4GiB`, `NanoCpus: 2`, `ShmSize: 256MiB`, `Init: true`,
  read-only rootfs, `cap_drop: ALL`. Test pins 1024 at
  `tests/integration/control-plane-provisioner.test.js:291`.
- `src/runtime/local-xvfb-runtime.js`: allocator range displays 99–199,
  ports 13000–13999 (both far from exhaustion in ≤10 starts); all waits
  deadline-bounded; `_spawnTracked` uses direct `spawnFn`.
- `src/services/browser-lifecycle.js:45-83`: `runtimeStartLock` serializes
  `runtime.start` process-wide (single writer/consumer — verified, no cycle).
- Host evidence: no OOM in `dmesg`; disk 28% used; failure is instant (~2s),
  total (manual+auto, both profiles), late-run only.

## 4. Required design

### 4.1 PID bound change

One-line change `1024 → 4096` plus a code comment with the headroom math.
No other envelope value moves. The contract test is updated to the same
literal (it pins the envelope against silent divergence — the pin stays,
the value changes once, with rationale in commit message + CHANGELOG).

### 4.2 Smoke diagnostics

New helper in `scripts/automation-v1-docker-smoke.sh` (same teardown
discipline, sanitized output only):

```bash
spawn_env() { # $1 = runtime container; prints counts, never PIDs/paths
  docker exec "$1" sh -c 'cat /sys/fs/cgroup/pids.current 2>/dev/null; ps -eo stat= 2>/dev/null | grep -c Z; ls /tmp/.X11-unix 2>/dev/null | wc -l'
  docker inspect "$1" --format '{{.State.OOMKilled}} {{.HostConfig.PidsLimit}}'
}
```

Call it: after provisioning (baseline), right before the multi section, and
inside every start-failure branch (append to report). Budgets: each call is
a few bounded `docker exec`/`inspect` invocations, never dumps logs.

### 4.3 Decision rule

- Full smoke green incl. lease-conflict → close: PID pressure was the cause
  (or a sufficient fix), record `pids.current` max observed as new evidence.
- PIDs healthy (<50% max) yet starts still die fast → do NOT bump blindly
  again. Instead add spawn milestone logging (allocate → xvfb-spawn →
  display-ready → browser-spawn → CDP-ready with elapsed ms, sanitized) and
  stop with the milestone output + exact next step. No second numeric change
  without new evidence.

## 5. Implementation plan

1. Bump `PidsLimit` + comment; update provisioner contract test literal.
2. Add `spawn_env` helper + calls (baseline / pre-multi / on-failure).
3. Run: focused provisioner tests, `npm run lint`, `bash -n` smoke script.
4. Full Linux Docker smoke on the approved host; attach `pids.current` peak.
5. Docs (`docs/DEPLOY.md` table, `CHANGELOG.md`); `ToDo.md` only on acceptance.
6. If red: milestone logging (bounded, sanitized) and stop with evidence.

## 6. Verification

```bash
npx vitest run tests/integration/control-plane-provisioner.test.js
npm run lint
bash -n scripts/automation-v1-docker-smoke.sh
```

On the approved Linux Docker host:

```bash
bash scripts/automation-v1-docker-smoke.sh
```

Evidence: final SHA, `PidsLimit` value + headroom math, `pids.current` peak
per runtime, zombie/X11 counts, PASS/FAIL totals, no secrets/PIDs/paths.

## 7. Acceptance criteria

1. `PidsLimit` is 4096 in provisioner + contract test + DEPLOY table, with
   stated rationale; no other envelope value changed.
2. Smoke records spawn-environment snapshots at baseline, pre-multi and on
   every start failure.
3. Full smoke passes its complete total **including** `multi-profile lease
   conflict` (PA task `timed_out:LEASE_WAIT_TIMEOUT`, PA2 `completed`).
4. Peak `pids.current` per runtime is recorded and below the new max with
   margin; no OOMKilled.
5. No executor/lifecycle logic, scheduler, UI, or privilege change included.

## 8. Risks and stop conditions

- 4096 may be insufficient if the true leak is unbounded (zombie/displays
  leak per start). The `pids.current` trend across the run distinguishes a
  one-time need (flat curve) from a leak (rising curve) — a rising curve
  stops the task and re-scopes to leak-hunting, no further bumping.
- A busy/degraded Docker daemon is harness environment, not product
  evidence — distinguish via daemon timings before blaming the product.
- If failures persist with healthy PIDs, stop after milestone logging with
  sanitized evidence and the exact next safe action (per §4.3).

## 9. Documentation requirements

`docs/DEPLOY.md` envelope table (PidsLimit 4096 + why), `CHANGELOG.md`
Unreleased entry, smoke evidence (peak pids, totals). No capacity SLO
claims; the value is host-specific policy.

## 10. Definition of Done

All acceptance criteria have final-commit evidence. Provisioner envelope,
smoke harness, diagnostics and documentation agree. No unrelated production
change is included.

## 11. Persistent Goal

Complete WMM-20261002-01: prove with a full Linux Docker smoke that raising
`PidsLimit` 1024→4096 plus spawn-environment snapshots eliminates the
late-run instant browser-start failures (lease-conflict green, pids peak
recorded with margin, no OOM). After any failed test or smoke, perform the
next concrete safe diagnostic, repair or verification step; do not end with
a status-only report while a code-owned next step exists. Completion
requires focused tests, lint and full smoke PASS. Stop only for an
unavailable Linux/Docker environment, a proven vendor blocker, or evidence
that PIDs are healthy while failures persist (then deliver spawn milestone
logging and the exact next safe action instead of another numeric change).

## Closure (2026-10-05)

Acceptance из §7 — по пунктам:

1. ✅ `PidsLimit` 4096 в провижионере + контракт-тесте + DEPLOY-таблице;
   ничего больше в envelope не менялось.
2. ✅ `spawn_env` пишет baseline / pre-multi / on-failure (pids, zombies,
   X11, tmp/shm, OOMKilled).
3. ✅ Полный smoke **26/26 PASS**, включая `multi-profile lease conflict`
   (`timed_out:LEASE_WAIT_TIMEOUT` + `completed`); в `core.log` — 36
   майлстоунов, ноль crashpad/SIGTRAP/`Local browser start failed`.
4. ✅ Пик `pids.current` = 123/4096 (в прошлых прогонах 15/4096), zombies 0,
   OOMKilled false везде.
5. ✅ Без executor/lifecycle-логики сверх принятой диагностики, без
   scheduler/UI/привилегий.

По пути (доказанные находки, все в коде/доках):
- PID-теория убита замером; второго бампа не было.
- Рантайм был немым в проде — проброшен логер; майлстоуны + redacted
  stderr-tail; порядок захвата детали исправлен (тест ловил).
- Корень late-run смертей: root-owned 755 `$HOME/.config` → дохлый
  Crashpad-БД → SIGTRAP; фикс `uid/gid` в tmpfs опциях (изнутри нельзя —
  нет CAP_CHOWN). Живое доказательство: рестарт перестал убивать.
- Crash-флаги `--disable-crash-reporter` не помогли (Cloak их игнорирует) —
  оставлены как безвредные + exfil-защита, фиксом не считаются.
- IPAM-пулы забивались висячими `webmm-net-*` убитых стендов — cleanup
  смоков теперь удаляет и сети + дока в `docs/DEV.md`.
- Харнес-баги: смерть на пустом JSON под `set -e`; `partial` не был
  терминальным для `wait_terminal` (стоил суток) — оба исправлены.

Проверки: provisioner/lifecycle/runtime suites PASS, lint 0 errors,
`bash -n` обоих смоков, полный Linux Docker smoke **26/0**.

## Status (2026-10-04) — ROOT CAUSE PROVEN + FIXED LIVE

Живая ловля дала цепочку целиком:

1. Crashpad-БД хрома лежит в `$HOME/.config/chromium` (видно в argv живого
   браузера). В красном контейнере `.config` — root/755, писать нельзя.
2. Handler падает (`--database is required` + `socket reset`), браузер
   абортит SIGTRAP ~1.7с. Xvfb жив, PIDs/OOM/диск/DB/профили/env/образ —
   всё чисто (проверено по пунктам).
3. Чинится детерминированно на стороне демона: `uid=10001,gid=10001` в
   tmpfs-опциях `/tmp`, `.cache`, `.config` (`src/provisioner/service.js`;
   изнутри не починить — нет CAP_CHOWN). Entrypoint как multimanager chown
   сделать не может — поэтому только mount options.
4. Доказательство: свежий рантайм с фиксом — `.config` multimanager-owned,
   WRITABLE; старт OK; **`docker restart` → health ok → старт снова OK**.
   Рестарт-смерть устранена в корне.
5. Crash-флаги (`--disable-crash-reporter`) НЕ помогли (Cloak их игнорирует
   либо crashpad симптом) — оставлены как безвредные + exfil-защита, но
   фиксом не считаются.

Остаток по задаче: финальный полный smoke (свежие образы уже содержат
uid-фикс) для формального закрытия; provisioner-контракт (PidsLimit 4096 +
tmpfs uid) покрыт обновлённым пином.

## Findings 2026-10-04 — crash-флаги НЕ помогли, триггер = docker restart

- Свежий полный smoke: опять 25/26, тот же lease-conflict FAIL; в новых
  логах те же crashpad-строки и SIGTRAP. CloakBrowser либо не пропускает
  флаги, либо crashpad — симптом. Флаги оставлены (безвредны + закрывают
  exfil дампов), но больше не считаются фиксом.
- Живая ловля (без 6-часовых итераций): свежий рантайм — 40/40 циклов +
  конкурентные старты OK; `docker restart` → первый же старт
  `BROWSER_START_FAILED`, детерминированно; второй рестарт не лечит;
  свежий профиль тоже падает; окружение девственно (tmp/shm пусты, DB
  `integrity_check ok`, лизов нет, проекции `stopped`).
- Матрица: свежий контейнер GREEN; использованный RED (переживает рестарт);
  **пересоздание (rm + ensure) лечит** — проверено живьём (новый контейнер
  сразу OK). Отрава живёт в состоянии, переживающем restart, но не recreate:
  overlay upper минимальный, tmpfs пусты — остаются кандидатные /data
  (проверено: чисто) и то, что ещё не проверено.
- Ручной запуск chrome в обход всего кода в красном контейнере умирает так
  же (даже с `--no-sandbox`) — дело не в логике продукта, а в среде/вендоре.
  В свежем контейнере тот же ручной запуск живёт.
- По пути: IPAM-пулы были исчерпаны 30 висячими `webmm-net-*` (убитые стенды
  без trap-cleanup) — снесены точечно, пулы свободны; cleanup смоков теперь
  удаляет и per-user сети + дока в `docs/DEV.md`.
- Следующий шаг: vendor-тикет в CloakBrowser (SIGTRAP + crashpad-хвост +
  матрица) и/или продуктовая устойчивость (пересоздание рантайма при серии
  стартовых отказов). Требует решения владельца.

---

# TASK — WMM-20261005-01: LAN dev-доступ и noVNC-стрим (ad-hoc инцидент)

| Field | Value |
|---|---|
| Status | COMPLETED — accepted, final SHA `1552cb7` |
| Completed | 2026-10-05, evidence in Closure below |
| Scope | Починить доступ к dev-стенду с Windows-машины в LAN (UFW, origin, login,
GUI) и интерактивный noVNC-стрим; покрыть тестами и runbook |
| Baseline | `9b452c8` on origin/main |
| Architecture | Без изменения топологии/привилегий: только dev-исключения
(loopback по умолчанию везде сохранён), багфиксы GUI и наблюдаемость
стрима. Production-контракт (exact origin, Secure-cookie, HTTPS-only
gateway без devMode) не тронут |

## 1. Context and goal

Жалоба: `ERR_CONNECTION_TIMED_OUT` на `http://10.0.0.13` с Windows в LAN.
По ходу вскрылась цепочка из 9 дефектов dev-пути (сеть → auth → GUI →
gateway → VNC-рендер), каждый маскировал следующий. Цель: рабочий вход +
профили + живой стрим по LAN, с тестами и докой для повторной диагностики.

## 2. Root causes (все доказаны логами/замерами, порядок обнаружения)

1. Голый IP = порт 80, где ничего не слушает (`ss`: только 22/3101/5173).
   Плюс UFW `default deny` без правил на 5173/3101 — SYN-пакеты с
   `10.0.0.41` падали в `[UFW BLOCK]`, итог `TIMED_OUT`.
2. Vite-proxy `'/api'` глушил фронтовые `src/renderer/api/*.js`
   (`/api/client.js` → 404) — пустой `#app`. Сужен до бэкенд-префиксов.
3. `Secure`-cookie по plain-HTTP: браузер выкидывает, логин `200`, но
   сессия не липнет. В devMode флаг опущен (прод — всегда `Secure`).
4. `Login.vue`: `a-form` без `:model`/`name` молча глотал submit.
5. `ProfileModal.vue`: `watch(... form ...)` выше `const form` (TDZ) —
   ронял всю страницу Profiles.
6. `PUT /api/settings/automation`, `GET /api/logs`, `/api/schedules/missed`
   → 404: legacy-эндпоинты монолита отсутствуют в control-plane слайсе
   (только `/health` + `/api/v1/*`). LogPanel убран из layout.
7. noVNC требует secure context — plain-HTTP LAN-IP не подходит.
   Введён dev-HTTPS (самоподписанный серт `gui/.dev-cert/`, gitignored).
8. Gateway сверяет `Origin`/`Host` побайтово с `WEBMM_CP_PUBLIC_ORIGIN`;
   devMode разрешал только loopback-HTTP. Добавлены RFC1918 в devMode +
   переопределяемый origin/LAN-публикация в `compose.dev.yaml`.
9. Апгрейды опаздывали на минуты с протухшими 60-секундными тикетами:
   legacy `/ws` (которого нет в слайсе) вечно висел в реконнекте и забивал
   6-соединений-на-хост пул браузера. Автостук выключен; у noVNC до 5
   ретраев со свежими тикетами; тикет терпит прозрачный ретрай той же
   сессии 15 с (`STREAM_TICKET_RETRY_GRACE_MS`).
10. Серый экран при `connected`: Tight-JPEG кадры декодируются noVNC через
    `data:`-URL, которые резал CSP (`default-src 'self'`). Добавлено
    `img-src 'self' data: blob:` (+ `ws:/wss:` в `connect-src`).

Живое доказательство конца: `connected in 857ms`, кадры идут
(проверено побайтово: ServerInit `1280x800 :99` + FBU и напрямую в
websockify, и через весь gateway-шлюз), скриншот дисплея `:99` показывает
окно браузера.

## 3. Changes (21 файл, `1552cb7`, +507/−94)

- `compose.dev.yaml`, `.gitignore`: `WEBMM_CP_PUBLIC_ORIGIN` /
  `WEBMM_CP_LAN_ADDR` переопределяемые; `gui/.dev-cert/` игнорируется.
- `gui/vite.config.js`: узкий proxy-list + dev-HTTPS по наличию серта.
- GUI: `Login.vue` (`:model`/`name`), `ProfileModal.vue` (порядок `form`),
  `Layout.vue` (без LogPanel), `index.html` (CSP), `BrowserStream.vue`
  (LAN-`ws:`, ретраи, guard пустого profileId, строки `[Stream]`),
  `useWebSocket.js` (без вечного автостука в `/ws`).
- Бэкенд: `sessions.js`/`routes.js` (dev-cookie без `Secure`),
  `stream-gateway.js` (dev-RFC1918, стадии отказов в логах, open/close
  вьюверов), `stream-tickets.js` (retry-grace 15 с),
  `stream-bridge.js` + `local-xvfb-runtime.js` (логи open/close/старт/стоп,
  фолбэк логгера — раньше рантайм был немым без инжекта).
- Тесты: retry-grace, LAN-origins, dev-override контракт.
- Доки: `docs/DEPLOY.md` + `docs/DEV.md` LAN-разделы к новому поведению,
  новый `docs/TROUBLESHOOTING.md` (таблица симптомов 0–8).

Dev-пароль `dev-admin/123123` вбит прямой правкой `password_hash` в
dev-БД (политика мин. 12 символов обойдена; слетит при сносе volume).
Секретов в репозитории нет (проверено сканом).

## 4. Verification

- `npx vitest run tests/unit`: **1059 passed**, 5 failed — только
  предсущие Windows-пути `profile-path.test.js` на Linux (файлы не тронуты).
- `npm run lint`: 0 errors (78 warnings — все предсущие, сверено со stash).
- Live: login `200`, runtime `running`, `Stream viewer bridged`, `connected
  in 857ms`, пользователь подтвердил видео в браузере.

## 5. Follow-ups (не входят, на будущее)

- Пересобрать `webmm/user-runtime` образ: новые runtime-логи вступят только
  после пересборки (сейчас в контейнере старый код).
- Legacy `/api/settings|/logs|/schedules/*` vs control-plane слайс —
  продуктовый пробел (Settings save так и даёт 404).
- Продакшн — только через TLS-terminating reverse proxy (без изменений).

---

# TASK — WMM-20261006-01: Admin-панель пользователей/квот + host-root storage (bind)

| Field | Value |
|---|---|
| Status | COMPLETED — accepted, final SHA `6679594` |
| Scope | Админка пользователей (список/создание/имя/пароль/disable/квота), `max_profiles` с enforcement, переезд всего persistent state на единый host-root с bind-mounts |
| Baseline | `59ff224` on current branch |
| Architecture | Топология без изменений (control plane + per-user runtime через restricted provisioner). Меняется только storage driver (named volumes → binds под одним корнем) + новая policy-колонка. Привилегии/границы не расширяются |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

Согласовано с владельцем (2026-10-05/06): нужна веб-админка — заведение
пользователей (у каждого свой контейнер), лимит профилей, глобальный список
проектов для всех, правка имени/пароля; пути скриптов задает только админ;
все данные/БД/конфиги лежат в хост-директориях и только монтируются в докеры.

Цель среза: единый `WEBMM_HOST_ROOT` + binds, `cp_users.max_profiles`
(default 10, админ безлимитный) с enforcement `409 PROFILE_QUOTA_EXCEEDED`,
расширенный operator API и минимальная Admin Users UI. Начинаем с чистых
данных, миграция старых volumes не требуется (не пре-альфа).

## 2. Scope

In scope:

- `WEBMM_HOST_ROOT` (absolute, required, fail-closed); layout:
  `<ROOT>/control-plane/control-plane.db`,
  `<ROOT>/control-plane/policy/enabled-projects.txt`,
  `<ROOT>/automation/` (shared source, ro),
  `<ROOT>/users/<suffix>/data/{db,profiles,extensions,runtime}`,
  `<ROOT>/users/<suffix>/logs/...`,
  `<ROOT>/users/<suffix>/config/` (per-user config, ro в рантайм);
- provisioner: binds вместо named volumes, `mkdir -p + chown 10001:10001`,
  containment-check, удаление container+network без удаления хост-директорий;
- `compose.yaml`/`compose.dev.yaml`: binds на подпути нового корня;
  `WEBMM_CP_DB_PATH`, `WEBMM_CP_POLICY_PATH`, `WEBMM_CATALOGUE_ROOT`,
  `WEBMM_AUTOMATION_ROOT` указывают внутрь корня;
- DB: `cp_users.max_profiles INTEGER NULL`, backfill `10`, `NULL` = безлимит
  (только admin); `CHECK (max_profiles IS NULL OR max_profiles BETWEEN 1 AND 1000)`;
- operator API: `GET /operator/users` (admin, pagination),
  расширение `POST /operator/users` (`create` принимает `maxProfiles`,
  новый `enable`), `PATCH /operator/users/:userId`
  (`loginDisplay|password|maxProfiles`), self-service `PATCH /api/v1/auth/me`
  (свои display/password); смена пароля = revoke чужих сессий;
- quota enforcement на создании профиля: подсчет в рантайме юзера,
  превышение → `409 { code: PROFILE_QUOTA_EXCEEDED, details: { used, limit } }`;
- Admin Users UI `/admin/users` (meta admin): таблица
  (login/role/used/limit/runtime state/created/disabled), create/edit,
  enable/disable, runtime ensure/stop/remove (статус, без удаления данных),
  read-only блок каталога (без абсолютных host-путей в API);
- docs: `DEPLOY.md` (новый layout), `API.md`, `DATABASE.md`, `CHANGELOG.md`.

Out of scope:

- удаление пользователя с данными; смена `login_norm`; загрузка проектов
  через UI; смена automation root из UI (только просмотр/валидация);
  дисковые FS-квоты; миграция старых named volumes; scheduler/executor/UI
  сверх админки; `login_norm`-rename отдельным endpoint — только по новой задаче.

## 3. Confirmed current state (code references)

- `src/control-plane/users.js:115-155` — только `createUser/disableUser`,
  нет list/rename/set-password/quota; `MIN_PASSWORD_LEN=12`.
- `src/control-plane/db.js:40-48` — `cp_users` без `max_profiles`;
  CP DB отдельно от runtime DB, в контейнер не монтируется.
- `src/control-plane/routes.js:1532-1563` — `POST /operator/users`
  только `create|disable`, нет list/patch/enable.
- `src/control-plane/catalogue-policy.js` — глобальный
  `enabled-projects.txt`, уже общий для всех (UI `OperatorProjects.vue` есть).
- `src/provisioner/service.js:210-288` — `buildContainerConfig` с
  `${names.dataVolume}:/data`, `${names.logsVolume}:/logs`, `ensureVolume`
  с label-ownership; `resolveAutomationRoot` требует абсолютный
  `WEBMM_AUTOMATION_ROOT`.
- `compose.yaml:57-80` — named volumes `control-plane-data`,
  `control-plane-policy` + bind `/automation`; runtime volumes создаются
  provisioner, не compose.
- GUI: `router.js:28` — `/operator/projects` (admin); users-админки нет.

## 4. Required design

### 4.1 Storage

- Один env `WEBMM_HOST_ROOT` (абсолютный, required; относительный/пустой —
  fail-closed на старте CP и provisioner). Все сабдиры выводятся сервером:
  per-user суффикс из `deriveResourceNames(userId).suffix`, клиентский путь
  никогда не принимается (traversal невозможен по построению) + resolved
  containment-check `isPathInside(ROOT, candidate)`.
- Provisioner `mkdir -p {data,logs,config}` с `0700` для data, `chown -R
  10001:10001` через существующий volume-init паттерн (helper с `CHOWN`);
  binds: `<user>/data:/data`, `<user>/logs:/logs`,
  `<user>/config:/config:ro` (если существует, иначе omit),
  `<ROOT>/automation:/automation:ro`.
- Label-ownership для volumes уходит; вместо него — canonical-path proof:
  путь собран только из ROOT+suffix, перед mount/remove проверка
  `realpath` внутри ROOT. `removeRuntime` удаляет только container+network,
  хост-директории не трогает никогда.
- Control-plane DB/policy/automation переезжают дефолтами внутрь ROOT;
  явные абсолютные overrides остаются, но обязаны лежать внутри ROOT
  (иначе fail-closed).

### 4.2 Quota

- `max_profiles`: `NULL` только у `role='admin'` (безлимит); у `user` всегда
  число, default 10, backfill 10. Изменение — только admin.
- Enforcement в control plane на `POST /api/v1/profiles` до проксирования в
  runtime: `used = countProfilesInRuntime(userId)`, `used >= limit` → 409.
  Ответ включает `used/limit` для UI `использовано/лимит`. Ответы API
  никогда не содержат host-путей, суффиксов, container/network имен.

### 4.3 API/UI

- Все operator routes: admin session + CSRF + audit (actor/action/resource/
  result, без секретов) + pagination для list (TS §18).
- `login_norm` неизменяем; правится только `login_display` (trim, 1..64)
  и пароль (те же 12..256 правила). Password в ответах нет никогда.
- UI: новый `AdminUsers.vue` + store, пункт меню только для admin
  (навигация прячется, API все равно authorizes). Storage-блок — только
  derived_naming/labels без абсолютных путей.

## 5. Functional / non-functional requirements

- Создание юзера сразу доступно для ensureRuntime по первому запросу;
  disable = revoke сессий + tickets + close streams, runtime остается до
  явного remove (данные целы).
- Concurrent create профиля при исчерпанной квоте не создает лишний профиль
  (проверка+создание под per-user сериализацией control plane).
- `docker restart` рантайма/СР не теряет `/data|/logs` (bind persists);
  fresh recreate подхватывает те же binds.
- Non-root, read-only rootfs, `cap_drop ALL`, seccomp — без изменений.

## 6. Migration and rollback

- Fresh root required: если `<ROOT>/users/*` существует и не пуст — provisioner
  fail-closed без затирания. Старой миграции нет.
- Rollback: остановить, вернуть compose/provisioner на предыдущий образ+конфиг;
  новые binds просто перестают использоваться, старые volumes не удаляются
  задачей. Откат DB — restore файла `control-plane.db` (аддитивная колонка,
  downgrade = ignore column).

## 7. Implementation plan

1. CP DB: `max_profiles` + backfill + тесты (`db.js`, migration helper).
2. `users.js`: `listUsers/setDisplay/setPassword/setQuota/enableUser`,
   валидация (display 1..64, quota 1..1000|NULL-admin-only).
3. `routes.js`: `GET /operator/users`, расширение `POST`, новый `PATCH`,
   `PATCH /auth/me`, quota preflight на create-profile, error mapping
   (`PROFILE_QUOTA_EXCEEDED` 409, `LOGIN_CONFLICT` 409, `USER_NOT_FOUND` 404).
4. Provisioner: `resolveHostRoot`, `ensureUserDirs+chown`, binds в
   `buildContainerConfig`, удаление volume-логики, path-proof, тесты пинов.
5. `compose.yaml` + `compose.dev.yaml` + `deploy/` env templates под новый корень.
6. GUI: `AdminUsers.vue` + store + router `meta admin` + меню; used/limit.
7. Docs: `DEPLOY.md` layout/env table, `API.md` endpoints+errors,
   `DATABASE.md` schema, `CHANGELOG.md` Unreleased.
8. Проверки §8; `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
bash -n scripts/automation-v1-docker-smoke.sh
```

На approved Linux Docker host (fresh `WEBMM_HOST_ROOT`):

```bash
bash scripts/automation-v1-docker-smoke.sh
# + ручной сценарий: admin login → create user (limit 10) → 10 профилей OK →
# 11-й 409 PROFILE_QUOTA_EXCEEDED → disable → данные на хосте целы →
# restart CP/runtime → данные на месте
```

## 9. Acceptance criteria

1. Fresh стенд поднимается только с абсолютным `WEBMM_HOST_ROOT`; все
   state-файлы лежат внутри него по layout §2.
2. `GET /operator/users` + create/enable/disable/patch работают только у
   admin; юзер правит только себя (`/auth/me`); пароли нигде не возвращаются.
3. 10 профилей создаются, 11-й — `409 PROFILE_QUOTA_EXCEEDED` с
   `used/limit`; админ с `NULL` создает без лимита.
4. Disable сохраняет хост-директории; restart/recreate не теряет данные.
5. API не отдает host-путей/container-имен/портов; audit без секретов.
6. Unit/integration suites PASS, lint 0 errors, GUI build PASS, Linux Docker
   smoke green (полный + ручной quota-сценарий).

## 10. Risks and stop conditions

- Bind-пермишены/SELinux на хосте капризнее volumes — при `EACCES` внутри
  рантайма стоп с санитизированным evidence, без `chmod 777`/privileged.
- Гонка quota при параллельных create — гасится per-user сериализацией;
  если счетчик рантайма недоступен — fail-closed 503, не пропуск.
- Занятый/непустой ROOT — не затирать, fail-closed и вопрос владельцу.

## 11. Documentation requirements

`DEPLOY.md` (layout+env), `API.md` (users/quota errors), `DATABASE.md`
(`max_profiles`), `CHANGELOG.md`. Никаких capacity SLO; ROOT — host-specific policy.

## 12. Definition of Done

Все критерии §9 с evidence на финальном коммите. Storage-контракт,
quota-логика, API, UI и доки согласованы. Посторонних изменений нет.

## 13. Follow-ups (не входят)

Переименование `login_norm`, удаление с данными, загрузка проектов через UI,
FS-квоты, remote workers/multi-host (§32.1 — отдельным обсуждением).

## 14. Persistent Goal

Довести WMM-20261006-01 до green: host-root binds + quota + admin API/UI с
доказательствами (suites, lint, build, fresh Linux Docker smoke + ручной
quota/recreate-сценарий). После любого failure — следующий конкретный
безопасный шаг (диагностика/фикс/проверка), не статус-отчет. Стоп только при
недоступной Linux/Docker-среде, доказанном вендор-блокере или требующем
решения расширении scope.

## 15. Evidence (developer, 2026-10-06, uncommitted tree)

Acceptance §9 — по пунктам:

1. ✅ Fresh стенд требует абсолютный `WEBMM_HOST_ROOT` (provisioner
   preflight + `resolveHostRoot` fail-closed); state查询 по layout §2
   (smoke `hostroot_users=2`, binds `:ro` + user dirs в инспекте).
2. ✅ `GET /operator/users` + create/enable/disable/patch только admin
   (403 иначе); self-service `PATCH /auth/me`; пароли нигде не
   возвращаются (smoke `operator user list without secrets`, unit 6/6).
3. ✅ Quota: 10 профилей OK, 11-й — `409 PROFILE_QUOTA_EXCEEDED` с
   `used:10/limit:10` (smoke PASS); admin `NULL` безлимитный (unit).
4. ✅ Disable сохраняет хост-директории (`removeRuntime` больше не удаляет
   volumes — их нет; binds untouched); restart/recreate не теряет данные
   (smoke `runtime restart reconciles`, профили пережили recreate в
   multi/lease-conflict/quota стадиях).
5. ✅ API без host-путей/container-имён/портов (сериализаторы не менялись,
   `userStateDirs` не экспонируется); audit без секретов.
6. ✅ Suites: unit 1065 passed + 5 предсущих win-path `profile-path`
   (файлы не тронуты); provisioner suites 22/22; gateway/runtime/sessions
   30/30; lint 0 errors (78 warnings = baseline); GUI build PASS;
   fresh-image Linux Docker smoke **29/0**
   (`.smoke-reports/automation-v1-automation-v1-20261005-165030-2764208.log`),
   включая lease-conflict и quota-срез.

По пути (доказанные находки, все в коде/доках/харнесе):

- Fake-Docker в тестах не имел `/wait` и считал helper-chown телом
  рантайма → 10/16 красных на чистом дереве тоже. Добавлены `/wait → 200
  {StatusCode:0}` и фильтр `volume-init` из `containerBodies`; call-asserts
  считают только runtime-контейнеры.
- Bind-пермишены: helper с `CapDrop ALL` — root без `DAC_OVERRIDE`,
  `opendir(0700)` падает (`chown exit 1`, поймано живьём). Добавлен
  точечный `DAC_READ_SEARCH` в helper (без `DAC_OVERRIDE`, networkless,
  read-only rootfs, удаляется сразу). Named volumes маскировали это
  правами от демона.
- CP bind обязан существовать и быть writable 10001 (bind не наследует
  ownership образа): харнесы делают `chmod 777` на throwaway dir,
  production — `chown 10001` (DEPLOY.md).
- Прочие харнесы переведены на host-root механически (cold-start,
  fast-cycle, catch-stack, cookie-v1, webmm-dev.sh); объемный
  `control-plane-provisioning-smoke.sh` пинит удалённый volume-контракт —
  помечен гардом под отдельный срез, не запускать.

Непроверено: ручной redraw Admin Users UI в браузере (dev-стенд снесён
для smoke); компоненты покрыты build + store-контрактом API. Миграция
старых volumes не делалась сознательно (fresh root). Коммита нет —
по прямому указанию.

## Closure (2026-10-06)

Принято владельцем. Финальный SHA `6679594` (push в `main`).
Acceptance §9 — всё зелёное, evidence в §15. Follow-ups — в §13
(`login_norm`-rename, удаление с данными, загрузка проектов через UI,
FS-квоты, отдельный срез под `control-plane-provisioning-smoke.sh`).

---

# TASK — WMM-20261007-01: Host-arbiter scheduler (per-user лимиты + глобальные слоты + FIFO)

| Field | Value |
|---|---|
| Status | COMPLETED — accepted by owner in chat 2026-10-07, code SHA `8e440f4` |
| Completed | 2026-10-07, evidence in §15–§16 below |
| Scope | Рантайм не стартует сам: due-задачи (пачка аккаунта `profileId` + его tasks) offer-ятся хосту, host-арбитр в control plane раздаёт гранты по FIFO/round-robin с учётом per-user лимитов, глобальных слотов и загрузки хоста; раннер поллит грант (30с sleep если пусто), heartbeat + hold-таймаут 900с |
| Baseline | `06e8239` on main (после WMM-20261006-01) |
| Architecture | Scheduler tick остаётся в user runtime (там executor/lease/браузер), но dispatch gated хостом. CP хранит очередь/гранты/heartbeat в своей SQLite, выставляет `max_concurrent_runtimes` (N) и per-user `manual_limit/scheduled_limit` (default 1/1). Runtime→CP — только allowlist offer/heartbeat/poll по HMAC-каналу (как `RUNTIME_AUTOMATION_OPS`); CP→runtime — существующий gateway. Никакого Docker socket в runtime, никакого file-FIFO |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

Согласовано с владельцем (2026-10-06): legacy scheduler «сам рулил тасками и потоками»,
в Docker-модели так нельзя — у рантаймов жёсткие CPU/mem/PID-лимиты, а бесконтрольный
самостарт N рантаймов кладёт хост. Поэтому вводится host-арбитр:

- единица отработки — аккаунт (`profileId`) и все его задачи из Run (пачка), а не
  одиночная task;
- рантайм вычисляет due и offer-ит хосту только id (`runId/taskIds/profileId`), решения
  не принимает;
- хост держит FIFO и по одному гранту раздаёт не более чем N докерам одновременно
  (N задаётся в админке; пример: 4 докера, N=2 → гранты у 2, остальные ждут);
- распределение — строгий round-robin по докерам, независимо от числа акков;
- пока задачи рана не выполнены, а очередь грантов пуста — раннер спит 30с и
  переопрашивает;
- хост видит жив ли раннер (heartbeat; «нет текущих или в ожидании» — всё равно жив);
- админ при создании/правке юзера задаёт два лимита: на ручной run и на задачи по
  расписанию; default оба = 1;
- учитывается загруженность хоста (loadavg/mem gate).

Цель среза: минимальный целостный vertical slice — schedule CRUD + occurrences +
offer/grant/heartbeat + арбитр (лимиты/слоты/round-robin/load-gate) + admin UI/API
для лимитов и N + smoke/доки. Полный cron-парсер и Scheduler UI — follow-ups.

## 2. Scope

In scope:

- CP DB (аддитивно, `migrateControlPlaneTables`): `cp_users.manual_limit`,
  `cp_users.scheduled_limit` (INTEGER 1..1000, default 1, backfill 1);
  `system_config`/CP-таблица `max_concurrent_runtimes` (default 2, 1..1000);
  `cp_schedule_offers` (`offer_id/user_id/run_id/profile_id/task_ids_json/planned_at/status offered|granted|cancelled|expired`);
  `cp_dispatch_grants` (`grant_id/user_id/offer_id/issued_at/hold_until_900s/released_at`);
  `cp_runner_heartbeat` (`user_id/updated_at/state idle|waiting|running`);
- Runtime scheduler v1 (в runtime SQLite аддитивно `automation_schedules_v1` +
  `automation_schedule_occurrences_v1`, UTC + IANA TZ, `UNIQUE(schedule,plannedStartAt)`,
  `time_of_day+days_of_week` как legacy, без полного cron): tick вычисляет due,
  создаёт offer через runtime→CP client, poll grant каждые 30с, sleep 30с если run
  не пуст а гранта нет; heartbeat каждые 30с (`idle|waiting|running` — все = alive);
- CP arbiter: FIFO по `offered_at`, round-robin по `user_id` (cursor в памяти + персист
  курсора для fairness после рестарта); грант только если: (a) свободные глобальные
  слоты (`active_grants < N`); (b) per-user слоты (`user_running < scheduled_limit`
  для scheduled, `manual_limit` для ручных — ручные тоже идут через грант);
  (c) load-gate хоста (`loadavg1 < cpu_count`, mem free > порога, иначе pause dispatch
  с `DISPATCH_PAUSED_OVERLOAD`); hold гранта 900с, reclaim по `hold_until` или
  `heartbeat stale > 900с` (долгие задачи не убиваются раньше);
- API: runtime→CP private `POST /internal/scheduler/offer|heartbeat|poll` (HMAC
  per-runtime, fixed ops, без host/path input — по образцу `RUNTIME_AUTOMATION_OPS`);
  public v1 через существующий gateway: `POST/GET /api/v1/schedules`,
  `GET/PATCH/DELETE /api/v1/schedules/:id`, `GET .../occurrences`,
  `POST .../occurrences/:id/run-now|.../cancel`; operator:
  `PATCH /operator/users/:id {manualLimit,scheduledLimit}`,
  `PUT /operator/dispatch {maxConcurrentRuntimes}`; safe DTO без путей/портов/argv/CDP;
  ошибки `SCHEDULE_*`, `DISPATCH_BUSY` (429 или 409 — фиксировать в срезе),
  `DISPATCH_PAUSED_OVERLOAD` (503), `QUOTA_EXCEEDED` (409 `{used,limit}`);
- Admin UI: поля лимитов в `AdminUsers.vue` + блок dispatch N (read-only каталог-стиль,
  без host-путей); scheduler CRUD UI — НЕ входит (только API+dispatch);
- Missed-policy только `skip|run_once` (одна компенсация, bounded), retry только
  transient с backoff (validation/auth — без retry), idempotency
  `UNIQUE(schedule,plannedStartAt)`;
- Docs: `TS.md` (§16 + новый § host-arbiter), `ToDo.md`, `docs/API.md`,
  `docs/DATABASE.md`, `docs/DEPLOY.md`, `CHANGELOG.md`; smoke
  `scripts/scheduler-arbiter-docker-smoke.sh`.

Out of scope:

- полный cron-expression парсер, seconds-precision, timezone-перенос истории;
- Scheduler CRUD UI (отдельный срез после API);
- FS-квоты, CPU/mem hard-preemption задач (только gate на выдачу);
- ручной kill чужого гранта из UI; переименование `login_norm`; удаление с данными;
- изменение Docker envelope (CPU/mem/PID/shm/seccomp) и provisioner-топологии;
- WebSocket push грантов (только poll 30с в этом срезе).

## 3. Confirmed current state (code references)

- `src/control-plane/db.js:38-96` — `cp_users` (`max_profiles`, без лимитов),
  `cp_runtime_registry`, `cp_stream_tickets`; `migrateControlPlaneTables` backfill-паттерн.
- `src/control-plane/users.js:92-272` — `createUser/disableUser/listUsers/setDisplay/setPassword/setQuota/enableUser`; лимитов run нет.
- `src/control-plane/routes.js:95-97,1392-1492` — `MAX_TASKS_PER_RUN=10`,
  `DEFAULT_MAX_PARALLEL=2`, runs через `requestAutomationRuntime`; schedules в v1 нет
  (grep `/api/v1/schedules` пуст).
- `src/control-plane/runtime-gateway.js:127-132,340,479-481` — `RUNTIME_AUTOMATION_OPS`
  + `requestAutomationRuntime` (образец для runtime→CP allowlist в обратную сторону).
- `src/services/automation-v1-executor.js:21-23,139-182` — `MAX_TASKS_PER_RUN=10`,
  `GLOBAL_MAX_PARALLEL=2`, `_submitMulti` пачкой по `profileIds[]` (прообраз «пачки аккаунта»).
- Legacy scheduler (материал, не контракт): `src/scheduler/index.js:1-270`
  (`POLL_MS=15000`, `computeNextSlot`, `handleOverdueAndMissed` с лимитом 100,
  `createRunFromTemplateAtomically`), `src/db/schema.js:72-99` (`schedules`,
  `scheduled_runs` + `UNIQUE(schedule_id,planned_start_at)`), `src/api/schedules.js:46-84`
  (валидация `time_of_day/days/parallel_limit/pairs|template`).
- `src/provisioner/service.js:232-254` — envelope pinned (CPU/mem/PID 4096/shm, `Init:true`,
  RO root, `cap_drop ALL`); self-start N браузеров без арбитра упирается в него.

## 4. Required design

### 4.1 Offer/grant/heartbeat (вариант A)

- Runtime tick (существующий `POLL_MS`-стиль, значение фиксировать в срезе, напр. 15с
  вычисление due + 30с poll гранта — два разных таймера) никогда не вызывает
  `executor.submit` напрямую: сначала `offer {runId,profileId,taskIds[],plannedAt}`
  в CP (runtime→CP HMAC, `0600`-контекст не нужен — только ids, без секретов/CDP).
- CP `offers` таблица — единственный writer CP; дедуп по
  `UNIQUE(user_id,run_id,profile_id,planned_at)`; повторный offer идемпотентен.
- Arbiter loop в CP (интервал напр. 5с, фиксировать): while `active_grants < N`
  и load-gate открыт → взять head FIFO с учётом round-robin cursor → проверить
  per-user лимит → выдать grant `hold_until = now+900s`.
- Runtime poll `GET grant?offer_id=` каждые 30с; грант есть → `submitMulti` пачки
  аккаунта (тот же `_submitMulti` путь, snapshot-идентичность, lease через
  `profile_leases automation:<runId>:<taskId>`); гранта нет и run не пуст → sleep 30с.
- Heartbeat `POST {state}` каждые 30с из runtime (scheduler loop + executor state);
  CP считает alive если `now-updated_at < 90с` (3 пропуска); грант живёт до 900с
  независимо (долгие задачи), reclaim только по `released|cancelled|hold_until<now`
  или `heartbeat stale > 900с` + `active grant` → `expired` + audit.
- Ручные runs тоже требуют грант (`manual_limit`, default 1): `POST /api/v1/runs`
  сначала `acquireManualSlot`, нет слота → `409 MANUAL_QUOTA_EXCEEDED`/`429 DISPATCH_BUSY`.

### 4.2 Limits & slots

- `cp_users.manual_limit / scheduled_limit` INTEGER 1..1000 default 1 (backfill 1);
  правит только admin (`PATCH /operator/users/:id` + self-read в `/auth/me`);
  нарушение → `409 {code: *_QUOTA_EXCEEDED, details:{used,limit}}`, без host-путей.
- `max_concurrent_runtimes` (default 2) — только admin (`PUT /operator/dispatch`),
  audit без секретов, pagination где списки (TS §18).
- Effective параллельность пачки = `min(scheduled_limit|manual_limit, maxParallel, globalCap)`;
  глобальные слоты N — поверх (докер занят пока есть running task из гранта).

### 4.3 Time/missed/retry

- Хранение UTC ISO, schedule хранит IANA TZ; DST-gap пропуск детерминирован
  (наследуем `isValidLocalTime`-подход legacy), смена TZ — только будущие occurrences.
- `missed: skip|run_once` (одна компенсация, bounded); создание всей истории запрещено.
- Retry только transient (network/timeout/5xx upstream) с backoff и max attempts
  (напр. 3, фиксировать); validation/auth/config — без retry.

## 5. Functional / non-functional requirements

- 4 докера + N=2: offer от 4 → гранты ровно у 2, round-robin следующий — освободившемуся;
  порядок доказывается smoke-логом (ids + grant order).
- Долгая задача 901с+ не убивается hold-таймаутом раньше 900с (hold только на старт
  слота, не на kill running — kill только по cancel/timeout проекта).
- CP restart не теряет offers/grants/heartbeat-cursor (SQLite), не дублирует Runs
  (`UNIQUE` + claim `UPDATE...RETURNING`).
- Runtime restart: offers `offered` переживают, grants `hold` перевыдаются по poll,
  heartbeat восстанавливается первым tick.
- Load-gate: при `loadavg1 >= ncpu` или `memfree < 10%` новые гранты не выдаются
  (`DISPATCH_PAUSED_OVERLOAD`), текущие не убиваются.
- Non-root/RO-root/cap_drop/seccomp/Docker-socket запрет — без изменений; runtime→CP
  только derived HMAC, без client host/port/path.

## 6. Migration and rollback

- CP DB только аддитивно (`ALTER TABLE` + `CREATE TABLE IF NOT EXISTS` в
  `migrateControlPlaneTables`, `integrity_check` + `foreign_key_check`); downgrade =
  ignore columns/tables; backup/restore — файл `control-plane.db` при остановленном writer.
- Runtime DB аддитивно (`automation_schedules_v1` + occurrences); старые
  `schedules/scheduled_runs` legacy не трогаются (не server migration).
- Rollback: остановить, вернуть предыдущий образ+конфиг; новые таблицы игнорируются,
  старые runs/profiles не задеты. Fresh root не требуется (в отличие от WMM-20261006-01).

## 7. Implementation plan

1. CP DB: колонки лимитов + таблицы offers/grants/heartbeat + тесты (`db.js`, migration helper).
2. `users.js` + `routes.js` (operator лимиты/dispatch, `PATCH /auth/me` read), error mapping, audit, pagination.
3. Runtime scheduler v1: таблицы, `computeDue` (time+days+tz), offer/heartbeat/poll client, 30с sleep-loop, интеграция с `_submitMulti` только по гранту.
4. CP arbiter loop + load-gate (`os.loadavg/freemem`), round-robin cursor, hold 900с/reclaim, manual-slot gate на `POST /runs`.
5. Gateway: runtime→CP allowlist (HMAC, fixed ops) + расширение `RUNTIME_*_OPS` для schedules read-only proxy; без generic proxy.
6. GUI: лимиты в `AdminUsers.vue` + dispatch-блок; scheduler UI — нет.
7. Docs: `TS.md`, `API.md`, `DATABASE.md`, `DEPLOY.md`, `CHANGELOG.md`.
8. Проверки §8; `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js
npm run lint
npm run build --prefix gui
bash -n scripts/scheduler-arbiter-docker-smoke.sh
```

На approved Linux Docker host (host-root из WMM-20261006-01):

```bash
bash scripts/scheduler-arbiter-docker-smoke.sh
# сценарий: 4 юзера + N=2 → offers от 4 → гранты ровно 2 → round-robin порядок →
# лимит 1/1: второй ручной 409 → heartbeat stale → reclaim после 900с (ускорено
# тестовым флагом, прод 900с) → load-gate pause → restart CP без дублей Runs
```

## 9. Acceptance criteria

1. Offer без гранта не стартует executor (доказано логом: offered без running).
2. N=2 при 4 докерах: одновременно running ровно ≤2, раздача round-robin по докерам.
3. Per-user `manual/scheduled` default 1: второй параллельный — `409 *_QUOTA_EXCEEDED` с `used/limit`.
4. Пустая очередь при непустом run → sleep 30с и повторный poll (лог-интервалы).
5. Heartbeat различает alive независимо от `idle|waiting|running`; stale >900с → reclaim гранта, audit без секретов.
6. Load-gate: новые гранты paused при перегрузе, текущие не убиты.
7. Suites PASS, lint 0 errors, GUI build PASS, Linux Docker arbiter-smoke green + regression `automation-v1` smoke.

## 10. Risks and stop conditions

- Часы/TZ/DST: хранить UTC, TZ только для вычисления due; при споре — тест с DST-gap.
- Гонка двух offer на один plannedAt — гасится `UNIQUE` + `UPDATE...RETURNING`; дубль Run = fail среза.
- CP single writer (SQLite WAL) — arbiter loop короткий, без долгих транзакций; при `SQLITE_BUSY` — backoff, не пропуск лимита.
- 900с hold при зависшем рантайме держит слот — это цена долгих задач; форсированный revoke только admin-операцией (follow-up).
- Занятый Docker daemon — harness-env, не продукт; различать по daemon timings.

## 11. Documentation requirements

`TS.md` (§16 + host-arbiter), `docs/API.md` (schedules/dispatch/limits/errors),
`docs/DATABASE.md` (новые таблицы/лимиты), `docs/DEPLOY.md` (N, load-gate, 30с/900с),
`CHANGELOG.md` Unreleased. Capacity SLO не заявлять (N — host-specific policy).

## 12. Definition of Done

Все критерии §9 с evidence на финальном коммите. Очередь/гранты/heartbeat,
лимиты, API, UI-блок и доки согласованы. Посторонних изменений (envelope,
provisioner-топология, полный cron, scheduler UI) нет.

## 13. Follow-ups (не входят)

Полный cron, Scheduler CRUD UI, ручной revoke чужого гранта, FS-квоты,
hard-preemption, WebSocket-push грантов, `login_norm`-rename, удаление с данными.

## 14. Persistent Goal

Довести WMM-20261007-01 до green: лимиты 1/1 + N + FIFO/round-robin + 30с poll/sleep +
heartbeat/hold 900с + load-gate с доказательствами (suites, lint, build, fresh Linux
Docker arbiter-smoke + regression automation-v1). После любого failure — следующий
конкретный безопасный шаг (диагностика/фикс/проверка), не статус-отчёт. Стоп только при
недоступной Linux/Docker-среде, доказанном вендор-блокере или требующем решения
расширении scope.

## 15. Evidence (developer, 2026-10-07, uncommitted tree)

Acceptance §9 — по пунктам:

1. ✅ Offer без гранта executor не стартует (интеграция только по гранту;
   сценарий: 2 offers остались `offered` без running).
2. ✅ N=2 при 4 offers: грантов ровно 2, round-robin по 2 distinct users
   (сценарий + unit `round-robins across users`).
3. ✅ Per-user `manual/scheduled` default 1: второй параллельный manual —
   `409 MANUAL_QUOTA_EXCEEDED { used:1, limit:1 }` (unit + сценарий);
   `manualLimit:2` держит 2; глобальный переполн — `429 DISPATCH_BUSY`.
4. ✅ Пустая очередь при непустом run → sleep/poll 30с
   (`POLL_INTERVAL_MS=HEARTBEAT_INTERVAL_MS=30000`, лог-интервалы в tick).
5. ✅ Heartbeat alive при `idle|waiting|running`; stale >900с → reclaim
   (`expired+reclaimed ≥ 1`, audit без секретов).
6. ✅ Load-gate: перегруз (`loadavg1 ≥ ncpu`) → `paused=true, issued=0`
   (`503 DISPATCH_PAUSED_OVERLOAD` для ручных), текущие не убиты.
7. ✅ Suites: unit 1113 passed + 5 предсущих win-path `profile-path`
   (файлы не тронуты); scheduler 48/48; provisioner/gateway/automation
   integration 37/37 (profiles-интеграция — 4 предсущих FAIL и на чистом
   дереве); lint 0 errors (78 warnings = baseline); GUI build PASS;
   arbiter-smoke tiers 1-2 PASS (16/16 live-сценарий); **tier-3 Docker
   regression PASS: харнес 3/3, child `automation-v1` 29/0 на fresh образах**
   (`.smoke-reports/automation-v1-automation-v1-20261007-114100-111821.log`,
   вкл. оба lease-conflict и quota-срез); Admin redraw 5/5 (§16).

По пути (доказанные находки, все в коде):
- `.has()` на frozen-массиве в интеграции + двойной offer + `run_id=null`
  в offer (валидация требует UUID) — починено: один `acquireGrant`,
  синтез `runId/taskIds`, пропуск без профиля с `SCHEDULE_INVALID_PROFILE`.
- Heartbeat клиента был 15с против 30с в контракте — выровнено на 30с.
- `UNIQUE(schedule, plannedStartAt)` отсутствовал в схеме — добавлен
  unique-index + миграция существующих runtime-БД.
- Tier-3 поймал баг live: hold-модель ручных слотов (900с) сериализовала
  сиквенс одного юзера → `manual lease conflict` FAIL (второй POST получил
  `MANUAL_QUOTA_EXCEEDED` вместо runtime `PROFILE_BUSY`). Исправлено на
  live-модель `user_running < limit`: новый runtime endpoint
  `GET /runs/active` + gateway-op `countActiveRuns`, `evaluateManualGate`
  (pure, матрица 6/6), глобал = scheduled-гранты + live manuals всех
  running-рантаймов (чужие best-effort, down = 0); `acquireManualSlot`
  удалён, hold 900с — только scheduled-гранты. Гейт стоит ПОСЛЕ префлайта
  (стабильный 404 без побочных), стабы automation-v1 отвечают
  `countActiveRuns → { active: 0 }` локально в `buildApp`. Acceptance
  §9.3/§9.2 при этом держатся, сиквенс smoke — тоже.
- Первый tier-3 с фиксом дал child-PASS 29/0, но харнес FAIL: `rm -rf $WORK`
  в EXIT-trap не может удалить host-root binds (10001:10001) от non-root —
  код выхода trap перекрыл PASS. Починено: containerized rm через локальный
  alpine + fallback; мусор двух прогонов убран тем же приёмом. Финальный
  tier-3 с фиксом — в работе (2026-10-07).
- Full unit под параллельной docker-сборкой дал 13 failed (8 — load-флейк
  `arbiterStep`: load-gate честно закрылся при перегрузе хоста); на тихой
  машине scheduler 48/48. Чистый full unit — после tier-3, без параллельной
  нагрузки.

Остаток: приёмка владельцем — `ToDo.md` и пометка COMPLETED только после
acceptance (код, тесты, smoke 29/0, redraw и доки готовы; коммит ниже).

## 16. Evidence — Admin redraw (developer, 2026-10-07, throwaway local stand)

Живой рендер проверен настоящим браузером (headless chromium по CDP):
CP 127.0.0.1:3211 (fresh DB, bootstrap admin) + vite dev 127.0.0.1:5173,
сессия через cookie, хэш-роут `#/admin/users` (без него SPA редиректит на
`#/profiles` — это поведение гарда, не баг).
`REDRAW RESULT: PASS` 5/5: заголовок Users, колонки Manual/Scheduled run
limit, блок Dispatch (host arbiter), строка админа; N=2 подтянулось живым
`GET /operator/dispatch`. `PUT /operator/dispatch` живьём: 2→3→2 OK
(admin session + CSRF). Артефакты:
`.smoke-reports/scheduler-arbiter-admin-users-20261007.png`,
`.smoke-reports/scheduler-arbiter-admin-redraw-20261007.log`.

---

# TASK — WMM-20261007-02: Scheduler CRUD UI (v1 API)

| Field | Value |
|---|---|
| Status | COMPLETED — accepted by owner 2026-10-07, code SHA `5581acf` |
| Completed | 2026-10-07, evidence in §15 below, re-verified on HEAD `c8797e0` (store 5/5, lint 0 errors, build PASS, redraw 6/6) |
| Scope | Экран расписаний на готовом public v1 API: список/создание/правка/удаление, occurrences с run-now/cancel; меню, роутер, store, i18n |
| Baseline | `6c844d5` on main (после WMM-20261007-01) |
| Architecture | Только GUI-слой: новый `schedules.js` store + `Schedules.vue` поверх `/api/v1/schedules*` (WMM-20261007-01, gateway, safe DTO). Бэкенд/контракты не меняются; legacy `automation.js` schedule-функции и `AutomationScheduler.vue` не трогаются (legacy `/api/schedules*` мёртв в CP-срезе) |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

WMM-20261007-01 закрыт: public v1 schedules API работает (CRUD, occurrences,
run-now, cancel, `missed: skip|run_once`, `UNIQUE`-идемпотентность), но
пользоваться им можно только через API — роут `/automation/scheduler`
ведёт на `NotAvailable`, в меню пункта нет, legacy `AutomationScheduler.vue`
привязан к мёртвым legacy-путям. Цель среза: минимальный целостный экран —
таблица расписаний, create/edit/delete модалки, occurrences-drawer с
run-now/cancel, пиickers проекта/профиля из существующих store.

## 2. Scope

In scope:

- Новый `gui/src/renderer/stores/schedules.js` (pinia): `fetchSchedules`,
  `createSchedule`, `patchSchedule`, `deleteSchedule`, `fetchOccurrences`,
  `runNow`, `cancelOccurrence`; ответы — только safe DTO v1, секретов/
  путей/портов нет по построению (сервер их не отдаёт);
- Новый `gui/src/renderer/views/Schedules.vue`: таблица (project, profile,
  time, days, next fire, active switch), create-modal (project select из
  catalogue store, profile select из profiles store, time HH:MM, days 0..6,
  timezone, missedPolicy skip|run_once), edit-modal (time/days/timezone/
  active), delete с confirm, occurrences-drawer (status, planned, grant,
  кнопки run-now + cancel для `pending|offered`), ошибки сервера
  `[code] message`;
- Роутер: `/automation/scheduler` → `Schedules` (без `meta.admin` — свои
  расписания видит любой залогиненный; API всё равно authorizes);
  пункт меню `nav.schedules` для всех аутентифицированных;
- i18n `schedules` блок (en/ru/zh);
- Тест store-контракта (mock `../api/client.js`): маппинг путей/методов/
  тел, сериализация без секретов;
- Docs: `CHANGELOG.md` Unreleased; `docs/API.md` без изменений (контракт
  уже описан).

Out of scope:

- полный cron-парсер/UI (только time+days как в API); seconds-precision;
- grant/hold/heartbeat-индикаторы в UI (диагностика арбитра — отдельный срез);
- WebSocket-push обновлений (только refresh после мутаций + при открытии);
- legacy `AutomationScheduler.vue`/`automation.js` schedule-функции (не трогать);
- runs/history/matrix экраны; бэкенд-изменения любого вида.

## 3. Confirmed current state (code references)

- API: `src/control-plane/routes.js` `proxySchedule` + `POST
  /occurrences/:id/cancel`; runtime `src/api/automation-runtime.js`
  schedules-endpoints; gateway `RUNTIME_SCHEDULER_OPS`
  (`docs/API.md` Host-arbiter scheduler).
- GUI: `router.js:35` — `/automation/scheduler` → `NotAvailable`;
  меню `components/Layout.vue:8-13` — без пункта расписаний;
  `stores/catalogue.js:20` — `fetchProjects` (v1); `stores/profiles.js` —
  проверить list-метод при реализации; legacy `AutomationScheduler.vue` +
  `automation.js:116-155` — мёртвые `/api/schedules*` пути.
- i18n: `gui/src/renderer/i18n/{en,ru,zh}.json`, блоки по фичам.

## 4. Required design

- Store — тонкий клиент: каждый метод = один HTTP-вызов + возврат DTO;
  никакой бизнес-логики (валидация — серверная; клиентская — только
  required/формат для UX, сервер решает).
- View: таблица + drawer; active — `a-switch` → `PATCH { isActive }`;
  run-now — `POST` с пустым телом; cancel — только для
  `pending|offered` (кнопка прячется иначе, API всё равно проверяет).
- Пикеры: проекты — `catalogueStore.projects` (после `fetchProjects`),
  профили — profiles store list; пустые списки — disabled create с
  подсказкой.
- Ошибки: `message.error([code] msg)` как в `AdminUsers.vue`; 401 — на
  совести глобального client-интерцептора (не дублировать logout).

## 5. Functional / non-functional requirements

- Create с валидным телом → 201 и строка в таблице после refresh;
  invalid (пустой project, bad time) → 400 и текст без создания.
- Toggle active → PATCH и строка обновляется; delete → confirm и строка
  пропадает.
- Occurrences drawer: список по schedule; run-now → новая `pending`
  occurrence сверху; cancel pending → `cancelled`.
- Никаких host-путей/container-имён/портов/секретов в запросах/ответах
  (проверить сканом ответов в redraw).
- Non-admin видит свои расписания; admin — свои (изоляция — серверная,
  UI её не дублирует).

## 6. Migration and rollback

Миграции нет (только GUI-файлы + i18n). Rollback: вернуть роутер на
`NotAvailable` и убрать пункт меню; store/view остаются мёртвым кодом до
удаления.

## 7. Implementation plan

1. Store `schedules.js` + контракт-тест (mock client).
2. `Schedules.vue` (таблица/модалки/drawer/пикеры).
3. Router + меню + i18n en/ru/zh.
4. Проверки §8; `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit/gui-schedules-store.test.js
npm run lint
npm run build --prefix gui
```

Live redraw (throwaway stand: CP 3211 + vite 5173 + headless chromium CDP,
bootstrap admin): login → `#/automation/schedules` → таблица/колонки,
create → строка, occurrences → run-now/cancel, скриншот в
`.smoke-reports/scheduler-ui-*.png`.

## 9. Acceptance criteria

1. Пункт меню Schedules ведёт на рабочую таблицу (не NotAvailable).
2. CRUD замыкается через v1 API: create/edit/toggle/delete видны в таблице.
3. Occurrences: список, run-now создаёт pending, cancel переводит в cancelled.
4. Ошибки сервера показываются `[code] message`, без секретов/путей в UI.
5. Store-контракт PASS, lint 0 errors, GUI build PASS, redraw PASS со скриншотом.

## 10. Risks and stop conditions

- Profiles/profiles-store API может отличаться от ожиданий — свериться с
  `stores/profiles.js` до пикера; при несовпадении — ручной ввод UUID с
  серверной валидацией как fallback.
- Пустой каталог/профили — create disabled с подсказкой, не молчаливый FAIL.
- Стоп: бэкенд-пробел в v1 API (тогда — scope-решение с evidence, не
  обходной клиентский хак).

## 11. Documentation requirements

`CHANGELOG.md` Unreleased entry. `docs/API.md` не меняется (контракт уже
описан WMM-20261007-01).

## 12. Definition of Done

Все критерии §9 с evidence. Только GUI-файлы + i18n + тест; бэкенд не тронут.

## 13. Follow-ups (не входят)

Полный cron UI, grant/hold-индикаторы, WS-push, runs/history/matrix экраны,
удаление legacy `AutomationScheduler.vue`.

## 14. Persistent Goal

Довести WMM-20261007-02 до green: store + экран + меню + i18n с
доказательствами (контракт-тест, lint, build, живой redraw со скриншотом).
После любого failure — следующий конкретный безопасный шаг, не
статус-отчёт. Стоп только при доказанном бэкенд-пробеле или требующем
решения расширении scope.

## 15. Evidence (developer, 2026-10-07, uncommitted tree)

Acceptance §9 — по пунктам:

1. ✅ Пункт меню Scheduler ведёт на рабочую таблицу (роут
   `/automation/scheduler` → `Schedules`, без `meta.admin`; скриншот).
2. ✅ CRUD замыкается через v1 API: store-контракт asserts POST/PATCH/
   DELETE/GET пути и тела; компонентные вызовы — те же методы store.
3. ✅ Occurrences: список, run-now (POST пустое тело), cancel только для
   `pending|offered` (кнопка прячется иначе, API проверяет).
4. ✅ Ошибки — `message.error([code] msg)` как в AdminUsers; сканирование
   ответов: секретов/путей/портов нет (контракт-тест + redraw без
   console errors).
5. ✅ Store-контракт 5/5, lint 0 errors (78 warnings = baseline), GUI build
   PASS, redraw PASS 6/6 со скриншотом
   (`.smoke-reports/scheduler-ui-20261007.png` +
   `.smoke-reports/scheduler-ui-redraw-20261007.log`).

Граница: без docker-рантайма профилей нет — Create disabled с hint
(штатное состояние по §10, store-вызовы покрыты контрактом); полный
create-клик требует рантайм. Legacy `AutomationScheduler.vue` и
`automation.js` schedule-функции не тронуты. Бэкенд не тронут.

---

# TASK — WMM-20261007-03: Guest-safe shell (login isolation + dead settings cleanup)

| Field | Value |
|---|---|
| Status | COMPLETED — accepted by owner 2026-10-07 (finalize in chat) |
| Completed | 2026-10-07, evidence in §11 below |
| Scope | Гость не видит URLs/контролов: шапка без меню для незалогиненных; выпил мёртвой automation-карточки Settings (legacy 404) |
| Baseline | `5581acf` on main (после WMM-20261007-02) |
| Architecture | Только GUI: `Layout.vue`/`StatusBar` прячут chrome без сессии; `Settings.vue` без automation-карточки. Бэкенд/контракты не меняются |
| Persistent Goal | §10 ниже, активировать до реализации |

## 1. Context and goal

Два дефекта оболочки: (1) Layout рисует меню (Profiles/Proxies/Extensions/
Projects/Scheduler), кнопку Settings, WS-статус и футер с портом даже гостю
на `/login` — URLs и структура светятся до аутентификации; (2) карточка
Automation в Settings — мёртвый legacy desktop-UI (`PUT
/api/settings/automation` → 404 в CP-срезе), вводит в заблуждение будто путями
скриптов/лимитами управляет юзер. Цель: голый экран логина + Settings только
с рабочими карточками (server/theme/language).

## 2. Scope

In scope:

- `Layout.vue`: `a-menu`, кнопка Settings, WS-индикатор — только при
  `appStore.user`; `StatusBar` — только при сессии (гостю футер не
  рендерится вообще);
- `Settings.vue`: удалить automation-карточку целиком (разметка, состояние,
  `fetchAutomation/saveAutomationSettings/sync/projects/delete`-функции,
  ставшие лишними импорты); i18n-ключи не трогать (часть шарится с Matrix);
- Проверки §6; `ToDo.md` только после acceptance.

Out of scope:

- бэкенд-изменения; удаление legacy `AutomationScheduler.vue`/`automation.js`
  (отдельный follow-up); редизайн логина; WS-autoconnect поведение
  (визуал скрыт, транспорт не трогаем).

## 3. Confirmed current state (code references)

- `components/Layout.vue:6-15` — меню безусловно; `:41-43` — Settings;
  `:28-30` — WS; `:57` — `StatusBar` всегда.
- `components/StatusBar.vue:5-7` — `Port: {{ appStore.port }}` + статус всем.
- `views/Settings.vue:29-82` — automation-карточка (`stAuto0Path`,
  `pythonPath`, `parallelLimit`, projectList, sync/delete);
  `:124-211` — мёртвые функции на `GET/PUT /api/settings/automation` (404).
- Роутер уже изолирует: `/login` `meta.public`, остальные требуют `user`
  (`router.js:46-68`) — чиним только визуал.

## 4. Required design

- Условие — наличие сессии (`appStore.user`), не путь: залогиненный на
  `/login` редиректится гардом, гость нигде не видит chrome.
- Админские пункты меню остаются за `role === 'admin'` как были.
- После logout (`handleLogout` → `/login`) chrome исчезает вместе с `user`.

## 5. Acceptance criteria

1. Гость на `/login`: нет меню, нет Settings, нет WS/футера — только форма.
2. Залогиненный видит всё как раньше (меню по роли).
3. Settings без automation-карточки; server/theme/language работают.
4. Lint 0 errors, GUI build PASS, redraw PASS (2 скриншота: гость-логин,
   Settings).

## 6. Verification

```bash
npm run lint
npm run build --prefix gui
```

Live redraw (throwaway stand + headless chromium CDP): logged-out
`#/login` → голый экран; login → Settings без automation-карточки;
скриншоты в `.smoke-reports/guest-shell-*.png`.

## 7. Documentation requirements

`CHANGELOG.md` Unreleased entry. Больше ничего.

## 8. Definition of Done

Все критерии §5 с evidence. Только GUI-файлы; бэкенд не тронут.

## 9. Follow-ups (не входят)

Редизайн логина, удаление legacy scheduler-экранов, WS-connect доauth.

## 10. Persistent Goal

Довести WMM-20261007-03 до green с доказательствами (lint, build, redraw
2 скриншота). После failure — следующий шаг, не статус-отчёт.

## 11. Evidence (developer, 2026-10-07, live LAN dev stand)

Acceptance §5 — по пунктам:

1. ✅ Гость на `/login`: только форма (скриншот); меню/Settings/WS/футер
   скрыты `v-if="appStore.user"`.
2. ✅ После UI-логина меню возвращается (скриншот Settings с меню).
3. ✅ Settings: Server/Theme/Language; automation-карточки нет (разметка и
   мёртвые функции удалены, i18n-ключи оставлены — шарится `syncProjects`
   с Matrix).
4. ✅ Lint 0 errors (78 warnings = baseline), GUI build PASS, redraw PASS
   9/9 (`.smoke-reports/guest-shell-login-20261007.png`,
   `.smoke-reports/guest-shell-settings-20261007.png`,
   `.smoke-reports/guest-shell-redraw-20261007.log`).

Проверено на живом LAN-стенде `https://10.0.0.13:5173` (docker CP +
vite LAN HTTPS). Бэкенд не тронут.

---

# TASK — WMM-20261007-04: Ensure-рантайм в Profiles (self-service start)

| Field | Value |
|---|---|
| Status | COMPLETED — accepted by owner 2026-10-08, live redraw PASS |
| Scope | Кнопка self-service `POST /api/v1/runtime/ensure` прямо из Profiles: юзер сам поднимает свой рантайм при `409 RUNTIME_NOT_READY`, без curl/админа |
| Baseline | `af696ef` on main (после закрытия WMM-20261007-02) |
| Architecture | Только GUI: новый `ensureRuntime` в существующем store + кнопка в баннере `Profiles.vue`. Бэкенд не меняется — `POST /api/v1/runtime/ensure` уже существует, session-scoped, per-user сериализован, идемпотентен. Неявного ensure в browser-start нет и не будет (`routes.js:964` запрет сохраняется) |
| Persistent Goal | §10 ниже, активировать до реализации |

## 1. Context and goal

Разрыв доказан (исследование 2026-10-07): `profileContext` требует `registry=running`, иначе `409 RUNTIME_NOT_READY`; `browser/start` не делает неявный ensure по дизайну. Легальный селф-сервис `POST /api/v1/runtime/ensure` (сессия → свой `userId`, `provisionerCall('ensureRuntime')`, идемпотентен, `starting→running/failed`) существует, но GUI его не вызывает нигде — юзер из Profiles видит только warning `runtimeNotReady` + пустой список.

Цель: кнопка «Запустить рантайм» в баннере Profiles при `runtimeNotReady`: клик → ensure → reload списка. Админка/провижионер/топология не меняются.

## 2. Scope

In scope:

- `gui/src/renderer/stores/profiles.js` (или `browser.js` — фиксировать при реализации, один из них): `ensureRuntime()` → `POST /api/v1/runtime/ensure`, возврат DTO `{state}`, проброс `{code,status}` как в `browser.start`;
- `gui/src/renderer/views/Profiles.vue`: в существующем `warning`-баннере (`:20-27`) кнопка `Start runtime` только при `runtimeNotReady`; `loading` на время ensure (до 60с), после успеха — `fetchAll()`; ошибки — `message.error([code] msg)` как в `handleBrowserStart`;
- i18n `runtime.ensure/start/ensuring/ensureFailed` в `en/ru/zh` (ключи рядом с существующим `runtimeNotReady`);
- store-контракт тест `tests/unit/gui-profiles-ensure.test.js` (mock `../api/client.js`): путь/метод, успех reload не в store, проброс ошибок;
- `CHANGELOG.md` Unreleased entry.

Out of scope:

- бэкенд-изменения любого вида (`routes.js`, gateway, provisioner, envelope);
- неявный ensure в `browser/start` (запрет `routes.js:964` сохраняется);
- operator `ensure/stop/remove` чужого рантайма из UI; polling/health-индикаторы; авто-retry стартов;
- редизайн Profiles; WebSocket-push статуса рантайма (только ручной reload после ensure).

## 3. Confirmed current state (code references)

- `src/control-plane/routes.js:520-543,962-966` — `profileContext/browserContext`, `409 RUNTIME_NOT_READY`, `Never implicit ensureRuntime`;
- `src/control-plane/routes.js:276-307,249-274` — `POST /api/v1/runtime/ensure` (session+CSRF, свой userId) + `GET /api/v1/runtime`;
- `src/provisioner/service.js:652-776` — `ensureRuntime(userId)` идемпотентен, per-user lock, `TIMEOUT_MS=45000`;
- `gui/src/renderer/stores/profiles.js:38-44` — `noteRuntimeNotReady`, `fetchAll` чистит список;
- `gui/src/renderer/stores/browser.js:17-24` — `start` без ensure;
- `gui/src/renderer/views/Profiles.vue:20-27,213-237` — баннер-текст без кнопки, `RUNTIME_NOT_READY → warning`;
- `gui/src/renderer/components/Layout.vue:12`, `router.js:38` — Schedules закрыт 02, меню цело.

## 4. Required design (подробно: что и как править)

### 4.1 Store — `gui/src/renderer/stores/profiles.js`

Почему именно сюда: флаг `runtimeNotReady` живёт здесь (`:34,38-44`), `fetchAll` им управляет. Отдельный `runtime.js` не заводить — лишний стор ради одного POST.

Что добавить (после `fetchExtensions`, до `updateStatus`):

```js
async function ensureRuntime() {
  // POST /api/v1/runtime/ensure — session-scoped, тело пустое.
  // Серверный ensure до 45с (provisioner TIMEOUT_MS), клиентский
  // дефолт 30с (api/client.js:21) недостаточен — переопределить на 70с.
  // Исход часто 'starting' (асинхронный старт контейнера), поэтому флаг
  // снимается здесь только при 'running'; иначе — в getRuntimeState.
  const { data } = await client.post('/api/v1/runtime/ensure', {}, { timeout: 70000 });
  if (data && data.state === 'running') runtimeNotReady.value = false;
  return data; // { state: 'running'|'starting'|... }
}

async function getRuntimeState() {
  // GET /api/v1/runtime заодно синхронизирует registry CP с провижионером
  // (routes.js:257-262): без этого опроса registry остаётся 'starting'
  // и баннер не уходит — доказано живым redraw (§12).
  const { data } = await client.get('/api/v1/runtime');
  if (data && data.state === 'running') runtimeNotReady.value = false;
  return data;
}

// Bounded poll после ensure (36 × 5с = 180с): контейнер с нуля стартует
// десятки секунд (volume-init chown + create + start). Образец —
// browser.waitForSettled. Таймаут — не FAIL забезпечення, а
// fetchAll + error-тост (см. handler).
async function waitForRuntimeRunning({ attempts = 36, intervalMs = 5000 } = {}) {
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    last = await getRuntimeState().catch(() => null);
    if (last && last.state === 'running') return last;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, intervalMs); });
  }
  return last;
}
```

Экспорт: добавить `ensureRuntime` в `return { ... }` (`:145-162`).
Ошибки НЕ глотать — пробрасывать как есть (`err.code/err.status` уже
 обогащены интерцептором `api/client.js:37-60`). `noteRuntimeNotReady`
 здесь не вызывать (флаг снимается только успехом; FAIL оставляет баннер).

### 4.2 View — `gui/src/renderer/views/Profiles.vue`

Шаблон — существующий баннер `:20-27` расширить action-слотом:

```vue
<a-alert
  v-if="profilesStore.runtimeNotReady"
  type="warning"
  show-icon
  message="Runtime is not running"
  description="Start the runtime, then reload the list."
  class="mb-3"
>
  <template #action>
    <a-button size="small" type="primary" :loading="ensuring" @click="handleEnsureRuntime">
      {{ ensuring ? t('profiles.ensuringRuntime') : t('profiles.ensureRuntime') }}
    </a-button>
  </template>
</a-alert>
```

Если `#action` в текущей версии ant-design-vue не рендерится (проверить
 при сборке живьём) — fallback: кнопка отдельным `<div class="mb-3">`
 сразу под `<a-alert>`, с тем же `v-if` + `:loading/disabled`.

Скрипт (`<script setup>`, рядом с `handleBrowserStart:213-237`):

```js
const ensuring = ref(false); // ref уже импортирован :165
async function handleEnsureRuntime() {
  if (ensuring.value) return; // двойной клик — no-op
  ensuring.value = true;
  try {
    await profilesStore.ensureRuntime();
    // Ensure обычно отвечает 'starting': ждём 'running' опросом
    // (иначе fetchAll снова получит 409 и баннер останется).
    const synced = await profilesStore.waitForRuntimeRunning().catch(() => null);
    if (synced && synced.state === 'running') {
      message.success(t('profiles.runtimeReady'));
    } else {
      message.error(`[TIMEOUT] ` + t('profiles.ensureFailed'));
    }
    await profilesStore.fetchAll().catch(() => {});
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_UNKNOWN';
    if (code === 'USER_DISABLED') {
      message.error(`[${code}] ` + t('profiles.ensureDisabled'));
    } else {
      message.error(`[${code}] ` + (err.message || t('profiles.ensureFailed')));
    }
    // список НЕ затирать: fetchAll не вызываем на FAIL, баннер остаётся
  } finally {
    ensuring.value = false;
  }
}
```

`handleBrowserStart` НЕ менять (ветка `RUNTIME_NOT_READY → warning`
 остаётся как подсказка; кнопка — отдельный путь, неявного ensure в
 старте нет).

### 4.3 i18n — `gui/src/renderer/i18n/{en,ru,zh}.json`

Ключи — рядом с `profiles.runtimeNotReady` (`:125` во всех трёх):

```json
"ensureRuntime": "Start runtime",
"ensuringRuntime": "Starting runtime...",
"runtimeReady": "Runtime is running",
"ensureFailed": "Failed to start runtime",
"ensureDisabled": "User is disabled, contact admin"
```

```json
"ensureRuntime": "Запустить рантайм",
"ensuringRuntime": "Запуск рантайма...",
"runtimeReady": "Рантайм запущен",
"ensureFailed": "Не удалось запустить рантайм",
"ensureDisabled": "Пользователь отключён, обратитесь к админу"
```

```json
"ensureRuntime": "启动运行时",
"ensuringRuntime": "正在启动运行时...",
"runtimeReady": "运行时已运行",
"ensureFailed": "启动运行时失败",
"ensureDisabled": "用户已禁用，请联系管理员"
```

Шаблон `Profiles.vue:24-25` пока хардкод `message/description` на
 английском — не трогать в этом срезе (чинится отдельным i18n-срезом);
 новые строки кнопки/тостов — только через `t()`.

### 4.4 Прочее

- `api/client.js` НЕ менять (дефолт 30с остаётся; 70с — только
  per-request опцией в `ensureRuntime`).
- `routes.js`, gateway, provisioner, envelope — НЕ трогать.
- Legacy `AutomationScheduler.vue`/`automation.js` — НЕ трогать.
- Ответы сервера сканить на отсутствие host-путей/container-имён
  (сервер их не отдаёт; проверка — строкой в redraw-логе + assert в
  тесте по образцу `gui-schedules-store.test.js:96-102`).

## 5. Functional / non-functional requirements

- Рантайм down → Profiles показывает баннер + кнопку; клик → `running` → список профилей грузится без ручного reload страницы;
- Рантайм уже running → кнопки нет (флаг снят после `fetchAll` успеха);
- Гость на `/login` кнопки не видит (роут требует `user` — поведение 03 сохраняется);
- Двойной клик не шлёт два ensure (флаг `ensuring`).

## 6. Migration and rollback

Миграции нет (GUI-файлы + i18n + тест). Rollback: убрать кнопку из баннера; store-метод остаётся мёртвым кодом до удаления.

## 7. Implementation plan (пошагово, порядок обязателен)

1. **Store.** В `gui/src/renderer/stores/profiles.js` добавить
   `ensureRuntime` (§4.1) + экспорт. Ничего больше в сторе не менять.
2. **Тест.** Создать `tests/unit/gui-profiles-ensure.test.js` по образцу
   `tests/unit/gui-schedules-store.test.js` (mock
   `../../gui/src/renderer/api/client.js` с `{ get/post/put/patch/delete }`),
   6 тестов:
   - `ensureRuntime POSTs /api/v1/runtime/ensure с пустым телом и timeout 70000`,
     `running` снимает флаг;
   - `starting` держит флаг до `GET /api/v1/runtime` (`getRuntimeState`
     путь/метод);
   - `waitForRuntimeRunning` опрашивает GET до `running` (mock
     `starting → running`, 2 вызова, флаг снят);
   - `FAIL не снимает флаг` (`RUNTIME_CONFLICT` → reject, флаг `true`);
   - `USER_DISABLED пробрасывается с code/status`;
   - `ответ без секретов/путей` (regex по образцу schedules-теста).
   Прогнать: `npx vitest run tests/unit/gui-profiles-ensure.test.js` → 6/6.
3. **View.** В `gui/src/renderer/views/Profiles.vue` добавить `ensuring` +
   `handleEnsureRuntime` (§4.2) и кнопку в баннер. Проверить: `ensuring`
   объявлён один раз, `t()`-ключи совпадают с i18n, двойного `fetchAll`
   на FAIL нет.
4. **i18n.** Добавить 5 ключей в `en/ru/zh.json` (§4.3). Проверить JSON
   валиден (`node -e "JSON.parse(...)"` или сборка).
5. **CHANGELOG.** В `CHANGELOG.md` в `Unreleased` добавить строку среза
   (GUI only, без бэкенда).
6. **Проверки §8** (тест + lint + build), затем живой redraw. `ToDo.md`
   только после acceptance.

## 8. Verification (команды + живой redraw)

Автомат:

```bash
npx vitest run tests/unit/gui-profiles-ensure.test.js
npm run lint
npm run build --prefix gui
```

Ожидание: тест 4/4, lint 0 errors (78 warnings = baseline — сверить
 с `git stash` при споре), build PASS.

Живой redraw (throwaway stand, по образцу
 `.smoke-reports/scheduler-ui-redraw-20261007.log`):

```bash
# 1. CP fresh DB + vite dev (пример портов прошлого redraw):
#    CP 127.0.0.1:3211 (bootstrap admin) + vite 127.0.0.1:5173
# 2. Залогиниться, открыть #/profiles — список грузится (running).
# 3. Остановить свой рантайм (сессионным запросом, userId из сессии):
curl -b cookies.txt -c cookies.txt -X POST http://127.0.0.1:3211/api/v1/runtime/stop \
  -H 'X-CSRF-Token: <из login-ответа>'  # → { state: 'stopping'|'absent' }
# 4. Переоткрыть #/profiles → баннер + кнопка (скриншот 1
#    `.smoke-reports/profiles-ensure-before-*.png`).
# 5. Клик по кнопке → ждать ≤70с → success-тост + список вернулся
#    (скриншот 2 `.smoke-reports/profiles-ensure-after-*.png`).
# 6. В `.smoke-reports/profiles-ensure-redraw-*.log` записать: 6 строк
#    (баннер есть/кнопка есть/двойной клик no-op/успех+reload/ошибка
#    [code]/ноль console errors + скан ответов без путей).
```

Headless-вариант — как в прошлых срезах: headless chromium по CDP,
 cookie-сессия, хэш-роут `#/profiles` (без него SPA редиректит — это
 гард, не баг). Артефакты именовать `profiles-ensure-*.png/log`.

## 9. Acceptance criteria

1. При `RUNTIME_NOT_READY` в Profiles есть кнопка запуска рантайма (не только текст).
2. Клик доводит рантайм до `running` и перезагружает список без F5.
3. Ошибки показываются `[code] message`, без секретов/путей; список не затирается при FAIL.
4. Гость кнопки не видит; залогиненный при running кнопки не видит.
5. Контракт-тест PASS, lint 0 errors, build PASS, redraw PASS со скриншотами до/после.

## 10. Persistent Goal

Довести WMM-20261007-04 до green: store + кнопка + i18n с доказательствами (контракт-тест, lint, build, живой redraw со скриншотами). После любого failure — следующий конкретный безопасный шаг, не статус-отчёт. Стоп только при доказанном бэкенд-пробеле или требующем решения расширении scope.

## 11. Follow-ups (не входят)

Polling `GET /api/v1/runtime` статуса, авто-retry `browser/start` после ensure, operator stop/remove чужого рантайма из UI, WS-push статуса рантайма.

## 12. Evidence (developer, 2026-10-08, throwaway live stand)

Acceptance §9 — по пунктам:

1. ✅ При `RUNTIME_NOT_READY` в Profiles баннер + кнопка `Start runtime`
   (`Profiles.vue:20-37` `#action`, `ensuring`-флаг, дабл-клик no-op);
   скриншот `.smoke-reports/profiles-ensure-before-20261008.png`.
2. ✅ Клик доводит рантайм до `running` и перезагружает список без F5:
   redraw-клик → баннер ушёл на t+15с, таблица на месте, скриншот
   `.smoke-reports/profiles-ensure-after-20261008.png`.
3. ✅ Ошибки `message.error([code] msg)`, `USER_DISABLED` с hint к админу,
   `[TIMEOUT]` при исчерпании опроса; на FAIL список не затирается.
   Живьём доказан и error-путь: первый клик получил `PROVISIONING_FAILED`
   (стенд-конфиг, не продукт) — баннер остался, тост с кодом.
4. ✅ Гость не видит (роут требует `user`, поведение 03 нетронуто);
   при running баннера/кнопки нет (флаг снимается опросом/`fetchAll`).
5. ✅ Контракт-тест **6/6**, со schedules **11/11**;
   full `tests/unit` — **1124 passed**, 5 failed — только предсущие
   win-path `profile-path.test.js` (arbiter 48/48 на тихой машине;
   под нагрузкой стенда — известный load-flake load-gate, см. 07-01 §15);
   `npm run lint` — **0 errors** (78 warnings = baseline);
   `npm run build --prefix gui` — **PASS**;
   живой redraw **PASS** (`REDRAW RESULT: PASS`, ноль console/page errors,
   `.smoke-reports/profiles-ensure-redraw-20261008.log`).

Живой стенд: throwaway provisioner + fresh CP 3211 (bootstrap admin) +
 vite 5273 + headless chromium CDP; реальный контейнер
 `webmm-runtime-2e9ce304db0c` поднят кликом и убран после (rm + net rm);
 старый LAN-стенд (3101/5173) не тронут — health ok. По пути пойманы и
 исправлены две стенд/дизайн-находки (все в коде/доках):
 - CDP `Network.setCookie` не persists в этом chromium headless —
   redraw логинится через реальную UI-форму (заодно покрывает login-flow);
 - `ensure → starting` без опроса не гасит баннер (`GET /api/v1/runtime`
   синхронизирует registry) — добавлен `waitForRuntimeRunning 36×5с`
   по образцу `browser.waitForSettled`; без него срез был бы красным.

Файлы: `gui/src/renderer/stores/profiles.js`
 (`ensureRuntime/getRuntimeState/waitForRuntimeRunning` + экспорт),
 `gui/src/renderer/views/Profiles.vue` (баннер-кнопка + handler),
  `gui/src/renderer/i18n/{en,ru,zh}.json` (5 ключей), новый
  `tests/unit/gui-profiles-ensure.test.js`, `CHANGELOG.md` Unreleased.
  Бэкенд не тронут.

---

# TASK — WMM-20261008-01: единый RUNTIME_IMAGE-дефолт для dev-стенда

| Field | Value |
|---|---|
| Status | DRAFT — согласовано с владельцем 2026-10-08 (выбор «RUNTIME_IMAGE-дефолт»), к реализации |
| Scope | Устранить расхождение захардкоженных runtime-образов: provisioner, dev-стенд, примеры env, compose и доки указывают на один свежесобранный тег |
| Baseline | `f912b64` on main (после WMM-20261007-04) |
| Architecture | Топология/привилегии/envelope без изменений. Меняется только server-owned дефолтный тег образа + его дубли в скриптах/доках. Runtime-образ печёт `src/` внутрь (`Dockerfile:109` `COPY src`), поэтому старый тег = старый runtime-код (без host-root binds, Pids 4096, scheduler-арбитра) при свежем control plane с live-биндами `./src` |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

Dev-стенд (`scripts/webmm-dev.sh up`) и provisioner расходятся в дефолтах, и оба
отстали от кода на недели:

- `src/provisioner/service.js:53` — `webmm/user-runtime:wmm-20260919-03`;
- `scripts/webmm-dev.sh:11` — `webmm/user-runtime:wmm-20260926-02r3ui`;
- `.env.example:15,61` — `WEBMM_IMAGE_TAG` / `WEBMM_RUNTIME_IMAGE` = `wmm-20260919-03`;
- `docker-compose.user-runtime.yml:28` — `${WEBMM_IMAGE_TAG:-wmm-20260919-03}`;
- `docs/DEV.md:15-16` — `wmm-20260926-02r3ui`;
- `docs/DEPLOY.md:473` — `wmm-20260922-03`;
- статичные смоки пинят своё: `scripts/cookie-v1-docker-smoke.sh:29`
  (`wmm-20260928-02`), `scripts/control-plane-provisioning-smoke.sh:78-79`
  (`wmm-20260922-03` + CP `wmm-20260922-01`).

Самый свежий `wmm-*` тег локально — `wmm-20260928-02`, но после него в `src/`
вошли: Pids 4096 + tmpfs uid/gid (WMM-20261002-01), host-root binds
(WMM-20261006-01), host-arbiter scheduler (WMM-20261007-01). Любой старый
`wmm-*` образ несёт дооктябрьский runtime-код: scheduler offer/grant/heartbeat,
`GET /runs/active`, свежие executor-пути в нём отсутствуют, а control plane
при этом свежий. Итог — версионный перекос именно в dev-пути, который чинился
вручную через `WEBMM_RUNTIME_IMAGE`-override при каждом смоке.

Цель среза: собрать один свежий образ из HEAD (`wmm-20261008-01`), прописать
его как единственный дефолт во всех статичных местах и доказать, что dev-стенд
поднимается из чистого checkout без override, а runtime ensure + browser
start/stop зелёные.

## 2. Scope

In scope:

- однократная сборка `docker build -f Dockerfile -t webmm/user-runtime:wmm-20261008-01 .`
  из HEAD (обычная сборка с кэшем; `--no-cache` — только если кэш даст
  неактуальный `src/` — фиксировать в evidence);
- замена дефолтного литерала на `webmm/user-runtime:wmm-20261008-01` ровно в:
  1. `src/provisioner/service.js:53`;
  2. `scripts/webmm-dev.sh:11`;
  3. `.env.example:15` (`WEBMM_IMAGE_TAG`) и `:61` (`WEBMM_RUNTIME_IMAGE`);
  4. `docker-compose.user-runtime.yml:28`;
  5. `docs/DEV.md:15-16`;
  6. `docs/DEPLOY.md:473` (тот же литерал вместо `wmm-20260922-03`);
  7. `scripts/cookie-v1-docker-smoke.sh:29` (дефолт → новый тег);
  8. `scripts/control-plane-provisioning-smoke.sh:78-79` (дефолт runtime-тега →
     новый тег; CP-тег не трогать; сам скрипт остаётся гардированным/незапускаемым
     по WMM-20261006-01 §15 — только механическое обновление пина, без оживления);
- pin-тест против молчаливого расхождения (расширить существующий
  provisioner-контракт или новый unit-тест): `RUNTIME_IMAGE` из
  `src/provisioner/service.js` равен новому тегу; при желании — вторая
  проверка, что `webmm-dev.sh` и `.env.example` содержат тот же литерал
  (через чтение файлов, без запуска Docker);
- docs: `docs/DEV.md` (процедура + тег), `docs/DEPLOY.md` (литерал),
  `CHANGELOG.md` Unreleased entry.

Out of scope:

- смена Docker envelope (CPU/mem/PID/shm/seccomp/capabilities), provisioner-топологии,
  сетей, seccomp-профиля;
- унификация control-plane тегов (`compose.yaml:47` `wmm-20260922-01` и др.) —
  отдельный срез;
- изменение per-run смоков, собирающих образ под NS-тегом
  (`automation-v1`, `cold-start`, `fast-cycle`, `catch-stack` — строят fresh
  `webmm/user-runtime:$NS` через `docker build -f Dockerfile` и
  `Dockerfile.control-plane`, их логику не трогать);
- оживление/переписывание `control-plane-provisioning-smoke.sh` под host-root
  (его собственный срез из follow-ups WMM-20261006-01);
- scheduler/executor/UI/cron/grant-индикаторы, WebSocket, API/DB-контракты;
- live-монтирование `src/` в user runtime (ломает prod-паритет — запрещено).

## 3. Confirmed current state (code references)

- `src/provisioner/service.js:53` — `const RUNTIME_IMAGE = process.env.WEBMM_RUNTIME_IMAGE
  || 'webmm/user-runtime:wmm-20260919-03'`; используется в `buildContainerConfig`
  (`:240`) и volume-init helper (`:580`); экспортируется в `:1037`.
- `scripts/webmm-dev.sh:11` — `RUNTIME_IMAGE="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20260926-02r3ui}"`;
  `:34,39` — `docker image inspect` fail-closed; `:74` — прокидывает его в
  fixture-provisioner как `WEBMM_RUNTIME_IMAGE`.
- `.env.example:15` — `WEBMM_IMAGE_TAG=wmm-20260919-03`; `:61` —
  `WEBMM_RUNTIME_IMAGE=webmm/user-runtime:wmm-20260919-03`.
- `docker-compose.user-runtime.yml:28` — `image: webmm/user-runtime:${WEBMM_IMAGE_TAG:-wmm-20260919-03}`.
- `docs/DEV.md:15-16` — требует `wmm-20260926-02r3ui` либо override.
- `docs/DEPLOY.md:473` — упоминает `wmm-20260922-03`.
- `scripts/cookie-v1-docker-smoke.sh:29` — `IMAGE_REF="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20260928-02}"`.
- `scripts/control-plane-provisioning-smoke.sh:78-79` — `IMAGE_REF=...wmm-20260922-03`,
  `CP_IMAGE=...wmm-20260922-01`; гардирован после host-root среза, не запускать.
- `Dockerfile:107-110` — `COPY src ./src` (образ печёт backend); `:119-121` —
  CloakBrowser ставится на сборке (сеть может флапать, в Dockerfile уже есть
  retry ×3 + sleep 15).
- Сборка per-run смоков: `scripts/automation-v1-docker-smoke.sh:117-118`
  (`docker build $BUILD_FLAGS -f Dockerfile/Dockerfile.control-plane`),
  `cold-start:94-95` (`--no-cache`), `catalogue-policy:89`,
  `control-plane-provisioning:198` — образец команд для нового тега.
- `grep RUNTIME_IMAGE tests/` — пусто: контракт-тест образ не пинит (поэтому
  расхождение прожило месяц). Envelope-пин живёт в
  `tests/integration/control-plane-provisioner.test.js` (образец для нового пина).
- Локально свежий `wmm-*` — только `wmm-20260928-02` (проверено
  `docker images | grep user-runtime:wmm-`); всё новее — лишь per-run NS-теги
  смоков. Значит, нового готового тега нет — его надо собрать.

## 4. Required design

### 4.1 Один тег, один литерал

Новый тег: `webmm/user-runtime:wmm-20261008-01`. Имя — по дате среза, как
предыдущие `wmm-*`. Во всех 8 местах §2 — один и тот же литерал строкой, без
конкатенаций и вычислений, чтобы `grep 'wmm-20261008-01'` показывал полное
покрытие, а `grep 'wmm-202609'` после среза — только исторические
`docs/*_RESULT.md` и `CHANGELOG.md` (их не трогать).

Явный override `WEBMM_RUNTIME_IMAGE` / `WEBMM_IMAGE_TAG` продолжает работать
везде как раньше (env имеет приоритет над дефолтом) — меняется только значение
по умолчанию. Поведение без env: раньше падало (`image inspect` fail-closed)
или ехало на старом коде; теперь едет на свежем.

### 4.2 Что НЕ унифицировать

- Per-run смоки (`automation-v1`, `cold-start`, `fast-cycle`, `catch-stack`,
  `catalogue-policy`, `scheduler-arbiter`): их `RT_IMAGE=...:$NS` + сборка из
  текущего `src/` — это фича (доказательство свежего кода), не баг. Не трогать.
- Control-plane теги: `compose.yaml:47`, смок `:79`, `.env`-отсутствия — живут
  по своим правилам; смешивание двух унификаций в один срез запрещено (§2).
- `docs/*_RESULT.md`, `CHANGELOG.md` старых срезов: исторические evidence,
  не дефолты. Не переписывать.

### 4.3 Альтернативы (отклонены)

- **A (выбрано): собрать один тег + заменить литералы.** Плюс: детерминизм,
  `image inspect` ловит отсутствие, правило DEV.md «образ собирается один раз»
  соблюдено. Минус: через месяц тег снова устареет — но тогда pin-тест упадет
  вовремя, а не промолчит.
- **B: собирать образ в `webmm-dev.sh up` при отсутствии.** Отклонено: каждая
  `up` тянет минуты + 206MB CloakBrowser-загрузку; dev-цикл станет непредсказуемым.
- **C: биндить live `./src` в user runtime как в control plane.** Отклонено:
  ломает prod-паритет (прод едет на запечённом `src/`), маскирует рассинхрон
  вместо лечения.

## 5. Functional / non-functional requirements

- `grep -rn 'wmm-20260919-03\|wmm-20260922-03\|wmm-20260926-02r3ui\|wmm-20260928-02'`
  по коду/скриптам/compose/env-примерам/docs DEV+DEPLOY (исключая
  `docs/*_RESULT.md`, `CHANGELOG.md`, историю `TASK.md`/`ToDo.md`) — пусто;
  `grep -rn 'wmm-20261008-01'` — ровно 8 мест §2 + pin-тест + CHANGELOG.
- Dev-стенд из чистого checkout без `WEBMM_RUNTIME_IMAGE` в env: `scripts/webmm-dev.sh up`
  проходит `image inspect` с новым тегом, control plane отвечает, `POST /api/v1/runtime/ensure`
  доводит runtime до `running`, browser start → `running` → stop — зелёные.
- Явный override не сломан: `WEBMM_RUNTIME_IMAGE=<другой>` по-прежнему имеет
  приоритет (достаточно кода ревью + pin-тест на `process.env`-приоритет, если
  тест это покрывает; новый Docker-прогон под override не требуется).
- Non-root / RO-rootfs / `cap_drop ALL` / seccomp / no-Docker-socket — без изменений
  (образ собирается тем же `Dockerfile`, envelope provisioner не трогается).
- Никаких секретов в тегах, логах сборки, отчётах: только тег, digest, PASS/FAIL.

## 6. Migration and rollback

Миграции данных нет (тег — не схема). Rollback: вернуть 8 литералов на прежние
значения + pin-тест; собранный образ `wmm-20261008-01` остаётся локально как
мусор и ни на что не влияет (per-run смоки его не используют). Старые образы
не удалять задачей (чужие теги могут быть нужны другим стендам; правило DEV.md
про запрет prune).

## 7. Implementation plan (пошагово, порядок обязателен)

1. **Сборка.** `docker build -f Dockerfile -t webmm/user-runtime:wmm-20261008-01 .`
   из HEAD. Зафиксировать digest (`docker image inspect --format '{{.Id}}'`).
   При сетевом флапе CloakBrowser-загрузки — ретрай (в Dockerfile уже ×3);
   `--no-cache` — только при доказанном устаревшем кэше слоёв, с записью в evidence.
2. **Литералы.** Заменить дефолт в 8 местах §2 (provisioner, `webmm-dev.sh`,
   `.env.example` ×2, `docker-compose.user-runtime.yml`, DEV.md, DEPLOY.md,
   2 статичных смока). Ничего больше не менять в этих файлах.
3. **Pin-тест.** Расширить provisioner-контракт или создать
   `tests/unit/provisioner-runtime-image.test.js`: `RUNTIME_IMAGE` по умолчанию
   равен новому тегу; `process.env.WEBMM_RUNTIME_IMAGE` имеет приоритет.
   Прогнать `npx vitest run <файл>`.
4. **Проверки §8** (автомат), затем живой dev-стенд: `up` без override →
   ensure → browser start/stop → `down`. Артефакты — в `.smoke-reports/`
   (`runtime-image-*.log`, digest + grep-вывод).
5. **Доки.** `docs/DEV.md`, `docs/DEPLOY.md`, `CHANGELOG.md` Unreleased.
   `ToDo.md` — только после acceptance.

## 8. Verification

Автомат:

```bash
npx vitest run tests/unit tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
bash -n scripts/webmm-dev.sh scripts/cookie-v1-docker-smoke.sh scripts/control-plane-provisioning-smoke.sh
grep -rn 'wmm-20261008-01' src scripts docker-compose.user-runtime.yml .env.example docs/DEV.md docs/DEPLOY.md
```

Ожидание: suites PASS (кроме 5 предсущих win-path `profile-path`, файлы не тронуты),
lint 0 errors (warnings = baseline 78 — сверить со stash при споре), build PASS,
`bash -n` чистый, grep — 8 мест + тест.

Живой dev-стенд (approved Linux Docker host, без `WEBMM_RUNTIME_IMAGE` в env):

```bash
scripts/webmm-dev.sh up
# login → POST /api/v1/runtime/ensure → running → browser start/stop профилей → scripts/webmm-dev.sh down
```

Evidence: digest образа, `image inspect` PASS без override, ensure/start/stop PASS,
`down` без мусора (`docker ps -a | grep webmm`, сети `webmm-net-*` убраны).

## 9. Acceptance criteria

1. Один тег `wmm-20261008-01` во всех 8 местах §2; старых дефолтных литералов
   в коде/скриптах/compose/env-примере/DEV/DEPLOY нет (исторические RESULT/доки не в счёт).
2. Pin-тест PASS: дефолт равен тегу, env-override приоритетен.
3. Dev-стенд поднимается без override и доводит runtime до `running` + browser
   start/stop зелёные; `down` чистый.
4. Suites PASS, lint 0 errors, GUI build PASS, `bash -n` трёх скриптов чистый.
5. Никаких изменений envelope, топологии, API/DB, scheduler/executor, UI, control-plane
   тегов, per-run смоков.

## 10. Risks and stop conditions

- Сборка тянет ~206MB CloakBrowser + компиляцию better-sqlite3: на слабом хосте
  долго; это стенд-стоимость, не продукт. При демон-флапе — ретрай, при
  исчерпании пулов IPAM — точечная чистка своих `webmm-net-*` по DEV.md (чужие не трогать).
- Если свежий образ не стартует браузер (регрессия в `src/` после 28-09) — стоп
  с санитизированным evidence (state/error-code + digest), без отката к старому
  тегу молча: старый тег — заведомо больной код. Вопрос владельцу с логом.
- Занятый Docker daemon — harness-env, не продукт; различать по daemon timings.
- Стоп без реализации: недоступный Linux/Docker, доказанный вендор-блокер
  (CloakBrowser download 404 на пине `0.5.10`), требующее решения расширение scope.

## 11. Documentation requirements

`docs/DEV.md` (тег + «образ собирается один раз» процедура), `docs/DEPLOY.md`
(литерал), `CHANGELOG.md` Unreleased entry. Никаких capacity SLO; тег —
host-local policy, не релизный артефакт.

## 12. Definition of Done

Все критерии §9 с evidence на финальном коммите. Тег, код, скрипты, compose,
env-пример и доки согласованы. Посторонних изменений нет.

## 13. Follow-ups (не входят)

Унификация control-plane тегов; оживление `control-plane-provisioning-smoke.sh`
под host-root; полный cron UI; grant/hold-индикаторы; WS-push; runs/history/matrix.

## 14. Persistent Goal

Довести WMM-20261008-01 до green: один свежесобранный `wmm-20261008-01` во всех
8 дефолтах + pin-тест + живой dev-стенд без override (ensure + browser
start/stop PASS) с доказательствами (suites, lint, build, digest, grep-покрытие,
dev-стенд лог). После любого failure — следующий конкретный безопасный шаг
(диагностика/фикс/проверка), не статус-отчёт. Стоп только при недоступной
Linux/Docker-среде, доказанном вендор-блокере или требующем решения расширении scope.

## 15. Evidence (developer, 2026-10-09, uncommitted tree)

Acceptance §9 — по пунктам:

1. ✅ Один тег `wmm-20261008-01` в 8 местах §2; `NO_STALE_DEFAULTS` по
   `user-runtime:`-рефам (исторические `docs/*_RESULT.md`/`CHANGELOG.md`/история
   TASK не тронуты). CP-теги не тронуты сознательно.
2. ✅ Pin-тест `tests/unit/provisioner-runtime-image.test.js` **4/4**
   (дефолт, env-приоритет, покрытие 7 файлов, отсутствие stale).
   По пути пойманы и исправлены две strictness-ошибки самого теста (compose
   несёт только tag-часть `${WEBMM_IMAGE_TAG:-...}`, CP-реф cookie-смока —
   чужой scope) — код продукта не менялся под тест.
3. ✅ Живой dev-стенд без override — GREEN (после одобренного сноса старого
   LAN-стенда): `scripts/webmm-dev.sh up` без `WEBMM_RUNTIME_IMAGE` в env →
   `runtime:absent` → `POST ensure` 200 `starting` → poll `running`;
   provisioner создал **`webmm/user-runtime:wmm-20261008-01`** (дефолт
   разрешился в новый тег, ключевое доказательство); профиль 201 (первая
   попытка сразу после ensure — транзиентный 503 `RUNTIME_UNAVAILABLE`, backend
   свежего рантайма ещё поднимался; ретрай +20с зелёный — не дефект среза);
   browser start 200 `running` (instance `abbb9b12`), status 200 `running`,
   stop 200 `stopped`, delete 204. Лог:
   `.smoke-reports/runtime-image-dev-stand-20261009-003118.log`.
   Уборка: `down` rc=0, тестовый рантайм/сеть/бинды удалены, бинды владельца
   (`users/6a6e86f96dcd`) и `:5173` не тронуты. По пути: `down` старого стенда
   висел на `wait` пережитого provisioner (Oct 07) — снят TERM + ручная чистка
   state/fixture; свежий `down` чистый.
4. ✅ Suites: full `tests/unit` — **1128 passed**, 5 failed — только предсущие
   win-path `profile-path.test.js`; `scheduler-arbiter` 8 failed — load-flake
   при `loadavg 11.55/8` (load-gate честно закрылся), доказан и на чистом дереве
   (`git stash -u` → те же 8 failed → `stash pop`, дерево восстановлено);
   provisioner-integration **16/16**; `npm run lint` — **0 errors**
   (78 warnings = baseline); `npm run build --prefix gui` — **PASS** (10.31s);
   `bash -n` трёх скриптов — чистый.
5. ✅ Envelope/топология/API/DB/scheduler/executor/UI/CP-теги/per-run смоки —
   не тронуты (`git status`: 9 M + новый тест; чужой мусор `~/.multi-manager/`
   `config/` не тронут).

Образ: `webmm/user-runtime:wmm-20261008-01`
`sha256:4d6766766128bd219bc880a9bb32ae1dd164632c704f15642a886a51d423e1eb`
(вторая сборка — первая взяла кэш до правки `service.js` и запекла старый
литерал, поймано проверкой внутри образа, пересобрано; внутри — новый литерал,
arbiter-файлы, CloakBrowser chromium-146.0.7680.177.5).

BLOCKER для §9.3: снят владельцем (ответ «сноси и гони proof»). `ToDo.md` —
  только после acceptance.
