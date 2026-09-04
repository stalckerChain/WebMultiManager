# MultiManager

AI-Driven Web Automation Platform — кроссплатформенный антидетект-браузер с графическим интерфейсом и локальным REST API / WebSocket для автономных ИИ-агентов (аналог AdsPower) на базе C++ ядра CloakBrowser.

> **Полная спецификация:** [TS.md](./TS.md) · [TS_INTEGRATION.md](./TS_INTEGRATION.md) (интеграция stAuto0)
> **Текущая задача и план:** [TASK.md](./TASK.md)

## Что нового

- **[Chore] Синхронизация backend-зависимостей root и GUI (версия не менялась)** — устранено расхождение production-зависимостей канонического backend `src/`: в `gui/package.json` выровнены 4 диапазона до root (`express-rate-limit ^8.5.2`, `zod ^4.4.3`, `pino-pretty ^13.1.3`, `socks ^2.8.9`), `gui/package-lock.json` перегенерирован и фиксирует те же версии, что root lock (`8.6.2` / `4.4.3` / `13.1.3` / `2.8.9`). Схема `NODE_PATH -> app.asar/node_modules` и код backend не менялись. Добавлен regression-тест `tests/unit/dependency-alignment.test.js` (диапазон + exact-версия для каждого root production-пакета, без `npm install`). Проверка: целевые тесты `3/3` + `copy-backend`/`core-manager` `18/18`, полный `npm test` `1664 passed`, `git diff --check` чист, собраны `gui/release/MultiManager Setup 1.6.2.exe` и `gui/release/MultiManager 1.6.2.exe` + `win-unpacked`, упакованный backend отвечает `/health {"status":"ok"}`.
  ✅ `gui/package.json`, `gui/package-lock.json`, `tests/unit/dependency-alignment.test.js`, `TASK.md`

- **[Feature] Обновление задач расписания из матрицы** — рядом с «Сохранить как расписание» добавлена кнопка «Обновить расписание»: выбор ячеек матрицы → актуальный список расписаний (название + количество задач) → подтверждение заменяет набор задач существующего расписания, не меняя имя, время, дни, активность, лимит и `template_run_id`. Замена одной SQLite-транзакцией, при `processing` — `409 PROCESSING` без изменений, будущие слоты не трогаются. В таблице расписаний — отдельный столбец «Количество задач» (`total_tasks` в `GET`/`POST`/`PUT /api/schedules`), в форме редактирования — справочное read-only поле; при создании расписания из матрицы по умолчанию отмечены все семь дней недели. Миграция БД не требовалась, версия не менялась.
  ✅ `src/db/queries.js`, `src/api/schedules.js`, `gui/src/renderer/stores/automation.js`, `gui/src/renderer/views/AutomationMatrix.vue`, `gui/src/renderer/views/AutomationScheduler.vue`, `gui/src/renderer/i18n/ru.json`, `gui/src/renderer/i18n/en.json`, `gui/src/renderer/i18n/zh.json`, `tests/integration/api-schedules.test.js`, `tests/unit/gui-scheduler.test.js`, `tests/unit/gui-matrix-selection.test.js`, `docs/API.md`, `TASK.md`

- **[SECURITY] Полная изоляция тестовых данных от dev-базы** — любой штатный `npm test` / `test:api` / `test:all` теперь не открывает `%APPDATA%/MultiManager/app.db` и не трогает пользовательские профили/прокси/кошельки. Тесты работают в отдельном временном `data directory` (`os.tmpdir()/mm-test-...`) с ранним Vitest `setupFiles` bootstrap, уникальным каталогом на worker/process, guarded cleanup с process-local ownership и централизованным fail-safe в `src/core/data-dir.js` с дополнительным DB guard в `src/db/test-data-guard.js`. `test:api` переведён на `vitest run tests/integration/api-real.test.js`, `test:all` — на один `vitest run --reporter=verbose`, прямой `node` запуск удалён. Regression покрывает sentinel DB, параллельные suite, CWD-независимость, lifecycle child-процессов, ownership cleanup и корректный restore env. Версия не менялась.
  - **[FIX] Конечный child-process supervisor и cleanup:** завершение подтверждается только событием `close`; timeout tree-kill имеет отдельный deadline и диагностирует зависший callback. Concurrent/CWD и temporary Vitest projects удаляются только после подтверждённого закрытия child, а preparation/cleanup ошибки сохраняются вместе с PID, stdout/stderr и путём сохранённого каталога.
  - **[FIX] Финальная Windows-приёмка test isolation:** parent resources проходят единый lifecycle finalizer; primary/spawn/kill/cleanup errors объединяются без потери diagnostics; unclosed child сохраняет все связанные абсолютные paths; concurrent fault matrix проверяет preparation, spawn A/B, non-zero, unclosed и cleanup failures. Прямой ESLint для ESM test-файлов поддержан отдельным test-only override. Проверено `57/57` isolation regressions, `1649` полных тестов (`5` opt-in skipped), отсутствие оставшихся child processes и полное совпадение read-only SHA-256 snapshots dev profiles/proxies/settings/projects/extensions до и после `npm test`, `test:api` и `test:all`.
  ✅ `vitest.config.js`, `tests/helpers/test-data-dir.js`, `tests/setup/test-data-isolation.setup.js`, `src/core/data-dir.js`, `src/db/test-data-guard.js`, `src/db/index.js`, `src/core/extensions-path.js`, `package.json`, `tests/unit/test-data-isolation.test.js`

