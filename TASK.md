# TASK — Закрыть оставшиеся дефекты Windows test-data isolation

## 1. Цель и границы

На Windows любой штатный test entry point должен работать только с временными
данными и после завершения не менять данные разработчика:

- профили и их настройки;
- proxy и привязки proxy к профилям;
- имена;
- кошельки;
- fingerprints;
- extensions;
- путь к `stAuto`;
- остальные значения конфигурации.

Базовая реализация находится в коммите:

```text
b2bba30 fix: harden test child cleanup
```

Эта итерация выполняется **только для Windows**. Специальные macOS/Linux
expectations, CI jobs и platform branches не добавлять. Существующий
кроссплатформенный production-код не ломать, но проверять эту задачу только на
Windows.

Изменения реализации разрешены только в:

```text
tests/unit/test-data-isolation.test.js
```

`TASK.md` изменён архитектором и не является implementation-файлом.
Разработчик его не редактирует.

Не менять:

- `src/**`;
- `tests/helpers/test-data-dir.js`;
- `tests/setup/test-data-isolation.setup.js`;
- `tests/unit/data-dir.test.js`;
- `vitest.config.js`;
- `package.json` и lockfile;
- README и CHANGELOG;
- native build files;
- production DB/schema/business logic.

Новые зависимости не добавлять. Native addon и бинарник приложения не
пересобирать: итоговые изменения этой итерации являются test-only.

## 2. Статус выполнения

Чекбоксы `[x]` уже реализованы в `b2bba30`. Их не переписывать; после изменений
только подтвердить, что они не сломались. Чекбоксы `[ ]` — работа этой итерации.

### Уже реализовано в `b2bba30`

- [x] `npm test`, `test:api`, `test:all` используют Vitest без прямого запуска
  Vitest test file через `node`.
- [x] Bootstrap назначает уникальный абсолютный `MULTIMANAGER_DATA_DIR` внутри
  `os.tmpdir()` до application imports.
- [x] Test marker не разрешает отсутствующий, относительный, небезопасный или
  совпадающий с production fallback data dir.
- [x] DB имеет дополнительный guard перед открытием SQLite.
- [x] Ownership test directory принадлежит process/worker; inherited
  `mm-test-*` не считается owned.
- [x] Чужой test directory не переиспользуется и не удаляется.
- [x] Per-file `afterAll` закрывает DB, но не удаляет worker directory.
- [x] Worker directory удаляется process-level cleanup.
- [x] `getExtensionsDir()` использует централизованный data dir.
- [x] Resolver tests имеют внутренний timeout `3_000` и внешний `8_000`.
- [x] Node child tests имеют внешний timeout `15_000`.
- [x] Vitest child tests имеют внешний timeout `20_000`.
- [x] Kill callback ограничен `4_000`, teardown — `5_000`.
- [x] Только событие `close` устанавливает `closed: true`.
- [x] `exitCode`, `signalCode` и callback kill не подменяют `close`.
- [x] Поздний kill result после settled игнорируется.
- [x] `exit -> close` покрыт regression.
- [x] Отсутствующий kill callback покрыт fake-child regression.
- [x] Реальный watchdog regression завершает долгоживущий Node child.
- [x] Concurrent child A получает supervisor до `spawn(B)`.
- [x] Для каждого concurrent child создаётся только один supervisor.
- [x] Повторного `waitForChild()` для того же child нет.
- [x] Root unclosed child и barrier сохраняются.
- [x] Root без child умеет удаляться helper-ом.
- [x] Ошибка удаления одного concurrent root не блокирует обработку остальных
  ресурсов в существующем helper.
- [x] `runChildVitest()` объединяет preparation и cleanup failure через
  `AggregateError`.
- [x] Dynamic import использует `pathToFileURL(...).href`.
- [x] Vitest `setupFiles` получает абсолютный filesystem path.
- [x] `binding.sln` и другие native build artifacts отсутствуют в коммите
  `b2bba30`.

