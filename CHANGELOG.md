# Changelog — MultiManager Server

Все существенные изменения нового проекта документируются в этом файле.
История desktop MultiManager сохранена в
[legacy changelog](docs/legacy/desktop/CHANGELOG.md).

## Unreleased

### Changed

- **BrowserRuntime boundary**: выделен контракт `BrowserRuntime` и browser lifecycle service; состояние процессов/CDP/health/stopping перенесено из HTTP router во временный runtime adapter (`CurrentProcessBrowserRuntime`); каждый start создаёт отдельный `browserInstanceId`; router стал thin wrapper, делегирующим lifecycle service и runtime provider; callers (`profile-tabs`, `executor/launcher`) теперь импортируют из `runtime-provider`, не из router; `src/index.ts` выполняет coordinated shutdown (runtime → scheduler → server → DB → exit)

### Removed

- `src/api/browser.js` больше не содержит: `child_process`, `tree-kill`, `runningProfiles`, `profileWindows`, `cdpPorts`, `stoppingProfiles`, `spawnBrowserWithCdp`, `gracefulCloseBrowser`, `CDP_CLOSE_TIMEOUT_MS`, `PROCESS_EXIT_TIMEOUT_MS`, `SIGNAL_FALLBACK_TIMEOUT_MS`, `CDP_READY_TIMEOUT_MS`, `HEALTH_CHECK_INTERVAL_MS`

### Fixed (WMM-20260917-01)

- `src/runtime/current-process-runtime.js`: `stop()` сохраняет `stoppedAt` до удаления record; `_handleUnexpectedExit()` не считает exit при `STOPPING` неожиданным; добавлен `onTerminalEvent` hook для DB-синхронизации
- `src/services/browser-lifecycle.js`: единый `_resetProjectionToStopped()` для всех failure paths; `runtime.start()` после `starting` сбрасывает projection в `stopped` и очищает PID
- `src/api/browser.js`: `GET /:id/status` делегирует `BrowserLifecycleService.getStatus()`, возвращает настоящий opaque `browser_instance_id` (не `profile.id`)
- `src/index.js`: `reconcile()` вызывается без top-level await (CommonJS-incompatible)
- `tests/unit/browser-runtime.test.js`: behavioral tests для normal stop, unexpected exit/error, onTerminalEvent hook, instance isolation, cleanup
- `tests/unit/browser-lifecycle.test.js`: behavioral tests для structure
- Заменены source-text assertions на behavioral tests production modules

### Added

- `src/runtime/browser-runtime.js` — контракт, состояния, ошибки
- `src/runtime/registry.js` — in-memory instance registry с индексацией по `browserInstanceId`
- `src/runtime/current-process-runtime.js` — временный process adapter (NOT LocalXvfbRuntime)
- `src/runtime/index.js` — factory/DI/singleton
- `src/runtime/process-utils.js` — PowerShell/spawn utilities
- `src/services/browser-lifecycle.js` — Express-independent lifecycle orchestration
- `src/runtime-provider.js` — обратно совместимый provider для callers
- `tests/unit/browser-runtime.test.js`, `tests/unit/browser-lifecycle.test.js` — behavioral tests
- `docs/BROWSER_RUNTIME_BOUNDARY_RESULT.md` — отчёт о границе
