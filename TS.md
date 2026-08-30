-------------------------------
## SOFTWARE REQUIREMENTS SPECIFICATION (SRS) / ТЕХНИЧЕСКОЕ ЗАДАНИЕ
## AI-Driven Web Automation Platform на базе антидетект-браузера (MVP аналог AdsPower + ферма автоматизации)
**Версия системы:** 1.6.2 | **Multi-Control:** 0.19.0 | **Дата ревизии:** 2026-08-30 | **Ф7 Automation Matrix:** ✅ **Scheduler:** ✅

> **Принцип маркировки:** ✅ РЕАЛИЗОВАНО в коде | ⚠️ ЧАСТИЧНО | ❌ НЕ РЕАЛИЗОВАНО (в ТЗ, но в коде нет). Каждое утверждение о статусе подкреплено ссылкой на реальный файл аудита.
> **Спутник-документ:** [TS_INTEGRATION.md](./TS_INTEGRATION.md) — миграция Python-фреймворка stAuto0 на интеграцию с MultiManager.
-------------------------------

## 1. Общие сведения и архитектура системы

Продукт — гибрид антидетект-браузера и платформы Web3-автоматизации. В v1.1.0 направление смещается от «чистого антидетекта» к **AI-Driven Web Automation Platform** (квесты, дроп-охота, мультиаккаунтинг с кошельками/соцсетями), при этом ядро антидетекта остаётся фундаментом.

Архитектура жёстко разделена на два независимых слоя:

1. **Core-движок (Бэкенд):** Консольное Node.js-приложение (Express + better-sqlite3), работающее в фоновом режиме ОС. Предоставляет локальный REST API + WebSocket для управления БД, жизненным циклом процессов браузера и задачами автоматизации. ✅ `src/index.js`, `src/core/app.js`
2. **GUI (Фронтенд):** Графическая десктопная оболочка (Electron + Vue 3), выполняющая роль визуального интерфейса. GUI коммуницирует с Core исключительно через локальные HTTP-запросы и WebSocket. ✅ `gui/src/main/index.js`, `gui/src/renderer/`

Система кроссплатформенная (Windows 11, macOS, Linux). Полный антидетект-стек реализован; модули автоматизации (Web3, планировщик) — к реализации (см. Roadmap, раздел 11).

**Технологический стек Core:**
- Node.js ≥ 20.x, Express 4.x, better-sqlite3 (WAL + ACID), pino (логирование), ws (WebSocket), socks (SOCKS5-proxy), adm-zip, ghost-cursor, tree-kill, koffi (FFI для нативных Windows-хуков)

**Тестирование:** Vitest (unit + integration), 763 тестов (49 файлов). ✅ `tests/`, `vitest.config.js`

-------------------------------
## 2. Безопасность и авторизация локального API ✅ РЕАЛИЗОВАНО

- **Локальный хост:** Core открывает порт только на `127.0.0.1`. ✅ `src/index.js:27`
- **Handshake:** GUI при fork Core передаёт порт через **env `PORT=N`**. API-токен резолвится самим backend по приоритету `--api-token=` → `API_TOKEN` → сохранённый `system_config.api_token` → новая генерация; Electron-запуск использует постоянный токен из БД. ✅ `gui/src/main/core-manager.js`, `src/index.js`
- **Авторизация:** Все HTTP-запросы требуют `Authorization: Bearer SECRET`. Middleware возвращает 401 при отсутствии/несовпадении токена. Если токен не инициализирован — 503. ✅ `src/api/auth.js`
- **WebSocket Authentication:** `/ws` требует `?token=` query parameter. Без валидного токена — `ws.close(4401)`. ✅ `src/core/websocket.js`
- **Постоянный API-токен:** `system_config.api_token` генерируется один раз при первом запуске и переиспользуется при перезапусках. Ротация из Settings (`POST /api/settings/api-token/regenerate`) действует немедленно, закрывает WebSocket-соединения и инвалидирует старый токен. ✅ `src/index.js`, `src/api/settings.js`, `src/api/auth.js`, `gui/src/renderer/views/Settings.vue`
- **Доступ для ИИ-агентов:** Токен доступен для копирования в Settings GUI. ✅ `gui/src/renderer/views/Settings.vue`
- **Health:** `GET /health` — `{"status":"ok"}` (до middleware авторизации). ✅ `src/core/app.js:20`
- **Публичный локальный endpoint (v1.5.1):** `GET /profile-info/:profileId` — HTML-страница с безопасной проекцией данных профиля (подключён до `authMiddleware`, без авторизации и rate limiter, только loopback). Показывает 8 полей: `name` (в `<title>` и `<h1>`), `email`, `wallet_evm_address`, `wallet_sol_address`, `twitter_username` как X username, `discord_username`, IP и локация прокси (`last_ip`, `location`); отсутствующие значения — placeholder «Не указано»; неизвестный `profileId` — 404. Секреты (`email_password`, `wallet_password`, `twitter_password`, `twitter_auth_token`, `twitter_email`, `discord_password`, `discord_token`, `discord_email`, proxy credentials, fingerprint seed) не попадают в HTML/JSON/логи; HTML escaping всех пользовательских значений. При старте профиля (`POST /api/browser/:id/start`) в конце запуска (после `loadExtensionsViaCDP` и `runManualAutologin`) открывается информационная вкладка `http://127.0.0.1:<port>/profile-info/<profileId>`: если осталась пустая `about:blank`-вкладка, страница открывается в ней (`Target.attachToTarget` + `Page.navigate`), иначе создаётся новый target (`Target.createTarget`); порт — из `req.socket.localPort` start-запроса (работает при нестандартном порте MultiManager); сбой CDP не ломает запуск (warning, лог только `profileId` + категория, URL не логируется). ✅ `src/api/profile-info.js`, `src/core/app.js`, `src/api/browser.js`

-------------------------------
## 3. Хранение данных (База данных и локальные файлы) ⚠️ РАСШИРЯЕТСЯ

- **Тип БД:** SQLite через нативную `better-sqlite3`. ✅ `src/db/index.js`
- **Режим:** WAL + ACID (pragma `journal_mode=WAL`, `foreign_keys=ON`). ✅ `src/db/index.js:35-36`
- **Директория приложения:**
  - **Windows:** `%APPDATA%/MultiManager/` ✅ `src/core/data-dir.js`
  - **macOS:** `~/Library/Application Support/MultiManager/`
  - **Linux:** `~/.config/MultiManager/`
- **Канонический путь профилей:** `%APPDATA%/MultiManager/profiles/{UUID}/BrowserData/` ✅ `src/core/profile-path.js`, используется в `src/api/browser.js:286,476`
  > **Примечание:** документ TS_ADDON предлагал путь `profiles_data/{UUIDv4}`. Каноническим закреплён реально работающий путь `profiles/{UUID}` — переименование не требуется.

### 3.1. Существующая схема БД ✅ РЕАЛИЗОВАНО (`src/db/schema.js`)
| Таблица | Назначение |
|---------|-----------|
| `profiles` | Профили браузера (16 колонок — см. ниже) |
| `proxies` | Прокси (тип, хост, порт, авторизация, rotation_url, last_ip, is_active) |
| `cookies` | Куки профилей |
| `profile_logs` | Логи профилей |
| `system_config` | Системные настройки (key-value) |

**`profiles` (30 колонок, всё ✅):** `id` (UUIDv4 PK), `number`, `name`, `proxy_id` FK, `fingerprint_seed`, `platform`, `user_agent`, `screen_resolution`, `hardware_cores`, `hardware_memory`, `extensions` (JSON), `tags` (JSON), `notes`, `status` (stopped|starting|running), `pid`, `timezone`, `email`, `email_password`, `twitter_username`, `twitter_password`, `twitter_auth_token`, `twitter_email`, `discord_username`, `discord_password`, `discord_token`, `discord_email`, `wallet_evm_address`, `wallet_sol_address`, `wallet_password`, `created_at`, `updated_at`.

