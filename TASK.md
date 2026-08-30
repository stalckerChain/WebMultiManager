# TASK — Завершить fail-safe изоляцию тестовых данных

## Статус

Основная изоляция тестов реализована, но по результатам итогового статического
review задача пока не принята. Штатные Vitest scripts используют временный
`MULTIMANAGER_DATA_DIR`, однако защита распространяется не на все filesystem
потребители, а несколько regression-тестов имеют дефекты lifecycle и Windows
совместимости.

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

## Затрагиваемые файлы

Обязательные либо ожидаемые:

- `src/core/data-dir.js`;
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

Не менять бизнес-логику профилей, прокси, кошельков, расширений или production
формат данных. Не добавлять реальные пользовательские данные в fixtures.

## Порядок реализации

[x] Централизовать resolver/guard и устранить возможность filesystem side effect
   без безопасного test override.
[x] Исправить выбор валидного production home-кандидата.
[x] Обновить ownership model cleanup helper.
[x] Исправить Windows URL и lifecycle всех child-process regressions.
[x] Добавить перечисленные regression-тесты.
[x] Запустить targeted tests.
[x] Запустить все поддерживаемые test scripts и lint.
[x] Повторно проверить sentinel dev DB после каждого entry point.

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
- Все child processes имеют timeout, гарантированно завершаются и очищаются в
  `finally`.
- Два конкурентных процесса действительно живы одновременно и используют
  разные data dirs/SQLite paths.
- Cleanup удаляет только каталоги текущего owner; чужой или унаследованный
  `mm-test-*` остаётся нетронутым.
- Ни один regression test не пишет динамические файлы в repository worktree.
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
