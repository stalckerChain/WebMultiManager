# Развёртывание MultiManager Server

## Статус

Поддерживаемой production server deployment procedure пока нет. Данный
документ описывает целевое состояние.

## Целевая платформа

- Linux-only server
- Single-tenant installation (MVP)

## Подтверждённый spike

Phase 0 подтвердил работоспособность цепочки Docker + Xvfb +
CloakBrowser + noVNC + CDP в доверенной среде разработки.
Подробнее в [history/phase0/README.md](history/phase0/README.md).

Spike-конфигурация с открытыми VNC/CDP портами, root-процессами,
wildcard origins и отсутствием TLS/auth не является допустимой
production-конфигурацией.

## Целевая deployment boundary

- Один Linux server/worker deployment и SQLite
- Каждый browser instance имеет отдельный X display, CDP endpoint,
  VNC/stream target и process group
- Persistent data (`/data`, `/logs`) переживает recreation disposable
  runtime
- `/config` — read-only deployment configuration
- `/automation` — read-only automation projects
- CDP/VNC не публикуются наружу

## Требования production deployment

- Reverse proxy с TLS termination
- Authentication для noVNC/stream endpoint
- Non-root runtime для browser и automation processes
- Resource limits (memory, CPU, disk)
- CDP доступен только внутренней сети/runtime
- Закрытый VNC port
- Backup SQLite и persistent configuration
- Graceful shutdown: блокировка новых starts → остановка managed instances → Promise.allSettled → очистка → DB close → exit
- Secret storage: ключи шифрования вне БД и backup

## LocalXvfbRuntime (production browser runtime, Linux-only)

Задача `WMM-20260919-01`. Production composition по умолчанию использует
`LocalXvfbRuntime`: один `start` создаёт изолированную цепочку
`Xvfb (private display) -> CloakBrowser headful (тот же DISPLAY, private
loopback CDP) -> x11vnc (только 127.0.0.1) -> websockify (только
127.0.0.1:WS -> 127.0.0.1:VNC)`. `running` означает готовность всех четырёх
компонентов. CDP/VNC/websockify endpoints являются внутренними:
публичного CDP/VNC/noVNC endpoint, stream gateway и UI viewer в задаче нет,
наружу они не публикуются.

### Предпосылки

- Linux, исполняемые `Xvfb`, `x11vnc`, `websockify` и CloakBrowser
  (`~/.cloakbrowser/chromium-*/chrome`, резолвится lifecycle service);
- непересекающиеся private диапазоны display и TCP-портов (см. ниже).

### Конфигурация (только server deployment config, не UI)

| Переменная | Назначение | Default |
|---|---|---|
| `MM_XVFB_BIN` | путь/имя Xvfb | `Xvfb` |
| `MM_X11VNC_BIN` | путь/имя x11vnc | `x11vnc` |
| `MM_WEBSOCKIFY_BIN` | путь/имя websockify | `websockify` |
| `MM_XVFB_DISPLAY_MIN` / `MM_XVFB_DISPLAY_MAX` | включительный диапазон display | `99` / `199` |
| `MM_RUNTIME_PORT_MIN` / `MM_RUNTIME_PORT_MAX` | включительный private TCP-диапазон (CDP/VNC/WS, 3 порта на instance) | `13000` / `13999` |
| `MM_XVFB_SCREEN` | screen spec строго `WIDTHxHEIGHTxDEPTH` | `1280x800x24` |
| `MM_RUNTIME_START_TIMEOUT_MS` | бюджет readiness | `30000` |
| `MM_RUNTIME_STOP_TIMEOUT_MS` | бюджет stop | `15000` |
| `MM_RUNTIME_CHAIN_ATTEMPTS` | попыток полной цепочки при внешнем resource race (`1..10`) | `3` |

Child-процессы получают строгий allowlist окружения (`PATH`, `HOME`,
`LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `XDG_RUNTIME_DIR` — только непустые) плюс
приватный `DISPLAY` только для CloakBrowser и x11vnc. Никакие серверные
секреты (`API_TOKEN`, `MM_*`, `AWS_*`, `DATABASE_URL`, прокси, `*_TOKEN` /
`*_SECRET` / `*_PASSWORD` / `*_KEY` / `*_COOKIE`) детям не наследуются.
При пост-аллокационном конфликте display/port (`EADDRINUSE` и эквиваленты)
цепочка перезапускается целиком с новым кортежем ресурсов в пределах
`MM_RUNTIME_CHAIN_ATTEMPTS`; generic-ошибки не повторяются.

Preflight до резервации проверяет платформу (только Linux, иначе
`RUNTIME_UNSUPPORTED_PLATFORM` → HTTP `503`), конфигурацию, исполняемость
бинарей и ёмкость диапазонов. Неуспех не создаёт процессов и резерваций.
На не-Linux production `start()` завершается до spawn без silent fallback
к временному `CurrentProcessBrowserRuntime` (он остаётся только для
совместимости и legacy-тестов).

## Что будет добавлено реализацией

Данные артефакты создаются отдельными задачами:

- Dockerfile / docker-compose.yml
- `.env.example`
- Health checks
- Backup/restore procedures
- Deployment scripts
- Monitoring и alerting

## Текущее состояние проекта

В рамках задачи `WMM-20260910-01` удалены legacy native hooks подсистема
(`src/os-input/native-hooks/**`). Сборка `build:native` больше не требуется
для текущего кода.

Electron полностью удалён из проекта. Production deployment не реализован.

Старый desktop deployment сохранён в
[legacy DEPLOY](legacy/desktop/docs/DEPLOY.md). Он включает
NSIS installer, portable, DMG, AppImage и native hooks build — эти
артефакты не являются частью MultiManager Server.

## Развёртывание Web SPA

Собранный Web UI (`gui/dist`) — это статический SPA (HTML/JS/CSS),
который раздаётся через reverse proxy или любой static file server.

### Вариант 1: Reverse proxy (Nginx/Caddy)

```nginx
server {
    listen 443 ssl;
    server_name mm.example.com;

    root /opt/multimanager/gui/dist;
    index index.html;

    # SPA fallback — все неизвестные пути → index.html
    location / {
        try_files $uri $uri/ /index.html;
    }

    # API проксируется на backend
    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }

    # WebSocket
    location /ws {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

### Вариант 2: Static server (serve, http-server)

```bash
cd gui
npm run build
npx serve -s dist -l 3001
```

### Вариант 3: Docker

```dockerfile
FROM nginx:alpine
COPY gui/dist /usr/share/nginx/html
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
```

### Требования

- SPA fallback (`index.html` для всех путей)
- API и WebSocket проксируются на backend (тот же origin)
- TLS termination на reverse proxy
- Gzip/Brotli для статики
- Cache headers для хэшированных assets (`assets/*.js`, `assets/*.css`)
