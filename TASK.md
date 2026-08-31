# TASK — Завершить Windows test-data isolation после `439c4b1`

## 1. Цель

На Windows любой штатный test entry point MultiManager должен:

1. Работать только с временными test data directories.
2. Никогда не открывать и не изменять dev `%APPDATA%\MultiManager\app.db`.
3. Не менять профили, proxy bindings, имена, кошельки, fingerprints,
   extensions, путь `stAuto` и другие пользовательские настройки.
4. Завершать все созданные Node/Vitest process trees.
5. Удалять временные resources только после подтверждённого `close` child.
6. При невозможности подтвердить `close` сохранять resources и показывать все
   абсолютные пути в diagnostics.
7. Показывать primary, spawn, kill и cleanup errors вместе, не маскируя одну
   другой.

Текущая база реализации:

```text
439c4b1 test: close Windows test-data isolation gaps
```

Рабочая платформа этой задачи — только Windows. Не добавлять macOS/Linux tests,
CI branches или platform-specific ожидания. Существующий production-код других
платформ не менять.

## 2. Разрешённый scope

Разработчик меняет только:

```text
tests/unit/test-data-isolation.test.js
```

Не менять:

- `TASK.md`;
- `README.md`;
- `CHANGELOG.md`;
- `package.json` и lockfile;
- `vitest.config.js`;
- `tests/helpers/test-data-dir.js`;
- `tests/setup/test-data-isolation.setup.js`;
- любой production file в `src/`;
- native build files;
- DB schema и business logic.

Новые зависимости не добавлять. Native addon и приложение не пересобирать.
Итоговая реализация test-only и уходит только в Git.

`TASK.md` изменён архитектором до начала разработки. Разработчик не редактирует
и не форматирует его.

## 3. Статус выполнения

`[x]` — уже реализовано в `439c4b1`; сохранить и подтвердить regression tests.
`[ ]` — обязательная работа этой итерации.

### Реализовано и принято статическим review

- [x] Test entry points используют Vitest.
- [x] Ранний bootstrap назначает уникальный `MULTIMANAGER_DATA_DIR` под `%TEMP%`.
- [x] Test guard запрещает production fallback и небезопасные overrides.
- [x] DB guard проверяет SQLite path до открытия.
- [x] Test directory имеет process-local ownership.
- [x] Inherited/foreign `mm-test-*` не переиспользуется и не удаляется.
- [x] Per-file `afterAll` закрывает DB, но не удаляет worker directory.
- [x] Process-level cleanup удаляет worker-owned directory.
- [x] Один child получает один supervisor.
- [x] Supervisor назначается сразу после `spawn()`.
- [x] Только `close` устанавливает `closed: true`.
- [x] `exitCode`, `signalCode` и callback kill не подменяют `close`.
- [x] Kill callback имеет deadline `4_000` мс.
- [x] Teardown deadline равен `5_000` мс.
- [x] Node/Vitest outer timeout budgets равны `15_000/20_000` мс.
- [x] Поздний kill callback не мутирует settled result в текущей реализации.
- [x] Fake regression проверяет отсутствующий kill callback.
- [x] Fake regression проверяет `exit -> close`.
- [x] Real watchdog regression закрывает долгоживущий Node child.
- [x] `cleanupChildProject()` сохраняет `cleanupError + tempPath` при thrown
  delete.
- [x] `cleanupChildProject()` обнаруживает silent/no-op delete через
  `fs.existsSync`.
- [x] `cleanupChildProject()` не вызывает delete для `closed === false`.
- [x] `finalizeConcurrentChildren()` вызывает `cleanupChildProject()` для roots.
- [x] `finalizeConcurrentChildren()` возвращает
  `{ cleanupErrors, preservedPaths, barrierPath }`.
- [x] Concurrent barrier создаётся внутри внешнего `try`.
- [x] Concurrent A получает supervisor до `spawn(B)`.
- [x] Owned-dir cleanup в inline scripts имеет individual `try/catch`.
- [x] Missing/relative override tests используют fake Windows env/temp cwd.
- [x] External CWD строит основную lifecycle error после cleanup.
- [x] `binding.sln` и другие native artifacts отсутствуют в `439c4b1`.

