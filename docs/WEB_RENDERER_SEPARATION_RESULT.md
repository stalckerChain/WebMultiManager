# Web Renderer Separation Result

| Field | Value |
|---|---|
| Task ID | WMM-20260911-01 |
| Revision | 1 |
| TASK SHA | b185aa551bc458bc56c3ebde257e4816cc614d64 |
| Environment | Linux / Node v26.8.1 / npm 11.19.0 |
| Build | Vite 6.4.3 (gui/dist, 3272 modules) |

## Goal

Separate Vue Web UI from Electron desktop app. Result is browser-compatible SPA with no IPC/preload/Electron runtime.

## Files Deleted

```
gui/src/main/index.js          gui/src/preload/index.js
gui/src/main/tray.js           gui/scripts/copy-backend.js
gui/src/main/pty.js            gui/resources/icon.ico
gui/src/main/core-manager.js   gui/resources/icon.png
gui/src/main/browser-manager.js gui/resources/tray-icon.ico
gui/src/main/core-token-handler.js gui/resources/tray-icon.png
gui/src/main/app-data-dir.js   gui/installer.nsh
gui/src/main/main-window-utils.js
gui/src/main/tray-paths.js
gui/src/renderer/components/Terminal.vue
gui/src/renderer/components/BrowserDownload.vue
tests/unit/app-data-dir.test.js
tests/unit/copy-backend.test.js
tests/unit/core-manager-ipc.test.js
tests/unit/core-manager.test.js
tests/unit/electron-lifecycle-tray.test.js
tests/unit/gui-no-updater.test.js
tests/unit/preload-invoke.test.js
tests/unit/pty.test.js
```

## Files Modified

```
gui/src/renderer/api/client.js            — removed setBaseURL, uses endpoint-resolver
gui/src/renderer/composables/useWebSocket.js — uses getWsBase(), removed hardcoded loopback
gui/src/renderer/stores/app.js            — removed window.electronAPI, setBaseURL
gui/src/renderer/components/Layout.vue    — removed Terminal import/render
gui/src/renderer/App.vue                  — removed BrowserDownload import/render
gui/src/renderer/views/Settings.vue       — removed browseStAuto0/browsePython (IPC dialogs)
gui/src/renderer/views/Extensions.vue     — removed addFromFolder/addFromZip (IPC dialogs)
gui/src/renderer/views/AutomationHistory.vue — removed openLog (IPC openFile)
gui/src/renderer/views/AutomationRuns.vue   — removed openLog (IPC openFile)
gui/package.json                          — removed Electron/main/scripts/resources/build config
tests/unit/app-store.test.js              — rewritten without electronAPI
tests/unit/api-client.test.js             — rewritten without setBaseURL
tests/unit/dependency-alignment.test.js   — fixed for separate SPA (GUI no longer mirrors root backend deps)
docs/API.md                               — added same-origin WS note
docs/DEPLOY.md                            — added Web SPA deployment section
gui/README.md                             — updated to Vite SPA description
README.md                                 — updated Electron removal status
ToDo.md                                   — added Web auth/session/CSRF future item
CHANGELOG.md Unreleased                   — added Web UI separation entry
```

## Files Added

```
gui/src/renderer/api/endpoint-resolver.js  — single source for HTTP/WS base URL
tests/unit/endpoint-resolver.test.js       — 10 tests (same-origin, wss/ws, VITE_API_BASE, credentials validation)
```

## Dependencies Removed (gui/package.json)

**Removed from dependencies:** adm-zip, better-sqlite3, cloakbrowser, express, express-rate-limit, pino, pino-pretty, pino-roll, socks, tree-kill, xterm, xterm-addon-fit

**Removed from devDependencies:** electron, electron-builder, concurrently, wait-on

**Kept:** ant-design-vue, axios, i18next, i18next-vue, pinia, uuid, vue, vue-i18next, vue-router, zod, @vitejs/plugin-vue, autoprefixer, postcss, tailwindcss, vite

## Contracts

### Endpoint Resolver (§6.1)

- Default HTTP: empty string (relative URL = same-origin)
- HTTPS page → `wss://`, HTTP page → `ws://`
- Override via `VITE_API_BASE` (validated as URL, embedded credentials rejected)
- Invalid value blocks initialization with `getResolverError()`

### Transitional Auth (§6.2)

- Bearer API preserved; token stored in-memory only
- No localStorage/sessionStorage/URL-hash/VITE_* secrets
- 401 is treated as auth failure, not network success

## Verification Commands

```bash
node --version          # v26.8.1
npm --version           # 11.19.0
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm --prefix gui run build           # vite build OK
npm test -- tests/unit/endpoint-resolver.test.js tests/unit/api-client.test.js tests/unit/app-store.test.js  # 22 passed
npm run lint            # 0 errors, 55 warnings (all pre-existing)
npm run typecheck       # TS18003 (pre-existing, no src/**/* matching tsconfig)
```

## Full Test Suite Delta

| Metric | After DESKTOP_REMOVAL (baseline) | After WEB_RENDERER_SEPARATION | Delta |
|---|---|---|---|
| Total tests | 1148 | 1112 | -36 (desktop tests removed) |
| Passed | 1136 | 1101 | -35 |
| Failed | 7 | 6 | -1 |
| Pending | 5 | 5 | 0 |
| Unhandled errors | 0 | 0 | 0 |

### Remaining Failures (6 = Windows-on-Linux baseline, вне scope)

- `tests/unit/extensions.test.js` x1
- `tests/unit/profile-path.test.js` x5

### Acceptance Criteria

- [x] AC-01: main/preload/scripts/resources и executable callers удалены
- [x] AC-02: GUI manifest/lock не содержат Electron/electron-builder/xterm; version сохранена (1.7.0)
- [x] AC-03: renderer не использует electronAPI/IPC/Node APIs/Electron lifecycle CSS
- [x] AC-04: Terminal/browser installer/local path pickers/open-log отсутствуют; web flows доступны
- [x] AC-05: HTTP default same-origin, override валиден и документирован, loopback не production default
- [x] AC-06: WS использует согласованный origin/ws-wss, reconnect сохранён, token не логируется
- [x] AC-07: token bootstrap не зависит от Electron, memory-only, auth failure честный
- [x] AC-08: Vue routes/stores и Profiles/Proxies/Extensions/Automation flows собираются
- [x] AC-09: desktop tests удалены только с кодом; web boundary tests содержательны (endpoint-resolver 10 tests)
- [x] AC-10: full Linux runner завершён; baseline delta объяснён; необъяснённых regressions нет
- [x] AC-11: API/DB/runtime/version/security вне scope не изменены; secrets отсутствуют
- [x] AC-12: docs соответствуют факту, web build OK, staged diff проверен, commit/push только scope

## Known Limitations

- Backend не раздаёт SPA (production web server config — отдельная задача)
- Auth остался transitional (in-memory bearer) — production login/session/CSRF — отдельная задача
- Upload/multipart endpoints для ZIP/CRX не реализованы (отдельная задача)
