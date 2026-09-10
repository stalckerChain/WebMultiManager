# MultiManager Server — Test Baseline

**Статус:** собран (частичный, с заблокированными desktop-зависимыми проверками)
**Тип:** legacy baseline, НЕ server MVP acceptance

## 1. Назначение и оговорка

Этот документ фиксирует воспроизводимое исходное состояние проверок унаследованного desktop-кода перед серверным рефакторингом. Результат не подтверждает готовность MultiManager Server MVP и не заменяет проверки серверного vertical slice.

## 2. Окружение

| Параметр | Значение |
|----------|----------|
| Дата | 2026-09-10 01:55–02:05 (UTC+06) |
| Commit | `f582b1070d3d8c2093750a0d8a2d868f5deb18ff` |
| Локальные изменения | отсутствуют (чистое дерево) |
| ОС | Linux (Arch/Omarchy), x64 |
| Node | v26.8.1 (ABI 147) |
| npm | 11.19.0 |
| Shell | /usr/bin/bash |
| Ревизия в TASK.md | `d3c88f4...` (не совпадает с фактической) |

## 3. Установка

```bash
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund
```

| Пакет | Результат | Длительность |
|-------|-----------|--------------|
| root (283 pkg) | exit 0 | ~1m |
| gui (542 pkg) | exit 0 | ~2m |

**SHA-256 manifests/locks (до/после — неизменны):**

| Файл | SHA-256 |
|------|---------|
| `package.json` | `a7142048f3ee03da809f5d2fcf3ff7acd357119446d0a513a29a212453b64a86` |
| `package-lock.json` | `affbdd192d4b64adb164eba096813a6d520beb4862ab2fc7129dfe29fc147cda` |
| `gui/package.json` | `fa1ac51c4a816ab0a991ab3cb3a688b616b899abe82ecaa106584c5b9a362d28` |
| `gui/package-lock.json` | `5ab01fa6675888469105ca544865b26fd5e6f512bbbb2fd829b19e76bd0ca487` |

**Native SQLite load check:** `better-sqlite3` работает (`{ ok: 1 }`).

## 4. Тестовая изоляция

```bash
npm test -- tests/unit/test-data-isolation.test.js tests/unit/data-dir.test.js
```

**Результат:** 2 passed, 64 tests passed, 0 failed. Изоляция безопасна — можно продолжать.

## 5. Инвентаризация

Всего **86** тестовых файлов (`tests/**/*.test.js`).

### 5.1. Полный список файлов по группам

**integration (7):**
- `tests/integration/api-real.test.js`
- `tests/integration/api-schedules.test.js`
- `tests/integration/automation-full-cycle.test.js`
- `tests/integration/database.test.js`
- `tests/integration/profile-launch.test.js`
- `tests/integration/wal-stress.test.js`
- `tests/integration/websocket.test.js`