### Осталось реализовать

- [ ] При любой неудаче удаления сохранять одновременно `cleanupError` и
  абсолютный `tempPath`.
- [ ] Считать silent/no-op delete ошибкой, если каталог после `rmSync` остался.
- [ ] В External CWD строить итоговую ошибку после cleanup, чтобы она содержала
  свежий `tempPath`.
- [ ] Перенести создание concurrent barrier и всю подготовку под внешний
  `try/finally`.
- [ ] Убрать дублирование root cleanup: `finalizeConcurrentChildren()` должен
  вызывать `cleanupChildProject()` для каждого root.
- [ ] Защитить каждый owned-dir cleanup отдельным `try/catch`, чтобы thrown error
  не пропускал следующие каталоги.
- [ ] Изолировать Windows negative regressions через fake env и temp cwd.
- [ ] Добавить перечисленные ниже fault-injection regressions.
- [ ] Выполнить targeted и полный test suite.
- [ ] Выполнить ручную проверку сохранности dev-данных.
- [ ] Подтвердить отсутствие посторонних/native файлов в итоговом diff.

## 3. Неизменяемые инварианты

При выполнении оставшихся пунктов запрещено сломать уже реализованное:

1. Один child — один supervisor и один набор lifecycle listeners.
2. Supervisor назначается сразу после успешного `spawn()`.
3. Только `close` подтверждает завершение child.
4. На timeout запускаются tree kill и отдельный teardown deadline.
5. Supervisor всегда конечен: normal close либо `timed_out_unclosed`.
6. После settled result не мутируется.
7. Root unclosed child не удаляется.
8. Root без созданного child удаляется.
9. Никакой cleanup error не должен прерывать остальные cleanup attempts.
10. Все ошибки и сохранённые paths должны попасть в одно итоговое сообщение.
11. Test code не должен обращаться к реальной dev DB даже в отрицательном
    сценарии.

Разработчик в финальном отчёте явно подтверждает каждый из этих 11 инвариантов.

## 4. Точные изменения реализации

### 4.1. Исправить `cleanupChildProject()`

#### Текущий дефект

При `result.closed === true` и ошибке `rmSync()` функция записывает
`cleanupError`, но не записывает `tempPath`. Каталог остаётся на диске, а
diagnostics сообщает `tempPath=none`.

#### Требуемый контракт

```text
result отсутствует:
  child не был создан;
  попытаться удалить root;
  success -> { cleaned: true };
  failure -> { cleaned: false, cleanupError, tempPath }.

result.closed === false:
  rmSync не вызывать;
  result.tempPath = absolute root;
  вернуть result.

result.closed === true:
  вызвать rmSync;
  если удаление прошло и root отсутствует -> вернуть result;
  если rmSync бросил или root остался:
    result.cleanupError = Error;
    result.tempPath = absolute root;
    вернуть result.
```

Обязательная ветка:

```js
try {
  rmSync(tempPath, { recursive: true, force: true });
  if (fs.existsSync(tempPath)) {
    throw new Error(`Cleanup returned without deleting temp path: ${tempPath}`);
  }
} catch (error) {
  result.cleanupError = error;
  result.tempPath = tempPath;
}
```

Функция не бросает из середины cleanup. Она возвращает структурированный result,
после чего caller решает, какую итоговую ошибку сформировать.

#### Обязательные unit cases

- [ ] `result === null`, delete success: root удалён, `{ cleaned: true }`.
- [ ] `result === null`, `rmSync` throws: возвращены `cleanupError` и
  `tempPath`.
- [ ] `closed === true`, `rmSync` throws: result содержит error и path.
- [ ] `closed === false`: `rmSync` не вызван, root сохранён, path заполнен.
- [ ] Injected `rmSync` ничего не удаляет и не бросает: существующий root
  обнаружен, result содержит error и path.
- [ ] `formatChildFailure()` выводит cleanup error и path.

