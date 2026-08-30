# TASK — Полная изоляция тестовых данных от dev-базы

## Статус

Решение согласовано пользователем на гейте №1. Первая реализация выполнена в
коммите `59e475f`, первая коррекция — в `8034eb5` и `108887b`. Повторный
статический review подтвердил исправление sentinel, раннего DB guard, env
restore, CWD и concurrency, но выявил оставшиеся обязательные исправления ниже.
До их устранения задача не принята. Архитектор не реализует задачу и не изменяет
другие файлы проекта.

## Обязательная коррекция после review первой реализации

Тесты во время review не запускались. Замечания получены чтением кода и должны
быть устранены разработчиком до повторной приёмки.

### 1. Sentinel должен находиться по реальному fallback-пути

Текущий `tests/unit/test-data-isolation.test.js` создаёт sentinel как
`fakeUserDir/app.db`, но приложение без override открыло бы:

- Windows: `<APPDATA>/MultiManager/app.db`;
- macOS: `<HOME>/Library/Application Support/MultiManager/app.db`;
- Linux: `<HOME>/.config/MultiManager/app.db`.

Из-за этого тест остаётся зелёным даже при полном отсутствии Vitest bootstrap:
сломанный child process изменит другую БД, а sentinel останется нетронутым.

Исправление:

- создать отдельный fake environment root;
- вычислить fallback data dir тем же platform-контрактом, что
  `src/core/data-dir.js`, без копирования неверного сокращённого пути;
- создать sentinel `app.db` именно внутри вычисленного fallback data dir;
- перед child process закрыть DB и выполнить WAL checkpoint;
- передать child соответствующие `APPDATA`, `HOME` и `USERPROFILE`, удалить
  унаследованный `MULTIMANAGER_DATA_DIR` и test isolation marker;
- после child process проверить sentinel profile, proxy binding,
  `system_config`, отсутствие child rows/artifacts и согласованное состояние
  SQLite/WAL.

Тест обязан падать, если временно отключить `setupFiles` или если bootstrap не
назначил новый data dir.

### 2. Fail-safe должен выполняться до побочных эффектов logger

В текущем `src/db/index.js` `require('../logger')` находится раньше
`assertSafeTestDataDir()`. Импорт logger синхронно вызывает `getDataDir()`,
создаёт `logs`, `logs/runs` и настраивает `core.log`. Поэтому test runtime без
override уже пишет в fallback пользовательский каталог до защитной ошибки.

Исправление:

- вынести dependency-free проверку test data dir в отдельный небольшой модуль
  либо выполнить её до импорта logger и других модулей с filesystem side
  effects;
- ранняя проверка должна использовать только `path`, `os` и env и падать до
  создания любых каталогов/файлов;
- `src/db/index.js` не должен дублировать platform fallback-логику отдельно от
  `src/core/data-dir.js`; использовать общий side-effect-free resolver или
  вынести общий контракт так, чтобы он не мог рассинхронизироваться;
- production/dev runtime без test marker сохраняет прежнее поведение.

Добавить child-process regression: test marker без override, fake fallback root
с заранее снятым directory snapshot → require/init DB бросает ошибку, а внутри
fallback root не появляются `MultiManager`, `logs`, `core.log`, `app.db`, WAL или
SHM.

### 3. Не переиспользовать унаследованный temp dir между процессами

Текущий `ensureTestDataDir()` доверяет любому существующему
`MULTIMANAGER_DATA_DIR` внутри temp с basename `mm-test-*`. Новый Vitest process
может унаследовать каталог родителя и открыть ту же SQLite-БД. Это нарушает
уникальность процессов и допускает взаимную очистку.

Исправление:

- новый worker/process всегда создаёт собственный `mkdtemp` directory;
- повторное использование разрешено только если доказано, что каталог уже
  принадлежит текущему process/worker;
- хранить ownership state в process-global состоянии с PID и, если нужно,
  Vitest worker/pool identifier;
- одного совпадения prefix и существования каталога недостаточно;
- inherited env без валидного ownership token считать внешним и заменить новым
  каталогом, не удаляя inherited target.

Регрессия должна запустить child с унаследованным существующим `mm-test-*` и
доказать, что child выбрал другой каталог, а parent directory не изменил и не
удалил.

### 4. Регистрировать process lifecycle handlers один раз на worker

Vitest `setupFiles` выполняется перед каждым test file. Текущие
`process.once('exit'/'beforeExit'/'SIGINT'/'SIGTERM')` регистрируются при каждом
выполнении setup и накапливаются в worker. Это создаёт MaxListeners warnings и
многократный cleanup одного каталога.

Исправление:

- держать lifecycle state под process-global `Symbol.for(...)` или эквивалентным
  уникальным ключом;