### 3.2. Расширение схемы v1.1.0 ✅ РЕАЛИЗОВАНО (Roadmap Ф1)

**Новые колонки таблицы `profiles`:**
| Колонка | Тип | Назначение |
|---------|-----|-----------|
| `timezone` | TEXT (обязателен при создании) | Прокидывается через CDP `Emulation.setTimezoneOverride` при старте. Определяется автоматически по IP прокси или задаётся вручную. |
| `email` | TEXT | Email аккаунта |
| `email_password` | TEXT | Пароль почты |
| `twitter_username` | TEXT | Логин X/Twitter |
| `twitter_password` | TEXT | Пароль X |
| `twitter_auth_token` | TEXT | Auth token X |
| `twitter_email` | TEXT | Email X |
| `discord_username` | TEXT | Логин Discord |
| `discord_password` | TEXT | Пароль Discord |
| `discord_token` | TEXT | Token Discord |
| `discord_email` | TEXT | Email Discord |
| `wallet_evm_address` | TEXT | EVM-адрес (публичный) |
| `wallet_sol_address` | TEXT | Solana-адрес (публичный) |
| `wallet_password` | TEXT | Пароль расширения Zerion (может быть пустым/NULL) |

> **🛑 КРИТИЧНОЕ РЕШЕНИЕ:** приватных ключей (`wallet_evm_private`, `wallet_sol_private`) **В СХЕМЕ НЕТ**. Сид-фразы хранятся только во временном файле `config/auto_sids.py` и уничтожаются после инициализации (см. TS_INTEGRATION.md §5). Recovery кошелька по базе невозможен по дизайну — это сознательный параноидальный выбор.

**Миграция:** через `ALTER TABLE ADD COLUMN` — реализована в `src/db/schema.js:migrateTables()`. При инициализации БД проверяет `PRAGMA table_info` и добавляет недостающие колонки.

### 3.3. Новые таблицы Automation Matrix ✅ (Roadmap Ф7)

**`projects`** — проекты/скрипты из stAuto0:
| Колонка | Тип | Назначение |
|---------|-----|-----------|
| `name` | TEXT PK | Имя файла без .py (concrete, allscale...) |
| `display_name` | TEXT | Человеческое название (Concrete Points) |
| `module_path` | TEXT | Путь модуля для динамического импорта |
| `class_name` | TEXT | Имя класса Python |
| `is_active` | INTEGER | 1/0 — возможность временно отключить проект |
| `default_config` | TEXT JSON | Параметры по умолчанию (referral_codes и т.д.) |
| `created_at`, `updated_at` | DATETIME | |

Синхронизируются из `{stAuto0_path}/projects/*.py` + `{stAuto0_path}/config/projects.py` через `POST /api/projects/sync`. На GET `/api/matrix` проекты читаются из таблицы `projects` в БД (только `is_active = 1`), что гарантирует консистентность с настройками проектов. `default_config.accounts` определяет допустимые диапазоны профилей для каждого проекта.

**`project_profile_config`** — матрица отметок Проекты×Профили:
| Колонка | Тип | Назначение |
|---------|-----|-----------|
| `project_name` | TEXT FK → projects(name) | |
| `profile_id` | TEXT FK → profiles(id) | |
| `is_enabled` | INTEGER | 0/1 — чекбокс в матрице |
| `config_override` | TEXT JSON | Переопределение параметров для конкретной пары |

**`runs`** — групповая задача (batch запуск):
| Колонка | Тип | Назначение |
|---------|-----|-----------|
| `id` | TEXT UUIDv4 PK | |
| `name` | TEXT | Имя запуска |
| `status` | TEXT | pending \| running \| completed \| partial \| cancelled |
| `parallel_limit` | INTEGER | Максимум одновременных аккаунтов |
| `total_tasks` | INTEGER | Всего клеток в этом run |
| `completed_tasks` | INTEGER | Выполнено |
| `success_tasks` / `failed_tasks` | INTEGER | Успешно / с ошибками |
| `started_at`, `completed_at`, `created_at` | DATETIME | |

**`run_tasks`** — каждая клетка матрицы в рамках конкретного run:
| Колонка | Тип | Назначение |
|---------|-----|-----------|
| `id` | INTEGER PK AUTOINCREMENT | |
| `run_id` | TEXT FK → runs(id) | |
| `project_name` | TEXT FK → projects(name) | |
| `profile_id` | TEXT FK → profiles(id) | |
| `status` | TEXT | pending \| running \| success \| failed |
| `exit_code` | INTEGER | Код выхода Python |
| `log_file_path` | TEXT | Путь к логу |
| `attempts` | INTEGER | Сколько попыток заняло |
| `error_message` | TEXT | Текст ошибки от Python (zerion login, etc.) |
| `started_at`, `completed_at` | DATETIME | |

### 3.4. Порт и токен Core (согласование порта и API-токена)
GUI передаёт порт бэкенду через **env-переменную `PORT=N`** ✅ `gui/src/main/core-manager.js`. API-токен для Electron не передаётся через env: backend резолвит постоянный токен из `system_config.api_token` (или генерирует и сохраняет при первом запуске) и сообщает его main process через IPC `process.send({ type: 'api-token', token })`. CLI-аргумент `--api-token=` и env `API_TOKEN` остаются приоритетными для ручного запуска и не перезаписываются в БД.

-------------------------------
## 4. Функциональные модули системы

### 4.1. Генератор случайных отпечатков (Fingerprint Generator) ✅ РЕАЛИЗОВАНО
- `POST /api/fingerprint/generate` — генерация под платформу (windows|macos|linux). ✅ `src/fingerprint/index.js`, `src/api/fingerprint.js`
- Случайный подбор UA, разрешения, ядер CPU, ОЗУ, WebGL-renderer, fingerprint_seed. Логические проверки исключают невалидные комбинации (например, Safari UA на Windows).

### 4.2. Менеджер прокси и ротация (Proxy Manager) ✅ РЕАЛИЗОВАНО
- CRUD `CRUD /api/proxies`, `POST /api/proxies/import`, `POST /api/proxies/:id/check`. ✅ `src/api/proxies.js`
- Протоколы HTTP/HTTPS/SOCKS5. Четыре формата парсинга. ✅ `src/proxy/index.js:7-39`
- **Дедупликация:** при добавлении одиночного или массового импорта прокси проверяется уникальность по нормализованной паре `host:port`: `host` приводится через `trim()` + `toLowerCase()` перед сравнением и записью, в БД хранится нормализованный `host`. Дубликаты отбрасываются с сообщением в ответе (`duplicate_count`, `duplicates`). `PUT /api/proxies/:id` перед обновлением проверяет конфликт по нормализованной паре и при занятом `host:port` другой записью возвращает 409 без изменения записи; обновление записи на её собственный нормализованный `host:port` допустимо. Поиск выполняется через `LOWER(TRIM(host)) = ? AND port = ?`, поэтому находит и старые ненормализованные записи без миграции. ✅ `src/api/proxies.js`, `src/db/queries.js`
- Ротация мобильных прокси: GET к `proxy_rotation_url`, пауза 3 сек. ✅ `src/proxy/index.js:180`
- Proxy Checker: тестовый запрос к `api.ipify.org`; при недоступности — 412 Precondition Failed. ✅ `src/api/browser.js:263-276`
- Автоопределение типа (HTTP→SOCKS5 fallback). ✅ `src/proxy/index.js:163-175`
- Флаг браузера `--proxy-server={type}://{user}:{pass}@{host}:{port}`. ✅ `src/api/browser.js:307`
- **GUI (v1.4.1):** единый `ProxyModal.vue` для создания/редактирования прокси. Столбец Connection (host:port одной строкой). Столбец Accounts (имена привязанных профилей, кликабельны → редактирование). Кнопка Check доступна в 3 местах (главная, страница прокси, модал). Чекбоксы для множественного выбора + кнопки "Check Selected" / "Delete Selected". Пагинация с dropdown размера страницы (10/20/50/100).
- **GUI:** колонка `#` на странице прокси — последовательная нумерация строк в порядке отображения (UI-индекс, продолжается между страницами с учётом `pageSize`, не хранится в БД и не передаётся в API).
- **Распределение прокси по аккаунтам (v1.5.1):** две операции на вкладке «Прокси» — «Распределить используемые прокси» (источник — уникальные `proxy_id` профилей) и «Распределить все прокси» (источник — все записи `proxies`). Двухфазный поток: `POST /api/proxies/distribute/preview` последовательно проверяет кандидатов существующей логикой `checkProxy`/`rotateProxy` (rotation → ожидание 3 c → check) и обновляет технические поля (`is_active`, `last_ip`, location); GUI показывает подтверждающее окно со статистикой (проверено/рабочих/нерабочих прокси, число аккаунтов); после подтверждения `POST /api/proxies/distribute` назначает случайные рабочие прокси всем профилям (включая аккаунты без прокси и `running`) в стабильном порядке `profiles.number`, одной SQLite-транзакцией, с циклическим повторным использованием списка (внутри цикла прокси не повторяются). При пустом рабочем наборе текущие назначения сохраняются. Финальная фаза повторно валидирует `working_proxy_ids` относительно источника режима. Credentials прокси не возвращаются и не логируются. ✅ `src/api/proxies.js`, `src/api/validate.js`, `src/db/queries.js`, `gui/src/renderer/views/Proxies.vue`

