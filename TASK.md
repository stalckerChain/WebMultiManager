# TASK — окончательно завершить Windows test-data isolation после `0dde1d6`

## Статус выполнения

**Завершено и принято 1 сентября 2026 года.** Реализация, fault-regressions,
lint-контракт и все штатные test entry points проверены на Windows. Read-only
SHA-256 snapshots dev-БД и дерева extensions до/после тестов совпали; новых
Node/Vitest processes после прогонов не осталось. Разрешённое пользователем
финальное расширение scope: `eslint.config.mjs` получил ESM override только для
`tests/**/*.test.js`, чтобы обязательная прямая ESLint-проверка выполнялась без
parser error. Бинарник и native artifacts не пересобирались, поскольку runtime-код
не менялся.

## 0. Назначение документа и исходная точка

Этот документ является полным и единственным ТЗ для следующей итерации.
Разработчик не должен дополнять требования собственными решениями, менять scope
или выбирать альтернативную архитектуру. Все решения ниже уже приняты.

Исходный commit реализации:

```text
0dde1d6 test: finalize Windows test-data isolation
```

Рабочая платформа этой задачи — только Windows. Не добавлять Linux/macOS ветки,
не менять поведение production-кода на других платформах и не расширять задачу на
CI.

Задача остаётся test-only. Бинарник, native addon и приложение пересобирать не
нужно. После выполнения изменения должны находиться только в Git.

Механизм решения — полная изоляция тестовых данных. Не использовать dev-базу как
mock, не делать dump/restore dev-базы и не копировать пользовательские данные во
временную БД. Dump/restore создаёт риск потерять более новые ручные изменения
пользователя и в этой задаче запрещён.

---

## 1. Что должно получиться в итоге

После завершения задачи любой штатный запуск:

```powershell
npm test
npm run test:api
npm run test:all
```

должен удовлетворять всем следующим условиям одновременно:

1. До первого импорта `src/db`, logger, extensions, profile-path или app каждому
   test worker назначается отдельный абсолютный `MULTIMANAGER_DATA_DIR` внутри
   `%TEMP%` с префиксом `mm-test-`.
2. Ни один test process не открывает production/dev
   `%APPDATA%\MultiManager\app.db`.
3. Ни один test process не создаёт logger, DB, profiles или extensions внутри
   production/dev data directory.
4. Не изменяются пользовательские profiles, имена, номера, `proxy_id` bindings,
   proxy records, fingerprints, browser fields, credentials, wallets, profile
   extension assignments, global extensions directory, `stAuto0_path`,
   `python_path` и остальные stable settings.
5. Runs и history создаются только внутри test data directories. Dev runs/history
   штатные tests также не изменяют.
6. Каждый созданный child process получает ровно один supervisor сразу после
   успешного `spawn()`.
7. Только событие `close` подтверждает, что child process tree больше не держит
   stdio/filesystem handles.
8. Disposable parent resource, который child должен прочитать или использовать
   через env, `cwd`, config, generated code или inheritance, удаляется только
   после подтверждённого `close` этого child. Worker-owned directory класса D не
   является disposable resource отдельного test и этим test не удаляется.
9. Если `close` не подтверждён, resource остаётся на диске, а diagnostics содержит
   каждый его абсолютный path.
10. Ошибки подготовки, spawn, child execution, kill и cleanup не маскируют друг
    друга. Caller получает одну итоговую `AggregateError` после завершения всех
    допустимых cleanup attempts.
11. Ни один cleanup не выполняется посредством `throw` из `finally`.
12. После успешного suite не остаётся запущенных Node/Vitest children, созданных
    suite.

---

## 2. Разрешённый scope

### 2.1. Файл реализации

Основная реализация меняется только здесь:

```text
tests/unit/test-data-isolation.test.js
```

### 2.2. Обязательный откат преждевременной документации

Commit `0dde1d6` изменил документацию вопреки предыдущему scope и объявил работу
завершённой до фактического выполнения acceptance criteria. Разрешены только два
точечных удаления:

1. В `README.md` удалить только добавленный в `0dde1d6` подпункт:

```text
[FIX] Завершение Windows test-data isolation: parent resources теперь ...
```

2. В `CHANGELOG.md` удалить только добавленную в `0dde1d6` секцию:

```text
### Windows test-data isolation follow-up
```

вместе с её тремя bullets.

Остальной текст `README.md` и `CHANGELOG.md` не редактировать и не форматировать.
Новую документацию в этой итерации не добавлять. Документировать завершение можно
будет отдельно только после успешной приёмки.

### 2.3. Запрещённые изменения

Не менять:

- `TASK.md` — его не редактировать, не форматировать и не включать в developer
  commit;
- `package.json` и lockfile;
- `vitest.config.js`;
- `tests/helpers/test-data-dir.js`;
- `tests/setup/test-data-isolation.setup.js`;
- любой файл в `src/`;
- DB schema и business logic;
- native build files;
- generated binaries;
- зависимости.