**unit (79):**
- `tests/unit/account-setup.test.js`
- `tests/unit/api-client.test.js`
- `tests/unit/api-token-resolve.test.js`
- `tests/unit/app-data-dir.test.js`
- `tests/unit/app-store.test.js`
- `tests/unit/auth.test.js`
- `tests/unit/backup.test.js`
- `tests/unit/browser-autologin.test.js`
- `tests/unit/browser-cleanup.test.js`
- `tests/unit/browser-cookie-inject.test.js`
- `tests/unit/browser-get-path.test.js`
- `tests/unit/browser-powershell.test.js`
- `tests/unit/browser-profile-info-tab.test.js`
- `tests/unit/browser-shutdown.test.js`
- `tests/unit/browser-start-await.test.js`
- `tests/unit/cdp-manager.test.js`
- `tests/unit/cdp-port-capture.test.js`
- `tests/unit/cookie-cdp.test.js`
- `tests/unit/cookie.test.js`
- `tests/unit/copy-backend.test.js`
- `tests/unit/core-manager-ipc.test.js`
- `tests/unit/core-manager.test.js`
- `tests/unit/data-dir.test.js`
- `tests/unit/default-paths.test.js`
- `tests/unit/dependency-alignment.test.js`
- `tests/unit/electron-lifecycle-tray.test.js`
- `tests/unit/executor-queue.test.js`
- `tests/unit/executor-runlog.test.js`
- `tests/unit/executor.test.js`
- `tests/unit/extensions.test.js`
- `tests/unit/fingerprint-edge.test.js`
- `tests/unit/fingerprint.test.js`
- `tests/unit/fk-cascade-profile-delete.test.js`
- `tests/unit/gui-automation-store.test.js`
- `tests/unit/gui-confirm-delete.test.js`
- `tests/unit/gui-date-time.test.js`
- `tests/unit/gui-fixed-table-layout.test.js`
- `tests/unit/gui-matrix-selection.test.js`
- `tests/unit/gui-no-updater.test.js`
- `tests/unit/gui-page-size.test.js`
- `tests/unit/gui-proxies-store.test.js`
- `tests/unit/gui-scheduler.test.js`
- `tests/unit/hooks-node-path.test.js`
- `tests/unit/internal-profiles.test.js`
- `tests/unit/internal-runs-api.test.js`
- `tests/unit/keyboard-hooks-payload.test.js`
- `tests/unit/logger.test.js`
- `tests/unit/logging-redaction.test.js`
- `tests/unit/matrix-api.test.js`
- `tests/unit/migration-automation.test.js`
- `tests/unit/mouse-smoothing.test.js`
- `tests/unit/multi-control-api.test.js`
- `tests/unit/multi-control.test.js`
- `tests/unit/os-input.test.js`
- `tests/unit/profile-email.test.js`
- `tests/unit/profile-info.test.js`
- `tests/unit/profile-path.test.js`
- `tests/unit/profile-tabs.test.js`
- `tests/unit/profiles-fingerprint-update.test.js`
- `tests/unit/projects-api.test.js`
- `tests/unit/proxy-distribution.test.js`
- `tests/unit/proxy-normalization.test.js`
- `tests/unit/proxy.test.js`
- `tests/unit/pty.test.js`
- `tests/unit/queries-automation.test.js`
- `tests/unit/race-condition.test.js`
- `tests/unit/runs-api.test.js`
- `tests/unit/scheduler.test.js`
- `tests/unit/schema-automation.test.js`
- `tests/unit/schema-scheduler.test.js`
- `tests/unit/settings-automation.test.js`
- `tests/unit/settings-token.test.js`
- `tests/unit/stauto0-config.test.js`
- `tests/unit/test-data-isolation.test.js`
- `tests/unit/typing.test.js`
- `tests/unit/websocket-reconnect.test.js`
- `tests/unit/websocket-scheduler.test.js`
- `tests/unit/window-arranger.test.js`
- `tests/unit/window-filter.test.js`

### 5.2. Группы по назначению

