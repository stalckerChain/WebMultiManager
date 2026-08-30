# TASK — Локальное время во всём интерфейсе

## Статус

Решение согласовано пользователем на гейте №1. Первая реализация выполнена, но
ручная проверка выявила регрессию layout: в конце прокрутки внешний `<main>` всё
ещё прокручивается и часть controls Profiles/Proxies уезжает под app header.
Ниже добавлен обязательный корректирующий план для разработчика. Архитектор не
реализует задачу и не изменяет другие файлы проекта.

## Постановка задачи

Во всех местах GUI, где отображается конкретная дата или время, показывать
локальное время компьютера, на котором открыт интерфейс. Запрещены фиксированные
прибавки/вычитания часов и жёстко заданный часовой пояс.

Охват: список текущих runs, история runs, ближайший запуск расписания, список
пропущенных запусков, панель логов и будущие места, использующие общий formatter.

В эту же задачу входит layout-правка экранов Profiles и Proxies: верхнее меню,
заголовок страницы, поиск/основные действия, панель массовых действий и шапка
таблицы должны оставаться видимыми. Вертикально прокручиваются только строки
таблицы; пагинация остаётся доступной снизу.

## Подтверждённая причина

Backend возвращает timestamps в смешанных форматах:

- SQLite `CURRENT_TIMESTAMP` создаёт UTC без маркера зоны:
  `2026-08-30 10:00:00`;
- application code сохраняет ISO UTC: `2026-08-30T10:00:00.000Z`;
- scheduler сохраняет `planned_start_at` как ISO UTC с `Z`.

`new Date('2026-08-30 10:00:00')` воспринимает SQLite-строку как локальную, хотя
она обозначает UTC. Поэтому одни значения получают локальное смещение, а другие
нет. В GUI несколько независимых formatter-ов и два места выводят
`planned_start_at` сырой строкой.

## Цели

1. Все абсолютные моменты показываются в системном часовом поясе renderer.
2. SQLite UTC без зоны и ISO UTC разбираются одинаково корректно.
3. Нет ручного `+N/-N часов` и жёсткого `timeZone`.
4. Duration runs корректна при смешанных входных форматах.
5. Некорректные данные не выводят `Invalid Date`.
6. На Profiles и Proxies при любом размере страницы верхние controls и шапка
   таблицы не уходят при прокрутке строк.
7. Высота таблицы автоматически учитывает header, StatusBar, Terminal и LogPanel,
   включая раскрытие нижних панелей.

## Не входит в задачу

- Изменение БД, миграция timestamps, API или WebSocket-контрактов.
- Изменение scheduler и семантики `time_of_day`.
- Часовой пояс proxy/profile или настройка зоны в приложении.
- Служебное время main-process лог-файлов и их имён.
- Изменение версии, зависимостей или `CHANGELOG.md`.
- Глобальное закрепление controls на Settings, Extensions и Automation.
- Layout `AutomationMatrix.vue`: существующий table scroll
  `calc(100vh - 300px)` не изменять в этой задаче.
- Layout раскрытой task-матрицы внутри `AutomationRuns.vue`: существующий
  `max-h-[calc(100vh-300px)]` не изменять. Сам файл затрагивается только ради
  локального времени и общего timestamp parser.

## Согласованное решение

### 1. Общий модуль дат renderer

Создать `gui/src/renderer/utils/dateTime.js` с API:

- `parseTimestamp(value)` — валидный `Date` либо `null`;
- `formatLocalDateTime(value, options?)` — локальная дата и время;
- `formatLocalTime(value, options?)` — локальное время.

Допустим helper получения миллисекунд для duration.

Правила parsing:

1. `null`, `undefined`, пустая строка и мусор → `null`.
2. `Date` и number принимать только при конечном timestamp.
3. Строку с `Z`, `+HH:mm` или `-HH:mm` разбирать штатно.
4. SQLite UTC `YYYY-MM-DD HH:mm:ss` и вариант с долями секунды нормализовать:
   заменить пробел на `T` и добавить `Z`.
