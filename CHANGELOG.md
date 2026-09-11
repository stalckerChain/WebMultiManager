# Changelog — MultiManager Server

Все существенные изменения нового проекта документируются в этом файле.
История desktop MultiManager сохранена в
[legacy changelog](docs/legacy/desktop/CHANGELOG.md).

## Unreleased

### Removed

- `src/multi-control/**`, `src/os-input/**`, `src/api/multi-control.js`, `src/api/window-arranger.js`
- `gui/src/main/keyboard-hooks.js`, `gui/src/main/keyboard-hooks-payload.js`
- `gui/src/renderer/views/WindowArranger.vue`, `gui/src/renderer/stores/sync.js`
- All desktop-only translation keys (`nav.sync`, entire `sync` section) in en/ru/zh
- Dependencies: `ghost-cursor`, `koffi`, `node-addon-api`; script `build:native`
- Native-hooks exceptions from `.gitignore`
- 9 test files targeting deleted subsystems
- Mixed tests updated: `api-real.test.js`, `logging-redaction.test.js`, `core-manager.test.js`, `race-condition.test.js`
- `tests/unit/desktop-removal.test.js` — 8 regression checks
- Electron main process, preload, IPC, electron-builder packaging (NSIS, portable, DMG, AppImage)
- All Electron-related scripts and desktop-oriented build pipeline

### Changed

- `src/core/app.js` — removed multi-control and window-arranger mounts
- `gui/src/renderer/router.js` — removed `/arranger` route
- `gui/src/renderer/components/Layout.vue` — removed `nav.sync` menu item
- `gui/src/preload/index.js` — removed `hooks:start`/`hooks:stop` from ALLOWED_INVOKE
- `gui/src/main/index.js` — removed hooks IPC handlers and shutdown
- Both `package.json` and `gui/package.json` synchronized with lock files
- Web UI отделён от Electron — теперь самостоятельное Vue SPA на Vite, доступное через браузер

### Added

- `docs/DESKTOP_REMOVAL_RESULT.md` — воспроизводимый отчёт по удалению
- Vite dev server (`npm run dev`), build (`npm run build`), preview (`npm run preview`) в `gui/`
- Web deployment: сборка SPA (`gui/dist`) раздаётся через reverse proxy или static server