Synthetic roots после проверки удалять настоящим `fs.rmSync` в test-level
`finally`.

### 4.2. Не создавать новый большой `buildLifecycleError()`

Отдельная error-подсистема не нужна. Использовать существующий
`formatChildFailure()` и стандартный `AggregateError` напрямую.

Разрешённый шаблон:

```js
const message = [
  context,
  primaryError && `primaryError=${primaryError.stack || primaryError.message}`,
  formatChildFailure(result, context),
  ...cleanupErrors.map(formatCleanupError),
  ...preservedPaths.map((p) => `preservedPath=${p}`),
].filter(Boolean).join('\n');

throw new AggregateError(
  [primaryError, ...cleanupErrors.map(({ error }) => error)].filter(Boolean),
  message,
);
```

Если разработчик всё же выделяет тонкую обёртку, она должна:

- только собрать `formatChildFailure()` + `AggregateError`;
- занимать не более 30 строк;
- не копировать поля result вручную;
- не вводить новый класс, state machine или формат result.

Главное правило: message создаётся после cleanup, когда `tempPath` и
`cleanupError` уже записаны.

### 4.3. Исправить External CWD

#### Текущий дефект

Сейчас failure assertion создаётся до cleanup. Затем cleanup записывает
`tempPath`, но ветка `if (primaryError) throw primaryError` выбрасывает старое
сообщение с `tempPath=none`.

#### Требуемая последовательность

```text
create externalCwd
declare result, primaryError, cleanupResult

try:
  create config/test file
  result = await runNodeChild(...)
catch error:
  primaryError = error
finally:
  cleanupResult = cleanupChildProject(externalCwd, result)

after finally:
  copy cleanup fields into result when result exists
  evaluate result.status / result.closed only now
  when anything failed, build a fresh AggregateError/message now
  only on full success perform final stdout expectations
```

Запрещено выполнять до cleanup assertion, который сразу бросает по
`result.status`. Допустимо сохранить логическую ошибку в `primaryError`, но
итоговое сообщение всё равно строится после cleanup.

Матрица:

```text
result отсутствует:
  child не был создан;
  удалить externalCwd;
  показать preparation error.

result.closed === true:
  удалить externalCwd;
  при delete failure сохранить cleanupError + tempPath.

result.closed !== true:
  не удалять externalCwd;
  сохранить tempPath;
  итоговая ошибка показывает closed=false и path.
```

#### Обязательные External CWD cases

- [ ] Preparation failure до spawn удаляет root.
- [ ] Unclosed result сохраняет root и выводит path.
- [ ] Closed result с non-zero code удаляет root и выводит code/stdout/stderr.
- [ ] Primary failure + cleanup failure показывает обе ошибки и path.
- [ ] Success удаляет root и проверяет ожидаемый CWD в stdout.

### 4.4. Перенести concurrent barrier внутрь `try`

До внешнего `try` оставить только `let` declarations. Внутрь `try` перенести:

- вычисление `readyBarrier`;
- `mkdirSync(readyBarrier)`;
- создание `tmpRootA/tmpRootB`;
- создание `codeTemplate`, `codeA`, `codeB`;
- вычисление module paths;
- запись configs/test files;
- `spawn(A)` и немедленное создание `supervisorA`;
- `spawn(B)` и немедленное создание `supervisorB`;
- ожидание обоих results.

Обязательный порядок:

```js
procA = spawnFn(...);
supervisorA = waitForChild(procA, ...);

procB = spawnFn(...);
supervisorB = waitForChild(procB, ...);
```

В `finally` нельзя повторно вызывать `waitForChild()` или отдельно вызывать
`killProcessTree()`. Нужно дождаться уже сохранённых supervisor promises через
`finalizeConcurrentChildren()`.

Если `spawn(B)` бросил, `supervisorA` уже существует и является единственным
supervisor процесса A.

### 4.5. Убрать дублирование root cleanup

