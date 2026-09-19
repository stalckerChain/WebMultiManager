# TASK — окончательное завершение BrowserRuntime boundary

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260917-01 |
| Редакция | 3 |
| Статус | Согласована, готова к выполнению |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `7fba36b` |
| Репозиторий | `stalckerChain/WebMultiManager` |
| Предыдущий result | `7fba36b` не принят: AC-03, AC-06 и AC-08 нарушены; остальные AC требуют повторной proof-level проверки |

TASK SHA передаётся после публикации. Разрешены commit/push только реализации этой задачи в `origin/main`. Не включать чужие изменения, не менять scope/acceptance criteria, не начинать следующую задачу, не менять dependencies/lock files/version/schema и не выдавать заглушку за test.

## 2. Итог, который должен быть получен

После выполнения должен существовать один проверяемый lifecycle contract для каждого `browserInstanceId`:

```text
start reservation -> running -> stopping -> stopped -> cleanup
                      |                 |
                      +-> failed -------+
```

`BrowserRuntime` владеет process child/listeners/timers/registry и не импортирует Express, DB или router. `BrowserLifecycleService` владеет legacy DB projection `profiles.status/pid`, safe WebSocket status events и public DTO. Router только адаптирует HTTP к service. Все manual, trusted automation, runtime crash и graceful shutdown используют один production composition root; нельзя иметь route-only wiring и отдельный lifecycle path в `runtime-provider`.

На terminal path profile получает ровно безопасный итог: `status = stopped`, `pid = NULL`, event без PID/CDP/VNC/argv/path/stack. Event старого instance не должен менять state нового instance с тем же `profileId`. Runtime остаётся temporary `CurrentProcessBrowserRuntime`; LocalXvfb/noVNC, DB leases/instances, persistent process recovery, schema migrations, auth/TLS и executor redesign не входят в задачу.

## 3. Подтверждённое состояние и дефекты `7fba36b`

Сделано и должно быть сохранено:

- `CurrentProcessBrowserRuntime` разделяет expected exit в `stopping` и unexpected exit;
- CommonJS entry point обёрнут в async bootstrap и синтаксически корректен;
- status route использует `BrowserLifecycleService.getStatus()` и возвращает actual active `browser_instance_id`;
- terminal result cache введён для повторного runtime stop.

Но задача не закрыта по следующим причинам.

### 3.1. Production terminal-event wiring неполно и небезопасно

`src/browser-composition.js` назначает `runtime.onTerminalEvent` только когда кто-то вызвал `createBrowserLifecycleService()`, то есть лениво через browser HTTP routes. Runtime singleton уже используется startup/shutdown и trusted callers через `runtime-provider`; нельзя предполагать, что HTTP route был вызван до crash. Callback должен быть назначен в едином production composition/bootstrap до первого runtime start и перед scheduler/server ready.

Current handler получает `browserInstanceId`, но игнорирует его и сбрасывает profile только по `profileId`. Поздний event старого instance может остановить новый instance того же profile. Handler обязан перед mutation доказать, что event принадлежит current managed instance: active registry record для `profileId` существует и имеет такой же `browserInstanceId`, либо terminal event доставляется до удаления record и соответствует explicitly tracked terminal transition. Если identity не доказана, event логируется как stale и не меняет DB/event state.

### 3.2. Normal stop и shutdown обходят lifecycle projection

`runtime-provider.stopProfile()` напрямую вызывает runtime и обновляет DB без `broadcastStatus`; browser service `stop()` при этом не является единственным путём. `coordinatedShutdown()` в runtime завершает instances и очищает registry, но не передаёт lifecycle terminal transition, поэтому DB может остаться `running` до следующего restart reset.

Нужно убрать split ownership. Выбрать и реализовать один путь:

