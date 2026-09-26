# Быстрый Docker development workflow

Этот workflow предназначен только для локальной разработки на Linux host с
Docker. Production compose остаётся self-contained и не монтирует исходный
код.

## Предпосылки

- Docker Engine и Compose v2 доступны текущему пользователю;
- запущен host-side `webmm-provisioner`, а `/run/webmm/provisioner.sock`
  доступен control-plane socket group;
- локально экспортированы operator-переменные `WEBMM_PROVISIONER_TOKEN` и
  `WEBMM_RUNTIME_AUTH_KEY`; не записывайте их в Git, терминальный лог,
  task report или документацию;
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

## Когда Пересобирать

| Изменение | Действие |
|---|---|
| Vue GUI или control-plane JavaScript | dev workflow, image не пересобирать на каждое сохранение |
| Dockerfile, package/lock dependency, provisioner, runtime/browser chain, seccomp, image/container/network contract | пересобрать затронутый image |
| Перед `READY_FOR_REVIEW` | чистый production build, все task checks и target Linux Docker smoke без dev override |

При IP-pool или resource conflict зафиксируйте точный scoped blocker. Не
используйте `docker system prune`, `docker network prune` и не удаляйте
неизвестные `webmm-*` containers, networks или volumes.