`finalizeConcurrentChildren()` не должен повторно реализовывать правила
`closed/root/tempPath`. Для каждого resource root он вызывает
`cleanupChildProject(resource.root, resource.result, rmSync)`.

Точный return contract helper:

```js
{
  cleanupErrors: Array<{
    label: string,
    error: Error,
    path: string,
  }>,
  preservedPaths: string[],
  barrierPath: string | null,
}
```

Требования к полям:

- `cleanupErrors` содержит каждую ошибку удаления root или barrier; одна ошибка
  не заменяет предыдущую;
- `preservedPaths` содержит уникальные абсолютные пути всех roots, которые не
  были удалены из-за `closed !== true` либо delete failure;
- path, оставшийся после silent/no-op delete, также входит в
  `preservedPaths`;
- `barrierPath` содержит абсолютный путь сохранённого barrier либо `null`;
- если barrier сохранён, его путь не нужно дублировать в `preservedPaths`;
- helper всегда возвращает объект этой формы, включая полностью успешный
  результат: `{ cleanupErrors: [], preservedPaths: [], barrierPath: null }`.

Обработка результата:

```text
resource.result существует:
  cleanupChildProject мутирует/возвращает этот result;
  cleanupError добавляется в общий cleanupErrors;
  любой оставшийся tempPath добавляется в preservedPaths ровно один раз.

resource.result отсутствует и child отсутствует:
  cleanupChildProject(root, null, rmSync);
  success означает root удалён;
  failure добавляется в cleanupErrors с absolute path;
  оставшийся path добавляется в preservedPaths.

child существует, но result отсутствует:
  сначала дождаться уже существующего supervisor;
  новый supervisor не создавать;
  затем вызвать cleanupChildProject с final result.
```

Barrier не является child root, поэтому для него оставить небольшой отдельный
delete block. Он также:

- не бросает до обработки остальных ресурсов;
- проверяет, исчез ли path после `rmSync`;
- при failure сохраняет error и absolute barrier path.

Caller не должен повторно вычислять сохранённые roots через обход resources.
Для diagnostics и решения о failure использовать возвращённый
`preservedPaths`. Это гарантирует один источник информации о фактически
оставшихся каталогах.

Barrier удаляется, когда закрыты все **фактически созданные** children:

- children не созданы — удалить;
- создан только A и A closed — удалить;
- созданы A/B и оба closed — удалить;
- любой созданный child unclosed — сохранить.

Caller считает concurrent lifecycle неуспешным при любом из условий:

- primary error;
- отсутствующий ожидаемый result;
- spawn error;
- `closed !== true`;
- `code !== 0`;
- kill error;
- cleanup error;
- сохранённый root/barrier path.

### 4.6. Защитить каждый owned-dir cleanup attempt

В трёх restore/reuse inline scripts заменить простой вызов helper в цикле на:

```js
for (const dir of createdDirs) {
  try {
    const cleanup = helper.cleanupTestDataDir(dir);
    if (cleanup.cleaned !== true) {
      cleanupFailures.push({ dir, cleanup });
    }
  } catch (error) {
    cleanupFailures.push({ dir, thrown: error });
  }
}
```

После цикла diagnostics содержит:

- absolute dir;
- `cleaned`;
- `reason`;
- returned `error.stack/message`;
- thrown `error.stack/message`;
- primary error.

Только после обработки всех dirs установить `process.exitCode = 1`.

Запрещено:

- `process.exit()` до cleanup;
- raw `rmSync` как fallback для owned dir;
- прекращать цикл после первой ошибки;
- удалять чужой `customDir`.

Safe override script продолжает закрывать DB в `finally` и использует `throw`,
а не `process.exit()` внутри resource-owning блока.

### 4.7. Безопасные negative tests на Windows

Каждый child, который проверяет missing/relative/invalid override, должен быть
безопасен даже при поломке проверяемого guard.

Для каждого такого test:

- создать отдельный `fakeRoot` через `mkdtempSync`;
- установить child environment:

```text
APPDATA=fakeRoot
HOME=fakeRoot
USERPROFILE=fakeRoot
```

- для relative override создать отдельный `fakeCwd` под `%TEMP%` и передать его
  в `runNodeChild({ cwd: fakeCwd })`;
- fake paths обернуть в parent `try/finally`;
- удалять path только после `result.closed === true`;
- при unclosed result сохранить path и включить его в diagnostics;
- не использовать реальный `%APPDATA%\MultiManager` и checkout как fallback для
  отрицательного сценария.

Это Windows safety requirement; macOS/Linux-specific assertions не добавлять.

### 4.8. `runChildVitest()` — только точечное исправление

Текущую структуру с `AggregateError` сохранить. Не писать новую subsystem.

Проверить и исправить только:

- delete failure закрытого child получает `cleanupError + tempPath` через
  исправленный `cleanupChildProject()`;
- preparation + cleanup failure показывает обе ошибки и path;
- unclosed child возвращает result с path;
- code `0` + cleanup failure бросает ошибку с formatter;
- non-zero code + cleanup failure возвращает result, чтобы caller formatter
  показал child и cleanup failure вместе;
- final return/throw выполняется после cleanup block.

## 5. Ограничение test infrastructure

Не строить mini-framework на 300–500 строк.

Разрешено добавить в `tests/unit/test-data-isolation.test.js`:

- максимум 3 новых test-only helpers;
- суммарно не более 150 строк helper-кода;
- локальные injected arguments `spawnFn`, `rmSync`, `writeFileSync`;
- `vi.fn()` для проверки порядка и количества вызовов;
- локальный `vi.spyOn()` с обязательным restore в `finally`/`afterEach`.

Не разрешено:

- новые production abstractions;
- новые файлы только ради fault injection;
- новые зависимости;
- глобальный `vi.mock('child_process')`, влияющий на real watchdog tests;
- class hierarchy или собственный test runner;
- копирование supervisor state machine в mock helper.

Предпочтительная минимальная схема:

1. Переиспользовать существующие `cleanupChildProject()` и
   `finalizeConcurrentChildren()`.
2. Для порядка `spawn A -> supervise A -> spawn B` использовать локальные
   `vi.fn()`/event log.
3. Для filesystem failures передавать локальный `rmSync`/`writeFileSync`.
4. Для unclosed process использовать fake `EventEmitter`, а не реальный
   неубиваемый process.

## 6. Fault-injection regressions

### Уже существуют — сохранить

- [x] Kill callback не завершается.
- [x] `exit -> delayed close`.
- [x] Реальный watchdog закрывает процесс.
- [x] Unclosed result сохраняет child project.
- [x] Closed peer root удаляется, unclosed peer root сохраняется.
- [x] Ошибка удаления одного concurrent root не блокирует остальные.
- [x] `runChildVitest` preparation + cleanup failure.

### Нужно добавить или усилить

#### Cleanup project

- [ ] Closed result + thrown delete сохраняет error и path.
- [ ] Closed result + silent/no-op delete сохраняет error и path.
- [ ] Null result + delete failure возвращает error и path.
- [ ] Unclosed result вообще не вызывает delete.

#### External CWD

- [ ] Preparation failure до child удаляет root.
- [ ] Unclosed result выдаёт свежий formatter с сохранённым path.
- [ ] Primary failure + cleanup failure показывает обе причины и path.
- [ ] Closed non-zero result удаляет root и показывает child diagnostics.

#### Concurrent orchestration

- [ ] Preparation failure после создания barrier, но до первого spawn: все
  созданные paths удалены.
- [ ] `spawn(A)` throws: children отсутствуют, roots/barrier удалены.
- [ ] `spawn(B)` throws после успешного A:
  - event log показывает `spawnA -> superviseA -> spawnB`;
  - supervisor A создан ровно один раз;
  - A получает final close result;
  - root A удалён после close;
  - root B удалён как root без child;
  - barrier удалён;
  - spawn B error сохранена.
