# TASK — Регрессии жизненного цикла вкладок multi-control

## Контекст

Предыдущая задача по синхронизации вкладок реализована, собрана и установлена.
При ручной проверке обнаружены две критичные регрессии:

1. После `Ctrl+W` активная вкладка master закрывается, но в slave активными
   становятся первые вкладки. Затем соответствия вкладок сдвигаются, и
   дальнейшая синхронизация работает с неправильными target.
2. Сразу после запуска `Ctrl+T` открыл в master страницу Zerion onboarding:
   `chrome-extension://cdaelkdgoohjfchbbhlpaljfbimlkmmc/popup.8e8f209b.html?windowType=tab&appMode=onboarding#/onboarding/welcome`.
   Для неё slave mapping не создался и синхронизация не заработала.

Целевые тесты текущей реализации проходят (`221 passed`), но не покрывают
реальную последовательность CDP/native-событий.

## Цель

- Закрытие master-вкладки не сдвигает mapping остальных вкладок.
- Закрытие slave-target не меняет активную master-вкладку.
- Новый tab после любых закрытий сопоставляется по identity, а не по позиции в
  `targetSessions`.
- Zerion URL с `windowType=tab`, включая onboarding, синхронизируется как
  обычная extension-вкладка.
- Настоящий Zerion popup/dialog сохраняет отдельный native-popup flow.
- Изменение URL/title не считается активацией вкладки.

## Подтверждённые причины

### Раннее удаление mapping при `Ctrl+W`

В `src/api/multi-control.js` `/os-keyboard` закрывает mapped slave-targets и
сразу вызывает `controller.unmapTab(activeTab)`, до нативного закрытия master.
Когда приходит `Target.targetDestroyed`, закрытый target уже отсутствует в
`tabIndex`. `_maybeSwitchToPrevTab()` получает индекс `-1` и выбирает первый
оставшийся tab.

### Slave destruction управляет master lifecycle

`_unmapBySlaveTargetId()` при удалении последней slave-связи удаляет
master-target из `tabIndex` и вызывает `_maybeSwitchToPrevTab()`. Потеря
slave-target не означает закрытие master-tab и не должна менять master registry
или active tab.

### Позиционное сопоставление невалидно

В callbacks `onNewTab`/`onTabAttached` используется:

```text
slaveIdx = targetSessions.size - 1
masterTargetId = tabIndex[slaveIdx]
```

После закрытий порядок и размер `targetSessions` различаются между профилями.
Порядок `Map` — это порядок подключения CDP-сессий, а не визуальный порядок
вкладок. Поэтому новый slave-target может получить чужой master-target.

### Любая Zerion page ошибочно считается popup

`classifyMasterUrl()` возвращает `zerion-popup` для любого extension URL с
runtime ID Zerion. Проблемный URL содержит `windowType=tab`, то есть является
обычной вкладкой, несмотря на имя файла `popup.*.html`. Popup flow не создаёт
fallback-tab и оставляет target без mapping.

### Разные runtime ID

Runtime ID Zerion может различаться между профилями. При синхронизации extension
tab требуется заменить hostname master URL на runtime ID соответствующего slave,
сохранив pathname, query и hash.

### Ложная активация

В `src/multi-control/cdp-manager.js` любое `Target.targetInfoChanged` вызывает
`onTabActivated`. Это событие также приходит при изменении URL/title и не
доказывает, что tab активирован.

## Согласованное решение

### 1. Разделить master registry и slave mappings

`tabIndex` должен быть реестром известных master-target IDs, а не следствием
наличия хотя бы одного slave mapping.

- Регистрировать master-target идемпотентно при discovery/attach.
- `mapTab()` не должен создавать дубликаты в `tabIndex`.
- Удалять master-target из `tabIndex` только при подтверждённом закрытии самого
  master-target либо при `stop()`.
- Удаление mapping одного slave не должно удалять master-target из `tabIndex`,
  даже если mappings временно не осталось.
- Удаление slave из multi-control очищает только его связи.
- Известный master-target без mapping остаётся известным и ожидает recovery без
  fallback на default/info session.