- регистрацию process handlers и создание owned directory выполнять ровно один
  раз на worker/process;
- per-file hook может закрывать singleton DB, но не должен создавать новые
  process listeners;
- teardown один раз закрывает DB, удаляет только owned directory и снимает
  handlers, если process продолжает жить;
- обработчик SIGINT/SIGTERM не должен ломать штатное завершение Vitest или
  превращать `Ctrl+C` в зависание.

Тестировать счётчик listeners до/после нескольких имитаций setup либо вынести
lifecycle controller в тестируемый модуль. Требуемый invariant: на один worker
не более одного handler каждого используемого события.

### 5. Реально проверить другой CWD и конкурентные процессы

Текущий `runChildVitest()` всегда использует `cwd: path.resolve('.')`.
Созданные `tmpTestDir` и `mm-cwd-test-*` не передаются в `spawnSync`, поэтому
проверка «путь не зависит от process.cwd()» фактически запускается из корня
проекта.

Текущий тест «параллельные процессы» запускает A и B последовательными
`spawnSync`, то есть конкурентность также не проверяется.

Исправление:

- `runChildVitest` должен принимать явный `cwd`;
- Vitest binary, config и test target передавать абсолютными путями;
- CWD test запускать из реально созданного внешнего temp directory и внутри
  child явно проверять `process.cwd() === requestedCwd`;
- test file не обязательно создавать внутри tracked `tests/unit`; предпочтителен
  временный project/config либо абсолютный target, который Vitest может запустить
  без записи в worktree;
- для конкурентности использовать два одновременно живых child processes
  (`spawn`, барьер/handshake и ожидание обоих), а не два `spawnSync`;
- оба процесса должны одновременно открыть свои SQLite paths и сообщить разные
  owned data dirs.

При падении или timeout динамические test artifacts должны очищаться в `finally`.
Аварийное прерывание не должно оставлять `__child_*.test.js` в worktree.

### 6. Восстанавливать env точно, включая отсутствие APPDATA

В ряде изменённых тестов остался шаблон
`process.env.APPDATA = originalAppData`. Если исходное значение было
`undefined`, Node может оставить строку `"undefined"`, а не удалить env.

Исправление применить ко всем тестам, которые меняют env:

```text
if (saved === undefined) delete process.env.KEY
else process.env.KEY = saved
```

Проверить как минимум:

- `browser-autologin.test.js`;
- `backup.test.js`;
- `extensions.test.js`;
- `internal-profiles.test.js`;
- `profile-info.test.js`;
- `multi-control-api.test.js`;
- `profiles-fingerprint-update.test.js`;
- `window-arranger.test.js`;
- остальные совпадения поиска по `process.env.APPDATA = original*`.

Создать общий test-only helper save/restore env либо последовательно применить
одинаковый условный шаблон. Восстановление выполнять в `finally`/after hook до
удаления локального temp dir. Regression должен покрыть исходно отсутствующие
`APPDATA` и `MULTIMANAGER_DATA_DIR`.

### 7. Исправить слабые helper tests

Тест с названием «восстанавливает исходное значение env» сейчас вручную
присваивает env обратно и не вызывает `restoreEnv()`. Он не проверяет заявленный
контракт helper.

Исправление:

- непосредственно вызвать install/ensure, затем `restoreEnv()`;
- проверить исходно заданное и исходно отсутствующее значения data-dir и marker;
- проверить restore после ветки reuse текущего worker-owned directory;
- для повторного cleanup проверять точный документированный результат, а не
  условие `cleaned === false || cleaned === true`, которое принимает любой
  boolean и ничего не фиксирует.

## Обязательная коррекция после повторного review

Тесты во время повторного review не запускались. Следующие решения являются
однозначными и заменяют менее конкретные варианты из предыдущих разделов там,
где они пересекаются.

### 8. Сохранить fail-closed production fallback

В `src/core/data-dir.js` убрать добавленный fallback `|| ''`:

```text
const home = process.env.HOME || process.env.USERPROFILE;
```

Требуемый контракт:

- Windows сначала использует абсолютный `APPDATA`;
- если `APPDATA` отсутствует, допустим fallback через валидный абсолютный
  `USERPROFILE`/`HOME` + `AppData/Roaming`;
- macOS/Linux требуют валидный абсолютный `HOME`/`USERPROFILE`;
- если абсолютный системный root определить невозможно, бросать понятную ошибку;
- запрещено строить `.config/MultiManager` или `AppData/Roaming/MultiManager`
  относительно `process.cwd()`.

Это обязательный production fix: предыдущая реализация при отсутствующих env
изменила старое fail-closed поведение на запись относительно cwd. Штатные пути
при корректном окружении должны остаться byte-for-byte прежними.

Добавить child-process проверки для Windows-like resolver inputs и текущей
платформы:

1. Абсолютный `APPDATA` → ожидаемый абсолютный `MultiManager` path.
2. Нет `APPDATA`, есть абсолютный home → ожидаемый абсолютный fallback.
3. Нет ни `APPDATA`, ни home → понятная ошибка, не относительный path.
4. Ни один результат не зависит от child `cwd`.

### 9. Проверять helper lifecycle вне активного Vitest worker state

Текущие tests `restoreEnv()` вручную удаляют
`globalThis[Symbol.for('__mm_test_data_dir_state__')]` текущего suite, создают
новые owned directories и частично восстанавливают bootstrap state. Это может
потерять ownership и оставить temp-каталоги после нормального завершения.

Исправление:

- не удалять и не подменять helper/lifecycle state активного родительского
  Vitest worker;
- проверки `ensureTestDataDir()`, reuse, `restoreEnv()` и cleanup выполнять в
  отдельных Node child processes;
- каждый child начинает с явно заданного или отсутствующего env, импортирует
  helper, выполняет один сценарий, проверяет результат и удаляет только свои
  каталоги в `finally`;
- родитель проверяет exit code/stdout и после child дополнительно подтверждает,
  что его собственный data dir и marker не изменились;
- покрыть исходно заданные и отсутствующие `MULTIMANAGER_DATA_DIR` и
  `MULTIMANAGER_TEST_ISOLATION`;
- покрыть reuse только внутри одного child-owned lifecycle;
- после каждого успешного сценария не должно оставаться `mm-test-*`, созданных
  этим сценарием.

Не обращаться из unit test напрямую к приватному `GLOBAL_KEY` активного setup.

### 10. Проверять safe DB override без Vitest bootstrap

Текущий тест передаёт `safe` в `runChildVitest()`. По новому ownership-контракту
Vitest setup обязан заменить этот унаследованный каталог новым `mkdtemp`, поэтому
тест проверяет bootstrap, а не `assertSafeTestDataDir()` для заданного path.

Заменить сценарий прямым Node child без Vitest runner/setup:

```text
VITEST=1
MULTIMANAGER_TEST_ISOLATION=1
MULTIMANAGER_DATA_DIR=<absolute os.tmpdir()/mm-test-*>
```

Child должен:

- вызвать `initDatabase()`;
- проверить точное равенство `getDbPath()` и `<safe>/app.db`;
- проверить существование БД только внутри `<safe>`;
- закрыть DB;
- удалить `<safe>` в `finally` либо передать cleanup родителю после гарантированно
  завершившегося child.

Этот тест не должен загружать `tests/setup/test-data-isolation.setup.js` и не
должен позволять bootstrap заменить проверяемый override.

### 11. Не перехватывать SIGINT/SIGTERM в test setup

Удалить из `tests/setup/test-data-isolation.setup.js`:

```text
process.once('SIGINT', doCleanup)
process.once('SIGTERM', doCleanup)
```

Причина: наличие listener отменяет стандартную Node-семантику завершения по
сигналу, а `doCleanup()` только возвращается. Завершение начинает зависеть от
внутренних handlers конкретной версии Vitest и может зависнуть.

Оставить однократно зарегистрированные `exit`/`beforeExit` handlers. Temp-каталог
после жёсткого `Ctrl+C` может остаться — это допустимо и уже зафиксировано:
сохранность пользовательской БД обеспечивается ранней изоляцией, а не cleanup.
Не вводить re-signal/process.exit workaround без отдельной необходимости.

Обновить lifecycle tests: они проверяют только реально оставленные события и не
ожидают собственных SIGINT/SIGTERM listeners.

### 12. Не создавать динамические test files в worktree

Текущий `runChildVitest()` создаёт `tmpTestDir`, но пишет `__child_*.test.js` в
tracked `tests/unit`. При `Ctrl+C`, timeout или исключении файл может остаться и
попасть в следующий полный suite.

Исправление:

- test file и минимальный временный Vitest config создавать внутри
  `tmpTestDir`;
- пути к локальному Vitest binary, setup file и application modules передавать
  абсолютными;
- include временного config ограничить конкретным temp test target;
- spawn всегда выполнять внутри `try/finally`;
- в `finally` завершить ещё живой child при timeout, дождаться его остановки и
  удалить только `tmpTestDir`;
- никакие `__child_*.test.js`, `__par_*.test.js` и временные config files не
  создавать в repository;
- concurrency helper также использовать два отдельных temp roots и общий
  barrier в system temp, очищаемый в `finally`;
- child process error/timeout должен завершать parent test предсказуемо и не
  оставлять работающие Node/Vitest процессы.



## Постановка задачи

