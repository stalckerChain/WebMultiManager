# TASK — Довести child-process supervisor и cleanup до конечного контракта

## Статус выполнения

- [x] Пункты 1–9 исходной части задачи выполнены.
- [x] Пункты A–L актуализированной итерации выполнены и проверены полным набором тестов, native- и GUI-сборкой.

## Контекст

Это полный список оставшихся замечаний после статического review текущей
незакоммиченной реализации. Тесты в рамках review не запускались.

Уже принято и повторно не переделывается:

- `tests/setup/test-data-isolation.setup.js`: per-file `afterAll` закрывает БД,
  но больше не удаляет worker-owned data dir;
- `tests/unit/data-dir.test.js`: resolver имеет внутренний timeout `3_000` и
  явный внешний timeout `8_000` у каждого теста;
- sentinel/DB roots в основных сценариях перенесены в `try/finally`;
- CWD regression переведён со `spawnSync` на асинхронный child supervisor;
- watchdog regression добавлен;
- production-код изоляции, scripts, README и CHANGELOG ранее приняты.

Остаток задачи находится в `tests/unit/test-data-isolation.test.js`. Не делать
новую архитектуру и не менять production contract.

## 1. Исправить точные timeout budgets у всех child tests

Текущий код вычисляет outer timeout как точную сумму:

```js
const NODE_CHILD_TEST_TIMEOUT_MS =
  NODE_CHILD_TIMEOUT_MS + TEARDOWN_TIMEOUT_MS + TIMEOUT_SAFETY_MARGIN_MS; // 13_000
const VITEST_CHILD_TEST_TIMEOUT_MS =
  VITEST_CHILD_TIMEOUT_MS + TEARDOWN_TIMEOUT_MS + TIMEOUT_SAFETY_MARGIN_MS; // 18_000
```

Это не соответствует согласованному контракту и не оставляет внешний запас.
Задать точные значения:

```js
const NODE_CHILD_TIMEOUT_MS = 5_000;
const VITEST_CHILD_TIMEOUT_MS = 10_000;
const TEARDOWN_TIMEOUT_MS = 5_000;
const TIMEOUT_SAFETY_MARGIN_MS = 3_000;
const NODE_CHILD_TEST_TIMEOUT_MS = 15_000;
const VITEST_CHILD_TEST_TIMEOUT_MS = 20_000;
```

Для каждого `it()` с `runNodeChild()`, `runChildVitest()` или прямым `spawn()`
обязательно указать соответствующий внешний timeout. Сейчас его нет как минимум
у сценариев:

- restore explicit env;
- restore missing env;
- restore after reuse;
- logger guard;
- extensions guard;
- missing override guard;
- relative override guard;
- fallback collision guard;
- production fallback.

Ownership test, использующий `runChildVitest()`, должен иметь
`VITEST_CHILD_TEST_TIMEOUT_MS`, то есть `20_000`, а не hardcoded `15_000`.

Условие для любого сценария:

```text
child timeout + teardown timeout + safety margin < outer test timeout
```

Здесь `TIMEOUT_SAFETY_MARGIN_MS` входит в расчёт минимального требуемого времени,
а значения `15_000`/`20_000` дают ещё 2 секунды внешнего запаса.

## 2. Исправить state machine: только `close` подтверждает завершение

После timeout текущий `waitForChild()` вызывает `killProcessTree()`, а затем при
ненулевом `exitCode`/`signalCode` немедленно возвращает
`timed_out_unclosed`. Между событиями `exit` и `close` это нормальное переходное
состояние. Сейчас listener `close` снимается раньше времени и supervisor ложно
сообщает, что child не закрылся.

Обязательная семантика:

```text
running
  ├─ close -> completed/failed
  └─ run timeout -> terminating
       ├─ close -> timed_out_closed
       └─ teardown timeout -> timed_out_unclosed
```

Требования:

