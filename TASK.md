# TASK — Синхронизация кликов и Ctrl+R, амплитуда курсора, ручной стенд

## Статус

Решение согласовано пользователем на гейте №1. Это план для разработчика.
Архитектор не реализует задачу и не изменяет другие файлы проекта.

## Контекст

На production запущены пять профилей: один master и четыре slave. После запуска
Multi-Control новый tab синхронно открылся во всех профилях, URL и Enter
передались, страница открылась везде, wheel/scroll работал во всех slave. Клик по
кнопке сработал только в master и одном slave, а `Ctrl+R` — только в master.
После ручной перезагрузки проблемных slave клики начали работать. Кроме того,
синтетический курсор slave движется по слишком широким кривым Безье и заметно
дёргается.

Нужен также автономный HTML-стенд в каталоге тестов для ручной проверки движения
курсора, координат и попадания кликов.

## Подтверждённые причины

### 1. Mouse events теряют viewport coordinates

`SYNC_EVENT_SCRIPT` в `src/multi-control/cdp-manager.js` уже отправляет для
`mousemove`, `mousedown` и `mouseup` обе системы координат:

- `x/y = event.pageX/pageY`;
- `clientX/clientY = event.clientX/clientY`.

Но `src/os-input/input-capture.js` сохраняет только `x/y`. Затем
`MultiController` передаёт page coordinates в `_toSlaveCoords()`, где из них
вычитается `slaves.get(slaveId).scroll`.

Это неверно: CDP `Input.dispatchMouseEvent` ожидает координаты относительно
viewport главного frame в CSS pixels, то есть `clientX/clientY` без scroll и
window offsets.

Дополнительно `slaves.get(slaveId).scroll` хранится один раз на профиль, а не на
mapped tab. Начальное значение читается из default session и после открытия или
навигации другой вкладки может относиться к другому target. Поэтому разные slave
получают разные конечные точки одного клика. Ручной reload может временно
выровнять scroll/layout state и скрыть ошибку.

Успешный scroll во всех slave подтверждает, что mapping активной вкладки в момент
проверки существует. Wheel не имеет найденного coordinate-дефекта: `onWheel()`
уже использует `clientX/clientY` напрямую и не применяет scroll/window offsets.

### 2. Ctrl+R не реализован как mapped browser action

Native keyboard hook отправляет boolean modifiers в
`/api/multi-control/os-keyboard`. `MultiController.onKeyDown/onKeyUp` копирует их
в `Input.dispatchKeyEvent`, но CDP ожидает integer bitmask `modifiers`:

- Alt = `1`;
- Ctrl = `2`;
- Meta/Command = `4`;
- Shift = `8`.

Поля `ctrlKey`, `sourcePid` и `altGr` не являются CDP-параметрами. Без
`modifiers: 2` renderer не видит Ctrl. При этом browser-level reload надёжнее
синхронизировать прямым `Page.reload` в mapped session, а не эмуляцией клавиш.

Обычный текст работает через `Input.insertText`, а Enter не требует modifier;
это не опровергает дефект `Ctrl+R`.

### 3. Ghost-cursor использует слишком большой standard spread

`MouseSmoother.setTarget()` вызывает `ghost-cursor.path()` без
`spreadOverride`. В `ghost-cursor@1.4.2` default spread равен расстоянию между
точками, ограниченному диапазоном `2..200` CSS px. На длинном движении anchors
могут иметь масштаб отклонения до 200 px. Частые `mousemove` пересчитывают путь
со случайными anchors, поэтому широкая дуга выглядит как дёргание.

Пользователь согласовал уменьшение spread примерно втрое. Кривые Безье,
отдельная траектория каждого slave, скорость, backpressure, resampling и точный
`flush()` перед кликом должны сохраниться.

## Цели

1. Mousemove, mouseDown и mouseUp попадают в одинаковую viewport-точку mapped
   tab каждого slave независимо от scroll state других вкладок.
2. Human-like движение через `MouseSmoother` и кубические кривые Безье
   сохраняется, но боковая амплитуда уменьшается примерно в три раза.
3. `Ctrl+R` перезагружает активную mapped вкладку каждого slave;
   `Ctrl+Shift+R` выполняет hard reload без cache.
4. Отказ или отсутствие mapping одного slave не блокирует остальные.
5. Появляется локальная HTML-страница для ручной визуальной проверки.