После любого штатного запуска автоматических тестов пользовательские данные
локальной dev-машины должны оставаться без изменений. В первую очередь это
настройки профилей: имена, привязанные прокси, аккаунты, кошельки, fingerprints,
пути профилей и связанные настройки. Требование действует независимо от текущей
рабочей директории и от поддерживаемой команды запуска тестов.

Нельзя использовать пользовательские данные в качестве fixtures и нельзя
надеяться на backup/restore после тестов. Тесты должны изначально работать в
отдельном временном data directory.

## Подтверждённая причина

`src/db/index.js` строит путь к SQLite как `getDataDir()/app.db`.
`getDataDir()` использует `MULTIMANAGER_DATA_DIR`, а при отсутствии override —
обычный пользовательский каталог `%APPDATA%/MultiManager` на Windows.

Часть тестов вызывает `initDatabase()` без безопасного override. В частности:

- `tests/integration/profile-launch.test.js` открывает файловую БД приложения и
  в `beforeAll` выполняет `DELETE` для `profiles`, runs, projects, cookies и
  profile logs;
- `tests/integration/api-real.test.js` открывает ту же БД, меняет
  `system_config`, создаёт, обновляет и удаляет профили и другие сущности;
- несколько unit-тестов тоже используют singleton `src/db`, хотя часть из них
  вручную подменяет `APPDATA` или `MULTIMANAGER_DATA_DIR`.

`tests/integration/database.test.js` использует `:memory:` и сам по себе
пользовательскую БД не затрагивает.

## Цели

1. Все тесты Vitest до загрузки application-модулей получают уникальный
   абсолютный `MULTIMANAGER_DATA_DIR` внутри системного temp.
2. Отдельная команда `npm run test:api` использует такую же изоляцию.
3. Путь не зависит от `process.cwd()`.
4. Тестовая БД, WAL/SHM, profile storage, extensions, logs и прочие данные,
   получаемые через `getDataDir()`, не попадают в пользовательский каталог.
5. В тестовом runtime отсутствие безопасного override приводит к явной ошибке,
   а не к молчаливому открытию production/dev data directory.
6. Временные каталоги очищаются после нормального завершения, но сохранность
   пользовательских данных не зависит от выполнения cleanup.
7. Параллельные Vitest workers и два одновременно запущенных test suite не
   используют один и тот же каталог.

## Не входит в задачу

- Изменение схемы БД или миграций.
- Дамп и восстановление пользовательской БД.
- Очистка уже накопленных тестовых записей в текущей dev-базе.
- Изменение production-пути хранения приложения.
- Копирование реальных аккаунтов, прокси, кошельков, cookies или расширений в
  тестовые fixtures.
- Изменение бизнес-логики профилей, прокси, runs, scheduler или GUI.

## Согласованное решение

### 1. Общий test data-dir helper

Создать общий helper внутри `tests/`, например
`tests/helpers/test-data-dir.js`. Он должен:

- создавать каталог через `fs.mkdtempSync(path.join(os.tmpdir(), prefix))`;
- возвращать абсолютный canonical path;
- устанавливать `process.env.MULTIMANAGER_DATA_DIR` до первого импорта/require
  модулей, которые могут загрузить `src/db`, logger, profile-path или app;
- сохранять исходное значение env и уметь восстановить его;
- предоставлять идемпотентный cleanup временного каталога;
- не использовать `process.cwd()`, относительные пути, `%APPDATA%` или каталог
  репозитория;
- не содержать реальных пользовательских данных или секретов.

Имя каталога должно включать достаточно случайности, которую даёт `mkdtemp`,
чтобы параллельные процессы не пересекались.

Cleanup должен удалять только каталог, созданный этим helper. Перед recursive
delete проверить, что resolved target находится внутри `os.tmpdir()` и имеет
ожидаемый test prefix. Не вычислять delete target из непроверенного env.

### 2. Изоляция всего Vitest suite

Подключить bootstrap через `vitest.config.js` как `setupFiles`. Setup обязан
назначить test data dir до выполнения кода каждого test file.

Нужно учитывать модель workers Vitest 3:

- каждый процесс/worker, который способен открыть singleton DB, должен получить
  собственный каталог либо гарантированно не исполняться конкурентно с другим
  владельцем той же БД;
- cleanup регистрировать на соответствующем lifecycle Vitest;
- не удалять каталог, пока worker или suite ещё использует открытый
  `better-sqlite3` connection;
- если общий teardown не может гарантировать закрытие singleton DB, сначала
  безопасно вызвать `closeDatabase()` в teardown и только затем удалить каталог;
- cleanup failure из-за реально открытого DB handle не должен маскировать
  исходную ошибку теста, но должен быть видим в diagnostics.

Предпочтительная граница — отдельный каталог на worker/process. Не использовать
один фиксированный `tests/.data`, так как это создаёт гонки между workers и
параллельными запусками.