- после callback `tree-kill` только сохранить `killError`;
- не завершать result по `exitCode` или `signalCode`;
- дождаться `close` либо отдельного teardown timer;
- `closed: true` выставляется только обработчиком `close`;
- не присваивать вручную `child.exitCode` и `child.signalCode`; сохранить
  аргументы `close(code, signal)` в локальных полях result;
- любой путь конечен и очищает timers один раз;
- callback `tree-kill` не считается подтверждением закрытия.

### Позднее событие `error`

Текущий `finish()` снимает listener `error`. Если EventEmitter после `close`
доставит поздний `error`, отсутствие listener может превратить его в
необработанное исключение. Выполнить ранее согласованный контракт буквально:

- обработчик `error` после `closed/settled` ничего не меняет и возвращается;
- не оставлять child без безопасного `error` listener в окне позднего события;
- result после `close` не изменяется и повторно не завершается.

## 3. Не допустить зависания самого `killProcessTree()`

В concurrent `finally` сейчас выполняется:

```js
await killProcessTree(child);
await waitForChild(child, { timeoutMs: 0, ... });
```

Если callback `tree-kill` не придёт, первый `await` зависнет до внешнего timeout,
а teardown timer ещё даже не запущен.

Не вызывать `killProcessTree()` отдельно перед supervisor. Для каждого ещё не
закрытого child вызвать один `waitForChild()`/единый teardown helper, который:

1. сразу запускает teardown deadline;
2. инициирует tree kill;
3. независимо от callback kill ожидает `close` только до deadline;
4. возвращает `timed_out_unclosed` с `pid`, `killError`, stdout и stderr.

Если `killProcessTree()` остаётся публичным test helper и может вызываться
отдельно, его callback также должен иметь собственный конечный deadline. Нельзя
полагаться на то, что `tree-kill` всегда вызовет callback.

## 4. Исправить lifecycle temp project в `runChildVitest()`

Текущий `finally` вызывает cleanup только при `result?.closed`. Из-за этого:

- ошибка при создании test/config либо при `spawn()` оставляет temp project,
  хотя живого child ещё нет;
- при `closed === false` каталог сохраняется, но `result.tempPath` не
  устанавливается, поэтому диагностика не сообщает его путь;
- ошибка `fs.rmSync` безусловно проглатывается и теряется из diagnostics.

Обязательное поведение:

- если ошибка произошла до успешного spawn, удалить temp project в `finally`;
- если result получен, вызвать единый `cleanupChildProject()` независимо от
  `closed`:
  - `closed === true` -> попытаться удалить;
  - `closed === false` -> не удалять и записать абсолютный `tempPath`;
- cleanup error не маскирует исходную ошибку/assertion, но сохраняется как
  `cleanupError` и включается в `formatChildFailure()`;
- если cleanup — единственная ошибка, тест должен упасть с этой ошибкой;
- при живом/unclosed child каталог не удалять.

`cleanupChildProject()` должен обрабатывать отсутствующий result и ошибку
подготовки явно, а не зависеть от optional chaining, которое просто пропускает
cleanup.

## 5. Вернуть корректный `file:` URL только для dynamic import regression

В lifecycle regression сейчас строится:

```js
const setupAbs = path.resolve(...).replace(/\\/g, '/');
await import('file://' + setupAbs);
```

На Windows получается `file://C:/...`, тогда как корректная форма —
`file:///C:/...`. Это тот самый platform bug, который требовалось исключить.

Исправление:

```js
import { pathToFileURL } from 'node:url';

const setupUrl = pathToFileURL(
  path.resolve('tests/setup/test-data-isolation.setup.js')
).href;
```

И использовать `${setupUrl}` / `${setupUrl}?t=...` в `import()`.

Важно: это относится только к JavaScript dynamic `import()`. В сгенерированном
Vitest config для `test.setupFiles` сохранить уже правильный абсолютный
filesystem path с нормализованными `/`, без `file:` URL.

## 6. Не маскировать ошибки ownership cleanup в helper child scripts