## Не входит в задачу

- DOM/selector-based click mapping.
- Масштабирование координат между разными responsive layouts.
- Перемещение реального OS-курсора в окнах slave.
- Изменение tab identity/reconciliation, Zerion lifecycle или scroll
  architecture.
- Новые REST endpoints, GUI-настройки, зависимости или DB migration.
- Изменение версии, `package.json` или `CHANGELOG.md`.

## Согласованное решение

### 1. Единые viewport coordinates для мыши

#### InputCapture

В `src/os-input/input-capture.js` для `mouseMove`, `mouseDown` и `mouseUp`
сохранять:

- `clientX` и `clientY`;
- существующие `x/y` только как диагностические page coordinates;
- `button` и `clickCount`, если присутствуют.

Не подменять отсутствующие `clientX/clientY` нулями: это создаст событие в левом
верхнем углу. Production script всегда обязан присылать viewport coordinates.
Событие без двух конечных чисел пропускать в controller с debug counter, но без
fallback на `pageX/pageY`.

#### MultiController

В `src/multi-control/index.js` заменить mouse-specific применение
`_toSlaveCoords(pageX, pageY, slaveId)` на простой helper:

```text
x = max(0, round(clientX))
y = max(0, round(clientY))
```

Одинаковая пара используется для каждого slave. Не учитывать `masterScroll`,
slave scroll, `windowPositions`, monitor coordinates и device pixel ratio.

Применить helper во всех mouse paths:

- `onMouseMoved()` / `_processMove()`;
- `onMousePressed()`;
- `onMouseReleased()`;
- `_broadcastMouse()`;
- обновление target smoother непосредственно перед `flush()`.

`slaves.get(slaveId).scroll` оставить только для absolute document scroll
correction. Не использовать его для mouse hit testing.

Сохранить lifecycle:

```text
master clientX/clientY
  -> controller throttle/latest-event-wins
  -> MouseSmoother.setTarget(clientX, clientY)
  -> промежуточные Input.dispatchMouseEvent('mouseMoved')
  -> flush() перед press/release
  -> mousePressed/mouseReleased в точной конечной точке
```

Не добавлять отдельный synthetic `click`: browser slave формирует click из пары
`mousePressed + mouseReleased`, как сейчас.

### 2. Уменьшить spread кривой Безье втрое

В `src/multi-control/mouse-smoothing.js` добавить option с default
`spreadFactor = 1 / 3`. Не добавлять global config, GUI setting или новую
архитектурную сущность.

В `setTarget()` вычислять:

```text
distance = hypot(target.x - from.x, target.y - from.y)
defaultSpread = clamp(distance, 2, 200)
spreadOverride = defaultSpread * spreadFactor
```

Передавать в существующий `path()`:

```text
{ moveSpeed, useTimestamps, spreadOverride }
```

При factor `1/3` диапазон масштаба становится приблизительно `0.67..66.67`
CSS px вместо `2..200`.

Не импортировать private files `ghost-cursor`; clamp реализовать локально.
Не менять:

- `moveSpeed = 5`;
- `stepInterval` profiles `8/12/16`;
- `maxPoints` profiles `60/40/30`;
- timestamp scheduling;
- backpressure `maxLagMs`;
- `_resamplePoints()`;
- `flush()` и точную final point.

Меньшая дуга может немного сократить общее время конкретного движения, но
скорость в CSS px и dispatch profiles остаются прежними. Дополнительную
компенсацию времени не вводить.

### 3. Корректные keyboard modifiers

В `src/multi-control/index.js` добавить локальное преобразование boolean flags в
CDP modifier bitmask и использовать его в `onKeyDown/onKeyUp`.

Перед отправкой сформировать разрешённый CDP payload, не копировать весь API
event. Сохранить необходимые поля:

- `key`, `code`, `windowsVirtualKeyCode`;
- `nativeVirtualKeyCode`, если задан;
- очищенный `text` для управляющего keyDown;
- `autoRepeat`, `isKeypad`, `isSystemKey`, `location`, если заданы;
- рассчитанный `modifiers`.

Не передавать `sourcePid`, boolean modifier fields и `altGr` в CDP. Printable
text продолжает идти только через `Input.insertText`.

### 4. Явный mapped reload для Ctrl+R

