# Multi-Control Sync

Синхронизация действий между мастер-профилем и slave-профилями через CDP (Chrome DevTools Protocol).

## Архитектура

```
CDP SYNC_EVENT_SCRIPT (инжектится в master page)
  ↓ Runtime.addBinding('__MM_SYNC_BIND__')
  ↓ DOM events + window scroll + visibilitychange → window.__MM_SYNC_BIND__(JSON)
  ↓ cdpManager.onEvent(profileId, event, sessionId)
  ├── event.type === 'tabActivated' → _handleMasterActivation(targetId)
  │                                   → отменяет post-close fallback-таймеры
  │                                   → controller.setActiveMasterTab(targetId)
  │                                   → _syncActiveTabToSlaves → activateAndFocusTarget
  ├── event.type === 'wheel' → controller.onWheel()
  │                           → CDP Input.dispatchMouseEvent('mouseWheel')
  │                           → mapped session каждого slave (browser-native hit testing)
  ├── event.type === 'scroll' → controller.scrollTo()
  │                            → _runScrollLoop → _applyDocumentScroll
  │                            → CDP Runtime.callFunctionOn(window.scrollTo) → slave windows
  ├── other master-input events → _handleMasterActivation(targetId)
  │                 → inputCapture.injectFromCdp()
  ↓ MultiController → broadcast → _getSlaveSession(slaveId)
  ↓ CDP Input.dispatch* → slave windows

Активация вкладки происходит ТОЛЬКО по реальному focus-событию master
(binding 'tabActivated' через visibilitychange) или по вводу в конкретный
master-target. `Target.targetInfoChanged` (изменение URL/title) НЕ является
активацией и игнорируется в cdp-manager.
```

## Режимы работы

### CDP-based синхронизация (mouse/wheel/scroll)
- Мышь: движение, клик
- Скролл: два канала — (1) wheel → `Input.dispatchMouseEvent('mouseWheel')` в mapped session (container/SPA scroll, browser-native hit testing), (2) authoritative document scroll из фактического `window.scroll` → `window.scrollTo(x, y)` (выравнивание/clamp, программный scroll)
- Навигация: master переходит → slave следует
- Переключение вкладок: активация в master → активация в slaves
- Клавиатура через CDP **удалена** — единственный источник клавиатуры — native hook (см. ниже)

### Native hooks (WH_KEYBOARD_LL) — единственный источник клавиатуры
- C++ addon перехватывает ВСЕ клавиши на уровне ОС через `WH_KEYBOARD_LL`
- HTTP POST → `/api/multi-control/os-keyboard`
- Единственный источник событий для browser chrome (адресная строка, tab bar)
- Единственный источник клавиатуры для **всех** вводов (в т.ч. DOM-элементы) — CDP-клавиатура из SYNC_EVENT_SCRIPT удалена
- Перехватывает browser shortcuts (Ctrl+T, Ctrl+W, etc.)
- **Double dispatch устранён**: клавиша уходит в slave ровно один раз
- **Источник фильтруется по PID foreground-окна (v0.18.0):** каждое событие (`keyDown`/`keyUp`/`charInput`) несёт `sourcePid` — PID foreground-окна на момент события. `/os-keyboard` сравнивает его с PID master-профиля (`pq.getById(masterId)?.pid`) и рассылает в slave только ввод из master; ввод из slave/других окон считается локальным и не рассылается

## Tab Mapping (1:N) — реестр master и slave mappings разделены

### Структуры данных

```
tabMapping = Map<masterTargetId, Map<slaveId, slaveTargetId>>  // slave mappings
tabIndex   = Array<masterTargetId>                              // РЕЕСТР известных master-табов
newMasterTabs = Set<masterTargetId>                             // новые/discovered табы без mapping
```

- `tabMapping` — связь master-таба с slave-табами (1:N). Потеря последней slave-связи НЕ удаляет master из реестра.
- `tabIndex` — реестр известных master-target IDs (порядок регистрации). Используется только как реестр и для сохранения соседей при закрытии; **никогда** не участвует в доказательстве identity slave-target.
- `registerMasterTab(masterTargetId)` — идемпотентно добавляет ID в `tabIndex`.
- `mapTab(masterTargetId, slaveId, slaveTargetId)` — вызывает `registerMasterTab` + создаёт/обновляет slave-связь.
- `unmapSlaveTab(masterTargetId, slaveId)` — удаляет ровно одну slave-связь; `tabIndex`, `activeMasterTab` и `newMasterTabs` не трогает.
- `removeMasterTab(masterTargetId)` — атомарно удаляет все mappings, запись из `tabIndex` и признак нового таба; новый активный таб НЕ выбирает (это делает слой api: post-close fallback либо реальное activation событие).
- `getSlaveTabForMaster(masterTargetId, slaveId)` — получить slave-вкладку.
- `getTabIndex(masterTargetId)` / `getActiveTabIndex()` — индекс таба в реестре.
- `_getSlaveSession(slaveId)` — найти CDP-сессию slave через `activeMasterTab` → `tabMapping`. Fallback на первую/default session запрещён ВСЕГДА: пока активный master-tab неизвестен (`activeMasterTab === null`) или mapping не восстановлен, возвращается `null` (ввод mouse/keyboard/char/scroll безопасно пропускается, увеличиваются счётчики skipped; info/default tab не затрагивается).

**Инвариант:** закрытие slave-target не меняет master lifecycle (реестр, активный tab); master-target удаляется из реестра только при подтверждённом закрытии самого master либо при `stop()`.

## Ключевые эндпоинты

### POST /api/multi-control/start
Запуск multi-control с указанным мастер-профилем.

### POST /api/multi-control/stop
Остановка multi-control.

### POST /api/multi-control/slave/add
Добавление slave-профиля.

### POST /api/multi-control/slave/remove
Удаление slave-профиля.

### POST /api/multi-control/os-keyboard
Обработка системных клавиш (Ctrl+T, Ctrl+W).

### POST /api/multi-control/window-position
Установка позиции окна для slave.

## Источники событий (Event Sources)

Система получает события из двух независимых источников:

### CDP SYNC_EVENT_SCRIPT (DOM-события + tabActivated)
- Инжектится в master page через `Page.addScriptToEvaluateOnNewDocument`
- Ловит DOM-события: mousemove, mousedown, mouseup, wheel (основной канал прокрутки), click
- Ловит authoritative scroll: `window.addEventListener('scroll', …)` → абсолютные `scrollX: window.scrollX`, `scrollY: window.scrollY` (после изменения прокрутки)
- Ловит `visibilitychange` → при `document.hidden === false` эмитит `tabActivated`
- `tabActivated` → `Runtime.bindingCalled` → `onEvent` → `targetId = targetBySid.get(sessionId)` → `setActiveMasterTab(targetId)` → `_syncActiveTabToSlaves` → `activateAndFocusTarget`
- Активация Slaves происходит **только** через `tabActivated` (Master реально переключился на вкладку). Фоновое создание вкладок (middle-click, контекстное меню) не триггерит синхронизацию
- **Не ловит** события в browser chrome: адресная строка, tab bar, меню
- `tabActivated` не вызывает `injectFromCdp()` (фокус синхронизируется через CDP, не через OS input)
- Остальные события идут через `injectFromCdp()` → `controller.onMousePressed/onMouseMoved`; `wheel` → `controller.onWheel()`; `scroll` → `controller.scrollTo()`
- **Wheel — основной канал прокрутки (v0.20.0):** обработчик wheel шлёт `{clientX, clientY, deltaX, deltaY, deltaMode, ctrlKey/altKey/shiftKey/metaKey, scrollX, scrollY}`. `InputCapture` нормализует delta ровно один раз (deltaMode 0/1/2 → ×1/×16/×800, отсутствующий → 0, ненумерические → 0) и эмитит `wheel`; `controller.onWheel` диспатчит `Input.dispatchMouseEvent('mouseWheel')` в mapped session каждого slave (viewport-координаты, modifiers bitmask Alt=1/Ctrl=2/Meta=4/Shift=8, `pointerType:'mouse'`), один wheel → один dispatch на slave; default/info fallback запрещён даже при `activeMasterTab === null`. Wheel не порождает synthetic scroll
- **keydown/keyup/charInput из скрипта удалены** — клавиатура не идёт по CDP

### Native hooks (WH_KEYBOARD_LL)
- C++ addon перехватывает ВСЕ клавиши на уровне ОС
- HTTP POST → `/api/multi-control/os-keyboard`
- Идёт напрямую в `controller.onKeyDown/onKeyUp/onCharInput` (минуя `inputCapture`)
- **Всегда активен**, включая ввод в адресной строке
- Шлёт `keyDown`/`keyUp` для ЛЮБЫХ клавиш, не только Ctrl+T/W
- Текст (`charInput`) вычисляется в addon'е через `ToUnicodeEx` с учётом раскладки, Shift, CapsLock и AltGr; шлётся отдельным событием только для печатных символов
- Каждое событие несёт `sourcePid` (PID foreground-окна, полученный в `KeyboardProc` один раз на событие, включая `keyUp`); `charInput` — тот же `sourcePid`
- `/os-keyboard` фильтрует по PID master до маршрутизации: события из slave/других окон возвращаются `{ ok: true, skipped: 'source-not-master' }` и не вызывают controller

### Текст с учётом раскладки (ToUnicodeEx)

При вводе в DOM-элементе печатный символ передаётся в slave через `Input.insertText` (`charInput`), а не через `Input.dispatchKeyEvent`. Это даёт:

- Корректные символы любой раскладки (ЙЦУКЕН, QWERTY, европейские с AltGr) — не зависит от `key`/`code` эмуляции
- Поддержка Shift, CapsLock и AltGr (правый Alt) — `altGr` отличает AltGr-символы от командных сочетаний Alt
- Композиция dead keys (`´` + `e` = `é`) — состояние dead key хранится в addon'е (`s_deadKeyVk`/`s_deadKeyPending`) и подаётся в следующий вызов `ToUnicodeEx`
- Командные сочетания (Ctrl/Meta/Alt без AltGr), непечатные клавиши и dead keys текстом **не** считаются — `charInput` для них не отправляется
- Управляющие символы C0/DEL (v0.18.0) текстом **не** считаются: `ToUnicodeEx` для Backspace/Tab/Enter/Delete может вернуть `\b`, `\t`, `\r`, `\x7f`. Проверка (одинаковая в `shouldSendCharInput` gui, `_isPlainText` native-hooks, `_isPrintableText` controller) отсекает `code < 0x20 || code === 0x7f`. Поэтому Backspace/Delete/Tab/Enter не идут через `Input.insertText` (в slave не появляется «квадратик»), а форвардятся как key events
- **Разделение каналов (v0.18.0):** printable `keyDown` не dispatch-ится в slave — символ идёт единственным каналом `charInput → Input.insertText`. Управляющие клавиши (Backspace, Delete, Tab, Enter, стрелки, Ctrl+…, Meta, обычный Alt) форвардятся через `Input.dispatchKeyEvent` с очищенным `text` (`text: ''`), чтобы CDP не вставил управляющий символ в DOM

### Double Dispatch (устранён, v0.16.0)

Ранее клавиши при вводе в DOM-элементе master page уходили в slave **дважды** (CDP-скрипт + native hook), что вызывало дублированный Enter в формах и двойную отправку.

**Решение:** CDP-клавиатура полностью удалена — `SYNC_EVENT_SCRIPT` больше не ловит `keydown`/`keyup`/`charInput`, `injectFromCdp` не эмитит клавиатурные события. Единственный источник клавиатуры — native hook `WH_KEYBOARD_LL` → `/api/multi-control/os-keyboard`. Клавиша уходит в slave ровно один раз.

### Scroll и wheel (v0.20.0) — два независимых канала

Прокрутка синхронизируется двумя каналами:

**1. Wheel → mapped `mouseWheel` (основной способ пользовательской прокрутки):**
1. `SYNC_EVENT_SCRIPT` вешает `document.addEventListener('wheel', …)`: шлёт `{ x, y, clientX, clientY, deltaX, deltaY, deltaMode, ctrlKey, altKey, shiftKey, metaKey, scrollX, scrollY }`. `preventDefault` не вызывается, поведение wheel в master не меняется.
2. `InputCapture._normalizeWheel` нормализует delta ровно один раз: `deltaMode === 0` — без изменений; `1` → ×16 CSS px; `2` → ×800; отсутствующий `deltaMode` → 0; ненумерические delta/coordinates → 0. После нормализации дальше передаётся `deltaMode: 0`.
3. `wireInputToController` регистрирует ровно один listener `wheel → controller.onWheel`; `unwireInputFromController` снимает его (start/stop/start не дублирует).
4. `controller.onWheel` для каждого slave: `_getSlaveSession(slaveId)` (mapped session active master tab; fallback на default/info запрещён даже при `activeMasterTab === null`), viewport-координаты `x = max(0, round(clientX))`, `y = max(0, round(clientY))` (не `pageX/pageY`, не позиции окон), CDP modifiers bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8), `Input.dispatchMouseEvent('mouseWheel', {x, y, deltaX, deltaY, modifiers, pointerType:'mouse'})`. Один wheel → максимум один `mouseWheel` на slave. Browser выполняет native hit testing и прокручивает document либо контейнер под курсором (container/SPA scroll, где `window.scrollY` не меняется).

**2. Authoritative document scroll (`window.scroll` → `window.scrollTo`) — отдельный канал коррекции:**
1. `SYNC_EVENT_SCRIPT` вешает `window.addEventListener('scroll', …)`: событие выполняется ПОСЛЕ изменения `window.scrollX/scrollY` и шлёт абсолютное состояние `{ scrollX: window.scrollX, scrollY: window.scrollY }` (`type: 'scroll'`). Частые scroll-события коалесцируются до последнего состояния (буфер `_scrollBuf`/`_scrollTimer`, THROTTLE 16мс).
2. `inputCapture.injectFromCdp` в `case 'scroll'` пробрасывает `scrollX/scrollY` как есть → `controller.scrollTo()`.
3. `scrollTo()` берёт абсолютное состояние мастера из события (без накопления дельт), `masterScroll = { scrollX, scrollY }`, для каждого slave инкрементирует `generation` + кладёт `pending` с последним состоянием (коалесцирование на стороне контроллера, backlog не накапливается).
4. `_runScrollLoop` → `_applyDocumentScroll` применяет document scroll только через CDP `Runtime.callFunctionOn('function(x, y) { window.scrollTo(x, y); }', [{ value: scrollX }, { value: scrollY }])` в mapped сессии slave. `mouseWheel` для document scroll не используется.
5. Если browser после wheel создаёт настоящий `window.scroll`, wheel сначала прокручивает slave нативно, затем absolute correction устанавливает итоговую позицию — это не двойное накопление (correction использует абсолютное состояние).

Wheel не создаёт synthetic `scroll`; для container scroll события `window.scroll` нет — результат обеспечивает только mapped `mouseWheel`.

**Готовность default execution context (v0.20.0):**
1. Каждая CDP-сессия хранит `executionContextId`, `executionContextRevision` (начало `0`) и `contextWaiters: Set` (создаются во всех путях: initial attach, auto-attach, `_attachToTarget`, `attachToExistingTarget`).
2. `Runtime.executionContextCreated` (default) — записать ID, `revision += 1`, разрешить и удалить все waiters. `Runtime.executionContextDestroyed` — очистить ID только если совпал, waiters не разрешать. `Runtime.executionContextsCleared` — очистить ID, waiters не разрешать. Main-frame `Page.frameNavigated` — очистить ID до re-injection, revision сохраняется.
3. `waitForDefaultExecutionContext(profileId, sessionId, {timeoutMs, afterRevision})` — немедленно возвращает готовый context (ID числовой и revision > afterRevision либо afterRevision не задан); иначе регистрирует waiter; при новом context возвращает `{executionContextId, revision}`; по timeout — `null`; waiter удаляется по resolve/timeout; при disconnect/target destruction/stop все waiters завершаются `null`.
4. `_applyDocumentScroll` вызывает `waitForDefaultExecutionContext(…, {timeoutMs: 1000})`; после await повторно проверяет активность controller, существование slave, что session всё ещё является mapped session active master tab, и `st.generation === pending.generation`. Timeout при актуальной generation → pending возвращается в `st.pending`, повторная попытка через 50 мс (макс. 20 на generation, затем `scrollSyncDiscarded`). `scrollToSession` при context-lost очищает только совпавший `executionContextId` и возвращает `{applied:false, reason:'context-lost'}` → те же retry-правила.

**Навигация без повторного `Page.navigate` (v0.20.0):**
- `navigateToSession(profileId, sessionId, url)` асинхронный: сохранить `beforeRevision` → `Page.navigate` → `executionContextId = null` → дождаться `waitForDefaultExecutionContext(…, {afterRevision: beforeRevision})` → `{navigated:true, contextReady}`.
- Pair-sync (`_applyPairState`/`_applyMapping`): identity candidate и target, созданный с expected URL, получают только attach/map (без `Page.navigate`); существующий mapping сравнивает текущий URL через HTTP `/json` (совпал → не навигировать, иначе ровно одна `navigateToSession`); new-tab blank при смене master на реальный URL навигируется один раз; `contextReady:false` → pair outcome `retry` (существующие 3 попытки по 200 мс).

**Console fallback (v0.20.0):** `Runtime.consoleAPICalled` передаёт фактический `sessionId` в `onEvent` (как `Runtime.bindingCalled`); API разрешает master-target только через `targetBySid.get(sessionId)`, unknown session безопасно пропускается.

`_toSlaveCoords(pageX, pageY, slaveId)` удалён. Mouse hit-testing использует единые viewport-координаты `clientX/clientY` через helper `_viewportCoords(params)`:

```
x = max(0, round(clientX))
y = max(0, round(clientY))
```

Одна и та же пара применяется для каждого slave. `slaves.get(slaveId).scroll`, `masterScroll`, `windowPositions` и device pixel ratio в mouse hit-testing НЕ участвуют (scroll остаётся отдельным authoritative каналом `window.scrollTo`). Событие без двух конечных `clientX/clientY` пропускается с debug-счётчиком `mouseEventsSkippedInvalidViewport` — fallback на `pageX/pageY` запрещён (иначе dispatch ушёл бы в левый верхний угол).

Lifecycle мыши:

```
master clientX/clientY
  -> controller throttle/latest-event-wins
  -> MouseSmoother.setTarget(clientX, clientY)
  -> промежуточные Input.dispatchMouseEvent('mouseMoved')
  -> flush() перед press/release
  -> mousePressed/mouseReleased в точной конечной точке
```

Отдельный synthetic `click` не добавляется: браузер slave формирует click из пары `mousePressed + mouseReleased`. Debug-счётчики dispatch: `mouseDispatchApplied`, `mouseDispatchSkippedNoMapping`, `mouseEventsSkippedInvalidViewport`.

### Mapped reload (Ctrl+R / Ctrl+Shift+R)

Native hook шлёт `Ctrl+R` в `/api/multi-control/os-keyboard`; route распознаёт физическую клавишу R по нормализованному `event.key`/`event.code` (независимо от раскладки), после проверки `sourcePid === masterPid`:

- `Ctrl+R` (без Alt/Meta) → `reloadActiveSlaves({ ignoreCache: false })`;
- `Ctrl+Shift+R` → `reloadActiveSlaves({ ignoreCache: true })` (hard reload без cache).

`R keyDown` НЕ передаётся в обычный `controller.onKeyDown()`. Route запускает mapped reload fire-and-forget и сразу возвращает `{ok:true, action:'reload'}` — не блокирует native-hook HTTP request долгим CDP timeout. `R keyUp`, пока Ctrl нажат, не форвардится (славы не получают несбалансированный keyUp); редкий обратный порядок отпускания не требует глобального состояния клавиш.

`reloadActiveSlaves({ignoreCache})`:
1. Фиксирует текущий `activeMasterTab`.
2. Для каждого slave получает session через `_getSlaveSession(slaveId)` — только mapped session активной вкладки, без default/info fallback.
3. Slave без mapping пропускается (`reloadSkippedNoMapping`).
4. `cdp.reloadSession(profileId, sessionId, {ignoreCache})` отправляет `Page.reload` ровно в эту session; существующий `Page.frameNavigated` lifecycle переустанавливает binding.
5. Ошибки изолируются через `Promise.allSettled`; отказ одного slave не блокирует остальные.
6. Master не reload-ится — master Chromium обрабатывает сочетание нативно.

Debug-счётчики: `reloadRequests`, `reloadApplied`, `reloadSkippedNoMapping`, `reloadFailed`. Route-level special handling `Ctrl+T`/`Ctrl+W` и controller-level block `Ctrl+N` сохраняются.

### Уменьшенный spread кривой Безье (spreadFactor = 1/3)

`MouseSmoother.setTarget()` вызывает `path()` из ghost-cursor со стандартным spread (clamp distance 2..200 CSS px). Для менее «дёрганой» траектории и боковой амплитуды примерно втрое меньше вычисляется:

```
distance = hypot(target.x - from.x, target.y - from.y)
defaultSpread = clamp(distance, 2, 200)
spreadOverride = defaultSpread * spreadFactor   // spreadFactor default 1/3
```

`spreadOverride` передаётся в `path({ moveSpeed, useTimestamps, spreadOverride })`. `moveSpeed = 5`, stepInterval/maxPoints profiles (8/12/16, 60/40/30), timestamp scheduling, backpressure `maxLagMs`, `_resamplePoints()` и точный `flush()` перед кликом не меняются.

### Локальный HTML-стенд для ручной проверки

`tests/manual/multi-control-input-grid.html` — автономная страница без CDN/network/build step, открывается как `file:///...` во всех профилях. Большая регулярная сетка с фиксированным размером клетки (64 CSS px), страница выше viewport, sticky HUD (clientX/clientY, pageX/pageY, row/column, последний клик, счётчик кликов). На `mousemove` показывает overlay-marker (pointer-events:none) в `clientX/clientY` — в slave маркер двигается от синтетических CDP `mouseMoved` и показывает промежуточные точки Безье. Клики persistent-подсвечивают клетку до reload; предыдущие highlights не снимаются; localStorage не используется.

## Создание новых вкладок (Tab Creation)

### Ctrl+T (актуально)
1. Native hook перехватывает Ctrl+T через WH_KEYBOARD_LL
2. HTTP POST → `/api/multi-control/os-keyboard`
3. **Браузер мастера открывает вкладку нативно** — бэкенд НЕ вызывает `Target.createTarget` через CDP (антидетект-браузер игнорирует `e.preventDefault()`, поэтому CDP-создание приводило к дублированию табов)
4. HTTP `/json` polling (`discoverActiveTab()`) и auto-attach (`onNewTab`) регистрируют новый master-target (`registerMasterTab`) и запускают pair-sync
5. Pair-sync (`masterTabStates` + `pendingTabSyncs`, один Promise на пару `masterTargetId:slaveId`):
   - для служебного URL (`about:blank`, `chrome://newtab/`) в slave создаётся/находится один `about:blank` target и маппится;
   - при переходе `new-tab → реальный URL` (например, Zerion onboarding) уже созданный blank-target навигируется на актуальный URL (второй target НЕ создаётся);
   - identity-based reconciliation: существующий незамапленный target принимается только если найден ровно один кандидат с ожидаемым типом и нормализованным URL; ноль/два+ кандидата → создание одного target;
   - **Не активирует таб в слейвах** — активация произойдёт только когда Master реально переключится на новый таб (событие `tabActivated` через `visibilitychange`)

