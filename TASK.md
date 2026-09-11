# TASK — выделение BrowserRuntime и browser lifecycle service

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260912-01 |
| Редакция | 1 |
| Статус | Согласована, готова к выполнению |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `c5494b1265f8bd096ce06016013471ecefd141c5` |
| Репозиторий | `stalckerChain/WebMultiManager` |
| Предыдущая задача | WMM-20260911-01 принята; result `46e037f3443c1cc3e74edc1ff2a4f7cb90de72e2`; [итог](docs/WEB_RENDERER_SEPARATION_RESULT.md) |

TASK SHA передаётся после публикации. Разработчику разрешено commit/push реализации и доработок этой задачи в `origin/main`, затем необходимо сообщить полные SHA в `wmm-dev`. Не включать чужие изменения, не менять критерии и не начинать следующую задачу.

## 2. Цель

`src/api/browser.js` одновременно является Express router, application service, process supervisor и реестром runtime-состояния: запускает и завершает процессы, хранит `runningProfiles`, `cdpPorts`, `profileWindows`, обновляет DB и обслуживает CDP-dependent операции. `src/executor/launcher.js`, `src/api/internal.js` и `src/cdp/profile-tabs.js` импортируют runtime-функции из HTTP-модуля. Это противоречит `TS.md` §§6.2, 6.4–6.5 и блокирует Linux `LocalXvfbRuntime`, profile lease и recovery.

Нужно выделить обязательную границу `BrowserRuntime` и отдельный browser lifecycle application service. Router только валидирует запрос, вызывает service и отображает известные ошибки. Текущий process lifecycle переносится во временную runtime-реализацию для сохранения имеющегося поведения; она не является целевым `LocalXvfbRuntime`.

Каждый успешный start создаёт отдельный `browserInstanceId`, runtime state адресуется instance, а не PID или profile entity. В этой задаче registry остаётся in-memory, а `profiles.status/pid` сохраняются как переходная проекция. DB-backed instances/leases, restart recovery и Xvfb/noVNC — отдельные задачи.

## 3. Обязательное чтение и старт

Прочитать `docs/AGENTS.md`, `docs/AGENTS_COMMON.md`, `docs/AGENTS_DEVELOPER.md`, `TS.md` (§§3.3, 5.2, 6.2–6.7, 7–9, 12.4, 15.4–15.5, 18.2, 19.4, 21.3–21.4, 22, 27–29, 31), этот файл, `docs/API.md`, `docs/DATABASE.md`, `docs/DEPLOY.md`, `docs/TEST_BASELINE.md`, `docs/WEB_RENDERER_SEPARATION_RESULT.md`.

Выполнить `git pull --ff-only origin main`, сверить ID/TASK SHA, branch/status и Linux/Node/npm. При divergence или чужих изменениях не делать reset, force checkout или automatic stash. Повторить поиск всех callers/tests для `src/api/browser.js`, `stopProfile`, `getCdpPort`, `createCdpSession`, runtime maps, shutdown и `/api/browser/*`; зафиксировать baseline.

## 4. Подтверждённое состояние

- `src/api/browser.js`: runtime maps около строк 152–155, start route около 534, stop около 834, shutdown route около 1335.
- Start route сам делает preflight, строит args, вызывает `spawn`, парсит CDP port, обновляет profile status/PID и выполняет post-start cookie/extensions/autologin.
- Успешный public start response раскрывает `pid`, `cdp_port`, loopback `ws_endpoint`, что противоречит `TS.md` §§7.3, 12.4, 19.2.
- `profile-tabs` импортирует `getCdpPort` из router; executor launcher и internal API импортируют оттуда `stopProfile`.
- `src/index.js` на SIGTERM/SIGINT останавливает scheduler/server, но не ожидает runtime cleanup.
- Таблиц `browser_instances`/`profile_leases` нет; `profiles.status/pid` — legacy model.
- Часть browser tests проверяет исходный текст router или дублированные harness вместо production boundary.
- Executor имеет отдельную in-memory `activeProfiles` queue; это не DB lease и не общий manual/automation ownership.