### 4.3. Управление куки (Cookie Import/Export) ✅ РЕАЛИЗОВАНО (частично — GUI)
- `GET|POST|DELETE /api/cookies/:profileId`, экспорт в JSON/Netscape. ✅ `src/api/cookies.js`, `src/cookie/inject.js`
- Таблица `cookies` — очередь одноразового импорта. Применение после запуска профиля через CDP `Network.setCookies` на browser-level WebSocket (без `sessionId`); подтверждение через `Network.getAllCookies` по ключу `(domain, path, name)` без сравнения `value`; удаляются только подтверждённые записи по snapshot DB `id`; при ошибке записи сохраняются для повтора. Файл `Default/Cookies` не читается и не перезаписывается. ✅ `src/cookie/inject.js`, `src/api/browser.js:651-654`
- Экспорт запущенного профиля — актуальные cookies через CDP `Network.getAllCookies`; остановленного — только оставшиеся в очереди записи. ✅ `src/api/cookies.js:63-108`

### 4.4. Логика синхронизатора (Multi-Control) v0.19.0 ✅ РЕАЛИЗОВАНО
- CDP-синтез мыши/скролла + Native OS hooks (WH_KEYBOARD_LL) как единственный источник клавиатуры (v0.16.0: CDP-клавиатура удалена, double dispatch устранён). ✅ `src/multi-control/`, `src/os-input/native-hooks/`
- Текст в slave через `Input.insertText` — `charInput` вычисляется addon'ом через `ToUnicodeEx` (раскладка, Shift, CapsLock, AltGr, dead keys). ✅ `src/os-input/native-hooks/hooks.cc`, `gui/src/main/keyboard-hooks-payload.js`
- **Источник ввода по PID (v0.18.0):** каждое событие клавиатуры несёт `sourcePid` (PID foreground-окна из `KeyboardProc`); `/os-keyboard` рассылает в slave только события из master-профиля (`pq.getById(masterId)?.pid`), ввод из slave/других окон игнорируется. ✅ `src/os-input/native-hooks/hooks.cc`, `src/os-input/native-hooks/index.js`, `gui/src/main/keyboard-hooks-payload.js`, `gui/src/main/keyboard-hooks.js`, `src/api/multi-control.js`
- **Единый текстовый канал (v0.18.0):** printable `keyDown` не dispatch-ится — символ идёт только `charInput → Input.insertText`; управляющие символы C0/DEL (`\b`, `\t`, `\r`, `\x7f` из `ToUnicodeEx` для Backspace/Tab/Enter/Delete) текстом не считаются, управляющие клавиши форвардятся с `text: ''`. ✅ `src/multi-control/index.js`, `src/os-input/native-hooks/index.js`, `gui/src/main/keyboard-hooks-payload.js`
- Browser-сочетания: Ctrl+T/W/N обрабатывает нативный hook (Ctrl+T — нативный таб + `/json` polling). ✅ `src/api/multi-control.js`
- MouseSmoother (ghost-cursor path(), Безье + Fitts + overshoot), `flush()` перед кликом; параметры адаптируются к числу slave, устаревшие точки пропускаются. ✅ `src/multi-control/mouse-smoothing.js`
- Входящие `mousemove` троттлятся (16 мс, `latest-event-wins`); координаты slave без двойного вычитания scroll. ✅ `src/multi-control/index.js`
- **Синхронизация wheel и scroll в mapped вкладках (2026-08-30, v0.20.0):** wheel — основной канал пользовательской прокрутки: `SYNC_EVENT_SCRIPT` шлёт `{clientX, clientY, deltaX, deltaY, deltaMode, ctrlKey/altKey/shiftKey/metaKey, scrollX, scrollY}`; `InputCapture` нормализует delta ровно один раз (deltaMode 0/1/2 → ×1/×16/×800, ненумерические → 0) и эмитит `wheel` → `controller.onWheel` → CDP `Input.dispatchMouseEvent('mouseWheel')` в mapped session каждого slave (viewport-координаты `max(0, round(clientX/clientY))`, modifiers bitmask Alt=1/Ctrl=2/Meta=4/Shift=8, `pointerType:'mouse'`; один wheel → один dispatch на slave; fallback на default/info session запрещён даже при `activeMasterTab === null`). Container/SPA scroll не меняет `window.scrollY` — его обеспечивает только native wheel hit testing. Authoritative document scroll (`window.scroll` → абсолютные `scrollX/scrollY` → `Runtime.callFunctionOn('window.scrollTo(x, y)')`) сохранён отдельным каналом коррекции для clamp/layout-выравнивания, программного scroll и PageUp/Home и т.п.; wheel не порождает synthetic scroll. Готовность default execution context: `executionContextId`/`executionContextRevision`/`contextWaiters` в каждой сессии, обработка `executionContextCreated/Destroyed/Cleared` и main-frame `frameNavigated` (ID сбрасывается, waiters НЕ разрешаются до нового context), `waitForDefaultExecutionContext(profileId, sessionId, {timeoutMs, afterRevision})` (немедленный возврат готового context / ожидание нового по revision / null по timeout / null при disconnect/destruction/stop). `_applyDocumentScroll` ждёт context (1000 мс), после await повторно проверяет активность controller/существование slave/актуальность mapped session/generation; timeout + актуальная generation → pending возвращается и планируется повтор через 50 мс (макс. 20 попыток на generation, затем `scrollSyncDiscarded`); `scrollToSession` при context-lost очищает только совпавший `executionContextId` и возвращает `{applied:false, reason:'context-lost'}` → те же retry-правила. `navigateToSession` асинхронный: `Page.navigate` → сброс ID → ожидание нового context (revision выше прежнего) → `{navigated:true, contextReady}`. Pair-sync не навигирует повторно: identity candidate и target, созданный с expected URL, получают только attach/map; существующий mapping сравнивает текущий URL через HTTP `/json` (совпал — не навигировать, иначе ровно одна `navigateToSession`); new-tab blank при смене на реальный URL навигируется один раз; `contextReady:false` → pair outcome `retry`. Console fallback `Runtime.consoleAPICalled` передаёт фактический `sessionId` в `onEvent` (как `bindingCalled`) — unknown session безопасно пропускается. Диагностика: `wheelEventsReceived`, `wheelDispatchApplied`, `wheelDispatchSkippedNoMapping`, `scrollContextWaits`, `scrollContextTimeouts`, `scrollContextRetries`. ✅ `src/api/multi-control.js`, `src/multi-control/index.js`, `src/multi-control/cdp-manager.js`, `src/os-input/input-capture.js`
- **Надёжная синхронизация Zerion popup (v0.19.0):** распознавание только `chrome-extension://` через `getChromeExtensionInfo` + `getZerionRuntimeIdForProfile` (`resolveRuntimeId` из `profile.extensions` конкретного профиля, `getBrowserDataDir`, кэш 5с) + `classifyMasterUrl` (`zerion-popup`/`unknown-extension`/`http`); `_findNativeSlaveTab(slaveId, expectedUrl)` — для Zerion polling 2–3с шаг 200мс через `getHttpTabs`, исключает `tabMapping` для slave, принимает только `page` с совпадающим Zerion ID конкретного slave и `pathname` master-popup (query/hash игнорируются), для `http(s)` 2×150мс; `syncNewMasterTab` — трёхветочная классификация (Zerion без `createTab`, unknown-extension warning без `createTab`, `http(s)` `createTab`→`attach`→`map`), параллельное `Promise.all` для slave, `discoverActiveTab` для Zerion fire-and-forget не блокирует `/os-keyboard` Enter; reconciliation через `pendingPopupReconciliations` (проверка на `discoverActiveTab` 300мс + 5.5с после таймаута, `attach` + in-place `tabMapping.get().set()` без `tabIndex` сдвига, cleanup только ошибочного fallback через `closeTarget`, идемпотентно, очистка в `/stop`/`/slave/remove` + `runtimeIdCache`), `onNewTab`/`onTabAttached` для slave не маппят `chrome-extension://` по `tabIndex`. ✅ `src/api/multi-control.js`
- **Регрессии жизненного цикла вкладок (2026-08-30):** разделены master registry и slave mappings — `tabIndex` стал реестром известных master-target IDs (`registerMasterTab` идемпотентно), `unmapSlaveTab` удаляет только одну slave-связь (не трогает реестр/active/`newMasterTabs`), `removeMasterTab` атомарно удаляет master при подтверждённом закрытии; `unmapTab`/`_maybeSwitchToPrevTab` удалены, потеря slave-target не меняет master lifecycle. `Ctrl+W` — двухфазное идемпотентное закрытие: `prepareMasterTabClosure` фиксирует соседей (`nextTabId || prevTabId`) и копию slave targets, `finalizeMasterTabClosure` запускает один 500-мс fallback-таймер, отменяемый реальным activation. Активация — только по реальному focus (`tabActivated`/вводу), `Target.targetInfoChanged` не считается активацией. Позиционный mapping (`targetSessions.size - 1`/`tabIndex[slaveIdx]`) удалён — slave-табы сопоставляются по identity (тип + нормализованный URL) в операциях с известным `masterTargetId`. Семантическая классификация extension: `new-tab`/`http`/`zerion-tab` (`windowType=tab`, `appMode=onboarding`, `#/onboarding/`)/`zerion-popup`/`other-extension`; имя `popup.*.html` не переопределяет `windowType=tab`. Zerion tab синхронизируется pair-sync'ом с заменой runtime ID slave. Pair-sync: `masterTabStates` (url/type/revision) + `pendingTabSyncs` (один Promise на пару) + `createdSyncTargets`; переход `new-tab → onboarding` не создаёт второй target; HTTP discovery/attach — макс. 3 попытки по 200мс. Fallback на первую session запрещён для известного/unmapped target (`_getSlaveSession`/`_shouldUseLegacyFallbackSession`), legacy-fallback только при `activeMasterTab === null`. ✅ `src/api/multi-control.js`, `src/multi-control/index.js`, `src/multi-control/cdp-manager.js`
- Tab Mapping 1:N (`Map<masterTargetId, Map<slaveId, slaveTargetId>>`) + реестр `tabIndex`. ✅ `src/multi-control/cdp-manager.js`
- Активация фокуса: `Target.activateTarget` → `Page.bringToFront` → `DOM.focus` + `body.focus()`.
- Endpoints `/api/multi-control/*`, `/api/window-arranger/*`. ✅ `src/core/app.js:28-29`