В restore/reuse child scripts результат `cleanupTestDataDir()` игнорируется, а
следом выполняется raw `fs.rmSync`. Это позволяет тесту пройти, даже если helper
нарушил ownership contract.

Для каждого созданного owned dir:

- cleanup выполнять в `finally`;
- проверить точный успешный результат helper (`cleaned === true`);
- при `cleaned !== true` вывести весь result/reason/error и завершить child с
  ненулевым status;
- не использовать raw `fs.rmSync` как fallback, превращающий failure helper в
  success;
- чужой `customDir`, который child не владеет, по-прежнему не удалять.

## 7. Полностью переписать concurrent teardown как один конечный cleanup

Текущий concurrent `finally` остаётся некорректным:

- отдельно ждёт потенциально бесконечный `killProcessTree()`;
- считает `exitCode`/`signalCode` эквивалентом `close`;
- вычисляет `teardownError`, но никогда его не бросает;
- удаляет roots по исходным `resultA/resultB`, а не по окончательным результатам
  teardown;
- если первый wait вернул unclosed, но cleanup затем получил `close`, root всё
  равно остаётся;
- ошибки удаления проглатываются без общей диагностики.

Сделать следующую последовательность:

```text
try:
  spawn A and B
  await primary supervised results
finally:
  for every created child:
    obtain final supervised close result with teardown deadline
  record every termination/cleanup error
  in nested finally:
    delete root only for the child whose final result has closed === true
    delete barrier only when both children are confirmed closed
after cleanup:
  throw one aggregate diagnostic error if termination or cleanup failed
```

Дополнительно:

- если A не создался, B всё равно остановить;
- если A упал до barrier, B не должен ждать бесконечно;
- использовать именно окончательный `closed`, полученный из `close` event;
- stdout/stderr, PID, code, signal, spawn/kill/cleanup errors обоих children и
  сохранённые temp paths включить в aggregate diagnostics;
- не удалять root процесса, который не подтвердил `close`.

## 8. Исправить cleanup CWD regression и ownership marker

### External CWD

Сейчас `externalCwd` безусловно удаляется в `finally`, даже если supervisor
вернул `closed === false`. Это удаление каталога под потенциально живым Vitest
worker.

- вынести child result за пределы `try`;
- удалять `externalCwd` только после `closed === true`;
- при unclosed сохранить каталог и добавить его путь в diagnostics;
- cleanup error обработать по тому же контракту, что и `runChildVitest()`.

Удалить неиспользуемый `helperAbs` из этого теста.

### Ownership marker

Удаление `parentMarker` стоит после assertions. Перенести его в `finally`, чтобы
ошибка assertion не оставляла marker. Сам parent worker dir этот тест не удаляет.

## 9. Удалить мёртвый код и не включать посторонний файл

- удалить неиспользуемый `spawnSync` из import в
  `tests/unit/test-data-isolation.test.js`;
- проверить остальные добавленные locals на `no-unused-vars`;
- `src/os-input/native-hooks/build/binding.sln` находится вне задачи. В текущем
  working tree у него есть содержательный diff с перестановкой строк Debug и
  Release; вернуть файл к исходному содержимому и не включать его в коммит этой
  задачи.

## Разрешённые файлы реализации

Разработчик меняет только:

- `tests/unit/test-data-isolation.test.js`;
- при необходимости уточнения уже принятого timeout test —
  `tests/unit/data-dir.test.js`;
- при необходимости уточнения уже принятого комментария lifecycle —
  `tests/setup/test-data-isolation.setup.js`.

Не менять:

- `src/core/data-dir.js`;
- `src/core/extensions-path.js`;
- `src/api/extensions.js`;
- `src/db/index.js`;
- `src/db/test-data-guard.js`;
- `tests/helpers/test-data-dir.js`;
- `package.json` и `package-lock.json`;
- README и CHANGELOG;
- production schema и бизнес-логику.

## Обязательные проверки разработчика

