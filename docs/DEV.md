# Быстрый Docker development workflow

Этот workflow предназначен только для локальной разработки на Linux host с
Docker. Production compose остаётся self-contained и не монтирует исходный
код.

## Предпосылки

- Docker Engine и Compose v2 доступны текущему пользователю;
- для `up` wrapper сам создаёт disposable provisioner fixture в `/tmp` с
  одноразовыми секретами и current GID; его socket монтируется в существующий
  `/run/webmm/provisioner.sock` contract контейнера. Host service, изменение
  host `/run/webmm` и operator secrets не нужны;
- локальный immutable runtime image доступен как
  `webmm/user-runtime:wmm-20260926-02r3ui` либо задан через
  `WEBMM_RUNTIME_IMAGE`.

## Быстрый цикл

```bash
scripts/webmm-dev.sh up
npm --prefix gui run dev
```
Vite слушает только `http://127.0.0.1:5173` и проксирует same-origin `/api`
HTTP и WebSocket Upgrade на loopback control plane. По умолчанию target:
`http://127.0.0.1:3101`. При необходимости локального другого порта задайте
не секретную `WEBMM_DEV_CONTROL_PLANE_URL` только с HTTP loopback URL.
Внешние, credentialed или malformed targets игнорируются.

`webmm-dev.sh up` заменяет только exact-labelled `webmm-control-plane`:
включает Node `--watch` и read-only mounts `src` и entry script. Сохранение
Vue-файла обрабатывает HMR, изменение `src/control-plane/**` перезапускает
только Node-процесс в control-plane. Никакой user runtime, volume, сеть или
глобальный Docker resource не удаляется.

Для наблюдения используйте `scripts/webmm-dev.sh logs` или
`scripts/webmm-dev.sh status`. `scripts/webmm-dev.sh down` удаляет только
control-plane container и никогда не использует `-v` или prune.

## Просмотр dev-стенда с другой машины в LAN/DMZ

Штатно Vite слушает только `http://127.0.0.1:5173`, control plane — только
host-loopback `127.0.0.1:3101`. Для просмотра с другой машины в доверенной
сети слушайте все интерфейсы явно (код в прод не менять):

```bash
# Терминал 1: control plane как обычно (fixture + read-only mounts)
scripts/webmm-dev.sh up

# Терминал 2: Vite наружу в LAN (proxy-target остаётся loopback control plane)
npm --prefix gui run dev -- --host 0.0.0.0 --port 5173
# Открыть со второй машины: http://<lan-ip-хоста>:5173/
```

Полный LAN dev-режим (включая noVNC-стрим) поддерживается через
переменные `compose.dev.yaml` — обе со значением по умолчанию:

- `WEBMM_CP_PUBLIC_ORIGIN` (default `http://127.0.0.1:5173`) — должен
  **побайтово совпадать** с origin в браузере второй машины, иначе gateway
  закрывает WebSocket-апгрейд до auth/ticket (`1008`, без логов кроме
  `Stream gateway upgrade rejected` со stage). Для LAN:
  `WEBMM_CP_PUBLIC_ORIGIN=http://<lan-ip>:5173` (или `https://…`, см. ниже).
- `WEBMM_CP_LAN_ADDR` (default `10.0.0.13`) — LAN-IP для dev-публикации
  `:3101` рядом с loopback-портом из `compose.yaml`. Firewall (UFW)
  остаётся бэкстопом доступа.

noVNC-стрим по LAN требует **secure context** (`window.isSecureContext`):
только `https:` или loopback. Без этого RFB падает до сокета
(`noVNC requires a secure context (TLS). Expect crashes!`). Для dev-стенда
есть самоподписанный TLS: положите `dev-cert.pem` + `dev-key.pem` с SAN
LAN-IP в `gui/.dev-cert/` (gitignored) — Vite сам включит `https`
(`WEBMM_DEV_HTTPS=false` отключает), а origin ставьте
`https://<lan-ip>:5173`. В браузере один раз принять предупреждение серта.
Production всегда идёт через TLS-terminating reverse proxy из
[DEPLOY.md](DEPLOY.md).

Ограничения (честно, по коду):

- `gui/vite.config.js` (`resolveControlPlaneTarget`) принимает в
  `WEBMM_DEV_CONTROL_PLANE_URL` только HTTP-loopback target; внешний/
  credentialed/malformed target молча откатывается на
  `http://127.0.0.1:3101`. Поэтому Vite остаётся на хосте, наружу торчит
  только сам Vite-порт.
