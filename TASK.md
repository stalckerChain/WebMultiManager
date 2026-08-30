# TASK — Надёжная синхронизация wheel и scroll в mapped вкладках

## Контекст

Задача жизненного цикла вкладок завершена коммитом `f891f31`. Mapping вкладок,
`Ctrl+T`, `Ctrl+W`, Zerion onboarding и activation работают достаточно для
ручной проверки кликов и переключения tabs.

Полноценная проверка заблокирована: вращение колеса мыши в master не прокручивает
соответствующие slave tabs. Целевые тесты текущего состояния проходят
(`296 passed`), но закрепляют неверную модель scroll и не воспроизводят реальный
wheel lifecycle.

## Цель

Обеспечить синхронизацию прокрутки в соответствующей mapped вкладке каждого
slave для двух типов интерфейса:

1. основной document scroll (`window.scrollX/window.scrollY`);
2. прокручиваемые DOM-контейнеры, SPA-панели и extension pages, где
   `window.scrollY` не изменяется.

Scroll не должен попадать в default/info tab, не должен теряться во время
attach/navigation и не должен создавать повторную навигацию target.

## Подтверждённые причины

### 1. Реальный `wheel` намеренно отбрасывается

`SYNC_EVENT_SCRIPT` создаёт событие `wheel`, но
`src/os-input/input-capture.js` намеренно игнорирует его. В slave не отправляется
CDP `mouseWheel`.

### 2. Поддерживается только window scroll

Authoritative событие создаётся только обработчиком `window.addEventListener('scroll')`.
Если wheel прокручивает внутренний контейнер, `window.scrollX/window.scrollY` не
меняются и событие `scroll` не возникает.

### 3. Slave прокручивается только через `window.scrollTo`

`MultiController._applyDocumentScroll()` вызывает
`cdpManager.scrollToSession()`, который выполняет `window.scrollTo(x, y)`.
Такой вызов не прокручивает внутренний контейнер.

### 4. Mapping готов раньше execution context

Clicks используют `Input.dispatchMouseEvent` и работают сразу после attach.
Document correction использует `Runtime.callFunctionOn` и требует актуальный
default `executionContextId`.

`attachToExistingTarget()` возвращает session сразу после отправки
`Runtime.enable`, не дожидаясь `Runtime.executionContextCreated`. При отсутствии
context `scrollToSession()` возвращает `applied:false`, а controller удаляет
pending scroll без повторения.

### 5. Navigation lifecycle context не завершён

- `executionContextId` сохраняется при `Runtime.executionContextCreated`.
- Он не очищается при `Runtime.executionContextDestroyed` и
  `Runtime.executionContextsCleared`.
- После main-frame navigation старый ID может использоваться до появления нового
  context.

### 6. Созданный target навигируется повторно

Pair-sync создаёт target сразу с `expectedUrl`, затем `_applyMapping()` повторно
вызывает `navigateToSession()` на тот же URL. Это лишний раз пересоздаёт document
и execution context во время начала синхронизации.

### 7. Console fallback теряет identity master-target

В ветке `Runtime.consoleAPICalled` `cdpManager.onEvent()` вызывается без
`sessionId`. Пока binding ещё не готов и injected script использует
`console.log`, API не может получить `masterTargetId` из `targetBySid` и
отбрасывает wheel/scroll event.

## Согласованное решение

## 1. Wheel является основным способом пользовательской прокрутки

### Browser injection

В `SYNC_EVENT_SCRIPT` событие `wheel` обязано содержать:

- `clientX`, `clientY`;
- `deltaX`, `deltaY`;
- `deltaMode`;
- `ctrlKey`, `altKey`, `shiftKey`, `metaKey`;
- диагностические `scrollX`, `scrollY` master на момент wheel.

Не вызывать `preventDefault()` и не менять поведение wheel в master.

### InputCapture

В `src/os-input/input-capture.js` ветка `case 'wheel'` обязана вызвать:

```text
emit('wheel', normalizedWheelEvent)
```

Передать все перечисленные поля. Не превращать wheel в `scroll` и не изменять
абсолютное document state.

Нормализация delta выполняется ровно один раз в `InputCapture`:

- `deltaMode === 0`: оставить delta без изменения;
- `deltaMode === 1`: умножить `deltaX/deltaY` на `16` CSS px;
- `deltaMode === 2`: умножить `deltaX/deltaY` на `800` CSS px;
- отсутствующий `deltaMode` считать равным `0`.

Ненумерические delta заменить на `0`. Ненумерические coordinates заменить на
`0`. После нормализации в controller передаётся `deltaMode: 0`.

### API wiring

В `wireInputToController()` добавить ровно один listener:

```text
wheel → controller.onWheel(event)
```

`unwireInputFromController()` обязан снять его вместе с остальными listeners.
Повторный start/stop/start не создаёт дубликаты.

## 2. Отправлять wheel только в mapped slave session

В `MultiController` добавить `onWheel(params)`.

Алгоритм для каждого slave:

1. Вызвать `_getSlaveSession(slaveId)`.
2. Если mapped session отсутствует, пропустить slave. Legacy/default fallback для
   wheel запрещён даже при `activeMasterTab === null`.
3. Использовать viewport coordinates:
   `x = max(0, round(clientX))`, `y = max(0, round(clientY))`.
   Не использовать `pageX/pageY`, `masterScroll`, `slaveScroll` и положения окон.
4. Сформировать CDP modifiers bitmask:
   - Alt = `1`;
   - Ctrl = `2`;
   - Meta = `4`;
   - Shift = `8`.
5. Вызвать `dispatchMouseEventToSession()` с type `mouseWheel` и параметрами:
   `x`, `y`, нормализованные `deltaX/deltaY`, `modifiers`, `pointerType:'mouse'`.

Не вызывать `window.scrollTo()` непосредственно из wheel handler. Wheel должен
выполнить browser-native hit testing и прокрутить document либо контейнер под
курсором.

Один master wheel event создаёт не более одного `mouseWheel` dispatch на каждого
slave.

## 3. Сохранить absolute document correction

Существующий `window.scroll` flow оставить отдельным каналом коррекции:

```text
master window.scroll
  → absolute scrollX/scrollY
  → mapped slave session
  → window.scrollTo(scrollX, scrollY)
```

Он нужен для:

- выравнивания document scroll после browser clamp/layout differences;
- программного scroll master без wheel;
- PageUp/PageDown/Home/End и других способов изменения window scroll.

Wheel не создаёт synthetic `scroll` event. Если browser после wheel создаёт
настоящий `window.scroll`, wheel сначала прокручивает slave нативно, затем
absolute correction устанавливает итоговую позицию. Это не является двойным
накоплением: correction использует абсолютное состояние.

Для container scroll `window.scroll` отсутствует; результат обеспечивает только
mapped `mouseWheel`.

## 4. Ввести lifecycle готовности default execution context

### Session state

Для каждой CDP session хранить:

- `executionContextId: number | null`;
- `executionContextRevision: number`, начальное значение `0`;
- `contextWaiters: Set` ожидающих Promise.

Создавать эти поля во всех путях создания session:

- initial attach;
- auto-attach;
- `_attachToTarget()`;
- `attachToExistingTarget()`.

### Context events

При default `Runtime.executionContextCreated`:

1. Записать новый `executionContextId`.
2. Увеличить `executionContextRevision` на `1`.
3. Разрешить и удалить все `contextWaiters` этой session.

При `Runtime.executionContextDestroyed`:

- если уничтоженный ID равен session `executionContextId`, установить его в
  `null`;
- waiters не разрешать.

При `Runtime.executionContextsCleared`:

- установить `executionContextId = null` для session события;
- waiters не разрешать.

При main-frame `Page.frameNavigated` до re-injection и callbacks:

- установить `executionContextId = null` для session навигации;
- сохранить текущую revision до появления нового default context.

### Wait helper

Добавить:

```text
waitForDefaultExecutionContext(profileId, sessionId, options)
```

`options` содержит:

- `timeoutMs`, в production всегда `1000`;
- `afterRevision`, необязательный номер.

Helper:

- немедленно возвращает context, если ID числовой и revision больше
  `afterRevision` либо `afterRevision` не передан;