### Осталось выполнить

- [ ] Убрать безусловный raw cleanup всех parent resources, связанных с child.
- [ ] Не удалять ни один такой resource при `closed !== true`.
- [ ] Выводить все сохранённые paths, включая несколько paths одного child.
- [ ] Переиспользовать единый conditional-cleanup helper во всех перечисленных
  tests.
- [ ] Добавить missing supervisor regressions: late kill и late error.
- [ ] Добавить External CWD branch regressions.
- [ ] Добавить `runChildVitest()` branch regressions.
- [ ] Добавить настоящие concurrent orchestration fault injections.
- [ ] Добавить owned cleanup fault regressions.
- [ ] Исправить test preparation+cleanup error: один вызов — одна AggregateError
  со всеми причинами.
- [ ] Выполнить targeted/full tests и ручную проверку dev-данных.

## 4. Главный оставшийся дефект: безусловное удаление resources

### 4.1. Почему текущий код неправильный

`runNodeChild()` и `runChildVitest()` могут вернуть:

```text
closed: false
state: timed_out_unclosed
```

Это означает, что process tree мог остаться жив. Тем не менее ряд tests делает
в `finally` безусловный `fs.rmSync(...)`. На Windows это может:

- удалить каталог под живым child;
- скрыть файлы, нужные для диагностики;
- получить `EPERM/EBUSY` из-за открытого handle;
- заменить исходную child error ошибкой cleanup;
- оставить часть ресурсов удалённой, а часть — нет;
- нарушить инвариант «delete только после close».

### 4.2. Полный список tests/resources для исправления

Аудит обязателен для всех перечисленных сценариев:

1. Sentinel DB regression:
   - `fakeEnvRoot`;
   - sentinel SQLite files внутри root.
2. Early DB guard:
   - `fakeEnvRoot`.
3. Logger guard:
   - `fakeEnvRoot`.
4. Extensions guard:
   - `fakeEnvRoot`.
5. Missing override guard:
   - `fakeEnvRoot`.
6. Relative override guard:
   - `fakeEnvRoot`;
   - `fakeCwd`.
7. Production-fallback collision guard:
   - `fakeEnvRoot`.
8. Safe absolute override:
   - `safe` data directory, фактически используемый child DB.
9. Production fallback regression:
   - `tmp` fake environment root.
10. Ownership/inherited-dir regression:
    - `parentMarker`;
    - parent worker directory не удалять этим test.
11. External CWD:
    - уже использует conditional cleanup; сохранить и покрыть regressions.
12. Concurrent A/B:
    - уже использует `finalizeConcurrentChildren()`; сохранить и покрыть
      orchestration regressions.

Дополнительно выполнить поиск всех `mkdtempSync`, `runNodeChild`,
`runChildVitest` и `finally { fs.rmSync(...) }`. Если parent path передан child
через `cwd`, env, config, test code или inheritance, он подчиняется тем же
правилам, даже если отсутствует в списке выше.

### 4.3. Запрещённый шаблон

```js
const result = await runNodeChild(...);
expect(result.status).toBe(0);
// ...
finally {
  fs.rmSync(fakeRoot, { recursive: true, force: true });
}
```

Проблемы:

- result недоступен в `finally`, если объявлен внутри `try`;
- assertion бросает до безопасного cleanup decision;
- root удаляется независимо от `closed`;
- cleanup error маскирует assertion;
- preserved path не попадает в diagnostics.

## 5. Минимальные общие test-only helpers

Не создавать mini-framework. Разрешено добавить максимум 4 test-only helpers,
суммарно не более 140 строк нового helper-кода. Новые файлы и зависимости
запрещены.

### 5.1. `cleanupTrackedPaths(entries, rmSync = fs.rmSync)`

Добавить тонкий helper, который является единственным способом cleanup
parent paths, связанных с child.

Вход:

```js
entries = [
  {
    label: 'missing-env-root',
    path: fakeEnvRoot,
    result: childResult,
  },
  // ...
];
```

`result` может быть:

- normal child result;
- `null/undefined`, если child не был создан;
- один и тот же child result у нескольких paths.

Helper для каждой entry:

1. Пропускает отсутствующий path.
2. Создаёт отдельное cleanup-state для конкретного path:

```js
const pathResult = entry.result
  ? { closed: entry.result.closed }
  : null;
```

3. Вызывает существующий:

```js
cleanupChildProject(entry.path, pathResult, rmSync)
```

4. Никогда не реализует правила `closed/delete/tempPath` самостоятельно.
5. Собирает каждую cleanup error с `label` и absolute path.
6. Собирает каждый сохранённый path без дубликатов.
7. Продолжает обработку после любой ошибки.

Return contract:

```js
{
  cleanupErrors: Array<{
    label: string,
    error: Error,
    path: string,
  }>,
  preservedPaths: string[],
}
```

Успех:

```js
{ cleanupErrors: [], preservedPaths: [] }
```

Если несколько paths используют один result, нельзя мутировать
`result.tempPath` по очереди и терять предыдущие значения. Полный список хранит
`preservedPaths`. В основной result допустимо записать первый path для
совместимости formatter, но diagnostics обязана вывести весь массив.

### 5.2. `finalizeChildLifecycle(options)`

Добавить тонкий post-processing helper, который используют sentinel, guards,
safe override, production fallback, ownership marker и External CWD.

Вход:

```js
{
  context,
  result,
  primaryError,
  paths: [{ label, path }],
  rmSync,
}
```

Алгоритм:

1. Добавить `result` к каждой path entry.
2. Вызвать `cleanupTrackedPaths()`.
3. Определить failure, если:
   - есть `primaryError`;
   - result отсутствует, хотя child должен был быть запущен;
   - `spawnError` существует;
   - `closed !== true`;
   - `code !== 0`;
   - `killError` существует;
   - cleanup errors не пусты;
   - preserved paths не пусты.
4. После cleanup создать message через существующий
   `formatChildFailure(result, context)`.
5. Добавить primary stack, все cleanup errors и все preserved paths.
6. Создать `AggregateError` только после завершения cleanup.
7. Вернуть structured object, а не бросать из `finally`:

```js
{
  cleanupErrors,
  preservedPaths,
  error: AggregateError | null,
}
```

Это тонкая обёртка над `cleanupTrackedPaths`, `formatChildFailure` и
`AggregateError`, не более 35 строк. Не копировать поля result вручную и не
создавать новый class/error framework.

### 5.3. `startConcurrentChildren(resources, spawnFn, superviseFn)`

Нужен для проверки реального порядка orchestration без глобального mock.

Алгоритм строго последовательный:

```js
resources[0].child = spawnFn(/* A */);
resources[0].supervisor = superviseFn(resources[0].child, /* options A */);

resources[1].child = spawnFn(/* B */);
resources[1].supervisor = superviseFn(resources[1].child, /* options B */);
```

Если `spawn(B)` бросает:

- resource A уже содержит child и supervisor;
- resource B не содержит child/supervisor;
- ошибка уходит caller;
- caller передаёт обе resources в `finalizeConcurrentChildren()`.

Helper не ждёт results, не выполняет cleanup и не копирует supervisor logic.
Максимум 25 строк.

### 5.4. `cleanupOwnedDirs(dirs, cleanupFn)`

Чистый helper для inline scripts и unit fault tests.

```js
function cleanupOwnedDirs(dirs, cleanupFn) {
  const failures = [];
  for (const dir of dirs) {
    try {
      const cleanup = cleanupFn(dir);
      if (cleanup.cleaned !== true) failures.push({ dir, cleanup });
    } catch (error) {
      failures.push({ dir, thrown: error });
    }
  }
  return failures;
}
```

Функция должна быть side-effect-free кроме вызовов injected `cleanupFn`. Чтобы
использовать тот же код внутри generated child script, допустимо вставить
`${cleanupOwnedDirs.toString()}` в script. Не дублировать цикл вручную в трёх
scripts.

## 6. Единый шаблон каждого child-backed test

Каждый test из раздела 4.2 привести к следующей структуре:

```text
declare resources/result/primaryError before try

try:
  create roots/files
  result = await runNodeChild/runChildVitest

  only when result.closed === true and result.code === 0:
    perform domain assertions that read those resources
catch error:
  primaryError = error
finally:
  lifecycle = finalizeChildLifecycle({
    context,
    result,
    primaryError,
    paths,
  })

after finally:
  if lifecycle.error:
    throw lifecycle.error

  perform remaining success assertions that do not require live resources
```

Требования:

- `result` объявлен до `try`.
- `primaryError` объявлен до `try`.
- Никакой `expect(result.status).toBe(0)` не бросает до cleanup.
- При unclosed child domain assertions не выполняются.
- Cleanup decision принимает общий helper.
- `finally` не бросает.
- Итоговая error создаётся после cleanup.
- Все paths из одного test передаются одновременно.

### Sentinel DB

Особый порядок:

1. Создать sentinel DB и закрыть initial handle в `finally`.
2. Запустить child.
3. Только при child success/close открыть readback DB.
4. Закрыть readback DB в `finally`.
5. Выполнить sentinel assertions.
6. В outer `finally` вызвать `finalizeChildLifecycle()` для `fakeEnvRoot`.
7. При unclosed child sentinel root сохранить, а не удалять.

### Safe override

`safe` является реальным `MULTIMANAGER_DATA_DIR` child. При `closed !== true`
удалять его категорически запрещено. Path должен быть первым в diagnostics.

### Relative override

Одному child принадлежат два parent resources:

- `fakeEnvRoot`;
- `fakeCwd`.

Оба передать одним вызовом `finalizeChildLifecycle()`. При unclosed result
`preservedPaths` обязан содержать оба абсолютных пути.

### Ownership marker

Hoist child result за пределы `try`. `parentMarker` удалять только если child
подтвердил `close`. Parent worker directory не удалять этим test никогда.

## 7. `runNodeChild()` и `runChildVitest()` injection contract

Чтобы безопасно покрыть все ветки:

### `runNodeChild()`

Уже принимает `spawnFn`. Дополнительно передать в `waitForChild()`:

```js
killFn: options.killFn
```

Не менять default production-test behavior: без option используется настоящий
`tree-kill`.

### `runChildVitest()`

Передавать в `runNodeChild()`:

- `spawnFn`;
- `killFn`;
- `timeoutMs`;
- `teardownTimeoutMs`.

Это необходимо только для локальных fault injections. Новых production API нет.

### Fake child factory в tests

Допустимо создать локальную функцию в самом regression test, но не новый общий
framework. Fake child:

- наследует `EventEmitter`;
- имеет numeric fake PID;
- имеет `stdout/stderr` через `PassThrough`;
- не вызывает реальные process APIs;
- явно emit-ит `close` либо намеренно не emit-ит его;
- synthetic PID никогда не передаётся реальному `tree-kill`, если тест не
  inject-ит безопасный `killFn`.

## 8. Обязательные missing regressions

### 8.1. Supervisor

#### Late kill result after settled

1. Создать fake child без `close`.
2. Передать controllable `killFn`, promise которого сохраняет resolver.
3. Дождаться `timed_out_unclosed` по teardown deadline.
4. Сохранить snapshot result.
5. Поздно resolve/reject kill promise.
6. Дождаться microtask tick.
7. Проверить глубокое равенство result snapshot: поля не изменились.
8. Проверить отсутствие второго resolve.

#### Late error after close

1. Создать fake child.
2. Запустить supervisor.
3. Emit `close(0, null)`.
4. Дождаться result.
5. Emit `error` после close.
6. Проверить, что emit не бросил unhandled exception.
7. Проверить, что result не изменился.

### 8.2. `cleanupChildProject()`

Существующие четыре новых tests сохранить. Добавить/подтвердить:

- null result + normal delete success;
- formatter одного result одновременно показывает cleanup error и path;
- synthetic leftovers всегда удаляются настоящим `fs.rmSync` в test `finally`.

### 8.3. External CWD через точный общий workflow

Fault tests должны вызывать тот же `finalizeChildLifecycle()`, который использует
реальный External CWD test.

Cases:

1. Preparation failure, result отсутствует:
   - root удалён;
   - primary error в AggregateError.
