# TASK — WMM-20261216-02: «Log retention» — конфигурируемая очистка логов по TS §23.4

| Field | Value |
|---|---|
| Status | **DONE — реализовано 2026-12-16; гейты §9: vitest ×2 = 171 файл/2007 тестов/0 FAIL, lint 0 ошибок/43 предупреждения (= baseline), build PASS, smoke ×2, E2E на стенде (fixtures → removed 2/freed 34, KV-сверка, негативы 401/403/400), GUI-E2E CDP 19/19; доки обновлены (API.md +en/zh, TS.md §23.4, CHANGELOG, ToDo); коммит/пуш — по указанию пользователя** |
| Baseline | `49bac16` on main (WMM-20261216-01 COMPLETED), рабочее дерево чистое |
| Scope | Генерализация cleanup-движка логов (runs/ + profile_*.log) + retention-конфиг в KV + периодический луп + runtime `GET/PUT /api/settings/retention` (+`POST …/run`) + CP-роуты через gateway-опы + GUI-секция в Settings + тесты/доки/E2E |

## 1. Context

`TS.md §23.4` (Log retention) требует: **Retention configurable**; удаление
logs не затрагивает active run; не выходит из log root; фиксирует
освобождённый объём; не следует symlinks наружу; не удаляет persistent
profiles (TS.md:1233–1241). `TS.md §26.1` относит `retention` к **mutable
application configuration** (TS.md:1380) — настройка живёт в конфиге/KV, не
в env-константе.

Фактическое состояние (проверено кодом, разведка 2026-12-16):

- **Log root** = `<dataDir>/logs` (`src/logger/index.js:16–19`;
  `MULTIMANAGER_DATA_DIR`, `src/core/data-dir.js`). Внутри:
  1. **`core.log`** — pino-roll, `size:'10m', limit:{count:5}` (`logger/index.js:21–40`)
     → **уже bounded ротацией, не трогаем** (иначе ломаем активный fd
     pino-транспорта);
  2. **`profile_<id>.log`** — `createProfileLogger` (`logger/index.js:66–76`),
     `pino.destination` sync, **ни ротации, ни очистки** — растёт
     бесконечно; пишут `api/browser.js` и `services/browser-lifecycle.js`
     во время сессий браузера → **главный пробел**;
  3. **`runs/<run_id>/`** — cleanup **уже есть**: `cleanupRunLogs`
     (`logger/index.js:152–206`): возраст 30 дней + суммарный ≤1 ГБ,
     skip активного run, возвращает `{removed, freedBytes}`; **но**
     вызывается **только один раз при старте** (`bootstrap.js:146–156`),
     константы hardcoded (`:81–82`), `activeRunId` всегда `null`;
  4. `core.log.N` — ротация pino-roll (см. п.1).
- **`<dataDir>/automation-v1/runs/<id>/run.log`** — **вне log root**
  (сознательно: DEPLOY.md:491–492 «retention `/logs` не должен затрагивать
  активные Run») → **out of scope** (см. §11).
- **Паттерн retention-лупа готов**: `startBackupLoop`
  (`src/backup/index.js:146–182`) — `setInterval` + `inFlight`-guard +
  `unref()` + `stop()`; в bootstrap `backupLoop` (`:137–143`), остановка в
  shutdown (`:377`); `cleanupOldBackups` (`:114–133`) — по mtime в try/catch.
- **Symlink/containment-барьер готов**: realpath-double-barrier
  (`src/backup/export.js:114–145`); `dirSizeBytes` уже не следует symlink'ам
  (`withFileTypes`: symlink → не `isFile`, `logger/index.js:131–144`).
- **Конфиг-поверхность**: runtime KV `system_config`
  (`db/queries.js:580–583`, `createSystemConfigQueries`); settings-роутер
  `src/api/settings.js` (mounted `/api/settings`, `core/app.js:111`,
  глобальный Bearer `authMiddleware`, `core/app.js:61`); паттерн
  строгой валидации PUT — `settings.js:91–140` (integer-range → 400).
- **CP-роутов для settings нет вообще** (grep `settings` по
  `control-plane/routes.js` — пусто); GUI `/api/settings` и `/api/logs`
  из vite-proxy уходят в CP и там 404 (LogPanel.vue — **мёртвый
  компонент**, импортёров нет). Т.е. поверхность строится с нуля по
  существующим gateway-паттернам.