```text
npx vitest run tests/unit/test-data-isolation.test.js
npx vitest run tests/unit/test-data-isolation.test.js -t "watchdog"
npx vitest run tests/unit/data-dir.test.js tests/unit/app-data-dir.test.js tests/unit/core-manager.test.js
npx vitest run tests/unit/logger.test.js tests/unit/extensions.test.js tests/unit/internal-profiles.test.js
npm test
npm run test:api
npm run test:all
npm run lint
```

Review не запускал эти команды; разработчик обязан приложить фактический
результат каждой команды.

## Критерии приёмки

- любой child helper конечен даже при отсутствии callback kill и события
  `close`;
- только `close` устанавливает `closed: true`;
- переход `exit -> close` не даёт ложный `timed_out_unclosed`;
- поздний `error` после `close` безопасно игнорируется;
- каждый child test имеет внешний timeout `15_000` или `20_000` по типу child;
- dynamic import работает на Windows через `pathToFileURL().href`, а Vitest
  `setupFiles` получает filesystem path;
- temp project удаляется при preparation/spawn failure без живого child;
- unclosed child сохраняет root, и абсолютный путь есть в diagnostics;
- cleanup errors видимы и не маскируют исходную ошибку;
- concurrent teardown всегда пытается закрыть оба процесса, использует финальные
  close results, выполняет безопасный cleanup и повторно бросает aggregate error;
- external CWD не удаляется под unclosed child;
- ownership cleanup failure нельзя скрыть raw `rmSync`;
- lint не видит `spawnSync`, `helperAbs` и других неиспользуемых значений;
- `binding.sln` не входит в commit;
- production/dev data dir contract и пользовательские данные не затронуты;
- targeted tests, полный suite и lint проходят.

---

## Финальное дополнение после повторного review текущей реализации

Этот раздел описывает **все оставшиеся дефекты текущего working tree**. Его
нужно выполнить целиком за одну итерацию. При конфликте с более ранним описанием
этот раздел имеет приоритет, потому что он относится к более новой версии кода.

Текущее состояние не принято. Production-изоляция пользовательских данных по
статическому review выглядит корректно; оставшиеся проблемы находятся в
аварийных ветках test harness и могут приводить к потерянному `close`, выходу по
внешнему timeout и оставленным temp-каталогам.

### A. Один child — ровно один supervisor на весь lifecycle

Сейчас concurrent test сначала вызывает `waitForChild()` для обоих процессов,
а после результата `timed_out_unclosed` вызывает `waitForChild()` для того же
объекта второй раз.

Это запрещено по двум причинам:

1. Первый supervisor снимает listener `close` при завершении. Если `close`
   придёт между первым и вторым вызовом, событие будет потеряно и новый listener
   никогда его не увидит.
2. Первый вызов уже может потратить `10_000 + 5_000` мс. Второй добавляет ещё
   `5_000` мс, поэтому внешний timeout `20_000` срабатывает раньше завершения
   cleanup и формирования diagnostics.

Обязательное решение:

- на каждый успешно возвращённый `spawn()` немедленно создать ровно один
  supervisor promise;
- сохранить пары `childA/supervisorA` и `childB/supervisorB`;
- этот promise является единственным владельцем listeners, run timer, tree kill
  и teardown timer данного child;
- при любом выходе из основного `try` дождаться уже существующего supervisor
  promise, но не создавать второй;
- результат первого и единственного supervisor окончательный:
  `completed`, `failed`, `timed_out_closed` или `timed_out_unclosed`;
- `timed_out_unclosed` означает: kill уже был запрошен, teardown deadline
  истёк, повторное ожидание этого же EventEmitter небезопасно; root нужно
  сохранить и включить в ошибку;
- событие `close` обрабатывается только исходным supervisor;
- `exitCode`/`signalCode` не подменяют `close` и не используются для решения об
  удалении каталога.

Рекомендуемая структура concurrent запуска:

