# TASK — завершение исправлений BrowserRuntime boundary

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260917-01 |
| Редакция | 2 |
| Статус | Согласована, готова к выполнению |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `0e76acc` |
| Репозиторий | `stalckerChain/WebMultiManager` |
| Предыдущий result | `0e76acc` не принят: AC-01, AC-03, AC-05 и AC-06 не доказаны/нарушены |

TASK SHA передаётся после публикации. Разработчику разрешено commit/push реализации и доработок только этой задачи в `origin/main`, затем сообщить полный result SHA. Не включать чужие изменения, не менять критерии, не начинать следующую задачу и не заявлять проверку успешной без фактического запуска.

## 2. Цель и граница результата

WMM-20260912-01 выделила `BrowserRuntime` и `BrowserLifecycleService`; WMM-20260917-01 должна довести эту границу до корректного, проверенного состояния. После этой редакции browser process lifecycle остаётся в runtime, DB compatibility projection и public DTO остаются в lifecycle service/router, а normal stop, crash и startup recovery не оставляют ложных runtime-status или гонок.

Это задача завершения уже согласованного scope, не новая архитектура. Не добавлять `LocalXvfbRuntime`, noVNC, stream gateway, DB-backed `browser_instances`/`profile_leases`, persistent OS-process recovery, schema migration, redesign executor/scheduler, зависимости или version bump.

## 3. Что уже сделано и что осталось неверным

Подтверждено в `0e76acc`:

- `GET /api/browser/:id/status` делегирован lifecycle service и больше не подставляет `profileId` вместо instance ID.
- CommonJS syntax `src/index.js` больше не содержит top-level `await`.
- Start failure после перевода profile в `starting` получает попытку вернуть projection в `stopped`.
- Runtime содержит заготовку `onTerminalEvent`.

Но результат не закрывает задачу:

1. **Normal stop/exit race.** `CurrentProcessBrowserRuntime.stop()` переводит record в `stopping` и ждёт exit child. Обработчик child `exit` видит `stopping`, вызывает `_cleanupMonitored()` и удаляет record. После возврата в `stop()` код вызывает `markStopped()` на уже удалённом record. Реальный normal stop с child может завершиться `InstanceNotFoundError`.
2. **Повторные операции не идемпотентны.** После normal stop runtime удаляет record. Повторный `runtime.stop(instanceId)` и повторный `cleanup(instanceId)` не имеют устойчивого результата, хотя task требует safe repeated stop/cleanup внутри runtime/service. Внешний HTTP stop для уже остановленного profile может сохранять совместимый `409`.
3. **Crash projection не подключена.** Runtime формирует `onTerminalEvent`, но production factory не передаёт callback, а lifecycle service не регистрирует обработчик. Unexpected child error/exit удаляет instance из registry, но `profiles.status/pid` может остаться `running`.
4. **Startup ordering не соблюдён.** `runtime.reconcile()` запускается через `.then()`, после чего scheduler и HTTP server начинают запуск без ожидания. Требование — завершить reconcile до scheduler/server ready, а не только инициировать promise до них.
5. **Tests не доказывают critical paths.** Existing normal-stop test не содержит monitored child и не генерирует `exit`; test с названием repeated stop вызывает stop один раз. Tests lifecycle в основном structural, а router cleanup tests содержат `expect(true)`. Они не подтверждают AC.

## 4. Согласованное решение

### 4.1. Runtime state machine и cleanup

`CurrentProcessBrowserRuntime` сохраняет ownership child listeners, health timer, process group и registry. Для одного `browserInstanceId` должны различаться следующие terminal paths:

| Сценарий | Runtime state/cleanup | Projection |
|---|---|---|
| Normal `stop()` | `running -> stopping -> stopped`; child exit в `stopping` считается expected и не удаляет record до того, как `stop()` сформировал StopResult | lifecycle переводит profile в `stopped`, очищает PID, event `stopped` |
| Repeated runtime stop | возвращает устойчивый StopResult/terminal result без нового signal или exception из отсутствующего record | без повторного побочного эффекта |
| Explicit cleanup | допускается после terminal state; повторный cleanup безопасен | не меняет другой profile |
| Unexpected child `error`/`exit` | помечает именно свой record `failed`, освобождает свои listeners/timer/process resources, затем передаёт terminal event | lifecycle переводит только этот profile в `stopped`, очищает PID, публикует безопасный event |
| Start failure после reservation | scoped cleanup и failure result без record leak | lifecycle переводит тот же profile из `starting` в `stopped`, очищает PID, публикует event |
| Shutdown | блокирует новые starts, останавливает managed instances, ожидает bounded `Promise.allSettled`, затем очищает registry/timer | каждый managed profile получает terminal stopped projection до close DB |