### 4.5. Human-like Typing (для ИИ-агента) ✅ РЕАЛИЗОВАНО
- Функция `humanType(cdp, text)` есть: задержки 50–150 мс, 3% опечаток с Backspace. ✅ `src/typing/index.js`
- **HTTP endpoint:** `POST /api/browser/:id/type {text}` — обёртка, открывающая CDP-сессию и вызывающая `humanType()`. ✅ `src/api/browser.js:587-630

### 4.6. Менеджер расширений (Extensions Manager) ✅ РЕАЛИЗОВАНО
- `CRUD /api/extensions`, `POST /api/extensions/:id/toggle`, `POST /api/extensions/:id/assign-all`. ✅ `src/api/extensions.js`
- Установка из папки, Chrome Web Store, ZIP/CRX (v2+v3). i18n `__MSG_*__`. Загрузка через `--load-extension` + CDP `chrome.developerPrivate.loadUnpacked`. ✅ `src/api/browser.js:180-222`
- **Валидация manifest** (v1.4.0): проверяется `manifest.json` с полями `name`, `version`, `manifest_version` (2 или 3). `.enabled` не создаётся автоматически — включать через toggle. CRX парсер отвергает невалидные magic bytes и неизвестные версии.

### 4.7. Управление окнами (Window Arranger) ⚠️ ЧАСТИЧНО
- `GET /api/window-arranger/windows`, `/grid`, `/cascade`, `/focus/:windowId`. ✅ `src/api/window-arranger.js`
- В `Window Preview` / `Detected Windows` отображается имя профиля: для Windows lookup `PID -> name` по запущенным профилям (`profiles.name`, fallback — `profiles.id`), ответ окна содержит `name` (имя профиля, fallback — `windowTitle`) и `windowTitle` (исходный Win32-заголовок); `id` остаётся HWND. ✅ `src/api/window-arranger.js`
- PowerShell-зависимость (только Windows). ❌ Cross-platform замена (ToDo.md §4).
- Группировка по профилям в GUI. ❌ (ToDo.md §3)

### 4.8. Очистка диска ✅ РЕАЛИЗОВАНО
- `POST /api/browser/:id/clean`. Mutex при starting/running → 409 Conflict. Очистка `Cache`, `Code Cache`, `GPUCache`. ✅ `src/api/browser.js:463-487`

### 4.9. Anti-Zombie контроль процессов ✅ РЕАЛИЗОВАНО
- PID сохраняется в БД при старте. Health-check каждые 5 сек (`process.kill(pid, 0)`). ✅ `src/api/browser.js:71-78,98-115`
- Graceful shutdown через CDP: `Browser.close` (таймаут 2 сек) → ожидание exit 8 сек → graceful-сигнал (Unix `SIGTERM` / Windows `taskkill /T` без `/F`) → force kill (Unix `SIGKILL` / Windows `taskkill /T /F`). Ошибка/отсутствие CDP не блокирует fallback. Повторный shutdown профиля блокируется `stoppingProfiles`. ✅ `src/api/browser.js`
- `POST /api/browser/shutdown` — массовая остановка. ✅ `src/api/browser.js`
- **Автоматизация (stAuto0):** остановка профиля в MM-режиме выполняется только через `POST /api/browser/:id/stop` (CDP graceful shutdown) — глобальный `taskkill /F /IM chrome.exe|node.exe` из stAuto0 в MM-режиме не выполняется. `BaseBrowser.close()` идемпотентен (флаг `_closed`), сначала `stop_browser(profile_id)`, затем остановка Playwright CDP-сессии. Отмена run (`POST /api/runs/:id/cancel`) сначала инициирует остановку браузеров профилей через MM lifecycle (`stopProfile` → `gracefulCloseBrowser`), затем принудительно завершает Python-процессы. В legacy-режиме (без MM) аварийный cleanup `kill_chrome_processes()` сохраняется. ✅ `src/api/browser.js`, `src/api/runs.js`, `src/executor/index.js`, stAuto0 `main.py`, `Core/browser.py`
- **Антидетект-аргументы:** `--fingerprint=<seed>` (документированный CloakBrowser master seed для WebGL/GPU/Audio/Canvas/fonts/hardware/screen, вместо несуществующего `--fingerprint-seed`), `--resolution`, `--cores`, `--memory`, `--fingerprint-timezone` (timezone из GeoIP прокси, фоллбэк — профиль), `--lang=en-US`, `--no-first-run`, `--no-default-browser-check`, `--disable-session-crashed-bubble` (скрывает стандартное уведомление `Restore pages?`). Ручной `--user-agent` не передаётся — UA формирует сам движок. Timezone передаётся через бинарный флаг движка CloakBrowser, а НЕ через CDP `Emulation.setTimezoneOverride` (обнаруживается детекторами). ✅ `src/api/browser.js:301-313`
- **GeoIP timezone:** при запуске браузера с прокси — timezone определяется автоматически по `last_ip` через `ip-api.com`. Фоллбэк — timezone из профиля. ✅ `src/api/browser.js`
- **Динамический User-Agent:** UA генерируется на основе реальной версии CloakBrowser. Приоритет: (1) ручная настройка в Settings, (2) авто-определение из `~/.cloakbrowser/`, (3) дефолт. Генерация — только Chrome-шаблоны для `windows`/`macos`/`linux` (Firefox/Safari исключены). ✅ `src/core/cloakbrowser-version.js`, `src/fingerprint/index.js`
- **Retry-логика:** при `ERR_ADDRESS_IN_USE` — 3 попытки с задержкой 2 сек. ✅ `src/api/browser.js:356-388`

### 4.10. Hot Backup + Rolling Window ✅ РЕАЛИЗОВАНО (Roadmap Ф3)

**Реализация:**
- `src/backup/index.js`: метод `db.backup()` библиотеки better-sqlite3 (асинхронный, копирование на лету, исключает повреждение WAL). ✅ `src/backup/index.js`
- Триггер: холодный старт приложения, сразу после `initDatabase()` в `src/index.js:20`. ✅ `src/index.js:20`
- Бэкапится **только** `app.db`. Папки кэша браузеров полностью игнорируются.
- Ротация Rolling Window: дампы в `backups/app_YYYYMMDD_HHmmss.db` старше 7 дней (168 ч) удаляются по `mtime`.
- Папка `backups/` создаётся в директории приложения (рядом с `app.db`).
- 8 unit-тестов: проверка создания, валидности SQLite, ротации, игнорирования посторонних файлов. ✅ `tests/unit/backup.test.js`

### 4.11. Хранение секретов профилей и прокси ✅ РЕАЛИЗОВАНО

Секретные поля профилей (`email_password`, `twitter_password`, `twitter_auth_token`, `discord_password`, `discord_token`, `wallet_password`) и прокси (`username`, `password`) хранятся и читаются как обычные `TEXT`-значения без шифрования. Приложение не требует master key, master password, keytar или recovery key: перезапуск или переустановка не блокируют редактирование профилей и прокси.

Значения, ранее сохранённые в формате `aes-256-gcm:<iv>:<ciphertext>:<tag>`, автоматически не мигрируются и не преобразуются — query-слой отдаёт их как есть. Восстановление таких значений выполняется отдельным внешним скриптом вне приложения.

> **🛑 Сиды — НИКОГДА в БД и RAM GUI.** Этот инвариант нельзя нарушать (см. §3.2): сид-фраза существует только во временном файле stAuto0 и уничтожается.

### 4.12. Endpoints для интеграции со stAuto0 ✅ РЕАЛИЗОВАНО (Roadmap Ф4)

| Endpoint | Метод | Назначение | Статус |
|----------|-------|-----------|--------|
| `/api/internal/profiles` | GET | **Выборка аккаунтов для Python.** Query `?range=001-010` разворачивается в `auto_001..auto_010`. Возвращает массив JSON со всеми Web3-метриками, почтами, соцсетями, прокси (готовая строка `host:port:user:pass`). | ✅ `src/api/internal.js` |
| `/api/browser/:id/type` | POST | Human-like typing через CDP (обёртка над `humanType()`). Тело `{text}`. | ✅ `src/api/browser.js:587-630` |
| `/api/browser/:id/zerion-login` | POST | Авто-логин Zerion (логика перенесена из `stAuto0/Core/browser.py::login_zerion`). | ✅ `src/api/browser.js` |
| `/api/profiles/batch` | POST | Массовый импорт для Wallet Factory (1 транзакция вместо N запросов). Тело `{accounts: [...]}`. | ✅ `src/api/profiles.js:24-81` |

> **`/api/internal/profiles` не возвращает секреты** (v1.4.0): секретные поля (`email_password`, `twitter_password`, `twitter_auth_token`, `discord_password`, `discord_token`, `wallet_password`) и proxy credentials удалены из ответа. Возвращается только `has_auth` (boolean) для прокси.

### 4.13. Авто-логин Zerion по CDP ✅ РЕАЛИЗОВАНО (Roadmap Ф2 + Ф4)
> Логика перенесена из Python (`stAuto0/Core/browser.py:348 login_zerion`) в Node.js. Python получает уже залогиненный `ws_endpoint`.

Zerion ID определяется через `computeRuntimeId(manifest.key)` (SHA-256 от DER-encoded public key → `a`–`p`) и `resolveRuntimeId(extPath, profilePath)` (приоритет `Secure Preferences` по точному совпадению пути, затем `manifest.key`) — не через имя папки расширения и не через поиск по имени в Secure Preferences.

Flow:
1. Подключение к CDP через `discoverWsUrl()` (полный URL с UUID).
2. Поиск существующего Zerion таба (только `#/login` в URL), или создание нового.
3. Удаление overlay `dialog._3ANLXG_dialog` (до 3 раз, рекурсивно).
4. Клик по input `input[type='password']` (фокус), установка значения через `Runtime.evaluate`.
5. Клик по кнопке Unlock (`button[form]`).
6. Ожидание скрытия `input[type='password']` (overlay удаляется на каждой итерации).

