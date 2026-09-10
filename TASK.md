# TASK — удаление Multi-Control, OS input hooks и window arranger

## 1. Паспорт и согласование

| Поле | Значение |
|---|---|
| Task ID | WMM-20260910-01 |
| Редакция | 1 |
| Статус | Подготовлено к реализации |
| Ветка | main |
| Remote | origin — git@github.com:stalckerChain/WebMultiManager.git |
| Исходный проверенный commit | d0a11a598e7789717ccd01e5e881afd79ee36408 |
| Проверка базы | Чистое дерево; после fetch HEAD совпадает с origin/main |
| Исполнитель | Разработчик; координатор production-код не изменяет |
| Координация | [docs/AGENTS_ARCHITECT_COORDINATOR.md](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Участники после передачи | Mattermost wmm-dev; разработчик linux-dev, координатор mac21-dev |
| Основание | Пользователь согласовал предложенный scope командой «напиши очень подробно задачу, коммит и пуш» |

Прошлая задача завершена; её результат — [docs/TEST_BASELINE.md](docs/TEST_BASELINE.md). Этот документ полностью заменяет прежний TASK и содержит одну новую задачу.

Текущее поручение координатору — подготовить и опубликовать TASK.md. Одно только поручение публикации не означает отправку внешней команды запуска. Разработчик начинает после явной передачи этой редакции на исполнение. После передачи **commit/push реализации и доработок в пределах TASK разрешены**, затем разработчик сообщает полный result SHA в wmm-dev. Чужие изменения, новая задача, изменение версии и расширение scope этим не разрешаются.

TASK SHA передаётся координатором после публикации; собственный будущий SHA внутрь коммитируемого документа не записывается. Исходный commit в таблице — база анализа, TASK SHA — ревизия полученного поручения.

## 2. Цель и продуктовый результат

Удалить три подсистемы, исключённые из MultiManager Server:

1. Multi-Control — синхронизацию действий, ввода и вкладок между master/slave браузерами.
2. OS input — захват клавиатуры/мыши, Windows hooks, tracking физических окон и native addon.
3. Window arranger — перечисление, раскладку и фокусировку физических окон, соответствующую страницу и групповые действия.

После изменения реальный Express app импортируется на Linux без загрузки user32.dll через эти подсистемы. Старые API не обслуживаются, renderer не показывает их страницу, Electron не предоставляет hooks IPC. Сохраняемые browser/CDP/API/WS/domain функции продолжают работать в пределах прежних контрактов.

Связь с [TS.md](TS.md): §3.1, §18.4, §27.5, §28, §29.1–29.4, §31, §33. Это этап очистки исходника. Он не означает готовность BrowserRuntime, самостоятельного web renderer или production server.

### 2.1. Решение по групповым операциям

Window arranger содержит также open-links и close-all-tabs через CDP. Эти групповые действия удаляются вместе со страницей и router. Их перенос в другую страницу или новый API не входит в задачу.

Общий src/cdp/profile-tabs.js остаётся: его использует browser API. Сохраняются общий CDP client, операции браузерного API, typing, cookies, autologin и lifecycle. Удаление каталога Multi-Control не распространяется на весь CDP-код.

## 3. Обязательное чтение и старт

Прочитать:

- docs/AGENTS.md, docs/AGENTS_COMMON.md, docs/AGENTS_DEVELOPER.md;
- docs/AGENTS_ARCHITECT_COORDINATOR.md, TS.md, этот TASK;
- docs/TEST_BASELINE.md, README.md, ToDo.md, CHANGELOG.md;
- docs/API.md, docs/DEPLOY.md;
- оба package.json и относящиеся записи обоих package-lock.json;
- vitest.config.js, tests/setup/test-data-isolation.setup.js, tests/helpers/test-data-dir.js;
- затрагиваемые исходники, tests, scripts и всех найденных callers.

Не выполнять исторические поручения из docs/legacy или docs/history. Проверить branch, remote, status и окружение. В чистом main получить переданную редакцию через git pull --ff-only origin main и сверить TASK SHA. При divergence/чужих изменениях не делать reset, force checkout или автоматический stash. Сначала установить безопасный способ продолжения.

## 4. Проверенные связи

Пути и строки относятся к исходному commit; после удаления строки изменятся.

| Место | Проверенный факт и требуемое действие |
|---|---|
| src/core/app.js:12–13,54–55 | Безусловные imports/mounts двух routers; удалить их, сохранить middleware и остальные routes |
| src/api/multi-control.js:4–6 | Импортирует controller, собственный CdpManager и inputCapture/windowTracker |
| src/os-input/window-tracker.js:1–5 | koffi.load загружает user32.dll/kernel32.dll при импорте |
| src/multi-control/ | index.js, cdp-manager.js, mouse-smoothing.js относятся к удаляемой подсистеме |
| src/cdp/client.js | Общий CDP client существует отдельно и сохраняется |
| src/cdp/profile-tabs.js:9–10,31–49 | Берёт getCdpPort из browser API; краткоживущая WS-сессия закрывается в finally; сохранить |
| src/api/browser.js:14–27 | Использует общий client и ленивый profile-tabs; поведение и testing seams сохранить |
| src/executor/launcher.js:7 | Импортирует stopProfile из browser API; связь не менять до отдельного runtime extraction |
| src/api/window-arranger.js:526–635 | close-all-tabs/open-links используют общий profile-tabs; удалить router, сохранить модуль |
| gui/src/renderer/router.js:4,16 | import WindowArranger и route /arranger; удалить |
| gui/src/renderer/components/Layout.vue:9 | Пункт nav.sync ведёт на arranger; удалить только его |
| gui/src/renderer/stores/sync.js:15–69 | HTTP к Multi-Control и hooksStart/hooksStop; удалить store и callers |
| gui/src/main/index.js:11,206–221,286 | require hooks, два IPC handler и stop при quit; удалить интеграцию, сохранить общий shutdown |
| gui/src/preload/index.js:7–8,23–24 | hooks каналы в allowlist и exposed wrappers; удалить оба уровня |
| package.json и gui/package.json | koffi/ghost-cursor дублируются; синхронно удалить после повторного поиска использования |
| package.json | build:native и node-addon-api относятся к native addon; проверить consumers и удалить |
| .gitignore:22–23 | Специальные исключения native-hooks/build; удалить только их |
| gui/scripts/copy-backend.js | Копирует актуальный src рекурсивно без зашитого списка модулей; сам по себе не требует переписывания |
| tests/unit/dependency-alignment.test.js | Проверяет root/GUI manifests и exact lock versions; сохранить |
| tests/unit/cdp-manager.test.js:26 | Импортирует именно src/multi-control/cdp-manager.js; удалить вместе с объектом тестирования |
| tests/unit/logging-redaction.test.js | Четыре Multi-Control assertions смешаны с сохраняемыми browser/executor/logger/security checks |
| tests/unit/core-manager.test.js:51 | В packaged module list есть multi-control/index.js; удалить лишь устаревшее ожидание |
| tests/unit/race-condition.test.js:176 | Отдельная эмуляция WindowArranger watcher; удалить лишь этот сценарий |
| tests/integration/api-real.test.js:755–800 | Отдельные Multi-Control scenarios и cleanup; убрать их, сохранить остальной API suite |

Перед удалением повторить поиск по всему tracked репозиторию. Проверять require/import, динамические пути, IPC strings, readFileSync в tests, path.join в packaging assertions, translations и docs. Отсутствие прямого import не доказывает отсутствие caller.

## 5. Границы задачи

### 5.1. Разрешённые изменения

- Удалить src/multi-control/**, src/os-input/**, src/api/multi-control.js, src/api/window-arranger.js.
- Удалить imports/mounts, UI/store, hooks IPC/main/preload, уникальные переводы и относящиеся tests.
- Удалить ставшие ненужными direct dependencies, native script, ignore exceptions и недостижимые transitive lock entries.
- Адресно изменить смешанные tests и добавить содержательные regression checks.
- Обновить документы и создать отчёт, перечисленные в §10.

Удаление каталога означает удаление tracked исходников. В native-hooks/build отслеживаются config.gypi, hooks.vcxproj и hooks.vcxproj.filters — удалить и их. Не выполнять рекурсивное удаление неизвестных локальных build artifacts или пользовательских файлов. Не создавать архивные копии удалённого кода: он доступен в Git.

### 5.2. Не входит

- Полное удаление Electron, tray, PTY/Terminal, core-manager, installers и packaging.
- Перевод renderer на обычный браузер, новый HTTP/WS client, login UI или redesign.
- BrowserRuntime, LocalXvfbRuntime, noVNC, lease, runtime registry, новая recovery model.
- Переписывание browser.js, executor/scheduler или общего CDP.
- Удаление всех Windows/macOS веток из сохраняемого lifecycle.
- DB schema/migrations/defaults, очистка данных, полей или profile directories.
- /api/v1, новый error envelope, session/CSRF, TLS, auth/origin/network binding.
- Unrelated profile-path, archive validation, PTY, core-manager и typecheck fixes.
- Новые dependencies, upgrades оставшихся пакетов, новый runner/CI.
- Изменение версии или release.
- Docker topology, внешний оркестратор, remote workers и реализация TS §32.1.
- Правки docs/legacy/**, docs/history/**, массовая переработка translations.
- Создание агентов, сессий или следующей задачи без отдельного поручения.

## 6. Контракты реализации

### 6.1. HTTP

Удалить весь mount /api/multi-control и /api/window-arranger вместе со всеми вложенными method/path:

- Multi-Control status/start/stop, slave operations, focus-windows, os-keyboard и остальные реально зарегистрированные routes;
- arranger windows/grid/cascade/focus/:windowId/close-all-tabs/open-links.

Авторизованный запрос к прежним routes получает **штатный 404 Express**. Не добавлять compatibility stubs, пустой success, отдельный 410 handler или новый JSON error format.

Неавторизованный запрос обрабатывается прежним auth middleware; ради 404 не менять его порядок и не делать bypass. Остальные API/DTO сохраняются, включая browser start/stop/status/type/profile-windows и текущий autologin. Одно слово windows в имени не является основанием удалить browser endpoint.

Удаление двух desktop API групп — намеренное несовместимое изменение согласно TS §18.4. Не переносить удалённые групповые действия в новые endpoints.

### 6.2. Renderer

- Удалить WindowArranger.vue и stores/sync.js.
- Удалить import/route /arranger и menu item nav.sync.
- Не добавлять заменяющую страницу, redirect или общий catch-all.
- Удалить только уникальные для удалённой страницы ключи gui/src/renderer/i18n/en.json, ru.json, zh.json.
- Shared translation keys сохранять после поиска всех callers, включая динамические t().
- Убедиться, что watchers, cleanup и другие страницы не импортируют удалённый store.
- Остальные routes/layout/settings/automation страницы не перестраивать.

### 6.3. Electron IPC и shutdown

- Удалить gui/src/main/keyboard-hooks.js и keyboard-hooks-payload.js.
- В main/index.js удалить require, handlers hooks:start/hooks:stop, относящийся logging и keyboardHooks.stop в before-quit.
- В preload/index.js удалить hooksStart/hooksStop и оба канала из ALLOWED_INVOKE.
- Общий invoke продолжает отвергать неразрешённые каналы, включая бывшие hooks.
- get-port/token, token rotation, dialogs, PTY, browser install, tray и gracefulShutdown сохраняются.
- Не оставлять no-op wrappers ради старого store и не расширять IPC allowlist.

### 6.4. Данные, безопасность, lifecycle

Schema и данные не меняются. Не запускать приложение или migrations на рабочей DB. Удаление кода не требует очистки записей, browser locks или profile directories.

Убирается доступ к захвату host input и управлению физическими окнами через эти API/IPC. Это не подтверждение production security. Не ослаблять auth, origin/TLS, не менять token transport, privileges и публикацию CDP/VNC.

Linux blocker устраняется удалением зависимостей, а не try/catch require, platform guard, koffi mock, DLL stub или исключением API/WS suites. Реальный app перестаёт импортировать удалённые модули.

Не менять cleanup браузера, finally CDP sessions, executor cancellation, scheduler timers или profile data handling. При удалении hooks shutdown сохранить соседний общий gracefulShutdown.

### 6.5. Dependencies и locks

После повторной проверки consumers удалить:

- root/GUI production dependencies koffi и ghost-cursor;
- root devDependency node-addon-api, если нет другого прямого addon consumer;
- root build:native;
- исключения native-hooks из .gitignore.

Синхронизировать оба locks штатным npm. Не выполнять npm update/audit fix и upgrades сохраняемых пакетов. Exact versions/integrities оставшихся пакетов сохраняются. Транзитивную запись удалять только если больше нет consumer; её сохранение при необходимости другой dependency объяснить.

Сохранить better-sqlite3, ws, tree-kill и прочие используемые dependencies. Проект всё ещё имеет native dependencies. Проверка root/GUI alignment остаётся.

## 7. Пошаговый план

### Шаг 1. База и инвентаризация

Зафиксировать task ID/revision/TASK SHA, HEAD, branch/status, Linux/arch, Node/npm/ABI. Сохранить перечень tests и exact dependency versions до изменений.

Команды из корня:

```bash
git status --short --branch
git remote -v
git rev-parse HEAD
git ls-files src/multi-control src/os-input
rg -n 'multi-control|window-arranger|os-input|keyboard-hooks|hooks:start|hooks:stop|hooksStart|hooksStop|useSyncStore|WindowArranger' src gui tests scripts package.json gui/package.json .gitignore
rg -n 'koffi|ghost-cursor|node-addon-api|build:native' src gui scripts tests package.json gui/package.json
```

Исключить node_modules/generated из широкого поиска; отдельно проверить tracked файлы, скрытые ignore rules. Каждому caller определить действие: delete/точечная правка/сохранить с обоснованием.

До удаления составить **полный список method/path двух routers** для отрицательных API checks. Не ограничиваться известными примерами.

### Шаг 2. Backend

Удалить подсистемы и два routers, убрать imports/mounts из app.js. Не оставлять listeners/workers/singleton initialization или строковые пути к удалённым файлам.

src/cdp/** сохранить. Не переносить Multi-Control CdpManager в общий каталог ради сохранения его tests. В browser/profile-tabs разрешена очистка устаревших комментариев; поведение и testing seams сохраняются.

### Шаг 3. UI и IPC

Выполнить цепочку renderer → preload → main → hooks по §6. Проверить все три языка, watchers/unmount cleanup, сохранность прочих IPC и lifecycle guards.

### Шаг 4. Manifests

Выполнить §6.5. Сверить root/GUI и отсутствие unrelated lock churn. Удалять только конкретные ненужные dependencies, не «обновлять всё».

### Шаг 5. Tests

Файлы целиком относятся к удаляемым функциям и удаляются после проверки содержимого:

- tests/unit/multi-control.test.js;
- tests/unit/multi-control-api.test.js;
- tests/unit/cdp-manager.test.js;
- tests/unit/mouse-smoothing.test.js;
- tests/unit/os-input.test.js;
- tests/unit/hooks-node-path.test.js;
- tests/unit/keyboard-hooks-payload.test.js;
- tests/unit/window-arranger.test.js;
- tests/unit/window-filter.test.js.

Смешанные файлы изменяются адресно:

| Файл | Изменение |
|---|---|
| tests/integration/api-real.test.js | Удалить Multi-Control describe/cleanup; сохранить остальное, добавить проверки отсутствия двух API групп |
| tests/unit/logging-redaction.test.js | Удалить только describe про исчезнувшие input/mouse modules; оставить browser/executor/runs/logger/secrets |
| tests/unit/core-manager.test.js | Удалить multi-control из packaged module list; не чинить Windows paths вне scope |
| tests/unit/race-condition.test.js | Удалить только WindowArranger watcher scenario |

Сохранить profile-tabs, browser-*, cookie-cdp, typing, executor-*, auth, data isolation, GUI/domain tests. Не удалять security checks ради зелёного общего результата.

Добавить/расширить содержательные проверки:

1. Реальный app на Linux импортируется и обслуживает health/сохраняемый API без mock удалённых modules.
2. Все прежние method/path пары обоих routers дают 404 с валидной авторизацией; параметризованные routes проверены на конкретных безопасных значениях.
3. Существующая auth продолжает отклонять неавторизованные запросы к сохраняемому API.
4. Preload не exposes hooks wrappers; invoke отклоняет hooks:start/hooks:stop без вызова ipcRenderer.invoke; разрешённый несвязанный канал по-прежнему работает. Electron заменить test double, native GUI не запускать.
5. Renderer route/menu больше не предлагают arranger; оставшиеся страницы и сборка работоспособны.

Допустим один новый tests/unit/desktop-removal.test.js для компактных regression checks. API лучше проверять существующим интеграционным suite с реальным app. UI допустимо подтвердить воспроизводимым сценарием и build; новый browser framework не устанавливать. Не подменять поведенческие проверки regex-повторением реализации.

Точечная корректировка setup/teardown затронутых API/WS tests допустима только для корректного закрытия принадлежащих тесту server/clients/DB при failed setup. Не менять assertions или isolation guards, не маскировать первичную ошибку.

### Шаг 6. Проверки и baseline delta

Выполнить §8–9. Разницу классифицировать по файлам/сценариям. Ранее недоступный API/WS test может выявить старый дефект: не объявлять его автоматически регрессией или допустимым baseline.

Для такого дефекта дать воспроизведение и доказательство связи с diff. Unrelated production fix не начинать. Если обязательный результат не подтверждён, передать BLOCKED координатору; приёмку не объявлять.

### Шаг 7. Документация и diff

Обновить §10, проверить каждый изменённый файл, ссылки, data/version invariants и отсутствие generated files. TASK не переписывать в историю выполнения и не менять критерии самостоятельно.

### Шаг 8. Публикация реализации после передачи

Проверить status и staged diff; добавлять только scope, без git add . и чужих staged изменений. Формат commit: refactor(api): remove multi-control and desktop input subsystems либо несколько тематических commits в том же scope.

Push в origin main разрешён после передачи задания. При non-fast-forward — fetch/анализ, без force push. Передать READY_FOR_REVIEW с полными SHA. Следующую задачу не начинать.

## 8. Исходный baseline и среда

По docs/TEST_BASELINE.md, **не по собственному запуску координатора**:

| Показатель | Исходный результат |
|---|---|
| Среда | Linux Arch/Omarchy x64, Node 26.8.1, npm 11.19.0, ABI 147 |
| Code revision | f582b1070d3d8c2093750a0d8a2d868f5deb18ff |
| JSON-прогон | 86 файлов, 1603 tests: 1448 passed / 88 failed / 67 pending/skip |
| Другой прогон | 1447 passed / 89 failed / 67 pending/skip; изменившийся тест не установлен |
| API/WS | Импорт OS input блокирует api-real/websocket; 62 pending в api-real не являются осознанными skip |
| Удаляемые failures | multi-control-api: 80; hooks-node-path: 1 |
| Сохраняемые failures | profile-path: 5; extensions: 1; PTY: 1 |
| Core-manager | Collection error из-за Windows paths |
| Lint | exit 0, 67 warnings |
| Typecheck | exit 1, TS18003; JS фактически не проверяется |
| Real CloakBrowser | 5 opt-in tests не запускались |

Baseline содержит ограничения полноты/стабильности; не переносить его отметки как доказательство новой ревизии. Удалённые failing tests не считать исправленными: функция и проверки исключены из продукта.

Координатор готовит документ на Windows и тесты продукта при подготовке не запускал. Обязательная среда итоговой проверки — **Linux**. Windows-only прогон не подтверждает устранение DLL blocker. Предпочтительна среда исходного baseline; отличия Node/npm/OS указать.

## 9. Команды и критерии проверки

### 9.1. Установка и изоляция

Сначала проверить существующие scripts, native prerequisites и test side effects. После правки locks:

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
node -e "const D=require('better-sqlite3'); const db=new D(':memory:'); console.log(db.prepare('select 1 as ok').get()); db.close()"
npm test -- tests/unit/test-data-isolation.test.js tests/unit/data-dir.test.js
```

Оба npm ci должны успешно завершиться и не менять manifests/locks. Без успешной изоляции полный suite не запускать. Только временные fixtures/DB и синтетические credentials. Не запускать src/index.js на рабочих данных, реальные wallets/automation и не включать CLOAKBROWSER_INTEGRATION_TEST=1.

### 9.2. Целевые regression checks

Из корня:

```bash
npm test -- tests/integration/api-real.test.js tests/integration/websocket.test.js
npm test -- tests/unit/profile-tabs.test.js tests/unit/browser-start-await.test.js tests/unit/browser-shutdown.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-profile-info-tab.test.js tests/unit/browser-cookie-inject.test.js tests/unit/browser-autologin.test.js tests/unit/cookie-cdp.test.js tests/unit/typing.test.js
npm test -- tests/unit/logging-redaction.test.js tests/unit/dependency-alignment.test.js tests/unit/core-manager-ipc.test.js tests/unit/electron-lifecycle-tray.test.js tests/unit/race-condition.test.js
npm test -- tests/unit/executor.test.js tests/unit/executor-queue.test.js tests/unit/executor-runlog.test.js tests/unit/scheduler.test.js tests/unit/websocket-scheduler.test.js
```

Запустить новый desktop-removal.test.js отдельно, если выбран этот файл; при другом размещении указать фактическую команду.

Renderer собирается существующим локальным Vite без electron-builder:

```bash
cd gui
./node_modules/.bin/vite build
cd ..
```

gui/vite.config.js уже задаёт renderer root. Не использовать npx для скачивания отсутствующего bundler. Desktop packaging не является acceptance этой задачи.

Для UI/IPC указать automated evidence либо шаги проверки: отсутствие пункта/route, доступность оставшихся страниц, отсутствие hooks calls. Успешная сборка сама по себе не доказывает корректность меню. Устанавливать desktop приложение для этого не требуется.

### 9.3. Полный прогон

```bash
npm test -- --reporter=json --outputFile=/tmp/wmm-20260910-01-tests.json
npm run lint
npm run typecheck
git diff --check
git diff --stat
git status --short
```

При коллизии выбрать новый принадлежащий запуску путь отчёта, не перезаписывать чужой. Сохранить stdout/stderr и exit code каждой команды. Не терять npm exit code через pipe в tail/tee. Не обрезать вывод до извлечения полной сводки. Полный raw report в Git не включать.

Обязательная матрица сравнения:

- удалённые files/tests — отдельный перечень с привязкой к исключённой функции;
- вновь исполняемые API/WS tests — pass/fail и отсутствие collection failure;
- остающиеся известные baseline failures — отдельная группа;
- новые failures/collection/unhandled errors — каждый объяснён;
- opt-in skips отдельно от pending при failed setup;
- при расхождении повторов указать конкретные tests либо честно отметить неопределённость.

Допустимы прежние unrelated failures с доказанной классификацией, но обязательные app/API/WS/IPC/build критерии должны выполняться. TS18003 остаётся ограничением; не менять tsconfig и не отключать typecheck.

### 9.4. Поиск остатков и dependency comparison

Повторить поиск шага 1. В исполняемом коде не остаются imports/routes/IPC hooks удалённых подсистем. Допустимы текстовые ссылки в отрицательных tests, TASK, описании удаления и истории. Каждый иной остаток разобрать; нулевой поиск по всей истории не требуется.

Сверить версии продукта и exact versions/integrities остающихся пакетов с исходными locks. Итог: additions/removals/version changes с объяснением. Root/GUI product version остаётся 1.7.0, включая соответствующие lock metadata. Проверить отсутствие новых generated artifacts.

## 10. Документация

Разрешены адресные изменения:

- README.md — фактически удалённые функции и ссылка на новый отчёт; сохранить стадию перехода/отсутствие production release.
- ToDo.md — отметить эту очистку после проверки; не закрывать Electron extraction/BrowserRuntime.
- CHANGELOG.md — запись в Unreleased об API/UI/IPC/dependencies без изменения версии.
- docs/API.md — раздел переходного состояния: два удалённых prefix, 404 с авторизацией, отсутствие compatibility; не объявлять весь legacy API поддерживаемым server contract.
- docs/DEPLOY.md — прекращение native hooks/build:native requirements текущего кода; остальные native dependencies и отсутствие production deployment сохраняются.
- Новый docs/DESKTOP_REMOVAL_RESULT.md — воспроизводимый итог текущей задачи.

Структура отчёта:

1. Task ID/revision/TASK SHA, base code SHA и окружение.
2. Удалённые подсистемы и изменённые contracts.
3. Список deleted/edited/added tests с причиной.
4. Команды, exit codes, files/tests pass/fail/skip, collection/unhandled errors.
5. Baseline delta по категориям §9.3.
6. API/IPC/UI evidence, dependency version comparison.
7. AC-01…AC-12 с доказательствами и ограничениями.
8. Незакрытые вопросы, если есть, и воспроизведение.

Если отчёт входит в result commit, его собственный будущий SHA не вписывать; SHA сообщается после commit. Исходные цифры docs/TEST_BASELINE.md не переписывать. TS.md и docs/DATABASE.md не меняются. Архивы docs/history и docs/legacy сохранить.

## 11. Acceptance criteria и Definition of Done

Каждому пункту требуется ссылка на diff/test/report evidence.

- [ ] AC-01: tracked Multi-Control/OS input и два router удалены; исполняемых callers нет.
- [ ] AC-02: на Linux реальный app импортируется без DLL/hooks mocks; API/WS suites собираются и сохраняемые обязательные сценарии проходят.
- [ ] AC-03: все прежние method/path двух routers проверены и дают 404 с valid auth; auth не ослаблена.
- [ ] AC-04: arranger route/menu/view/store и уникальные переводы удалены; renderer build успешен, остальные страницы сохранены.
- [ ] AC-05: hooks main/preload/allowlist/shutdown calls удалены; IPC negative checks проходят, общий shutdown и прочие IPC сохранены.
- [ ] AC-06: общий src/cdp/**, browser/executor behavior сохранены; целевые regression tests проходят.
- [ ] AC-07: удалены только scope dependencies/scripts/ignore rules; оба locks согласованы, npm ci успешны, unrelated version drift нет.
- [ ] AC-08: удаление tests соответствует исключённым функциям; смешанные security/domain/API checks сохранены.
- [ ] AC-09: полный runner завершён на Linux; exit codes/сводки сохранены, baseline delta объяснена; нет необъяснённых регрессий.
- [ ] AC-10: schema, данные, profiles и версия не менялись; secrets/generated artifacts не включены.
- [ ] AC-11: docs отражают факты, относительные ссылки проверены, исторический baseline сохранён.
- [ ] AC-12: diff --check успешен; полный staged diff проверен; commit/push только scope, TASK SHA и result SHA сообщены.

Приёмка возможна при выполнении всех обязательных пунктов. Известные unrelated failures не подменяют AC-02/03/05/06. BLOCKED/частичная проверка не являются ACCEPTED. Критерии не изменять задним числом.

## 12. Координация и отчёт в чат

После передачи на исполнение подтвердить получение:

```text
[Разработчик][ACK][WMM-20260910-01][редакция 1]
Ветка: main.
TASK SHA: <полный SHA>.
Исходный HEAD: <SHA>.
Окружение: <Linux/Node/npm>.
```

При blocker:

```text
[Разработчик][BLOCKED][WMM-20260910-01]
TASK SHA: <SHA>.
Пункт: <AC/раздел>.
Факт: <file:line, команда, exit code/ошибка>.
Проверено: <что исключено>.
Нужно решение: <конкретный вопрос и рекомендуемый вариант>.
```

После commit/push:

```text
[Разработчик][READY_FOR_REVIEW][WMM-20260910-01][редакция 1]
Ветка: main.
TASK SHA: <полный SHA>.
Result SHA: <полный опубликованный SHA>.
Изменения: <API/UI/IPC/dependencies>.
Проверки: <команды, среда, exit codes, pass/fail/skip/errors>.
Baseline delta: <удалено / разблокировано / осталось / новое>.
Acceptance: <AC-01 … AC-12 с evidence>.
Отчёт: docs/DESKTOP_REMOVAL_RESULT.md.
Ограничения: <явно>.
```

Координатор проверяет весь diff от TASK commit до result SHA и доказательства. Затем передаёт собранный CHANGES_REQUESTED или ACCEPTED. Доработки в scope не требуют нового пользовательского разрешения на каждый commit/push. Сообщение «готово» без SHA и evidence недостаточно.

## 13. Риски, альтернативы и откат

| Риск | Мера |
|---|---|
| Удалить общий CDP вместе с manager | Разделение каталогов/callers и сохраняемые browser/profile-tabs/cookie tests |
| Оставить hooks IPC/shutdown | Проверка всей цепочки, поведенческий preload test |
| Потерять mixed security tests | Удалять только assertions исчезнувших модулей |
| Улучшить цифры уменьшением suites | Отдельно показать deleted tests и успешные разблокированные API/WS |
| Случайные npm upgrades | Compare exact versions/integrities двух locks |
| Вскрыть старые API defects | Воспроизведение, связь с diff, BLOCKED при обязательном незакрытом результате |
| Потерять данные при диагностике | Только temporary fixtures, без рабочих DB/cleanup/global kill |

Platform guard вместо удаления отклонён: функция исключена из продукта и сохранит ненужные зависимости. Полное удаление Electron вместе с BrowserRuntime отклонено как расширение независимых подсистем. Исправление всех baseline failures — отдельная работа.

Миграций данных нет. При необходимости откат — отдельный согласованный revert commits реализации с повторным npm ci по восстановленным locks. Пользовательские данные не трогаются. Reset/force push и автоматический rollback запрещены. Новые копии удалённого кода в legacy-каталогах не создавать.