### `_blank` ссылки и `window.open` (РАБОТАЕТ через HTTP /json polling + tabIndex, v0.10.0)

**Проблема:** Антидетект-браузер не экспортирует нативно-открытые табы через CDP WebSocket:
- `Target.setAutoAttach` не работает → `Target.attachedToTarget` не приходит
- `Target.targetCreated` не приходит для нативно открытых табов
- `Target.getTargets()` через WS не возвращает такие табы

**Решение (v0.9.0):** HTTP DevTools endpoint `GET /json` — другой кодовый путь Chromium, не зависящий от WS-подписок. Polling `/json` каждые ~300мс находит новые табы.

**Доработка (v0.10.0):** Поиск нативных табов слейва через `tabMapping` вместо `targetSessions`:

1. Пользователь кликает `_blank` → master открывает Tab B нативно. Событие мыши диспатчится в slave → slave тоже открывает Tab B' нативно
2. Polling `/json` на master через ≤300мс находит Tab B
3. `syncNewMasterTab(B)`:
   - Attach'ит Tab B (мастер)
   - Для каждого slave вызывает `_findNativeSlaveTab()`:
     - HTTP GET `/json` слейва
     - Сравнивает с `tabMapping` (НЕ с `targetSessions`) — таб есть в `/json`, но его ещё нет в `tabMapping` для этого slave → нативный таб
   - Если найден — `attachToExistingTarget` + `mapTab(B, slaveId, B')`
   - Если нет (тайминг) — `createTab` + `attachToExistingTarget` + `mapTab(B, slaveId, B'')`
4. Активация в Slaves произойдёт только когда Master реально переключится на Tab B (событие `tabActivated`)

**Клики по `_blank` больше не перехватываются в sync-script** — мёртвый код удалён (0 срабатываний в логах).

### Zerion popup (`chrome-extension://`) — надёжная синхронизация (v0.19.0)

**Проблема:** Новые native target'ы антидетект-браузера не всегда приходят через CDP WebSocket. Master обнаруживается через HTTP `/json` polling каждые 300 мс, после чего `syncNewMasterTab()` ищет соответствующий target в каждом slave. Старая `_findNativeSlaveTab()` делала только 2 попытки с паузой 150 мс и выбирала любую немапленную page-вкладку. Если popup Zerion в slave открывается позже, `syncNewMasterTab()` вызывала `Target.createTarget` через `createTab`, CDP создавала обычную вкладку с `chrome-extension://...` вместо нативного popup-окна расширения. Поздний native target мог быть обработан `onNewTab`/`onTabAttached` по `tabIndex`, что приводило к неверному mapping и дубликату.

**Решение:**

1. **Распознавание popup:** локальные helper'ы в `src/api/multi-control.js` (`getChromeExtensionInfo`, `getZerionRuntimeIdForProfile`, `classifyMasterUrl`). Распознаётся только URL вида `chrome-extension://...`. Runtime ID получается из `profile.extensions[0]` через `resolveRuntimeId(extPath, profileDir)` для конкретного профиля (`getBrowserDataDir`). Для классификации master используется runtime ID master-профиля, для поиска в slave — runtime ID именно этого slave и `pathname` из URL master-popup. Сопоставляются `extension ID` + `pathname` (query/hash игнорируются). Любой `chrome-extension://` без совпадения ID/пути не считается Zerion-popup. Ошибки чтения профиля/JSON/`resolveRuntimeId` обрабатываются безопасно (не классифицировать как popup, лог без секретов).

2. **`_findNativeSlaveTab(slaveId, expectedUrl)` разделена на два режима:**
   - *Zerion-popup:* polling ~2–3 сек, шаг 150–250 мс (`POPUP_INITIAL_WAIT_MS=2500`, `POPUP_POLL_INTERVAL_MS=200`), в каждой попытке `getHttpTabs(slaveId)`, исключаются уже замапленные `tabMapping` для этого slave, принимается только `page`-target, чей URL совпадает с Zerion extension ID конкретного slave и `pathname` из master URL. Случайная немапленная `http(s)`-вкладка не принимается.
   - *Обычные `http(s)`*: сохраняется текущая логика (2 попытки, 150 мс) для `_blank`/`window.open`.

3. **`syncNewMasterTab()` — трёхветочная классификация:**
   - *подтверждённый Zerion-popup:* длительное ожидание native popup в каждом slave параллельно (`Promise.all`), **никогда не вызывает `cdpManager.createTab()`**, после нахождения — `attachToExistingTarget` + `mapTab` + фокус; если не найден до таймаута — предупреждение, без создания заменяющей вкладки, регистрация в `pendingPopupReconciliations` для reconciliation;
   - *нераспознанный `chrome-extension://`:* также не передаётся в `createTab`, только предупреждение;
   - *`http(s)`*: текущий fallback `createTab` → `attach` → `map` сохранён.
   - Ожидание для разных slave выполняется параллельно, один медленный профиль не блокирует других. Долгое ожидание не блокирует `discoverActiveTab()` и путь `/os-keyboard` для Enter — `discoverActiveTab()` для Zerion запускает `syncNewMasterTab` асинхронно (fire-and-forget) и сразу завершается, Enter не ждёт 2–3 сек.

4. **Reconciliation и защита от гонок:**
   - Хранятся незавершённые popup-sync записи (`pendingPopupReconciliations` с `masterTargetId`, `pathname`, `slaveId`, `slaveRuntimeId`, `expiresAt` = initial + 5500 мс). Проверяются на каждом `discoverActiveTab` (300 мс) и после initial timeout ещё ~5 сек, чтобы поймать popup, открывшийся через 5+ сек под нагрузкой. При нахождении выполняется `attach`, in-place remap (`tabMapping.get(masterTargetId).set(slaveId, newTargetId)` — не `unmapTab`+`mapTab`, чтобы не сдвинуть `tabIndex` при единственном slave) и cleanup идемпотентно.
   - `onNewTab`/`onTabAttached` для slave не маппят `chrome-extension://` target по `tabIndex`. Поздний native popup ищется среди `pendingPopupReconciliations` и может заменить ошибочный fallback: если существующий mapping указывает на target с тем же extension ID + pathname и он был явно зарегистрирован как fallback в `createdPopupFallbackTargets` (или его URL совпадает с ожидаемым popup), он закрывается через `cdpManager.closeTarget()`, mapping заменяется in-place, native не закрывается. Вестись минимальное runtime-состояние созданных popup-target'ов, чтобы не закрыть обычный `_blank` или настоящий native popup.
   - Очистка `pendingPopupReconciliations` и `createdPopupFallbackTargets` вместе с `pendingSync`/`attachedMasterTabs` в `/stop` и `/slave/remove` (по `slaveId`). Операции идемпотентны при повторном `onNewTab`/`onTabAttached`/polling. Порядок `targetSessions` vs `tabMapping` учитывается.
   - `tabIndex` для обычных табов сохраняется, extension-target'ы исключены из index-based mapping (gaps не исправляются в рамках задачи).

### onNewTab для master/slave (актуально)

**Master:** `onNewTab` регистрирует master-target (`registerMasterTab`), помечает его новым (`markNewMasterTab`) и запускает pair-sync по актуальному URL. Активация в Slaves произойдёт только когда Master реально переключится на таб (`tabActivated` через `visibilitychange`). Это исключает ложную активацию при фоновом открытии вкладок.

**Slave:** позиционный маппинг через `targetSessions.size - 1` и `tabIndex[slaveIdx]` **удалён** — порядок CDP-сессий не совпадает с визуальным порядком вкладок и ломается после закрытий. Callback неизвестного slave-target только сохраняет уже созданную CDP-сессию в `targetSessions`; `tabMapping`/`tabIndex`/active tab он не изменяет. Сопоставление slave-target выполняется только в операциях с известным `masterTargetId`:

- pair-sync (`masterTabStates` + `pendingTabSyncs`);
- popup reconciliation с ключом `masterTargetId:slaveId`;
- recovery конкретного master-target.

Если slave-extension target совпадает с pending popup reconciliation — запускается `tryReconcileOnePending`; иначе target остаётся unmapped до identity-based reconciliation.

## Навигация (Navigation Sync)

Навигация master — это изменение URL вкладки, а не активация. `onNavigate` обновляет `masterTabStates` (URL/тип + revision) и запускает pair-sync: для каждого slave навигируется ровно один соответствующий target через `navigateToSession`.

- Для Zerion extension tab URL переводится под runtime ID конкретного slave (hostname заменяется, pathname/query/hash сохраняются).
- Если mapping отсутствует — выполняется ограниченное identity-based восстановление (HTTP `/json` либо создание target), и только затем навигация.
- **Первая/default-сессия (info-tab) НЕ используется как fallback** для неизвестного/unmapped master-target: при невозможности восстановления навигация безопасно пропускается и логируется.

## Dispatch клавиш (Key Dispatch)

### `_getSlaveSession(slaveId)`
```javascript
_getSlaveSession(slaveId) {
  // ТОЛЬКО mapped session текущего activeMasterTab. Fallback на первую/default
  // session запрещён ВСЕГДА: пока активный master-tab не известен или mapping
  // не восстановлен, возвращаем null — ввод безопасно пропускается.
  if (this.activeMasterTab) {
    const bySlave = this.tabMapping.get(this.activeMasterTab);
    if (bySlave) {
      const slaveTargetId = bySlave.get(slaveId);
      if (slaveTargetId) { return mapped; }  // маппинг есть → правильный таб
    }
    // Любой известный/новый/закрытый target без готового mapping:
    // НЕ откатываемся на первую session (это разрушило бы info-tab вводом).
    return null;
  }
  // activeMasterTab === null (активация ещё не происходила): ввод пропускается,
  // default/info session не используется.
  return null;
}
```

Для mouse/scroll/keyboard/charInput это означает: пока активный master-tab не известен или mapping не восстановлен, ввод безопасно пропускается (возвращается отсутствие сессии; увеличиваются счётчики `mouseDispatchSkippedNoMapping`/`scrollSyncDiscarded`), info/default tab не затрагивается.

**Сценарий "Enter в адресной строке Tab B (master)":**

1. Пользователь печатает URL в Tab B (адресная строка)
2. `activeMasterTab` = Tab A (последнее CDP-событие было из Tab A)
3. Native hook шлёт все символы + Enter в `/os-keyboard` → `onKeyDown`
4. `_getSlaveSession(slaveId)` → `activeMasterTab` = Tab A → маппинг → Tab A'
5. **Enter уходит в Tab A'** (не в Tab B')
6. `onNavigate` от Tab B → фолбэк `navigateTo` → Tab A'
7. **Итог:** Tab A' получает и Enter, и навигацию. Tab B' остаётся на `about:blank`.

### Почему "открывается новый таб" (визуально)

Возможные причины:
- Tab A' (старый таб) навигируется на URL вместо Tab B' — пользователь видит, что "правильный" таб (выглядящий как новый) не получил контент
- Enter, отправленный в Tab A', при определённых условиях (пустая страница, new tab page) может инициировать открытие ещё одного таба в Chrome
- Double dispatch (native hook + CDP) при вводе в DOM-элементе может отправить Enter дважды

## Решение v0.9.0: HTTP /json polling (актуальное)

**WS-based подход (v0.7.0–v0.8.1) не сработал для нативных табов:** антидетект-браузер не шлёт ни `Target.targetCreated`, ни `Target.attachedToTarget` для табов, открытых через `_blank` или адресную строку. `Target.getTargets()` через WS тоже не возвращает их.

**Рабочее решение — HTTP DevTools endpoint `GET /json` + tabIndex matrix:**

1. **Polling** `discoverActiveTab()` раз в 300мс (setInterval при старте)
2. Запрос `GET http://127.0.0.1:{cdpPort}/json` — **другой кодовой путь Chromium**, не зависящий от WS-подписок
3. Сравнение списка табов из `/json` с известными табами мастера
4. Вновь появившийся page-таб = новый активный (эвристика: браузер автофокусирует новый таб)
5. `syncNewMasterTab(targetId, url)`: attach мастера → поиск нативных slave-табов через `/json` + tabMapping → createTab (если не найдены) → mapTab (добавляет в tabIndex). **Не активирует** — активация отложена до `tabActivated`