- **Active-run detection**: незавершённые раны —
  `automation_runs_v1.status IN ('queued','waiting_lease','starting_browser','running','cancelling')`
  (`schema.js:74`); активные профили — `profiles.status IN ('starting','running')`
  (`schema.js:120`); в bootstrap есть `db` и ленивый executor.
- **Тесты-образцы**: `tests/unit/logger.test.js:84–113` (cleanupRunLogs),
  `tests/unit/settings-automation.test.js` (валидация settings),
  `tests/unit/control-plane-system-gateway.test.js` (пины allowlist),
  `tests/unit/system-status-store.test.js` (GUI-store).

## 2. Scope

In scope:
- генерализация cleanup-движка: `cleanupLogs` покрывает `runs/` **и**
  `profile_*.log`, параметры (возраст/лимит) приходят из конфига, активные
  run/профили пропускаются, освобождённый объём фиксируется;
- retention-конфиг в runtime KV (`log_retention_days`,
  `log_retention_max_bytes`, статистика `log_cleanup_last`) — mutable
  application config по §26.1;
- периодический retention-луп (паттерн `startBackupLoop`) + существующий
  boot-вызов + ручной запуск;
- runtime `GET/PUT /api/settings/retention` + `POST /api/settings/retention/run`
  (Bearer);
- CP `GET/PUT /api/v1/settings/retention` + `POST /api/v1/settings/retention/run`
  через новые gateway-опы (session-owner runtime, CSRF на мутациях);
- GUI-секция «Log retention» в Settings + store + i18n en/ru/zh;
- тесты: cleanup-движок (5 инвариантов §23.4), settings-валидация,
  gateway-allowlist-пины, CP-интеграция, GUI-store;
- документация: `docs/API.md`(+en/zh), `TS.md` §23.4, `CHANGELOG.md`,
  `ToDo.md`.

Out of scope:
- очистка `<dataDir>/automation-v1/runs/**` (вне log root, DEPLOY.md:491;
  если объёмы вырастут — отдельный кандидат, см. §11);
- ротация/параметры `core.log` (pino-roll уже bounded 10МБ×5);
- возрождение мёртвого LogPanel.vue / GUI просмотра логов;
- внешний шипинг/сжатие логов, алертинг на размер;
- CP-side логи: у CP пишется только `core.log` (bounded) — отдельного
  cleanup-лупа для CP не нужно;
- GUI-просмотр содержимого логов (только retention-настройка и статистика).

## 3. Ожидаемое пользовательское поведение

1. Пользователь в Settings видит секцию «Log retention»: возраст (дни),
   суммарный лимит, кнопки Save / Clean now, строка последней очистки
   (когда, сколько удалено, сколько байт освобождено).
2. Сохранение настроек переживает рестарт runtime (KV), GET отдаёт
   сохранённые значения либо дефолты (30 дней / 1 ГБ) для нового KV.
3. «Clean now» запускает очистку немедленно и показывает
   `{removed, freed_bytes}`; устаревшие `profile_*.log` и `runs/`-каталоги
   удаляются, свежие и активные — остаются.
4. Очистка уходит в фон (boot + раз в сутки), не блокирует ответы; сбой
   очистки логируется warn'ом и не роняет процесс.
5. Сторонний файл, на который в log root указывает symlink, **не
   затрагивается**; каталог профилей и `core.log*` не изменяются.
6. Аноним/без CSRF/с невалидными значениями — 401/403/400 без данных.

## 4. Согласованное решение (гейт №1 — рекомендации архитектора, подтвердить при ОК)

- **D1. Конфиг в runtime KV, не env.** Ключи `log_retention_days`
  (1..3650), `log_retention_max_bytes` (10 МиБ..1 ТиБ), статистика
  `log_cleanup_last` (JSON `{at, removed, freed_bytes}`); дефолты при
  отсутствии ключей — 30 дней / 1 073 741 824 байт (ровно текущие
  константы `RUN_LOGS_MAX_*`, поведение не меняется до первого PUT).
  Соответствует §26.1 (mutable application configuration).
