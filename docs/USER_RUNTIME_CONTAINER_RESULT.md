# User Runtime Container Result

| Field | Value |
|---|---|
| Task ID | WMM-20260919-03 |
| Revision | 1 |
| TASK SHA | `5a91ef059a5e276e7b6e73b6590420f59ade7f6f` |
| Branch | `main` |
| Base commit | `5a91ef0` (кодовая база включает проверенный `18e5b28`) |
| Environment | Linux localai 7.1.9-arch1-2 x86_64 / Node v26.8.1 / npm 11.19.0 / Docker 29.7.2 / Compose 5.5.0 |
| Base image | `node:22.21.0-bookworm-slim` |
| CloakBrowser | launcher `cloakbrowser@0.5.10` → Stealth Chromium `146.0.7680.177.5` (скачан при сборке image, проверено) |
| Seccomp profile | `seccomp/webmm-user-runtime-v2.json`, SHA-256 `714509dc48bd55cdae9999d0e93cd4d0fbf3c228d1b29a3013ca8977ed3c5d0a` |
| Smoke | `19/19 PASS` на финальном result SHA (`.smoke-reports/smoke-20260920-000516-*.log`) |
| Result status | `READY_FOR_REVIEW` |
| Result SHA | `244f5e58f39f08ee24235f51ce151642c685f1f6` (`feat(runtime): user runtime container image vertical slice (WMM-20260919-03)`; push в `origin/main` отклонён доступом — коммит только локально, см. §7) |

## 1. Цель и граница

Воспроизводимый Docker image одного disposable user runtime container
(WebMM backend + SQLite в `/data`, executor/scheduler, `LocalXvfbRuntime`
с цепочкой Xvfb → CloakBrowser → x11vnc → websockify) и Linux Docker
smoke-harness на одного пользователя. Семантика `LocalXvfbRuntime`
из `18e5b28` (strict child-env allowlist, scoped cleanup, retry
конфликтов, private loopback CDP/VNC/websockify) не переписывалась.
Запреты решения (option C): `--no-sandbox`,
`--disable-namespace-sandbox`, `--disable-setuid-sandbox`,
`seccomp=unconfined` — отсутствуют во всём репозитории, knob/fallback
для их включения не добавлялся. Control plane, provisioning, stream
gateway/UI viewer, auth/TLS, remote workers, Kubernetes, billing,
container-per-browser — вне задачи.

## 2. Изменения

### `Dockerfile` (новый)

- Multi-stage: `deps` (root, ставит production-зависимости из lock-файла
  через `npm ci --omit=dev`; build-инструменты `python3/make/g++` только
  здесь — в final image компиляторов нет) → `final`.
- Pinned `node:22.21.0-bookworm-slim`. Node 22 обязателен, а не вкусовщина:
  `better-sqlite3@13` (lock, не менялся) объявляет `engines: node>=22`,
  а его prebuilt binding на Node 20 падает с segfault при первом
  `new Database()` (воспроизведено: `require` — ok, `:memory:` — SIGSEGV;
  тот же модуль на Node 22 — ok). Репо-`engines` (`>=20`) соблюдены.
- OS-пакеты final: `xvfb`, `x11vnc`, `websockify`, `python3`,
  `ca-certificates`, `procps` (`ps` обязателен production-зависимости
  `tree-kill` для scoped сигналов — без него первый же сигнал роняет
  сервер с `spawn ps ENOENT`, проверено, exit 1) и библиотеки headful
  Chromium (на bookworm ALSA — `libasound2`, не `libasound2t64`; проверено
  перебором установки).
- Non-root `multimanager` UID/GID `10001`, без sudo; `USER multimanager`,
  `EXPOSE 3000` только для backend API.
- CloakBrowser ставится при сборке (`npx -y cloakbrowser@0.5.10 install`
  от `multimanager`, bounded retry 3 попытки против сетевых флэпов —
  один такой флэп пойман smoke) в HOME-совместимый `~/.cloakbrowser`,
  исполняемость проверяется на сборке; неизменённый lifecycle resolver
  его находит.
- `ENV HOME=/home/multimanager`, `MULTIMANAGER_DATA_DIR=/data`, `PORT=3000`,
  `NODE_ENV=production`. Секретов в image нет.