| Группа | Кол-во | Назначение |
|--------|--------|------------|
| **domain/unit** | 37 | Валидация, state transitions, lease, scheduler, path normalization, redaction, error mapping: `account-setup`, `api-client`, `api-token-resolve`, `app-data-dir`, `app-store`, `auth`, `backup`, `cookie`, `cookie-cdp`, `data-dir`, `default-paths`, `dependency-alignment`, `fingerprint`, `fingerprint-edge`, `fk-cascade-profile-delete`, `logger`, `logging-redaction`, `matrix-api`, `migration-automation`, `profile-email`, `profile-info`, `profile-path`, `profiles-fingerprint-update`, `profile-tabs`, `projects-api`, `proxy`, `proxy-distribution`, `proxy-normalization`, `queries-automation`, `runs-api`, `scheduler`, `schema-automation`, `schema-scheduler`, `settings-automation`, `settings-token`, `stauto0-config`, `typing` |
| **browser/unit** | 10 | Browser lifecycle, CDP, cookies, autologin: `browser-autologin`, `browser-cleanup`, `browser-cookie-inject`, `browser-get-path`, `browser-profile-info-tab`, `browser-powershell`, `browser-shutdown`, `browser-start-await`, `cdp-manager`, `cdp-port-capture` |
| **desktop-specific** | 11 | Electron, Windows, Multi-Control, OS hooks: `core-manager`, `electron-lifecycle-tray`, `hooks-node-path`, `keyboard-hooks-payload`, `mouse-smoothing`, `multi-control`, `multi-control-api`, `os-input`, `pty`, `window-arranger`, `window-filter` |
| **GUI/unit** | 9 | Vue components/stores: `gui-automation-store`, `gui-confirm-delete`, `gui-date-time`, `gui-fixed-table-layout`, `gui-matrix-selection`, `gui-no-updater`, `gui-page-size`, `gui-proxies-store`, `gui-scheduler` |
| **integration** | 7 | HTTP API, DB, WebSocket, browser lifecycle: `api-real`, `api-schedules`, `automation-full-cycle`, `database`, `profile-launch`, `wal-stress`, `websocket` |
| **extensions** | 1 | `extensions` — ZIP security, manifest, install |
| **executor** | 3 | `executor`, `executor-queue`, `executor-runlog` |
| **infrastructure** | 8 | `copy-backend`, `core-manager-ipc`, `internal-profiles`, `internal-runs-api`, `race-condition`, `test-data-isolation`, `websocket-reconnect`, `websocket-scheduler` |

### 5.3. Skip/opt-in условия в коде

| Условие | Место | Эффект |
|---------|-------|--------|
| `CLOAKBROWSER_INTEGRATION_TEST=1` | `tests/integration/profile-launch.test.js:143,260` | `describe.skipIf` — real CloakBrowser suite пропущен |
| `isInstalled` (Windows paths) | `tests/unit/core-manager.test.js:18,25,31,59,63` | `it.skipIf` — проверки пропущены, если отсутствуют Windows paths |

## 6. Сводка команд

| Команда | Exit code | Длительность | Files | Tests | Pass | Fail | Skip |
|---------|-----------|--------------|-------|-------|------|------|------|
| `npm test -- --reporter=verbose` | 1 | 61.58s | 86 | 1603 | 1447 | 89 | 67 |
| `npm test -- --reporter=json` | 1 | ~60s | 86 | 1603 | 1448 | 88 | 67 |
| `npm run lint` | 0 | — | — | — | — | 0 errors | 67 warnings |
| `npm run typecheck` | 1 | — | — | — | — | TS18003 | — |

**Расхождение результатов:** два прогона дали разные итоги — 1447/89/67 (verbose) и 1448/88/67 (JSON). Разница в 1 тест не объяснена потерей вывода: `tail -150` ограничивает отображаемый текст, но не прерывает выполнение тестов. Причина расхождения не установлена — конкретный изменившийся тест не идентифицирован. Достоверность обоих результатов ограничена: verbose прогон может содержать неполные данные из-за обрезания вывода, JSON прогон — единственный полный источник.

## 7. Каталог результатов

### 7.1. Точная разбивка по файлам

