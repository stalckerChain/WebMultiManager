# TASK — Завершить fail-safe изоляцию тестовых данных

## Статус

Основная изоляция тестов реализована. Разработчик выполнил предыдущую коррекцию
в коммите `d57704d`: общий guard, production fallback resolver и ownership
cleanup исправлены. Полный статический review коммита подтвердил основную
защиту, но обнаружил оставшиеся дефекты regression-инфраструктуры. Задача пока
не принята до выполнения раздела «Коррекция после review `d57704d`» целиком.

Review выполнялся только чтением кода: тесты архитектором не запускались.
Разработчику необходимо устранить все пункты ниже одним проходом и выполнить
указанные проверки.

## Цель

Любой test runtime должен либо использовать собственный безопасный абсолютный
каталог внутри `os.tmpdir()`, либо завершаться ошибкой **до любого обращения к
реальному пользовательскому data dir**. Гарантия относится не только к SQLite,
но и к логам, расширениям, профилям и другим файлам приложения.

## Обязательные исправления

### 1. Централизовать test-runtime guard для всех потребителей data dir

Сейчас `assertSafeTestDataDir()` защищает инициализацию SQLite, но
`getDataDir()` напрямую используют logger, extensions и другие модули. Поэтому
Vitest/test child без bootstrap может создать `logs`, `core.log`, каталоги
расширений или другие артефакты в настоящем `%APPDATA%/MultiManager` ещё до DB
guard либо вообще без вызова `initDatabase()`.

Требования:

- fail-safe должен находиться в общем пути разрешения рабочего data dir — в
  `src/core/data-dir.js` либо в вызываемом им dependency-free guard;
- при `process.env.VITEST` или `MULTIMANAGER_TEST_ISOLATION === '1'` отсутствие
  `MULTIMANAGER_DATA_DIR` должно приводить к понятной ошибке;
- относительный override, override вне `os.tmpdir()` и override, совпадающий с
  production fallback, должны отклоняться;
- ошибка должна возникать до `mkdir`, открытия логов, SQLite, extensions и
  любых других filesystem side effects;
- проверка в `src/db/index.js` может остаться вторым рубежом, но не должна быть
  единственной защитой и не должна дублировать platform resolver;
- production/dev runtime без test marker сохраняет прежний контракт.

`getFallbackDataDir()` должен оставаться side-effect-free. Если он нужен для
контрактных тестов production fallback, такие тесты должны запускаться с
очищенными test markers, предпочтительно в отдельном Node child process.

Добавить regression-сценарии:

1. Test marker без override → прямой импорт/использование logger бросает ошибку,
   fallback root остаётся полностью пустым.
2. Test marker без override → операция с extensions бросает ошибку, fallback
   root остаётся пустым.
3. Test marker с безопасным абсолютным temp override → logger, extensions и DB
   работают только внутри override.
4. Отключение Vitest `setupFiles` приводит к fail-closed ошибке, а не к записи в
   пользовательский каталог.

### 2. Исправить production fallback resolver и полноценно покрыть его тестами

Конструкция `process.env.HOME || process.env.USERPROFILE` выбирает первый
непустой кандидат до проверки абсолютности. На Windows невалидный/относительный
`HOME` сейчас может перекрыть валидный абсолютный `USERPROFILE`.

Требования:

- Windows: сначала использовать валидный абсолютный `APPDATA`;
- при отсутствии `APPDATA` выбрать валидный абсолютный системный home из
  поддерживаемых кандидатов и построить `AppData/Roaming/MultiManager`;
- невалидный `HOME` не должен блокировать валидный `USERPROFILE`, и наоборот;
- macOS/Linux также должны выбирать валидный абсолютный home-кандидат;
- если валидного абсолютного root нет, бросать понятную ошибку;
- ни один fallback не должен зависеть от `process.cwd()`.

В `tests/unit/data-dir.test.js` или child-process regression покрыть:

1. Абсолютный override.
2. Относительный override → ошибка.
3. Абсолютный `APPDATA` → штатный Windows path.
4. Нет `APPDATA`, невалидный `HOME`, валидный `USERPROFILE` → корректный
   абсолютный fallback.