#### CdpManager

В `src/multi-control/cdp-manager.js` добавить:

```text
reloadSession(profileId, sessionId, { ignoreCache })
```

Метод обязан:

1. Найти session только в `browserConnections.get(profileId).targetSessions`.
2. Не использовать `sessions.get(profileId)` и default/info fallback.
3. Вызвать `Page.reload` в найденной session.
4. Вернуть status/result для applied, missing session и CDP error.

Существующий `Page.frameNavigated` lifecycle должен переустановить binding после
reload. Не вызывать `Page.navigate` и не создавать второй navigation.

#### MultiController

Добавить метод наподобие `reloadActiveSlaves({ignoreCache})`:

1. Зафиксировать текущий `activeMasterTab`.
2. Для каждого slave получить session через `_getSlaveSession(slaveId)`.
3. При отсутствии mapping пропустить только этот slave.
4. Вызвать `cdp.reloadSession()` для mapped session.
5. Изолировать ошибки через `Promise.allSettled` или эквивалент.
6. Не reload-ить master: master Chromium обрабатывает сочетание нативно.

#### OS keyboard route

В `src/api/multi-control.js`, после проверки `sourcePid === masterPid`, отдельно
распознать physical `R` по нормализованному `event.key`/`event.code`:

- `Ctrl+R`, без Alt/Meta: `ignoreCache:false`;
- `Ctrl+Shift+R`, без Alt/Meta: `ignoreCache:true`.

На `keyDown` запустить mapped reload и не передавать `R keyDown` в обычный
`controller.onKeyDown()`. Route не должен блокировать native-hook HTTP request
длительным CDP timeout: запустить обработанный Promise и сразу вернуть
`{ok:true, action:'reload'}`. Ошибки каждого slave логируются внутри операции.

Не менять route-level special handling `Ctrl+T` и `Ctrl+W`. Сохранить также
существующий controller-level block `Ctrl+N`: это browser-level сочетание не
должно уходить в `Input.dispatchKeyEvent`. Предпочтительно не форвардить
`R keyUp`, пока Ctrl ещё нажат, но не вводить сложное глобальное состояние клавиш
ради редкого обратного порядка отпускания.

### 5. Диагностика

Расширить существующие debug stats в `MultiController`:

- `mouseEventsSkippedInvalidViewport`;
- `mouseDispatchApplied`;
- `mouseDispatchSkippedNoMapping`;
- `reloadRequests`;
- `reloadApplied`;
- `reloadSkippedNoMapping`;
- `reloadFailed`.

Счётчики должны отличать coordinate error от missing mapping. Не логировать
каждый mousemove на info level, URL, page content или пользовательский ввод.

### 6. Локальный HTML-стенд

Создать автономный файл без CDN/network/build step:

```text
tests/manual/multi-control-input-grid.html
```

Он должен открываться как `file:///...` во всех профилях.

#### Внешний вид

- Нейтральная, неяркая палитра.
- Большая регулярная сетка с фиксированным размером клетки в CSS px.
- Номера row/column и достаточный contrast.
- Страница выше viewport для проверки после document scroll.
- Небольшой sticky/fixed HUD, не перекрывающий основную область.

#### Cursor visualization

На `mousemove` показывать overlay marker/crosshair с `pointer-events:none` в
`event.clientX/clientY`. В slave marker двигается от synthetic CDP mouseMoved и
показывает промежуточные точки Безье.

HUD показывает:

- `clientX/clientY`;
- `pageX/pageY`;
- row/column клетки под курсором;
- координаты последнего click;
- число clicks после загрузки.

#### Click visualization

На `click`:

1. Найти grid cell под фактической точкой.
2. Добавить persistent highlight.
3. Поставить небольшой marker в точной позиции click.
4. Не снимать подсветку предыдущих cells.
5. Очищать состояние только reload страницы; localStorage не использовать.

Overlay элементы обязаны иметь `pointer-events:none`, чтобы стенд не менял hit
testing.

## Затрагиваемые файлы

### Production

- `src/os-input/input-capture.js` — client coordinates move/down/up.
- `src/multi-control/index.js` — viewport mouse path, keyboard modifiers,
  mapped reload orchestration и counters.
- `src/multi-control/mouse-smoothing.js` — `spreadFactor=1/3` и
  `spreadOverride`.