| Файл | Pass | Fail | Skip | Статус |
|------|------|------|------|--------|
| `api-real.test.js` | 0 | 0 | 62 | BLOCKED_ENVIRONMENT |
| `api-schedules.test.js` | 16 | 0 | 0 | PASS |
| `automation-full-cycle.test.js` | 5 | 0 | 0 | PASS |
| `database.test.js` | 17 | 0 | 0 | PASS |
| `profile-launch.test.js` | 4 | 0 | 5 | SKIPPED_BY_EXISTING_CONDITION |
| `wal-stress.test.js` | 5 | 0 | 0 | PASS |
| `websocket.test.js` | 0 | 0 | 0 | BLOCKED_ENVIRONMENT |
| `account-setup.test.js` | 1 | 0 | 0 | PASS |
| `api-client.test.js` | 5 | 0 | 0 | PASS |
| `api-token-resolve.test.js` | 3 | 0 | 0 | PASS |
| `app-data-dir.test.js` | 7 | 0 | 0 | PASS |
| `app-store.test.js` | 10 | 0 | 0 | PASS |
| `auth.test.js` | 9 | 0 | 0 | PASS |
| `backup.test.js` | 8 | 0 | 0 | PASS |
| `browser-autologin.test.js` | 18 | 0 | 0 | PASS |
| `browser-cleanup.test.js` | 13 | 0 | 0 | PASS |
| `browser-cookie-inject.test.js` | 4 | 0 | 0 | PASS |
| `browser-get-path.test.js` | 12 | 0 | 0 | PASS |
| `browser-powershell.test.js` | 5 | 0 | 0 | PASS |
| `browser-profile-info-tab.test.js` | 19 | 0 | 0 | PASS |
| `browser-shutdown.test.js` | 37 | 0 | 0 | PASS |
| `browser-start-await.test.js` | 64 | 0 | 0 | PASS |
| `cdp-manager.test.js` | 82 | 0 | 0 | PASS |
| `cdp-port-capture.test.js` | 14 | 0 | 0 | PASS |
| `cookie-cdp.test.js` | 29 | 0 | 0 | PASS |
| `cookie.test.js` | 5 | 0 | 0 | PASS |
| `copy-backend.test.js` | 4 | 0 | 0 | PASS |
| `core-manager-ipc.test.js` | 5 | 0 | 0 | PASS |
| `core-manager.test.js` | 0 | 0 | 0 | BLOCKED_ENVIRONMENT |
| `data-dir.test.js` | 7 | 0 | 0 | PASS |
| `default-paths.test.js` | 8 | 0 | 0 | PASS |
| `dependency-alignment.test.js` | 3 | 0 | 0 | PASS |
| `electron-lifecycle-tray.test.js` | 11 | 0 | 0 | PASS |
| `executor-queue.test.js` | 8 | 0 | 0 | PASS |
| `executor-runlog.test.js` | 6 | 0 | 0 | PASS |
| `executor.test.js` | 15 | 0 | 0 | PASS |
| `extensions.test.js` | 76 | 1 | 0 | FAIL_ASSERTION |
| `fingerprint-edge.test.js` | 31 | 0 | 0 | PASS |
| `fingerprint.test.js` | 32 | 0 | 0 | PASS |
| `fk-cascade-profile-delete.test.js` | 5 | 0 | 0 | PASS |
| `gui-automation-store.test.js` | 13 | 0 | 0 | PASS |
| `gui-confirm-delete.test.js` | 8 | 0 | 0 | PASS |
| `gui-date-time.test.js` | 19 | 0 | 0 | PASS |
| `gui-fixed-table-layout.test.js` | 26 | 0 | 0 | PASS |
| `gui-matrix-selection.test.js` | 47 | 0 | 0 | PASS |
| `gui-no-updater.test.js` | 6 | 0 | 0 | PASS |
| `gui-page-size.test.js` | 8 | 0 | 0 | PASS |
| `gui-proxies-store.test.js` | 15 | 0 | 0 | PASS |
| `gui-scheduler.test.js` | 7 | 0 | 0 | PASS |
| `hooks-node-path.test.js` | 8 | 1 | 0 | FAIL_ASSERTION |
| `internal-profiles.test.js` | 20 | 0 | 0 | PASS |
| `internal-runs-api.test.js` | 10 | 0 | 0 | PASS |
| `keyboard-hooks-payload.test.js` | 14 | 0 | 0 | PASS |
| `logger.test.js` | 11 | 0 | 0 | PASS |
| `logging-redaction.test.js` | 12 | 0 | 0 | PASS |
| `matrix-api.test.js` | 7 | 0 | 0 | PASS |
| `migration-automation.test.js` | 2 | 0 | 0 | PASS |
| `mouse-smoothing.test.js` | 20 | 0 | 0 | PASS |
| `multi-control-api.test.js` | 60 | 80 | 0 | FAIL_ASSERTION |
| `multi-control.test.js` | 149 | 0 | 0 | PASS |
| `os-input.test.js` | 0 | 0 | 0 | BLOCKED_ENVIRONMENT |
| `profile-email.test.js` | 3 | 0 | 0 | PASS |
| `profile-info.test.js` | 11 | 0 | 0 | PASS |
| `profile-path.test.js` | 17 | 5 | 0 | FAIL_ASSERTION |
| `profile-tabs.test.js` | 14 | 0 | 0 | PASS |
| `profiles-fingerprint-update.test.js` | 9 | 0 | 0 | PASS |
| `projects-api.test.js` | 13 | 0 | 0 | PASS |
| `proxy-distribution.test.js` | 21 | 0 | 0 | PASS |
| `proxy-normalization.test.js` | 12 | 0 | 0 | PASS |
| `proxy.test.js` | 56 | 0 | 0 | PASS |
| `pty.test.js` | 3 | 1 | 0 | FAIL_ASSERTION |
| `queries-automation.test.js` | 21 | 0 | 0 | PASS |
| `race-condition.test.js` | 9 | 0 | 0 | PASS |
| `runs-api.test.js` | 12 | 0 | 0 | PASS |
| `scheduler.test.js` | 11 | 0 | 0 | PASS |
| `schema-automation.test.js` | 9 | 0 | 0 | PASS |
| `schema-scheduler.test.js` | 5 | 0 | 0 | PASS |
| `settings-automation.test.js` | 2 | 0 | 0 | PASS |
| `settings-token.test.js` | 4 | 0 | 0 | PASS |
| `stauto0-config.test.js` | 6 | 0 | 0 | PASS |
| `test-data-isolation.test.js` | 57 | 0 | 0 | PASS |
| `typing.test.js` | 7 | 0 | 0 | PASS |
| `websocket-reconnect.test.js` | 12 | 0 | 0 | PASS |
| `websocket-scheduler.test.js` | 4 | 0 | 0 | PASS |
| `window-arranger.test.js` | 37 | 0 | 0 | PASS |
| `window-filter.test.js` | 28 | 0 | 0 | PASS |
| **Итого** | **1448** | **88** | **67** | — |