Не создавать новые files, classes, runners или test frameworks.

Итоговый developer diff относительно `0dde1d6` должен содержать только:

```text
M tests/unit/test-data-isolation.test.js
M README.md       # только удаление одной преждевременной строки
M CHANGELOG.md    # только удаление преждевременной секции
```

`TASK.md` будет виден как отдельное изменение архитектора и не является частью
developer implementation.

---

## 3. Целевая модель работы — реализовать именно так

Этот раздел описывает требуемую архитектуру до сравнения с текущим кодом.

### 3.1. Test entry points и ранняя изоляция

Сохранить существующий контракт:

1. `npm test`, `npm run test:api` и `npm run test:all` запускают Vitest.
2. `tests/setup/test-data-isolation.setup.js` загружается через `setupFiles`.
3. Setup вызывает `ensureTestDataDir()` до импорта application modules.
4. `ensureTestDataDir()` создаёт новый process-local worker-owned каталог.
5. Inherited `mm-test-*` не является доказательством ownership и не
   переиспользуется новым process.
6. `src/core/data-dir.js` запрещает fallback или relative override в test runtime.
7. DB guard проверяет окончательный SQLite path до открытия database handle.

Эти пункты уже реализованы. Production/helper/setup files не менять.

### 3.2. Состояния child process

Сохранить следующую state machine:

```text
running -> completed / failed                         # normal close
running -> terminating -> timed_out_closed            # close after timeout
running -> terminating -> timed_out_unclosed          # teardown deadline
```

Инварианты:

- `closed: true` устанавливается только обработчиком `close`.
- `exit`, `exitCode`, `signalCode`, successful kill callback и отсутствие PID не
  подменяют `close`.
- `error` до `close` сохраняется как `spawnError`, но supervisor продолжает ждать
  `close` или deadline.
- `error` после `close` поглощается listener и не меняет result.
- поздний resolve/reject `killFn` после settlement не меняет result.
- result promise разрешается один раз.
- один child нельзя передать двум supervisors.

Timeout budgets оставить:

```text
NODE_CHILD_TIMEOUT_MS        = 5_000
VITEST_CHILD_TIMEOUT_MS      = 10_000
KILL_CALLBACK_TIMEOUT_MS     = 4_000
TEARDOWN_TIMEOUT_MS          = 5_000
NODE_CHILD_TEST_TIMEOUT_MS   = 15_000
VITEST_CHILD_TEST_TIMEOUT_MS = 20_000
```

### 3.3. Классы filesystem resources

Каждый временный path относится ровно к одному классу.

#### Класс A — parent-only synthetic resource

Path никогда не передавался реальному OS child и не мог быть открыт им. Например,
synthetic directory fault-test с fake `EventEmitter`. Такой path можно удалять в
outer test `finally` настоящим `fs.rmSync`.

#### Класс B — parent resource, связанный с child

Path преднамеренно передан реальному child через env, `cwd`, config, generated
child code или inheritance и child должен его прочитать/использовать. Для него
действует только conditional cleanup:

```text
child доказанно не был создан        -> path удалить
child создан, result.closed=true      -> path удалить
child создан, result.closed!=true     -> path сохранить
child мог быть создан, result потерян -> path сохранить; состояние запрещено
```

Последнее состояние устраняется runner contract из раздела 3.6.

#### Класс C — directory, созданный самим child

Child удаляет только каталоги из собственного process-local ownership registry.
Ошибка одного cleanup не останавливает cleanup остальных каталогов.

#### Класс D — worker-owned data directory parent Vitest worker

Этот каталог принадлежит setup lifecycle текущего worker. Он может технически
присутствовать в унаследованном environment нового process, но child bootstrap
обязан заменить его собственным worker-owned directory до application import.
Отдельный test не удаляет parent worker directory, не использует его как
disposable foreign fixture и не передаёт в `cleanupTrackedPaths()`. Process-level
setup cleanup остаётся его единственным владельцем.

### 3.4. Единственное правило удаления child-associated paths

Для класса B единственный путь к удалению:

```text
finalizeChildLifecycle()
  -> cleanupTrackedPaths()
     -> cleanupChildProject()
        -> fs.rmSync()
        -> fs.existsSync() postcondition
```

`cleanupChildProject()` сохраняет контракт:

1. `result === null` означает доказанное отсутствие созданного child — удалить.
2. `result.closed === true` — удалить.
3. `result.closed !== true` — не вызывать delete, записать absolute `tempPath`.
4. После возврата `rmSync` проверить `fs.existsSync(path)`.
5. Если path остался, создать cleanup error.
6. При thrown/no-op delete сохранить `cleanupError + tempPath`.

Собственные проверки `closed`, raw delete и отдельные loops для класса B
запрещены.

### 3.5. Единый workflow одиночного child-backed test

Каждый test класса B обязан использовать этот шаблон:

```js
let root = null;
let result = null;
let primaryError = null;
let lifecycle = null;

try {
  root = fs.mkdtempSync(...);
  // preparation
  result = await runNodeChild(...); // либо runChildVitest(...)

  const childSucceeded = result
    && !result.spawnError
    && result.closed === true
    && result.code === 0
    && !result.killError;

  if (childSucceeded) {
    // Только здесь выполнять domain assertions.
  }
} catch (error) {
  if (!result && error && error.childResult) result = error.childResult;
  primaryError = error;
} finally {
  lifecycle = finalizeChildLifecycle({
    context: 'точный context',
    result,
    primaryError,
    paths: [{ label: 'точный label', path: root }],
  });
}

if (lifecycle.error) throw lifecycle.error;
```

Правила:

- roots создавать внутри `try`;
- domain assertions не выполнять при failed/unclosed child;
- `catch` сохраняет primary error и извлекает `error.childResult`;
- `finally` только присваивает structured lifecycle result и не бросает;
- итоговая ошибка бросается после `finally`;
- cleanup failure объединяется с primary failure;
- после итогового throw не выполнять второй cleanup.

### 3.6. Runner contract: result нельзя потерять после spawn

#### `runNodeChild()`

Сохранить текущую реализацию: injected `spawnFn` и `killFn`, timeouts и structured
result. Если synchronous `spawnFn` бросил, child не создан. После successful spawn
supervisor lifecycle не должен reject.

#### `runChildVitest()`

Текущий дефект: function может бросить после завершения child из-за cleanup temp
project. Caller теряет result и не может безопасно удалить parent resource.

Исправить без нового helper:

1. При `primaryError + cleanupError` создать одну `AggregateError`. Если `result`
   существует, присвоить `aggregateError.childResult = result`.
2. Перед throw `primaryError` без cleanup, если `result` существует, присвоить
   `primaryError.childResult = result`.
3. При `cleanupError && result.code === 0` создать:

```js
const error = new Error(formatChildFailure(result, 'child project cleanup'));
error.childResult = result;
throw error;
```

4. Preparation error до spawn не получает fake `childResult`.
5. `childResult` — единственное новое поле error. Не добавлять wrapper classes,
   callbacks или новый outcome type.

### 3.7. `finalizeChildLifecycle()` — точный контракт

Function не бросает. Вход:

```js
{ context, result, primaryError, paths = [], rmSync = fs.rmSync }
```

Алгоритм:

1. Добавить `result` к каждой path entry.
2. Вызвать `cleanupTrackedPaths()` ровно один раз.
3. Записать полный `preservedPaths` в `result.preservedPaths`, если result есть.
4. Создать `childFailureError`, если result существует и имеет `spawnError`,
   `closed !== true`, `code !== 0` или `killError`; также создать его, если result
   отсутствует и одновременно отсутствует `primaryError`.
5. Message `childFailureError` равен `formatChildFailure(result, context)`.
6. Собрать causes в порядке:

```text
primaryError
childFailureError
result.spawnError
result.killError
каждая cleanup error в порядке paths
```

7. Удалить дубликаты causes по object identity через `new Set(...)`.
8. Diagnostics содержит formatter, primary stack/message, каждый supplied path в
   виде `resourcePath=<label>:<absolute path>`, каждую cleanup error с label/path и
   каждый preserved path.
9. Если causes и preserved paths пусты, вернуть `error:null`.
10. Иначе вернуть одну `AggregateError(causes, diagnostics)`.

Return:

```js
{ cleanupErrors, preservedPaths, error: AggregateError | null }
```

Нельзя мутировать `AggregateError.errors` после construction, создавать
placeholder cause при существующем primary error или хранить полный список paths
только в `result.tempPath`.

### 3.8. Concurrent workflow

Сохранить два уровня:

1. `startConcurrentChildren()` выполняет строго spawn A -> supervisor A -> spawn B
   -> supervisor B.
2. `finalizeConcurrentChildren()`:
   - ждёт каждый существующий supervisor;
   - rejected supervisor преобразует в `closed:false` diagnostic result;
   - вызывает `cleanupTrackedPaths()` для roots;
   - удаляет root без child или closed child;
   - сохраняет root unclosed child;
   - удаляет barrier, только если все фактически созданные children closed;
   - при отсутствии children удаляет barrier;
   - возвращает `{ cleanupErrors, preservedPaths, barrierPath }`.

Реальный concurrent test хранит child/supervisor/result только в `resources`,
ловит primary error, вызывает finalize в `finally`, а ошибку строит после cleanup.

После finalize real test создаёт не plain `Error`, а одну `AggregateError`:

1. Для каждого отсутствующего/failed/unclosed/non-zero result создать отдельный
   child failure `Error(formatChildFailure(result, context))`.
2. Causes собрать в порядке: `primaryError`, child failure errors, уникальные
   `spawnError`, уникальные `killError`, затем cleanup errors.