- **D2. Один движок `cleanupLogs`, покрывает log root целиком.**
  Кандидаты на удаление: `runs/*`-каталоги (возраст + суммарный лимит, как
  сейчас) и `profile_*.log`-файлы (возраст + тот же суммарный лимит).
  `core.log*` **не входит в кандидаты** (pattern-матч только
  `^profile_.*\.log$` + каталоги в `runs/`). Активные исключения: id из
  незавершённых ран и профили в `starting|running` (запросы к БД, инжект
  `db`).
- **D3. Триггеры: boot + луп 24ч + ручной POST.** `startLogCleanupLoop`
  — 1:1 паттерн `startBackupLoop` (inFlight-guard, unref, stop в shutdown,
  deps-инъекция для тестов); boot-вызов в `bootstrap.js:146–156`
  переводится на новый движок (флаг `skipLogCleanup` сохраняется).
  Интервал — константа 24 ч (не конфиг: §23.4 требует configurable
  *retention*, не interval).
- **D4. Доступ: session-owner, не admin.** Логи и retention — данные
  собственного runtime пользователя (§17.4: принадлежность по
  аутентифицированному `userId`); паттерн — «backups mine». Мутации —
  `requireSession` + `requireCsrf`; на runtime — глобальный Bearer.
  Аноним 401, чужой CSRF 403, невалидные значения 400.
- **D5. GUI — секция в Settings (не admin-gated)** + отдельный store
  `log-retention.js` (паттерн `system-status.js`), i18n ×3; без
  авто-поллинга, кнопки Save/Clean now, вывод `last_cleanup`.
- **D6. Инварианты — барьеры, не надежды.** (а) containment:
  `realpathSync(logRoot)` + проверка `realpathSync(кандидата)` внутри
  (паттерн `backup/export.js:121–145`) перед `rmSync`; (б) symlink-вход —
  `withFileTypes` + явный skip `isSymbolicLink()` (не удалять даже сам
  link, не считать в размер); (в) освобождённый объём — аккумуляция
  `freed_bytes` до удаления (stat до rm), возврат + KV-стамп + log-line;
  (г) persistent profiles — структурно: движок ходит только по log root,
  плюс тест-доказательство `profiles/` не тронут.

## 5. Функциональные требования

- **FR1.** `cleanupLogs(opts)` — новый/генерализованный движок в
  `src/logger/index.js` (заменяет тело `cleanupRunLogs`; сам
  `cleanupRunLogs` удаляется, его вызовы — bootstrap + тесты —
  переводятся на `cleanupLogs`):
  ```
  cleanupLogs({ db, days, maxBytes, logger }) -> { removed, freed_bytes, skipped_active }
  ```
  Алгоритм: (1) собрать кандидатов: каталоги в `runs/` + файлы
  `profile_*.log` в log root (lstat-семантика, symlink → skip); (2)
  активные исключения: id незавершённых ран (`db`, см. D2) и профили
  `starting|running` → их записи пропускаются (`skipped_active`); (3)
  возрастной отсеч по mtime > `days`; (4) если сумма оставшихся >
  `maxBytes` — удаление самых старых, пока не влезли; (5) перед каждым
  `rmSync` — realpath-containment (D6); (6) `freed_bytes` += stat-размер
  **до** удаления; (7) итог — `log_cleanup_last` в KV + `logger.info` при
  `removed > 0`. Все файловые операции в try/catch per-entry — ошибка
  одного кандидата не прерывает прогон.
- **FR2.** Конфиг: чтение/запись через `createSystemConfigQueries`
  (`db/queries.js:580`); дефолты D1; валидация PUT — integer-range
  (дни 1..3650, байты 10 485 760..1 099 511 627 776), иначе **400** с
  текстом ошибки (паттерн `settings.js:104–107`); частичный PUT допустим
  (только присланные ключи); GET отдаёт `{log_retention_days,
  log_retention_max_bytes, last_cleanup:{at,removed,freed_bytes}|null}`.