### 3. Единый Vitest runner для API integration tests

`tests/integration/api-real.test.js` импортирует `describe`, `it`, `expect`,
`beforeAll` и `afterAll` из `vitest`, поэтому команда
`node tests/integration/api-real.test.js` некорректна: файл должен выполняться
Vitest runner-ом и получать общий `setupFiles` bootstrap.

Зафиксировать scripts однозначно:

```json
"test": "vitest run",
"test:api": "vitest run tests/integration/api-real.test.js",
"test:all": "vitest run --reporter=verbose"
```

`api-real.test.js` уже соответствует include-pattern `tests/**/*.test.js`,
поэтому входит в обычный `vitest run`. `test:all` не должен запускать его второй
раз через `node` или второй Vitest process. `test:api` остаётся targeted-командой
только для этого файла. Отдельный standalone bootstrap для API test не создавать:
единым источником test data-dir isolation является Vitest setup.

### 4. Fail-safe перед открытием файловой БД

Добавить в `src/db/index.js` защиту только для test runtime. До
`new Database(dbPath)` проверять:

- если runtime явно тестовый (`process.env.VITEST`, согласованный внутренний
  marker helper либо другой надёжный признак), должен быть задан абсолютный
  `MULTIMANAGER_DATA_DIR`;
- resolved DB path не должен совпадать с fallback пользовательским
  `%APPDATA%/MultiManager/app.db` или эквивалентом текущей платформы;
- при нарушении бросать понятную ошибку с инструкцией включить test bootstrap.

Production/dev запуск без test marker должен сохранить текущее поведение.
Нельзя глобально запрещать `getDataDir()` без env: это штатный production
fallback. Нельзя основывать защиту только на `NODE_ENV=test`, если существующие
scripts его не устанавливают; marker должен реально присутствовать во всех
поддерживаемых test entry points.

Fail-safe является второй линией защиты. Основная гарантия — ранний bootstrap.

### 5. Тесты, временно меняющие env

Проверить все тесты, которые меняют `APPDATA` или
`MULTIMANAGER_DATA_DIR`. Каждый такой тест обязан:

- сохранять исходные значения;
- восстанавливать их в `afterEach`/`afterAll` даже при assertion failure;
- не оставлять test marker с отсутствующим override перед `initDatabase()`;
- закрывать singleton DB до смены data dir и до удаления temp directory;
- не удалять каталог общего bootstrap другого worker.

Особое внимание: `data-dir.test.js`, `backup.test.js`, `extensions.test.js`,
`internal-profiles.test.js`, `proxy-normalization.test.js`,
`proxy-distribution.test.js`, `profiles-fingerprint-update.test.js`,
`multi-control-api.test.js`, `profile-info.test.js`, `window-arranger.test.js` и
`browser-autologin.test.js`, а также `executor-runlog.test.js` и
`logger.test.js`.

Для `tests/unit/executor-runlog.test.js` и `tests/unit/logger.test.js` текущей
подмены только `APPDATA` недостаточно: общий Vitest setup задаёт
`MULTIMANAGER_DATA_DIR`, который имеет приоритет в `getDataDir()`. Оба теста
обязаны перед первым `require('../../src/logger')`:

- сохранить исходные `APPDATA` и `MULTIMANAGER_DATA_DIR`;
- назначить собственный абсолютный temp path в
  `MULTIMANAGER_DATA_DIR` (и `APPDATA`, если он нужен проверяемому контракту);
- после тестов закрыть используемые ресурсы, восстановить оба env и только затем
  удалить именно свой temp directory.

Иначе `logger.test.js`, включая `cleanupRunLogs()`, способен работать с общим
bootstrap-каталогом worker, а assertions, построенные от локального `appDir`,
проверяют не тот storage.

В первом `beforeEach` блока
`tests/unit/internal-profiles.test.js` (`GET /profiles/:id/zerion-extension`)
также недостаточно устанавливать только `APPDATA`. До `dbMod.initDatabase()`
назначить `process.env.MULTIMANAGER_DATA_DIR = tmpDir`, сохранив исходное
значение, а в `afterEach` восстановить его вместе с `APPDATA`. После этого
привести test paths к тому же контракту: extensions находятся в
`path.join(tmpDir, 'extensions')`, а не в fallback
`path.join(tmpDir, 'MultiManager', 'extensions')`. Альтернативные смешанные
корни для БД и extensions запрещены.

Второй блок `GET /profile-storage` намеренно проверяет и override, и fallback.
Он должен сохранить эти cases, но не открывать fallback dev-базу: DB
инициализируется на безопасном локальном override, а удаление override допустимо
только для вызова resolver endpoint после инициализации. Весь env обязательно
восстанавливается в `afterEach`.

Отдельно включить в path-related аудит:

- `tests/unit/data-dir.test.js` — непосредственно проверяет backend
  `getDataDir()` и временно меняет `MULTIMANAGER_DATA_DIR`/`APPDATA`; он обязан
  восстанавливать env общего bootstrap;
- `tests/unit/app-data-dir.test.js` — проверяет Electron
  `canonicalUserData()` и порядок `app.setPath('userData', ...)`; БД не открывает
  и env не меняет, поэтому изменение не ожидается, но тест должен входить в
  targeted regression run;
- `tests/unit/core-manager.test.js` — проверяет передачу
  `MULTIMANAGER_DATA_DIR` из Electron `userData` в backend child process; также
  включить в targeted regression run без изменения, если контракт проходит.

Менять эти файлы только там, где новая централизованная изоляция выявляет
конфликт lifecycle или утечку env/DB. Не переписывать независимые тесты.

## Затрагиваемые файлы

Обязательные:

- `vitest.config.js` — регистрация раннего setup;
- новый `tests/helpers/test-data-dir.js` — единая реализация temp isolation;
- новый setup/teardown файл внутри `tests/`, если lifecycle не следует держать
  в helper;
- `src/db/index.js` — test-only fail-safe;
- новый dependency-free guard рядом с `src/db/index.js` либо минимальное
  расширение `src/core/data-dir.js` для общего side-effect-free fallback
  resolver; допустимо только ради проверки до импорта logger и устранения
  дублирования platform-логики;
- `package.json` — зафиксированные Vitest scripts для `test`, `test:api` и
  `test:all`, без прямого `node` и двойного запуска API suite;
- новый regression test изоляции, например
  `tests/unit/test-data-isolation.test.js`.

Условные:

- перечисленные выше тесты, вручную меняющие env или использующие singleton DB,
  только для корректного restore/close lifecycle.
- `tests/unit/executor-runlog.test.js` и `tests/unit/logger.test.js` — добавить
  локальный `MULTIMANAGER_DATA_DIR` и полное восстановление env;
- `tests/unit/internal-profiles.test.js` — согласовать `beforeEach`, DB и
  extension paths с локальным `MULTIMANAGER_DATA_DIR`;
- `tests/integration/api-real.test.js` менять только если общий Vitest setup
  выявит реальный lifecycle-конфликт; отдельный bootstrap в файл не добавлять.
- `tests/unit/app-data-dir.test.js` и `tests/unit/core-manager.test.js` менять
  только при выявленной регрессии соответствующего path/env контракта.
- все тесты с неточным восстановлением `APPDATA` из списка корректирующего
  раздела — обязательное симметричное restore при `undefined`.
- `src/core/data-dir.js` и `tests/unit/data-dir.test.js` — обязательный
  fail-closed абсолютный fallback без cwd-relative результата;
- `tests/unit/test-data-isolation.test.js` — перенести helper lifecycle cases в
  child processes, исправить safe override case и убрать все динамические test
  files из worktree;
- `tests/setup/test-data-isolation.setup.js` — удалить SIGINT/SIGTERM listeners,
  сохранив однократный exit/beforeExit cleanup.

Не изменять прочие production modules. Допустимое расширение за пределы
`src/db/index.js` ограничено общим side-effect-free resolver/guard из списка
выше; бизнес-логика и production path contract не меняются.

## Порядок реализации

Сначала исправить замечания обоих корректирующих разделов. Для текущей версии
порядок: fail-closed production fallback → child-only helper lifecycle tests →
direct-Node safe override test → удаление signal interception → перенос всех
динамических child artifacts из worktree. Затем повторно проверить ранее
исправленные sentinel, ранний guard, ownership, CWD, concurrency и env restore.
Только после этого выполнять полную автоматическую и ручную проверку ниже.

1. Зафиксировать исходный дефект scripts: `api-real.test.js` входит в
   `tests/**/*.test.js`, требует Vitest runner, но `test:api` запускает его через
   `node`, а `test:all` пытается выполнить его повторно.
2. Добавить падающий regression test: «пользовательский» каталог с sentinel DB
   остаётся byte-for-byte/логически неизменным после запуска дочернего test
   process.
3. Реализовать общий helper создания, установки, восстановления и безопасного
   удаления test data dir.
4. Подключить ранний Vitest setup и корректный teardown с закрытием singleton
   DB.
5. Перевести `test:api` на targeted Vitest invocation и привести `test:all` к
   одному полному `vitest run --reporter=verbose` без повторного API запуска.
6. Запустить targeted path-contract tests: `data-dir.test.js`,
   `app-data-dir.test.js` и `core-manager.test.js`.