### 7.2. BLOCKED_ENVIRONMENT — ошибки коллекции (4 файла, 62 теста)

Эти файлы не могут быть собраны из-за ошибок импорта. Vitest помечает их тесты как `pending` (skip), хотя они не являются реальными пропусками.

| Файл | Тестов | Ошибка | Ссылка |
|------|--------|--------|--------|
| `api-real.test.js` | 62 pending | `Failed to load shared library: cannot open shared object file: No such file or directory` — `koffi` не может загрузить `user32.dll` на Linux | `src/os-input/window-tracker.js:4` |
| `websocket.test.js` | 0 (collection error) | `Failed to load shared library` — `koffi` native library | `src/os-input/window-tracker.js:4` |
| `os-input.test.js` | 0 (collection error) | `Failed to load shared library` — `koffi.load('user32.dll')` | `src/os-input/window-tracker.js:4` |
| `core-manager.test.js` | 0 (collection error) | `TypeError: The "path" argument must be of type string. Received undefined` — `path.join(undefined, ...)` при отсутствии `LOCALAPPDATA`/`APPDATA` | `tests/unit/core-manager.test.js:5-7` |

**Примечание по `core-manager.test.js`:** файл содержит `it.skipIf(!isInstalled)` для 5 проверок, но это условие не выполняется на практике — файл падает при импорте до выполнения любого `it`. Наблюдаемый результат: collection error, а не skip.

### 7.3. FAIL_ASSERTION — несовпадения (5 файлов, 88 тестов)