- **[FEAT] Синхронизация кликов и Ctrl+R, амплитуда курсора, ручной стенд в Multi-Control** — мышь в slave попадает в одинаковую viewport-точку mapped вкладки, `Ctrl+R`/`Ctrl+Shift+R` перезагружают активные mapped вкладки, боковая амплитуда кривой Безье уменьшена примерно втрое.
  - **Единые viewport-координаты мыши**: `InputCapture` сохраняет `clientX/clientY` (плюс диагностические `pageX/pageY`, `button`/`clickCount`); `MultiController` использует `max(0, round(clientX/clientY))` во всех mouse-путях (`_processMove`, `onMousePressed`/`onMouseReleased`, `_broadcastMouse`, target smoother перед `flush()`). Stale scroll другой вкладки, `windowPositions`, monitor coordinates и device pixel ratio на клики/hover не влияют. Событие без двух конечных координат пропускается (`mouseEventsSkippedInvalidViewport`), fallback на `pageX/pageY` запрещён.
  - **Ввод идёт только в mapped session активной вкладки**: удалён legacy-fallback на первую/default session — при `activeMasterTab === null` или отсутствии mapping mouse/keyboard/char/scroll безопасно пропускаются (info/default tab не затрагивается).
  - **Mapped reload Ctrl+R / Ctrl+Shift+R**: `/os-keyboard` распознаёт физическую клавишу R по `event.key`/`event.code` (независимо от раскладки), запускает `reloadActiveSlaves` fire-and-forget и сразу возвращает `{ok:true, action:'reload'}` — `Page.reload` ровно в mapped session каждого slave (без default/info fallback), ошибка одного slave не блокирует остальные (`Promise.allSettled`), master не reload-ится (обрабатывает сочетание нативно). `R keyUp`, пока Ctrl нажат, не форвардится. Корректные CDP keyboard modifiers (integer bitmask Alt=1/Ctrl=2/Meta=4/Shift=8), transport-only поля (`sourcePid`, boolean-флаги, `altGr`) в CDP не уходят.
  - **Уменьшенный spread кривой Безье**: `MouseSmoother` передаёт `spreadOverride = clamp(distance, 2, 200) * (1/3)` в `path()` — боковая амплитуда примерно втрое меньше; `moveSpeed`, profiles, timestamp scheduling, backpressure, resampling и точный `flush()` перед кликом не меняются.
  - **Ручной стенд**: `tests/manual/multi-control-input-grid.html` — автономная страница без CDN для проверки движения курсора (overlay-marker показывает промежуточные точки Безье), обеих систем координат и persistent click highlights до reload.
  - API-контракт, схема БД, GUI, native keyboard hook, зависимости и версия не менялись.
  ✅ `src/os-input/input-capture.js`, `src/multi-control/index.js`, `src/multi-control/mouse-smoothing.js`, `src/multi-control/cdp-manager.js`, `src/api/multi-control.js`, `tests/manual/multi-control-input-grid.html`, `tests/unit/os-input.test.js`, `tests/unit/mouse-smoothing.test.js`, `tests/unit/cdp-manager.test.js`, `tests/unit/multi-control.test.js`, `tests/unit/multi-control-api.test.js`, `docs/MULTI-CONTROL.md`, `TASK.md`

- **[FEAT] Надёжная синхронизация wheel и scroll в mapped вкладках Multi-Control** — вращение колеса мыши в master теперь прокручивает соответствующие slave-вкладки двумя каналами: (1) **wheel → `Input.dispatchMouseEvent('mouseWheel')`** в mapped session каждого slave (browser-native hit testing прокручивает document или внутренний контейнер/SPA-панель под курсором, включая прокрутку без изменения `window.scrollY`); (2) **absolute document scroll** (`window.scroll` → `window.scrollTo(x, y)`) остаётся отдельным каналом коррекции для выравнивания после clamp/layout и программного scroll.
  - **Wheel-канал**: `SYNC_EVENT_SCRIPT` несёт `clientX/clientY`, `deltaX/deltaY`, `deltaMode` и модификаторы (Ctrl+wheel = zoom); `InputCapture` нормализует delta ровно один раз (deltaMode 0/1/2 → ×1/×16/×800); `controller.onWheel` шлёт `mouseWheel` только в mapped session (fallback на default/info запрещён даже при `activeMasterTab === null`); один wheel → максимум один dispatch на slave.
  - **Готовность execution context**: сессии ждут default `executionContextId` (`waitForDefaultExecutionContext`, 1000 мс + 20 retry по 50 мс); scroll до готовности контекста не теряется — применяется последняя generation; stale context очищается и повторяется.
  - **Навигация без повторного `Page.navigate`**: target, созданный с expected URL, и identity candidate не навигируются повторно; существующий mapping проверяет текущий URL через HTTP `/json`; `navigateToSession` ждёт новый context по revision.
  - **Console fallback** (`Runtime.consoleAPICalled`) передаёт фактический `sessionId` — wheel/scroll события разрешаются в правильный master target.
  - API-контракт, схема БД, GUI, native keyboard hook и зависимости не менялись; версия не менялась.
  ✅ `src/multi-control/cdp-manager.js`, `src/os-input/input-capture.js`, `src/api/multi-control.js`, `src/multi-control/index.js`, `tests/unit/cdp-manager.test.js`, `tests/unit/multi-control.test.js`, `tests/unit/multi-control-api.test.js`, `docs/MULTI-CONTROL.md`, `TS.md`

- **[FIX] Регрессии жизненного цикла вкладок Multi-Control** — устранены две критичные регрессии синхронизации вкладок: после `Ctrl+W` активные вкладки slave больше не перескакивают на первые, а соответствия вкладок не сдвигаются; Zerion URL с `windowType=tab` (включая onboarding `popup.*.html?...appMode=onboarding#/onboarding/...`) синхронизируется как обычная extension-вкладка с заменой runtime ID под каждый slave, а не как popup.
  - **Master registry и slave mappings разделены**: `tabIndex` — реестр известных master-target IDs (`registerMasterTab`); `unmapSlaveTab` удаляет только одну slave-связь (не трогает реестр/активный tab); `removeMasterTab` атомарно удаляет master при подтверждённом закрытии. Потеря отдельного slave-target не меняет master lifecycle.
  - **Ctrl+W — двухфазное идемпотентное закрытие**: `prepareMasterTabClosure` фиксирует соседей (`nextTabId || prevTabId`) и копию slave targets до закрытия, `finalizeMasterTabClosure` удаляет master и запускает один 500-мс fallback-таймер, отменяемый реальным activation-событием. Повторные/переставленные destroy-callbacks безопасны.
  - **Активация только по реальному focus**: `Target.targetInfoChanged` (изменение URL/title) больше не считается активацией; активный tab меняется только по binding `tabActivated`/вводу в target.
  - **Позиционный mapping удалён**: slave-табы сопоставляются только в операциях с известным `masterTargetId` (pair-sync, popup reconciliation, recovery) по identity (тип + нормализованный URL), а не по `targetSessions.size - 1`.
  - **Семантическая классификация extension**: `new-tab` / `http` / `zerion-tab` (`windowType=tab`, `appMode=onboarding`, `#/onboarding/`) / `zerion-popup` / `other-extension`; имя файла `popup.*.html` не переопределяет явный `windowType=tab`.
  - **Pair-sync детерминирован**: `masterTabStates` (url/type/revision) + `pendingTabSyncs` (один Promise на пару) + `createdSyncTargets`; переход `new-tab → onboarding` не создаёт второй slave-target (blank навигируется на переведённый URL). HTTP discovery/attach — максимум 3 попытки с интервалом 200 мс.
  - API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.6.2** (не выпускалась отдельно).
  ✅ `src/api/multi-control.js`, `src/multi-control/index.js`, `src/multi-control/cdp-manager.js`, `tests/unit/multi-control-api.test.js`, `tests/unit/multi-control.test.js`, `tests/unit/cdp-manager.test.js`, `docs/MULTI-CONTROL.md`, `TASK.md`