1. `BrowserLifecycleService.stop(profileId, owner)` выполняет runtime stop, затем единственный helper transition-to-stopped;
2. `runtime-provider.stopProfile()` становится thin trusted adapter этого service, а не дублирует DB logic;
3. router stop использует тот же service/adapter;
4. graceful shutdown получает managed instance snapshot, останавливает их scoped runtime operations и вызывает lifecycle transition для каждого подтверждённо остановленного profile до `closeDatabase()`;
5. expected normal stop event и explicit service transition не должны публиковать duplicate event или повторно менять state.

Если используется общий terminal callback для normal stop/shutdown, его event type/contract должен быть явным, а callback должен вызываться до уничтожения identity record. Runtime не должен писать DB сам.

### 3.3. Idempotency и terminal cache должны быть bounded и согласованы

`terminalResults` нельзя оставлять неограниченной Map до завершения процесса. Нужна ограниченная policy: cache очищается explicit cleanup и shutdown, а также имеет bounded size/TTL либо другой доказанный bounded lifecycle. Повторный `runtime.stop(instanceId)` до cleanup возвращает одинаковый terminal result без нового signal. Повторный `runtime.cleanup(instanceId)` возвращает `{ cleaned: true }` без exception. После cleanup поведение повторного stop должно быть явно определено и протестировано; внешний HTTP stop stopped profile сохраняет совместимый `409`, если это current API contract.

Normal stop с настоящим monitored child должен быть безопасен: child `exit` в state `stopping` удаляет listeners/health ownership, но не registry record, пока `stop()` не сформировал `StopResult`, записал terminal result и выполнил controlled cleanup. Cleanup/failure одного instance не трогает listeners, timer, record, projection или event другого.

### 3.4. Startup и shutdown ordering

CommonJS bootstrap должен оставаться единственным startup flow:

```text
init DB/config/token
-> reset stale legacy projection
-> construct production browser composition and wire terminal handler
-> await runtime.reconcile()
-> start scheduler
-> create/listen HTTP server
```

`reconcile()` обязан завершиться (resolve или policy-controlled reject) до scheduler start и `server.listen`; fire-and-forget promise запрещён. При допустимом in-memory reconcile failure нужно залогировать safe reason и продолжить только после catch; при fatal bootstrap failure server не начинает listen. SIGTERM/SIGINT остаётся single-flight и bounded: runtime cleanup/projection transitions завершаются до DB close/process exit; второй signal не запускает параллельный cleanup.

## 4. Обязательная реализация

### 4.1. Контракты и composition

1. Ввести/уточнить explicit terminal-event contract runtime -> lifecycle: минимум `type`, `browserInstanceId`, `profileId`, `state`, safe `reason`; никаких PID/CDP/argv/credentials.
2. Создать один production composition root, который создаёт или получает singleton runtime, назначает terminal handler до запуска browser/scheduler/server и создаёт lifecycle service с тем же runtime. Test injection должен позволять передать fake runtime, DB/profile queries, broadcaster, logger, scheduler и server factory.
3. Убрать unused/parallel composition paths. `src/api/browser.js`, `src/runtime-provider.js`, shutdown и automation callers используют тот же composition/service boundary. Non-router production modules не импортируют `src/api/browser.js`.
4. Terminal handler проверяет instance identity до DB mutation. Late/unknown/deleted/stale event не может остановить новый active profile; он только безопасно логируется. Проверка не зависит от PID.

### 4.2. Runtime lifecycle

1. `stop(browserInstanceId)`:
   - возвращает cached terminal result, если это допустимый repeat до cleanup;
   - переводит active record в `stopping`;
   - штатно закрывает только process group этого instance с existing bounded CDP -> TERM -> KILL fallback;
   - expected `exit` при `stopping` не помечает failed и не удаляет record преждевременно;
   - сохраняет `StopResult` до cleanup и только затем освобождает scoped listeners/registry resources;
   - повторный stop не посылает второй signal и не выбрасывает `InstanceNotFoundError`.
2. Unexpected error/exit:
   - помечает только свой record failed;
   - передаёт terminal event с instance identity до cleanup;
   - освобождает только собственные listeners/timer/process resources;
   - не оставляет stale active registry record и не создаёт unhandled rejection.
