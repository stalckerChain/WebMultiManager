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