**Поиск нативных slave-табов** (отличие от v0.9.2):
- Старая логика (v0.9.2): сравнивала `/json` с `targetSessions` слейва — проигрывала race condition с CDP auto-attach (нативный таб уже был в `targetSessions`, но не в `tabMapping`)
- Новая логика (v0.10.0): сравнивает `/json` с `tabMapping` для конкретного slave — находит таб, даже если auto-attach уже добавил его в `targetSessions`

## Закрытие вкладок и возврат фокуса (актуально)

### Ctrl+W — двухфазное идемпотентное закрытие

`prepareMasterTabClosure(masterTargetId)` (фаза 1, вызывается из `/os-keyboard`):
1. До любого закрытия фиксирует индекс master-таба в `tabIndex` и сохраняет `prevTabId = tabIndex[idx-1] || null`, `nextTabId = tabIndex[idx+1] || null` и копию mapped slave targets.
2. Помещает запись в `pendingMasterTabClosures` (fallback-кандидат всегда `nextTabId || prevTabId || null`), чтобы destroy инициированных slave-targets не менял master lifecycle.
3. Закрывает только slave-targets из сохранённой копии. Mapping/index/focus НЕ трогает — браузер master сам закроет таб.

`finalizeMasterTabClosure(masterTargetId)` (фаза 2, при master `Target.targetDestroyed`):
1. Удаляет master-target (`removeMasterTab`) и очищает sync/recovery state (`masterTabStates`, `pendingTabSyncs`, `createdSyncTargets`, `pairAppliedRevision`, popup reconciliation, `attachedMasterTabs`).
2. Если `activeMasterTab` уже изменён реальным activation — удаляет pending без таймера.
3. Иначе запускает один таймер `CLOSE_ACTIVATION_FALLBACK_MS = 500`: по таймеру активный tab устанавливается в сохранённый `nextTabId` (если жив в реестре), иначе `prevTabId`, иначе `null`.

Реальное master activation любого живого target (`_handleMasterActivation`) немедленно отменяет все post-close таймеры и вызывает `setActiveMasterTab(actualTargetId)`. Запоздалая реальная activation авторитетнее fallback и корректирует focus.

Повторные и переставленные destroy-callbacks безопасны (флаг `finalized`). При отсутствии mapping default/info target не закрывается.

### Target.targetDestroyed
`onTabDestroyed`:
1. **Master-таб** → `handleMasterTabDestroyed`: если pending-записи нет (закрытие мышью) — сначала `prepareMasterTabClosure` (пока ID ещё в `tabIndex`), затем `finalizeMasterTabClosure`.
2. **Slave-таб** → `handleSlaveTabDestroyed`: если target относится к pending closure — удаляется только соответствующая slave-связь (`unmapSlaveTab`); иначе — `_unmapBySlaveTargetId` (удаляет только slave-связь). Потеря slave-target НЕ меняет master registry и НЕ переключает активный master-tab.

### attachToExistingTarget (ключевой метод)

Антидетект не шлёт `Target.attachedToTarget`, поэтому attach нужно вызывать вручную:

```javascript
// Ручной attach через WS (не HTTP)
bc.ws.send({
  id: attachId,
  method: 'Target.attachToTarget',
  params: { targetId, flatten: true },
});
```

После успешного ответа: `_enableInput(session)` (binding + sync script).

### Обработка Ctrl+T (v0.9.5+)

1. Native hook → `/os-keyboard` → handler возвращает `{ ok: true, action: 'skip' }` — **браузер открывает таб нативно**
2. `discoverActiveTab()` (HTTP polling `/json` каждые 300 мс) обнаруживает новую вкладку мастера
3. `syncNewMasterTab(masterTargetId, url)`: attach мастера → проверка/создание табов слейвов → attach → map → activate

### Обработка `_blank`

1. Polling `/json` находит Tab B (нет в targetSessions)
2. `attachToExistingTarget(masterId, Tab B)` + `createTab` + `attachToExistingTarget` в слейвах
3. `mapTab` + `setActiveMasterTab(Tab B)`

### activateAndFocusTarget (v0.11.0)

Принудительная активация вкладки и установка DOM-фокуса в Slave через цепочку CDP-команд:

```javascript
async activateAndFocusTarget(profileId, targetId) {
  // 1. Переключение вкладки
  Target.activateTarget({ targetId })
  // 2. Вывод страницы на передний план
  Page.bringToFront({})
  // 3. Программный фокус ввода
  DOM.enable({})
  DOM.focus({ nodeId: 1 })
  // 4. Fallback: document.body.focus()
  Runtime.evaluate({ expression: 'document.body.focus()' })
}
```

Используется в `_syncActiveTabToSlaves` вместо старого `activateTarget`. Без этой цепочки `Input.dispatchKeyEvent`/`Input.dispatchMouseEvent` игнорируются движком страницы, так как сессия автоматизации не получает системный фокус ввода.

### Динамический поиск Slave-табов по URL/индексу (v0.11.0)

При отсутствии предустановленного маппинга в `tabMapping` (например, при переключении на таб, созданный до начала multi-control сессии):

1. `getPageTargets(masterId)` → URL активного master-таба
2. `getPageTargets(slaveId)` → список всех табов slave
3. Поиск по URL (исключая `about:blank`)
4. Fallback: сопоставление по порядковому индексу в `tabIndex`
5. `mapTab(masterTargetId, slaveId, slaveTargetId)` + `activateAndFocusTarget`

### await discoverActiveTab() перед Enter

В `/os-keyboard` добавлен вызов `await discoverActiveTab()` перед `keyDown` с `key === 'Enter'`. Это гарантирует, что Enter уходит в актуальный таб:

```javascript
if (event.type === 'keyDown' && event.key === 'Enter') {
  await discoverActiveTab();
}
```

### Что изменилось в коде (v0.9.0)

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | `getHttpTabs()` — HTTP GET /json, `attachToExistingTarget()` — ручной attach с `_enableInput`; хранение `cdpPort` в `browserConnections`; `http` импорт на верхнем уровне; удалён `_blank`-перехват из `SYNC_EVENT_SCRIPT` |
| `src/api/multi-control.js` | `discoverActiveTab()` через `getHttpTabs()` (вместо `getPageTargets`); `syncNewMasterTab(targetId, url)` — attach мастера + create+attach slave + map + activate; `attachedMasterTabs` Set; `onNewTab` для мастера только трекает таб (создание slave делает `syncNewMasterTab`); `/os-keyboard` делает `await discoverActiveTab()` перед Enter; очистка `pendingSync`/`attachedMasterTabs` в `/stop`; удалён мёртвый `openTab` handler |
| `tests/unit/cdp-manager.test.js` | Тесты `getHttpTabs` (фолбэки, фильтрация), `attachToExistingTarget` (существующая сессия, attach+enableInput, ошибка) |
| `tests/unit/multi-control-api.test.js` | Тесты `syncNewMasterTab` (создание slave, дедуп, guard inactive), `discoverActiveTab` (обнаружение по разнице knownTargets/`/json`) |

### Известные ограничения

- **Orphaned native tabs (уменьшено в v0.10.0):** Если нативный slave-таб открыт (от диспатченного ивента), но не обнаружен `_findNativeSlaveTab` (тайминг), `syncNewMasterTab` создаёт CDP-таб. Нативный таб остаётся orphaned. `_findNativeSlaveTab` теперь использует сравнение с `tabMapping` вместо `targetSessions`, что значительно снижает вероятность.
- **Polling latency:** Обнаружение нового таба через HTTP /json может занимать до 300мс. Enter перед `/os-keyboard` делает `await discoverActiveTab()` — это добавляет до ~50-100мс к вводу.
- **HTTP /json недоступен:** Если браузер не отвечает на HTTP DevTools endpoint (заблокирован, сломан), система слепнет к новым табам. `_discoverWsUrl` уже использует `/json`, так что риск мал.

## Структура файлов

| Файл | Назначение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | CDP connection, dispatch, navigation, createTab, activateTarget, SYNC_EVENT_SCRIPT (mouse + wheel payload + authoritative window.scroll), context lifecycle (`executionContextId`/revision/waiters), `Runtime.callFunctionOn` для scroll (executionContextId), async `navigateToSession`, `reloadSession` (session-specific `Page.reload`) |
| `src/multi-control/index.js` | MultiController (broadcast, tabMapping 1:N, tabIndex matrix, focus switching, MouseSmoother integration, viewport mouse coords, keyboard modifiers, mapped reload) |
| `src/multi-control/mouse-smoothing.js` | MouseSmoother: ghost-cursor path() trajectory + setTimeout dispatch loop, `spreadFactor=1/3` |
| `src/api/multi-control.js` | API routes + CDP event wiring + os-keyboard + tab mapping + slave tab discovery |
| `src/api/window-arranger.js` | Window arranger (taskbar-aware) |
| `src/os-input/input-capture.js` | EventEmitter wrapper (mouse/scroll/wheel from CDP; wheel-нормализация deltaMode 0/1/2 → 1/16/800; клавиатура НЕ проходит) |
| `src/os-input/native-hooks/hooks.cc` | C++ addon: WH_KEYBOARD_LL via N-API + ToUnicodeEx (раскладка/Shift/CapsLock/AltGr/dead keys) |
| `src/os-input/native-hooks/index.js` | Backend-обёртка native hooks (эмитит text/altGr, фильтр plain text) |
| `gui/src/main/keyboard-hooks.js` | Electron main process: bridges native hooks to backend API |
| `gui/src/main/keyboard-hooks-payload.js` | Чистое преобразование native-события в payload (buildKeyEvent/shouldSendCharInput) |

## Архитектурные решения