5. ISO-подобную `YYYY-MM-DDTHH:mm:ss` без зоны тоже считать UTC согласно
   backend-контракту.
6. Не применять фиксированный offset вручную.

Форматировать через `Intl.DateTimeFormat`, `toLocaleString` или
`toLocaleTimeString` без свойства `timeZone`. Runtime сам использует системную
зону компьютера. Locale не фиксировать. Не кэшировать обнаруженную timezone.

### 2. Runs и история

В `AutomationRuns.vue`:

- заменить локальный `formatDate()` на общий formatter;
- использовать общий parser для `started_at`/`completed_at` и duration;
- сохранить обновление running duration раз в секунду и формат `HH:mm:ss`;
- локальную генерацию имени `Run YYYY-MM-DD HH:mm` оставить: текущие
  `getFullYear/getHours` уже используют время компьютера.

В `AutomationHistory.vue` заменить локальное форматирование и parsing duration
общими helper-ами, сохранив текущий пользовательский формат длительности.
Duration — разность instants, timezone к ней отдельно не применять.

### 3. Scheduler и missed runs

В `AutomationScheduler.vue` форматировать
`record.next_scheduled_run.planned_start_at` общим formatter-ом.

В `App.vue` так же форматировать `item.planned_start_at` в missed modal.

`record.time_of_day` не конвертировать: это локальное wall-clock правило
расписания `HH:MM`, а `planned_start_at` — конкретный UTC instant.

### 4. Панель логов

В `LogPanel.vue` заменить локальный `formatTime()` общим `formatLocalTime()`.
Сохранить миллисекунды и 24-часовой вывод (`hour12: false`), но удалить
фиксированную locale `en-US`. Logger уже выдаёт ISO UTC с `Z`.

### 5. Fallback

Никогда не показывать `Invalid Date`:

- `''` для опционального скрываемого timestamp;
- `'-'` для самостоятельной ячейки/заголовка.

Fallback может задаваться formatter-у или caller-у, но parsing не дублировать.

### 6. Непрокручиваемая верхняя область Profiles и Proxies

Подтверждённая причина текущего поведения: `Layout.vue` содержит внешний
`<main class="flex-1 overflow-auto">`, а таблицы дополнительно получают
собственный scroll с высотой `calc(100vh - 260px)` в `Profiles.vue` и
`calc(100vh - 200px)` в `Proxies.vue`. Эти viewport-формулы не учитывают
фактическую высоту header, пагинации, StatusBar и раскрываемых Terminal/LogPanel.
В результате появляется внешний scroll страницы, который уводит controls.

Требуемая структура обоих экранов:

```text
page: flex column, height: 100%, min-height: 0
  controls: flex-none
    title + primary actions/search
    bulk actions + selected count
  table region: flex: 1, min-height: 0
    table header: always visible
    table body: vertical scroll container
    pagination: always visible at bottom
```

В `Profiles.vue` и `Proxies.vue`:

- корневой элемент сделать `h-full min-h-0 flex flex-col`;
- объединить верхние две строки в непрокручиваемую `flex-none` область;
- таблицу поместить в `flex-1 min-h-0` region;
- вертикальный overflow разрешить только body строк;
- сохранить горизонтальный scroll таблицы, selection, sorting и pagination;
- убрать viewport-зависимые `calc(100vh - ...)`;
- удалить/заменить существующий ручной sticky CSS в `Profiles.vue`, чтобы
  Ant Design table header не имел двух конкурирующих sticky-механизмов;
- применить одну и ту же layout-схему к обоим экранам.

Предпочтительно использовать CSS flex sizing и существующий scroll API Ant
Design Vue. Если Ant Table не может получить фактическую доступную высоту только
через CSS, допустим локальный composable/helper с `ResizeObserver`, который
измеряет table region и обновляет `scroll.y`. В этом fallback-варианте:

- наблюдать container, а не `window.innerHeight`;
- пересчитывать высоту при раскрытии/сворачивании Terminal и LogPanel;
- отключать observer при unmount;
- не добавлять polling, фиксированные offsets и глобальные window listeners без
  cleanup;