В `MultiControlController` реализовать ровно три отдельные операции:

- `registerMasterTab(masterTargetId)` — добавить ID в `tabIndex`, только если его
  там ещё нет;
- `unmapSlaveTab(masterTargetId, slaveId)` — удалить только одну slave-связь, не
  менять `tabIndex` и `activeMasterTab`;
- `removeMasterTab(masterTargetId)` — удалить все mappings этого master-target,
  удалить его из `tabIndex` и `newMasterTabs`, не выбирать новый active tab.

`mapTab()` обязан сначала вызвать `registerMasterTab()`. Существующие вызовы
`unmapTab()` перевести на одну из двух однозначных операций выше. После перевода
не оставлять метод, который одновременно может означать удаление slave mapping
и удаление master lifecycle.

### 2. Сделать `Ctrl+W` двухфазным и идемпотентным

1. Добавить константу `CLOSE_ACTIVATION_FALLBACK_MS = 500` и Map
   `pendingMasterTabClosures` со значением
   `{ prevTabId, nextTabId, slaveTargets: Map<slaveId, slaveTargetId>, fallbackTimer }`.
   Добавить helpers `prepareMasterTabClosure(masterTargetId)` и
   `finalizeMasterTabClosure(masterTargetId)`; оба helper идемпотентны.
2. При `Ctrl+W` до любого закрытия найти индекс `masterTargetId` в `tabIndex` и
   сохранить `prevTabId = tabIndex[index - 1] || null`,
   `nextTabId = tabIndex[index + 1] || null`, а также копию mapped slave targets.
   Fallback-кандидат всегда определяется как `nextTabId || prevTabId || null`.
3. Поместить запись в `pendingMasterTabClosures`, чтобы destroy инициированных
   slave-targets не менял master lifecycle.
4. Закрыть только slave-targets из сохранённой копии.
5. Не удалять master mapping/index и не переключать focus в `/os-keyboard`.
6. Позволить браузеру нативно закрыть master-tab.
7. При destroy slave-target, который присутствует в `slaveTargets` любой pending
   closure, удалить только соответствующую slave-связь; не удалять master ID из
   `tabIndex`, не запускать fallback и не менять focus.
8. При master `Target.targetDestroyed` вызвать `removeMasterTab()`, очистить его
   sync/recovery state и затем:
   - если `activeMasterTab` уже изменён реальным activation event, удалить pending
     closure без таймера;
   - иначе запустить один timer на 500 мс;
   - по timer установить active tab в сохранённый `nextTabId`, если он ещё жив;
     иначе в сохранённый `prevTabId`, если он ещё жив; иначе установить `null`.
9. Реальное master activation любого живого target немедленно отменяет все
   post-close timers, относящиеся к уже закрытым tabs, и вызывает
   `setActiveMasterTab()` с фактическим target ID.
10. Если master tab закрыт мышью и pending-записи нет, обработчик
    `Target.targetDestroyed` сначала вызывает `prepareMasterTabClosure()` пока
    закрываемый ID ещё присутствует в `tabIndex`, закрывает сохранённые slave
    targets, а затем выполняет шаг 8.

Повторные и переставленные destroy callbacks должны быть безопасны. Pending
close state очищать при `/stop`. При отсутствии mapping не закрывать
default/info target.

### 3. Активироваться только по фактическому master focus

- Slave destruction не меняет `activeMasterTab`.
- Основной источник post-close active tab — фактическое binding
  focus/activation событие master.
- Не трактовать `Target.targetInfoChanged` как activation без отдельного
  надёжного признака.
- Если в течение `CLOSE_ACTIVATION_FALLBACK_MS` после master destruction не
  пришло реальное activation событие, использовать сохранённый
  `nextTabId || prevTabId`. Соседи фиксируются до закрытия и никогда не
  вычисляются из уже изменённого `tabIndex`.
- Запоздалая реальная activation авторитетнее fallback и корректирует focus.

Не определять active tab по размеру/порядку `targetSessions`, изменению title
или навигации фонового target.

### 4. Удалить позиционный mapping

Убрать из `onNewTab` и `onTabAttached` сопоставление через
`targetSessions.size - 1` и `tabIndex[slaveIdx]`.