5. Нет `APPDATA`, валидный `HOME`, невалидный/отсутствующий `USERPROFILE` →
   корректный fallback.
6. Нет ни одного валидного абсолютного кандидата → ошибка.
7. Результат не меняется при разных `cwd`.

Тесты resolver не должны временно снимать защиту внутри активного Vitest worker
и тем самым открывать доступ к реальному data dir. Использовать изолированные
child processes с явно заданным env.

### 3. Исправить Windows file URL в lifecycle regression

В `tests/unit/test-data-isolation.test.js` нельзя формировать URL как
`file://${absolutePath}`. Для Windows path это даёт неверный вид
`file://C:/...`.

Требования:

- использовать `pathToFileURL(absolutePath).href` из `node:url`;
- query string для повторного импорта добавлять к корректному URL;
- удалить неиспользуемый динамический import helper, если он действительно не
  участвует в проверке;
- lifecycle test должен быть переносимым между Windows, Linux и macOS.

### 4. Сделать lifecycle дочерних процессов аварийно-безопасным

Конкурентный regression сейчас не имеет полного watchdog/teardown. Ошибка
запуска или зависание одного child может оставить второй процесс, barrier и
временные каталоги. `runChildVitest()` и внешний CWD-сценарий также очищают temp
только по успешному пути.

Требования для каждого child-process helper/scenario:

- создание временных каталогов и запуск child обернуть в `try/finally`;
- для `spawn` добавить обработчики `error` и `close`;
- установить конечный timeout/watchdog;
- при timeout или ошибке завершить все ещё живые child processes;
- дождаться их завершения перед удалением каталогов;
- удалять temp project, external CWD и barrier в `finally`, включая assertion
  failure;
- `spawnSync` также должен иметь timeout;
- диагностический stdout/stderr сохранять в assertion message;
- не создавать динамические test/config files внутри worktree.

Конкурентный тест обязан доказать, что два процесса одновременно достигли
barrier, одновременно были живы и получили разные owned data dirs/SQLite paths.
Последовательные процессы не удовлетворяют этому критерию.

### 5. Не разрешать удаление чужого temp-каталога через explicit cleanup

`cleanupTestDataDir(targetDir)` сейчас при явном `targetDir` фактически
проверяет только размещение под `os.tmpdir()` и префикс `mm-test-*`. Это
позволяет удалить каталог, созданный другим worker/process, несмотря на
заявленный ownership contract.

Требования:

- cleanup может рекурсивно удалять только каталог, ownership которого доказан
  для текущего process/worker;
- одного пути под temp и правильного basename недостаточно;
- допустимые варианты: process-local registry созданных каталогов, ownership
  token либо эквивалентная проверяемая модель;
- унаследованный `mm-test-*` нельзя переиспользовать или удалять;
- повторный cleanup собственного каталога должен быть идемпотентным;
- попытка explicit cleanup безопасного по форме, но чужого каталога должна
  возвращать отказ/бросать контролируемую ошибку и не менять его содержимое.

Добавить child regression: parent создаёт sentinel в `mm-test-*`, child
получает путь через env и explicit cleanup attempt; child выбирает собственный
каталог, parent sentinel и каталог остаются на месте.

## Коррекция после review `d57704d`

Тесты во время review не запускались. Замечания ниже получены чтением кода и
являются единым обязательным набором работ, а не независимыми пожеланиями.

### 6. Не передавать `file:` URL в Vitest `setupFiles`

В `runChildVitest()` значение `setupFiles` формируется через
`pathToFileURL(...).href`. Vitest может принимать module specifiers в разных
контекстах, однако установленный Vitest 3 нормализует `setupFiles` через свой
filesystem resolver (`resolveModule(...) ?? path.resolve(root, value)`). Поэтому
полагаться на интерпретацию `file:///C:/...` как URL в сгенерированном config
нельзя: на Windows значение может быть обработано как filesystem path и
bootstrap не будет найден.

Исправление:

- в сгенерированном Vitest config передавать абсолютный filesystem path:
  `path.resolve(...).replace(/\\/g, '/')`;
- вставлять путь в config через безопасную сериализацию, не собирать escaping
  вручную;