- **[Feature] Улучшения интерфейса профилей и автоматизации (1.6.2)** — в матрице добавлены кнопка «Выбрать все» и чекбоксы в заголовках активных проектов: выбираются/снимаются только разрешённые ячейки текущего списка, учтены серверное состояние и локальные overrides; исправлена семантика `allowed_profile_ids` (`[]` = никто не разрешён, `undefined` = все). На страницах профилей и прокси bulk-панели теперь всегда видимы и disabled без выбора строк. На главной странице добавлен столбец EVM/Email (две строки) с кликабельным копированием в буфер обмена (placeholder не копируется, ошибка показывается сообщением), рядом с запуском/остановкой появилась кнопка «Редактировать» (пункт Edit убран из dropdown). Строки 1/6/11 текущего списка выделены лёгким полупрозрачным фоном в Profiles, Proxies, Matrix и строках профилей внутри раскрытых runs. В runs отображается длительность `HH:mm:ss` (running обновляется каждую секунду, финальные состояния — по `completed_at - started_at`). Заголовок формы редактирования профиля показывает актуальное имя `Edit Profile: <имя>`. Версия — **1.6.2**.

- **[Feature] Фиксированные шапки таблиц и случайный запуск профилей (1.6.1)** — `AutomationMatrix.vue` — `scroll.y='calc(100vh - 300px)'` (sticky шапка без `overflow-auto`), `Profiles.vue` — `thead th { sticky top-0 z-2 }` в `calc(100vh - 260px)` контейнере, `AutomationRuns.vue` — `max-h-[calc(100vh-300px)] overflow-auto` + `thead th sticky top-0 z-10`. `src/executor/index.js:processQueue()` — сбор `candidates` по `global_parallel_limit`/`per-run`/`activeProfiles` и `Math.random()` выбор для sequential/parallel/multi-run, `tests/unit/executor-queue.test.js` — sequential random-not-FIFO и parallel `maxConcurrent=2`. Версия — **1.6.1**.

- **[Feature] Scheduler, Run Templates и глобальная очередь профилей (1.6.0)** — добавлены независимые шаблоны run (`template`), планировщик `HH:MM` + `days_of_week 0..6` с DST-обработкой, `scheduled_runs` (`scheduled/processing/executed/missed/dismissed/failed`) и retry 1/5/15 мин, глобальная очередь по `global_parallel_limit` (2 по умолчанию, 1..20) с `RunExecutor` на profile-group и освобождением после success/error/spawn-failure/cancel. Создание расписания — `POST /api/schedules` из выбранных пар или `template_run_id` (транзакция), `PUT /:id` меняет время/дни/`is_active`/`parallel_limit`, `DELETE` удаляет future `scheduled` и `missed→dismissed`, `GET /missed`, `POST /:schedule_id/runs/:id/execute|dismiss`. Destructive миграция с backup и `integrity_check`, удаление `logs/runs`. Scheduler polling 15с, восстановление `processing` после рестарта, генерация `missed` с лимитом 100, WebSocket `scheduled_run_update`/`schedule_update`, GUI `AutomationScheduler` и missed-modal с пагинацией. Версия — **1.6.0**.

- **[Feature] Shift-выделение диапазона в Automation → Matrix** — в `AutomationMatrix.vue` добавлен `lastSelectedKey` и обработчик `handleCellClick` с копированием состояния anchor на весь прямоугольный диапазон. Обычный клик переключает одну доступную ячейку и запоминает anchor; `Shift+клик` копирует состояние anchor (включено/выключено) на диапазон между anchor и текущей ячейкой по `filteredProfiles` и активным проектам, с фильтрацией `allowed_profile_ids`, валидацией anchor по текущему отображению и поиску, без изменения API/БД. `a-checkbox` обёрнут в `<span @click>` и `@change` удалён для исключения двойного переключения. Тесты `gui-matrix-selection.test.js` — 12 сценариев диапазона (границы, обратное направление, `allowed_profile_ids`, Shift без anchor, невалидный anchor после фильтрации, копирование выключения). Версия — **1.5.1**.

- **[Feature] Retry и дублирование runs** — в `Automation → Runs` для каждого run доступны две операции независимо от статуса: «Повторить невыполненные» (копирует только задачи со `status != 'success'`) и «Дублировать» (копирует все задачи). Новый run создаётся `pending` с `pending` задачами, без переноса `exit_code`/`log_file_path`/`attempts`/`error_message`/`started_at`/`completed_at`; исходный run не меняется и не запускается автоматически. Форма модалки предзаполняется `Run YYYY-MM-DD HH:mm` и `parallel_limit=1` (редактируется, пустое имя → авто-имя). Создание атомарно в транзакции; при пустом наборе `retry`/`duplicate` → `400` без частичных данных, несуществующий run → `404`. Новые endpoint-ы `POST /api/runs/:id/retry` и `POST /api/runs/:id/duplicate` (валидация `runCreateSchema`, `parallel_limit` 1..50). GUI — `AutomationRuns.vue` (кнопки с `@click.stop`, единый modal), `stores/automation.js` (`retryRun`/`duplicateRun`), i18n `ru/en/zh`. Версия — **1.5.1**.