```text
let childA, childB
let supervisorA, supervisorB
let resultA, resultB
let primaryError

try:
  prepare roots/configs

  childA = spawn(...)
  supervisorA = waitForChild(childA, ...)

  childB = spawn(...)
  supervisorB = waitForChild(childB, ...)

  [resultA, resultB] = await Promise.all([supervisorA, supervisorB])
catch error:
  primaryError = error
finally:
  if supervisorA exists and resultA is absent:
    resultA = await supervisorA
  if supervisorB exists and resultB is absent:
    resultB = await supervisorB

  perform safe resource cleanup for A, B and barrier
  collect cleanup errors without throwing early

after finally:
  throw one aggregate error when primary/child/termination/cleanup errors exist
  otherwise perform success assertions
```

Важно: supervisor promises создаются сразу после соответствующего `spawn()`, а
не после обоих `spawn()`. Если второй `spawn()` бросит синхронно, первый процесс
уже должен находиться под watchdog и гарантированно завершиться в пределах
своего единственного timeout budget.

### B. Сделать concurrent cleanup корректным до, во время и после spawn

Текущий cleanup строит список ресурсов только из объектов `child`. Поэтому
каталог, созданный до неудачного `spawn()`, не попадает в cleanup вообще.

Нужно независимо отслеживать четыре ресурса:

- `tmpRootA`;
- `tmpRootB`;
- `readyBarrier`;
- созданный child/supervisor result для каждого root.

Правило удаления root:

```text
root не был создан                         -> no-op
root создан, child ещё не был создан       -> удалить root
child создан, result.closed === true       -> удалить root
child создан, result.closed !== true       -> root НЕ удалять,
                                               записать абсолютный tempPath
```

Правило barrier:

- если ни одного child не было создано — barrier безопасно удалить;
- если был создан только один child — удалить barrier после подтверждённого
  `close` этого child;
- если созданы оба — удалить barrier после `closed === true` обоих;
- если хотя бы один созданный child не подтвердил `close`, сохранить barrier и
  включить абсолютный путь в diagnostics.

Cleanup должен выполняться во вложенном `finally`. Ошибка удаления A не должна
помешать попытке удалить B и barrier. Все ошибки удаления собираются, затем
добавляются в одну итоговую ошибку.

Не использовать текущий шаблон:

```js
if (!result?.closed) {
  result = await waitForChild(child, { timeoutMs: 0, ... });
}
```

Он должен быть полностью удалён.

### C. Устранить гонку между kill callback timeout и teardown timeout

Сейчас timeout callback внутри `killProcessTree()` и teardown timer имеют одно
значение `5_000` мс. Teardown timer создаётся первым. Поэтому возможна ветка:

```text
teardown timer -> finish(timed_out_unclosed) -> result без killError
kill callback timer -> killError присваивается уже после resolve
```

Result уже сформирован, и обязательная причина неудачного kill теряется.

Обязательное решение:

- добавить явное состояние `killSettled`;
- не изменять локальные поля result после `settled === true`;
- timeout callback `tree-kill` должен завершаться раньше общего teardown
  deadline, например:

```js
const KILL_CALLBACK_TIMEOUT_MS = 4_000;
const TEARDOWN_TIMEOUT_MS = 5_000;
```

- либо при срабатывании teardown timer до kill callback синхронно записать:

```text
killError = Error('tree-kill callback did not settle before teardown deadline')
```

  и только после этого формировать `timed_out_unclosed`;
- `timed_out_unclosed` всегда содержит осмысленный `killError` или явное поле,
  что callback kill не завершился;
- поздний result `killProcessTree()` после `settled` игнорируется и не мутирует
  состояние;
- успешный `close` остаётся достаточным подтверждением остановки, даже если
  callback kill пришёл позже.

Добавить regression без реального неубиваемого процесса:

1. Разрешить передать в `waitForChild()` test-only `killFn` либо выделить
   side-effect-free внутренний supervisor helper.