## 5. Scope

### 5.1. Обязательно

1. Ввести CommonJS-контракт `BrowserRuntime`: `start`, `stop`, `getStatus`, `getCdpEndpoint`, `getStreamTarget`, `cleanup`, `reconcile`. Операции адресуются `browserInstanceId`, не принимают Express objects.
2. Добавить runtime factory/composition root и dependency injection. Production default — временный адаптер существующего process lifecycle; не называть его `LocalXvfbRuntime`.
3. Перенести из router child processes, CDP endpoints, stopping state, health timer и scoped cleanup. Failure одного component очищает только свой instance.
4. Ввести in-memory registry: UUID `browserInstanceId`, `profileId`, owner type (`manual`/`automation` при известном контексте), state, timestamps, internal process identity/endpoints и безопасная диагностика.
5. Добавить Express-independent browser lifecycle service, который получает profile/config/query dependencies и runtime и координирует start/stop/status/cleanup/post-start actions.
6. Сохранить один active in-memory instance на профиль. Concurrent/repeated start не создаёт duplicate child и даёт stable conflict. Stop/cleanup idempotent внутри service/runtime; внешний stop endpoint может сохранить текущий `409` при уже остановленном профиле.
7. Сделать `src/api/browser.js` тонким router: убрать `child_process`, `tree-kill`, process maps, port parsing, signal escalation и supervision.
8. Удалить зависимости CDP/executor/internal modules от HTTP router. `profile-tabs`, executor cancellation и abandoned setup cleanup используют service/runtime provider.
9. Trusted in-process CDP access выполняется по instance ID либо однозначному lookup active instance профиля. Endpoint не логируется и не попадает в public DTO/events.
10. Public start/status responses не возвращают PID, CDP/VNC endpoint или process arguments. Start: минимум `status`, `profile_id`, `browser_instance_id`; status: user state и opaque active instance ID. Обновить GUI store/tests при необходимости.
11. Сохранить `profiles.status/pid` как derived compatibility projection, не runtime truth. На start failure/exit/stop/cleanup она согласована с registry.
12. Реализовать bounded и повторяемый runtime shutdown: блокировать новые starts, остановить managed instances, дождаться `Promise.allSettled`, очистить timers/maps. SIGTERM/SIGINT выполняют этот этап до закрытия DB/process exit; повторный signal не запускает параллельный shutdown.
13. `reconcile()` честно обрабатывает лишь доступное in-memory state и сбрасывает доказанно stale transition profile status/PID при startup. Не заявлять persistent OS-process recovery.
14. Переписать затронутые tests на production modules/injected doubles. Source-text/harness duplication удалять лишь при прямом behavioral покрытии.
15. Обновить документацию и добавить `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md`.

### 5.2. Не входит

- `LocalXvfbRuntime`, Xvfb, x11vnc, websockify/noVNC, display/port allocation и real CloakBrowser smoke.
- DB schema/migrations для `browser_instances`/`profile_leases`, атомарный lease и межпроцессная координация.
- Stream gateway/tickets, WebRTC, frontend viewer; production auth/session/CSRF/TLS/reverse proxy.
- Redesign executor protocol, scheduler policies, automation state machine или global resource orchestration.
- Полное удаление Windows/PowerShell branches, proxy/cookie/autologin/extension redesign.
- Dependencies, lock-файлы, version bump или обещание restart recovery.

## 6. Архитектура и контракты

Рекомендуемые границы (точные имена можно уточнить без изменения ответственности):

- `src/runtime/browser-runtime.js` — contract, states, errors;
- `src/runtime/current-process-runtime.js` — temporary process adapter;
- `src/runtime/index.js` — composition/factory/test injection;
- `src/services/browser-lifecycle.js` — application orchestration;
- `src/api/browser.js` — HTTP mapping;
- `src/index.js` — startup reconcile и coordinated shutdown.

