# TASK — отделение Vue Web UI от Electron и удаление desktop shell

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260911-01 |
| Редакция | 1 |
| Статус | Принята и завершена |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `a79c5d1` |
| Репозиторий | `stalckerChain/WebMultiManager` |
| Предыдущая задача | WMM-20260910-01 принята; [итог](docs/DESKTOP_REMOVAL_RESULT.md) |
| Result SHA | `46e037f3443c1cc3e74edc1ff2a4f7cb90de72e2` |
| Итог | [docs/WEB_RENDERER_SEPARATION_RESULT.md](docs/WEB_RENDERER_SEPARATION_RESULT.md) |

TASK SHA передаётся координатором после публикации. Разработчику разрешено коммитить и push-ить реализацию и доработки этой задачи в `origin/main`, затем сообщать полные SHA в `wmm-dev`. Не включать чужие изменения, не менять критерии и не начинать следующую задачу.

## 2. Цель и результат

После удаления Multi-Control, OS hooks и arranger GUI всё ещё является Electron application: запускает backend из desktop main process и получает port/token, filesystem dialogs, PTY, browser installer и открытие локальных logs через `window.electronAPI`.

Нужно получить browser-compatible Vue/Vite SPA без Electron runtime и desktop packaging. Renderer загружается в обычном браузере, использует HTTP/WebSocket относительно настроенного web origin, не ожидает preload/IPC и не предлагает действия, требующие локальной файловой системы клиента или встроенного terminal.

Это переходный web client, а не завершённые production authentication/deployment или `BrowserRuntime`.

## 3. Обязательное чтение и старт

Прочитать `docs/AGENTS.md`, `docs/AGENTS_COMMON.md`, `docs/AGENTS_DEVELOPER.md`, `TS.md` (§§4, 6.1–6.3, 17, 21, 25, 26, 29, 31), этот файл, `docs/API.md`, `docs/DEPLOY.md`, `docs/TEST_BASELINE.md`, `docs/DESKTOP_REMOVAL_RESULT.md`.

Получить задачу через `git pull --ff-only origin main`, сверить ID/TASK SHA, branch/status и Linux/Node/npm. При divergence или чужих изменениях не делать reset, force checkout или automatic stash.

## 4. Подтверждённое состояние

- `gui/package.json` содержит Electron entrypoint/scripts/dependencies/build config и backend copy hook.
- `gui/src/main/**`, `gui/src/preload/**`, `gui/scripts/copy-backend.js`, `gui/resources/**` обслуживают desktop shell, core process, tray, PTY, dialogs и packaging.
- `stores/app.js` получает port/token через preload; `api/client.js` и `useWebSocket.js` жёстко используют loopback port.
- `Terminal.vue`, `BrowserDownload.vue`, path pickers в Settings/Extensions и open-file actions в Automation зависят от IPC.
- Electron-only tests включают app-data-dir, copy-backend, core-manager, lifecycle/tray, updater/preload и PTY; смешанные renderer/domain tests требуется сохранить или переписать.
- Backend не раздаёт SPA и использует bearer token. Production login/session и stream gateway ещё не реализованы.

Повторить полный поиск imports, scripts, tests, assets, docs и lock dependencies до удаления.

## 5. Scope

### 5.1. Обязательно

1. Удалить Electron main/preload, tray, PTY, desktop browser installer, desktop resources/copy script и packaging configuration, если inventory не докажет независимую server/web ценность файла.
2. Превратить `gui/package.json` в Vue/Vite SPA manifest: web-only `dev`, `build`, `preview`; удалить доказанно desktop-only packages и согласованно обновить `gui/package-lock.json`.
3. Удалить все обращения renderer к `window.electronAPI`, IPC, Node filesystem/process и Electron window CSS/lifecycle.
4. Удалить Terminal и desktop browser download/install modal, их callers, уникальные dependencies/translations.
5. Удалить local folder/ZIP install actions из Extensions; не заменять их upload API. Сохранить HTTP install from Store и управление уже установленными extensions.
6. В Settings убрать desktop dialogs. Automation root/Python executable — server deployment settings: поля допустимы лишь как честный server-side string contract, без client filesystem picker.
7. Удалить desktop `openFile` для run logs; сохранять существующее HTTP/WS отображение, не превращать server path в URL.
8. Ввести единый browser-safe endpoint resolver для Axios и WS: default same-origin, один документированный Vite dev/build override; loopback не является production default.
9. WS использует `ws`/`wss` по page/API origin. Token и URL с credentials не логируются.
10. Убрать IPC token bootstrap. До auth-задачи token существует только in-memory через явный store/client method. Запрещены local/session storage, URL/hash, HTML config, logs и `VITE_*` secrets.
11. Initialization не показывает `connected` до успешного сигнала; missing auth/network failure дают честное состояние.
12. Добавить Vitest regression tests для URL/config/token/WS и отсутствия Electron surface. Новый browser framework не добавлять.
13. Обновить документацию и создать `docs/WEB_RENDERER_SEPARATION_RESULT.md`.