- ограничить высоту body значением `0` или техническим минимумом `1px`. Не
  использовать положительный UX-минимум, который способен сделать таблицу выше
  доступного region.

`Layout.vue` не переводить глобально в `overflow-hidden`: остальные страницы
пока рассчитывают на внешний scroll. Единственное допустимое изменение height
contract в `Layout.vue` — добавить `min-h-0` существующему flex-item `<main>`,
если без этого дочерние `h-full/min-h-0` страницы не получают корректную
доступную высоту. Не добавлять route checks, props, slots, новые wrappers,
CSS-классы со специальным поведением для Profiles/Proxies и не менять
`overflow-auto` существующего `<main>`. Если layout работает без этого, файл
`Layout.vue` не изменять.

Термин «всегда видно» для этой задачи означает: при вертикальной прокрутке строк
в видимой рабочей области остаются глобальный header приложения, controls
текущей страницы, table header и pagination. Модальные окна по-прежнему могут
перекрывать интерфейс штатным образом.

### 7. Коррекция первой реализации table scroll

#### Подтверждённый дефект

Первая реализация добавила `useTableScroll.js`, но вычисляет `scroll.y` неверно:

```text
available = container.clientHeight - paginationReserve - 8
scrollY = max(100, available)
```

Ant Design Vue применяет `scroll.y` только к body строк. Header и pagination
рендерятся сверх этой высоты. Текущий helper находит header, но не вычитает его;
переменная `reserved` равна `0`. Поэтому итоговая высота table wrapper превышает
table region примерно на высоту header. `<main class="overflow-auto">` получает
ненулевой scroll range, а колесо после достижения конца body продолжает
прокрутку уже во внешнем `<main>`. Это соответствует приложенным production
скриншотам: app header остаётся на месте, а title/actions страницы частично
уезжают вверх.

Дополнительные причины:

- `MIN_BODY_HEIGHT = 100` гарантирует overflow при малой доступной высоте;
- `ResizeObserver` наблюдает только внешний container и не реагирует надёжно на
  появление/изменение header или pagination после загрузки данных;
- существующий `gui-fixed-table-layout.test.js` проверяет регулярными
  выражениями наличие классов и props, но не проверяет геометрию, scroll range и
  результат формулы;
- текущая проверка pagination доказывает только наличие prop, но не то, что
  pagination помещается в region вне body scroll.

#### Обязательная геометрическая формула

Высоту body вычислять из реально отрендеренной геометрии, а не из примерных
констант:

```text
containerHeight = tableRegion.clientHeight
bodyTop = bodyRect.top - containerRect.top
paginationReserve = paginationRect.height + marginTop + marginBottom
bodyHeight = floor(max(0, containerHeight - bodyTop - paginationReserve))
```

`bodyTop` уже включает фактическую высоту Ant Table header и любой chrome над
body. Если pagination отсутствует, `paginationReserve = 0`. Допустима
эквивалентная формула через:

```text
chromeHeight = tableWrapperHeight - currentBodyHeight
bodyHeight = max(0, containerHeight - chromeHeight)
```

только если тестом доказано, что `chromeHeight` включает header, pagination и её
vertical margins. Ключевой invariant после каждого расчёта:

```text
tableWrapperRenderedHeight <= tableRegion.clientHeight (+ 1px rounding tolerance)
```

Не оставлять приблизительные резервы `8`, `90` и подобные magic numbers. Не
вычитать header дважды. Значение `scroll.y` обновлять только при реальном
изменении целого pixel value, чтобы не создавать ResizeObserver feedback loop.

#### Lifecycle измерений

Первичное измерение выполнять после полного render через `nextTick`. Повторное
измерение обязательно при:

- resize table region, включая раскрытие/сворачивание Terminal и LogPanel;
- появлении/исчезновении pagination после загрузки данных;
- изменении высоты header или pagination;
- смене page size и данных таблицы.