### `.dockerignore` (новый)

`.git`, `node_modules`, DB (`*.db*`), profiles/data, logs, `.env*`,
секреты и локальный мусор, test/build/release артефакты, compose-файлы,
host-кэш CloakBrowser.

### `scripts/container-entrypoint.sh` (новый, executable)

`set -eu`, без `eval` и фоновой оркестрации: отказ от UID 0; проверка
`MM_XVFB_BIN`/`MM_X11VNC_BIN`/`MM_WEBSOCKIFY_BIN`; поиск CloakBrowser тем
же HOME-совместимым способом, что lifecycle resolver (старший
`chromium-*/chrome`, executable); writability-проверки только разрешённых
`/data`, `/logs`, `/tmp` (+ `/tmp/.X11-unix`, `XDG_RUNTIME_DIR` под `/tmp`);
presence-проверки `/config`, `/automation`; затем
`exec node /app/src/index.js "$@"`. Без секретов в выводе.

### `src/bootstrap.js` (минимальное deployment-дополнение)

Listen host вынесен в `deps.host ?? MM_LISTEN_HOST ?? '127.0.0.1'`.
Дефолт host-запуска не изменился; контейнер ставит `MM_LISTEN_HOST=0.0.0.0`,
потому что опубликованный host-loopback порт DNAT'ится на eth0 контейнера,
который `127.0.0.1`-listener отбрасывает (доказано: reset/refused до
правки, штатная работа после). CDP/VNC/websockify-биндинги не тронуты
(владеет `LocalXvfbRuntime`, всегда `127.0.0.1`). Unit-покрытие без
регрессий (86/86, инжектированный `listenServer` не затронут).

### `docker-compose.user-runtime.yml` (новый)

Ровно один `user-runtime` из root Dockerfile: API только
`127.0.0.1:${WEBMM_HOST_PORT}:3000`; runtime/CDP/VNC/X11 не публикуются
и не `EXPOSE`'ятся; отдельные named volumes `/data`, `/logs` (+labels
`webmm.*`); `./config:/config:ro`, `./automation:/automation:ro`;
read-only root + tmpfs `/tmp`, `~/.cache`, `~/.config` (доказано бисекцией:
без writable `~/.config` Chrome умирает с SIGTRAP даже headless
`--no-sandbox`); `shm_size 256m` (64M Docker default — известный источник
renderer-крашей); limits CPU `2.0` / memory `4g` / PIDs `256`
(smoke-размеры, не density); `cap_drop: ALL`, `no-new-privileges:true`,
`init: true`, `stop_grace_period 60s`; `security_opt` с versioned custom
seccomp v2 (см. §3); без host сети/привилегий/Docker socket; bounded
healthcheck существующего `/health` (за auth по тестируемому контракту
401 — check переиспользует уже имеющийся `API_TOKEN` окружения, нового
auth/gateway-кода нет).

### `seccomp/` (новое, option C)

- `docker-default.json` — pinned reference (moby `8acb5b54…`, SHA
  `536529b6…ca98`), не правится;
- `webmm-user-runtime-v1.json` (SHA `128c33…e36`) — superseded первая
  попытка (только userns-gates), сохранена как audit trail, никуда не
  подключена;
- `webmm-user-runtime-v2.json` (SHA `714509dc…01f3`) — production профиль:
  default + 6 вставленных блоков (см. §3);
- `README.md` — derivation, пины, SHAs, evidence, границы.

### `.env.example` (новый), `config/README.md`, `automation/README.md` + `VERSION` (новые)

Имена и safe defaults без секретов; в `./config` и `./automation` только
безопасные примеры/readme.

### `scripts/user-runtime-docker-smoke.sh` (новый, executable)