3. Удалить дубликаты causes по object identity.
4. Message получить из `formatConcurrentFailure(...)` после cleanup.
5. AggregateError бросить только после `finally`.
6. При полном success AggregateError не создавать.

### 3.9. Child-owned cleanup

Три generated scripts используют один source:

```js
${cleanupOwnedDirs.toString()}
```

Helper вызывает cleanup каждого dir в individual `try/catch`, продолжает после
thrown и returned failure и возвращает failures с точным `dir`.

---

## 4. Аудит текущего `0dde1d6`

### 4.1. Уже реализовано — сохранить

- Vitest entry points, early setup isolation и DB guard.
- Side-effect-free extensions path.
- Нормализованный Windows path generated Vitest config.
- Установленный `tree-kill`.
- Supervisor с close/kill/teardown contract.
- `spawnFn`/`killFn` injection в runners.
- `cleanupChildProject()` с `existsSync` postcondition.
- `cleanupTrackedPaths()` с несколькими preserved paths.
- Правильный spawn/supervise order helper.
- Concurrent root cleanup и returned `preservedPaths`.
- Barrier реального concurrent test внутри `try`.
- Общий `cleanupOwnedDirs()` в трёх inline scripts.
- Один call в preparation+cleanup AggregateError regression.
- Отсутствие новых dependencies/native artifacts.

### 4.2. Частично реализовано — исправить

1. Finalizer существует, но callers теряют primary error, а External CWD вручную
   мутирует `.errors`.
2. `runChildVitest()` теряет result при post-spawn throw.
3. Late-event tests не проверяют полный immutable-result contract.
4. Code-0 cleanup branch не проверяет absolute path и `childResult`.
5. Concurrent fault tests частично обходят real orchestration.
6. Owned cleanup test не проверяет `dir` failures.

### 4.3. Незакрытые дефекты

1. Generic `afterEach` raw-удаляет `customDir`, переданный OS child.
2. Sentinel/guards используют `try/finally` без `catch`; primary error маскируется.
3. Ownership test использует worker-owned directory как foreign fixture и
   безусловно удаляет marker.
4. External CWD fault matrix отсутствует.
5. Concurrent preparation test не создаёт preparation error.
6. Barrier-only delete failure regression отсутствует.
7. Несколько concurrent cases используют готовые results вместо start helper.
8. README/CHANGELOG преждевременно утверждают завершение.

---

## 5. Точные изменения реализации

Выполнять строго по порядку.

### Шаг 1. Откатить преждевременную документацию

Выполнить только удаления из раздела 2.2. Другой текст не менять.

### Шаг 2. Исправить `runChildVitest()`

Реализовать раздел 3.6 буквально, без нового helper.

В code-0 cleanup failure regression вручную перехватить error и проверить:

- `error.childResult` существует;
- `closed === true`, `code === 0`;
- message содержит injected cleanup error;
- message содержит absolute temp project path.

В preparation+cleanup regression проверить отсутствие `childResult`, так как spawn
не выполнялся.

### Шаг 3. Исправить `finalizeChildLifecycle()`

Реализовать раздел 3.7. Удалить из External CWD ручной
`lifecycle.error.errors.unshift(...)`. Все causes формируются до AggregateError.

### Шаг 4. Ограничить generic `dirsToCleanup`

Массив разрешён только для fixtures, не переданных реальному child. Добавить рядом
такой комментарий.

В `восстанавливает исходное значение env через restoreEnv()`:

1. Не добавлять `customDir` в `dirsToCleanup`.
2. Удалить raw cleanup `customDir`.
3. Использовать workflow раздела 3.5.
4. Finalizer paths:

```js
[{ label: 'customDir', path: customDir }]
```

### Шаг 5. Перевести все child-associated parent resources на общий workflow

Список исчерпывающий:

| Test | Runner | Context | Paths |
|---|---|---|---|
| explicit env restore | `runNodeChild` | `restore explicit env` | `customDir` |
| sentinel DB | `runChildVitest` | `sentinel child` | `fakeEnvRoot` |
| early DB guard | `runNodeChild` | `early DB guard` | `fakeEnvRoot` |
| logger guard | `runNodeChild` | `logger guard` | `fakeEnvRoot` |
| extensions guard | `runNodeChild` | `extensions guard` | `fakeEnvRoot` |
| missing override | `runNodeChild` | `missing override guard` | `fakeEnvRoot` |
| relative override | `runNodeChild` | `relative override guard` | `fakeEnvRoot`, `fakeCwd` |
| fallback collision | `runNodeChild` | `fallback collision guard` | `fakeEnvRoot` |
| safe absolute override | `runNodeChild` | `safe override guard` | `safe` |
| production fallback | `runNodeChild` | `production fallback` | `tmp` |
| inherited ownership | `runChildVitest` | `ownership child` | `foreignParentDir` |
| External CWD | `runNodeChild` | `External CWD lifecycle` | `externalCwd` |