- **[FIX] Надёжная синхронизация popup Zerion в Multi-Control** — устранено появление обычных вкладок `chrome-extension://...` вместо нативных popup-окон Zerion при задержке открытия popup в slave (нативный target антидетекта не приходит через CDP WS, master обнаруживается через HTTP `/json` polling 300мс). Сохранена синхронизация мыши и поведение для обычных `http(s)` вкладок, включая `_blank` и `window.open`.
  - `src/api/multi-control.js`: локальные helper `getChromeExtensionInfo`/`getZerionRuntimeIdForProfile`/`classifyMasterUrl` — распознаётся только `chrome-extension://`, runtime ID через `resolveRuntimeId(extPath, profileDir)` из `profile.extensions` конкретного профиля (`getBrowserDataDir`), сопоставление `extension ID` + `pathname` (query/hash игнорируются), любой `chrome-extension://` без совпадения ID/пути не считается Zerion-popup (ошибки чтения профиля/JSON/`resolveRuntimeId` — не классифицировать как popup, лог без секретов, кэш `runtimeIdCache` 5с); `_findNativeSlaveTab(slaveId, expectedUrl)` — для Zerion polling 2–3с шаг 200мс (`POPUP_INITIAL_WAIT_MS`/`POPUP_POLL_INTERVAL_MS`) через `getHttpTabs`, исключает уже замапленные `tabMapping` для slave, принимает только `page` чей URL совпадает с Zerion ID конкретного slave и `pathname` master-popup (случайная `http(s)` вкладка не принимается), для `http(s)` сохранено короткое ожидание 2×150мс; `syncNewMasterTab` — трёхветочная классификация (подтверждённый Zerion-popup — длительное ожидание + reconciliation без `createTab`, нераспознанный `chrome-extension://` — warning без `createTab`, `http(s)` — `createTab`→`attach`→`map`), параллельное ожидание для slave через `Promise.all`, долгое ожидание не блокирует `discoverActiveTab`/`/os-keyboard` Enter (Zerion `sync` fire-and-forget); reconciliation через `pendingPopupReconciliations` (проверка на `discoverActiveTab` 300мс + 5.5с после таймаута для 5+с задержек под нагрузкой), `attach` + in-place remap `tabMapping.get(masterTargetId).set(slaveId, newTargetId)` без `unmap`+`map` (сохраняет `tabIndex`), cleanup закрывает только явно ошибочный fallback (`createdPopupFallbackTargets` или URL-совпадение ID+pathname), идемпотентно, очистка в `/stop`/`/slave/remove` вместе с `pendingSync`/`attachedMasterTabs`; `onNewTab`/`onTabAttached` для slave не маппят `chrome-extension://` target по `tabIndex`; `tabIndex` для обычных табов сохранён.
  - Тесты: `tests/unit/multi-control-api.test.js` (+14 тестов: delayed popup >300мс без `createTab`, Enter не блокируется <1с в т.ч. полная цепочка `/os-keyboard`, случайная `http` не принимается за popup, timeout без вкладки, нераспознанный `chrome-extension://` после ошибки `resolveRuntimeId` без `createTab`, обычный `_blank` с `createTab`, reconciliation после 5+с, late popup заменяет ошибочный fallback с `closeTarget`, idempotency, wrong ID/pathname не мапится, in-place remap сохраняет `tabIndex`, parallel wait).
  - API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.5.1**.

- **[Feature]** Исправлен ввод в «Синхронизаторе» (Multi-Control). При вводе printable-символа в master символ больше не дублируется в slave: `keyDown` для печатных клавиш не отправляется через `Input.dispatchKeyEvent`, символ идёт единственным текстовым каналом `charInput → Input.insertText` (корректные символы любой раскладки, Shift, AltGr, dead keys). Ввод из slave-окна (и любых других окон) больше не рассылается: каждое событие клавиатуры (`keyDown`/`keyUp`/`charInput`) несёт PID foreground-окна-источника, а `/api/multi-control/os-keyboard` рассылает в slave только события из master-профиля (`pq.getById(masterId)?.pid`). Управляющие символы C0/DEL (`\b`, `\t`, `\r`, `\x7f`), которые `ToUnicodeEx` возвращает для Backspace/Tab/Enter/Delete, текстом не считаются — Backspace/Delete/Tab/Enter форвардятся как клавиши (в slave нет «квадратиков»), управляющие key events отправляются с очищенным `text`. Browser shortcuts (Ctrl+T/W/N), Ctrl+1, Meta, обычный Alt, Shift и AltGr сохраняют прежнее поведение. API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.5.1**.

- **[Feature]** Снижена задержка движения курсора в «Синхронизаторе» (Multi-Control) и исправлена синхронизация прокрутки. Входящие `mousemove` от мастера троттлятся (интервал 16 мс, стратегия `latest-event-wins`, только движение — клики/клавиатура/scroll не задерживаются); параметры MouseSmoother адаптируются к числу slave (1–2: `stepInterval=8/maxPoints=60`, 3–4: `12/40`, 5+: `16/30`, `moveSpeed=5` стабилен); устаревшие точки пропускаются без повторного пересчёта траекторий. Исправлена формула координат slave — без двойного вычитания scroll. Прокрутка синхронизируется по фактическому документному скроллу мастера: authoritative источник — событие `window.scroll` (абсолютные `window.scrollX/scrollY` после изменения прокрутки, частые события коалесцируются), а не wheel и не сумма дельт; wheel — только диагностика и не запускает скролл. Применение в slave — через CDP `Runtime.callFunctionOn('window.scrollTo(x, y)')` с `executionContextId` сессии (без fallback `Runtime.evaluate`); неуспешное применение фиксируется диагностическим счётчиком, состояние slave фиктивным значением не подменяется; после стабилизации серии фактический scroll slave перечитывается. `Runtime.enable` отправляется для всех сессий (включая slave с `enableInput: false`). API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.5.1**.