2. Использовать fake child/EventEmitter с `stdout`/`stderr` streams.
3. `killFn` намеренно не завершать.
4. Проверить, что supervisor возвращает `timed_out_unclosed` до outer timeout.
5. Проверить `closed === false`, `timedOut === true`, заполненный `killError`,
   PID и diagnostic output.
6. Реальный зависший процесс в этом regression не создавать.

Добавить отдельный regression порядка `exit -> close`:

- установить у fake child `exitCode`/`signalCode` либо сымитировать `exit`;
- доставить `close` немного позже;
- доказать, что result не формируется до `close` и заканчивается с
  `closed === true`.

### D. Гарантировать cleanup owned dirs внутри helper child scripts

В трёх restore/reuse scripts raw `rmSync` уже удалён, но cleanup всё ещё стоит
после всех проверок, а не в `finally`. Любая ошибка или `process.exit(1)` до
cleanup оставляет owned dir. В reuse-сценарии failure очистки `third` также не
даёт попытаться очистить `first`.

Переписать каждый resource-owning child script по единой схеме:

```text
let primaryError
const createdDirs = []
const cleanupFailures = []

try:
  create dir and immediately add it to createdDirs
  perform assertions by throwing Error, not process.exit(...)
catch error:
  primaryError = error
finally:
  for every created dir:
    call cleanupTestDataDir(dir)
    if result.cleaned !== true:
      append complete cleanup result to cleanupFailures

if primaryError or cleanupFailures:
  print one diagnostic containing both
  process.exitCode = 1
else:
  print ok
```

Требования:

- не вызывать `process.exit()` до `finally`, потому что `process.exit()` не
  обязан выполнять JavaScript stack unwinding;
- использовать `throw` для проверок и `process.exitCode = 1` только после
  cleanup;
- всегда попытаться очистить все созданные dirs, даже если cleanup первого
  вернул failure;
- для `cleanupTestDataDir()` проверять `cleaned === true`, а не только наличие
  поля `error`;
- чужой `customDir` не добавлять в список owned dirs и не удалять;
- при failure вывести `reason`, `error.stack/message` и абсолютный путь каждого
  каталога;
- raw `fs.rmSync` не использовать как fallback, маскирующий ownership failure.

Также исправить regression `удаляет owned data dir после подтверждённого close`:
проверять `cleanup.cleaned !== true` и выводить весь cleanup result, а не только
`cleanup.error`.

Проверить остальные resource-owning inline scripts. В частности, в safe
override regression вызовы `process.exit(1)` внутри `try` обходят
`closeDatabase()` в `finally`; заменить их на `throw new Error(...)`, чтобы БД
закрывалась на любой ветке.

### E. Исправить External CWD для preparation failure и двойной ошибки

Текущий CWD test удаляет `externalCwd` при `result.closed === true` и сохраняет
его при `closed === false`, но не обрабатывает `result === undefined`.

Если запись config/test file или синхронный `spawn()` падает до присваивания
result, никакого живого child нет, однако каталог остаётся.

Обязательное решение:

- хранить отдельно `result`, `primaryError` и массив `cleanupErrors`;
- не выполнять assertions, которые могут бросить, без перехвата в
  `primaryError`;
- в cleanup использовать правила:

```text
result отсутствует              -> child не был создан, удалить externalCwd
result.closed === true          -> удалить externalCwd
result.closed !== true          -> не удалять, result.tempPath = absolute path
```

- ошибка `rmSync` добавляется в `cleanupErrors` и `result.cleanupError`;
- после cleanup сформировать ошибку заново через `formatChildFailure(result, …)`,
  чтобы в неё попал cleanup error, добавленный уже после исходного assertion;
- если одновременно есть `primaryError` и cleanup error, сохранить обе причины
  через `AggregateError` либо единое сообщение с исходным stack и свежим
  formatter;
- не бросать из середины `finally`, пока не выполнены все безопасные cleanup
  действия.

### F. Исправить объединение preparation и cleanup errors в `runChildVitest()`

Текущее присваивание:

```js
preparationError.cleanupError = cleanupResult.cleanupError;
```