- `src/multi-control/cdp-manager.js` — session-specific `Page.reload`.
- `src/api/multi-control.js` — `Ctrl+R`/`Ctrl+Shift+R` handling.

### Tests

- `tests/unit/os-input.test.js`
- `tests/unit/multi-control.test.js`
- `tests/unit/mouse-smoothing.test.js`
- `tests/unit/cdp-manager.test.js`
- `tests/unit/multi-control-api.test.js`
- новый `tests/manual/multi-control-input-grid.html`

### Документация

- `docs/MULTI-CONTROL.md` — mouse coordinate contract, mapped reload,
  уменьшенный Bezier spread и manual stand.

Не изменять GUI, native C++ hook, DB, public REST contract, `package.json`,
версию и `CHANGELOG.md`.

## Порядок реализации

1. Добавить падающие regression tests для client coordinates, stale scroll и
   `Ctrl+R`.
2. Исправить `InputCapture` contract.
3. Перевести controller mouse pipeline на viewport coordinates и заменить
   tests, закрепляющие page/scroll formula.
4. Добавить уменьшенный `spreadOverride` и smoother tests.
5. Нормализовать keyboard modifiers и sanitise CDP key payload.
6. Добавить session-specific `Page.reload`, controller orchestration и route.
7. Добавить counters.
8. Создать manual HTML-стенд.
9. Обновить `docs/MULTI-CONTROL.md`.
10. Выполнить targeted и полные проверки.

## Обязательные автоматические тесты

### InputCapture

1. `mouseMove`, `mouseDown`, `mouseUp` сохраняют `clientX/clientY` и
   диагностические `x/y`.
2. Down/up сохраняют button/clickCount.
3. Missing client coordinates не заменяются нулями.
4. Wheel и scroll behavior не меняются.
5. CDP keyboard events по-прежнему не проходят через `InputCapture`.

### Mouse dispatch

1. Master + четыре mapped slave получают move/press/release в одинаковых
   rounded client coordinates.
2. У slave намеренно разные stale `slaves.get(id).scroll`; mouse result одинаков.
3. Разные `windowPositions` не меняют coordinates.
4. После scroll `pageY != clientY`; используется client coordinate.
5. Invalid client coordinates не вызывают dispatch в `(0,0)`.
6. Unmapped slave пропускается, остальные продолжают.
7. Dispatch идёт в session active mapping, не first/default session.
8. Press после pending move выполняет `setTarget(clientX, clientY)`, `flush()`,
   затем press.
9. Дополнительный synthetic click не появляется.

Переписать/удалить assertions, требующие `pageX - slaveScroll`: они закрепляют
найденный дефект.

### MouseSmoother

1. `pathFn` получает `spreadOverride`.
2. Distance `300`: spread `200` превращается примерно в `66.67`.
3. Distance `90`: spread примерно `30`.
4. Для короткого distance factor применяется к minimum spread.
5. `moveSpeed` и `useTimestamps` не меняются.
6. Final point path и `flush()` точно равны target.
7. Retarget начинается с текущей промежуточной точки.
8. Resampling, backpressure и profiles `stepInterval/maxPoints` не регрессируют.

Не писать flaky statistical test поверх `Math.random`; проверять deterministic
options через injected `pathFn`.

### Keyboard modifiers

1. Alt/Ctrl/Meta/Shift формируют `1/2/4/8` и combinations.
2. Transport-only fields не попадают в CDP payload.
3. Enter/Backspace/navigation keys продолжают dispatch-иться.
4. Printable symbols идут только через `insertText`.
5. Blocks `Ctrl+T/W/N` не регрессируют.

### Page.reload и route

1. `reloadSession` отправляет `Page.reload` с правильным `sessionId`.
2. `ignoreCache:false` для `Ctrl+R` и `true` для `Ctrl+Shift+R`.
3. Missing profile/session не использует default session.
4. Event принимается только от foreground PID master.
5. `Ctrl+R keyDown` не уходит в ordinary `onKeyDown`.
6. Master + четыре mapped slave: каждый slave получает ровно один reload своей
   mapped session.
7. Один slave без mapping пропускается; остальные reload-ятся.
8. Reject одного slave не отменяет остальные.
9. Route отвечает быстро и не ждёт долгий CDP timeout.
10. `Ctrl+T`, `Ctrl+W`, `Ctrl+N`, Enter и printable flow сохраняются.