### 5.2. Не входит

- `BrowserRuntime`, Xvfb/CloakBrowser/noVNC, profile lease, instance/lease DB и recovery redesign.
- Production login/session/CSRF/TLS/reverse proxy, новый auth protocol.
- Раздача SPA Express-ом или production web server config: результат — build artifact и документированный boundary.
- Upload/multipart endpoints для ZIP/CRX и redesign extension storage.
- Изменение backend resource API, DB schema, secrets, executor/scheduler или Windows browser branches.
- Массовый redesign UI, смена стека, unrelated dependency upgrades и version bump (`1.7.0` сохраняется).

## 6. Контракты

### 6.1. Endpoint resolver

- Единый тестируемый модуль задаёт HTTP и WS base.
- Default HTTP — relative/same-origin; HTTPS page формирует `wss`, HTTP — `ws`.
- Override валидируется как URL, запрещает embedded credentials и документируется. Invalid critical value блокирует initialization безопасной ошибкой.
- `VITE_*` не используется для secrets: значения попадают в client bundle.

### 6.2. Transitional auth

Текущий bearer API сохраняется. Token передаётся только in-memory явным method. Без token protected calls ожидаемо получают `401`; UI не считает это network success. Существующий WS query-token не расширять и никогда не логировать. Замена на login/session/short-lived ticket — отдельная задача.

### 6.3. Desktop behavior и безопасность

- Web terminal исключён из MVP; browser installation — deployment/runtime concern.
- Client picker path не равен server path, поэтому притворная совместимость запрещена.
- Server log paths не раскрывать как download URL без отдельного authenticated API.
- DB/data/API DTO не менять. Не добавлять wildcard CORS, default credentials или automatic dev bypass.

## 7. План

1. Зафиксировать baseline и inventory Electron/IPC/packages/tests/docs.
2. Ввести endpoint resolver; перевести Axios/app store/WS и добавить tests.
3. Удалить IPC-dependent UI, адресно исправить Settings, Extensions, Automation, Layout/App и i18n.
4. Удалить main/preload/scripts/resources/config и только связанные desktop tests.
5. Очистить GUI manifest/lock, доказать отсутствие unrelated drift.
6. Проверить remaining routes/stores, build и backend regressions.
7. Выполнить full suite/lint/typecheck, классифицировать delta от `DESKTOP_REMOVAL_RESULT`.
8. Обновить docs/report; проверить staged diff; commit/push только scope; отправить READY_FOR_REVIEW.

## 8. Проверки