Для каждой строки:

1. Root/result/primaryError/lifecycle объявить до `try`.
2. `mkdtempSync` выполнить внутри `try`.
3. Runner result сохранить во внешней переменной.
4. В catch извлечь `error.childResult`.
5. Domain assertions выполнять только при successful closed child.
6. Cleanup сделать только через finalizer.
7. Throw выполнить после finally.
8. Удалить raw cleanup этих paths.

Tests без parent resource (`restore missing env`, `restore after reuse`, listener,
watchdog, child-owned-dir) не оборачивать искусственно в filesystem finalizer.

### Шаг 6. Заменить ownership fixture

В ownership test:

1. Не использовать `ensureTestDataDir()` для parent fixture.
2. Внутри outer `try` создать:

```js
foreignParentDir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
parentMarker = path.join(foreignParentDir, 'parent-marker.txt');
fs.writeFileSync(parentMarker, 'parent');
```

3. Передать root как `MULTIMANAGER_DATA_DIR` и `INHERITED_DIR`.
4. Child доказывает: собственный dir отличается; marker существует;
   `cleanupTestDataDir(foreignParentDir)` возвращает `reason:'not owned'`; marker
   после отказа существует.
5. Parent assertions выполняются только при successful closed child.
6. Finalizer получает весь `foreignParentDir`.
7. Closed child -> foreign root удалён.
8. Unclosed child -> foreign root сохранён.
9. Удалить unconditional `unlinkSync(parentMarker)`.
10. Worker data directory не передавать в cleanup.

### Шаг 7. Добавить `finalizeChildLifecycle / External CWD` matrix

Создать один describe с пятью cases, вызывающими тот же finalizer.

#### A. Preparation error, child не создан

- `result=null`, exact primary error;
- root удалён;
- AggregateError содержит exact primary;
- message содержит primary/context/absolute root.

#### B. Unclosed child

- `closed:false`, `code:null`, `timedOut:true`, `timed_out_unclosed`;
- `rmSync` spy не вызван;
- root существует;
- `preservedPaths` и result содержат root;
- message содержит `closed=false`, state и root.

#### C. Closed non-zero child

- `closed:true`, `code:1`, stdout/stderr заполнены;
- root удалён;
- AggregateError и child failure cause существуют;
- message содержит code/stdout/stderr.

#### D. Primary + delete failure

- closed/code 0 result;
- exact primary и exact cleanup errors;
- injected delete бросает;
- root остаётся;
- одна AggregateError содержит оба exact objects и root path.

#### E. Full success

- closed/code 0;
- real delete;
- root отсутствует;
- arrays пусты, `error===null`.

Outer finally каждого fault test удаляет synthetic leftovers реальным `fs.rmSync`.
Это class-A cleanup, потому что OS child не запускался.

### Шаг 8. Закрыть supervisor late-event matrix

Late kill сделать через `it.each(['resolve','reject'])`:

1. Fake child без close.
2. Controllable kill promise.
3. Дождаться `timed_out_unclosed`.
4. Сохранить deep snapshot и settlement count.
5. Поздно resolve/reject.
6. Дождаться двух microtask ticks.
7. Result равен snapshot; settlement count равен `1`.

Late error:

1. Получить closed result.
2. Сохранить deep snapshot.
3. Emit error после close без throw.
4. После microtask result deep-equal snapshot, `spawnError` остался null.

### Шаг 9. Закрыть cleanup helper matrix

Обязательные cases:

1. Null result + real delete success -> `{cleaned:true}`, path отсутствует.
2. Closed + real delete success -> path отсутствует.
3. Closed + thrown delete -> exact error/path.
4. Closed + no-op delete -> postcondition error/path.
5. Unclosed -> delete spy не вызван, path сохранён.
6. Один unclosed result + два paths -> оба preserved без дубликатов.
7. Два closed paths, delete первого бросает -> второй всё равно удалён, первая
   error содержит label/path.

### Шаг 10. Закрыть `runChildVitest()` matrix

Пять exact cases:

1. Preparation+cleanup errors: один call, одна AggregateError, две exact causes,
   absolute path, нет childResult.
2. Closed/code 0 + cleanup error: throw, error имеет childResult, cleanup text и
   absolute path.
3. Closed/code 1 + cleanup error: returned result имеет code/error/path;
   formatter содержит code/stdout/stderr/path.
4. Unclosed: injected kill не трогает OS; project сохранён; closed false/tempPath.
5. Success: closed/code 0; project удалён; cleanup error/path отсутствуют.

### Шаг 11. Полностью заменить concurrent fault matrix

Старые cases, обходящие start helper готовыми results, не оставлять. Для всех
cases с child использовать:

```js
const resources = [
  { label: 'A', root: rootA },
  { label: 'B', root: rootB },
];
```

Использовать только local injected `spawnFn`/`superviseFn`, без OS child.