- иначе регистрирует waiter;
- возвращает `{executionContextId, revision}` при новом context;
- возвращает `null` по timeout;
- удаляет waiter по resolve/timeout;
- все waiters завершаются `null` при disconnect/target destruction/stop.

## 5. Не терять последнее absolute scroll state

В `_applyDocumentScroll(slaveId, pending)`:

1. Получить mapped session.
2. Вызвать `waitForDefaultExecutionContext(..., {timeoutMs:1000})`.
3. После await повторно проверить:
   - controller активен;
   - slave существует;
   - session всё ещё является mapped session active master tab;
   - `st.generation === pending.generation`.
4. Если generation устарела, не применять старое состояние: цикл обработает
   последнее `st.pending`.
5. Если context timeout и generation всё ещё актуальна, вернуть pending в
   `st.pending` и запланировать одну повторную попытку через `50` мс.
6. Максимум context retry для одной generation — `20` попыток. После этого
   увеличить `scrollSyncDiscarded` и удалить pending.
7. При готовом context вызвать `scrollToSession()`.

Scroll runner хранит только последнее абсолютное состояние. Новое master scroll
увеличивает generation и заменяет старый pending; backlog промежуточных позиций
не создавать.

`scrollToSession()` не использует default session и не выполняет
`Runtime.evaluate` fallback. Он вызывает `Runtime.callFunctionOn` только в
переданном готовом mapped context.

Если `Runtime.callFunctionOn` вернул ошибку отсутствующего/stale context:

1. очистить session `executionContextId`, только если он равен использованному;
2. вернуть `{applied:false, reason:'context-lost'}`;
3. controller применяет те же правила retry текущей generation.

## 6. Убрать повторную навигацию и ожидать новый context после реальной navigation

### `navigateToSession`

Сделать `navigateToSession(profileId, sessionId, url)` асинхронным:

1. Получить конкретную session.
2. Сохранить `beforeRevision`.
3. Выполнить `Page.navigate` через `_sendAndWait`.
4. Установить `executionContextId = null`.
5. Дождаться `waitForDefaultExecutionContext(..., {timeoutMs:1000, afterRevision: beforeRevision})`.
6. Вернуть `{navigated:true, contextReady:boolean}`.

### Pair-sync

В `_applyPairState/_applyMapping` решение о navigation принимать однозначно:

- identity candidate уже имеет `expectedUrl`: attach/map без `Page.navigate`;
- новый target создан непосредственно с `expectedUrl`: attach/map без повторного
  `Page.navigate`;
- new-tab создан с `about:blank` и master state изменился на другой URL:
  навигировать существующий mapped target ровно один раз;
- существующий mapping: получить текущий URL этого target через HTTP `/json`;
  если normalized current URL равен normalized expected URL — не навигировать;
  иначе вызвать и await `navigateToSession()` ровно один раз.

Pair revision считается applied только после attach и, когда navigation реально
потребовалась, после завершения `navigateToSession()`. `contextReady:false`
возвращает pair outcome `retry`; действуют существующие три pair-attempt с
интервалом 200 мс.

Для `new-tab` готовность context не требуется до первой реальной navigation.

## 7. Сохранить session identity в console fallback

В `Runtime.consoleAPICalled` вызывать:

```text
onEvent(consoleProfileId, event, msg.sessionId)
```

точно так же, как в `Runtime.bindingCalled`.

API `onEvent` продолжает получать `targetId` только через
`cdpManager.targetBySid.get(sessionId)`. Если session неизвестна, event безопасно
пропускается; default/info fallback запрещён.

## 8. Диагностика

Расширить debug counters:

- `wheelEventsReceived`;
- `wheelDispatchApplied`;
- `wheelDispatchSkippedNoMapping`;
- `scrollContextWaits`;
- `scrollContextTimeouts`;
- `scrollContextRetries`;
- существующие `scrollSyncApplied/Discarded` сохранить.

Не логировать координаты, delta и URL на info level. Ошибки context логировать с
`profileId`, `targetId`, `sessionId` и reason без содержимого страницы.

## Затрагиваемые файлы

### Production