- [ ] A closed/B unclosed: A root удалён, B root/barrier сохранены и показаны.
- [ ] Barrier delete throws: roots уже обработаны, barrier error/path показаны.
- [ ] Closed child с non-zero code считается failure после успешного cleanup.

#### Owned cleanup

- [ ] Cleanup первого dir бросает, cleanup второго всё равно вызывается.
- [ ] Returned `{ cleaned: false }` не блокирует следующие dirs.
- [ ] Diagnostics содержит все paths и обе разновидности failure.

#### Supervisor completeness

- [ ] Late kill result после settled не меняет result.
- [ ] Late `error` после `close` не бросает и не меняет result.

Каждый test с synthetic root обязан удалить его настоящим `fs.rmSync` в
test-level `finally`. Fake unclosed test не должен оставлять настоящий процесс.

## 7. Явное действие для native build artifacts

В `b2bba30` `binding.sln` уже отсутствует в diff. Это нужно проверить до и после
работы.

Перед реализацией:

```text
git status --short
git diff -- src/os-input/native-hooks/build/binding.sln
```

После реализации повторить те же команды.

Если `binding.sln`, `config.gypi`, `.vcxproj`, `.filters` или другой generated
native файл появился из-за локального инструмента:

- не включать его в implementation commit;
- вернуть только случайное generated изменение к содержимому `HEAD`;
- не запускать native rebuild ради этой задачи;
- показать в отчёте, что native paths отсутствуют в финальном diff.

Не изменять содержимое native solution вручную.

## 8. Порядок реализации

Выполнять строго по порядку:

1. Зафиксировать начальный `git status` и отсутствие native diff.
2. Исправить `cleanupChildProject()`.
3. Добавить unit cases матрицы cleanup.
4. Перевести `finalizeConcurrentChildren()` на вызов
   `cleanupChildProject()` для roots.
5. Перенести barrier и concurrent preparation внутрь внешнего `try`.
6. Исправить External CWD: решение об ошибке только после cleanup.
7. Обернуть owned cleanup attempts в отдельные `try/catch`.
8. Изолировать Windows negative tests через fake env/temp cwd.
9. Добавить только недостающие fault-injection cases из раздела 6.
10. Запустить targeted tests по каждой группе.
11. Запустить весь `test-data-isolation.test.js`.
12. Запустить связанные tests.
13. Запустить полный suite/scripts/lint.
14. Выполнить ручную проверку dev-данных.
15. Проверить финальный diff и подготовить полный отчёт.

Не писать «готово», пока не выполнены все unchecked пункты статуса и все
команды проверки.

## 9. Команды проверки на Windows

Из корня repository в PowerShell:

```text
npx vitest run tests/unit/test-data-isolation.test.js -t "cleanup"
npx vitest run tests/unit/test-data-isolation.test.js -t "supervisor"
npx vitest run tests/unit/test-data-isolation.test.js -t "watchdog"
npx vitest run tests/unit/test-data-isolation.test.js -t "concurrent"
npx vitest run tests/unit/test-data-isolation.test.js -t "CWD"
npx vitest run tests/unit/test-data-isolation.test.js
npx vitest run tests/unit/data-dir.test.js tests/unit/app-data-dir.test.js tests/unit/core-manager.test.js
npx vitest run tests/unit/logger.test.js tests/unit/extensions.test.js tests/unit/internal-profiles.test.js
npm test
npm run test:api
npm run test:all
npm run lint
git diff --check
git status --short
git diff -- src/os-input/native-hooks/build/binding.sln
```

`npm run lint` проверяет только `src/`. Поэтому дополнительно вручную проверить
test file на unused imports/variables и повторяющиеся unreachable branches.

## 10. Ручная проверка данных разработчика

Перед запуском записать:

- количество и имена профилей;
- proxy bindings;
- кошельки;
- fingerprints;
- extensions;
- путь `stAuto`;
- важные настройки профилей;
- при возможности mtime/checksum dev `app.db`.