Минимальный internal record:

```text
browserInstanceId, profileId, ownerType,
state: starting|running|stopping|stopped|failed,
createdAt, startedAt?, stoppedAt?,
processIdentity?, cdpEndpoint?, streamTarget?, failure?
```

Internal process identity/endpoints/raw diagnostics не покидают trusted boundary. `running` означает существующую readiness временной реализации: child жив и CDP готов. Отсутствующий stream target документируется как capability limitation, а не поддельная noVNC readiness.

Service/runtime дают stable code errors, router отображает минимум: `404 PROFILE_NOT_FOUND`, `409 PROFILE_BUSY`, `400 PROFILE_DIR_NOT_FOUND`, совместимый `BROWSER_NOT_INSTALLED`, `502/500 BROWSER_START_FAILED`, `503 RUNTIME_SHUTTING_DOWN`. Не возвращать stack, filesystem paths, PID/endpoints. Сверить и обновить `docs/API.md`, unrelated endpoints не менять.

Lifecycle:

```text
HTTP/manual или trusted automation caller
  -> BrowserLifecycleService.start(profileId, owner)
  -> preflight + registry reservation
  -> BrowserRuntime.start(instance spec)
  -> post-start actions
  -> public DTO без internal endpoints
```

Ошибка после reservation вызывает scoped cleanup и переводит profile projection в `stopped`. Unexpected exit переводит instance в `failed`, выполняет bounded cleanup и публикует безопасный event. Cleanup принимает partial instance.

## 7. План

1. Зафиксировать baseline, inventory imports/routes/tests/public DTO.
2. Добавить runtime contract/errors, registry/factory и unit tests.
3. Перенести process ownership/start/stop/readiness/health/cleanup во temporary runtime без расширения legacy behavior.
4. Добавить lifecycle service и единый cleanup всех failure paths.
5. Перевести browser router на service и закрыть PID/CDP disclosure.
6. Перевести profile-tabs, executor, internal cleanup и прочих callers; проверить отсутствие dependency cycle.
7. Подключить startup reconcile и coordinated shutdown; проверить fake runtime и bounded waits.
8. Заменить brittle source-text/duplicated tests behavioral tests, сохранив cookie/autologin/CDP/proxy/API assertions.
9. Выполнить targeted/full checks, lint/typecheck/build и классифицировать baseline delta.
10. Обновить docs/result/ToDo/CHANGELOG, проверить diff и опубликовать только scope.

## 8. Проверки

После проверки scripts:

```bash
node --version
npm --version
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
npm test -- tests/unit/browser-runtime.test.js tests/unit/browser-lifecycle.test.js
npm test -- tests/unit/browser-start-await.test.js tests/unit/browser-shutdown.test.js tests/unit/browser-cleanup.test.js
npm test -- tests/unit/cdp-port-capture.test.js tests/unit/browser-profile-info-tab.test.js tests/unit/browser-cookie-inject.test.js tests/unit/browser-autologin.test.js
npm test -- tests/unit/executor.test.js tests/unit/executor-queue.test.js tests/integration/profile-launch.test.js
npm test -- tests/integration/api-real.test.js tests/integration/websocket.test.js
npm --prefix gui run build
```

Имена новых tests можно уточнить. Обязательные scenarios: два изолированных instances; concurrent start одного профиля; failure до/после child creation; unexpected exit одного instance; repeated stop/cleanup; trusted CDP lookup и закрытый public DTO; отсутствие router imports; shutdown блокирует starts и ждёт cleanup; stale projection reset; отсутствие timer/handle leaks и unhandled rejection.

Полный прогон:

```bash
npm test -- --reporter=json --outputFile=/tmp/wmm-20260912-01-tests.json
npm run lint
npm run typecheck
git diff --check
git diff --stat
git status --short
```