#### Case 1 — preparation failure после barrier/roots

- создать все paths внутри try;
- injected `writeFileSyncFn` бросает до start helper;
- spawn не вызван;
- catch хранит exact primary;
- finalize удаляет roots/barrier;
- diagnostics содержит primary.

#### Case 2 — spawn A throws

- exact spawn error;
- supervisors A/B отсутствуют;
- finalize удаляет roots/barrier;
- diagnostics содержит primary.

#### Case 3 — spawn B throws после supervisor A

- log exact: `spawn:A`, `supervise:A`, `spawn:B`;
- supervisor A создан один раз и возвращает closed/code 0 Promise;
- B supervisor отсутствует;
- finalize ждёт A, удаляет A/B roots и barrier;
- diagnostics содержит spawn B error.

#### Case 4 — A closed, B unclosed

- оба созданы через start helper;
- A closed/code 0;
- B closed false/timed out/kill error;
- root A удалён;
- root B и barrier сохранены;
- preservedPaths содержит оба;
- barrierPath заполнен;
- diagnostics содержит B PID/error/root/barrier.

#### Case 5 — barrier delete throws

- оба созданы через start helper и closed/code 0;
- roots удаляются нормально;
- injected rm бросает только для barrier;
- cleanup error label/path указывает barrier;
- preservedPaths и barrierPath содержат barrier;
- barrier остаётся.

#### Case 6 — closed non-zero

- оба созданы через start helper;
- A closed/code 1 + stdout/stderr;
- B closed/code 0;
- roots/barrier удалены;
- diagnostics содержит A code/stdout/stderr.

#### Case 7 — root cleanup continuation

- оба closed;
- root A delete бросает;
- root B и barrier удаляются;
- root A error/path сохранены.

#### Case 8 — silent root delete

- оба closed;
- root A delete no-op;
- postcondition создаёт error;
- root B/barrier удалены;
- root A error/path в diagnostics.

Каждый case имеет outer real cleanup synthetic leftovers.

### Шаг 12. Упростить реальный concurrent test

1. `resources` — единственный source of truth для child/supervisor/result/root.
2. Удалить отдельные `procA/procB/supervisorA/supervisorB` variables.
3. Ждать supervisors из resources.
4. Catch хранит primary.
5. Finally передаёт те же resources в finalize.
6. Failure diagnostics и единая AggregateError строятся после finally по
   алгоритму раздела 3.8; plain `new Error(formatConcurrentFailure(...))` удалить.
7. `DIR_A/DIR_B` assertions выполнять только при success обоих children.
8. Любой unclosed result сохраняет соответствующий root и barrier.

### Шаг 13. Закрыть owned cleanup assertions

В существующем fault test дополнительно проверить:

```text
failures[0].dir === 'one'
failures[1].dir === 'three'
```

Все три generated scripts должны содержать `${cleanupOwnedDirs.toString()}` и не
содержать собственного cleanup loop.

### Шаг 14. Финальный raw-cleanup audit

Выполнить:

```powershell
rg -n "mkdtempSync|runNodeChild\(|runChildVitest\(|spawn\(|fs\.rmSync|fs\.unlinkSync" tests/unit/test-data-isolation.test.js
```

Каждый raw delete классифицировать:

- разрешён для class-A synthetic fixture;
- запрещён для class-B child-associated path;
- запрещён для class-D worker directory;
- разрешён внутри `cleanupChildProject()`;
- разрешён внутри injected wrapper для остальных paths.

В отчёте перечислить каждый оставшийся raw delete с line number и классом. Нельзя
ограничиться фразой «проверено».

---

## 6. Обязательные автоматические проверки

Запускать после static implementation audit.

### 6.1. Targeted groups

```powershell
npx vitest run tests/unit/test-data-isolation.test.js -t "child supervisor regression"
npx vitest run tests/unit/test-data-isolation.test.js -t "finalizeChildLifecycle / External CWD branches"
npx vitest run tests/unit/test-data-isolation.test.js -t "runChildVitest"
npx vitest run tests/unit/test-data-isolation.test.js -t "concurrent"
npx vitest run tests/unit/test-data-isolation.test.js -t "ownership"
npx vitest run tests/unit/test-data-isolation.test.js -t "sentinel"
```

### 6.2. Isolation и связанные tests

```powershell
npx vitest run tests/unit/test-data-isolation.test.js
npx vitest run tests/unit/app-data-dir.test.js tests/unit/data-dir.test.js tests/unit/internal-profiles.test.js tests/unit/executor-runlog.test.js tests/unit/logger.test.js tests/integration/api-real.test.js
```

### 6.3. Полные entry points

```powershell
npm test
npm run test:api
npm run test:all
npm run lint
npx eslint tests/unit/test-data-isolation.test.js
```

`npm test` уже включает `api-real.test.js`; второй direct Node запуск не добавлять.

### 6.4. Repository checks