Выбрать один последовательный механизм хранения terminal result для idempotency (например, terminal record до explicit cleanup либо bounded tombstone/result cache). Нельзя удалять record в event handler, пока незавершённый `stop()` ещё обращается к нему. Нельзя использовать global kill или cleanup другого instance.

### 4.2. Связь runtime и lifecycle

Runtime не импортирует DB, Express, router или WebSocket. Composition root создаёт runtime с явным `onTerminalEvent` callback либо lifecycle регистрирует callback через документированный runtime API. Callback должен быть подключён именно к singleton production runtime, а не только к test-constructed runtime.

Lifecycle service — единственный владелец `profiles.status/pid` transition и `broadcastStatus`. Нужен один внутренний helper для transition to stopped, безопасный при duplicate terminal notification, который:

1. получает profile и проверяет, что event относится к актуальному instance/profile, если identity ещё доступна;
2. пишет `status = stopped`, `pid = NULL`;
3. публикует безопасный status event без PID/CDP/VNC/paths;
4. пишет диагностический log без credentials/endpoints;
5. не меняет projection другого profile при late event.

При runtime start failure helper вызывается после reservation; при unexpected error/exit — через production callback; при normal stop/shutdown — через lifecycle-owned coordination. Нельзя скрывать DB update в `BrowserInstanceRegistry`.

### 4.3. Startup и shutdown

Перестроить entry point в явный async bootstrap flow, допустимый для CommonJS. Последовательность:

```text
init DB/config -> reset stale legacy projection -> await runtime.reconcile()
-> start scheduler -> create/listen HTTP server
```

Обработка ошибки reconcile должна быть явно ограничена: приложение либо логирует допустимое in-memory limitation и продолжает по согласованной policy, либо завершает старт; нельзя silently race scheduler/server with unresolved reconcile promise. Тест должен показать, что scheduler/server не стартуют до resolve/reject controlled reconcile promise. `node --check` и CommonJS compilation должны проходить.

Shutdown остаётся single-flight: повторный signal не запускает второй cleanup. Он ждёт runtime cleanup до DB close/process exit и не создаёт unhandled rejection.

### 4.4. HTTP/public contracts

`src/api/browser.js` — thin router. `GET /api/browser/:id/status` использует lifecycle service и возвращает только:

```json
{ "id": "...", "status": "running|starting|stopped|failed", "browser_instance_id": "uuid-or-null" }
```

`browser_instance_id` — реальный ID active registry instance, не `profileId`. Public start/status/events не возвращают PID, CDP/VNC endpoint, process args, stack trace или filesystem path. Trusted internal CDP access остаётся в runtime provider/service boundary и не переносится обратно в router.

## 5. План файлов

1. `src/runtime/current-process-runtime.js`: исправить expected-exit/stop ordering, terminal record/result lifecycle, idempotent stop/cleanup, scoped unexpected failure notification и shutdown consistency.
2. `src/runtime/browser-runtime.js` и `src/runtime/index.js` при необходимости: описать/прокинуть явный terminal event contract в production singleton без dependency cycle.
3. `src/services/browser-lifecycle.js`: принять terminal events, централизовать DB projection transitions, start-failure/normal-stop/shutdown handling и защиту от late/duplicate events.
4. `src/index.js`: CommonJS async bootstrap с awaited reconcile до scheduler/server ready; сохранить bounded shutdown.
5. `src/api/browser.js`: сохранить service-based status DTO и stable error mapping; не добавлять internal values в response.
6. `tests/unit/browser-runtime.test.js`, `tests/unit/browser-lifecycle.test.js`, `tests/unit/browser-cleanup.test.js`, `tests/unit/browser-start-await.test.js`, `tests/unit/browser-shutdown.test.js`, integration/API tests при необходимости: заменить placeholders и source-text assertions direct behavioral tests с fake child/runtime/DB/WebSocket/scheduler dependencies.
7. `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md`, `CHANGELOG.md`, `docs/API.md` при фактическом contract change: обновить только проверенную информацию, включить WMM-20260917-01 revision 2, result SHA, commands, exit codes/counts и residual limitations.

## 6. Обязательные тестовые сценарии