- **FR3.** Runtime-роуты в `src/api/settings.js`:
  `GET /api/settings/retention`, `PUT /api/settings/retention`,
  `POST /api/settings/retention/run` → `{removed, freed_bytes,
  skipped_active}`. POST дёргает `cleanupLogs` с текущим конфигом
  (inFlight-guard: повторный параллельный POST → 409
  `CLEANUP_IN_PROGRESS` — либо, если держать проще, последовательный
  запуск через общую mutex-обёртку; **решение: 409**, дешевле и
  предсказуемее). Ответы не содержат путей файлов.
- **FR4.** Луп: `startLogCleanupLoop({ db, intervalMs, logger, getConf })`
  в `src/logger/index.js` — интервал 24 ч, `getConf` читает KV **на
  каждом тике** (изменения применяются без рестарта), inFlight-guard,
  `unref()`, `stop()`; в `bootstrap.js` — старт рядом с backup-лупом
  (`:137–143`, deps-инъекция `startLogCleanupLoop` для тестов), stop в
  shutdown-ветке (`:377`-паттерн), boot-очистка (`:146–156`) переводится
  на `cleanupLogs` с теми же deps (`skipLogCleanup` сохраняется).
- **FR5.** Gateway: новые опы в `src/control-plane/runtime-gateway.js`
  (карта по образцу cookie-опов `:137–142`):
  `getLogRetention: GET /api/settings/retention`,
  `updateLogRetention: PUT /api/settings/retention`,
  `runLogCleanup: POST /api/settings/retention/run` — + записи в
  path/method-allowlist (**без wildcard**, пин-тесты на всех слоях).
  Bearer — `deriveRuntimeApiToken` session-owner (паттерн прочих
  session-роутов), таймаут 5 с (PUT/GET) / 30 с (POST run — удаление
  до 1 ГБ).
- **FR6.** CP-роуты в `src/control-plane/routes.js` (prefix `/api/v1`):
  `GET|PUT /settings/retention`, `POST /settings/retention/run` —
  `requireSession`, мутации `requireCsrf`, вызов через gateway-опы,
  маппинг ошибок upstream — по образцу `proxyRun`/cookie-slice; аудит
  `log_retention_update` / `log_retention_run` (паттерн `routes.js:127`).
- **FR7.** GUI: карточка «Log retention» в `Settings.vue` (после System,
  видна всем ролям) — числовые поля дней и MiB, Save (валидация на
  клиенте теми же диапазонами), Clean now (показ результата), строка
  `last_cleanup` (дата + удалено + освобождено, `formatSize` уже есть);
  store `gui/src/renderer/stores/log-retention.js`
  (`fetch/save/clean`, паттерн `system-status.js`); i18n en/ru/zh.
- **FR8.** Защита: ответы ≤1 КиБ, без путей/`error.message` с
  путями/env; `rmSync` только после containment-проверки; никакого
  `follow-symlink` (`fs.rmSync` по ссылке не вызывается — ссылки
  исключены из кандидатов на шаге 1).

## 6. API / DB / Security contracts

- **Runtime** (Bearer, глобальный `authMiddleware`):
  - `GET /api/settings/retention` →
    `{log_retention_days, log_retention_max_bytes, last_cleanup|null}`
  - `PUT /api/settings/retention` body `{log_retention_days?, log_retention_max_bytes?}` →
    200 (новое состояние) | 400 `INVALID_RETENTION` (диапазон/тип)
  - `POST /api/settings/retention/run` → 200 `{removed, freed_bytes, skipped_active}`
    | 409 `CLEANUP_IN_PROGRESS`
- **CP** (session, `/api/v1`, CSRF на PUT/POST — те же контракты, плюс
  upstream-failure → 502 `RUNTIME_UNAVAILABLE` (паттерн gateway-роутов)).
- **Gateway-опы** (allowlist, без wildcard): три op-имени выше; path/method
  пин-тесты на уровне op-карты, `isAllowed…` и CP-роута.
- **DB**: только KV `system_config` (3 ключа), **никакого DDL**; существующие
  ключи/таблицы не трогаются.
- **Security**: session-owner (не admin, D4); Bearer на runtime-стороне;
  строгая валидация диапазонов; ответы без файловых путей; удаление
  только внутри realpath(logRoot).

## 7. Пошаговый план (файлы)

1. **Движок**: `src/logger/index.js` — `cleanupLogs` (FR1), удаление
   `cleanupRunLogs` + констант `RUN_LOGS_MAX_*` (заменяются параметрами),
   `startLogCleanupLoop` (FR4); экспорты обновить.