- `pathToFileURL()` оставить только для настоящего динамического `import()` в
  lifecycle regression;
- проверить, что sentinel, ownership и остальные сценарии через
  `runChildVitest()` действительно выполняют setup, а не завершаются до теста из
  ошибки загрузки config/setup.

### 7. Дожидаться реального завершения child process tree

Текущий `waitForChild()` при watchdog timeout вызывает `child.kill()` и сразу
завершает Promise, не ожидая события `close`. Внешний `finally` ждёт не более
пяти секунд, после чего удаляет temp roots даже если процесс ещё жив. На Windows
Vitest может оставить собственные worker-процессы после завершения только
родительского Node process.

Исправление:

- timeout должен инициировать завершение всего process tree, а не только
  отправить сигнал верхнему процессу;
- перед реализацией проверено: `npm ls tree-kill --depth=0` возвращает
  `tree-kill@1.2.2`, пакет уже находится в `dependencies` и lockfile;
- использовать существующий `tree-kill` как единый cross-platform механизм;
  на Windows он завершает дерево через `taskkill /PID <pid> /T /F`, а прямой
  shell command из строк не собирать;
- не менять `package.json`/`package-lock.json` и не добавлять новую dependency;
- Promise child helper завершается только после подтверждённого `close`;
- после kill дождаться завершения всех созданных children/workers до удаления
  config, test files, barrier и temp roots;
- если дерево процессов не удалось завершить за teardown timeout, regression
  должен падать с понятной диагностикой и не сообщать об успешном cleanup;
- обработать `error`, `exit` и `close` без двойного resolve и гонок listeners;
- stdout/stderr и причина timeout/kill должны сохраняться в assertion message.

### 8. Согласовать внутренние и внешние timeout

Сейчас concurrent child watchdog равен 30 секундам при timeout самого теста 20
секунд. CWD `spawnSync` также допускает 30 секунд при timeout теста 15 секунд.
Внешний Vitest timeout может сработать раньше, чем helper перейдёт в `finally` и
закончит cleanup.

Исправление:

- timeout каждого child должен быть короче timeout содержащего его теста;
- оставить явный запас на kill process tree, ожидание `close` и filesystem
  cleanup;
- не использовать синхронный child timeout, превышающий timeout теста;
- значения вынести в понятные constants/helper contract, чтобы они не
  рассинхронизировались снова.

### 9. Применить timeout и `finally` ко всем child/temp сценариям

В `tests/unit/test-data-isolation.test.js` часть `spawnSync` всё ещё запускается
без timeout. В sentinel, раннем DB guard, fallback collision, safe override и
production fallback сценариях некоторые `mkdtemp` каталоги удаляются только
после assertions. При зависании или первой упавшей проверке cleanup не
выполнится.

Исправление:

- провести полный аудит каждого `spawnSync()` и `spawn()` в файле;
- каждый child обязан иметь конечный timeout;
- каждый `mkdtempSync()` root должен удаляться в `finally`;
- DB connection должен закрываться во вложенном `finally` до удаления root;
- assertion failure, ошибка подготовки script/config и ошибка spawn не должны
  оставлять child, barrier или temp project;
- не создавать новый класс или отдельную подсистему: расширить существующий
  `runChildVitest()` и добавить рядом небольшой `runNodeChild()` с обязательными
  timeout, env normalization, stdout/stderr и cleanup;
- убрать ручные fallback `fs.rmSync()` из child scripts, если они обходят
  проверяемый ownership helper и маскируют его дефект.

### 10. Проверять extensions независимо от раннего импорта logger

Regression «импорт extensions без override» фактически повторяет logger test:
`src/api/extensions.js` сначала импортирует `../logger`, и исключение возникает
там до выполнения `getExtensionsDir()` или операции с extensions.

Исправление — использовать один конкретный механизм:

- выделить `getExtensionsDir()` в новый небольшой side-effect-free модуль
  `src/core/extensions-path.js`;
- модуль зависит только от `path` и `src/core/data-dir.js`, не импортирует
  logger, DB, Express или сам `src/api/extensions.js`;
- `src/api/extensions.js` импортирует этот helper и продолжает экспортировать
  `getExtensionsDir()` для совместимости существующих callers/tests;