- `src/multi-control/cdp-manager.js`
  - расширенный wheel payload injected script;
  - session context state/waiters;
  - context created/destroyed/cleared lifecycle;
  - async `navigateToSession`;
  - context-aware `scrollToSession` result;
  - sessionId в console fallback;
  - очистка waiters.
- `src/os-input/input-capture.js`
  - нормализация wheel;
  - emit wheel вместо игнорирования.
- `src/api/multi-control.js`
  - wheel wiring/unwiring;
  - устранение повторной navigation в pair-sync;
  - await context-ready navigation.
- `src/multi-control/index.js`
  - `onWheel()` и mapped session dispatch;
  - context wait/retry absolute correction;
  - диагностические counters.

GUI, native keyboard hook, REST API и SQLite не изменять.

### Tests

- `tests/unit/cdp-manager.test.js`
- `tests/unit/multi-control-api.test.js`
- `tests/unit/multi-control.test.js`

Новый test-файл не создавать.

## Обязательные тесты

### Injected script и InputCapture

1. Wheel payload содержит client coordinates, delta, deltaMode и modifiers.
2. `InputCapture.injectFromCdp({type:'wheel', ...})` emits один `wheel`.
3. Delta modes 0/1/2 нормализуются по правилам 1/16/800.
4. Wheel не превращается в synthetic `scroll`.
5. start/stop/start не дублирует wheel listener.

### Mapped wheel dispatch

1. Active master tab с mapping отправляет `mouseWheel` в mapped session, не в
   первую session.
2. Проверить `clientX/clientY`, normalized delta и modifiers bitmask.
3. Два slave получают по одному dispatch каждый.
4. Один slave без mapping пропускается, другой mapped продолжает работать.
5. При `activeMasterTab === null` default session не используется.
6. После закрытия/переключения tab wheel идёт в mapping нового active target.

### Container и document scroll

1. Последовательность только `wheel`, без `window.scroll`, вызывает
   `mouseWheel`, но не `scrollToSession`: модель container scroll.
2. `wheel → window.scroll` вызывает один `mouseWheel`, затем одну absolute
   correction на mapped session.
3. Программный `window.scroll` без wheel вызывает только absolute correction.
4. Никакой путь не использует default/info session.

### Execution context lifecycle

1. `executionContextCreated` записывает ID/revision и разрешает waiter.
2. `executionContextDestroyed` очищает только совпавший ID.
3. `executionContextsCleared` очищает ID.
4. Main-frame navigation очищает старый ID до callback.
5. Wait helper немедленно возвращает готовый context.
6. Wait helper с `afterRevision` ждёт именно новый context.
7. Timeout возвращает null и удаляет waiter.
8. Disconnect/target destruction завершает waiters значением null.

### Scroll во время attach/navigation

1. Scroll приходит до context; после `executionContextCreated` применяется к той
   же mapped session.
2. Пока context отсутствует, несколько absolute events оставляют только
   последнюю generation.
3. После появления context применяется только последняя позиция.
4. Stale context error очищает ID и повторяет текущую generation после нового
   context.
5. После 20 timeout retries pending удаляется и увеличивается discard counter.
6. Смена active tab во время ожидания запрещает применение в старую session.

### Pair-sync navigation

1. Target, созданный с expected URL, не получает второй `Page.navigate`.
2. Identity candidate с expected URL не получает `Page.navigate`.
3. Mapped blank target при `new-tab → onboarding` получает ровно одну navigation.
4. Existing mapped target с уже совпавшим URL не навигируется.
5. Existing mapped target с другим URL навигируется ровно один раз и ждёт новую
   context revision.
6. Pair revision не applied при `contextReady:false`.

### Console fallback

1. `Runtime.consoleAPICalled` передаёт фактический `sessionId` в `onEvent`.
2. Wheel/scroll console event разрешается в правильный master target.
3. Неизвестный sessionId не отправляет input в slave.

Тесты должны проверять production functions/callbacks. Не создавать копии
реализации внутри test-файлов.

## Автоматическая проверка

