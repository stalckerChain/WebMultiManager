# TASK — исправление дефектов приёмки BrowserRuntime boundary

## 1. Паспорт

| Поле | Значение |
|---|---|
| Task ID | WMM-20260917-01 |
| Редакция | 1 |
| Статус | Согласована, готова к выполнению |
| Режим | Архитектор-координатор: [правила](docs/AGENTS_ARCHITECT_COORDINATOR.md) |
| Ветка | `main` |
| Исходный проверенный commit | `592abe1efdff95d2e8427e7883607ff9db29632f` |
| Репозиторий | `stalckerChain/WebMultiManager` |
| Предыдущая задача | WMM-20260912-01 не принята: дефекты AC-06, AC-08, AC-09, AC-11, AC-12 |

TASK SHA передаётся после публикации. Разработчику разрешено commit/push только реализации и доработок этой задачи в `origin/main`, затем необходимо сообщить полный result SHA. Не включать чужие изменения, не менять критерии и не начинать следующую задачу.

## 2. Контекст и цель

Commit `592abe1` выделил BrowserRuntime и lifecycle service, но финальная проверка показала конкретные нарушения WMM-20260912-01. Нужно исправить только defects lifecycle/status/reconcile/tests, сохранив выделение `BrowserRuntime`, временный `CurrentProcessBrowserRuntime` и границы WMM-20260912-01.

## 3. Подтверждённое состояние

- `src/runtime/current-process-runtime.js:171-178`: `stop()` удаляет record из registry и затем читает его для ответа. Normal stop может завершиться `InstanceNotFoundError`.
- `src/runtime/current-process-runtime.js:549-572`: обработчик `exit` считает state `stopping` unexpected exit и удаляет record, конкурируя со штатным stop.
- `src/services/browser-lifecycle.js:164-181`: ошибка `runtime.start()` после `starting` не возвращает profile projection в `stopped` и не очищает PID.
- `src/runtime/current-process-runtime.js:540-559`: unexpected error/exit очищает registry, но не синхронизирует `profiles.status/pid` и WebSocket status.
- `src/api/browser.js:135-148`: `GET /api/browser/:id/status` возвращает `profile.id` как `browser_instance_id` вместо ID активного instance.
- `src/index.js:72-80`: startup не вызывает `runtime.reconcile()`.
- В актуальном `origin/main` после исходного review появился `await runtime.reconcile()` на top level CommonJS-модуля `src/index.js`; Node не может загрузить такой entry point. Вызов reconcile должен оставаться async, но быть выполнен из допустимого async startup flow.
- `tests/unit/browser-start-await.test.js` и связанные tests всё ещё проверяют исходный текст router, включая запрещённый `ws_endpoint`.

## 4. Scope

### Обязательно

1. Исправить normal stop и cleanup. `stop()` идемпотентен, возвращает стабильный StopResult и не удаляет нужный record до формирования результата. Expected `exit` во время `stopping` не является unexpected failure. Cleanup одного instance не затрагивает другой.
2. Сделать согласованной legacy DB-projection `profiles.status/pid`:
   - ошибка `runtime.start()` после `starting` возвращает `stopped`, очищает PID и отправляет безопасный status event;
   - unexpected process error/exit выполняет тот же scoped transition для затронутого profile;
   - normal stop и shutdown сохраняют `stopped`/`pid = NULL`;
   - runtime сообщает lifecycle о terminal event через явную DI-зависимость, без import router и без скрытой DB-логики в registry.
3. Перевести `GET /api/browser/:id/status` на `BrowserLifecycleService.getStatus()` либо эквивалент. Для running profile ответ содержит настоящий opaque `browser_instance_id`; PID, CDP/VNC endpoint, argv, stack и filesystem paths не возвращаются.
4. На startup вызвать `runtime.reconcile()` из синтаксически допустимого CommonJS async startup flow, до scheduler/server ready. Временный in-memory runtime не заявляет persistent process recovery; legacy stale projection reset остаётся явным и проверяемым.
5. Заменить затронутые brittle source-text/harness tests behavioral tests production modules с injected doubles. Удалить ожидания `ws_endpoint`, PID/CDP в public DTO и привязку к размещению lifecycle-кода в `src/api/browser.js`.
6. Добавить/расширить tests для normal stop с child exit; repeated stop/cleanup; unexpected exit/error одного из двух instances; start failure после `starting`; public status DTO с instance UUID; startup `reconcile`; отсутствия public PID/CDP/VNC; concurrent start одного profile без duplicate child.
7. Обновить `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md`, `CHANGELOG.md` Unreleased и при изменении публичного описания `docs/API.md`. Указать только реально выполненные команды и результат WMM-20260917-01.

