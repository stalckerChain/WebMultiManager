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