3. `cleanup(instanceId)` идемпотентен для active, terminal и already-cleaned instance; cache policy bounded/documented/tested.
4. `coordinatedShutdown()` блокирует new starts, берёт snapshot managed instances, выполняет bounded scoped stop/allSettled, инициирует lifecycle stopped transitions, очищает registry/timer/cache и безопасен при параллельных calls.

### 4.3. Lifecycle projection и API

1. В lifecycle service создать один private/publicly injected helper `transitionProfileToStopped(event)` для start failure, unexpected failure, normal stop и shutdown.
2. Helper выполняет identity guard, `updateStatus(profileId, 'stopped')`, `updatePid(profileId, null)`, one safe `broadcastStatus(profileId, 'stopped')` и safe log. Он tolerant к duplicate terminal notifications.
3. `start()` при failure после `starting` обязан использовать helper; `stop()` также использует helper после подтверждённого runtime stop.
4. `GET /api/browser/:id/status` возвращает только `{ id, status, browser_instance_id }`, где ID — actual active instance UUID или `null`. Public start/status/events не раскрывают PID/CDP/VNC/argv/path/stack. Сохранить stable mapped errors: missing profile, busy, stopped external stop contract, runtime shutting down.

## 5. Обязательные behavioral tests

Запрещены `expect(true)`, source-text regex/read-file assertions и тесты, дублирующие implementation вместо запуска production modules. Любой заменённый legacy source test должен получить прямое behavioral покрытие или быть удален как нерелевантный.

Добавить/переписать tests с injected doubles:

1. **Real stop/exit sequence:** fake child поддерживает `on`, `once`, `removeListener`, `emit`; fake liveness/CDP/signal path гарантированно эмитит `exit` именно пока `stop()` ожидает. Assert: no exception, state не failed, StopResult stable, cleanup exactly once.
2. **Two instances:** normal stop, unexpected error, unexpected exit, cleanup и shutdown первого не меняют record/listeners/projection/events второго.
3. **Idempotency:** second runtime stop before cleanup не шлёт signal; two cleanup calls safe; defined post-cleanup stop behavior; public stopped stop returns documented compatible result.
4. **Start failure:** service переводит profile `starting -> stopped`, PID null, one safe event/log; no active registry record.
5. **Production terminal wiring:** actual production composition/singleton runtime получает unexpected error/exit and invokes lifecycle transition. Не достаточно создать runtime с manually set callback в тесте.
6. **Late event guard:** profile A instance-1 terminal event после появления instance-2/profile A не меняет DB/event for instance-2. Foreign profile event также не меняет profile B.
7. **Normal stop/shutdown projection:** manual/trusted stop и graceful shutdown записывают `stopped`, PID null и event before DB close; duplicate notifications safe.
8. **Bootstrap ordering:** test actual extracted bootstrap function/factory, не локальную копию pseudo-bootstrap. Deferred reconcile promise должна доказать отсутствие scheduler start/server listen до resolve/reject. Verify CommonJS parse and failure policy.
9. **Public API:** exercise production router/service with injected dependencies or HTTP harness: actual opaque instance UUID, null after terminal state, no PID/CDP/VNC/argv/path/stack in response or event.
10. **Existing behavior:** behavioral coverage browser args, CDP readiness, cookie injection order, proxy/autologin and trusted CDP remains valid; no test may merely assert that a source string exists.

## 6. Файлы и порядок работы