- **[Feature]** Отображение имени профиля в окнах синхронизатора. В `Window Preview` и `Detected Windows` вместо системного заголовка окна Chromium (например, `Untitled - Chromium`) теперь показывается имя профиля из MultiManager. Для Windows при формировании `GET /api/window-arranger/windows` строится lookup `PID -> имя` по запущенным профилям (`profiles.name`, при пустом имени — `profiles.id`), PID окна из Win32-скрипта сопоставляется с lookup, и ответ окна содержит `windowTitle` (исходный системный заголовок) и `name` (имя профиля; при отсутствии сопоставления — `windowTitle`). Поле `id` остаётся HWND-дескриптором, поэтому `Focus`, `Grid` и `Cascade` не изменены; новые поля `pid`/`profileId`/`profileName` в ответ не добавляются. Linux/macOS (fallback системного имени) и фильтры crash/restore и минимального размера не изменены. API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.5.1**.

- **[Feature]** Информационная вкладка профиля при запуске. При старте профиля (`POST /api/browser/:id/start`) в браузере открывается вкладка с локальной HTML-страницей `http://127.0.0.1:<port>/profile-info/<profileId>`, заголовок которой равен имени аккаунта. Если после стартовых операций (автологин/нормализация вкладок) осталась пустая вкладка `about:blank` — страница открывается в ней (без создания лишней вкладки), иначе создаётся новая. Публичный loopback-endpoint `GET /profile-info/:profileId` (подключён до `authMiddleware`, без авторизации и rate limiter) возвращает только 8 согласованных полей: имя, email, `wallet_evm_address`, `wallet_sol_address`, X username, Discord username, IP и локацию прокси; отсутствующие значения — placeholder «Не указано», неизвестный профиль — 404. Секреты (пароли, токены, email, proxy credentials, fingerprint seed) не включаются в HTML, JSON и логи; URL вкладки и текст ошибки CDP не логируются. Порт берётся из `req.socket.localPort` start-запроса — работает при нестандартном порте MultiManager; сбой открытия вкладки не переводит запущенный профиль в failed (записывается warning). Режимы ручного и automation/MM запуска (включая legacy-`stAuto0`) не изменены. API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.5.1**.

- **[Feature]** Graceful shutdown Chromium через CDP `Browser.close`. При остановке браузера (`POST /api/browser/:id/stop`, `POST /api/browser/shutdown`) первой выполняется CDP-команда `Browser.close` на browser-level WebSocket (таймаут 2 сек, без `sessionId` и `Target.attachToTarget`), чтобы Chromium сам корректно закрыл вкладки и сбросил persistent storage, включая WAL-журналы SQLite (`Cookies`, Local Storage). После CDP-попытки — ожидание завершения процесса до 8 сек; при таймауте graceful-сигнал (Unix `SIGTERM` / Windows `taskkill /PID <pid> /T` без `/F`), затем force kill (`SIGKILL` / `taskkill /T /F`). На Windows после `taskkill` без `/F` всегда выдерживается фиксированное ожидание 2–3 сек (Chromium может игнорировать WM_CLOSE). Ошибка/отсутствие CDP не блокируют fallback; повторный stop/shutdown для одного профиля игнорируется (`stoppingProfiles`). API-контракт, схема БД, зависимости и версия не менялись. Версия — **1.5.1**.

- **[Feature]** Сохранение браузерных сессий и импорт cookies через CDP. Файловая запись `<user-data-dir>/Default/Cookies` (Netscape-текст в SQLite-базу Chromium) удалена — ручные cookies профиля больше не повреждаются и не заменяются при запуске. Таблица `cookies` теперь является очередью одноразового импорта: после запуска браузера записи применяются через CDP `Network.setCookies` на browser-level WebSocket (без `sessionId`), применение подтверждается через `Network.getAllCookies` по ключу `(domain, path, name)` (без сравнения `value`), и только подтверждённые записи удаляются из очереди по своим DB `id`. При ошибке CDP записи не удаляются и повторяются при следующем запуске. Старт браузера не прерывается ошибкой инъекции; значения cookies не логируются. Экспорт запущенного профиля получает актуальные cookies через CDP `Network.getAllCookies`; экспорт остановленного профиля возвращает только оставшиеся в очереди записи. Схема БД не менялась. Версия — **1.5.1**.

- **[Feature]** Сохранение сгенерированного fingerprint при редактировании профиля. После нажатия `Generate Fingerprint` новый полный fingerprint (seed, User-Agent, разрешение, cores, memory) остаётся в форме и сохраняется в БД по кнопке `OK` одной операцией обновления без повторной генерации; при следующем запуске CloakBrowser получает новый seed через существующий аргумент `--fingerprint=`. Отмена формы не меняет профиль. Смена платформы без `Generate` сохраняет прежнее поведение: backend автоматически генерирует новый fingerprint для новой платформы. Обычное редактирование имени, proxy, тегов и аккаунтов не сбрасывает fingerprint-поля. Схема БД не менялась. Версия — **1.5.1**.

- **[UX]** Столбец `Action` на главной странице профилей перемещён сразу после столбца `Name`: итоговый порядок — `#`, `Name`, `Action`, `Proxy`, `Proxy Status`, `Fingerprint`, `Status`. Поведение кнопок и выпадающего меню не изменено. При запуске профиля CloakBrowser больше не показывает стандартное уведомление `Restore pages?`: в стартовые аргументы добавлен штатный Chromium-флаг `--disable-session-crashed-bubble` (применяется ко всем профилям независимо от proxy, расширений и `run_id`). Профильные данные, session- и crash-файлы не удаляются. Версия — **1.5.1**.

- **[Feature]** Автологин кошелька при ручном запуске профиля. При вызове `POST /api/browser/:id/start` **без `run_id`** (ручной запуск с главной страницы) выполняется preflight: если у профиля заданы непустые `wallet_evm_address` и `wallet_password`, браузер автоматически логинится в Zerion; перед автологином и после него (включая ошибку) все page-вкладки закрываются и остаётся одна чистая вкладка `about:blank`. Если хотя бы одно wallet-поле отсутствует — автологин не выполняется, вкладки всё равно нормализуются. Ошибка автологина не останавливает браузер: пишется в профильный лог без пароля, EVM-адреса и URL. Automation-запуск с `run_id` ручной автологин не вызывает. Операция нормализации вкладок (`resetToSingleBlankTab`) реализована в `src/cdp/profile-tabs.js` в одном CDP-сеансе: `devtools://`-вкладки не закрываются, WebSocket закрывается в `finally`, URL не логируются; после закрытия вкладок операция дожидается их фактического удаления (опрос `Target.getTargets`), т.к. `Target.closeTarget` подтверждает только приём команды, а уничтожение таргета асинхронно. Версия — **1.5.1**.