```powershell
git diff --check
git status --short
git diff --name-status 0dde1d6
git diff -- package.json package-lock.json vitest.config.js src tests/helpers tests/setup
```

Последняя команда может показать только разрешённый
`tests/unit/test-data-isolation.test.js`; любое другое implementation изменение
исправить.

Проверить отсутствие native/generated artifacts:

```powershell
git status --short | Select-String -Pattern "binding\.sln|\.node$|\.dll$|\.exe$|build/|Release/"
```

### 6.5. Process check

До suite в той же PowerShell session выполнить:

```powershell
$mmNodeBefore = @(
  Get-CimInstance Win32_Process |
    Where-Object { $_.Name -in @('node.exe', 'node') } |
    Select-Object ProcessId, CommandLine
)
```

После suite выполнить:

```powershell
$mmNodeAfter = @(
  Get-CimInstance Win32_Process |
    Where-Object { $_.Name -in @('node.exe', 'node') } |
    Select-Object ProcessId, CommandLine
)
$mmBeforePids = @($mmNodeBefore | ForEach-Object { $_.ProcessId })
$mmNewTestProcesses = @(
  $mmNodeAfter |
    Where-Object {
      $_.ProcessId -notin $mmBeforePids -and
      $_.CommandLine -match 'vitest|mm-child-test-|mm-par-|cwd\.test\.js'
    }
)
$mmNewTestProcesses | Format-Table -AutoSize
if ($mmNewTestProcesses.Count -ne 0) {
  throw "Test suite left $($mmNewTestProcesses.Count) child process(es)"
}
```

Таким образом проверяется, что не появились новые processes с command line:

```text
vitest
mm-child-test-
mm-par-
cwd.test.js
```

Не выполнять `taskkill` чужих processes. Собственный оставшийся process означает
failure; записать PID/command line в report.

---

## 7. Ручная проверка сохранности dev-данных

Обязательна один раз после automatic suites и не заменяется sentinel regression.

### 7.1. Подготовка

1. Определить фактический dev data directory приложения, включая custom env.
2. Во время snapshot не редактировать profiles/settings вручную.
3. SQLite открывать только `readonly + fileMustExist`.
4. Не выводить credentials; выводить только row count и SHA-256 normalized JSON.
5. Не выполнять restore при несовпадении.

### 7.2. Stable DB snapshot до и после suites

Получить отдельные sorted hashes:

Использовать именно следующие read-only queries:

```sql
SELECT id, number, name, proxy_id, fingerprint_seed, platform, user_agent,
       screen_resolution, hardware_cores, hardware_memory, extensions, tags,
       notes, timezone, email, email_password, twitter_username,
       twitter_password, twitter_auth_token, twitter_email, discord_username,
       discord_password, discord_token, discord_email, wallet_evm_address,
       wallet_sol_address, wallet_password, profile_path, created_at
FROM profiles
ORDER BY id;

SELECT id, type, host, port, username, password, proxy_rotation_url, is_active,
       location, created_at
FROM proxies
ORDER BY id;

SELECT key, value
FROM system_config
WHERE key IN (
  'stAuto0_path', 'python_path', 'global_parallel_limit', 'parallel_limit',
  'cloakbrowser_version', 'api_token'
)
ORDER BY key;

SELECT project_name, profile_id, is_enabled, config_override
FROM project_profile_config
ORDER BY project_name, profile_id;

SELECT name, display_name, module_path, class_name, is_active, default_config,
       created_at
FROM projects
ORDER BY name;
```

Для каждой query использовать один и тот же алгоритм:

```js
const rows = db.prepare(sql).all();
const json = JSON.stringify(rows);
const digest = require('crypto').createHash('sha256').update(json).digest('hex');
console.log(JSON.stringify({ name, rowCount: rows.length, digest }));
```

Открытие DB:

```js
const db = new (require('better-sqlite3'))(dbPath, {
  readonly: true,
  fileMustExist: true,
});
```

Закрыть DB в `finally`. Snapshot выполнить ephemeral command/script вне repository;
не добавлять snapshot file в Git и не сохранять normalized JSON с credentials.

Rows сортировать по primary key; object keys — в стабильном порядке. Не включать
`runs`, `run_tasks`, `profile_logs` в основной stable digest.

### 7.3. Extensions snapshot

Для `<devDataDir>\extensions` получить tree digest:

- relative paths сортируются case-insensitive для Windows;
- для file учитывать relative path, size и SHA-256 content;
- отсутствующий directory фиксировать literal `missing`;
- file contents/absolute paths в report не выводить.

Алгоритм exact:

1. Рекурсивно собрать только files через `fs.readdirSync(dir, {
   withFileTypes:true })`.