Реализован как `POST /api/browser/:id/zerion-login` ✅ `src/api/browser.js`.

> **Автологин при ручном запуске (v1.5.1):** при `POST /api/browser/:id/start` без `run_id` (ручной запуск с главной страницы) та же Zerion-логика выполняется автоматически, если у профиля непустые `wallet_evm_address` и `wallet_password`. Перед логином и после него (включая ошибку) вкладки нормализуются к одной `about:blank` через `resetToSingleBlankTab(profileId)` в `src/cdp/profile-tabs.js` (один CDP-сеанс, `devtools://`-вкладки не закрываются, WebSocket закрывается в `finally`, URL не логируются; после закрытия вкладок операция дожидается их фактического удаления через `waitUntilSinglePageTarget` — опрос `Target.getTargets` до таймаута, т.к. `Target.closeTarget` подтверждает только приём команды, а уничтожение таргета асинхронно; это исключает навигацию ещё «живой» старой `about:blank`, которая могла закрыться, оставив пустую страницу). Ошибка автологина не останавливает браузер и пишется в профильный лог без секретов. Запуски с `run_id` (automation/stAuto0) ручной автологин не вызывают.

### 4.14. Migration Wizard (AdsPower/Dolphin{anty}) ❌ ЗАМОРОЖЕНО
Подробности в [ToDo.md](./ToDo.md) §5.