Mapping slave-target допустим только в операции, где известен конкретный
master-target:

- `syncNewMasterTab(masterTargetId, ...)`;
- `_ensureSlaveMapped(slaveId, masterTargetId, ...)`;
- popup reconciliation с ключом `masterTargetId:slaveId`;
- recovery конкретного master-target.

Callback неизвестного slave target только сохраняет уже созданную CDP session в
`targetSessions`. Он не изменяет `tabMapping`, `tabIndex` или active tab. Pending
sync пары сам перечитывает HTTP `/json` и применяет правила identity раздела 7.
Без pending operation target остаётся unmapped.

### 5. Семантически классифицировать extension targets

Различать:

- browser `new-tab`/blank;
- обычный `http(s)` tab;
- подтверждённый Zerion popup/dialog;
- Zerion extension tab;
- другую/неразрешённую extension page.

Правила выполнять строго в указанном порядке после разбора через `URL`:

1. Если protocol не `chrome-extension:`, применить browser/http правила.
2. Если hostname не равен разрешённому runtime ID Zerion master, вернуть
   `other-extension`; такой target не создавать и не навигировать в slave.
3. Если `searchParams.get('windowType') === 'tab'`, либо
   `searchParams.get('appMode') === 'onboarding'`, либо hash начинается с
   `#/onboarding/`, вернуть `zerion-tab`.
4. Если `windowType` равен `dialog` или `popup`, вернуть `zerion-popup`.
5. Если `windowType` отсутствует и pathname соответствует
   `/^\/popup(?:\.[a-z0-9]+)?\.html$/i`, вернуть `zerion-popup` для совместимости
   с существующим popup flow.
6. Любой другой URL подтверждённого Zerion runtime вернуть как `zerion-tab`.

Имя файла `popup.*.html` никогда не переопределяет явный `windowType=tab`.
Полный URL с query/hash в лог не писать.

### 6. Синхронизировать Zerion extension tab с заменой runtime ID

Для каждого slave:

1. Разрешить его runtime ID Zerion.
2. Построить slave URL, заменив только hostname extension URL.
3. Сохранить pathname, query string и hash route.
4. Искать незамапленный native target только по ожидаемому slave URL и pending
   operation данного master-target.
5. Если target отсутствует, создать отдельный target для переведённого URL.
6. Attach-нуть его и создать mapping с конкретным `masterTargetId`.
7. При последующей navigation снова переводить URL для каждого slave.

Проблемный сценарий должен открыть:

```text
chrome-extension://<slave-runtime-id>/popup.8e8f209b.html?windowType=tab&appMode=onboarding#/onboarding/welcome
```

Настоящий popup/dialog оставить в native-popup flow без искусственного fallback.

### 7. Исправить initial reconciliation

- Initial/default mapping не считать доказательством согласованности всех tabs.
- При старте discovery и добавлении slave зарегистрировать известные master page
  targets независимо от наличия mappings.
- Несколько initial tabs не сопоставлять по позиции CDP Map.
- Для каждой пары `masterTargetId:slaveId` выполнять reconciliation отдельно.
  Сначала сформировать `mappedSlaveTargetIds` из всего `tabMapping`, затем
  рассматривать только page-targets данного slave, отсутствующие в этом наборе.
- Ожидаемый URL вычислять однозначно:
  - для `http(s)` использовать полный master URL после удаления только пустого
    завершающего `#`;
  - для локального `/profile-info/<masterId>` заменить последний path segment на
    `encodeURIComponent(slaveId)`; origin, остальные path segments и query
    сохранить;
  - для Zerion extension tab заменить hostname на runtime ID этого slave и
    сохранить pathname, query и hash без изменений;
  - для browser new-tab использовать тип `new-tab`, а не строковое равенство
    конкретному варианту `chrome://newtab/`/`about:blank`.
- Из незамапленных targets принимать существующий target только тогда, когда
  найден ровно один кандидат с ожидаемым типом и нормализованным URL.
- При нуле кандидатов создать новый target для ожидаемого URL (`about:blank` для
  `new-tab`) и использовать возвращённый `targetId` напрямую.