Без Linux/Docker/Compose v2/curl/node — `BLOCKED(3)` без side effects.
На чистом checkout: prerequisites → уникальный проект + tmpfs workdir +
disposable токен (вне Git, не печатается) → build без кэша (image ID
фиксируется) → `up -d` → доказательство применённого seccomp v2 по
инспекту (маркеры + отсутствие `unconfined`) → bounded wait health
(inspect `healthy` ИЛИ прямой auth-проб) → auth `/health` → disposable
profile → реальный `start` → ожидание `running` только по public DTO +
скан ответа на утечки + whitelist ключей статуса → внутриконтейнерный
trusted seam (`/proc` + loopback, пайпом через stdin — `docker cp`
несовместим с read-only rootfs; печатает только булеаны/счётчики;
websockify матчится как python-скрипт, observer исключает сам себя) →
доказательство `docker port` (только backend API) → реальный stop →
`stopped` + null instance → скан отсутствия stale процессов → маркер
persistence через штатный путь (notes профиля) → `down` → `up -d` без
`-v` → доказательство `/data` → `touch /automation` обязан упасть +
каталог нетронут → sanitized report (`.smoke-reports/`, переживает trap)
→ scoped `down -v` только своего проекта в trap. Никаких prune/global
`down -v`/удалений чужих путей.

### `.gitignore`

Добавлен `.smoke-reports/` (локальные sanitized отчёты smoke вне Git).

## 3. Seccomp v2: минимальный diff и evidence

Дефолт Docker запрещает непривилегированным процессам `unshare`/`setns`/
`clone3` и `clone` с namespace-флагами, а `chroot` — без `CAP_SYS_CHROOT`
(наш runtime: non-root + `cap_drop: ALL`). Пошаговые доказательства
(throwaway-контейнеры, тот же image, strace):

1. `unshare -U`: хост ok, дефолтный контейнер `EPERM`, `unconfined` ok.
2. Песочный Chrome под дефолтом: `FATAL: ... No usable sandbox!`
3. v1 (NEWUSER-gates) починил userns (`unshare(CLONE_NEWUSER) = 0`),
   дальше: `chroot("/proc/self/fdinfo/") = -1 EPERM` — это upstream
   `ChrootToSafeEmptyDir` (`sandbox/linux/services/credentials.cc`,
   Chromium 146), обязательный filesystem-примитив песочницы; по пути
   не фильтруется (указатель), для процесса без caps эскалации не даёт.
4. После `chroot`: ровно один отказ —
   `clone(flags=CLONE_NEWPID|SIGCHLD) = -1 EPERM` (зигота форкает детей
   в PID namespace; `Zygote could not fork` без него). `clone3`-отказы в
   трейсе — `ENOSYS` (`errnoRet: 38` дефолта), glibc fallback работает.

Итого v2 = default + 6 блоков: `unshare`/`clone`×2 с gate
`(flags & CLONE_NEWUSER) == CLONE_NEWUSER`; `chroot` при отсутствии
`CAP_SYS_CHROOT`; `clone`×2 с gate `(flags & CLONE_NEWPID) ==
CLONE_NEWPID` (обе arch-вариантности как в дефолте). Вне профиля
намеренно: `clone3` (нефильтруем, не нужен), `setns`, `pivot_root`,
`mount`, `bpf`. Привилегированные пути и дефолтный `ERRNO` не тронуты.

## 4. Проверки §6 (фактические, финальный worktree)

```
node --version                       # v26.8.1
npm --version                        # 11.19.0
npm ci --no-audit --no-fund          # exit 0
npm test -- 7 файлов (runtime группа) # 7 passed, 86 passed
npm test -- 7 файлов (exec/api группа) # 7 passed, 114 passed, 6 skipped
npm --prefix gui ci --no-audit --no-fund # exit 0
npm --prefix gui run build           # exit 0
npm run lint                         # 0 errors, 73 warnings (baseline)
npm run typecheck                    # TS18003 (baseline, без входов)
node --check src/index.js            # OK
CommonJS parse                       # OK
docker compose config --quiet        # OK (с одноразовым check-токеном env)
git diff --check                     # clean
```

Регрессий runtime нет (86/86 и 114/6 совпадают с baseline `18e5b28`).

## 5. Smoke §5 (фактический, эта машина): 19/19 PASS

```
SMOKE RESULT: PASS (19 passes)
image build (no cache): PASS, image ID зафиксирован
seccomp v2 markers + no unconfined: PASS
health (bounded wait + auth /health): PASS
disposable profile: PASS
browser start -> running (public DTO, whitelist, no-leak scan): PASS
in-container proof: xvfb/chrome/x11vnc/websockify по 1, loopback_only,
  sandbox_intact (без --no-sandbox/--disable-namespace-sandbox/
  --disable-setuid-sandbox/--disable-seccomp-filter-sandbox),
  vnc_localhost, ws_loopback, cdp_ready: PASS
published ports (только 3000/tcp): PASS
real stop -> stopped + null instance + zero stale: PASS
/data persistence через recreate: PASS
/automation read-only + каталог нетронут: PASS
scoped teardown: PASS
```