- **[Feature]** Нормализация и дедупликация прокси. `host` нормализуется перед сравнением и записью: удаляются начальные/конечные пробелы (`trim`) и значение приводится к нижнему регистру (`toLowerCase`); в БД сохраняется нормализованный `host`. Дубликат определяется по нормализованной паре `host:port`. `POST /api/proxies` сохраняет только нормализованный host и отклоняет дубль (HTTP 409). `POST /api/proxies/import` применяет ту же нормализацию и дедупликацию, включая повторяющиеся строки внутри одного входного списка. `PUT /api/proxies/:id` теперь проверяет конфликт по нормализованной паре до изменения: при занятом `host:port` возвращается HTTP 409 «Прокси с таким host:port уже существует» и запись не изменяется; обновление записи на её собственный нормализованный `host:port` допустимо. Проверка находит и старые ненормализованные записи (`LOWER(TRIM(host))`) без миграции. Версия — **1.5.1**.

- **[Feature]** На вкладке «Прокси» добавлены массовые операции распределения прокси: **«Распределить используемые прокси»** (уникальные прокси, назначенные аккаунтам) и **«Распределить все прокси»** (все прокси из БД). Операция двухфазная: сначала все кандидаты последовательно проверяются (с ротацией, как в ручной проверке), затем показывается подтверждающее окно со статистикой (проверено/рабочих/нерабочих прокси и число аккаунтов), и только после подтверждения назначения обновляются одной транзакцией. Распределение случайное по циклам: внутри цикла прокси не повторяются, после исчерпания список рабочих прокси восстанавливается. Обрабатываются все аккаунты, включая без прокси и запущенные (перезапуск браузера не выполняется). При отсутствии рабочих прокси назначения сохраняются. Новые API: `POST /api/proxies/distribute/preview`, `POST /api/proxies/distribute`. Credentials прокси не возвращаются. Версия — **1.5.1**.

- **[Feature]** Вкладка `Window Arranger` переименована в **«Синхронизатор»** и перенесена в меню сразу после «Профили». Управление Sync (выбор Master / Stop Sync) перенесено из `Profiles` в синхронизатор и размещено в верхнем ряду рядом с кнопками расположения окон. Добавлены массовые операции с вкладками всех запущенных профилей через общий CDP-слой (`src/cdp/profile-tabs.js`, порт из `getCdpPort`): **«Закрыть все вкладки»** (для каждого профиля создаётся `about:blank`, затем закрываются остальные page-вкладки; созданная вкладка не трогается) и **массовое открытие ссылок** (многострочное поле, по вкладке на каждую непустую ссылку в каждом running-профиле). Ошибка одного профиля/ссылки не останавливает остальные; GUI показывает итоговую сводку. Работает поверх активного Sync без пересечения target/mapping. URL не логируются. Новые API: `POST /api/window-arranger/close-all-tabs`, `POST /api/window-arranger/open-links`. Версия — **1.5.1**.

- **[Security]** Полностью удалено шифрование секретных полей (master key / master password / keytar) и связанный runtime-gate. Секреты профилей и прокси сохраняются и читаются как обычные значения (plaintext): перезапуск или переустановка приложения больше не блокируют редактирование. Удалены crypto-эндпоинты, раздел «Безопасность» в Settings и зависимость `keytar`. Легаси-default пароля кошелька удалён (незаполненное значение — `NULL`). Версия — **1.5.0**.

- **[UX]** Удаление профилей, прокси, расширений и проектов теперь требует обязательного подтверждения: модальное окно с предупреждением и чекбоксом «Я понимаю, что удаление необратимо». Без установленного чекбокса кнопка `OK` недоступна и DELETE-запрос не отправляется. Единый переиспользуемый компонент `ConfirmDeleteModal.vue` (компактная ширина ~420px, прокрутка длинного списка внутри окна). При массовом удалении профилей запущенные профили исключаются заранее: перечисляются с причиной и не удаляются, остальные удаляются одним окном, после операции показывается результат «Удалено/пропущено».

- **[UX]** На странице прокси добавлена колонка `#` с последовательной нумерацией строк в порядке отображения (UI-индекс, продолжается между страницами с учётом выбранного размера страницы; в БД и API не сохраняется).

- **[UX]** Выбор размера страницы (10/20/50/100) в таблицах профилей и прокси больше не сбрасывается на 20. Размер сохраняется в `localStorage` отдельно для профилей (`multimanager.profiles.pageSize`) и прокси (`multimanager.proxies.pageSize`) и восстанавливается при перезапуске; при повреждённом значении используется 50.

- **[UX]** При запуске профиля с нерабочим прокси показывается видимое уведомление с именем профиля — «Профиль «{имя}» не запущен: прокси недоступен.» (ранее ошибка писалась только в консоль DevTools).

- **[Интеграция]** Первый запуск `init_wallet4browser.py` для мигрированных профилей: runtime ID Zerion запрашивается **после** запуска браузера (retry ≤5 попыток, интервал 500 мс, общий deadline 3 c); fallback по имени каталога (`klghhnkeealcohjjanjjdaeeggmfmlpl`) удалён; при недоступности ID скрипт завершается с ошибкой и закрывает браузер; HTTP-сессии MM в `BaseBrowser` закрываются (`_launch_via_multimanager()`, `close()`, `login_zerion()`).

- **[Интеграция]** `GET /api/internal/profile-storage` — MultiManager отдаёт фактический каталог профилей (с учётом `MULTIMANAGER_DATA_DIR`); миграция stAuto0 (`migrate_profile_dirs.py`) копирует профили в `<profiles_dir>/<UUID>/BrowserData` вместо устаревшего `CloakManager/profiles`.

История изменений по версиям — в [CHANGELOG.md](./CHANGELOG.md).

## Обновление