1. **CDP-based sync** — правильный подход для антидетект-браузера (не Windows API)
2. **Native C++ addon** для WH_KEYBOARD_LL — koffi trampoline не работает для синхронных callback
3. **Разделение источников**: CDP для mouse/wheel + native hooks (WH_KEYBOARD_LL) для ВСЕЙ клавиатуры (v0.16.0) — клавиатура идёт только через OS hook, CDP-клавиатура удалена
4. **Tab mapping 1:N** — `Map<masterTargetId, Map<slaveId, slaveTargetId>>` каждый slave маппится отдельно
5. **tabIndex matrix** — `Array<masterTargetId>` для маппинга по порядку создания. Позволяет `onNewTab` для slave корректно определять master-таб по индексу (N-й slave → N-й master)
6. **onClick = no-op** — mousePressed+mouseReleased из mouseDown/mouseUp уже генерируют DOM click
7. **WorkingArea** вместо Bounds — taskbar-aware window positioning
8. **Прямой createTab для Ctrl+T** — `Target.setAutoAttach` не работает в антидетект-браузере, поэтому создаём вкладки через API напрямую
9. **HTTP /json polling** — единственный надёжный способ обнаружить нативно-открытые табы в антидетект-браузере; WS-based методы (`targetCreated`, `getTargets`) не работают
10. **Поиск нативных slave-табов через tabMapping** (не targetSessions) — исключает race condition с CDP auto-attach. Нативный таб может быть уже в `targetSessions`, но не в `tabMapping` — значит, это наш кандидат
11. **Фокус на предыдущий таб при destroy** — `_maybeSwitchToPrevTab` использует `tabIndex` для переключения на предыдущий таб в порядке создания
12. **Трёхшаговая активация фокуса в Slave** — `Target.activateTarget` (переключение вкладки) → `Page.bringToFront` (вывод на передний план) → `DOM.focus` (программный фокус ввода). Без `DOM.focus` движок Chromium игнорирует эмулируемые события `Input.dispatchKeyEvent`/`dispatchMouseEvent`
13. **`visibilitychange` как единственный надёжный детектор переключения вкладок** — `Target.targetInfoChanged` не содержит признака активации вкладки. `visibilitychange` ловит все сценарии: Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+1..9, клики по tab bar. Событие передаётся через `Runtime.bindingCalled` → разрешение `targetId` из `sessionId`
14. **Принудительная реактивация фона в Slave при background-табах** — `_enforceSlaveFocusOnActiveTab` отправляет полную цепочку фокуса (`activateAndFocusTarget`: `Target.activateTarget` → `Page.bringToFront` → `DOM.focus` → `body.focus()`) сразу после `mapTab`, если новый таб не является `activeMasterTab`. Chromium в Slave автоактивирует табы, созданные через `Input.dispatchMouseEvent` — одного `Target.activateTarget` недостаточно для закрепления DOM-фокуса, поэтому используется та же цепочка, что и в `_syncActiveTabToSlaves`
15. **Гибрид: наш MouseSmoother loop + математика ghost-cursor path()** — high-level API GhostCursor.click/scroll требует Puppeteer/Playwright page object, что недоступно на голом CDP. Экспорт `path(start, end, options)` — чистая синхронная функция, возвращающая массив точек {x,y} с кубической Безье, Fitts's Law и overshoot. Наш loop диспатчит точки через setTimeout, flush() перед кликом гарантирует точную позицию. Боковой spread сжимается `spreadFactor = 1/3` (`spreadOverride = clamp(distance, 2, 200) * spreadFactor`) — амплитуда кривой примерно втрое меньше стандартной
16. **Wheel — основной канал прокрутки, `window.scroll` — канал коррекции (v0.20.0)** — wheel диспатчится как `Input.dispatchMouseEvent('mouseWheel')` в mapped session (browser-native hit testing прокручивает document или контейнер под курсором, включая container/SPA scroll без изменения `window.scrollY`). Authoritative document scroll (`window.scroll` → абсолютные `scrollX/scrollY`) сохранён отдельным каналом коррекции для clamp/layout-выравнивания, программного scroll и PageUp/Home и т.п. Применение в slave — только `Runtime.callFunctionOn('window.scrollTo(x,y)')` по `executionContextId` сессии (без `Runtime.evaluate` fallback); готовность контекста обеспечивается `waitForDefaultExecutionContext` с retry (макс. 20 × 50 мс на generation); неуспешное применение фиксируется счётчиком `scrollSyncDiscarded` без подмены состояния slave

## Версия

Текущая: v0.20.0 (wheel → mapped `mouseWheel` + absolute `window.scroll` коррекция, lifecycle default execution context, navigation без повторного `Page.navigate`, console fallback с sessionId)

## История версий

### Viewport-координаты мыши + mapped reload Ctrl+R + уменьшенный spread (подготовка релиза)

**Проблема:** mouse events теряли viewport-координаты: `InputCapture` сохранял только `x/y` (page), а `_toSlaveCoords` вычитал один `slaves.get(slaveId).scroll` на профиль (не на mapped tab), поэтому разные slave получали разные конечные точки одного клика; manual reload мог временно скрыть ошибку. `Ctrl+R` не был реализован как mapped browser action: boolean-модификаторы из native hook не являются CDP-параметрами (`Input.dispatchKeyEvent` ожидает integer bitmask), renderer slave не видел Ctrl. Ghost-cursor default spread (до 200 CSS px на длинном движении) давал слишком широкие, «дёрганые» кривые.

**Решение:**
1. Единые viewport-координаты: `InputCapture` для `mouseMove`/`mouseDown`/`mouseUp` сохраняет `clientX/clientY` (+ диагностические `x/y`, `button`/`clickCount`); `MultiController` использует `_viewportCoords` (`max(0, round(clientX/clientY))`) во всех mouse-путях (`_processMove`, `onMousePressed/Released`, `_broadcastMouse`, smoother target перед `flush()`). Scroll/windowPositions/monitor coordinates не участвуют. Событие без двух конечных чисел пропускается (`mouseEventsSkippedInvalidViewport`), fallback на `pageX/pageY` запрещён. `_toSlaveCoords` удалён.
2. CDP keyboard modifiers: `_toCdpModifiers` (Alt=1, Ctrl=2, Meta=4, Shift=8) + `_toCdpKeyParams` — sanitised payload (`key`/`code`/`windowsVirtualKeyCode`, `nativeVirtualKeyCode`, `autoRepeat`, `isKeypad`, `isSystemKey`, `location`, `modifiers`; `text:''` для управляющего keyDown). `sourcePid`, boolean modifiers, `altGr` в CDP не уходят.
3. Mapped reload: `cdpManager.reloadSession(profileId, sessionId, {ignoreCache})` (Page.reload ровно в mapped session, без default/info fallback); `controller.reloadActiveSlaves({ignoreCache})` (по одному reload на slave, skip без mapping, `Promise.allSettled`, master не reload-ится); `/os-keyboard` распознаёт физическую R (key/code), fire-and-forget + `{ok:true, action:'reload'}`, `R keyUp` с Ctrl пропускается.
4. `MouseSmoother`: `spreadFactor = 1/3` (default), `spreadOverride = clamp(distance, 2, 200) * spreadFactor` передаётся в `path({ moveSpeed, useTimestamps, spreadOverride })`. Profiles, timestamps, backpressure, resampling, flush не меняются.
5. Debug-счётчики: `mouseEventsSkippedInvalidViewport`, `mouseDispatchApplied`, `mouseDispatchSkippedNoMapping`, `reloadRequests`, `reloadApplied`, `reloadSkippedNoMapping`, `reloadFailed`.
6. **Удалён legacy-fallback ввода в первую/default session**: `_getSlaveSession` возвращает `null` при `activeMasterTab === null` и при любом отсутствии mapping; `_shouldUseLegacyFallbackSession` и ветки `dispatchKeyEvent`/`dispatchMouseEvent`/`insertText` (не-ToSession) удалены — mouse/keyboard/char/scroll идут только в mapped session активной вкладки, info/default tab не затрагивается.
7. Manual stand: `tests/manual/multi-control-input-grid.html` — автономная сетка для проверки движения курсора (overlay marker, промежуточные точки Безье), координат и persistent click highlights.

| Файл | Изменение |
|------|-----------|
| `src/os-input/input-capture.js` | mouseMove/mouseDown/mouseUp: clientX/clientY + диагностические x/y, button/clickCount |
| `src/multi-control/index.js` | `_viewportCoords` вместо `_toSlaveCoords`; keyboard modifiers bitmask + sanitised payload; `reloadActiveSlaves`; debug-счётчики mouse/reload |
| `src/multi-control/mouse-smoothing.js` | `spreadFactor=1/3`, `spreadOverride` в `path()` |
| `src/multi-control/cdp-manager.js` | `reloadSession` (session-specific `Page.reload`) |
| `src/api/multi-control.js` | `/os-keyboard`: Ctrl+R/Ctrl+Shift+R mapped reload, R keyUp skip |
| `tests/manual/multi-control-input-grid.html` | новый автономный стенд |
| `tests/unit/os-input.test.js` | client coordinates move/down/up, missing coords passthrough, button/clickCount |
| `tests/unit/mouse-smoothing.test.js` | `spreadOverride` в options, distance 300→66.67 / 90→30 / min spread |
| `tests/unit/cdp-manager.test.js` | `reloadSession` (sessionId, ignoreCache, без default fallback, cdp-error) |
| `tests/unit/multi-control.test.js` | viewport dispatch (одинаковые client coords, stale scroll/windowPositions не влияют, invalid coords, unmapped skip, mapped session), keyboard modifiers, reload orchestration |
| `tests/unit/multi-control-api.test.js` | `/os-keyboard` Ctrl+R route (ignoreCache, fire-and-forget, R keyUp, Ctrl+T/W/N сохранены) |

### v0.20.0 — Синхронизация wheel и scroll в mapped вкладках

**Проблема:** вращение колеса в master не прокручивало slave: `SYNC_EVENT_SCRIPT` создавал `wheel`, но `input-capture` намеренно его игнорировал; authoritative scroll строился только из `window.addEventListener('scroll')`, поэтому container/SPA scroll не синхронизировался; slave прокручивался только через `window.scrollTo`, который не прокручивает внутренние контейнеры; `attachToExistingTarget` возвращал session до готовности default `executionContextId`, controller удалял pending scroll без повторения; stale `executionContextId` не очищался при navigation; pair-sync повторно навигировал созданный target; console fallback терял session identity master-target.

**Решение:**
1. Wheel — основной канал прокрутки: `SYNC_EVENT_SCRIPT` шлёт `{clientX, clientY, deltaX, deltaY, deltaMode, ctrlKey/altKey/shiftKey/metaKey, scrollX, scrollY}`; `InputCapture` нормализует delta (deltaMode 0/1/2 → ×1/×16/×800, ненумерические → 0) и эмитит `wheel`; `controller.onWheel` диспатчит `Input.dispatchMouseEvent('mouseWheel')` в mapped session (viewport-координаты, modifiers bitmask, `pointerType:'mouse'`); fallback на default/info запрещён.
2. Absolute `window.scroll` сохранён отдельным каналом коррекции (`window.scrollTo` через `Runtime.callFunctionOn`), wheel не создаёт synthetic scroll.
3. Lifecycle default execution context: `executionContextId`/`executionContextRevision`/`contextWaiters`, обработка Created/Destroyed/Cleared/frameNavigated, `waitForDefaultExecutionContext` (afterRevision, timeout, завершение waiters при disconnect/destruction/stop).
4. `_applyDocumentScroll` ждёт context (1000 мс) с повторной проверкой актуальности и retry 20 × 50 мс; `scrollToSession` при context-lost возвращает `{applied:false, reason:'context-lost'}` и очищает только совпавший ID.
5. `navigateToSession` async + ожидание нового context по revision; pair-sync не навигирует повторно (identity candidate / created-with-expectedUrl — attach/map; существующий mapping — `/json` сравнение URL; new-tab→onboarding — одна navigation; `contextReady:false` → retry).
6. Console fallback передаёт фактический `sessionId` в `onEvent`; unknown session пропускается.

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | wheel payload в SYNC_EVENT_SCRIPT; context lifecycle (ID/revision/waiters, Created/Destroyed/Cleared/frameNavigated); `waitForDefaultExecutionContext`; async `navigateToSession`; `scrollToSession` context-lost; console fallback с sessionId; очистка waiters |
| `src/os-input/input-capture.js` | `_normalizeWheel` (deltaMode 1/16/800); emit `wheel` вместо no-op |
| `src/api/multi-control.js` | wheel wiring/unwiring; pair-sync navigation (без повторного `Page.navigate`, await `navigateToSession`, `contextReady:false` → retry) |
| `src/multi-control/index.js` | `onWheel` (mapped mouseWheel dispatch, modifiers); `_applyDocumentScroll` wait/retry context; debug counters |
| `tests/unit/cdp-manager.test.js` | wheel payload, context lifecycle, wait helper, navigateToSession, scrollToSession context-lost, console fallback sessionId |
| `tests/unit/multi-control.test.js` | mapped wheel dispatch, container/document scroll каналы, scroll во время attach/navigation (context wait/retry) |
| `tests/unit/multi-control-api.test.js` | InputCapture wheel-нормализация, wheel wiring start/stop/start, pair-sync navigation |

### v0.18.0 — Источник ввода по PID master + единый канал printable-текста

**Проблема:** (1) printable-клавиша из master уходила в slave двумя путями — `Input.dispatchKeyEvent` (keyDown) и `Input.insertText` (charInput), символ дублировался. (2) Native hook видит клавиатуру глобально, но payload не содержал источника: ввод из slave-окна рассылался всем slave. (3) `ToUnicodeEx` для Backspace/Tab/Enter/Delete возвращает управляющие символы (`\b`, `\t`, `\r`, `\x7f`), которые вставлялись в input slave как «квадратики».