### 4.15. Cloud Sync ❌ ЗАМОРОЖЕНО
Подробности в [ToDo.md](./ToDo.md) §6.

### 4.16. Endpoints Automation Matrix ✅ (Roadmap Ф7)

| Endpoint | Метод | Назначение |
|----------|-------|-----------|
| `/api/projects` | GET | Список проектов из БД |
| `/api/projects/sync` | POST | Сканировать `stAuto0/projects/*.py` + `config/projects.py`, обновить БД |
| `/api/projects/:name` | GET | Получить проект с профилями из матрицы |
| `/api/projects/:name` | PUT | Обновить настройки проекта |
| `/api/projects/:name` | DELETE | Удалить проект из БД |
| `/api/matrix` | GET | Вся матрица: проекты читаются из таблицы `projects` в БД (только `is_active=1`), профили из БД, отметки из `project_profile_config` |
| `/api/matrix` | PUT | Batch-обновление чекбоксов |
| `/api/runs` | GET | Список запусков (пагинация) |
| `/api/runs` | POST | Создать новый run из текущих отметок |
| `/api/runs/:id` | GET | Run + run_tasks (цветная матрица) |
| `/api/runs/:id/start` | POST | Запустить выполнение |
| `/api/runs/:id/cancel` | POST | Отменить выполнение |
| `/api/runs/:id/retry` | POST | Создать retry-run из невыполненных задач (`status != 'success'`), атомарно, `400` при пустом наборе, `404` если нет исходного |
| `/api/runs/:id/duplicate` | POST | Создать полный дубликат run (все задачи), атомарно, `400` при пустом, `404` если нет исходного |
| `/api/internal/runs/:id/task-status` | POST | Callback от stAuto0 — обновить статус клетки + error_message |

-------------------------------
## 5. Стратегия логирования ✅ РЕАЛИЗОВАНО
- **Системный лог `logs/core.log`:** запуск API, ошибки SQLite, генерация токенов, общие сбои. Dev → pino-pretty. ✅ `src/logger/index.js`
- **Лог профиля `logs/profile_[ID].log`:** изолированный файл (ротация прокси, Proxy Checker, ошибки запуска, сессии автоматизации). Запись синхронная (`pino.destination({ sync: true })`) — гарантированный сброс на диск без задержек. ✅ `src/api/browser.js:10` (`createProfileLogger`)
- **Лог run** (✅ Roadmap Ф7): `logs/runs/{run_id}/{profile_name}.log` — stdout/stderr spawn'нутого Python для Automation Matrix. Путь пишется в `run_tasks.log_file_path`.

-------------------------------
## 6. Стратегия тестирования ✅ РЕАЛИЗОВАНО
Фреймворк **Vitest v3.x**, 747 тестов (48 файлов). Запуск: `npm test`, `npm run test:watch`.

**Unit (24 файла):** парсеры прокси/куки, fingerprint, auth middleware, расширения, CDP Manager, Multi-Control, Window Arranger, Human-like Typing, backup.

**Integration (5 файлов):** SQLite WAL (параллельная запись), API endpoints, lifecycle профиля, Proxy Checker, extensions.

**К новым тестам:** backup (rolling cleanup) — ✅, `/api/internal/profiles` range-parsing — ✅, `zerion-login` с моком CDP — в работе.

-------------------------------
## 7. Формат ответа API для ИИ/Python ✅ ИСПРАВЛЕНО (Roadmap Ф4)

**Код** возвращает реальный CDP-порт, захваченный из stderr в `cdpPorts` Map (`src/api/browser.js:344-348`). Ответ содержит discovery-URL:

```json
{
  "status": "success",
  "profile_id": "8f3b201a-...",
  "pid": 14208,
  "cdp_port": 9331,
  "ws_endpoint": "http://127.0.0.1:9331"
}
```

✅ `src/api/browser.js:377-419` — `await waitForCdpPort(req.params.id)` ждёт порт до 15 сек, затем `cdp_port` и `ws_endpoint` формируются из реального порта.

Python: `connect_over_cdp("http://127.0.0.1:9331")`.

**Коды ошибок API:** 200 / 201 / 204 / 400 / 401 / 404 / 409 (конфликт) / 412 (прокси недоступен) / 500 / 502 (ротация прокси). ✅ Соответствует коду.

-------------------------------

## РАЗДЕЛ: ГРАФИЧЕСКИЙ ИНТЕРФЕЙС (GUI)

## 8. Технологический стек GUI ✅ РЕАЛИЗОВАНО
- Electron + Vue 3 + Vite + electron-builder (NSIS/DMG/AppImage). ✅ `gui/package.json`
- Tailwind CSS + Ant Design Vue (`ant-design-vue ^4.2.6`).
- HTTP + WebSocket к Core (127.0.0.1:порт).


## 8.1. Нефункциональные требования (NFR) ✅

### Производительность
- **Старт Core:** время инициализации < 3 сек (включая initDatabase, backup).
- **Лимит профилей:** до 500 профилей в БД без деградации UI (виртуализация таблицы).
- **Concurrent browsers:** до 10 одновременных процессов CloakBrowser (семафор в RunExecutor).
- **API latency:** медианный ответ < 100ms для CRUD-операций (better-sqlite3 WAL mode).

### Безопасность
- **Аутентификация:** Bearer-токен для API, ?token= для WebSocket. Токен ротируется при каждом старте. ✅ §2
- **SSRF protection:** валидация scheme + блокировка private/local адресов в proxy rotation. ✅ §4.2

### Доступность
- **Graceful shutdown:** CDP `Browser.close` → ожидание exit 8 сек → graceful-сигнал (`SIGTERM` / `taskkill /T`) → force kill (`SIGKILL` / `taskkill /T /F`). ✅ §4.9
- **Error recovery:** heartbeat каждые 5 сек (PID check), health-check при запуске. ✅ §4.9
- **Mutex при старте:** duplicate start → 409 Conflict. ✅ §4.1

### Логирование
- **Фреймворк:** Pino (core.log + profile_[ID].log). ✅ §5
- **Уровни:** info (операции), warn (ошибки API), error (краши), debug (trace).
- **Ротация:** Rolling Window backup (7 дней), логи браузеров — в папке профиля.

### Мониторинг
- **WebSocket heartbeat:** periodical status polling (10 сек) как страховка от потери broadcast'ов. ✅ §10.3
- **Anti-Zombie:** PID health-check каждые 5 сек, graceful shutdown при потере процесса. ✅ §4.9
- **Run status:** Executor автоматически финализирует статус run после завершения всех процессов. ✅ §4.14

## 9. Функциональные экраны GUI

### 9.1. Экран «Менеджер профилей» ⚠️ РАСШИРЯЕТСЯ
**Реализовано ✅** (`gui/src/renderer/views/Profiles.vue`, `ProfileModal.vue`):
- Toolbar: Создать, «В 1 клик», активация синхронизатора, массовые операции, поиск, фильтр по тегам.
- Таблица профилей: №, имя+теги, прокси (host:port одной строкой, локация — второй строкой при наличии, клик → редактирование прокси), Proxy Status (badge + кнопка Check), отпечаток, статус, СТАРТ/СТОП, контекстное меню. WebSocket-обновление статусов.
- Модалка редактирования с вкладками «Основные»/«Прокси»/«Дополнительно».
- **Сохранение fingerprint (v1.5.1):** кнопка `Generate Fingerprint` генерирует полный fingerprint через `POST /api/fingerprint/generate` и заполняет форму (seed, User-Agent, разрешение, cores, memory). По `OK` подготовленный набор сохраняется в БД одной операцией обновления без повторной генерации; отмена формы не меняет профиль. Смена платформы без нажатия `Generate` сохраняет автогенерацию backend; обычное редактирование остальных полей не сбрасывает fingerprint.
- Удаление профиля (одиночное и массовое) через `ConfirmDeleteModal.vue`: чекбокс «Я понимаю, что удаление необратимо» + `OK` (без чекбокса кнопка недоступна, DELETE не отправляется). Запущенные профили исключаются из массового удаления заранее, перечисляются с причиной и не удаляются; после операции показывается результат «Удалено/пропущено».