1. `npx vitest run tests/unit/cdp-manager.test.js tests/unit/multi-control-api.test.js tests/unit/multi-control.test.js`
2. `npm test`
3. `npm run lint`
4. Убедиться, что целевые тесты падают при возврате каждого дефекта:
   - игнорирование wheel;
   - wheel dispatch в default session;
   - только `window.scrollTo` без container wheel;
   - немедленный discard до готовности context;
   - сохранение stale executionContextId;
   - повторный `Page.navigate` созданного target;
   - console event без sessionId.

## Ручная проверка

Проверять master и минимум четыре slave.

### Обычная document page

1. Открыть длинную обычную страницу.
2. Медленно прокрутить вниз/вверх колесом.
3. Выполнить быстрые серии вниз/вверх/вниз.
4. Проверить одинаковую итоговую window scroll position.
5. Проверить click после scroll: координаты должны остаться корректными.

### Scrollable container

1. Открыть страницу с внутренней прокручиваемой панелью.
2. Навести курсор внутрь панели.
3. Прокрутить wheel, не изменяя `window.scrollY`.
4. Проверить прокрутку соответствующей панели во всех slave.
5. Навести курсор вне панели и проверить document scroll отдельно.

### Zerion onboarding/tab

1. Сразу после запуска открыть Zerion onboarding с `windowType=tab`.
2. Дождаться mapping.
3. Прокрутить onboarding wheel.
4. Проверить все slave runtime-specific tabs.
5. Переключить tab и вернуться; scroll должен идти в актуальный mapping.

### Context races

1. Нажать `Ctrl+T` и сразу начать scroll до завершения navigation.
2. Ввести URL и продолжать wheel во время загрузки.
3. Проверить, что после готовности применяется последнее состояние, а info-tab
   не изменяется.
4. Повторить с медленным slave: остальные работают независимо.

### Lifecycle regression

1. Повторить `Ctrl+W` первой/средней/последней вкладки.
2. Создать новый tab после серии закрытий.
3. Проверить tabs/clicks/keyboard и wheel.
4. Убедиться, что исправление scroll не меняет mapping lifecycle из `f891f31`.

## API, безопасность и очистка

- REST API и DB schema не изменять.
- Wheel отправлять только в mapped target ID/session.
- Не выполнять пользовательские значения через JS-конкатенацию.
- `window.scrollTo` arguments передавать через `Runtime.callFunctionOn.arguments`.
- Context waiters/timers очищать при target destruction, slave remove, stop и
  disconnect.
- Не логировать полный URL, page content, cookies, credentials и input values.

## Риски и принятые решения

- Native wheel может давать небольшие layout-dependent различия document scroll.
  Absolute `window.scroll` correction является авторитетным выравниванием.
- Для container scroll абсолютной коррекции нет; browser-native wheel выбран
  намеренно, потому что только он выполняет корректный hit testing.
- При разных layout контейнер под одинаковыми viewport coordinates может
  отличаться. Проект уже синхронизирует размеры/fingerprint; дополнительный DOM
  selector mapping в эту задачу не входит.
- Ctrl+wheel передаётся с CDP Ctrl modifier и повторяет browser-native действие в
  mapped tab. Отдельный API zoom не вводить.
- Context wait ограничен: 1000 мс на ожидание и 20 retries по 50 мс. Бесконечные
  timers запрещены.
- Временно unmapped slave пропускает wheel вместо отправки в info-tab. Recovery
  существующей tab lifecycle задачи создаст mapping, последующие wheel events
  начнут работать.

## Критерии приёмки

- Wheel прокручивает mapped slave tabs на document pages.
- Wheel прокручивает внутренние контейнеры при неизменном `window.scrollY`.
- Один wheel создаёт максимум один `mouseWheel` dispatch на slave.
- Document scroll дополнительно выравнивается абсолютной correction без backlog.
- Ни wheel, ни correction не используют default/info session.
- Scroll до готовности context не теряется: применяется последняя generation.
- Stale context после navigation не используется.
- Target, созданный с expected URL, не навигируется повторно.
- Console fallback сохраняет master session identity.
- `Ctrl+T`, `Ctrl+W`, Zerion tab/popup, clicks, keyboard и tab focus не
  регрессируют.
- Целевые тесты, `npm test` и `npm run lint` проходят.