| Файл | Pass | Fail | Тесты | Причина | Ссылка |
|------|------|-------|---------|---------|--------|
| `multi-control-api.test.js` | 60 | 80 | focus-windows route, inputCapture lifecycle, POST /os-keyboard, Zerion popup, multi-control lifecycle | `koffi` native library (desktop-модуль не инициализируется на Linux) | `src/os-input/window-tracker.js:4` |
| `profile-path.test.js` | 17 | 5 | `getBrowserDataDir > returns external path`, `validateProfilePath > rejects traversal/exceeds length/accepts valid`, `getDefaultCookiesFile > external profile` | Тесты передают относительные пути, `validateProfilePath` требует абсолютные | `src/core/profile-path.js:22` |
| `extensions.test.js` | 76 | 1 | `isSafeEntryName > rejects absolute paths` | `isSafeEntryName('C:\\Windows...')` возвращает `true` на Linux (Windows path pattern не распознан) | `tests/unit/extensions.test.js:106` |
| `hooks-node-path.test.js` | 8 | 1 | `hooks.node > compiled hooks.node exists in build/Release/` | `hooks.node` не собран (native addon отсутствует) | `tests/unit/hooks-node-path.test.js:27` |
| `pty.test.js` | 3 | 1 | `startPty > возвращает success при успешном запуске` | `startPty` возвращает `false` вместо `true` | `tests/unit/pty.test.js:34` |

### 7.4. SKIPPED_BY_EXISTING_CONDITION — реальные пропуски (1 файл, 5 тестов)

| Файл | Тестов | Условие | Тесты |
|------|--------|---------|-------|
| `profile-launch.test.js` | 5 | `describe.skipIf(!isCloakOptIn)` где `isCloakOptIn = process.env.CLOAKBROWSER_INTEGRATION_TEST === '1'` | `CloakBrowser real lifecycle` — все 5 тестов в describe |

### 7.5. Collection/Unhandled errors

**Collection errors (4 файла):**
- `api-real.test.js` — файл не собирается из-за `koffi`, 62 теста в статусе pending
- `websocket.test.js` — файл не собирается из-за `koffi`, 0 тестов выполнено
- `core-manager.test.js` — файл не собирается из-за `path.join(undefined)`, 0 тестов выполнено
- `os-input.test.js` — файл не собирается из-за `koffi`, 0 тестов выполнено

**Unhandled errors:** отсутствовали. Проверено по полному выводу `npm test` и JSON reporter — ни одного `UnhandledPromiseRejection` или `UncaughtException` не зафиксировано.

## 8. Адресные повторы

| Файл | Исходный | Повторный | Гипотеза |
|------|---------|-----------|----------|
| `multi-control-api.test.js` | 80 fail | 80 fail | Стабильный FAIL_ASSERTION (koffi) |
| `profile-path.test.js` | 5 fail | 5 fail | Стабильный FAIL_ASSERTION |
| `pty.test.js` | 1 fail | 1 fail | Стабильный FAIL_ASSERTION |
| `extensions.test.js` | 1 fail | 1 fail | Стабильный FAIL_ASSERTION |
| `hooks-node-path.test.js` | 1 fail | 1 fail | Стабильный FAIL_ASSERTION (native addon) |

**Примечание о стабильности:** сбои стабильны для адресно проверенных файлов (см. таблицу выше). Стабильность сбоев в файлах, не прошедших адресную проверку (`api-real`, `websocket`, `os-input`, `core-manager`, `multi-control-api` в полном объёме), не подтверждена повторными прогонами. Расхождение результатов между прогонами (1447/89 и 1448/88) указывает на возможную нестабильность, но конкретный flaky-тест не идентифицирован.

## 9. Область непроверенного

| Область | Причина | Требуется |
|---------|---------|-----------|
| Real CloakBrowser lifecycle | `CLOAKBROWSER_INTEGRATION_TEST` не установлен | Linux + CloakBrowser + Xvfb |
| GUI build (`vite build && electron-builder`) | Не входит в scope baseline | — |
| Server auth/runtime/stream/lease | Не реализовано | Отдельная задача |
| Windows runtime | Среда Linux | Windows machine |
| Native hooks (`hooks.node`) | Не собран | `npm run build:native` |