- Gateway (`src/control-plane/stream-gateway.js`) принимает `https:` на
  любой host всегда; `http:` — только loopback, плюс в dev-режиме
  (`WEBMM_CP_DEV_MODE=true`) RFC1918-локалку. Production без devMode —
  только `https:`.
- Сессионная cookie в dev-режиме без флага `Secure` (иначе логин по
  plain-HTTP не липнет: браузер выкидывает `Secure`-cookie); в production
  всегда `Secure`.
- Firewall: открыть только `5173/tcp` (и `3101/tcp`, только если обращаетесь
  к API напрямую, а не через Vite-proxy). По окончании — `scripts/webmm-dev.sh down`.

Диагностика стрима: таблица симптомов — в
[TROUBLESHOOTING.md](TROUBLESHOOTING.md). Коротко: страница стрима пишет в
консоль однострочники `[Stream] attempt=… ticketAge=… secure=…` (+ исход
`connected`/`disconnected`/`failed`), сервер — `Stream viewer bridged`
и `Stream gateway upgrade rejected` со stage гейта.

## Возврат в Production

```bash
scripts/webmm-dev.sh production
```

Команда запускает только `compose.yaml`; в resulting container отсутствуют
host source mounts и watch command. Production требует собственный exact
HTTPS `WEBMM_CP_PUBLIC_ORIGIN`, как описано в [DEPLOY.md](DEPLOY.md).
Для production по-прежнему нужны локальные operator `WEBMM_PROVISIONER_TOKEN`,
`WEBMM_RUNTIME_AUTH_KEY` и host-side provisioner socket; они не попадают в
fixture, Git или логи.

## Когда Пересобирать

| Изменение | Действие |
|---|---|
| Vue GUI или control-plane JavaScript | dev workflow, image не пересобирать на каждое сохранение |
| Dockerfile, package/lock dependency, provisioner, runtime/browser chain, seccomp, image/container/network contract | пересобрать затронутый image |
| Перед `READY_FOR_REVIEW` | чистый production build, все task checks и target Linux Docker smoke без dev override |

При IP-pool или resource conflict зафиксируйте точный scoped blocker. Не
используйте `docker system prune`, `docker network prune` и не удаляйте
неизвестные `webmm-*` containers, networks или volumes.

## Мусор Smoke-прогонов (IPAM)

Каждый smoke создаёт per-user bridge `webmm-net-<suffix>` через provisioner.
`provisioner.removeRuntime` сети чистит, но trap'ы смоков делают сырой
`docker rm` — теперь cleanup каждого харнеса удаляет и сеть своего рантайма
(см. `cleanup()` в `scripts/*-smoke.sh`). Если смок убит до trap
(`kill -9`, обрыв сессии), сети остаются и демон со временем отвечает
`all predefined address pools have been fully subnetted`. Проверка и
точечная чистка только своих debris-сетей (чужие не трогать):

```bash
docker network ls --format '{{.Name}}' | grep -E '^webmm-'
# удалить только те, чьи рантаймы уже мертвы/удалены:
docker network rm webmm-net-<suffix>
```

## Правила долгих работ (обязательно)

1. **Образ собирается один раз.** Пересборка (`docker build`, тем более
   `--no-cache`) — только если менялся Dockerfile, зависимости или код
   внутри образа. Во всех остальных случаях — существующий образ +
   пересоздание контейнеров. `--no-cache` — только финальный гейт приёмки;
   промежуточные прогоны — `WEBMM_SMOKE_FRESH=0`.
2. **Один живой стенд за раз.** Параллельные стенды дерутся за синглтон
   `webmm-control-plane`, IPAM-пулы и путают следы. Новый стенд — только
   после сноса прошлого (контейнеры, его сети и volume).
3. **Фоновые прогоны — с координатами.** PID, лог и NS прогона фиксируются
   сразу при запуске; проверка — по `SMOKE RESULT` в отчёте, а не по
   assumed state. Убитый до trap прогон оставляет мусор — см. раздел IPAM.
4. **Мусор за собой.** Cleanup каждого харнеса удаляет свои контейнеры,
   volume и per-user сети. Ручные `docker exec`-пробы не должны оставлять
   процессов (осиротевшие Xvfb держат дисплеи).