**Решение:**
1. `hooks.cc`: в `KeyEvent` добавлен `sourcePid` — PID foreground-окна (`GetForegroundWindow` + `GetWindowThreadProcessId`), получается один раз в `KeyboardProc` на каждое событие (включая `keyUp`); `ComputeTextForKey` получает уже вычисленный thread-id (раскладка из foreground-окна, без повторных вызовов API).
2. Payload: `sourcePid` в `keyDown`/`keyUp`/`charInput` (native-hooks/index.js, keyboard-hooks-payload.js `buildKeyEvent`).
3. `/api/multi-control/os-keyboard`: строгая фильтрация источника — события с PID, отличным от PID master (`pq.getById(masterId)?.pid`, ленивый кэш с инвалидацией по `stop`/смене `masterId`), игнорируются до обработки Ctrl+T/W и Enter.
4. `controller.onKeyDown`: printable-событие (непустой text, без Ctrl/Meta/обычного Alt, AltGr допустим, без управляющих символов C0/DEL) не dispatch-ится — символ идёт только через `charInput → Input.insertText`. Управляющие клавиши форвардятся с `text: ''`.
5. Управляющие символы отсекаются в трёх рантаймах: `shouldSendCharInput` (gui), `_isPlainText` (native-hooks), `_isPrintableText` (controller) — условие `code < 0x20 || code === 0x7f`.

| Файл | Изменение |
|------|-----------|
| `src/os-input/native-hooks/hooks.cc` | `sourcePid` в `KeyEvent`/payload; PID/thread-id из `KeyboardProc`; `ComputeTextForKey` по foreground-раскладке без повторных вызовов `GetForegroundWindow`/`GetWindowThreadProcessId` |
| `src/os-input/native-hooks/index.js` | `sourcePid` в eventData/`charInput`; `_isPlainText` отсекает управляющие символы |
| `gui/src/main/keyboard-hooks-payload.js` | `buildKeyEvent` с `text`/`sourcePid`; `shouldSendCharInput`/`hasControlChars` отсекают управляющие символы |
| `gui/src/main/keyboard-hooks.js` | `charInput` с `sourcePid`, без дублирования запросов и логирования текста |
| `src/api/multi-control.js` | `masterKeyboardPidCache`/`getMasterKeyboardPid()`; фильтр `/os-keyboard` по PID master (skip: `source-not-master`) |
| `src/multi-control/index.js` | `_isPrintableText` (printable, не управляющий символ, без Ctrl/Meta/обычного Alt); skip printable keyDown; форвард управляющих клавиш с `text: ''` |
| `tests/unit/os-input.test.js` | `sourcePid`, `charInput {text, sourcePid}`, Backspace не эмитит charInput, Shift/keyUp sourcePid |
| `tests/unit/keyboard-hooks-payload.test.js` | `text`/`sourcePid` в `buildKeyEvent`, `shouldSendCharInput`/`hasControlChars` для управляющих символов |
| `tests/unit/multi-control.test.js` | printable/Shift/AltGr → только `insertText`; Ctrl+1/Meta/Alt/Enter/стрелки → dispatch; Backspace/Tab/Enter с управляющим text → dispatch с `text: ''` |
| `tests/unit/multi-control-api.test.js` | маршрутизация событий с master PID; игнор slave/неизвестного PID; отсутствующий PID master |

### v0.16.0 — Single-source keyboard (устранён double dispatch)

**Проблема:** wheel-обработчик выполняется до browser default action — `window.scrollX/scrollY` в нём ещё не отражают новую прокрутку. Источник scroll из wheel давал отставание на одно событие; эмуляция серией `Input.dispatchMouseEvent('mouseWheel')` не отражает реальное смещение контента (инерция, плавный скролл, трекпад). `Runtime.evaluate`/objectId-fallback мог применяться без корректного context.

**Решение:**
1. `SYNC_EVENT_SCRIPT`: `wheel` эмитит только `type: 'wheel'` (диагностика); authoritative `scroll` формируется из `window.addEventListener('scroll', …)` с абсолютными `scrollX: window.scrollX`, `scrollY: window.scrollY` (после изменения прокрутки). Частые scroll-события коалесцируются до последнего состояния.
2. `inputCapture.injectFromCdp`: `case 'wheel'` — no-op (не превращает wheel в scroll, не запускает runner); `case 'scroll'` пробрасывает `scrollX/scrollY` как есть.
3. `controller.scrollTo()`: абсолютное состояние мастера из события; per-slave `generation` + `pending` (коалесцирование); `_applyDocumentScroll` через `cdp.scrollToSession`; после стабилизации `_syncSlaveScroll` читает фактический scroll slave (`getPageScrollForSession`).
4. `_callFunctionOnSession`: только `Runtime.callFunctionOn` с `sessionId` + числовыми `arguments` + `executionContextId`; fallback `Runtime.evaluate`/objectId удалён — без корректной сессии/context применение неуспешно, инкрементируется `scrollSyncDiscarded`, состояние slave не подменяется.
5. `Runtime.enable` для ВСЕХ сессий (включая slave с `enableInput: false`) — захват `executionContextId` из `Runtime.executionContextCreated`.

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | SYNC_EVENT_SCRIPT: `wheel` → `'wheel'`-диагностика; `window.addEventListener('scroll')` → `'scroll'` с абсолютными `scrollX/scrollY`; scroll-коалесцирование; `Runtime.enable` для всех сессий; `_callFunctionOnSession` только через `executionContextId` (без `Runtime.evaluate` fallback); `scrollToSession`/`getPageScrollForSession` |
| `src/os-input/input-capture.js` | `case 'wheel'` — no-op; `case 'scroll'` — passthrough `scrollX/scrollY` |
| `src/multi-control/index.js` | `scrollTo` (абсолютное состояние, generation/pending), `_runScrollLoop`, `_applyDocumentScroll`, `_syncSlaveScroll`, `scrollSyncDiscarded` при неуспешном применении |
| `tests/unit/cdp-manager.test.js` | wheel→'wheel' и window-scroll→'scroll', scroll-коалесцирование, `scrollToSession` без context → `{applied:false}` без `Runtime.evaluate`, `_callFunctionOnSession` только callFunctionOn, `Runtime.enable` на attach |
| `tests/unit/multi-control.test.js` | Регрессии порядка событий (down/up/up-вторая, down/up/down), чтение после apply через `getPageScrollForSession` |
| `tests/unit/multi-control-api.test.js` | wheel без scroll → `scrollTo` не вызывается; scroll после wheel → один вызов с новым scrollY |
| `tests/unit/os-input.test.js` | wheel не эмитит 'scroll' |

### v0.16.0 — Single-source keyboard (устранён double dispatch)

**Проблема:** При вводе в DOM-элементе master page клавиши уходили в slave дважды: (1) CDP `SYNC_EVENT_SCRIPT` ловил `keydown`/`keyup`/`charInput` на странице и диспатчил через CDP; (2) native hook `WH_KEYBOARD_LL` ловил ту же клавишу на уровне ОС и слал через `/os-keyboard`. Enter мог дублироваться в формах, браузерные сочетания Ctrl+W/T/N обрабатывались CDP-скриптом.

**Решение:**
1. CDP-клавиатура удалена: `SYNC_EVENT_SCRIPT` больше не вешает `keydown`/`keyup` listeners, `charInput` и `browserAction` (closeTab/newTab) удалены, Ctrl+N preventDefault удалён. `injectFromCdp` не эмитит клавиатурные события.
2. Единственный источник клавиатуры — native hook → `/api/multi-control/os-keyboard` → `controller.onKeyDown/onKeyUp/onCharInput`. Клавиша уходит в slave ровно один раз.
3. Текст с учётом раскладки: addon `hooks.cc` вычисляет `text` через `ToUnicodeEx` (раскладка foreground окна, Shift, CapsLock, AltGr, dead keys). `charInput` шлётся отдельным событием только для печатных символов.
4. Browser-сочетания: Ctrl+W/T/N обрабатывает глобальный hook (Ctrl+T — браузер открывает нативно + `discoverActiveTab` синхронизирует; Ctrl+W — закрытие slave-табов через CDP; Ctrl+N блокируется от форвардинга в `onKeyDown`). Ctrl+1..9 и другие browser-сочетания форвардятся через `dispatchKeyEvent`.
5. Lifecycle: `wireInputToController`/`unwireInputFromController` с сохранением ссылок на handlers и `inputCapture.off()` — повторные start/stop не накапливают обработчики.

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | SYNC_EVENT_SCRIPT: удалены keydown/keyup/charInput/browserAction/Ctrl+N |
| `src/os-input/input-capture.js` | injectFromCdp: удалены keyDown/keyUp/charInput emission |
| `src/api/multi-control.js` | wire/unwire lifecycle, /os-keyboard charInput, Ctrl+T/W handling, await discoverActiveTab перед Enter |
| `src/multi-control/index.js` | onKeyDown блокирует Ctrl+W/T/N от форвардинга |
| `src/os-input/native-hooks/hooks.cc` | ToUnicodeEx, BuildKeyboardState, altGr, dead key state, text в событии |
| `src/os-input/native-hooks/index.js` | eventData.altGr/text, _isPlainText, emit charInput |
| `gui/src/main/keyboard-hooks.js` | payload вынесен, charInput по shouldSendCharInput |
| `gui/src/main/keyboard-hooks-payload.js` | Новый модуль: vkToKey/vkToCode/buildKeyEvent/shouldSendCharInput |
| `tests/unit/*` | os-input, cdp-manager, multi-control, multi-control-api, keyboard-hooks-payload |

### v0.15.0 — Real-scroll coordinate sync (fix рассинхрона курсора после прокрутки колесом)

**Проблема:** После прокрутки колесом курсор в slave переставал совпадать по позиции с master, клики уходили мимо цели. До скролла синхронизация работала корректно.

**Корень (три бага):**
1. **`masterScroll` не вычитался в `_toSlaveCoords`.** Координаты считались как `pageX_master - slaveScroll`, что верно только когда master и slave прокручены одинаково.
2. **`slaveScroll` опережал реальный scroll страницы (гонка).** В `_runScrollSequence` `slaveData.scroll` наращивался на `dx/dy` в момент ОТПРАВКИ wheel через CDP, но реальный `window.scrollY` slave менялся асинхронно (+`SCROLL_TICK_MS`). К следующему `mousemove` предполагаемый scroll опережал реальность.
3. **Накопление дельт вместо реального значения.** `masterScroll`/`slaveScroll` суммировали `deltaY` событий. Реальное смещение контента (инерция, плавный скролл, трекпад) отличается от суммы `deltaY` → рассинхрон гарантирован.

**Исправление:** перестали считать scroll аккумулятором дельт, берём РЕАЛЬНЫЙ `window.scrollX/scrollY` у master и slave.