2. **Конфиг-хелперы**: в `src/api/settings.js` (или маленький
   `src/api/settings-retention.js`, если роутер раздуется) — чтение/
   валидация/запись retention-ключей (FR2/FR3), mount не нужен (тот же
   `/api/settings`).
3. **Bootstrap**: `src/bootstrap.js` — boot-вызов на новый движок
   (`:146–156`), старт лупа рядом с backup (`:137–143`), stop в shutdown
   (ветка `:377`), возврат лупа из composition (`:317`-паттерн).
4. **Gateway**: `src/control-plane/runtime-gateway.js` — три опа +
   allowlist path/method (FR5).
5. **CP-роуты**: `src/control-plane/routes.js` — GET/PUT/POST
   `/settings/retention` (FR6, requireSession/CSRF/audit).
6. **GUI**: `gui/src/renderer/stores/log-retention.js` (новый),
   `gui/src/renderer/views/Settings.vue` (карточка), `i18n/{en,ru,zh}.json`
   (FR7).
7. **Тесты** (§9): движок, settings-валидация, gateway-пины, CP-интеграция,
   GUI-store.
8. **Доки** (§12) + CHANGELOG/ToDo.

## 8. Migration / rollback

- Миграций нет: только KV-ключи (ленивая инициализация дефолтами при
  чтении, без записи до первого PUT/тикa).
- Rollback: revert коммита; KV-ключи безвредны (старый код их не читает),
  `log_cleanup_last` можно удалить вручную.
- Поведенческая совместимость: до первого PUT параметры равны прежним
  константам (30 д / 1 ГБ) — очистка работает «как раньше», плюс новые
  покрытия (profile-логи, периодичность).

## 9. Проверки (точные команды)

- `npx vitest run` ×2 (оба прогона — 0 FAIL);
- `npm run lint` — 0 ошибок, предупреждения = baseline (43);
- `npm run build` — обязателен (правится GUI);
- smoke ×2: `node scripts/webmm-stand.js` happy-path;
- новые тесты:
  - `tests/unit/log-retention.test.js` — **5 инвариантов §23.4**:
    (1) незавершённый run/активный профиль пропускаются; (2) контейнер-
    мент: symlink `logs/evil → /tmp/.../victim` — victim переживает
    прогон, сам link пропущен; (3) `freed_bytes` = сумме stat-размеров
    удалённого (сверка с реальным освобождением `du`); (4) `core.log*` и
    `profiles/` не изменяются; (5) возрастной отсеч + size-cap (самые
    старые первыми), KV-стамп `log_cleanup_last`; плюс поведение при
    отсутствии каталогов и ошибке чтения (per-entry try/catch);
  - `tests/unit/settings-retention.test.js` — GET-дефолты, PUT-валидация
    (границы 1/3650, 10 МиБ/1 ТиБ, мусор → 400), частичный PUT, паттерн
    `settings-automation.test.js`;
  - `tests/unit/control-plane-retention-gateway.test.js` — пин: ровно
    три op-path × свои методы, всё прочее → false (паттерн
    `control-plane-system-gateway.test.js`);
  - `tests/integration/control-plane-settings-retention.test.js` —
    session 200 (shape), аноним 401, без CSRF 403, невалидный PUT 400,
    upstream-down → 502, audit-запись;
  - `tests/unit/log-retention-store.test.js` — GUI-store (паттерн
    `system-status-store.test.js`);
  - существующие `tests/unit/logger.test.js` — перевести на `cleanupLogs`
    (прежние 4 кейса cleanupRunLogs переносятся).
- E2E на стенде (curl + sqlite):
  1. создать фикстуры: `logs/profile_00000000-….log` и `logs/runs/old-run/`
     с mtime 60 дней назад, symlink `logs/evil → /tmp/opencode/wmm-retention-victim`
     с файлом-жертвой;
  2. `GET/PUT /api/v1/settings/retention` под админом (куки+CSRF) →
     сверка KV через `sqlite3` (`SELECT value FROM system_config WHERE
     key LIKE 'log_retention%'`);
  3. `POST …/retention/run` → 200, `removed ≥ 2`, `freed_bytes > 0`;
     старые файлы удалены, victim цел, `core.log` цел;
  4. негативы: без сессии 401, без CSRF 403, `days=0` → 400;