недостаточно: стандартный stack/message ошибки не показывает произвольное поле.

Перестроить функцию так, чтобы `return`/`throw` выполнялся после cleanup:

```text
let result
let primaryError
let cleanupError

try:
  prepare and run child
catch error:
  primaryError = error
finally:
  perform cleanup or preserve temp path
  capture cleanupError, never throw in the middle of finally

after finally:
  if primaryError and cleanupError:
    throw AggregateError([primaryError, cleanupError], detailed message)
  if primaryError:
    throw primaryError
  if cleanupError and result represents success:
    throw error with formatChildFailure(result, ...)
  if cleanupError and result represents child failure:
    attach cleanupError to result so caller formatter shows it
  return result
```

Дополнительно:

- preparation failure до `spawn()` удаляет temp project;
- preparation cleanup failure содержит абсолютный `tempPath`;
- unclosed child сохраняет temp project и его путь;
- cleanup error не заменяет и не скрывает child stdout/stderr или исходный
  stack.

### G. Убрать посторонний diff native solution

`src/os-input/native-hooks/build/binding.sln` сейчас имеет содержательный diff:
поменялся порядок строк `Debug|x64` и `Release|x64` в двух секциях.

Это не относится к test-data isolation. Разработчик должен вернуть только этот
файл к исходному содержимому либо исключить собственное изменение из working
tree. Не изменять generated `config.gypi`, `.vcxproj` и `.filters` ради этой
задачи. В итоговом diff `binding.sln` и остальные native build artifacts
отсутствуют.

### H. Что уже исправлено и не требует нового переписывания

Сохранить текущие корректные изменения:

- `NODE_CHILD_TEST_TIMEOUT_MS = 15_000`;
- `VITEST_CHILD_TEST_TIMEOUT_MS = 20_000`;
- проверку строгого timeout budget при загрузке test module;
- явные outer timeout у всех текущих child tests;
- `pathToFileURL(...).href` для dynamic `import()`;
- абсолютный filesystem path с `/` для Vitest `setupFiles`;
- удалённый import `spawnSync`;
- удалённый неиспользуемый `helperAbs` из CWD test;
- process-level cleanup worker directory и DB-only per-file `afterAll`;
- `parentMarker` cleanup в `finally`;
- `formatChildFailure()` с PID/code/signal/stdout/stderr и error fields;
- сохранение `tempPath` для unclosed `runChildVitest()`;
- resolver timeout `3_000/8_000` в `tests/unit/data-dir.test.js`.

Не переписывать эти части без конкретной необходимости для пунктов A–G.

### I. Точный список разрешённых изменений этой итерации

Разработчик меняет:

- `tests/unit/test-data-isolation.test.js` — пункты A–F;
- `src/os-input/native-hooks/build/binding.sln` — только возврат посторонней
  перестановки к исходному содержимому, без других изменений.

Не менять в этой итерации:

- `TASK.md`;
- `tests/setup/test-data-isolation.setup.js`;
- `tests/unit/data-dir.test.js`;
- `tests/helpers/test-data-dir.js`;
- любой production source;
- `package.json`, lockfile, README и CHANGELOG;
- native build artifacts, кроме точечного возврата `binding.sln`.

### J. Обязательные regressions перед полным suite

Добавить/обновить tests так, чтобы автоматически проверялись все аварийные
ветки, а не только happy path:

1. Watchdog реального долгоживущего Node child:
   - `timedOut === true`;
   - `closed === true`;
   - PID больше не существует;
   - helper завершился до outer timeout.
2. Fake child с отсутствующим kill callback:
   - supervisor конечен;
   - state `timed_out_unclosed`;
   - `closed === false`;
   - заполненный `killError`;
   - stdout/stderr и PID присутствуют.
3. Порядок `exit -> close`:
   - supervisor не завершается по `exit`/`exitCode`;
   - поздний `close` даёт `closed === true`.