**Реализовано ✅ (Roadmap Ф5):**
- **Новые вкладки в ProfileModal:**
  - «Аккаунты»: `email`, `email_password`, блоки X/Twitter и Discord (4+4 поля). Пароли маскируются, есть кнопка «показать/скрыть».
  - «Кошельки»: `wallet_evm_address`, `wallet_sol_address` (read-only, копируемые), `wallet_password` (с возможностью смены).
  - Поле `timezone` — searchable select из 30+ часовых поясов. Кнопка «From Proxy» для авто-определения таймзоны по IP прокси. При смене прокси таймзона обновляется автоматически. Таймзона обязательна при создании профиля.

### 9.2. Window Arranger ⚠️ ЧАСТИЧНО (см. §4.7)
### 9.3. Экран «Менеджер прокси» ✅ РЕАЛИЗОВАНО (`gui/src/renderer/views/Proxies.vue`)
- Таблица: Status (badge Active/Inactive), Type (tag), Connection (host:port одной строкой), Rotation URL, Ping (last_ip), Accounts (имена привязанных профилей, кликабельны → ProfileModal), Actions (Check, Edit, Delete).
- Единый `ProxyModal.vue` для создания/редактирования: badge статуса, кнопка Check, все поля формы.
- Одиночное и массовое удаление прокси — через модальное окно подтверждения (`ConfirmDeleteModal.vue`) с чекбоксом необратимости; после массового удаления выбор очищается.
### 9.4. Cookie Manager ⚠️ ЧАСТИЧНО (`gui/src/renderer/views/CookieImportModal.vue`)
- Drag-and-drop + пре-валидатор — ❌ (ToDo.md §2).
### 9.5. Extensions Manager ✅ РЕАЛИЗОВАНО (`gui/src/renderer/views/Extensions.vue`)
- На каждой карточке расширения кнопка «Назначить всем профилям» → `POST /api/extensions/:id/assign-all`.
- Удаление расширения — через модальное окно подтверждения (`ConfirmDeleteModal.vue`); физически удаляет каталог, предупреждение явно обозначает необратимость. Массового удаления расширений нет.

### 9.6. Мониторинг логов и статуса API ✅ РЕАЛИЗОВАНО
- Панель разработчика: бегущая строка core.log. ✅ `gui/src/renderer/components/LogPanel.vue`
- Статус-бар: статус сервера, порт, копирование AUTH_TOKEN. ✅ `gui/src/renderer/components/StatusBar.vue`

### 9.7. Встроенный терминал (xterm.js + child_process) ✅ РЕАЛИЗОВАНО (Roadmap Ф6)
> **Компонент:** `gui/src/renderer/components/Terminal.vue` (xterm.js renderer).
> **Бэкенд:** `gui/src/main/pty.js` — IPC-модуль на child_process.spawn (powershell Get-Content -Wait на Windows, tail -f на Linux/macOS).
> **Интеграция:** Расположен над LogPanel в Layout.vue. Поле ввода пути к файлу + кнопки Tail/Stop.
> **Зависимости:** xterm ^5.3.0, xterm-addon-fit ^0.8.0 (без node-pty — используется нативный child_process).
> **Тесты:** `tests/unit/pty.test.js` (4 теста: экспорт, ошибка несуществующего файла, успешный запуск, безопасный stop).

### 9.9. Локализация (i18n) ✅ РЕАЛИЗОВАНО
- i18next, English (default) / Русский / 简体中文. Ключи `t('...')`. Выбор сохраняется в SQLite. ✅ `gui/src/renderer/i18n/`
- Коды ошибок бэкенда (`ERR_PROXY_REFUSED`) локализуются на фронтенде.

### 9.10. Automation Matrix ✅ (Roadmap Ф7)
- **Матрица** (`AutomationMatrix.vue`): таблица Проекты (колонки) × Профили (строки) с чекбоксами на пересечениях. Проекты загружаются из БД через `GET /api/matrix` (только `is_active=1`). Чекбоксы ограничены `allowed_profile_ids` из `PROJECT_FLAGS.accounts`. Фильтр профилей. Кнопка «Создать задачу» → создаёт run.
- **Задачи** (`AutomationRuns.vue`): список созданных runs со статусами. Раскрываемая цветная матрица: ⚪=pending, 🔵=running, 🟢=success, 🔴=failed. Кнопки «Выполнить» и «Отмена».
- **История** (`AutomationHistory.vue`): выполненные runs с ленивой подгрузкой (infinite scroll/pagination).
- Pinia store: `stores/automation.js` — fetchMatrix, updateMatrix, createRun, startRun, fetchRuns, fetchRun.

## 10. Системная интеграция
### 10.1. Темизация ✅ РЕАЛИЗОВАНО (`gui/src/renderer/composables/useTheme.js`)
### 10.2. Автозапуск Core и конфликты портов ✅ РЕАЛИЗОВАНО (`gui/src/main/core-manager.js:42-49` — инкрементный поиск 3000–3100)
### 10.3. WebSocket Auto-Reconnect ✅ РЕАЛИЗОВАНО (exponential backoff 1→2→4→8 сек)
### 10.4. Single Instance и системный трей ✅ РЕАЛИЗОВАНО (`gui/src/main/tray.js`, `gui/src/main/index.js`)
- **Single instance:** `app.requestSingleInstanceLock()` останавливает второй экземпляр до старта backend/окна; событие `second-instance` показывает, восстанавливает (если минимизировано) и фокусирует существующее окно. ✅ `gui/src/main/index.js`, `gui/src/main/main-window-utils.js`
- **Tray:** обычный и двойной клик по иконке восстанавливают окно (единый `activateMainWindow`, без повторного запуска backend); контекстное меню «Выход» полностью завершает GUI и backend. Иконка резолвится относительно `__dirname` внутри `app.asar` (dev+packaged), выбор ICO/PNG и fallback с диагностическим логом. ✅ `gui/src/main/tray.js`, `gui/src/main/tray-paths.js`
### 10.5. Автообновление ❌ ОТСУТСТВУЕТ (обновление только вручную)

Автоматическое обновление Electron не является частью production-функциональности: приложение запускается без updater-модуля, не проверяет update-серверы, не скачивает и не устанавливает новые версии. Обновление MultiManager выполняется только вручную пользователем. `electron-updater` удалён из GUI runtime dependencies; `gui/src/main/updater.js` больше не существует. Механизм установки/обновления CloakBrowser не изменён.

### 10.6. Settings — расширение ✅ РЕАЛИЗОВАНО (Roadmap Ф5)
- Раздел «Автоматизация»: путь к stAuto0, выбор Python-интерпретатора, список доступных проектов. ✅ `gui/src/renderer/views/Settings.vue`, `src/api/settings.js`
- Управление проектами: чекбоксы вкл/выкл (is_active), кнопка удаления, синхронизация проектов обновляет список. Удаление проекта — через модальное окно подтверждения; ошибка `409` при связанных задачах не скрывается. ✅ `gui/src/renderer/views/Settings.vue`, `src/api/projects.js` (DELETE /api/projects/:name)

-------------------------------
## 11. Roadmap реализации (MultiManager-сторона)