2. Relative path получить через `path.relative(extensionsRoot, file)` и заменить
   `\` на `/`.
3. Отсортировать entries через
   `left.toLowerCase().localeCompare(right.toLowerCase(), 'en')`.
4. Для каждого file вычислить content SHA-256 и size.
5. Для общего hash последовательно добавлять UTF-8 строки:

```text
<relativePath>\0<size>\0<contentSha256>\n
```

6. В report вывести только file count и итоговый SHA-256.

### 7.4. Acceptance

До/после должны точно совпасть:

- profiles count/hash;
- proxies count/hash;
- system_config count/hash;
- projects/mappings hashes;
- extensions tree hash.

При отличии остановиться, сохранить только digests и найти test, открывший dev
path. Не делать автоматический restore. В report подтвердить, что `stAuto0_path`,
profile names, proxy bindings, wallet fields и extension assignments вошли в
snapshot.

---

## 8. Запрещённые упрощения

Нельзя:

- удалять temp root при `closed:false`;
- считать kill callback или `exitCode` подтверждением close;
- бросать из finally;
- выполнять domain assertion при failed/unclosed child;
- терять result при post-spawn error;
- вызывать finalizer с null result, если error содержит childResult;
- использовать worker-owned dir как disposable ownership fixture;
- мутировать `AggregateError.errors` после construction;
- проверять concurrent orchestration только готовыми result objects;
- глобально mock `child_process`;
- запускать неубиваемый OS process в fault tests;
- добавлять dependency или менять production code;
- делать dump/restore dev DB;
- скрывать class-B cleanup errors пустым catch;
- снова объявлять завершение в docs до приёмки.

---

## 9. Обязательный developer report

Отчёт обязан содержать:

1. Начальный commit `0dde1d6`.
2. Список изменённых files.
3. Подтверждение, что `TASK.md` не редактировался/staged developer’ом.
4. Подтверждение точечного README/CHANGELOG rollback.
5. Таблицу 12 tests из шага 5: runner, tracked paths, result variable, finalizer.
6. Описание `error.childResult` contract и proving tests.
7. Все пять finalizer/External CWD cases и результаты.
8. Все восемь concurrent cases и результаты.
9. Каждый оставшийся raw `rmSync/unlinkSync`, line и resource class.
10. Каждую command из раздела 6 и exit code.
11. Process baseline comparison.
12. Before/after row counts и SHA-256 digests без пользовательских values.
13. `git diff --check` result.
14. Подтверждение отсутствия dependency/native/generated changes.
15. Подтверждение outer cleanup synthetic fault-test leftovers.

Фразы «всё работает» и «все tests прошли» без этих доказательств не являются
отчётом.

---

## 10. Финальный чек-лист приёмки

### Architecture

- [ ] Early temp isolation и DB guard сохранены.
- [ ] Production fallback недоступен test runtime.
- [ ] Worker ownership не определяется inherited env.
- [ ] Dump/restore отсутствует.

### Supervisor и runners

- [ ] Один child — один supervisor сразу после spawn.
- [ ] Только close устанавливает `closed:true`.
- [ ] Kill/teardown deadlines конечны.
- [ ] Late resolve и reject не мутируют result.
- [ ] Late error не мутирует result.
- [ ] Promise settles один раз.
- [ ] Post-spawn thrown error содержит childResult.
- [ ] Pre-spawn error не содержит fake childResult.

### Single-child resources

- [ ] Все 12 scenarios используют общий workflow.
- [ ] Class-B path не попадает в generic dirsToCleanup.
- [ ] Class-B path не удаляется raw delete.
- [ ] Assertions выполняются только после successful close.
- [ ] Primary error сохраняется.
- [ ] Finally не бросает.
- [ ] Все paths присутствуют в diagnostics.
- [ ] Cleanup error не маскирует primary.

### Ownership

- [ ] Fixture — отдельный foreign root, не worker dir.
- [ ] Child не переиспользует и не удаляет foreign root.
- [ ] Closed child позволяет parent cleanup.
- [ ] Unclosed child сохраняет root.
- [ ] Unconditional marker unlink отсутствует.

### Matrices

- [ ] Все 5 finalizer/External CWD branches покрыты.
- [ ] Все 5 runChildVitest branches покрыты.
- [ ] Все 8 concurrent branches покрыты через требуемый workflow.
- [ ] Оба late-kill modes и late-error covered.
- [ ] Cleanup helper continuation/no-op/multiple-path cases covered.
- [ ] Owned failures содержат exact dirs.

### Repository и verification

- [ ] Implementation изменён только в isolation test file.
- [ ] README/CHANGELOG содержат только точечный rollback.
- [ ] TASK.md не изменён developer’ом.
- [ ] Dependencies/native/generated artifacts не изменены.
- [ ] `git diff --check` проходит.
- [ ] Targeted, isolation, related и full commands проходят.
- [ ] Lint проходит.
- [ ] Новых test child processes после suite нет.
- [ ] Stable dev DB digests совпадают.
- [ ] Dev extensions digest совпадает.

Работа завершена только после выполнения каждого checkbox и полного отчёта из
раздела 9. Частичный результат не передавать на review как готовый.