4. Один supervisor на child:
   - concurrent cleanup не вызывает `waitForChild()` повторно;
   - timeout budget не превышает `20_000`.
5. Preparation failure до первого spawn:
   - оба созданных root и barrier удалены.
6. Failure второго spawn после успешного первого:
   - первый child уже находится под supervisor;
   - первый child закрыт;
   - оба безопасных root и barrier удалены;
   - исходная spawn error не потеряна.
7. Unclosed concurrent child:
   - его root и barrier сохранены;
   - абсолютные пути присутствуют в diagnostics;
   - root закрытого peer удалён.
8. Ошибка cleanup одного root:
   - cleanup остальных ресурсов всё равно выполняется;
   - итоговая aggregate error содержит все ошибки.
9. External CWD preparation failure:
   - root удалён, потому что child не был создан.
10. External CWD primary failure + cleanup failure:
    - итоговая ошибка содержит обе причины и свежий formatter.
11. `runChildVitest()` preparation failure + cleanup failure:
    - обе причины видимы в thrown error;
    - temp path присутствует.
12. Restore/reuse child failure до обычной точки cleanup:
    - каждый созданный owned dir всё равно получает cleanup attempt;
    - failure одного cleanup не пропускает остальные.

Тестовые fault injections должны быть безопасными: не оставлять реальный
неубиваемый процесс и не обращаться к production/dev data directory.

### K. Команды проверки и отчёт разработчика

Выполнить после реализации:

```text
npx vitest run tests/unit/test-data-isolation.test.js -t "watchdog"
npx vitest run tests/unit/test-data-isolation.test.js -t "supervisor"
npx vitest run tests/unit/test-data-isolation.test.js -t "concurrent"
npx vitest run tests/unit/test-data-isolation.test.js -t "CWD"
npx vitest run tests/unit/test-data-isolation.test.js
npx vitest run tests/unit/data-dir.test.js tests/unit/app-data-dir.test.js tests/unit/core-manager.test.js
npx vitest run tests/unit/logger.test.js tests/unit/extensions.test.js tests/unit/internal-profiles.test.js
npm test
npm run test:api
npm run test:all
npm run lint
```

Разработчик должен приложить:

- exit code каждой команды;
- число passed/failed tests;
- полный текст первой ошибки, если команда не прошла;
- `git status --short`;
- `git diff --check`;
- подтверждение, что native build artifacts не входят в diff;
- список сохранённых temp paths, если какой-либо regression намеренно получил
  `timed_out_unclosed` (после диагностики synthetic/fake ресурсы очистить).

### L. Финальные критерии приёмки этой итерации

- один child имеет ровно один supervisor и один набор lifecycle listeners;
- ни один code path не вызывает `waitForChild()` повторно для того же child;
- все supervisor promises конечны в пределах одного timeout budget;
- `close` невозможно потерять между двумя подписками;
- `timed_out_unclosed` всегда содержит причину kill failure/pending callback;
- result не мутируется после `settled`;
- cleanup безопасен при failure до первого spawn и между первым/вторым spawn;
- root без созданного child удаляется;
- root закрытого child удаляется;
- root unclosed child не удаляется и присутствует в diagnostics;
- barrier удаляется после закрытия всех фактически созданных children;
- все cleanup attempts выполняются даже после первой cleanup error;
- primary, spawn, kill и cleanup errors не маскируют друг друга;
- helper child scripts очищают каждый owned dir в `finally` и не используют
  преждевременный `process.exit()`;
- DB-owning inline scripts не обходят `closeDatabase()`;
- External CWD корректно обрабатывает `result === undefined`, closed и unclosed;
- `runChildVitest()` показывает одновременно preparation и cleanup failures;
- `binding.sln` и прочие native build artifacts отсутствуют в итоговом diff;
- принятые пункты из раздела H не сломаны;
- targeted regressions, полный suite и lint проходят;
- production/dev data path contract не меняется;
- пользовательские профили, proxy bindings, имена, кошельки, extensions и пути
  после всех entry points остаются неизменными.