- При двух и более кандидатах не выбирать по `tabIndex`, порядку `/json`, времени
  attach или размеру `targetSessions`: создать новый target и использовать его
  возвращённый `targetId`. Существующие неоднозначные targets не закрывать.
- `tabIndex` используется только как реестр и для сохранения соседей при
  закрытии; он никогда не участвует в доказательстве identity slave-target.
- Существующий initial mapping `masterSession.targetId → slaveSession.targetId`
  создавать только после проверки ожидаемого URL по правилам выше и только если
  оба target имеют type `page`. При несовпадении не создавать initial mapping, а
  передать пару в обычный reconciliation.
- До mapping нового активного target запрещён fallback ввода на первую session.
- Немедленный `Ctrl+T` во время initial reconciliation обрабатывать отдельной
  pending operation по `masterTargetId` и `slaveId`; медленный slave не блокирует
  остальные.

### 8. Детерминированно обработать переход `new-tab → onboarding`

Заменить обычный `pendingSync` на
`masterTabStates: Map<masterTargetId, { url, type, revision }>` и
`pendingTabSyncs: Map<masterTargetId:slaveId, Promise>`. Эти структуры являются
единственным состоянием обычного/new-tab/extension-tab sync; параллельный второй
sync одной пары запрещён.

Добавить `createdSyncTargets: Map<masterTargetId:slaveId, slaveTargetId>` и
записывать туда только targets, созданные обычным/new-tab/zerion-tab sync. Native
targets, найденные reconciliation, в эту Map не записывать.

При discovery или master navigation:

1. Повторно классифицировать фактический текущий URL.
2. Обновить `masterTabStates`: записать URL/type и увеличить `revision`.
3. Для каждого slave вызвать sync пары `masterTargetId:slaveId`. Если Promise
   пары уже существует, не запускать второй: существующая операция после каждого
   await обязана перечитать последнюю `revision`.
4. Если mapping уже создан как blank-tab, сохранить тот же slave target и
   навигировать его mapped session на URL, вычисленный из последнего state.
5. Если mapping ещё отсутствует, выполнить правила reconciliation раздела 7 и
   создать не более одного target.
6. Перед завершением операции сравнить применённую revision с текущей. При
   несовпадении продолжить цикл в той же Promise и применить последнее state.
7. HTTP discovery/attach выполнять максимум три попытки с интервалом 200 мс.
   Если после третьей попытки target/runtime ID недоступен, записать redacted
   warning, удалить Promise пары и оставить mapping отсутствующим. Следующий
   300-мс discovery tick создаёт новую операцию с текущей revision.
8. Удалить Promise из `pendingTabSyncs` только когда применена актуальная
   revision или исчерпаны три попытки.

Для последовательности
`chrome://newtab/ → chrome-extension://<master-id>/...windowType=tab...` нельзя
создавать второй slave target: уже mapped blank target навигируется на URL с
runtime ID соответствующего slave.

Если latest state классифицирован как `zerion-popup`, обычная pair-operation
завершается и запускается popup reconciliation. Если текущий mapping пары равен
ID из `createdSyncTargets`, закрыть этот синтетический slave target, вызвать
`unmapSlaveTab()`, удалить запись `createdSyncTargets` и только затем искать
native popup. Mapping, не отмеченный в `createdSyncTargets`, не закрывать; удалить
только его slave-связь и передать пару popup reconciliation. Popup flow никогда
не навигирует существующий blank/обычный tab в popup URL.

## Затрагиваемые файлы

### Backend

- `src/api/multi-control.js`
  - двухфазный `Ctrl+W` и pending close state;
  - semantic popup/tab classification;
  - преобразование extension URL под slave runtime ID;
  - удаление позиционного mapping;
  - identity-based startup/Ctrl+T reconciliation;
  - безопасная navigation extension tab.
- `src/multi-control/index.js`
  - отделение `tabIndex` от slave mappings;
  - очистка отдельной slave-связи без смены focus;
  - атомарное удаление master tab;
  - post-close fallback и запрет default-session fallback.