## Автоматическая проверка

```text
npx vitest run tests/unit/os-input.test.js tests/unit/mouse-smoothing.test.js tests/unit/cdp-manager.test.js tests/unit/multi-control.test.js tests/unit/multi-control-api.test.js
npm test
npm run lint
```

Baseline до реализации: эти пять unit files проходят, всего `404 passed`.
Это не доказывает корректность: теста Ctrl+R нет, часть mouse tests фиксирует
ошибочную page/scroll formula.

## Ручная проверка

Использовать один master и четыре slave с одинаковыми content viewport sizes.

### Подготовка

1. Запустить пять профилей и Multi-Control.
2. Открыть новый tab в master.
3. Открыть абсолютный `file:///` URL
   `tests/manual/multi-control-input-grid.html`.
4. Убедиться, что тот же target открылся во всех slave.

### Движение

1. Провести курсор по горизонтали и диагонали.
2. Marker каждого slave должен идти плавно через промежуточные точки, без
   телепортации.
3. Ширина дуги должна быть визуально примерно втрое меньше production.
4. Повторить быстрые движения с частой сменой направления; сильное виляние при
   retarget не допускается.

### Клики

1. Кликнуть центр выбранной клетки.
2. Сравнить client coordinates и row/column всех профилей.
3. Та же клетка должна подсветиться во всех пяти профилях.
4. Повторить на границах и углах клеток.
5. Предыдущие клетки остаются подсвеченными до reload.
6. Прокрутить страницу и повторить при `pageY != clientY`.
7. Повторить после открытия второй вкладки и навигации.

### Reload

1. Нажать `Ctrl+R`: все четыре mapped slave перезагружают текущую вкладку, и
   persistent highlights очищаются во всех пяти профилях.
2. Default/info и неактивные tabs не reload-ятся.
3. Нажать `Ctrl+Shift+R` и проверить тот же target set.
4. Удалить mapping одного slave: остальные должны reload-иться.

### Regression

Проверить text input, Enter, `Ctrl+T`, `Ctrl+W`, `Ctrl+N`, tab activation,
document и container wheel, click после reload, Zerion onboarding/tab/popup.

## Риски и trade-offs

### Разные layouts

Одинаковые CSS viewport coordinates корректны при одинаковом расположении
content. Разные viewport sizes, browser zoom, responsive breakpoints, A/B
content или реклама могут дать разные DOM targets. Percentage scaling также не
гарантирует semantic match, поэтому не входит в задачу. Manual grid отделяет
этот риск от ошибки dispatch.

### Human-like randomness

Каждый slave продолжает генерировать собственные случайные anchors. Траектории
не обязаны пиксельно совпадать; совпадать обязана final viewport point. Общую
траекторию для всех slave не вводить.

### Reload state

`Page.reload` очищает несохранённое page state как native reload. Действие
выполняется только по явному master shortcut и только для active mapping.

### Mapping race

Reload и mouse обязаны использовать session текущего `activeMasterTab` без
default fallback. Если mapping исчез до dispatch, безопаснее пропустить slave и
увеличить counter, чем затронуть неправильный tab.

### Производительность

Уменьшение spread не увеличивает число точек или dispatch frequency. Не добавлять
DOM inspection, screenshots или awaited CDP round trips в mousemove path.

## Критерии приёмки

- Master и четыре slave получают mouse events в одинаковых `clientX/clientY`
  mapped sessions.
- Stale scroll другого tab/profile не влияет на hover/click.
- Wheel/document scroll остаются работоспособными.
- Движения продолжают идти через `MouseSmoother` и кривые Безье.
- Боковой spread уменьшен приблизительно втрое.
- `flush()` гарантирует точную final point перед click.
- `Ctrl+R` reload-ит active mapped tab всех доступных slave ровно один раз.
- `Ctrl+Shift+R` выполняет mapped hard reload.
- Ошибка одного slave не блокирует остальные.
- Default/info и inactive tabs не получают mouse, keyboard или reload.
- Manual HTML показывает synthetic cursor, обе системы координат и persistent
  click highlights до reload.
- Targeted tests, полный `npm test` и `npm run lint` проходят.
- Версия, DB, public API, GUI и dependencies не изменены.