| Фаза | Задача | Файлы | Зависимости |
|------|--------|-------|-------------|
| **Ф1** | **✅ Расширение БД:** `timezone`, новые колонки `profiles`. Миграция `ALTER TABLE`. | `src/db/schema.js`, `src/db/queries.js` | — |
| **Ф2** | **✅ Авто-логин Zerion по CDP. Crypto-модуль AES-256-GCM и гибрид мастер-ключа (Keyring/PBKDF2/recovery) удалены — секреты профилей и прокси хранятся plaintext.** | `src/api/browser.js`, `src/db/queries.js` | Ф1 |
| **Ф3** | **✅ Backup Hot Backup + Rolling 7д.** | `src/backup/index.js`, `src/index.js`, `tests/unit/backup.test.js` | — |
| **Ф4** | **✅ Все endpoints:** `/api/browser/:id/type`, `/api/profiles/batch`, `ws_endpoint`, `/api/internal/profiles`, `/api/browser/:id/zerion-login`. | `src/api/browser.js`, `src/api/profiles.js`, `src/api/internal.js` | Ф1, Ф2 |
| **Ф5** | **✅ ProfileModal** вкладки (Аккаунты + Кошельки). **✅ Settings** automation. | `gui/src/renderer/views/ProfileModal.vue`, `gui/src/renderer/views/Settings.vue` | Ф1, Ф2, Ф4 |
| **Ф6** | **✅ Терминал xterm.js + child_process.** | `gui/package.json`, `gui/src/main/pty.js`, `gui/src/renderer/components/Terminal.vue`, `tests/unit/pty.test.js` | Ф4 |
| **Ф7** | **✅ Automation Matrix:** Проекты, Матрица, Runs, RunExecutor. Новые таблицы `projects`, `project_profile_config`, `runs`, `run_tasks`. Endpoints `/api/projects`, `/api/matrix`, `/api/runs`. GUI: 3 страницы (Матрица, Задачи, История). stAuto0: `run()` → bool, `--run-id`, callback статуса. Параллельный spawn с лимитом. Executor автоматически финализирует статус run после завершения всех процессов. Матрица читает проекты из БД (is_active флаг). | `src/db/schema.js`, `src/db/queries.js`, `src/api/projects.js`, `src/api/matrix.js`, `src/api/runs.js`, `src/api/internal-runs.js`, `src/executor/index.js`, `gui/.../AutomationMatrix.vue`, `gui/.../AutomationRuns.vue`, `gui/.../AutomationHistory.vue`, `gui/.../stores/automation.js` + stAuto0: `base.py`, `browser.py`, `multimanager.py`, `main.py` | Ф4, Ф5, Ф6 |

> **Параллельный трек (TS_INTEGRATION.md):** миграция stAuto0 идёт фазами ФА–ФД и стыкуется с MultiManager Ф1–Ф4 (API-контракт).

| **Ф8 (deferred)** | **Cookie Manager: drag-and-drop + пре-валидатор.** Добавить загрузку .json/.txt файлов с куки через drag-and-drop в GUI. Пре-валидатор: сводка по найденным куки (количество, домены, срок действия) перед импортом. | gui/src/renderer/views/CookieImportModal.vue | Ф4 |
| **Ф9 (deferred)** | **Window Arranger: группировка по профилям + cross-platform.** Режим расстановки «Группировка по профилям» в GUI. Замена PowerShell-зависимости на кроссплатформенное решение (node-ffi-napi / CDP Browser.setWindowBounds). | src/api/window-arranger.js, gui/src/renderer/views/WindowArranger.vue | Ф4 |

> **Статус Ф8/Ф9:** отложены (deferred). Задачи зафиксированы в ToDo.md §§1–4. Решение по включению в следующий итерации — после завершения текущего цикла безопасности.

-------------------------------
## 12. Сводная таблица статусов (аудит 2026-07-20, Ф7 ✅)

| # | Фича | В ТЗ | В коде | Приоритет |
|---|------|------|--------|-----------|
| 1 | БД: 30 колонок profiles | ✅ | ✅ `schema.js` | — |
| 2 | БД: новые колонки v1.1.0 | ✅ | ✅ `schema.js:50-63` | Ф1 ✅ |
| 3 | Timezone в профиле | ✅ | ✅ `schema.js:47` | Ф1 ✅ |
| 4 | Секреты профилей/прокси plaintext (crypto-модуль удалён) | ✅ | ✅ `src/db/queries.js` | — |
| 5 | Hot Backup + Rolling | ✅ | ✅ `src/backup/index.js` | Ф3 ✅ |
| 6 | `/api/internal/profiles?range=` | ✅ | ✅ `src/api/internal.js` | Ф4 ✅ |
| 7 | Human-like Typing endpoint | ✅ | ✅ `src/api/browser.js:587-630` | Ф4 ✅ |
| 8 | Авто-логин Zerion по CDP | ✅ | ✅ `src/api/browser.js` | Ф2/Ф4 ✅ |
| 9 | `POST /api/profiles/batch` | ✅ | ✅ `src/api/profiles.js:24-81` | Ф4 ✅ |
| 10 | Исправление `ws_endpoint` | ✅ | ✅ `src/api/browser.js:377-419` | Ф4 ✅ |
| 11 | ProfileModal вкладки (акки/кошельки) | ✅ | ✅ `gui/.../AccountsTab.vue`, `WalletsTab.vue` | Ф5 ✅ |
| 12 | Встроенный терминал | ✅ | ✅ `gui/.../pty.js`, `Terminal.vue` | Ф6 ✅ |
| 13 | Settings: automation | ✅ | ✅ `gui/.../Settings.vue`, `src/api/settings.js` | Ф5 ✅ |
| 14 | БД: таблицы projects/project_profile_config/runs/run_tasks | ✅ | ✅ `schema.js` | Ф7 ✅ |
| 15 | `/api/projects` (CRUD + sync) | ✅ | ✅ `src/api/projects.js` | Ф7 ✅ |
| 16 | `/api/matrix` (GET + PUT) | ✅ | ✅ `src/api/matrix.js` | Ф7 ✅ |
| 17 | `/api/runs` (CRUD + start/cancel) | ✅ | ✅ `src/api/runs.js` | Ф7 ✅ |
| 18 | `/api/internal/runs/:id/task-status` | ✅ | ✅ `src/api/internal-runs.js` | Ф7 ✅ |
| 19 | RunExecutor (parallel spawn) | ✅ | ✅ `src/executor/index.js` | Ф7 ✅ |
| 20 | GUI: Automation Matrix / Runs / History | ✅ | ✅ `gui/.../Automation*.vue`, `stores/automation.js` | Ф7 ✅ |
| 21 | stAuto0: run()→bool, --run-id, callback | ✅ | ✅ внешний репо stAuto0 | Ф7 ✅ |
| 22 | Cookie drag-and-drop + валидатор | ✅ | ⚠️ deferred | Ф8 (ToDo §2) |
| 23 | Window Arranger cross-platform | ✅ | ⚠️ deferred | Ф9 (ToDo §4) |
| 24 | Migration Wizard (AdsPower) | ❌ заморожено | ❌ | ToDo §5 |
| 25 | Cloud Sync | ❌ заморожено | ❌ | ToDo §6 |
| 26 | Multi-Control v0.17.0 | ✅ | ✅ | — |
| 27 | Fingerprint Generator | ✅ | ✅ | — |
| 28 | Proxy Manager + ротация | ✅ | ✅ | — |
| 29 | Extensions Manager | ✅ | ✅ | — |
| 30 | Anti-Zombie процесс-контроль | ✅ | ✅ | — |
| 31 | Очистка кэша | ✅ | ✅ | — |
| 32 | i18n / Темизация / Tray / Auto-update | ✅ | ✅ | — |
| 33 | Порт через env `PORT` (не `--port`) | ⚠️ док | ✅ факт | Ф4 док. |

-------------------------------