Использовать `ResizeObserver` для stable table region и после появления — для
фактических header/pagination элементов. Появление/замену внутренних узлов
отслеживать `MutationObserver` на стабильном `.ant-table-wrapper` с options
`{ childList: true, subtree: true }`. Нельзя пытаться наблюдать сам
`.ant-pagination` через `MutationObserver`, потому что при initial render этого
узла может ещё не быть. Callback обязан фильтровать mutations: запускать
переизмерение/перепривязку `ResizeObserver` только если added/removed node сам
matches либо содержит `.ant-pagination`, `.ant-table-header` или
`.ant-table-body`. Обычное добавление строк tbody не должно инициировать лишний
layout cycle. Если `.ant-table-wrapper` ещё не найден после первого `nextTick`,
выполнить ещё одно реактивно обусловленное измерение после render данных; не
наблюдать весь `document` и не вводить polling.

Все причины измерения обязаны проходить через одну `scheduleMeasure()` с точным
RAF lifecycle:

```text
let rafId = null

scheduleMeasure():
  if rafId != null: cancelAnimationFrame(rafId)
  rafId = requestAnimationFrame(() => {
    rafId = null
    measureAndApply()
  })

unmount:
  if rafId != null: cancelAnimationFrame(rafId)
  rafId = null
  resizeObserver.disconnect()
  mutationObserver.disconnect()
```

Observer callbacks не вызывают `measureAndApply()` напрямую. Значение
`scroll.y` менять только если новый целый pixel отличается от текущего. При
перепривязке не создавать несколько активных observers одного типа. Polling
запрещён.

#### Зафиксированный подход к lifecycle-тестам

Текущий root Vitest работает без `jsdom`, а `jsdom` не является зависимостью
проекта. Не добавлять новую зависимость ради этой задачи. В
`gui-fixed-table-layout.test.js` использовать node environment и:

- `vi.stubGlobal('ResizeObserver', FakeResizeObserver)`;
- `vi.stubGlobal('MutationObserver', FakeMutationObserver)`;
- `vi.stubGlobal('requestAnimationFrame', fakeRaf)`;
- `vi.stubGlobal('cancelAnimationFrame', fakeCancelRaf)`;
- plain mock elements с управляемыми `clientHeight`, `getBoundingClientRect()`,
  `querySelector()` и `matches()`;
- `afterEach(() => vi.unstubAllGlobals())` и очистку всех очередей/spies.

Fake observers должны сохранять callback, target и options, иметь явный
`trigger(records?)` и spy-able `observe`/`disconnect`. Fake RAF хранит callbacks
по числовому ID и позволяет тесту вручную выполнить очередь. Чтобы lifecycle
можно было тестировать без mount настоящего Vue DOM, отделить observer/RAF
controller от тонкой Vue-composable оболочки либо внедрять browser primitives
в controller. Чистую geometry function тестировать отдельно. Regex-проверки
исходников остаются только дополнительными contract tests.

#### Изоляция scroll

В корневых контейнерах только `Profiles.vue` и `Proxies.vue` добавить
`overflow-hidden`, чтобы их содержимое не создавало второй scroll на внешнем
`<main>`. Это локальная страховка, а не замена корректного измерения: header и
pagination нельзя просто обрезать.

На реальный `.ant-table-body` применить `overscroll-behavior-y: contain`, чтобы
wheel/touchpad в начале или конце списка не передавал scroll внешнему `<main>`.
Если необходим deep selector, ограничить его локальным root class обоих экранов.
Глобальный `Layout.vue` по-прежнему сохраняет `overflow-auto` для других routes.

До и после прокрутки table body должен выполняться runtime invariant:

```text
main.scrollTop === 0
controls.getBoundingClientRect().top не изменился
tableHeader.getBoundingClientRect().top не изменился
```

## Затрагиваемые файлы

### Production