1. `SYNC_EVENT_SCRIPT` передаёт `window.scrollX/scrollY` мастера в событиях `mousemove`, `mousedown`, `mouseup`, `wheel`, `click`.
2. `_toSlaveCoords(pageX, pageY, slaveId, masterScrollX, masterScrollY)` конвертирует `page → viewport мастера → viewport slave`: `masterViewportX = pageX - masterScrollX`, затем `slaveX = masterViewportX - slaveScroll.scrollX + offsetX`.
3. После завершения серии wheel (`_runScrollSequence`) вызывается `_syncSlaveScroll(slaveId)` → читает реальный `window.scrollY` slave через `getPageScroll` и пишет в `slaveData.scroll` (устраняет гонку и накопление).
4. `scrollTo` больше не накапливает дельты — берёт реальный scroll мастера из события. Формат `masterScroll` приведён к единому `{scrollX, scrollY}` (конструктор, `stop`, `scrollTo`).
5. `MouseSmoother` не тронут — Безье-траектория строится поверх корректной целевой точки.

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | `SYNC_EVENT_SCRIPT`: `mousemove`/`mousedown`/`mouseup`/`wheel`/`click` шлют `window.scrollX/scrollY` |
| `src/multi-control/index.js` | `_toSlaveCoords`: параметры `masterScrollX/Y` + конвертация page→viewport мастера→viewport slave; `onMouseMoved`/`_broadcastMouse` пробрасывают master scroll из события; `scrollTo` пишет реальный scroll (не дельты); новый `_syncSlaveScroll` после серии wheel; формат `masterScroll` унифицирован `{scrollX, scrollY}` |
| `tests/unit/multi-control.test.js` | Регрессионный блок «рассинхрон курсора после wheel-скролла»: masterScroll в `_toSlaveCoords`, проброс в onMouseMoved/click, реальный scroll в `scrollTo`, `_syncSlaveScroll`, формат masterScroll |
| `tests/unit/cdp-manager.test.js` | Блок «SYNC_EVENT_SCRIPT передаёт реальный scroll мастера»: проверка наличия `window.scrollX/scrollY` в обработчиках mousemove/wheel/mousedown/mouseup/click |

### v0.14.0 — Coordinate fix: page→viewport конвертация + multi-tab sync

**Проблема 1:** Координаты кликов и hover не синхронизировались после прокрутки.
\_toSlaveCoords\ неправильно конвертировала page-координаты в viewport: \pageX - masterScrollX + slaveScrollX + offsetX\ давала \clientX + slaveScrollX + offsetX\ вместо \clientX + offsetX\.

**Исправление 1:** Формула изменена на \pageX - slaveScrollX + offsetX\.

**Проблема 2:** \masterScroll\ был статическим снапшотом и не обновлялся при прокрутке.

**Исправление 2:** \masterScroll\ обновляется накоплением дельт в \scrollTo\.

**Проблема 3:** Синхронизация ломалась при открытии нового таба. \setActiveMasterTab\ вызывался только для \mouseDown\, \	abActivated\ — \ctiveMasterTab\ не обновлялся при interactions с другим табом → \_getSlaveSession\ искал slave по устаревшему табу.

**Исправление 3:** Убран фильтр исключений — \setActiveMasterTab\ вызывается для ВСЕХ событий от master.

| Файл | Изменение |
|------|-----------|
| \src/multi-control/index.js\ | \_toSlaveCoords\: исправлена формула конвертации координат; \scrollTo\: \masterScroll\ обновляется при скролле |
| \src/api/multi-control.js\ | \onEvent\: убран фильтр исключений из \setActiveMasterTab\ |
| \	ests/unit/multi-control.test.js\ | Обновлён тест scroll-координат (slave scroll вместо master scroll) |

### v0.13.0 — Human-like движения: ghost-cursor path() + плавный скролл

