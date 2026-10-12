# TASK — WMM-20261013-01: KV-хранилище profile-data для automation-v1 (порт MM P-2)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-13 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон §9 + diff-review; ToDo P-2 закрыт, закоммичено) |
| Baseline | `6177c38` on main (порт MM P-1..P-4 как кандидаты уже в ToDo) |
| Scope | Таблица `profile_data` + 3 runtime-internal операции `GET/PUT/DELETE /api/internal/profile-data/:profileId` + инжекция значения в `context.json` automation-v1. Без CP, без GUI, без localhost-guard |
| Architecture | Сервер хранит непрозрачный JSON побайтово, не интерпретирует. Исполнитель automation-v1 — единственный потребитель: чтение через инжекцию в контекст, запись — только через Bearer API. Дочернему Python-процессу новые credentials не выдаются |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

MM P-2 (порт ТЗ-3, релиз MM v1.7.2, зафиксировано в `ToDo.md:19-23`): внешний автоматизатор хранит в MM произвольный JSON на профиль (последние даты, флаги разовых функций). MM не интерпретирует значение, только хранит; три операции без листинга; лимит 256 КБ UTF-8 → `400 VALUE_TOO_LARGE`; различаются `404` «нет профиля» vs `404 NO_DATA` «не писали»; `PUT` возвращает только `{profile_id, updated_at}`; таблица `profile_data(profile_id PK FK → profiles ON DELETE CASCADE, value TEXT, updated_at)`; localhost-guard + auth; в логах только profileId+размер.

Согласованные отличия wmm (решения пользователя 2026-10-13):

- Потребитель — исполнитель automation-v1 (доверенный Python-процесс), а не внешний stAuto0 (вырезан в slice 2, WMM-20261010-04). Привязка реальная, не декларативная: значение попадает в `context.json` задачи.
- Лимит тот же: 262144 байт UTF-8, код `VALUE_TOO_LARGE`.
- Только runtime `/api/internal`, без проброса через control-plane `/api/v1` (gateway-allowlist не расширяется).
- Только Bearer-auth (глобальный `authMiddleware`), без localhost-guard: текущая internal-поверхность wmm guard не имеет (`src/api/internal.js` — ни одной IP-проверки), консистентность важнее побайтового портирования. Кейс MM `403 не-localhost` в wmm не применим — зафиксировано как осознанное отклонение.

Цель среза: проверяемый vertical slice «хранение + один потребитель (чтение)» — запись значения через API, чтение напрямую и через контекст automation-задачи, каскад при удалении профиля.

## 2. Scope

In scope:

- `profile_data` в per-user runtime SQLite: DDL в `createTables` + аддитивный ensure в `migrateTables`.
- Новый query-модуль `src/db/profile-data.js`: `get/upsert/remove` (SQL только там, по `AGENTS_COMMON.md §5`).
- Три роута в существующем `src/api/internal.js`: `GET/PUT/DELETE /profile-data/:profileId` (монтирование `/api/internal` уже есть в `src/core/app.js:70`, Bearer уже глобальный в `src/core/app.js:49`).
- Инжекция `profileData` в `context.json` задачи automation-v1 (`src/services/automation-v1-executor.js`, район строк 476–491).
- Новый unit-тест `tests/unit/profile-data.test.js` (~13 кейсов, образцом MM-приёмки) + расширение executor-теста контекстом.
- Документация: `docs/API.md` (+ `.en`/`.zh`), `docs/DATABASE.md`, `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Проброс через control-plane gateway (`RUNTIME_*_OPS` не расширяются) — нет потребителя снаружи runtime; каждый новый op — отдельная security-поверхность (TS §6.1: не generic proxy).
- GUI — internal API по определению без UI (как MM).
- Localhost-guard — решение пользователя; единообразие с текущими internal-роутами.
- Write-back из Python-процесса в KV (файл `profile_data.json` в output dir → коммит исполнителем) — follow-up, см. §14. Python-процессу не выдаются credentials (TS §14.3, инвариант минимального контекста).
- Шифрование значений — это automation-state, не пароли/токены аккаунтов (TS §10.5/§20.4 не требуют); plaintext в isolated per-user runtime SQLite допустим как для `notes/tags`. Секреты автоматизаций в значение класть запрещено документационно (см. §12).
- Листинг всех записей — запрещён дизайном MM (нет операции).

## 3. Confirmed current state

- `src/api/internal.js:1-177` — роутер без IP-guard; все ответы через `ApiError`/`asyncHandler` из `src/api/errors.js:1-31` (`toJSON` → `{error, code, details?}`); существующие коды `NOT_FOUND` (`notFound('Профиль')`), `BAD_REQUEST`. Кастомные коды возможны через `new ApiError(status, code, message)` — прецедентов `VALUE_TOO_LARGE`/`NO_DATA` в runtime нет (grep по `src/` пуст).
- `src/core/app.js:28` — `express.json({limit:'1mb'})`: значение 256 КБ + конверт проходят; `src/core/app.js:49` — глобальный `authMiddleware` (401 без/с чужим Bearer, `src/api/auth.js:36-55`).
- `src/db/schema.js:88-223` (`createTables`), `355-493` (`migrateTables`): прецедент аддитивного ensure — `ensureSchedulerV1Tables` (WMM-20261011-01); `PRAGMA foreign_keys = ON` выставляется в `src/db/index.js:43`. Отдельные query-модули — прецедент: `src/db/browser-instances.js`, `src/db/automation-v1.js`.
- `src/services/automation-v1-executor.js:476-496` — `context.json` пишется `0600` (`{runId, runTaskId, profileId, cdpEndpoint, outputDir}`), удаляется в `finally`; env дочернего процесса зачищен (`PATH/LANG/LC_ALL`, строка 552) — Bearer туда передавать запрещено. Токен дочернему процессу сегодня не выдаётся никак (grep `API_TOKEN|getToken|Bearer` по executor пуст).
- `src/control-plane/runtime-gateway.js` — конечный allowlist (`isAllowedRuntimePath/isAllowedRuntimeMethod`); `/api/internal/*` там отсутствует и не добавляется в этом срезе.
- Тесты-образцы: `tests/unit/internal-profiles.test.js` (монтирование роутера через supertest, изоляция `MULTIMANAGER_DATA_DIR`+`APPDATA`, синглтон БД), FK-паттерн `db.pragma('foreign_keys = ON')` (прецеденты: `migration-automation.test.js:17`, `database.test.js:13`).
- `docs/API*.md` существуют в трёх языках (`docs/API.md`, `docs/API.en.md`, `docs/API.zh.md`); internal-роуты документировались во всех трёх (прецедент legacy `profile-storage`).

Расхождение с TS, зафиксированное явно: TS §18.1 задаёт aspirational error-envelope `{error:{code,message,details}, requestId}` — runtime фактически отвечает `{error, code}` через `ApiError.toJSON`. Срез следует фактическому runtime-контракту (как все существующие internal-роуты), а не переводит один endpoint на целевой envelope. Смена envelope — отдельная задача.

## 4. Required design

```text
PUT /api/internal/profile-data/:profileId  { "value": <any JSON> }
  -> 404 NOT_FOUND «Профиль» (профиля нет; проверяется первым)
  -> 400 BAD_REQUEST (body не объект или нет собственного ключа "value")
  -> 400 VALUE_TOO_LARGE (Buffer.byteLength(JSON.stringify(value),'utf8') > 262144)
  -> upsert (INSERT ... ON CONFLICT(profile_id) DO UPDATE) + updated_at ISO UTC
  -> 200 { "profile_id", "updated_at" } (значения в ответе НЕТ)
  -> log: { profileId, size } — значения в логах НЕТ

GET /api/internal/profile-data/:profileId
  -> 404 NOT_FOUND (профиля нет) / 404 NO_DATA (строки нет)
  -> 200 { "profile_id", "value": <parsed JSON>, "updated_at" }

DELETE /api/internal/profile-data/:profileId
  -> 404 NOT_FOUND (профиля нет) / 404 NO_DATA (строки нет)
  -> delete -> 204 (пусто)

DDL (createTables + migrateTables-ensure, IF NOT EXISTS):
  profile_data(profile_id TEXT PRIMARY KEY, value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE)

Executor (automation-v1-executor.js, точка создания context.json):
  row = profileDataQueries.get(task.profile_id)  // parsed JSON или null
  context = { ..., profileData: row ? row.value : null }
  Ошибка чтения KV -> fail-closed: задача не стартует (существующий путь
  EXECUTION_SETUP_FAILED), тихий null запрещён (иначе семантика «не писали»
  неотличима от поломки БД).
```

Канонический размер измеряется сервером после parse+`JSON.stringify` — детерминированно независимо от форматирования, присланного клиентом. `value` — любой JSON-тип (объект/массив/строка/число/boolean/null), но ключ обязан присутствовать (`'value' in body`, т.е. явный `null` допустим, отсутствие ключа — 400). `updated_at` — TEXT ISO UTC (`new Date().toISOString()`), как в automation-v1/scheduler-таблицах (не `DATETIME`). `profileId` новой валидации формата не получает: достаточно lookup (`getById`), как у `setup-reservation` (`internal.js:146-161`); несуществующий → 404 в любом формате.

## 5. Requirements

Функциональные:

1. PUT→GET round-trip: deep-equal значения, ответы содержат `updated_at`.
2. PUT-перезапись заменяет значение и обновляет `updated_at`.
3. Граница: значение ровно 262144 байт канонического UTF-8 → 200; 262145 → 400 `VALUE_TOO_LARGE` (включая мультибайтовый кейс — кириллица/эмодзи, чтобы доказать побайтовость, а не посимвольность).
4. PUT без ключа `value` / с не-объектным body → 400.
5. GET/DELETE несуществующего профиля → 404 `NOT_FOUND`; существующего без строки → 404 `NO_DATA`.
6. DELETE существующей строки → 204; повторный DELETE/GET → 404 `NO_DATA`.
7. Удаление профиля удаляет строку (каскад; `foreign_key_check` чист).
8. Миграция: БД без таблицы (pre-срез) → таблица появляется, существующие строки профилей нетронуты; повторный проход — no-op.
9. Контекст задачи automation-v1 содержит `profileData` (deep-equal записанному; null если не писали); формат `context.json` обратно совместим (новое опциональное поле).
10. Ни один ответ/лог не содержит значения KV (PUT-ответ — только `{profile_id, updated_at}`; лог — только profileId+size).

Нефункциональные:

- Миграция аддитивна, без backup-гейта (не деструктивна; TS §20: `integrity_check` после — обязателен).
- Без новых npm-зависимостей; модульная система CommonJS; SQL только в query-слое.
- Rate-limit/global 1mb-конверт не меняются.

## 6. API/DB/security contracts

API (runtime-internal, Bearer; префикс монтирования `/api/internal`):

| Метод/путь | Успех | Ошибки |
|---|---|---|
| `GET /api/internal/profile-data/:profileId` | 200 `{profile_id, value, updated_at}` | 401 без Bearer (глобально); 404 `NOT_FOUND` нет профиля; 404 `NO_DATA` нет строки |
| `PUT /api/internal/profile-data/:profileId` `{value}` | 200 `{profile_id, updated_at}` | 401; 404 `NOT_FOUND`; 400 `BAD_REQUEST` нет ключа/не объект; 400 `VALUE_TOO_LARGE` |
| `DELETE /api/internal/profile-data/:profileId` | 204 пусто | 401; 404 `NOT_FOUND`; 404 `NO_DATA` |

Листинга нет. CP `/api/v1` не расширяется. GUI нет.

DB: `profile_data` как в §4; индекс сверх PK не нужен (доступ только по PK); триггер `updated_at` не нужен (поле пишет upsert явно). FK-каскад опирается на `foreign_keys=ON` (`src/db/index.js:43`).

Security (по `AGENTS_COMMON.md §7`, затрагивается secret-adjacent storage — описано до реализации):

- Угрозы: (а) утечка automation-state в логи/ответы; (б) межпользовательский доступ; (в) хранение секретов автоматизацией в KV; (г) переполнение (DoS размером).
- Решения: (а) allowlist логирования `{profileId, size}`, PUT-ответ без значения, листинга нет; (б) per-user runtime SQLite — чужая сессия физически не достигает чужой БД; CP-gateway не пробрасывает (allowlist не тронут); (в) документационный запрет класть секреты в KV (TS §10.5/§12: wallet/токены — никогда); redaction-тест на отсутствие значения в PUT-ответе; (г) жёсткий лимит 262144 + существующий 1mb JSON-конверт и rate-limit.
- Bearer дочернему Python-процессу не выдаётся (намеренно): у процесса нет сетевого credential вообще; чтение — только через инжекцию исполнителя. Ослаблений auth/TLS/network binding срез не вводит.

## 7. Implementation plan

1. [x] **DB**: `src/db/schema.js` — DDL `profile_data` в `createTables` + ensure-ветка в `migrateTables` (`table_info` пуст → exec; затем `integrity_check`, по прецеденту scheduler-ensure). Новый `src/db/profile-data.js` — `createProfileDataQueries(db)`: `get` (сырая строка), `upsert(profileId, canonicalJson, updatedAt)` (один `INSERT ... ON CONFLICT DO UPDATE`), `remove`. Парсинг JSON — в роутере, не в query-слое (хранение — TEXT).
2. [x] **Routes**: `src/api/internal.js` — три хендлера через `asyncHandler`; порядок проверок PUT: профиль → форма → размер → upsert; `logger.info({profileId, size})` в PUT (и никакой другой KV-лог). Коды: `notFound('Профиль')`, `new ApiError(404,'NO_DATA','Данные профиля отсутствуют')`, `badRequest(...)`, `new ApiError(400,'VALUE_TOO_LARGE','Значение превышает 256 КБ')`.
3. [x] **Executor**: `src/services/automation-v1-executor.js` — загрузка значения в точке сборки `context.json` + поле `profileData` (parsed или null); fail-closed при ошибке чтения (§4). Env/запуск/очистка контекста не меняются.
4. [x] **Tests**: новый `tests/unit/profile-data.test.js` (13 кейсов §8: round-trip, перезапись, 404×2, DELETE×2, граница 262144/262145 + мультибайт, 400 форма×2, каскад, миграция pre-схемы, форма PUT-ответа без значения, 401 на полном `app` без Bearer). Executor: seed строки → stub-spawn захватывает `context.json` во время вызова → assert `profileData`; без строки → null. FK-тесты с `db.pragma('foreign_keys = ON')`.
5. [x] **Docs**: `docs/API.md`+`.en`+`.zh` (три операции, коды, лимит, отсутствие листинга/CP), `docs/DATABASE.md` (таблица, FK-каскад, аддитивная миграция), `CHANGELOG.md` (Unreleased одной строкой + rollback-строка «удалить таблицу/строки вручную» — кода отката не требуется).

## 8. Migration and rollback

Миграция аддитивна (`CREATE TABLE IF NOT EXISTS` на обоих путях: fresh через `createTables`, upgrade через `migrateTables`). Деструктивных шагов нет → backup-гейт не требуется (отличие от дроп-миграций 10-04/11-08). После ensure — `PRAGMA integrity_check` (MUST по TS §20.1). Rollback кода без действий с БД оставляет пустую/заполненную таблицу, безвредную для старого кода (старый код таблицы не знает). Rollback данных (при необходимости): `DELETE FROM profile_data` / `DROP TABLE profile_data` вручную при остановленном writer — одной строкой в CHANGELOG.

## 9. Verification

```bash
npx vitest run tests/unit/profile-data.test.js
npx vitest run tests/unit/automation-v1.test.js tests/unit/internal-profiles.test.js tests/unit/migration-automation.test.js
npm run lint
```

Полный `tests/unit` и Docker smoke не требуются (GUI/CP не затронуты; стенд не нужен). Допустимые pre-existing: `profile-path` 5 FAIL (Windows-пути на Linux, зафиксировано в ToDo «Наблюдения») — любое новое падение за пределами этого списка блокирует приёмку.

### Фактические результаты (проверка архитектора, 2026-10-13, собственный прогон)

- `tests/unit/profile-data.test.js` — **18/18** (включая явный `null`, типы JSON, 401 без/с чужим Bearer на полном app, точную границу 262145 ASCII-кейсом 3c, fail-closed GET 10c).
- `automation-v1 + internal-profiles + migration-automation` — **56/56** (прирост vs baseline +3 = новые контекст-тесты, новых падений нет).
- `npm run lint` — **0 errors / 43 warnings**, все pre-existing; в затронутых файлах (`internal.js`, `profile-data.js`, `schema.js`, `executor`, тесты) предупреждений нет (промежуточный +1 за неиспользуемый `err` убран optional catch binding).
- Grep-регресс §10 п.4 пройден лично по diff: три `logger.*` вызова — только `{profileId[, size]}` (+ `logger.error({profileId})` на битой строке, без значения — `err.message` не логируется сознательно: V8 включает фрагмент входа в текст ошибки парсинга); PUT-ответ — только `{profile_id, updated_at}`; `src/control-plane/` и `gui/src/` не затронуты.
- Ревью-микрофиксы (все в scope, проверены собственным прогоном): точный 262145-кейс, fail-closed GET (500 `INTERNAL_ERROR`), optional catch binding.

## 10. Acceptance criteria

1. §5 пп.1–10 — каждый покрыт тестом из §7 п.4, все зелёные.
2. `migration-automation`, `automation-v1`, `internal-profiles` — без новых падений.
3. `npm run lint` — 0 errors.
4. Grep-регресс: `value` KV не встречается в `logger.*` вызовах profile-data путей и в PUT-ответе (ручная проверка ревьюером по diff).
5. Документация §7 п.5 присутствует; ToDo P-2 остаётся кандидатом до приёмки (статус обновляет владелец).

## 11. Risks and stop conditions

- CP-gateway соблазн: любой запрос «а давайте и в v1» — стоп, отдельная задача с threat model (расширение allowlist).
- Требование шифрования значений / хранения секретов автоматизации в KV — стоп, противоречит TS §10.5/§20.4 без отдельного security-решения.
- Требование localhost-guard или смены error-envelope на TS §18.1 в рамках среза — стоп, меняет scope (зафиксировано в §3 как осознанные отклонения).
- Живой читатель/писатель `profile_data` вне указанных файлов (grep перед стартом) — пересмотреть scope.
- Стоп: GUI, листинг, CP, WebSocket-события по KV (событий нет по дизайну).

## 12. Documentation requirements

`docs/API.md` + `docs/API.en.md` + `docs/API.zh.md` (три операции с кодами и лимитом + явное «нет листинга, нет CP, потребитель — automation-v1 через context.json»); `docs/DATABASE.md` (DDL, каскад, аддитивность); `CHANGELOG.md` Unreleased (фича одной строкой + rollback-строка). Русский — основной (`AGENTS_COMMON.md §10`). SLO нет.

## 13. Definition of Done

§10 полностью с evidence (команды §9 + их вывод). `profile_data` недоступна ни через CP, ни через GUI (доказано отсутствием op/маршрутов в diff). Значения — только в per-user runtime SQLite и `context.json` 0600.

## 14. Follow-ups (не входят)

- Write-back: `profile_data.json` в output dir задачи → валидация исполнителем (форма+лимит) → upsert после завершения (нужен протокол частичных/конфликтных записей).
- Экспозиция в CP `/api/v1` отдельной задачей с threat model (если появится внешний потребитель).
- TTL/eviction для KV (сейчас бессрочно до DELETE/удаления профиля).

## 15. Persistent Goal

Довести WMM-20261013-01 до green: KV `profile_data` + 3 internal-операции + `profileData` в контексте automation-v1, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261013-01 (TASK.md) до green: profile_data KV + internal CRUD + profileData в context.json automation-v1. Evidence: команды §9 зелёные (§10 пп.1-3), grep-регресс §10 п.4, доки §7 п.5. Границы §2/§11 нерушимы (без CP/GUI/guard/envelope). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