7. Добавить test-only fail-safe в `src/db/index.js`.
8. Проверить и при необходимости исправить тесты, локально меняющие env/data
   dir, чтобы они восстанавливали состояние и не конфликтовали с bootstrap.
   Обязательно исправить `executor-runlog.test.js`, `logger.test.js` и первый
   DB-backed блок `internal-profiles.test.js` согласно разделу 5.
9. Запустить targeted regression tests.
10. Запустить `npm test`, `npm run test:api` и `npm run test:all` из корня.
11. Проверить поддерживаемый запуск из другой рабочей директории абсолютным
    путём к npm/project или прямым вызовом Vitest config. Во всех случаях
    sentinel dev-базы должен остаться неизменным.
12. Выполнить lint и повторный поиск опасных `initDatabase()` без setup.

## Обязательные автоматические проверки

### Helper

1. Создаёт абсолютный уникальный каталог внутри `os.tmpdir()`.
2. Два вызова/процесса не получают одинаковый путь.
3. Устанавливает `MULTIMANAGER_DATA_DIR` до инициализации БД.
4. Восстанавливает исходное значение env.
5. Cleanup идемпотентен.
6. Cleanup отказывается рекурсивно удалять путь вне системного temp или без
   ожидаемого prefix.

### Изоляция

1. Создать отдельный fake user data dir и инициализировать в нём БД с profile
   sentinel, уникальным именем и связанным proxy/system config.
2. Запустить test child process с `APPDATA`/fallback, указывающим на fake user
   dir, но без ручного `MULTIMANAGER_DATA_DIR` от вызывающего теста.
3. Bootstrap должен перенаправить тест в собственный temp data dir.
4. После завершения sentinel profile, proxy binding и system config остаются
   неизменными.
5. Файлы `app.db`, `app.db-wal` и `app.db-shm` fake user dir не получают
   тестовых изменений. Для сравнения корректно checkpoint/закрыть SQLite перед
   snapshot; не полагаться только на hash открытого WAL-файла.
6. Тестовый profile storage/log/extension artifact создаётся только под test
   temp directory.

### Fail-safe

1. Test marker + отсутствующий `MULTIMANAGER_DATA_DIR` → `initDatabase()`
   завершается понятной ошибкой до открытия fallback DB.
2. Test marker + относительный override → ошибка.
3. Test marker + override, resolved к fallback user path → ошибка.
4. Test marker + безопасный абсолютный temp path → БД создаётся.
5. Без test marker production fallback остаётся прежним.
6. Проверки fail-safe выполнять в изолированных child processes либо после
   `vi.resetModules()` с гарантированным восстановлением env; singleton DB не
   должен протекать между cases.

### Entry points и CWD

1. `npm test` не меняет sentinel dev DB.
2. `npm run test:api` не меняет sentinel dev DB.
3. `npm run test:all` не меняет sentinel dev DB.
4. Поддерживаемый test entry point, запущенный при `cwd` вне repository root,
   всё равно использует system temp, а не cwd-relative directory.
5. Два параллельных test processes используют разные SQLite paths.

## Автоматическая проверка

Из корня проекта:

```text
npx vitest run tests/unit/test-data-isolation.test.js
npx vitest run tests/unit/data-dir.test.js tests/unit/app-data-dir.test.js tests/unit/core-manager.test.js
npx vitest run tests/unit/internal-profiles.test.js tests/unit/executor-runlog.test.js tests/unit/logger.test.js
npm test
npm run test:api
npm run test:all
npm run lint
```

Для CWD-регрессии запускать команду из временного каталога, передавая абсолютный
путь к локальному Vitest/npm project. Не устанавливать глобальные пакеты и не
зависеть от shell-specific `cd` внутри package script.

После каждого сценария проверить содержимое sentinel DB отдельным закрытым
`better-sqlite3` connection.

## Ручная проверка

1. Закрыть MultiManager, сделать обычную резервную копию текущего `app.db` как
   дополнительную страховку только для первой проверки реализации.
2. Запустить приложение, убедиться, что настроенные профили, proxy bindings,
   имена, кошельки, расширения и пути присутствуют; закрыть приложение.
3. Выполнить `npm test`, затем открыть приложение и проверить те же данные.
4. Повторить после `npm run test:api` и `npm run test:all`.
5. Запустить поддерживаемую test-команду из другой рабочей директории и снова
   проверить данные.
6. Намеренно вызвать падение теста и `Ctrl+C`; после этого пользовательская БД
   всё равно должна быть цела. В system temp может остаться тестовый каталог —
   это допустимая утечка мусора, но не данных пользователя.
7. При необходимости удалить только подтверждённые каталоги с test prefix из
   system temp. Не включать массовую очистку temp в реализацию задачи.

## Риски и trade-offs

### Backup/restore отвергнут