- сохранить точный CommonJS-контракт:
  `const { getExtensionsDir } = require('../core/extensions-path')` и
  `module.exports.getExtensionsDir = getExtensionsDir`;
- отрицательный child regression импортирует напрямую
  `src/core/extensions-path.js` и вызывает `getExtensionsDir()`, поэтому ошибка
  гарантированно относится к data-dir guard, а не к импорту logger;
- не использовать module-cache mocking в child и не переводить весь logger в
  lazy import: это сложнее и затрагивает больше production-кода без пользы для
  данной гарантии;
- test marker без override должен упасть до создания extension directory;
- позитивный сценарий с safe temp override должен создать extension artifact
  только внутри override;
- отдельно подтвердить, что logger, extensions и DB не создают ничего в fake
  production fallback root.

### 11. Сделать resolver regressions корректными на macOS

`tests/unit/data-dir.test.js` сейчас для любой платформы кроме Windows ожидает
Linux path `.config/MultiManager`. На macOS production resolver возвращает
`Library/Application Support/MultiManager`, поэтому тесты не переносимы.

Исправление:

- формировать ожидаемый fallback отдельно для `win32`, `darwin` и остальных
  платформ;
- использовать один test helper для platform expectation, чтобы ветки APPDATA,
  HOME/USERPROFILE и CWD не расходились;
- Windows APPDATA priority проверять только на Windows либо вынести platform
  contract в чистую параметризуемую функцию и проверить все платформы;
- targeted resolver suite должен проходить на Windows, Linux и macOS без
  условно неверных ожиданий.

### 12. Актуализировать README и CHANGELOG после переноса guard

В обоих файлах нужно изменить конкретные устаревшие места:

- `README.md`, блок Test Isolation: заменить «test-only fail-safe в
  `src/db/index.js`» на «централизованный fail-safe в `src/core/data-dir.js` с
  дополнительным DB guard в `src/db/test-data-guard.js`»;
- там же обновить список файлов, добавив фактически участвующие
  `src/core/data-dir.js` и `src/db/test-data-guard.js`;
- `CHANGELOG.md`, подпункт `Fail-safe src/db/index.js`: описать общий первый
  рубеж в `src/core/data-dir.js` и точную дополнительную проверку DB path;
- удалить утверждение «14 тестов» полностью; не заменять его на `21+` или другой
  счётчик, поскольку точное количество снова устареет;
- в списке файлов CHANGELOG добавить общий resolver/guard и новый
  `src/core/extensions-path.js`, если он создан по пункту 10.

Не переписывать весь README/CHANGELOG и не добавлять новый раздел: требуется
минимальная коррекция существующего блока без заявления о гарантиях, которые не
покрыты прошедшими regression-тестами.

## Затрагиваемые файлы

Обязательные либо ожидаемые:

- `src/core/data-dir.js`;
- новый `src/core/extensions-path.js` — side-effect-free resolver extension
  directory по пункту 10;
- `src/db/test-data-guard.js`;
- `src/db/index.js` — только для устранения дублирования/сохранения второго
  рубежа защиты;
- `tests/helpers/test-data-dir.js`;
- `tests/setup/test-data-isolation.setup.js` — только если потребуется
  согласовать ownership/lifecycle;
- `tests/unit/data-dir.test.js`;
- `tests/unit/test-data-isolation.test.js`;
- targeted tests logger/extensions, если regression логичнее разместить рядом с
  ними.
- `README.md` и `CHANGELOG.md` — только актуализация расположения общего guard и
  фактически проверяемых гарантий.

Не менять бизнес-логику профилей, прокси, кошельков, расширений или production
формат данных. Не добавлять реальные пользовательские данные в fixtures.

## Порядок реализации

1. Исправить тип значения `setupFiles` в `runChildVitest()` и доказать, что
   bootstrap действительно выполняется.
2. Переработать child-process helper: process-tree termination, подтверждённый
   `close`, единый timeout contract и диагностика.
3. Перевести все child/temp сценарии на обязательные timeout и `finally`.
4. Исправить независимый extensions regression и позитивный safe-override
   сценарий для logger/extensions/DB.
