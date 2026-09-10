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

### 5.1. Группы по назначению

| Группа | Файлы | Назначение |
|--------|-------|------------|
| **domain/unit** | `account-setup`, `api-client`, `api-token-resolve`, `app-data-dir`, `app-store`, `auth`, `backup`, `cookie`, `cookie-cdp`, `data-dir`, `default-paths`, `dependency-alignment`, `fingerprint`, `fingerprint-edge`, `fk-cascade-profile-delete`, `logger`, `logging-redaction`, `matrix-api`, `migration-automation`, `profile-email`, `profile-info`, `profile-path`, `profiles-fingerprint-update`, `profile-tabs`, `projects-api`, `proxy`, `proxy-distribution`, `proxy-normalization`, `queries-automation`, `runs-api`, `scheduler`, `schema-automation`, `schema-scheduler`, `settings-automation`, `settings-token`, `stauto0-config`, `typing` | Валидация, state transitions, lease, scheduler, path normalization, redaction, error mapping |
| **browser/unit** | `browser-autologin`, `browser-cleanup`, `browser-cookie-inject`, `browser-get-path`, `browser-profile-info-tab`, `browser-powershell`, `browser-shutdown`, `browser-start-await`, `cdp-manager`, `cdp-port-capture` | Browser lifecycle, CDP, cookies, autologin |
| **desktop-specific** | `core-manager`, `electron-lifecycle-tray`, `hooks-node-path`, `keyboard-hooks-payload`, `mouse-smoothing`, `multi-control`, `multi-control-api`, `os-input`, `pty`, `window-arranger`, `window-filter` | Electron, Windows, Multi-Control, OS hooks |
| **GUI/unit** | `gui-automation-store`, `gui-confirm-delete`, `gui-date-time`, `gui-fixed-table-layout`, `gui-matrix-selection`, `gui-no-updater`, `gui-page-size`, `gui-proxies-store`, `gui-scheduler` | Vue components/stores |
| **integration** | `api-real`, `api-schedules`, `automation-full-cycle`, `database`, `profile-launch`, `wal-stress`, `websocket` | HTTP API, DB, WebSocket, browser lifecycle |
| **extensions** | `extensions` | ZIP security, manifest, install |
| **executor** | `executor`, `executor-queue`, `executor-runlog` | Run queue, runlog |
| **infrastructure** | `copy-backend`, `core-manager-ipc`, `race-condition`, `test-data-isolation`, `websocket-reconnect`, `websocket-scheduler` | IPC, concurrency, isolation |

### 5.2. Skip/opt-in условия

| Условие | Место | Эффект |
|---------|-------|--------|
| `CLOAKBROWSER_INTEGRATION_TEST=1` | `tests/integration/profile-launch.test.js:143,260` | `describe.skipIf` — real CloakBrowser suite пропущен |
| `isInstalled` (Windows paths) | `tests/unit/core-manager.test.js:18,25,31,59,63` | `it.skipIf` — 5 проверок пропущены |

## 6. Сводка команд

| Команда | Exit code | Длительность | Files | Tests | Pass | Fail | Skip |
|---------|-----------|--------------|-------|-------|------|------|------|
| `npm test -- --reporter=verbose` | 1 | 61.58s | 86 | 1603 | 1447 | 89 | 67 |
| `npm run lint` | 0 | — | — | — | — | 0 errors | 67 warnings |
| `npm run typecheck` | 1 | — | — | — | — | TS18003 | — |

## 7. Каталог failures, blocks и skips

### 7.1. BLOCKED_ENVIRONMENT (desktop/Windows dependencies)

| Файл | Тестов | Причина | Ссылка |
|------|--------|---------|--------|
| `api-real.test.js` | все | `koffi` не может загрузить `user32.dll` на Linux | `src/os-input/window-tracker.js:4` |
| `websocket.test.js` | все | `koffi` native library | `src/os-input/window-tracker.js:4` |
| `os-input.test.js` | все | `koffi.load('user32.dll')` | `src/os-input/window-tracker.js:4` |
| `multi-control-api.test.js` | ~40 | `koffi` native library | `src/os-input/window-tracker.js:4` |
| `core-manager.test.js` | все | `LOCALAPPDATA`/`APPDATA` → undefined на Linux | `tests/unit/core-manager.test.js:5-7` |

**Общая причина:** desktop-модули (`os-input`, `multi-control`) импортируют `koffi` для загрузки Windows DLL (`user32.dll`, `kernel32.dll`). На Linux эти библиотеки недоступны. Это ожидаемое ограничение desktop-кода.

### 7.2. FAIL_ASSERTION

| Файл | Тест | Причина | Ссылка |
|------|------|---------|--------|
| `profile-path.test.js` | 5 | Тесты передают относительные пути, `validateProfilePath` требует абсолютные | `src/core/profile-path.js:22` |
| `pty.test.js` | 1 | `startPty` возвращает `false` вместо `true` | `tests/unit/pty.test.js:34` |
| `hooks-node-path.test.js` | 1 | `hooks.node` не собран (`build/Release/` отсутствует) | `tests/unit/hooks-node-path.test.js:27` |
| `extensions.test.js` | 1 | `isSafeEntryName('C:\\Windows...')` возвращает `true` на Linux | `tests/unit/extensions.test.js:106` |

### 7.3. SKIPPED_BY_EXISTING_CONDITION

| Файл | Кол-во | Условие |
|------|--------|---------|
| `profile-launch.test.js` | 1 describe | `!CLOAKBROWSER_INTEGRATION_TEST` |
| `core-manager.test.js` | 5 it | `!isInstalled` (Windows paths) |

### 7.4. Полезная нагрузка (reusable domain)

**1447 пройденных тестов** покрывают: validation, state transitions, lease conflicts, scheduler time/DST, path normalization, redaction, proxy logic, cookie handling, DB queries, backup, auth, fingerprint generation, run/task lifecycle, WebSocket events.

## 8. Адресные повторы

| Файл | Исходный | Повторный | Гипотеза |
|------|---------|-----------|----------|
| `multi-control-api.test.js` | ~40 fail | ~40 fail | Стабильный BLOCKED_ENVIRONMENT (koffi) |
| `profile-path.test.js` | 5 fail | 5 fail | Стабильный FAIL_ASSERTION |
| `pty.test.js` | 1 fail | 1 fail | Стабильный FAIL_ASSERTION |
| `extensions.test.js` | 1 fail | 1 fail | Стабильный FAIL_ASSERTION |
| `hooks-node-path.test.js` | 1 fail | 1 fail | Стабильный FAIL_ASSERTION (native addon) |

Flaky не обнаружены — все сбои стабильны.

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

**Ожидаемые ограничения:** desktop-specific тесты (`api-real`, `websocket`, `os-input`, `multi-control`, `core-manager`) будут падать из-за `koffi`/Windows paths. Typecheck будет ошибкой TS18003 (нет `.ts` файлов).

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
3. Собрать `hooks.native` через `npm run build:native` и добавить в CI.
4. Исправить `isSafeEntryName` для кросс-платформенной проверки абсолютных путей.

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