- GUI-E2E через CDP: скрипт `/tmp/opencode/gui-e2e.mjs` пересоздать под
  retention (секция видна, GET-значения, PUT + toast, Clean now +
  last_cleanup), отчёт JSON + скриншот.

## 10. Acceptance criteria

- AC1. Все пять инвариантов §23.4 доказаны тестами (§9, файл
  `log-retention.test.js`) — активный run/профиль, containment+symlink,
  freed_bytes, `profiles/`/`core.log*` нетронуты.
- AC2. Retention configurable: значения меняются через CP API, лежат в KV,
  переживают рестарт, применяются лупом без рестарта (getConf на тике).
- AC3. Луп подключён lifecycle-ом: boot + 24 ч + ручной POST; stop в
  shutdown; сбой очистки — warn, не краш.
- AC4. Gateway-allowlist: ровно три опа работают, прочие path/method —
  false; пин-тесты зелёные на всех слоях.
- AC5. Негативы: 401/403/400/409/502 по контракту §6; ответы без путей.
- AC6. Поведение до первого PUT не хуже прежнего (дефолты = старые
  константы), существующие лог-тесты зелёные (перенесённые).
- AC7. Evidence: vitest ×2 0 FAIL; lint = baseline 43; build PASS;
  smoke ×2 PASS; E2E на стенде (§9); GUI-E2E — отчёт/скриншот.

## 11. Риски и ограничения

- **Гонка «профиль стартовал во время очистки»**: если профиль переходит
  в `starting|running` между запросом активных и `rmSync`, его старый
  (по mtime) лог может быть удалён при открытом fd — запись уйдёт в
  unlinked-инод. Окно ≤ одного прогона, затрагивает только логи (не
  данные); активная проверка непосредственно перед удалением сужает окно.
  Фиксируем как принятый риск (в доках).
- **Синхронный `rmSync` до 1 ГБ** блокирует event loop на секунды —
  приемлемо для boot/24-ч-тика (паттерн уже используется в backup),
  ручной POST — редкая операция; async-вариант — при жалобах (out of scope).
- **`automation-v1/runs/**` не чистится** (вне log root, §2): текущие
  объёмы малы (52 КБ на стенде), но рост не ограничен — вынести в
  наблюдения ToDo отдельным кандидатом, не расширять скоуп.
- **Windows/realpath**: containment на `path.relative`-проверке с
  нормализацией (паттерн `data-dir.js:7–13`); CI-прогоны Linux —
  windows-специфику покрываем только переносимым кодом.
- **Session-owner ≠ admin (D4)**: любой авторизованный юзер чистит только
  свой runtime — соответствует §17.4; если владелец захочет admin-gate,
  это точечная правка requireSession → inline-403.
- **Интервал не конфигурируем** (D3): осознанно — §23.4 требует
  configurable retention; интервал вынесен из пользовательского контракта.

## 12. Требования к документации

- `docs/API.md` (+en/zh): раздел «Log retention» — три runtime-эндпоинта,
  три CP-эндпоинта, диапазоны, дефолты, 409/502-семантика, «настройка
  переживает рестарт (KV)»;
- `TS.md`: §23.4 — статус «реализовано WMM-20261216-02 (configurable
  retention, periodic cleanup, инварианты покрыты тестами)»;
- `CHANGELOG.md` (Unreleased), `ToDo.md` — запись о закрытии + наблюдение
  про `automation-v1/runs` (кандидат, не acceptance).

## 13. Definition of Done

- Код + тесты слоёв (движок, settings, gateway-пины, CP-роут, GUI-store)
  зелёные; 5 инвариантов §23.4 доказаны.
- Evidence-гейты §9 выполнены и зафиксированы (команды ×2, lint baseline,
  build, smoke ×2, E2E, GUI-E2E).
- Доки (API ×3, TS, CHANGELOG, ToDo) обновлены.
- Коммит/пуш — по прямому указанию пользователя (договорённость).
- Рабочее дерево чистое; не относящиеся к задаче контракты (health,
  metrics, прочие gateway-опы) не тронуты.