- **MultiManager** обновляется **только вручную** пользователем: скачайте новый установщик/портативную сборку и запустите её. Приложение не проверяет update-серверы, не скачивает и не устанавливает обновления автоматически.
- **CloakBrowser** обновляется отдельно — `npx cloakbrowser update` (см. раздел «CloakBrowser» ниже).

## Архитектура и технологический стек

Монорепозиторий (Full-Stack Desktop Application):

- **Core (бэкенд):** Node.js, Express, SQLite (`better-sqlite3`, WAL+ACID), Pino, WebSocket (`ws`). Работает в фоновом режиме, управляет БД, отпечатками, процессами CloakBrowser и задачами автоматизации.
- **GUI (фронтенд):** Electron, Vue 3 (Composition API), Ant Design Vue, Tailwind CSS, Pinia, Vue Router, i18next.
- **Python-фреймворк (stAuto0):** Playwright + cloakbrowser. Чистая Web3-автоматизация (квесты, дроп-охота, мультиаккаунтинг). Отдельный проект, данные через API. См. [TS_INTEGRATION.md](./TS_INTEGRATION.md).

### Системная интеграция

- **Main / Renderer IPC:** безопасное межпроцессное взаимодействие через `contextBridge` с полной изоляцией (`contextIsolation: true`, `nodeIntegration: false`).
- **Dynamic Port Allocation:** автозапуск бэкенда с автоматическим сканированием свободных портов в диапазоне `3000–3100`.
- **System Tray:** закрытие окна скрывает приложение в трей; полное завершение — только через трей.
- **Automation Matrix (v2.0.0):** матрица Проекты×Профили с чекбоксами, групповые запуски (runs), история.
- **WebSocket:** реалтайм-статусы профилей, аутентификация через `?token=`.
- **Автообновление Electron отсутствует** — обновление MultiManager выполняется вручную.

## Структура проекта

```
MultiManager/
├── TS.md                     # ТЕХНИЧЕСКОЕ ЗАДАНИЕ
├── TS_INTEGRATION.md         # ТЗ интеграции stAuto0 с MultiManager
├── CHANGELOG.md              # История изменений по версиям
├── ToDo.md                   # Реестр нереализованного функционала
├── TASK.md                   # Текущая задача разработки
├── package.json              # Зависимости бэкенда и скрипты
├── vitest.config.js          # Vitest
├── src/                      # БЭКЕНД (Core-движок)
│   ├── index.js              # Точка входа (постоянный API-токен из system_config)
│   ├── core/                 # Express app, WebSocket
│   ├── api/                  # REST API (auth, profiles, proxies, cookies, browser, ...)
│   ├── executor/             # RunExecutor (spawn, parallel limit)
│   ├── db/                   # SQLite (WAL, schema, queries)
│   ├── fingerprint/          # Генератор отпечатков
│   ├── proxy/                # Парсинг, чекер, ротация прокси
│   ├── cookie/               # Инжекция/экспорт сессий
│   ├── typing/               # Human-like Typing (CDP)
│   ├── multi-control/        # Синхронизация окон
│   ├── os-input/             # Захват ввода (CDP + C++ WH_KEYBOARD_LL)
│   ├── logger/               # Pino (core.log + profile_[ID].log)
│   └── utils/
├── gui/                      # ФРОНТЕНД (Electron + Vue 3)
│   ├── package.json          # Зависимости GUI
│   ├── vite.config.js
│   ├── tailwind.config.js
│   └── src/
│       ├── main/             # Electron Main Process
│       │   ├── index.js      # Окно, IPC, graceful shutdown
│       │   ├── tray.js       # Системный трей
│       │   ├── core-manager.js # Fork Core, динамические порты
│       │   ├── browser-manager.js # CloakBrowser check/install
│       │   ├── keyboard-hooks.js # OS-level keyboard hooks
│       │   └── pty.js        # PTY-терминал (IPC tail -f)
│       ├── preload/          # Контекстный мост IPC
│       ├── shared/errors.js  # Коды ошибок
│       └── renderer/         # Vue 3 App (views, components, stores, i18n)
└── tests/                    # Vitest
    ├── unit/                 # Unit-тесты
    └── integration/          # Интеграционные тесты
```

## Быстрый старт (разработка)

```bash
# Установка зависимостей
npm install
cd gui && npm install && cd ..

# Сборка нативного addon (hooks.node для OS keyboard hooks)
npm run build:native

# Запуск (Electron GUI + Core бэкенд автоматически)
npm run dev

# Прогон тестов
npm test
```

## API-токен

API-токен хранится постоянно:

1. Приоритет источников: `--api-token=...` → env `API_TOKEN` → сохранённый `system_config.api_token` → генерация нового (только при отсутствии сохранённого).
2. В обычном режиме токен генерируется один раз при первом запуске, сохраняется в БД и переиспользуется при перезапусках.
3. Ручной standalone-запуск с override:

```bash
API_TOKEN=YOUR_SECRET_TOKEN node src/index.js
# или с портом: API_TOKEN=YOUR_SECRET_TOKEN PORT=3005 node src/index.js
```

Токен копируется из статус-бара GUI; ротация доступна в Settings → **Regenerate API Token**.

## CloakBrowser

```bash
npx cloakbrowser install   # Установка
npx cloakbrowser info      # Версия и путь
npx cloakbrowser update    # Обновление (отдельно от MultiManager)
```

GUI автоматически проверяет наличие CloakBrowser при первом запуске.

## Сборка Windows Installer / Portable

```bash
# Предварительно собрать нативный addon
npm run build:native

# Собрать GUI
cd gui && npm install && npm run build
# Результат: gui/release/
#   MultiManager Setup 1.x.x.exe  — NSIS installer
#   MultiManager 1.x.x.exe        — Portable (single file)
```

Production-сборка выполняется без публикации: `npm run build -- --publish never`. Публикация release-артефактов — только вручную, по инструкциям [docs/DEPLOY.md](./docs/DEPLOY.md) и [docs/CICD.md](./docs/CICD.md).

## Скрипты