1. Inventory every `getRuntime`, `getBrowserRuntime`, `stopProfile`, `BrowserLifecycleService`, `coordinatedShutdown` caller and test. Fix all production paths, not only HTTP route.
2. Update `src/runtime/browser-runtime.js`, `src/runtime/current-process-runtime.js` and `src/runtime/index.js` with terminal event/cache lifecycle only as needed.
3. Update/replace `src/browser-composition.js` as the single production composition root; make dependencies injectable.
4. Update `src/services/browser-lifecycle.js`, `src/runtime-provider.js`, `src/api/browser.js`, `src/index.js` so lifecycle owns every DB/event transition and bootstrap/shutdown ordering is explicit.
5. Replace affected tests in `tests/unit/browser-runtime.test.js`, `browser-lifecycle.test.js`, `browser-cleanup.test.js`, `browser-start-await.test.js`, `cdp-port-capture.test.js`, `browser-shutdown.test.js`; add focused composition/bootstrap/API test files if needed.
6. Update `docs/API.md` if observed contract changes, `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md` and `CHANGELOG.md`. Result report must use exact revision-3 TASK SHA, accepted result SHA only after commit, actual commands/exit codes/counts and known limitations. Do not invent SHA/test totals.

## 7. Checks

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js tests/unit/browser-cleanup.test.js tests/unit/browser-start-await.test.js tests/unit/cdp-port-capture.test.js tests/unit/browser-shutdown.test.js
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

Не запускать production profiles/credentials, real CloakBrowser/Xvfb/VNC или migrations. Для каждой недоступной/падающей команды указать точную command, exit code, pass/fail/skip counts и baseline/environment explanation. `npm ci` не коммитит dependencies; generated reports/runtime data не коммитить.

## 8. Acceptance criteria / Definition of Done

- [ ] AC-01: actual fake-child normal stop/exit race returns stable StopResult; no failed state, premature record deletion or second signal; repeat stop/cleanup contract is deterministic and bounded.
- [ ] AC-02: isolated instances remain isolated for normal stop, crash, cleanup and shutdown; listeners/timers/cache/process resources have no leak.
- [ ] AC-03: every terminal path (start failure, unexpected error/exit, normal manual/trusted stop, shutdown) updates only its profile to `stopped`, clears PID and emits one safe event before DB close; production singleton terminal wiring is eager and identity-safe.
- [ ] AC-04: public status/start/events return actual opaque instance ID or null and disclose no internal process/CDP/VNC/argv/path/stack data; router has no process lifecycle ownership.
- [ ] AC-05: real CommonJS bootstrap awaits reconcile before scheduler/listen, follows tested failure policy; shutdown is bounded/single-flight and waits runtime/projection cleanup before DB close.
- [ ] AC-06: all required scenarios are behavioral tests of production modules with injected doubles; no `expect(true)`, source-text reads/regexes, placeholder test or pseudo-bootstrap substitute remains in affected coverage.
- [ ] AC-07: BrowserRuntime/service/router boundaries and temporary-runtime limitation remain intact; no DB schema, dependencies, version, LocalXvfb, lease, stream or auth scope expansion.
- [ ] AC-08: docs/result/CHANGELOG contain exact task revision/TASK SHA/result SHA and factual verification; `git diff --check` clean; no secrets or runtime artifacts.

## 9. Риски и откат

| Риск | Required mitigation |
|---|---|
| Late event stops a new browser | Compare event `browserInstanceId` to current active record before DB mutation; test it |
| Another caller bypasses projection | Inventory callers; make provider/router/shutdown delegate one lifecycle composition |
| Exit race only passes synthetic test | Fake child must emit exit while stop awaits, with controlled liveness/signal hooks |
| Cache grows without bound | TTL/size/lifecycle cleanup policy and test |
| Bootstrap test tests a copy, not app | Extract injectable bootstrap and invoke production implementation |
| Result report overstates checks | Record real command outputs/counts and exact SHAs |

Rollback only by a separately agreed `git revert` of result commit(s). No reset, force push or migration rollback is allowed.

## 10. Передача результата

`READY_FOR_REVIEW` must include: task ID/revision, full TASK SHA, branch, full result SHA, full file list, commands with exit code/counts, baseline delta, AC-01…AC-08 evidence, result report path and limitations. A report without executable behavioral evidence is not ready for acceptance.