- `src/multi-control/cdp-manager.js`
  - не считать любой `Target.targetInfoChanged` activation;
  - удалить вызов `onTabActivated` из общей ветки
    `Target.targetInfoChanged`;
  - сохранить передачу `Target.targetDestroyed`, attach и navigation callbacks;
    mapping-логику в CDP manager не добавлять.

Не изменять GUI, native hook, REST-контракты и схему БД.

### Тесты

- `tests/unit/multi-control-api.test.js`
- `tests/unit/multi-control.test.js`

Отдельный test-файл не создавать. Все новые проверки добавить в эти два файла и
вызывать production helpers/routes/callbacks, а не их копии.

## Требования к тестам

Новые тесты должны вызывать реальные экспортированные helpers/routes или
зарегистрированные callbacks. Не тестировать только «точную копию функции из
production».

### `Ctrl+W`

Покрыть:

1. Средний active tab:
   `Ctrl+W → slave destroyed → master destroyed → master activation`.
2. Master destroyed приходит раньше slave destroyed.
3. Несколько slave присылают события в разном порядке.
4. Повторные callbacks не повреждают mapping.
5. Закрытие первой, средней и последней вкладки.
6. Master tab без mapping не закрывает info/default tab.
7. Новый tab после закрытия получает правильный mapping.
8. Ручное закрытие одного slave-target не меняет `activeMasterTab` и не удаляет
   master target из registry.

После каждого сценария проверить:

- `tabIndex` содержит ровно живые master-target IDs;
- mappings остальных master tabs сохранили target IDs;
- slave focus соответствует фактически активному master;
- mapping не зависит от `targetSessions.size`.

### Onboarding

Использовать точную семантику URL:

```text
chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.8e8f209b.html?windowType=tab&appMode=onboarding#/onboarding/welcome
```

Проверить:

- классификацию как Zerion extension tab;
- отсутствие popup reconciliation;
- правильную замену runtime ID для slave;
- сохранение pathname, query и hash;
- ровно один target и mapping на slave;
- отсутствие дублей при повторном discovery/attach;
- navigation через mapped session и переведённый slave URL;
- отсутствие навигации info-tab.
- два незамапленных slave targets с одинаковым ожидаемым URL считаются
  неоднозначными: ни один не выбирается, создаётся один новый target;
- initial master/slave sessions с несовпадающими ожидаемыми URL не маппятся;
- `/profile-info/<masterId>` преобразуется ровно в
  `/profile-info/<encodeURIComponent(slaveId)>` и может быть initial mapping.

Сохранить отдельные тесты настоящего popup/dialog, включая timeout и поздний
native popup.

### Activation

Проверить:

- `Target.targetInfoChanged` фонового target не меняет active tab;
- реальное focus/activation событие меняет active tab и slave focus;
- закрытие master → activation не приходит 500 мс → fallback выбирает сохранённый
  `nextTabId`, а при его отсутствии сохранённый `prevTabId`;
- activation приходит до 500 мс → timer отменён и fallback не вызывается;
- fallback уже выбрал соседа → позднее реальное activation другого живого
  target вызывает `setActiveMasterTab(actualTargetId)` и корректирует slave
  focus;
- закрытие последнего живого target без соседей устанавливает active tab в
  `null`.

### Startup race

1. Multi-control только запущен.
2. Initial reconciliation ещё выполняется.
3. Сразу появляется `chrome://newtab/`; sync одного slave искусственно
   задерживается до создания target, второго — после создания blank target.
4. До завершения обоих sync master target навигируется в точный onboarding URL.
5. Проверить увеличение revision и отсутствие второй Promise для каждой пары.
6. Slave с уже созданным blank mapping навигирует тот же target на переведённый
   onboarding URL; slave без mapping создаёт ровно один target сразу для
   актуального переведённого URL.
7. После завершения каждый slave имеет ровно один mapping/target, применённую
   последнюю revision и собственный runtime ID.
8. Повторить с очередностью navigation → auto-attach → polling и убедиться, что
   результат идентичен.

## Автоматическая проверка