- новый `gui/src/renderer/utils/dateTime.js`;
- `gui/src/renderer/views/AutomationRuns.vue`;
- `gui/src/renderer/views/AutomationHistory.vue`;
- `gui/src/renderer/views/AutomationScheduler.vue`;
- `gui/src/renderer/App.vue`;
- `gui/src/renderer/components/LogPanel.vue`;
- `gui/src/renderer/views/Profiles.vue` — flex layout и внутренний table scroll;
- `gui/src/renderer/views/Proxies.vue` — flex layout и внутренний table scroll;
- при необходимости `gui/src/renderer/components/Layout.vue` — только
  `min-h-0` на существующем `<main>`, без других изменений;
- при необходимости новый общий renderer helper/composable для измерения
  доступной высоты таблицы.
- существующий новый `gui/src/renderer/composables/useTableScroll.js` — заменить
  приблизительный reserve на измерение реального table chrome и исправить
  lifecycle observers.

### Tests

- новый `tests/unit/gui-date-time.test.js`;
- новый `tests/unit/gui-fixed-table-layout.test.js` либо расширение существующего
  GUI layout contract test.

Если найдутся другие renderer-компоненты с прямым выводом абсолютных
timestamps, перевести их на общий formatter и включить в изменения. Backend,
DB и scheduler без отдельного согласования не менять.

## Порядок реализации

1. Добавить regression tests контракта parsing.
2. Реализовать общий utility.
3. Перевести runs/history и duration.
4. Перевести scheduler next/missed timestamps.
5. Перевести LogPanel с сохранением миллисекунд.
6. Добавить layout regression test для Profiles/Proxies.
7. Перевести оба экрана на общий flex/table-scroll contract и удалить
   viewport `calc(...)`/дублирующий sticky CSS.
8. Проверить resize и динамическую высоту нижних панелей; только при
   необходимости добавить `ResizeObserver` helper.
9. Выполнить корректирующую ревизию первой реализации: воспроизвести ненулевой
   `main.scrollTop`, добавить падающие geometry tests, затем исправить
   `useTableScroll`, локальный overflow и overscroll containment.
10. Повторить поиск в `gui/src/renderer` по `*_at`, `new Date`,
   `toLocaleString`, `toLocaleTimeString` и прямым template bindings.
11. Выполнить targeted tests, полный suite, lint и GUI build.

## Обязательные тесты

### Parser

1. `2026-08-30 10:00:00` равен instant
   `2026-08-30T10:00:00.000Z`.
2. SQLite timestamp с миллисекундами нормализуется в UTC.
3. ISO с `Z` не получает повторный offset.
4. ISO с `+HH:mm`/`-HH:mm` сохраняет указанный instant.
5. ISO без зоны трактуется как UTC по backend-контракту.
6. Валидные `Date` и number поддерживаются.
7. `null`, `undefined`, `''`, `Invalid Date` и мусор дают `null`.

### Formatting

1. Эквивалентные SQLite UTC и ISO UTC форматируются одинаково.
2. Используется локальная timezone среды, не фиксированный offset.
3. Тест timezone должен быть независим от машины CI. Зафиксированный подход:
   запускать отдельный Node subprocess для каждой зоны с `TZ=UTC` и
   `TZ=Asia/Bishkek`, задавая environment до старта процесса и импорта utility.
   Использовать `spawnSync`/`execFileSync` с `process.execPath`, наследовать
   остальной `process.env` и проверять exit status/stderr. Не использовать
   `vi.stubEnv('TZ', ...)` как основной способ: `TZ` — глобальное состояние
   Vitest worker, которое может конфликтовать с параллельными тестами. Если
   сравнивается локализованная строка, отдельно стабилизировать locale в child
   process либо проверять числовые parts, а не платформенную пунктуацию.
4. В `Asia/Bishkek` UTC `10:00` отображается как `16:00` для даты без смены
   суток — через runtime timezone, не ручной `+6`.
5. В зоне с DST зимняя и летняя даты получают разные корректные offsets.
6. Невалидное значение возвращает fallback.
7. `formatLocalTime()` сохраняет миллисекунды.

### Duration

1. SQLite `started_at` + ISO `completed_at` дают верную duration.
2. Один instant в двух форматах даёт нулевую разность.
3. Невалидный/отсутствующий endpoint скрывает duration.
4. Running duration продолжает обновляться ежесекундно.