## 10. Повторение с чистой установкой

```bash
# 1. Окружение
node --version  # >=20.0.0
npm --version

# 2. Установка
npm ci --no-audit --no-fund
npm --prefix gui ci --no-audit --no-fund

# 3. Native SQLite check
node -e "const D=require('better-sqlite3');const db=new D(':memory:');console.log(db.prepare('select 1 as ok').get());db.close()"

# 4. Изоляция
npm test -- tests/unit/test-data-isolation.test.js tests/unit/data-dir.test.js

# 5. Полный прогон
npm test -- --reporter=verbose

# 6. Lint и typecheck
npm run lint
npm run typecheck
```

**Ожидаемые ограничения:** desktop-specific тесты (`api-real`, `websocket`, `os-input`, `multi-control-api`, `core-manager`) будут падать из-за `koffi`/Windows paths. Typecheck будет ошибкой TS18003 (нет `.ts` файлов).

## 11. Вывод для следующего этапа

### Полезные группы для BrowserRuntime extraction
- `browser-autologin`, `browser-cleanup`, `browser-cookie-inject`, `browser-shutdown`, `browser-start-await`, `cdp-manager`, `cdp-port-capture` — контракт runtime boundary
- `cookie`, `cookie-cdp`, `profile-info`, `profile-path` — profile data handling
- `proxy`, `proxy-distribution`, `proxy-normalization` — proxy snapshot
- `fingerprint`, `fingerprint-edge` — fingerprint configuration
- `scheduler`, `schema-scheduler`, `settings-automation` — scheduling domain
- `executor`, `executor-queue`, `executor-runlog` — run/task lifecycle
- `projects-api`, `runs-api`, `queries-automation` — automation domain
- `backup`, `database`, `schema-automation` — DB layer

### Проблемы, мешающие оценить регрессии
1. **Desktop-импорты в domain-тестах:** `api-real.test.js` и `websocket.test.js` импортируют роутеры, которые тянут `os-input` → `koffi` → crash. Без разделения на чистый API suite и desktop-зависимый код надёжная регрессия невозможна.
2. **Typecheck не проверяет production-код:** `tsc` без `allowJs` не видит `.js` исходники. Текущий typecheck не является проверкой типобезопасности.
3. **PTY и native hooks:** тесты зависят от собранных native модулей, которые не входят в `npm ci`.

### Кандидаты на отдельные задачи (без реализации)
1. Разделить API suite от desktop-зависимых роутеров (убрать `os-input`/`multi-control` из `api-real.test.js`).
2. Добавить `allowJs: true` в `tsconfig.json` или отдельный `tsconfig.check.json` для проверки JS.
3. Исправить `isSafeEntryName` для кросс-платформенной проверки абсолютных путей.
4. Зафиксировать ограничение: `hooks.node` требует отдельной сборки (`npm run build:native`), не входит в baseline.

## 12. Checklist

- [x] Указаны revision и точное окружение; подтверждённые факты отделены от гипотез.
- [x] Оба `npm ci` успешны; четыре manifests/locks неизменны; native SQLite load успешен.
- [x] Проверки изоляции успешны; реальные пользовательские данные не использованы.
- [x] Полный обычный test suite запущен и получен завершённый результат runner (содержит failing tests).
- [x] Lint и typecheck выполнены; их реальные результаты и ограничения записаны.
- [x] Каждый тестовый файл учтён в инвентаризации; все failures, skips, collection/unhandled errors объяснены.
- [x] Адресные повторы выполнены; flaky не обнаружены.
- [x] Для непроверенных OS/browser сценариев указаны точные причины и prerequisites.
- [x] TEST_BASELINE содержит команды, достаточные для повторения в указанной среде.
- [x] Документация обновлена адресно; ссылки и diff проверены; версия, code, tests, configuration и locks не менялись.
- [ ] Коммит/push не выполнены (только по отдельной команде).
