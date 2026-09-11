# GUI — Vue SPA (Vite)

## Текущее состояние

`gui/` теперь содержит самостоятельное Vue SPA на Vite, отделённое от
Electron. Код доступен через браузер — не требует desktop runtime.

## Разработка

```bash
cd gui
npm install
npm run dev      # Vite dev server (hot reload)
npm run build    # Production build → gui/dist
npm run preview  # Preview production build локально
```

## Что не входит в продукт

- Electron main process, preload, IPC
- electron-builder packaging (NSIS, portable, DMG, AppImage)
- native keyboard hooks, tray, PTY terminal
- Любые desktop-specific зависимости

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