Затем:

1. Закрыть MultiManager.
2. Выполнить `npm test`.
3. Открыть приложение и сравнить данные.
4. Повторить после `npm run test:api`.
5. Повторить после `npm run test:all`.
6. Запустить targeted Vitest command из другой Windows working directory.
7. Проверить, что test dirs находятся под `%TEMP%\mm-test-*`.
8. Проверить, что `%APPDATA%\MultiManager` не использовался тестами.
9. Проверить отсутствие оставшихся Node/Vitest workers этого suite.

Любое изменение dev DB или профилей означает, что задача не выполнена.

## 11. Обязательный отчёт разработчика

Отчёт должен содержать:

1. Список изменённых implementation-файлов.
2. Для каждого unchecked пункта из раздела 2 — что конкретно сделано.
3. Подтверждение каждого из 11 инвариантов раздела 3.
4. Список добавленных/изменённых regressions.
5. Размер добавленной test infrastructure:
   - число новых helpers;
   - суммарное количество строк helper-кода;
   - подтверждение отсутствия новых зависимостей.
6. Для каждой команды раздела 9:
   - exit code;
   - passed/failed;
   - duration;
   - первая полная ошибка, если команда не прошла.
7. Вывод `git status --short`.
8. Вывод `git diff --check`.
9. Подтверждение отсутствия native/generated файлов.
10. Результат ручной проверки данных раздела 10.
11. Список сохранённых реальных temp paths, если был
    `timed_out_unclosed`. Synthetic paths должны быть очищены самим test.

## 12. Финальные критерии приёмки

### Реализация

- [ ] Из implementation-файлов изменён только
  `tests/unit/test-data-isolation.test.js`.
- [ ] `cleanupChildProject()` является единственным источником правил удаления
  child roots.
- [ ] `finalizeConcurrentChildren()` вызывает `cleanupChildProject()` и не
  дублирует его state matrix.
- [ ] Любой delete failure сохраняет error и absolute path.
- [ ] Silent/no-op delete обнаруживается.
- [ ] External CWD формирует error только после cleanup.
- [ ] Старый primary error не скрывает новый temp path.
- [ ] Barrier создан внутри защищённого `try`.
- [ ] Каждый owned dir получает cleanup attempt даже после thrown failure.
- [ ] Negative tests используют fake Windows env/temp cwd.
- [ ] Test-only infrastructure укладывается в лимит раздела 5.

### Supervisor

- [ ] Один child — один supervisor.
- [ ] `close` — единственный источник `closed: true`.
- [ ] Kill callback bounded.
- [ ] `timed_out_unclosed` конечен и диагностируем.
- [ ] Result не мутируется после settled.
- [ ] Реальный watchdog не оставляет процесс.

### Cleanup

- [ ] Root без child удаляется.
- [ ] Root closed child удаляется.
- [ ] Root unclosed child сохраняется и показывается.
- [ ] Barrier удаляется после закрытия всех фактически созданных children.
- [ ] Barrier сохраняется при unclosed child.
- [ ] Ошибка cleanup одного ресурса не блокирует остальные.
- [ ] Primary/spawn/kill/cleanup failures видны одновременно.

### Проверки

- [ ] Все новые fault-injection regressions проходят.
- [ ] Весь `test-data-isolation.test.js` проходит.
- [ ] Связанные unit tests проходят.
- [ ] `npm test` проходит.
- [ ] `npm run test:api` проходит.
- [ ] `npm run test:all` проходит.
- [ ] `npm run lint` проходит.
- [ ] `git diff --check` проходит.
- [ ] Native build artifacts отсутствуют в diff.
- [ ] После suite нет оставшихся test workers.
- [ ] Dev profiles/proxies/wallets/extensions/stAuto не изменились.

Если хотя бы один unchecked пункт не реализован или не подтверждён, разработчик
возвращает точный blocker и не сообщает о завершении задачи.