- Курсор в слейвах движется по человеческой траектории (ghost-cursor path(): кубическая Безье + Fitts's Law + overshoot) вместо телепортации между точками
- Наш MouseSmoother loop диспатчит точки в CDP слейва, flush() перед mousePressed гарантирует точность клика
- Скролл разбивается на серию мелких wheel-dispatch'ей (SCROLL_STEP_PX=40, SCROLL_TICK_MS=16)
- Удалён дублирующий throttle в InputCapture, THROTTLE master-page уменьшен 25→16 мс
- Новая зависимость: ghost-cursor

| Файл | Изменение |
|------|-----------|
| `src/multi-control/mouse-smoothing.js` | Новый класс MouseSmoother: ghost-cursor path() генерирует траекторию, setTimeout-цепочка диспатчит точки. flush() перед кликом, setTarget() пересчитывает путь из текущей позиции |
| `src/multi-control/index.js` | Интеграция MouseSmoother: onMouseMoved → smoother.setTarget, onMousePressed/Released → smoother.flush(). Удалён throttle 25мс, mouseBuffer, throttleTimer. Новый _dispatchSlaveMove, _runScrollSequence |
| `src/multi-control/cdp-manager.js` | SYNC_EVENT_SCRIPT: THROTTLE 25→16 мс |
| `src/os-input/input-capture.js` | Удалён throttle 16мс в _onMouseMove — mouseMove эмиттится немедленно |
| `tests/unit/mouse-smoothing.test.js` | 7 тестов MouseSmoother: dispatch, flush, stop, pathFn injection, stepInterval |
| `tests/unit/multi-control.test.js` | Обновлены: smoother интеграция, flush перед кликом, scroll разбивается на шаги |
| `tests/unit/os-input.test.js` | Обновлены: mouseMove без throttle |
| `package.json` | Новая зависимость: ghost-cursor |

### v0.12.1 (2026-07-04) — Fix: enforceSlaveFocusOnActiveTab использует activateAndFocusTarget

**Проблема:** Middle-click по ссылке или "открыть в новом табе" через контекстное меню в Master открывает вкладку в фоне (фокус остаётся на исходной). При диспатче события мыши в Slave, Chromium в Slave-окне активирует новую вкладку — фокус уходит на неё, ломая синхронизацию. v0.12.0 пытался вернуть фокус через `Target.activateTarget`, но одного этого вызова **недостаточно** — Chromium не закрепляет DOM-фокус ввода без `Page.bringToFront` + `DOM.focus` (тот же вывод, что и в v0.11.0 для `_syncActiveTabToSlaves`).

**Корень:** `_enforceSlaveFocusOnActiveTab` использовал fire-and-forget `Target.activateTarget` вместо полной цепочки активации, уже реализованной в `cdpManager.activateAndFocusTarget` и применяемой в `_syncActiveTabToSlaves`.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/index.js` | `_enforceSlaveFocusOnActiveTab`: метод стал `async`, заменён вызов `this.cdp.activateTarget(...)` → `await this.cdp.activateAndFocusTarget(...)`. Добавлен `try/catch` с логированием ошибок |
| `src/api/multi-control.js` | `syncNewMasterTab`: добавлен `await` перед `_enforceSlaveFocusOnActiveTab` в обеих ветках (native-tab и create-tab). `onTabAttached`: fire-and-forget с `.catch(err => logger.error(...))` — синхронный callback не должен блокировать WS message handler |
| `tests/unit/multi-control.test.js` | Все 5 тестов `_enforceSlaveFocusOnActiveTab` стали `async` + проверки переведены с `activateTarget` на `activateAndFocusTarget`. Добавлен тест на логирование ошибки при rejected promise |
| `tests/unit/multi-control-api.test.js` | `MockCdpManager`: добавлен `activateAndFocusTarget` (пушит в `activateCalls`), `_enforceSlaveFocusOnActiveTab` стал `async`. Тестовая копия `syncNewMasterTab` использует `await`. Тесты `onTabAttached` стали `async` с flush через `setTimeout(0)` |

**Поведение:** Middle-click / контекстное меню → таб создаётся в Slaves → `_enforceSlaveFocusOnActiveTab` прогоняет полную цепочку `Target.activateTarget` → `Page.bringToFront` → `DOM.focus` → `body.focus()`, закрепляя DOM-фокус на исходном табе. Когда Master реально переключается (Ctrl+Tab, клик по tab bar, `visibilitychange` → `tabActivated`) — фокус в Slaves переключается через штатный `_syncActiveTabToSlaves`.

### v0.12.0 (2026-07-03) — Fix: enforce focus on active tab in slaves after background tab creation

**Проблема:** Middle-click по ссылке или "открыть в новом табе" через контекстное меню в Master открывает вкладку в фоне (фокус остаётся на исходной). При диспатче события мыши в Slave, Chromium в Slave-окне автоматически активирует новую вкладку — фокус уходит на неё, ломая синхронизацию.

**Корень:** `Input.dispatchMouseEvent` с button 'middle' в Chromium Slave создаёт и активирует новый таб, в то время как в Master таб остаётся фоновым. Предыдущее решение (v0.11.1) отложило активацию до `tabActivated`, но не реактивировало исходный таб в Slave принудительно.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/index.js` | Добавлен `_enforceSlaveFocusOnActiveTab(slaveId)` — fire-and-forget `Target.activateTarget` для принудительного возврата фокуса на вкладку, соответствующую `activeMasterTab` |
| `src/api/multi-control.js` | `syncNewMasterTab`: после `mapTab` для каждого slave, если `masterTargetId !== activeMasterTab`, вызывается `_enforceSlaveFocusOnActiveTab`. `onNewTab` для slave: то же после `mapTab` по `tabIndex` |
| `tests/unit/multi-control.test.js` | 4 новых теста: `_enforceSlaveFocusOnActiveTab` (активация правильного таба, guard без activeMasterTab, guard без маппинга, без cdp) |
| `tests/unit/multi-control-api.test.js` | 5 новых/обновлённых тестов: реактивация activeMasterTab, отсутствие реактивации когда таб == active, когда activeMasterTab не задан |

**Поведение:** Middle-click / контекстное меню → таб создаётся в Slaves → `_enforceSlaveFocusOnActiveTab` немедленно реактивирует исходный таб в каждом Slave (Chromium не успевает "закрепить" фокус на новом табе). Когда Master реально переключается (Ctrl+Tab, клик по tab bar, `visibilitychange` → `tabActivated`) — фокус в Slaves переключается на соответствующий таб через штатный `_syncActiveTabToSlaves`.

### v0.11.1 (2026-07-03) — Fix: no forced activation on background tabs (middle-click, context menu)

**Проблема:** Middle-click по ссылке или "открыть в новом табе" через контекстное меню в Master открывает вкладку в фоне (фокус остаётся на исходной). `onNewTab` и `syncNewMasterTab` форсированно вызывали `setActiveMasterTab`, что переключало фокус в Slaves на новый таб — поведение отличалось от Master.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/api/multi-control.js` | `syncNewMasterTab`: удалены `setActiveMasterTab` и `_syncActiveTabToSlaves`. `onNewTab` для master: удалён `setActiveMasterTab`. Новые табы только регистрируются, активация отложена до `tabActivated` |
| `tests/unit/multi-control-api.test.js` | Удалены тесты на активацию в `syncNewMasterTab`. `discoverActiveTab` и `onNewTab` больше не ожидают изменения `activeMasterTab`. Добавлен тест `never activates slave tabs` |

**Поведение:** Middle-click / контекстное меню → таб создаётся в Slaves, но фокус остаётся на текущем табе. Когда Master реально переключается (Ctrl+Tab, клик по tab bar, Ctrl+1..9), `visibilitychange` → `tabActivated` → `setActiveMasterTab` → синхронизация.

### v0.11.0 (2026-07-03) — Focus sync via activateAndFocusTarget + visibilitychange wiring

**Проблема:** Переключение вкладок в Master (Ctrl+Tab, клик по панели вкладок) корректно отрабатывало в Master-окне, но Slave-окна не получали DOM-фокус ввода. Последующая трансляция нажатий клавиш игнорировалась, пока пользователь не кликал в область страницы каждого Slave.

**Корень:** `_syncActiveTabToSlaves` использовал `Target.activateTarget`, который переключает видимость вкладки, но не устанавливает DOM-фокус. Кроме того, `tabActivated` из `visibilitychange` игнорировался.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | Добавлен `_sendAndWait` — утилита для отправки CDP-команды с ожиданием ответа. Добавлен `activateAndFocusTarget(profileId, targetId)` — цепочка `Target.activateTarget` → `Page.bringToFront` → `DOM.focus` → `body.focus()`. `visibilitychange` возвращён в `SYNC_EVENT_SCRIPT` |
| `src/multi-control/index.js` | `_syncActiveTabToSlaves` переведён на `async`. Использует `activateAndFocusTarget` вместо `activateTarget`. Добавлен динамический поиск slave-табов по URL/индексу при отсутствии маппинга |
| `src/api/multi-control.js` | `tabActivated` в `onEvent` больше не игнорируется: resolves `targetId` через `targetBySid.get(sessionId)` → `setActiveMasterTab`. Добавлен `await` перед `_syncActiveTabToSlaves` в `syncNewMasterTab` |
| `tests/unit/cdp-manager.test.js` | 3 новых теста: `activateAndFocusTarget` (без connection, цепочка команд, fallback body.focus, без session) |
| `tests/unit/multi-control.test.js` | 4 новых теста: URL-матчинг slave, index fallback, missing master target. Обновлены все тесты на `activateAndFocusTarget` |
| `tests/unit/multi-control-api.test.js` | Тест `tabActivated` теперь проверяет вызов `setActiveMasterTab` (вместо игнора). Добавлен тест `ignores tabActivated with unknown sessionId` |

### v0.10.0 (2026-07-03) — Dynamic tab sync: tabIndex matrix, native slave tab fix, focus return

**Проблемы:**
1. `onNewTab` для slave маппил новый таб на `activeMasterTab` (старый таб) вместо нового master-таба — критический баг, ломавший синхронизацию при `_blank`/`window.open`
2. `syncNewMasterTab` искал нативные slave-табы через `targetSessions`, проигрывая race condition с CDP `Target.setAutoAttach` — нативный таб уже был в `targetSessions`, поиск не находил его, создавался дубликат
3. При закрытии master-таба фокус синхронизации не возвращался на предыдущий таб

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/index.js` | Добавлен `tabIndex` (упорядоченный массив masterTargetId). `mapTab` добавляет в `tabIndex` при первом маппинге. `unmapTab`/`_unmapBySlaveTargetId` чистят `tabIndex`. Добавлен `_maybeSwitchToPrevTab` — возврат фокуса на предыдущий таб. Добавлены `getTabIndex`/`getActiveTabIndex` |
| `src/api/multi-control.js` | `onNewTab` для slave: маппинг по `tabIndex[slaveIdx]` вместо `activeMasterTab`. `syncNewMasterTab`: поиск нативных табов через `_findNativeSlaveTab` (сравнение `/json` с `tabMapping`, не с `targetSessions`). `onTabDestroyed` вызывает `_maybeSwitchToPrevTab` |
| `tests/unit/multi-control.test.js` | 11 новых тестов: tabIndex (ordered matrix, порядок, очистка), getTabIndex/getActiveTabIndex, _maybeSwitchToPrevTab (3 сценария), _unmapBySlaveTargetId + focus |
| `tests/unit/multi-control-api.test.js` | Обновлены тесты onNewTab (tabIndex-based mapping), onTabDestroyed (focus return) |

### v0.9.0 (2026-07-01) — HTTP /json polling + manual attach

**Проблема:** Антидетект-браузер не шлёт `Target.targetCreated`/`attachedToTarget` для нативно открытых табов (`_blank`, адресная строка). WS-based `Target.getTargets()` тоже не возвращает их. Система слепа к новым табам → Enter уходит в устаревший таб → открывается третий таб в слейвах.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | `getHttpTabs()` — HTTP GET /json; `attachToExistingTarget()` — ручной attach с `_enableInput`; хранение `cdpPort` в `browserConnections`; удалён `_blank`-перехват из `SYNC_EVENT_SCRIPT` |
| `src/api/multi-control.js` | `discoverActiveTab()` через `getHttpTabs()`; `syncNewMasterTab(targetId, url)` — attach мастера + create+attach slave + map + activate; `attachedMasterTabs` Set; `onNewTab` только трекает таб мастера (создание slave делает `syncNewMasterTab`); `await discoverActiveTab()` перед Enter; очистка `pendingSync`/`attachedMasterTabs` в `/stop`; удалён мёртвый `openTab` handler |
| `tests/unit/cdp-manager.test.js` | Тесты `getHttpTabs`, `attachToExistingTarget` |
| `tests/unit/multi-control-api.test.js` | Тесты `syncNewMasterTab`, `discoverActiveTab` |

**Ключевые изменения в логике:**
- `discoverActiveTab()` переписана: запрос `/json` через HTTP (вместо `Target.getTargets` через WS). Новый таб = page-таб из `/json`, отсутствующий в `targetSessions` мастера.
- `syncNewMasterTab()` теперь attach'ит таб мастера (чтобы работал ввод) и делает ручной attach созданных slave табов (антидетект не шлёт `attachedToTarget`).
- `/os-keyboard`: перед `keyDown` с `Enter` вызывается `await discoverActiveTab()` — Enter гарантированно уходит в актуальный таб.

### v0.9.1 (2026-07-01) — Fix duplicate slave tabs on tab creation

**Проблема:** `onNewTab` (от `Target.targetCreated`) И `syncNewMasterTab` (от HTTP polling) оба создавали табы в слейвах → каждый новый таб мастера порождал 2 таба в каждом слейве.

**Исправление:**

| Файл | Изменение |
|------|-----------|
| `src/api/multi-control.js` | `onNewTab` для мастера больше не создаёт slave табы — только трекает (`attachedMasterTabs.add`, `setActiveMasterTab`). Всё создание slave табов делает `syncNewMasterTab` |
| `tests/unit/multi-control-api.test.js` | Обновлён тест Ctrl+T — теперь проверяет `syncNewMasterTab` вместо `onNewTab` |

### v0.9.2 (2026-07-01) — Native slave tab detection + single pendingSync guard

**Проблема (v0.9.1 не решил):** Когда мастер кликает `_blank` ссылку, ивент диспатчится в слейв через `Input.dispatchMouseEvent`. Слейв тоже открывает таб нативно. Затем `syncNewMasterTab` создаёт ещё один таб через CDP → 2 таба в слейве.

Дополнительная проблема: `pendingSync` захватывался в двух отдельных `try/finally` блоках, создавая окно для race condition между polling и Ctrl+T.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/api/multi-control.js` | `syncNewMasterTab`: перед `createTab` проверяет HTTP `/json` слейва на наличие нативного таба (2 попытки с 150ms паузой). Если найден — attach+map вместо создания. `pendingSync` — единый блок на всю функцию |
| `docs/MULTI-CONTROL.md` | Обновлена история |

### v0.9.3 (2026-07-01) — Prevent native Ctrl+T in master browser

**Проблема:** Нативный OS-хук не блокирует Ctrl+T (`CallNextHookEx`). Браузер мастера получает шорткат и открывает нативный таб поверх CDP-созданного → в мастере 2 таба, в слейвах — табы для каждого.

**Исправление:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | SYNC_EVENT_SCRIPT: `e.preventDefault()` для Ctrl+T/Ctrl+N/Ctrl+W в keydown handler'е. Событие уходит в Node.js, но браузер не создаёт нативный таб |
| `docs/MULTI-CONTROL.md` | Обновлена версия |

### v0.9.6 (2026-07-02) — Fix Ctrl+W close tab + close slave tabs on master tab destroy

**Проблема:** Ctrl+W не работал — `e.preventDefault()` в sync script и `/os-keyboard` handler блокировали закрытие вкладки.

**Исправление:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | Убран `e.preventDefault()` для `KeyW` — браузер закрывает вкладку нативно. Добавлен метод `closeTarget(profileId, targetId)` для CDP `Target.closeTarget` |
| `src/api/multi-control.js` | `onTabDestroyed` теперь закрывает соответствующие slave-табы через `closeTarget` при уничтожении master-таба (Ctrl+W или X) |
| `docs/MULTI-CONTROL.md` | Обновлена версия |

### v0.9.5 (2026-07-02) — Eliminate duplicate tab on Ctrl+T (CDP createTab → native browser)

**Проблема (v0.9.3+v0.9.4 не решили):** При Ctrl+T создавалось 2 таба в каждом окне:
1. CDP `createTab('about:blank')` — от обработчика `/os-keyboard`
2. Нативный `chrome://newtab/` — физический Ctrl+T дошёл до браузера (антидетект-браузер игнорирует `e.preventDefault()`)

**Корень:** Антидетект-браузер не блокирует Ctrl+T через `e.preventDefault()` (вероятно, перехватывает шорткат на уровне browser chrome). Поэтому каждый Ctrl+T порождал две синхронизации для разных master targetId.

**Исправление (стратегия меняется):**

| Файл | Изменение |
|------|-----------|
| `src/api/multi-control.js` | `/os-keyboard` Ctrl+T больше не вызывает `cdpManager.createTab`. Позволяем браузеру открыть таб нативно, `discoverActiveTab` (HTTP polling) подхватывает и синхронизирует |
| `src/multi-control/index.js` | `onKeyDown` фильтрует Ctrl+T/Ctrl+N/Ctrl+W — не диспатчит их в слейвы (предотвращает побочные эффекты) |
| `src/multi-control/cdp-manager.js` | SYNC_EVENT_SCRIPT: удалён `e.preventDefault()` для `KeyT` (теперь НЕ блокируем нативный Ctrl+T), оставлен для `KeyN` и `KeyW` |
| `docs/MULTI-CONTROL.md` | Обновлена версия |

### v0.9.4 (2026-07-01) — Fix preventDefault for non-Latin keyboard layouts

**Проблема:** `e.key` зависит от раскладки клавиатуры. На русской раскладке `e.key='т'` для физической клавиши T, из-за чего `e.preventDefault()` не срабатывал и браузер открывал нативный таб.

**Исправление:**

| Файл | Изменение |
|------|-----------|
| `src/multi-control/cdp-manager.js` | Заменён `e.key` на `e.code` (`KeyT`/`KeyN`/`KeyW`) — не зависит от раскладки |
| `docs/MULTI-CONTROL.md` | Обновлена версия |

### v0.8.0 (2026-06-30) — Стабильная синхронизация activeMasterTab

**Проблема:** После клика по `_blank` ссылке и переключения на новый таб, клавиши из адресной строки (Enter, символы) уходили в первый таб слейвов вместо второго, из-за того что `activeMasterTab` не обновлялся.

**Исправления:**

| Файл | Изменение |
|------|-----------|
| `src/api/multi-control.js` | Фильтр stale событий: `mouseUp`, `mouseMove`, `scroll`, `keyUp`, `charInput` больше не обновляют `activeMasterTab` (строка 72) |
| `src/api/multi-control.js` | `onNavigate` теперь вызывает `setActiveMasterTab(masterTargetId)` (строка 114) |
| `src/api/multi-control.js` | Добавлен `cdpManager.onTabActivated` callback (строка 150) |
| `src/api/multi-control.js` | `/os-keyboard` best-effort запрос `Target.getTargets()` с таймаутом 300ms (строка 291) |
| `src/api/multi-control.js` | `/stop` очищает `cdpManager.onTabActivated` (строка 184) |
| `src/multi-control/cdp-manager.js` | Добавлен `this.onTabActivated = null` в constructor (строка 49) |
| `src/multi-control/cdp-manager.js` | Добавлен обработчик `Target.targetInfoChanged` (строка 267) |
| `src/multi-control/cdp-manager.js` | Добавлен `getPageTargets(profileId)` — запрос `Target.getTargets()` (строка 640) |
| `src/multi-control/cdp-manager.js` | Добавлен `getActiveTargetId(profileId)` — возвращает активный page target (строка 667) |

**Новые тесты (v0.8.0):**

| Файл | Тесты |
|------|-------|
| `tests/unit/cdp-manager.test.js` | `getPageTargets` (возвращает [] без connection), `getActiveTargetId` (null без connection), `onTabActivated` (инициализация, targetInfoChanged, не-page фильтр) |
| `tests/unit/multi-control-api.test.js` | `onTabActivated` (обновление activeMasterTab, неактивный controller, не-master), stale event filter (mouseUp не обновляет, mouseDown обновляет), `/os-keyboard` best-effort update (tid обновляет, null не меняет) |
| `tests/unit/multi-control.test.js` | `onNavigate` вызывает `setActiveMasterTab`, повторный вызов с тем же targetId не дублирует `_syncActiveTabToSlaves` |

### v0.7.0 (2026-06-30) — _blank/window.open sync
