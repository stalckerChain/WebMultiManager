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
- Graceful shutdown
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

Остальные native dependencies (`better-sqlite3`, `electron`) сохраняются
до следующей задачи по удалению Electron и desktop packaging. Production
deployment не реализован.

Старый desktop deployment сохранён в
[legacy DEPLOY](legacy/desktop/docs/DEPLOY.md). Он включает
NSIS installer, portable, DMG, AppImage и native hooks build — эти
артефакты не являются частью MultiManager Server.