Restore не гарантируется при crash, `Ctrl+C` или выключении процесса. SQLite WAL
требует согласованного snapshot, а параллельно открытое приложение может внести
изменения между backup и restore. Восстановление способно затереть эти изменения.
Изоляция устраняет саму возможность повреждения пользовательской БД.

### Реальные данные как fixtures отвергнуты

Они содержат секреты, делают тесты зависимыми от конкретной машины и всё равно
подвергаются `DELETE`/`UPDATE`. Fixtures должны быть синтетическими и создаваться
в test data dir.

### Singleton DB и module cache

`src/db/index.js` хранит connection в module-level переменной. Смена env после
первого `initDatabase()` не перенаправляет уже открытую БД. Поэтому bootstrap
обязан выполняться до импорта приложения, а тесты, меняющие путь, обязаны
закрывать DB и сбрасывать modules там, где это необходимо.

### Параллельность

Общий фиксированный test directory приведёт к блокировкам SQLite, взаимному
удалению данных и flaky tests. Требуются уникальные каталоги на независимый
процесс/worker.

### Cleanup на Windows

Открытый `better-sqlite3` handle может помешать удалению каталога. Сначала
закрывать singleton DB, затем удалять temp path. Безопасность dev-данных не
должна зависеть от успешного удаления тестового мусора.

### Тесты resolver-а

`tests/unit/data-dir.test.js` намеренно удаляет override для проверки fallback.
Это допустимо, пока он не вызывает `initDatabase()` в таком состоянии и всегда
восстанавливает общий test env.

`tests/unit/app-data-dir.test.js` относится к Electron canonical `userData`, но
не меняет env и не открывает SQLite. `tests/unit/core-manager.test.js` закрепляет
передачу canonical `userData` в `MULTIMANAGER_DATA_DIR` backend-процесса. Оба
теста обязательны в targeted проверке, однако сами по себе не являются причиной
повреждения dev-базы.

## Критерии приёмки

- Ни один поддерживаемый test entry point не открывает пользовательский
  `%APPDATA%/MultiManager/app.db` или platform equivalent.
- Профили и связанные настройки пользователя после тестов идентичны исходным.
- Гарантия сохраняется при assertion failure и `Ctrl+C`; cleanup temp dir может
  не выполниться, но dev DB не затрагивается.
- Vitest setup выполняется до imports application modules.
- API integration tests получают общий test data-dir helper через Vitest
  `setupFiles`.
- `test:api` выполняется только через targeted Vitest invocation; прямого
  запуска Vitest test file через `node` нет.
- `test:all` выполняет полный suite ровно один раз и не дублирует
  `api-real.test.js`.
- Test runtime без safe override падает до открытия SQLite.
- Test runtime без safe override не создаёт в fallback user dir даже каталоги
  логов или `core.log`: guard срабатывает до импорта модулей с filesystem side
  effects.
- Sentinel regression использует фактический platform fallback path и краснеет
  при отключённом bootstrap.
- Пути тестов абсолютные и не зависят от `process.cwd()`.
- CWD regression действительно запускает child с внешним temp `cwd` и проверяет
  его внутри дочернего процесса.
- Параллельные test processes не делят один data directory.
- Конкурентность проверяется одновременно живыми child processes, а не
  последовательными `spawnSync`.
- Унаследованный чужой `mm-test-*` не переиспользуется и не удаляется новым
  process/worker.
- На worker зарегистрирован максимум один lifecycle handler каждого события;
  многократное выполнение `setupFiles` не накапливает listeners.
- Тесты logger/executor/internal profiles используют собственные локальные
  `MULTIMANAGER_DATA_DIR`, восстанавливают env и не очищают общий каталог worker.
- Все изменяемые env восстанавливаются точно: исходное отсутствие переменной
  восстанавливается через `delete`, а не присваивание `undefined`.
- Tests helper напрямую проверяют `restoreEnv()` и точный результат повторного
  cleanup; tautological assertions отсутствуют.
- Production/dev запуск без test marker по-прежнему использует штатный data dir.
- Production fallback всегда абсолютный; при отсутствии системного home/appData
  resolver падает и никогда не использует cwd.
- Helper lifecycle tests не изменяют private state активного Vitest setup и не
  оставляют собственные temp directories.
- Safe absolute override проверяется прямым Node child без Vitest bootstrap и
  используется без подмены другим каталогом.
- Test setup не регистрирует SIGINT/SIGTERM listeners; штатная семантика Ctrl+C
  не зависит от cleanup helper.
- Child-process regression tests не создают test/config artifacts в worktree и
  гарантированно завершают/очищают дочерние процессы и temp roots в `finally`.
- Нет реальных аккаунтов, паролей, proxy credentials, wallets или cookies в
  test fixtures и логах.
- Targeted isolation tests, `npm test`, `npm run test:api`, `npm run test:all` и
  lint проходят.