По пути пойманы и исправлены в scope: segfault `better-sqlite3` на Node 20
(→ pinned Node 22), `spawn ps ENOENT` без `procps`, `127.0.0.1`-bind против
DNAT (→ `MM_LISTEN_HOST`), writable `~/.config` для read-only root,
транзиентный флэп скачивания CloakBrowser (→ bounded retry сборки).

## 6. Acceptance criteria

| AC | Статус | Доказательство |
|---|---|---|
| AC-01 | done | Pinned `node:22.21.0-bookworm-slim` + `cloakbrowser@0.5.10`→Chromium `146.0.7680.177.5`; backend и browser chain от `multimanager` 10001; build без кэша зелёный |
| AC-02 | done | `/data`, `/logs` отдельными volumes; `/config:ro`, `/automation:ro`; явные tmpfs; user-isolation через named volumes |
| AC-03 | done | Один `user-runtime`, loopback-only API, read-only root, CPU/mem/PID/shm limits, healthcheck, seccomp v2, без socket/привилегий/cap'ов; labels `webmm.*` |
| AC-04 | done | CDP/VNC/websockify/X11 приватны внутри runtime (loopback-only + `docker port` только API); viewer/gateway не добавлялись |
| AC-05 | done | `LocalXvfbRuntime` нетронут (unit 86/86); locks/data не удаляются; sandbox флаги отсутствуют (проверено по cmdline); graceful shutdown штатный |
| AC-06 | done | Smoke доказал: запись в `/automation` невозможна, каталог нетронут |
| AC-07 | done | §6 выше: unit/regression/build/config зелёные кроме baseline; runtime-покрытие без регрессий |
| AC-08 | done | Real final-SHA Linux Docker smoke 19/19: build, health, API, browser start/stop с песочницей, no orphans, `/data` persistence, `/automation` RO, scoped teardown |
| AC-09 | done | Docs описывают one-user image/harness, не control plane; SHAs/counts/env точные; `git diff --check` clean; секретов/артефактов нет |

## 7. Handoff

- Task/revision: `WMM-20260919-03` / 1;
  TASK SHA: `5a91ef059a5e276e7b6e73b6590420f59ade7f6f`;
  result SHA: `244f5e58f39f08ee24235f51ce151642c685f1f6` (20 файлов, +4129/−6;
  чужой пустой `config/config.json` и `cookies.txt`, `~/` не коммитились
  и не трогались).
- Docker/Compose/Linux: `29.7.2` / `5.5.0` / `localai 7.1.9-arch1-2`;
  финальный smoke-отчёт (sanitized, 19/19 на result SHA): в `.smoke-reports/`,
  точное имя файла — в handoff-репорте.
- PIDs: измерено ~110 kernel tasks на chain steady-state (~229/256 при двух
  chain'ах — старт третьего падал); лимит harness `1024` (см. DEPLOY).
  В ходе отладки пойманы два транзиентных отказа старта под нагрузкой
  back-to-back прогонов (пустой ответ / `BAD_GATEWAY`); ручной репро на том
  же image и повторные полные прогоны — зелёные. Smoke держит single-shot
  (без ретраев), для диагностики есть `api_long` + `forensics()`.
- Seccomp: default SHA `536529b6…ca98`, v1 `128c33…e36` (superseded),
  v2 `714509dc…01f3`; минимальный diff — 6 блоков (§3).
- `CHANGELOG.md` обновлён (acceptance достигнут).
- Rollback: `git revert 244f5e5` (после push — по согласованию);
  образы/ресурсы smoke удалены scoped teardown.
- Git: коммит создан локально по разрешению TASK
  («commit/push только этой задачи в `origin/main`»);
  **push отклонён**: `Please make sure you have the correct access rights
  and the repository exists` — требуется действие владельца доступа.
  До push результат существует только локально как `244f5e5`.
- Статус: **READY_FOR_REVIEW** — AC-01…AC-09 закрыты.