### Не входит

- `LocalXvfbRuntime`, Xvfb, noVNC, stream gateway, display/port allocation, real CloakBrowser smoke;
- DB schema/migrations для `browser_instances` или `profile_leases`, atomic DB lease и restart recovery OS-processes;
- redesign executor/scheduler, auth/TLS/reverse proxy, dependencies/lock files/version bump;
- произвольный рефакторинг legacy endpoints вне исправления их lifecycle-service dependency.

## 5. Архитектурные требования

- `BrowserRuntime` владеет process/health/timer state; router остаётся HTTP mapping.
- Lifecycle service владеет DB-projection и public DTO. Runtime сообщает lifecycle о terminal event через явный контракт.
- `browserInstanceId` — единственная identity runtime instance. `profileId` не подменяет его в DTO.
- Terminal cleanup безопасен при повторном вызове и не оставляет `starting`/`running` в DB при отсутствии active registry record.
- `reconcile()` вызывается на старте и не обещает persistent recovery, которого runtime не реализует.

## 6. План файлов

1. `src/runtime/current-process-runtime.js`: разделить expected stop и unexpected terminal paths, сохранить record до возврата StopResult, добавить notification hook/contract при необходимости.
2. `src/services/browser-lifecycle.js`: единый failure transition для start/runtime terminal events; projection/status event/PID cleanup; service status DTO.
3. `src/runtime/index.js` и/или `src/index.js`: подключить notification dependency и вызвать `reconcile()` до готовности приложения.
4. `src/api/browser.js`: делегировать status service и сохранить error mapping; не возвращать внутренние поля.
5. `tests/unit/browser-runtime.test.js`, `tests/unit/browser-lifecycle.test.js`, `tests/unit/browser-cleanup.test.js`, `tests/unit/browser-start-await.test.js`, `tests/unit/cdp-port-capture.test.js` и при необходимости integration tests: behavioral coverage, удалить устаревшие source-level assertions.
6. `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md`, `CHANGELOG.md`, `docs/API.md` при необходимости: фактические contracts и проверка.

## 7. Проверки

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
git diff --check
git diff --stat
git status --short
```

Не запускать production profiles, credentials, real CloakBrowser/Xvfb/VNC или migrations. Для недоступной/падающей проверки указать command, exit code, count и отделить baseline/environment failure от новой регрессии.

## 8. Acceptance criteria / DoD

- [ ] AC-01: normal stop и repeated stop/cleanup не выбрасывают ошибку из-за преждевременного удаления record; один profile не останавливает другой.
- [ ] AC-02: expected child exit при `stopping` не становится `failed`; unexpected exit/error переводит только свой instance в terminal state и очищает resources.
- [ ] AC-03: start failure после `starting`, unexpected exit/error, normal stop и shutdown оставляют `profiles.status = stopped` и `pid = NULL`, публикуя безопасный status event.
- [ ] AC-04: `GET /api/browser/:id/status` возвращает настоящий opaque `browser_instance_id` активного instance либо `null`; public DTO не раскрывают PID/CDP/VNC/argv.
- [ ] AC-05: entry point загружается в CommonJS Node runtime; `runtime.reconcile()` вызывается на startup до scheduler/server ready; in-memory limitation и legacy projection semantics документированы честно.
- [ ] AC-06: затронутые tests проверяют behavior production modules; нет требований к `ws_endpoint` или к исходному тексту `src/api/browser.js` как месту lifecycle logic.
- [ ] AC-07: concurrent start одного profile не создаёт duplicate child; границы BrowserRuntime/service/router сохранены.
- [ ] AC-08: документация/result report соответствуют проверенному факту; scope не расширен; secrets/runtime artifacts отсутствуют; `git diff --check` успешен.

## 9. Риски и откат

| Риск | Мера |
|---|---|
| Exit event приходит во время stop | Разделить expected и unexpected terminal paths, покрыть fake-child test |
| DB projection расходится с registry | Единый lifecycle transition и failure-path tests |
| Исправление возвращает PID/CDP в DTO | Negative DTO assertions |
| Tests зависят от структуры исходника | Использовать injected runtime/DB doubles и API assertions |

Откат — отдельный согласованный `git revert` result commit. Schema/data migrations в задаче отсутствуют.

## 10. Передача результата

Передать `READY_FOR_REVIEW`: task ID/revision/TASK SHA, branch, полный result SHA, файлы, команды с exit code/counts, baseline delta, evidence AC-01…AC-08 и ограничения. Не заявлять успешным тест, который не был запущен.