| Скрипт | Описание |
|--------|----------|
| `npm run dev` | Бэкенд с авто-рестартом (`node --watch`) |
| `npm start` | Production запуск Core |
| `npm test` | Все Vitest-тесты |
| `npm run test:api` | Интеграционный API-тест |
| `npm run test:all` | Vitest + API-тест |
| `npm run build:native` | Сборка hooks.node (node-gyp rebuild) |
| `npm run lint` | ESLint для src/ |
| `npm run typecheck` | TypeScript-проверка |

## Интеграция с ИИ-Агентами (API Руководство)

Все запросы содержат `Authorization: Bearer <TOKEN>`.

### 1. Запуск профиля

```
POST http://127.0.0.1:{PORT}/api/browser/{profile_id}/start
```

**Ответ:**
```json
{
  "status": "success",
  "profile_id": "8f3b201a-cb41-4c12-8671-50e50f3b4d11",
  "pid": 14208,
  "cdp_port": 9331,
  "ws_endpoint": "http://127.0.0.1:9331"
}
```

> **Примечание:** `ws_endpoint` содержит реальный CDP-порт CloakBrowser (динамический). Статус профиля переходит в `running` только после обнаружения CDP-порта.

### 2. Подключение (Python / Playwright)

```python
import asyncio
from playwright.async_api import async_playwright

async def run_ai_agent():
    ws_endpoint = "http://127.0.0.1:9331"  # реальный CDP-порт из /start

    async with async_playwright() as p:
        browser = await p.chromium.connect_over_cdp(ws_endpoint)
        context = browser.contexts[0]
        page = context.pages[0] if context.pages else await context.new_page()

        await page.goto("https://realsite.com")
        print(await page.title())
        await browser.close()

asyncio.run(run_ai_agent())
```

### 3. Human-like Typing (CDP)

```
POST http://127.0.0.1:{PORT}/api/browser/{profile_id}/type
Content-Type: application/json
{ "text": "MySecretPassword123" }
```

**Ответ:** `{ "status": "success" }`

### 4. Multi-Control API

| Метод | Путь | Описание |
|-------|------|----------|
| `GET` | `/api/multi-control/status` | Текущее состояние |
| `POST` | `/api/multi-control/start` | Активация `{ "masterId": "uuid" }` |
| `POST` | `/api/multi-control/stop` | Остановка |
| `POST` | `/api/multi-control/slave/add` | Добавить slave |
| `POST` | `/api/multi-control/slave/remove` | Удалить slave |
| `GET` | `/api/multi-control/cdp-status` | Статус CDP |
| `POST` | `/api/multi-control/focus-windows` | Окна на передний план |
| `POST` | `/api/multi-control/os-keyboard` | Приём OS-level хуков |

### 5. Массовый импорт профилей

```
POST http://127.0.0.1:{PORT}/api/profiles/batch
Content-Type: application/json
{
  "accounts": [
    { "name": "Worker #1", "platform": "windows", "timezone": "Europe/Berlin" },
    { "name": "Worker #2", "platform": "macos", "timezone": "Asia/Tokyo" }
  ]
}
```

**Ответ (201):** Массив созданных профилей (одна транзакция, автооткат при ошибке).

### 6. Полный цикл

```python
import requests, asyncio
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:3000"
HEADERS = {"Authorization": "Bearer YOUR_TOKEN"}

# 1. Создаём профиль
profile = requests.post(f"{BASE}/api/profiles", headers=HEADERS, json={
    "name": "AI Worker #1", "platform": "windows"
}).json()

# 2. Запускаем браузер
start = requests.post(f"{BASE}/api/browser/{profile['id']}/start", headers=HEADERS).json()
ws = start["ws_endpoint"]

# 3. Подключаемся и работаем
async def work():
    async with async_playwright() as p:
        browser = await p.chromium.connect_over_cdp(ws)
        page = browser.contexts[0].pages[0]
        await page.goto("https://example.com")
        await browser.close()

asyncio.run(work())

# 4. Останавливаем
requests.post(f"{BASE}/api/browser/{profile['id']}/stop", headers=HEADERS)
```

## Директории хранения данных

| Платформа | Путь |
|-----------|------|
| Windows | `%APPDATA%/MultiManager/` |
| macOS | `~/Library/Application Support/MultiManager/` |
| Linux | `~/.config/MultiManager/` |

### Структура:

- `app.db` — SQLite (WAL). Профили (AES-256-GCM), прокси, куки, projects, runs, run_tasks, system_config.
- `profiles/{UUID}/BrowserData/` — сессии Chromium.
- `extensions/` — установленные расширения Chrome.
- `logs/core.log`, `logs/profile_[ID].log` — логи.
- `backups/` — бэкапы app.db (rolling 7 дней).

## Коды ошибок API

| Код | Описание |
|-----|----------|
| 200 | Успешный запрос |
| 201 | Ресурс создан |
| 400 | Неверный запрос (валидация) |
| 401 | Не авторизован |
| 404 | Ресурс не найден |
| 409 | Конфликт (профиль запущен/остановлен) |
| 412 | Прокси недоступен |
| 500 | Внутренняя ошибка сервера |
| 502 | Ошибка ротации прокси / CDP порт не найден |

## Документация

| Файл | Описание |
|------|----------|
| [TS.md](./TS.md) | Полное ТЗ MultiManager |
| [TS_INTEGRATION.md](./TS_INTEGRATION.md) | ТЗ интеграции stAuto0 |
| [ToDo.md](./ToDo.md) | Реестр нереализованного функционала |
| [TASK.md](./TASK.md) | Текущая задача разработки |
| [CHANGELOG.md](./CHANGELOG.md) | История изменений |
| [docs/DATABASE.md](./docs/DATABASE.md) | Схема БД (таблицы, индексы, триггеры) |
| [docs/API.md](./docs/API.md) | REST API Reference |
| [docs/API.en.md](./docs/API.en.md) | REST API Reference (English) |
| [docs/API.zh.md](./docs/API.zh.md) | REST API Reference (中文) |
| [docs/DEPLOY.md](./docs/DEPLOY.md) | Сборка и развёртывание |
| [docs/CICD.md](./docs/CICD.md) | CI/CD пайплайн |
| [docs/MULTI-CONTROL.md](./docs/MULTI-CONTROL.md) | Архитектура синхронизации окон |

## Лицензия

ISC
