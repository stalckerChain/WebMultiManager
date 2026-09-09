# GUI — переход к Web UI

## Текущее состояние

`gui/` сейчас содержит унаследованный Electron + Vue код desktop
MultiManager. Этот код является материалом для выборочного
переиспользования, а не готовым Web UI MultiManager Server.

## Что не входит в продукт

- Electron main process, preload, IPC
- Electron dev/build команды (`npm run dev`, `npm run build` в gui/)
- electron-builder packaging (NSIS, portable, DMG, AppImage)
- native keyboard hooks, tray, PTY terminal

Старые команды запуска и сборки **не являются server quick start**.

## Потенциальное переиспользование

После аудита может быть переиспользован browser-compatible Vue renderer:

- stores (Pinia)
- components (если не зависят от Electron)
- utilities
- i18n infrastructure

Electron-specific IPC заменяется обычным HTTP/WebSocket client layer.

## Целевое состояние

MultiManager Server использует web-интерфейс (Vue SPA), отделённый от
Electron. Подробнее в [TS.md](../TS.md).

## Legacy documentation

Старый GUI README сохранён в
[legacy gui README](../docs/legacy/desktop/gui/README.md).