### Fixed table layout

1. Profiles и Proxies имеют page flex column с `height: 100%` и `min-height: 0`.
2. Controls находятся вне вертикального scroll body строк.
3. У таблиц нет `calc(100vh - ...)` и других фиксированных viewport offsets.
4. Table header остаётся частью закреплённой table structure.
5. Pagination находится вне body scroll и остаётся доступной.
6. Оба экрана используют одинаковый layout contract.
7. Существующие page-size значения 10/20/50/100, row selection и table change
   handlers сохраняются.
8. Если используется `ResizeObserver`, тест проверяет initial measurement,
   resize update, clamp малой высоты и `disconnect()` при unmount.
9. `Layout.vue` сохраняет внешний scroll для остальных routes.
10. Экспортировать чистую функцию расчёта body height либо отделить calculation
    от Vue lifecycle так, чтобы unit test проверял реальные числа, а не regex.
11. Геометрический тест: `container=600`, фактический `bodyTop=40`, pagination
    `32px` с margins `16px + 16px` даёт body `496px`, а не `552px`.
12. Вариант без pagination вычитает bodyTop/header и не переполняет region.
13. При доступной высоте меньше chrome body clamp-ится к `0/1px`, не к `100px`.
14. Для дробных размеров итоговый wrapper не превышает container более чем на
    `1px` rounding tolerance.
15. Тест helper выполняется в node environment без `jsdom`: browser primitives
    устанавливаются через `vi.stubGlobal`, DOM-геометрия задаётся plain mock
    elements, а observers/RAF управляются fake-классами из раздела выше. Тест
    проверяет:
    - initial `nextTick` планирует один RAF и применяет измерение после flush;
    - `ResizeObserver` наблюдает stable table region и появившийся chrome;
    - `MutationObserver.observe()` вызван на `.ant-table-wrapper` с
      `{ childList:true, subtree:true }`;
    - добавление `.ant-pagination` после initial render перепривязывает resize
      observation и пересчитывает body;
    - обычное добавление tbody row отфильтровывается;
    - два быстрых события отменяют предыдущий `rafId` и оставляют один pending
      measurement;
    - resize header/container применяет новую геометрию;
    - unmount отменяет pending RAF и вызывает `disconnect()` ровно один раз у
      каждого активного observer;
    - `afterEach` восстанавливает все globals и не загрязняет другие tests.
16. Source-contract тесты сохранить только как дополнительные; они не заменяют
    проверки формулы и lifecycle.
17. Локальные roots содержат `overflow-hidden`, table body — scoped
    `overscroll-behavior-y: contain`, а `Layout.vue <main>` остаётся
    `overflow-auto`.

## Автоматическая проверка

Из корня проекта:

```text
npx vitest run tests/unit/gui-date-time.test.js tests/unit/gui-fixed-table-layout.test.js tests/unit/gui-page-size.test.js tests/unit/gui-scheduler.test.js
npm test
npm run lint
```

Из `gui`:

```text
npm run build
```

Если Electron packaging слишком тяжёлый для итерации, допустим промежуточный
`npx vite build`, но перед релизом требуется штатный GUI build.

## Ручная проверка

1. Выбрать системную зону не UTC, например `Asia/Bishkek`, и перезапустить GUI.
2. Создать run: карточка должна совпадать с системными часами.
3. Запустить/завершить run; проверить список, историю и duration.
4. Создать расписание на ближайшее локальное время.
5. `time_of_day` остаётся введённым `HH:MM`, а next run показывает ожидаемый
   локальный момент.
6. Проверить planned time в missed modal.
7. Проверить LogPanel: локальные часы, миллисекунды сохранены.
8. Сменить timezone ОС и после перезапуска убедиться, что те же instants
   отображаются в новой зоне без изменения БД.
9. Проверить ru/en/zh: порядок частей даты может различаться, instant верный.
10. Убедиться, что нигде нет `Invalid Date`.
11. На Profiles выбрать 100 строк и прокрутить список до конца: menu, title,
    search, action rows, table header и pagination остаются видимыми.