5. Исправить macOS expectations resolver suite.
6. Актуализировать README/CHANGELOG.
7. Запустить targeted tests.
8. Запустить все поддерживаемые test scripts и lint.
9. Повторно проверить sentinel dev DB после каждого entry point.

## Автоматическая проверка

Из корня проекта:

```text
npx vitest run tests/unit/test-data-isolation.test.js
npx vitest run tests/unit/data-dir.test.js tests/unit/app-data-dir.test.js tests/unit/core-manager.test.js
npx vitest run tests/unit/logger.test.js tests/unit/extensions.test.js tests/unit/internal-profiles.test.js
npm test
npm run test:api
npm run test:all
npm run lint
```

Отдельно выполнить поддерживаемый запуск Vitest из внешнего временного `cwd` с
абсолютными путями к binary/config. Проверить отсутствие оставшихся child
processes, barrier-файлов, временных config/test artifacts и новых файлов в
worktree.

## Критерии приёмки

- Test runtime без безопасного override падает до любых filesystem side
  effects, независимо от того, первым используется DB, logger или extensions.
- Реальный platform fallback data dir не создаётся и не изменяется при
  ошибочном test entry point.
- Штатный test bootstrap назначает абсолютный уникальный каталог внутри
  `os.tmpdir()` до импортов application modules.
- Production/dev runtime без test marker использует прежний абсолютный data
  dir и не зависит от `cwd`.
- Валидный `USERPROFILE` используется, даже если `HOME` задан, но невалиден;
  эквивалентный контракт действует для остальных home-кандидатов.
- Lifecycle regression работает на Windows через `pathToFileURL()`.
- Vitest `setupFiles` получает абсолютный filesystem path, а не `file:` URL;
  `pathToFileURL()` используется только для динамического `import()`.
- Все child processes имеют timeout, гарантированно завершаются и очищаются в
  `finally`.
- Child watchdog дожидается подтверждённого `close` всего запущенного process
  tree; temp roots не удаляются под ещё работающим процессом.
- На Windows дерево Vitest завершается через уже установленный `tree-kill`
  (`taskkill /T /F` внутри библиотеки), без shell-built command и новой
  dependency.
- Внутренний child timeout всегда короче внешнего Vitest test timeout и оставляет
  запас на teardown.
- Два конкурентных процесса действительно живы одновременно и используют
  разные data dirs/SQLite paths.
- Cleanup удаляет только каталоги текущего owner; чужой или унаследованный
  `mm-test-*` остаётся нетронутым.
- Ни один regression test не пишет динамические файлы в repository worktree.
- Все `spawn`/`spawnSync` в isolation regression имеют конечный timeout, а все
  созданные temp roots удаляются из `finally`.
- Extensions regression достигает extension path operation независимо от
  раннего logger import и проверяет отрицательный и положительный сценарии.
- `getExtensionsDir()` вынесен в `src/core/extensions-path.js`, а API-модуль
  сохраняет прежний экспорт для обратной совместимости.
- README/CHANGELOG не содержат точного либо приблизительного счётчика isolation
  tests; описывают проверяемые сценарии, а не их количество.
- Resolver expectations корректны отдельно для Windows, macOS и Linux.
- После `npm test`, `npm run test:api` и `npm run test:all` пользовательские
  профили, proxy bindings, имена, кошельки, настройки и расширения остаются без
  изменений.
- Все targeted tests, полный suite и lint проходят.
- В test fixtures и логах отсутствуют реальные аккаунты, proxy credentials,
  wallets, cookies и другие пользовательские секреты.

## Ограничения и риски

- Backup/restore пользовательской SQLite не использовать: crash, WAL и
  параллельно открытое приложение делают восстановление ненадёжным и способным
  затереть новые данные.
- Безопасность пользовательских данных не должна зависеть от успешного удаления
  тестового мусора. Приоритет: fail-closed до обращения к production path;
  cleanup — отдельная вторичная гарантия.
- Перед удалением temp directory закрывать singleton `better-sqlite3` connection,
  иначе Windows может удерживать `app.db`, WAL или SHM.
- Не ослаблять production path validation ради удобства тестов.