1. Normal stop с fake monitored child, который эмитит `exit` во время `_gracefulClose`: StopResult возвращён, record не читается после удаления, failed status не выставляется, resources очищены один раз.
2. Два independent instances: normal stop/failure/cleanup первого не меняет registry/projection/events второго.
3. Repeated runtime stop и repeated cleanup: no second signal, no `InstanceNotFoundError`, stable terminal result; отдельно проверить совместимый HTTP `409` для stopped profile.
4. Runtime start failure после `profiles.status = starting`: profile становится `stopped`, PID null, один safe event.
5. Unexpected `error` и `exit` production singleton runtime: callback действительно доходит до lifecycle; profile становится `stopped`, PID null; callback для foreign/late instance не меняет другой profile.
6. Status API для active instance возвращает его UUID; stopped profile — null; response/events не имеют PID, CDP, VNC, argv, path, stack.
7. Controlled async `reconcile()`: scheduler и `server.listen` не вызываются до завершения reconcile; failure policy проверена; entry point компилируется как CommonJS.
8. Shutdown: starts blocked, all managed instances settled, DB close после runtime cleanup, repeated signal/shutdown does not duplicate work or leak timer/handles.
9. Existing cookie, autologin, CDP, proxy, executor and API behavior затронутого scope не регрессирует; non-router production modules не импортируют `src/api/browser.js`.

## 7. Проверки

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-start-await.test.js tests/unit/browser-shutdown.test.js tests/unit/cdp-port-capture.test.js
npm test -- tests/unit/executor.test.js tests/unit/executor-queue.test.js tests/integration/profile-launch.test.js
npm test -- tests/integration/api-real.test.js tests/integration/websocket.test.js
npm --prefix gui run build
npm run lint
npm run typecheck
node --check src/index.js
node -e "const fs=require('fs'); new Function(fs.readFileSync('src/index.js','utf8')); console.log('CommonJS parse: OK');"
git diff --check
git diff --stat
git status --short
```

Не запускать production profiles/credentials, real CloakBrowser/Xvfb/VNC или migrations. Для любой недоступной проверки указать command, exit code, pass/fail/skip counts и объяснить baseline/environment delta. Не подменять отсутствующий test `expect(true)` или source-text check.

## 8. Acceptance criteria / Definition of Done

- [ ] AC-01: normal stop с actual child exit возвращает stable result без `InstanceNotFoundError`; expected exit не становится failed; repeated runtime stop/cleanup идемпотентны.
- [ ] AC-02: normal stop, unexpected error/exit, start failure и shutdown scoped: один instance не меняет другой; listeners, timers и process resources очищаются без leaks.
- [ ] AC-03: все terminal paths синхронизируют только свой `profiles.status = stopped` и `pid = NULL`, публикуют безопасный event; production singleton действительно подключён к terminal-event flow.
- [ ] AC-04: public start/status/event DTO используют реальный opaque `browser_instance_id`; PID/CDP/VNC/argv/path/stack не раскрыты; router не владеет process lifecycle.
- [ ] AC-05: CommonJS bootstrap await-ит reconcile до scheduler/server ready; reconcile limitation честно документирована; shutdown single-flight/bounded.
- [ ] AC-06: все перечисленные failure/concurrency/startup/API scenarios покрыты behavioral tests с injected doubles; критичные tests не являются placeholders/source-text assertions.
- [ ] AC-07: BrowserRuntime/service/router boundaries, temporary-runtime limitation и out-of-scope DB/Xvfb/lease/auth contracts сохранены; dependencies/schema/version не менялись.
- [ ] AC-08: docs/result/CHANGELOG соответствуют фактическому result SHA и выполненным commands; `git diff --check` clean; secrets/runtime artifacts отсутствуют.

## 9. Риски и откат

| Риск | Мера |
|---|---|
| Late exit удаляет record во время stop | Один owner terminal cleanup и test с actual child exit |
| Callback отсутствует в singleton | Composition-root test с production factory, не только new runtime в unit test |
| Async startup открывает server раньше reconcile | Controlled deferred-promise test bootstrap ordering |
| Duplicate terminal notifications портят profile projection | Idempotent lifecycle helper + two-profile/late-event tests |
| Tests маскируют defect | Не использовать placeholders, выполнить затронутые suite |

Откат — отдельный согласованный `git revert` result commit. Schema/data migrations нет.

## 10. Передача результата

Передать `READY_FOR_REVIEW`: task ID/revision, полный TASK SHA, branch, полный result SHA, перечень файлов, команды с exit code/counts, baseline delta, evidence AC-01…AC-08, ссылку на result report и ограничения. Координатор проверяет полный diff от TASK SHA до result SHA; до `ACCEPTED` задача не считается закрытой.