12. Повторить на Proxies с 100 строками.
13. Проверить маленькую высоту окна: controls не перекрывают header таблицы,
    body получает собственный scroll и не выталкивает pagination.
14. Раскрыть/свернуть Terminal и LogPanel: доступная высота body немедленно
    адаптируется, controls не уезжают и не появляется внешний scroll страницы.
15. Проверить горизонтальную прокрутку, selection, сортировку, смену 10/20/50/100
    и переход страниц на обоих экранах.
16. Перейти в Settings, Extensions и Automation и убедиться, что их обычная
    внешняя прокрутка не сломана.
17. В DevTools перед прокруткой сохранить `main.scrollTop` и top coordinates
    title/actions/table header. Прокрутить body до самого конца и продолжить
    wheel/touchpad ещё несколько раз: `main.scrollTop` остаётся `0`, координаты
    не меняются.
18. Повторить шаг 17 при прокрутке до самого начала и продолжении wheel вверх.
19. Повторить шаги 17–18 на Profiles и Proxies при page size 100.

## Риски и trade-offs

### Исторические значения без зоны

Контракт проекта: SQLite `CURRENT_TIMESTAMP` — UTC. Если вручную были записаны
локальные строки без зоны, они будут считаться UTC. Надёжно отличить их
невозможно; эвристика или миграция опаснее и не входят в задачу.

### Locale-dependent layout

Локальный formatter меняет порядок дня/месяца/года по системной locale. Это
ожидаемо. Единый формат для всех языков — отдельное UX-решение.

### Scheduler

`time_of_day` — локальное правило, `planned_start_at` — UTC instant. Их нельзя
обрабатывать одним преобразованием.

### Смена timezone во время работы

Реакция Chromium на смену timezone без перезапуска зависит от runtime.
Гарантия — после старта/перезапуска; utility не должен кэшировать зону.

### Внутренняя структура Ant Table

Deep CSS, завязанный на внутренние классы Ant Design, может сломаться после
обновления библиотеки. Сначала использовать публичный `scroll` API и минимальные
layout classes. Deep selectors допускаются только для недостающего flex-chain,
должны быть одинаковыми на обоих экранах и закреплены layout contract test.

### Очень маленькое окно

При высоте меньше суммы controls и минимального body все элементы одновременно
поместиться не смогут. Приоритет: header/controls/table header/pagination остаются
доступными, а body уменьшается до `0/1px`. Положительный минимум вроде `100px`
запрещён, потому что создаёт внешний overflow. Не допускать отрицательной высоты
или второго scroll страницы.

## Критерии приёмки

- Все абсолютные timestamps renderer проходят через общий parser/formatter.
- Runs/history показывают локальное время компьютера.
- Next/missed runs локализованы, `time_of_day` не меняется.
- LogPanel показывает локальное время с миллисекундами.
- SQLite UTC и эквивалентный ISO UTC отображаются одинаково.
- Нет ручных прибавок часов и жёстко заданного `timeZone`.
- Duration корректна для смешанных форматов.
- Невалидные timestamps не выводят `Invalid Date`.
- На Profiles и Proxies прокручиваются только строки таблицы.
- Menu, page controls, table header и pagination остаются видимыми при scroll.
- Раскрытие Terminal/LogPanel и resize окна корректируют доступную высоту без
  viewport magic numbers и второго вертикального scrollbar.
- После достижения начала/конца table body дальнейший wheel не изменяет
  `main.scrollTop`; title, actions и table header сохраняют положение.
- Rendered table wrapper помещается в table region с допуском округления `1px`.
- Расчёт `scroll.y` учитывает фактический header, pagination и её margins; clamp
  `100px` и приблизительные резервы удалены.
- Горизонтальный scroll, selection, sorting и pagination не регрессируют.
- Остальные routes сохраняют существующее поведение внешней прокрутки.
- DB, scheduler, API/WebSocket и dependencies не изменены.
- Targeted tests, полный `npm test`, lint и GUI build проходят.