На Linux после проверки scripts:

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm test -- tests/unit/test-data-isolation.test.js tests/unit/data-dir.test.js
npm test -- tests/unit/api-client.test.js tests/unit/app-store.test.js tests/unit/websocket-reconnect.test.js tests/unit/race-condition.test.js
npm test -- tests/integration/api-real.test.js tests/integration/websocket.test.js
npm test -- tests/unit/gui-automation-store.test.js tests/unit/gui-proxies-store.test.js tests/unit/gui-scheduler.test.js tests/unit/gui-matrix-selection.test.js
npm test -- tests/unit/logging-redaction.test.js tests/unit/dependency-alignment.test.js tests/unit/desktop-removal.test.js
npm --prefix gui run build
```

Новые/переименованные tests запустить отдельно. Проверить same-origin, ws/wss, valid/invalid override, initialization без Electron, memory-only token, отсутствие secret logs, `401` state, отсутствие duplicate WS/timers, сборку routes/pages и отсутствие Electron/builder/xterm closure и executable callers.

Полный прогон:

```bash
npm test -- --reporter=json --outputFile=/tmp/wmm-20260911-01-tests.json
npm run lint
npm run typecheck
git diff --check
git diff --stat
git status --short
```

Не запускать Electron/packaging/реальный browser, рабочие profiles/credentials или production DB. Build/raw reports не коммитить. Зафиксировать exit codes, counts, collection/unhandled errors и delta: deleted desktop tests, known failures, new regressions.

## 9. Документация

Обновить `README.md`, `gui/README.md`, `ToDo.md`, `CHANGELOG.md` Unreleased, `docs/API.md`, `docs/DEPLOY.md`; добавить `docs/WEB_RENDERER_SEPARATION_RESULT.md` с task/revision/TASK SHA/base/environment, files/tests/dependencies, commands/exit codes, full-suite delta, URL/auth/WS evidence, AC-01…AC-12 и ограничениями. Будущий result SHA в отчёт не вписывать.

`TS.md`, `docs/DATABASE.md`, history/legacy не менять.

## 10. Acceptance criteria / DoD

- [ ] AC-01: main/preload/desktop packaging/scripts/resources и executable callers удалены.
- [ ] AC-02: GUI manifest/lock не содержат Electron/electron-builder/xterm и desktop-only closure; unrelated versions и product version сохранены.
- [ ] AC-03: renderer не использует electronAPI/IPC/Node APIs/Electron lifecycle CSS.
- [ ] AC-04: Terminal/browser installer/local path pickers/open-log-file actions отсутствуют; сохраняемые web flows доступны.
- [ ] AC-05: HTTP default same-origin, override валиден и документирован, loopback не production default.
- [ ] AC-06: WS использует согласованный origin/ws-wss, reconnect сохранён, secret не логируется.
- [ ] AC-07: token bootstrap не зависит от Electron, memory-only, не попадает в storage/build env/logs; auth failure честный.
- [ ] AC-08: Vue routes/stores и сохраняемые Profiles/Proxies/Extensions/Automation flows собираются; API/WS regressions проходят.
- [ ] AC-09: desktop tests удалены только с кодом; mixed renderer/security/domain assertions сохранены/переписаны; web boundary tests содержательны.
- [ ] AC-10: full Linux runner завершён; baseline delta/errors объяснены; необъяснённых regressions нет.
- [ ] AC-11: API/DB/runtime/version/security вне scope не изменены; secrets/generated artifacts отсутствуют.
- [ ] AC-12: docs соответствуют факту, web build и diff-check успешны, staged diff проверен, commit/push только scope, SHA сообщены.

Частичный build при оставшихся IPC callers, hardcoded loopback/token leakage или непроверенном delta не принимается.

## 11. Риски и откат

| Риск | Мера |
|---|---|
| SPA не работает без IPC token | Явный memory-only auth boundary и честный unauthorized state |
| HTTPS открывает insecure WS | Единый resolver и scheme tests |
| Client path ошибочно считается server path | Удалить action; upload — отдельная задача |
| Потеря mixed tests | Классифицировать assertions и перенести web/domain checks |
| Lock обновляет unrelated packages | Exact diff и оба `npm ci` |
| Scope захватывает auth/runtime | BLOCKED при необходимости нового контракта |

Откат — отдельный согласованный `git revert` result commits и `npm --prefix gui ci`. DB/data не затрагиваются. Reset/force push запрещены.

## 12. Координация

ACK содержит task/revision, branch, полный TASK SHA, исходный HEAD и Linux/Node/npm. BLOCKED содержит AC/раздел, file:line, command/error, проверенные варианты и конкретный вопрос.

READY_FOR_REVIEW содержит branch, TASK SHA, полный published result SHA, изменения, environment/commands/exit codes/counts, baseline delta, evidence AC-01…AC-12, ссылку на `docs/WEB_RENDERER_SEPARATION_RESULT.md` и ограничения.

Координатор проверяет полный diff от TASK SHA до result SHA и отправляет `CHANGES_REQUESTED` либо `ACCEPTED`. Доработки в scope разрешены без нового пользовательского подтверждения.