2. Result `closed: false`, code `null`:
   - root не удалён;
   - preserved path присутствует;
   - formatter показывает `closed=false`.
3. Result `closed: true`, code `1`, stdout/stderr заполнены:
   - root удалён;
   - AggregateError содержит code/stdout/stderr.
4. Result `closed: true`, code `0`, primary error + injected delete failure:
   - root остаётся;
   - одна AggregateError содержит primary error, cleanup error и path.
5. Full success:
   - root удалён;
   - error равен `null`.

### 8.4. `runChildVitest()` branch matrix

Каждый case использует отдельный synthetic temp project и test-level final
cleanup.

1. Preparation error + cleanup error:
   - вызвать `runChildVitest()` ровно один раз;
   - перехватить одну AggregateError;
   - в этом же error проверить preparation message;
   - cleanup message;
   - absolute path;
   - `errors` содержит обе причины.
2. Fake child close code `0` + injected delete failure:
   - `runChildVitest()` бросает;
   - message содержит cleanup error/path.
3. Fake child close code `1` + injected delete failure:
   - возвращён result с code `1`;
   - result содержит cleanup error/path;
   - caller formatter содержит child и cleanup diagnostics.
4. Fake unclosed child:
   - короткие internal timeouts;
   - injected kill не трогает OS;
   - temp project сохранён;
   - result содержит `closed=false`, `tempPath`.
5. Success + normal delete:
   - result code `0`, closed true;
   - temp project отсутствует.

### 8.5. Concurrent orchestration

Использовать реальные общие helpers `startConcurrentChildren()` и
`finalizeConcurrentChildren()`, а не напрямую вызывать finalize с заранее
готовыми objects во всех cases.

#### Preparation failure after barrier

1. Создать barrier и roots внутри test `try`.
2. Inject `writeFileSync` failure до первого spawn.
3. Сохранить primary error.
4. В `finally` вызвать finalize с resources без children.
5. Проверить удаление всех roots/barrier.
6. Проверить наличие primary error.

#### `spawn(A)` throws

1. Inject `spawnFn`, бросающий на первом вызове.
2. Проверить отсутствие supervisor A/B.
3. Finalize удаляет roots/barrier.
4. Error содержит spawn A failure.

#### `spawn(B)` throws after A supervision

1. Вести event log.
2. Первый `spawnFn` возвращает fake A.
3. `superviseFn(A)` записывает событие и возвращает final closed result.
4. Второй `spawnFn` бросает.
5. Ожидаемый log:

```text
spawn:A
supervise:A
spawn:B
```

6. Supervisor A создан ровно один раз.
7. B supervisor не создан.
8. Finalize дожидается supervisor A.
9. Root A удалён после close result.
10. Root B удалён как root без child.
11. Barrier удалён, потому что все фактически созданные children closed.
12. Primary error содержит spawn B failure.

#### A closed / B unclosed

- root A удалён;
- root B сохранён;
- barrier сохранён;
- `preservedPaths` содержит root B;
- diagnostics содержит root B и barrier.

#### Barrier delete failure

- A/B closed;
- roots A/B обработаны до barrier;
- injected barrier delete бросает или является no-op;
- `cleanupErrors` содержит barrier failure;
- `barrierPath` заполнен.

#### Closed non-zero child

- root удалён после confirmed close;
- lifecycle всё равно failure из-за `code !== 0`;
- diagnostics содержит code/stdout/stderr.

### 8.6. Owned cleanup

Unit-test общий `cleanupOwnedDirs()`:

1. Первый cleanupFn бросает.
2. Второй возвращает `{ cleaned: true }`.
3. Третий возвращает `{ cleaned: false, reason: 'injected' }`.
4. Проверить, что вызваны все три.
5. Failures содержат thrown error первого и returned failure третьего.
6. Paths всех failures присутствуют.

Отдельно убедиться, что все три inline scripts используют этот helper/source, а
не собственные циклы.

## 9. Исправить существующий AggregateError regression

Текущий test `runChildVitest показывает preparation и cleanup failure вместе`
вызывает `runChildVitest()` дважды: один раз проверяет message, второй — path.
Это не доказывает, что одна ошибка содержит обе причины.

Заменить на один вызов:

```js
let caught;
try {
  await runChildVitest(/* one injected failing call */);
} catch (error) {
  caught = error;
}

expect(caught).toBeInstanceOf(AggregateError);
expect(caught.message).toContain('preparation failed');
expect(caught.message).toContain('cleanup failed');
expect(caught.message).toContain(path.resolve(tempProject));
expect(caught.errors).toHaveLength(2);
expect(caught.errors[0].message).toContain('preparation failed');
expect(caught.errors[1].message).toContain('cleanup failed');
```

Synthetic directory удалить в outer test `finally`.

## 10. Ограничения test infrastructure

- Максимум 4 новых общих test-only helpers из раздела 5.
- Суммарно не более 140 строк helper-кода.
- Новые helpers остаются в `tests/unit/test-data-isolation.test.js`.
- Разрешены `vi.fn()` и локальные injected functions.
- Разрешён локальный `vi.spyOn()` только с restore в `finally/afterEach`.
- Запрещён глобальный `vi.mock('child_process')`: он может подменить real
  watchdog regression.
- Запрещены новые classes, files, dependencies и собственный runner.
- Нельзя копировать `waitForChild()` state machine в fake infrastructure.
- Fault tests не создают реальный неубиваемый process.

## 11. Порядок реализации

Выполнять строго последовательно:

1. Сохранить начальный `git status --short`.
2. Проверить отсутствие native diff.
3. Добавить `cleanupTrackedPaths()` и unit-test его matrix.
4. Добавить `finalizeChildLifecycle()` и unit-test его matrix.
5. Перевести все tests из раздела 4.2 на единый lifecycle template.
6. Добавить `startConcurrentChildren()` и использовать его в real concurrent
   test.
7. Добавить `cleanupOwnedDirs()` и использовать его в трёх inline scripts.
8. Передать `killFn` через `runNodeChild()` и `runChildVitest()`.
9. Исправить AggregateError regression на один вызов.
10. Добавить supervisor late-event regressions.
11. Добавить External CWD regressions.
12. Добавить `runChildVitest()` branch matrix.
13. Добавить concurrent orchestration fault matrix.
14. Добавить owned cleanup fault test.
15. Запустить targeted tests каждой группы.
16. Запустить весь isolation file.
17. Запустить связанные и полные suites.
18. Выполнить ручную проверку dev-данных.
19. Проверить финальный diff и подготовить отчёт.

Не переходить к заявлению «готово», если любой пункт не выполнен.

## 12. Автоматические проверки на Windows

Запускать из корня repository в PowerShell:

```text
npx vitest run tests/unit/test-data-isolation.test.js -t "cleanup"
npx vitest run tests/unit/test-data-isolation.test.js -t "supervisor"
npx vitest run tests/unit/test-data-isolation.test.js -t "watchdog"
npx vitest run tests/unit/test-data-isolation.test.js -t "External CWD"
npx vitest run tests/unit/test-data-isolation.test.js -t "runChildVitest"
npx vitest run tests/unit/test-data-isolation.test.js -t "concurrent"
npx vitest run tests/unit/test-data-isolation.test.js -t "owned"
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

`npm run lint` проверяет только `src/`, поэтому test file дополнительно проверить
на unused imports, variables и недостижимые branches.

## 13. Ручная проверка dev-данных

Перед tests записать:

- количество и имена профилей;
- настройки профилей;
- proxy bindings;
- кошельки;
- fingerprints;
- extensions;
- путь `stAuto`;
- при возможности checksum/mtime dev `app.db`.

Затем:

1. Закрыть MultiManager.
2. Выполнить `npm test`.
3. Открыть приложение и сравнить данные.
4. Повторить после `npm run test:api`.
5. Повторить после `npm run test:all`.
6. Запустить targeted Vitest command из другой Windows working directory.
7. Убедиться, что test dirs находятся под `%TEMP%\mm-test-*`.
8. Убедиться, что tests не использовали `%APPDATA%\MultiManager`.
9. Проверить отсутствие оставшихся Node/Vitest workers suite.

Любое изменение dev DB или пользовательских настроек означает failure задачи.

## 14. Native/generated files

До и после работы выполнить:

```text
git diff -- src/os-input/native-hooks/build/binding.sln
git status --short
```

Если появились `binding.sln`, `config.gypi`, `.vcxproj`, `.filters` или другие
native/generated files:

- не включать их в implementation commit;
- вернуть только случайные generated изменения к `HEAD`;
- не выполнять native rebuild;
- указать это в отчёте.

## 15. Обязательный отчёт разработчика

Отчёт должен содержать:

1. Список изменённых implementation files.
2. Для каждого `[ ]` из раздела 3 — точное описание реализации.
3. Список всех child-backed tests, переведённых с raw cleanup на общий helper.
4. Список добавленных helpers и количество строк каждого.
5. Список добавленных fault regressions по разделам 8.1–8.6.
6. Для каждой команды раздела 12:
   - exit code;
   - passed/failed;
   - duration;
   - первая полная ошибка при failure.
7. Вывод `git diff --check`.
8. Вывод `git status --short`.
9. Подтверждение отсутствия native/generated files.
10. Подтверждение отсутствия оставшихся child processes.
11. Результат ручной проверки dev-данных.
12. Список реальных preserved paths, если был `timed_out_unclosed`.

Synthetic fault-test paths должны быть удалены самим test и не включаются в
этот список.

## 16. Финальный чек-лист приёмки

### Parent resources

- [ ] Ни один child-backed root не удаляется raw `fs.rmSync` без проверки
  child result.
- [ ] Все tests из раздела 4.2 используют единый lifecycle template.
- [ ] Root без child удаляется.
- [ ] Root closed child удаляется.
- [ ] Root unclosed child сохраняется.
- [ ] Все paths одного unclosed child выводятся без потери.
- [ ] Delete failure сохраняет error и path.
- [ ] Silent/no-op delete распознаётся.
- [ ] Cleanup error не маскирует primary error.

### Supervisor

- [ ] Один child имеет один supervisor.
- [ ] `close` — единственный источник `closed: true`.
- [ ] Late kill не мутирует settled result.
- [ ] Late error после close безопасен.
- [ ] Real watchdog не оставляет process.
- [ ] `timed_out_unclosed` конечен и диагностируем.

### External CWD / Vitest project

- [ ] External CWD использует общий lifecycle helper.
- [ ] Все пять External CWD branches покрыты.
- [ ] Все пять `runChildVitest()` branches покрыты.
- [ ] Одна AggregateError одновременно содержит preparation, cleanup и path.

### Concurrent

- [ ] Barrier и roots создаются внутри защищённого `try`.
- [ ] Real test использует `startConcurrentChildren()`.
- [ ] Supervisor A создаётся до `spawn(B)`.
- [ ] `spawn(A)` failure покрыт.
- [ ] `spawn(B)` failure после A покрыт.
- [ ] Preparation failure после barrier покрыт.
- [ ] Barrier cleanup failure покрыт.
- [ ] Closed non-zero child покрыт.
- [ ] A closed/B unclosed покрыт.
- [ ] `finalizeConcurrentChildren()` возвращает все preserved paths.

### Owned dirs

- [ ] Все inline scripts используют общий `cleanupOwnedDirs()`.
- [ ] Thrown cleanup не блокирует следующие calls.
- [ ] Returned failure не блокирует следующие calls.
- [ ] Raw delete не маскирует ownership failure.
- [ ] Foreign parent dir не удаляется.

### Repository и данные

- [ ] Из implementation files изменён только
  `tests/unit/test-data-isolation.test.js`.
- [ ] Нет новых dependencies.
- [ ] Нет native/generated artifacts.
- [ ] `git diff --check` проходит.
- [ ] Targeted tests проходят.
- [ ] Весь isolation file проходит.
- [ ] Связанные tests проходят.
- [ ] `npm test` проходит.
- [ ] `npm run test:api` проходит.
- [ ] `npm run test:all` проходит.
- [ ] `npm run lint` проходит.
- [ ] После suite нет test workers.
- [ ] Dev profiles/proxies/wallets/extensions/stAuto не изменились.

Если хотя бы один чекбокс не подтверждён, разработчик не сообщает «готово», а
указывает точный blocker и незавершённую часть.