1. `npx vitest run tests/unit/multi-control-api.test.js tests/unit/multi-control.test.js`
2. `npm test`
3. `npm run lint`
4. Убедиться, что тесты падают при возврате каждого дефекта:
   - раннего `unmapTab()` в `Ctrl+W`;
   - mapping через `targetSessions.size - 1`;
   - правила «любой Zerion URL = popup»;
   - любого `targetInfoChanged` как activation.

## Ручная проверка

### Закрытие

1. Запустить master и минимум четыре slave с тремя mapped tabs.
2. Закрыть через `Ctrl+W` среднюю master-вкладку.
3. Убедиться, что в slave закрылись только соответствующие tabs.
4. Проверить соответствие active tabs реальному master, не первым tabs.
5. Проверить mouse, scroll, keyboard и navigation.
6. Повторить для первой и последней вкладки.
7. После нескольких закрытий создать `Ctrl+T`, открыть сайт и проверить mapping.

### Onboarding сразу после запуска

1. Запустить master и минимум четыре slave.
2. Сразу нажать `Ctrl+T`.
3. При появлении Zerion onboarding с `windowType=tab` убедиться, что каждый slave
   получил соответствующий tab со своим runtime ID.
4. Убедиться, что info-tabs не изменились.
5. Проверить input/click/scroll/navigation.
6. Повторить после stop/start и с задержкой одного slave.

### Popup regression

1. Открыть настоящий Zerion popup/dialog.
2. Проверить native mapping без дублей.
3. Закрыть popup и убедиться, что обычные mappings и active tab не изменились.

## API, БД и безопасность

- REST API и SQLite не изменять.
- Не логировать полные URL с чувствительными query/hash; логировать тип target,
  pathname или редактированный URL.
- Не логировать cookies, токены, пароли и proxy credentials.
- URL преобразовывать стандартным `URL` API, не конкатенацией JS-кода.
- `pendingMasterTabClosures`, `masterTabStates`, `pendingTabSyncs`,
  `createdSyncTargets`, popup reconciliation maps и все timers очищать при
  `/stop`.
- При удалении slave удалить только ключи `pendingTabSyncs` и popup
  reconciliation этого slave, а также его записи `createdSyncTargets`; master
  state и `tabIndex` сохранить. Созданный target при удалении slave из режима не
  закрывать: профиль продолжает работать самостоятельно.

## Риски и trade-offs

- Отделение `tabIndex` от `tabMapping` меняет инвариант контроллера. Все места,
  полагающиеся на автоматическое удаление master при потере slave mappings,
  должны перейти на явный lifecycle.
- Отказ от позиционного mapping может временно оставить неизвестный slave target
  unmapped. Это безопаснее ошибочного mapping; завершение выполняет
  identity-based reconciliation.
- Activation binding может задерживаться. Fallback допустим только ограниченный
  и отменяемый реальной master activation.
- Имя `popup.*.html` не доказывает popup: Zerion использует тот же bundle с
  `windowType=tab`.
- Если runtime ID отдельного slave не разрешился, не трогать default/info tab;
  выполнить ограниченный retry, не блокируя остальные slave.
- Нельзя закрывать/переназначать extension target только по совпадению pathname:
  нужны runtime ID, semantic type и конкретная pending operation.

## Критерии приёмки

- `Ctrl+W` закрывает только соответствующие master/slave tabs.
- Mappings остальных tabs сохраняют прежние target IDs.
- Slave active tabs соответствуют фактически активному master и не переходят
  самовольно на первые tabs.
- Потеря отдельного slave-target не меняет master active tab/registry.
- Новый tab после серии закрытий получает mapping без позиционного алгоритма.
- Точный onboarding URL синхронизируется как Zerion tab с заменой runtime ID.
- Настоящий popup/dialog сохраняет native-popup flow без дублей.
- `Target.targetInfoChanged` без реальной activation не меняет active tab.
- Немедленный `Ctrl+T` после запуска работает во время initial reconciliation.
- Info-tabs не используются как fallback неизвестного/unmapped target.
- Повторные, переставленные и запоздалые callbacks идемпотентны.
- Целевые тесты, `npm test` и `npm run lint` проходят.