Не запускать production profiles/credentials, real CloakBrowser, Xvfb/VNC или destructive migration. Reports/runtime data не коммитить. Зафиксировать exit codes/counts/unhandled errors и baseline delta; Windows-on-Linux failures отделить от новых regressions.

## 9. Документация

Обновить `docs/API.md`, `docs/DEPLOY.md`, `docs/DATABASE.md` (только transition semantics, без schema claims), `README.md` при наблюдаемом изменении, `ToDo.md` (отметить renderer separation; после результата boundary; сохранить LocalXvfb следующим кандидатом), `CHANGELOG.md` Unreleased и создать `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md`.

Result report: task/revision/TASK SHA/base/environment, architecture/files, public/internal contracts, commands/exit codes/counts, baseline delta, evidence AC-01…AC-14, ограничения. Будущий result SHA не вписывать. `TS.md` не менять.

## 10. Acceptance criteria / DoD

- [ ] AC-01: BrowserRuntime contract содержит семь операций и использует `browserInstanceId`.
- [ ] AC-02: process/CDP/stopping/health state и signal escalation принадлежат runtime, не router.
- [ ] AC-03: Express-independent lifecycle service покрывает start/stop/status/cleanup orchestration.
- [ ] AC-04: concurrent start одного профиля не создаёт duplicate child.
- [ ] AC-05: два instances изолированы; failure/cleanup одного не меняет другое.
- [ ] AC-06: public API возвращает opaque instance ID/state, не раскрывает PID/CDP/VNC; codes документированы.
- [ ] AC-07: trusted CDP callers используют service/runtime; imports `src/api/browser.js` из non-router production modules отсутствуют.
- [ ] AC-08: `profiles.status/pid` — transition projection и согласованы на всех terminal/failure paths.
- [ ] AC-09: stop/cleanup idempotent в service/runtime; внешний совместимый stop contract протестирован.
- [ ] AC-10: SIGTERM/SIGINT выполняют bounded coordinated shutdown без parallel shutdown/timer leaks.
- [ ] AC-11: reconcile честно ограничена in-memory/legacy projection; persistent recovery не заявлена.
- [ ] AC-12: старые browser/CDP/executor/API assertions сохранены или заменены behavioral tests production modules.
- [ ] AC-13: DB schema/dependencies/version и LocalXvfb/lease/stream/auth вне scope не изменены; secrets/artifacts отсутствуют.
- [ ] AC-14: targeted/full checks и GUI build выполнены, delta объяснён, docs/result соответствуют факту, diff-check успешен, commit/push только scope.

## 11. Риски и откат

| Риск | Мера |
|---|---|
| Перенос legacy-router меняет поведение | Characterisation tests, DI и небольшие переносы |
| Reservation оставляет `starting` | Единый cleanup/finally и failure tests |
| Callers продолжают profile/PID identity | Полный поиск и тест двух instances |
| Internal CDP consumer теряет endpoint | Trusted service lookup без HTTP disclosure |
| Shutdown зависает | Bounded timeouts, allSettled, scoped process group |
| Temporary runtime принимают за Linux target | Явные naming/capabilities; LocalXvfb отдельным TASK |
| Scope растёт до DB/Xvfb | BLOCKED и новое согласование persistent contract |

Откат — отдельный согласованный `git revert` result commits. Schema/data не меняются. Reset/force push запрещены.

## 12. Координация

ACK: task/revision, branch, полный TASK SHA, исходный HEAD, Linux/Node/npm. BLOCKED: AC/раздел, file:line, command/error, проверенные варианты, конкретный вопрос.

READY_FOR_REVIEW: branch, TASK SHA, полный published result SHA, architecture/files, environment/commands/exit codes/counts, delta, evidence AC-01…AC-14, ссылка на result report и ограничения.

Координатор проверяет полный diff от TASK SHA до result SHA и отправляет `CHANGES_REQUESTED` либо `ACCEPTED`. Доработки в scope разрешены без нового согласования.
