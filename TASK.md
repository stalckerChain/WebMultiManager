# TASK — WMM-20261212-01: Runs history: list API (runtime → gateway → CP) + GUI History + фиксы failure/retriedFrom

| Field | Value |
|---|---|
| Status | **DRAFT — записан архитектором 2026-12-12, гейт №1 согласован; передаётся пользователю, реализацию ведёт девелопер** |
| Baseline | `3d1cb13` on main (WMM-20261207-03 COMPLETED) |
| Scope | Runtime list-роут + DB-запросы → gateway op/allowlist → CP `GET /api/v1/runs` → фиксы багов A/B в CP-сериализаторе → GUI-секция History на Projects → тесты/доки/E2E |

## 1. Context

TS.md ставит list/runs-history как обязательные требования MVP:
- **§18.2**: `/runs` — «create, **list**, start, cancel, retry» — list отсутствует;
- **§4.1**: «**history и logs**» в MVP — logs есть (`GET /api/v1/runs/:runId/log`), history нет;
- **§25.7**: «Runs list/details; … **history и pagination**» — details есть, history/pagination нет.

Фактическое состояние: list нигде не существует — в gateway нет op
(`RUNTIME_AUTOMATION_OPS`, `src/control-plane/runtime-gateway.js:147-154`),
в runtime нет list-роута (только `/runs`, `/runs/active`, `/runs/:id`,
`src/api/automation-runtime.js`), в CP только `GET /runs/:runId`
(`src/control-plane/routes.js:1867`) — `GET /api/v1/runs` вообще не
зарегистрирован (запрос `/api/v1/runs/active` попадает в `:runId` и даёт
`INVALID_RUN_INPUT`). GUI-страница Projects (`gui/src/renderer/views/Projects.vue`,
106 строк) показывает только текущий активный ран с 2-секундным polling —
прошлые раны недоступны.

Попутно при подготовке задачи подтверждены **два ранее не замеченных бага**
в той же runs-цепочке (оба — в CP-сериализаторе, который придётся трогать
для list; оба включены в задачу по решению пользователя на гейте №1):

- **Баг A (чтение failure):** runtime `safeRunDto`
  (`src/api/automation-runtime.js:76`) возвращает `failure` **объектом**
  `{code, message}`; CP `safeRunDto` (`src/control-plane/routes.js:1629`)
  делает `String(body.failure)` → `"[object Object]"` → нет в
  `PUBLIC_RUN_FAILURES` (routes.js:1596) → **любой неуспешный ран через CP
  всегда получает `EXECUTION_FAILED`**, реальный код (`TIMED_OUT`,
  `PROCESS_FAILED` …) теряется. Эмпирически подтверждено прогоном точной
  копии проверки: `"[object Object]" → EXECUTION_FAILED`. Введено вместе с
  объектной формой в `baad195` (WMM-20260930-04); CP-тест использует
  строковый `failure: 'ENOENT'` и форму не ловит.
- **Баг B (создание рана всегда 503):** runtime `dto()`
  (`src/api/automation-runtime.js:95-111`) у обычного рана возвращает
  `retriedFrom: null`; CP-проверка (`routes.js:1612`)
  `body.retriedFrom !== undefined && typeof body.retriedFrom !== 'string'`
  отклоняет `null` → `safeRunDto` возвращает `null` → `POST /api/v1/runs`
  (`routes.js:1812`) всегда отвечает **503 `RUNTIME_UNAVAILABLE`**.
  Подтверждено: (1) `dto()` реально возвращает `retriedFrom: null`
  (запуск функции), (2) точная копия CP-проверки → reject, (3)
  интеграционный тест с реальной формой DTO через настоящий роутер → 503,
  при этом штатный тест репозитория проходит, потому что стаб `runBody()`
  не содержит `retriedFrom` вовсе. Введено коммитом `7d22b51`
  (WMM-20261015-01, 15.10.2026); док-smoke `scripts/automation-v1-docker-smoke.sh`
  (делает `POST /api/v1/runs`) с тех пор не запускался. Ручной запуск рана
  через GUI/CP сломан с 15.10.

Баг B дополнительно блокирует естественный E2E-сценарий истории
(«запустил → увидел в истории»), поэтому оба фикса идут в этой задаче.

## 2. Scope

In scope:
- **DB**: `listRuns(limit, offset)` + `countRuns()` в `src/db/automation-v1.js`
  (allowlist-колонки без `manifest_snapshot`).
- **Runtime**: `GET /api/automation-runtime/runs/list/:limit/:offset` +
  summary-сериализатор без `tasks` в `src/api/automation-runtime.js`.
- **Gateway**: op `listRuns` в `RUNTIME_AUTOMATION_OPS`, allowlist путей/методов,
  строгая integer-подстановка `limit`/`offset` в `requestRuntime`.
- **CP**: `GET /api/v1/runs?limit=&offset=` (session, строгая query-валидация,
  `{runs, total}`) + новый `safeRunSummaryDto` + **фикс A** (нормализация
  `failure`: строка ИЛИ объект) + **фикс B** (`retriedFrom: null` принимается)
  в `src/control-plane/routes.js`.
- **GUI**: store-экшен `fetchRunsHistory` + секция **History** на странице
  Projects (серверная пагинация limit/offset + total), i18n ru/en/zh.
- **Тесты**: runtime-роут (HTTP), gateway allowlist/substitution, CP-интеграция
  (list + regression A/B), GUI-store + i18n-ключи.
- **Доки**: `docs/API.md` (+ `.en`/`.zh`), `TS.md` (§18.2/§4.1/§25.7),
  `CHANGELOG.md` Unreleased, `ToDo.md`.

Out of scope (согласовано на гейте №1):
- фильтры по статусу/проекту, сортировка, поиск;
- экспорт истории;
- task-счётчики в строке списка (N+1-риск; строки — только run-level);
- отдельный роут/страница `/runs` (история живёт на Projects);
- WS-events / push-обновления истории (только polling/refresh);
- правка TS.md §25.5;
- production/Docker-пути, provisioner, миграции/индексы БД, версия `package.json`;
- `WEBMM_DEV_RUNTIME_URL` не задаётся вне стенда.

## 3. Текущее состояние (подтверждено кодом)

- **Runtime** (`src/api/automation-runtime.js`): `createAutomationRuntimeRouter`
  (127); `GET /runs/active` (~205), `GET /runs/:id` (217, `safeRunDto`),
  `POST /runs` (164, `dto()`), `rejectQuery` (112); `safeRunDto` (76) —
  `failure` объектом, **без** `retriedFrom`; `dto()` (95) — `failure` строкой,
  `retriedFrom: run.retried_from_run_id || null`; runtime
  `PUBLIC_RUN_FAILURES` (~31-40) — набор шире/иначе CP-набора
  (`routes.js:1596`); статусы ранов всегда публичные — schema CHECK
  `src/db/schema.js:60` (`waiting_lease`/`starting_browser` бывают только у
  **тасков**, schema.js:72), бакетинга статусов для list не нужно.
- **Gateway** (`src/control-plane/runtime-gateway.js`): `RUNTIME_AUTOMATION_OPS`
  (147-154, 6 ops); `isAllowedRuntimePath` (221, runs-ветка 222-224 —
  только литералы `/runs`, `/runs/active` и UUID-детали);
  `isAllowedRuntimeMethod` (250, runs-ветки 256-261);
  `requestRuntime` (556) — подстановка `:runId` (607-610) с regex-валидацией
  **до** `isAllowedRuntimePath`; `requestAutomationRuntime` (735) спредит
  options в `requestRuntime` (45с / 256КБ дефолты).
- **CP** (`src/control-plane/routes.js`): `automationRequest` (167);
  `PUBLIC_RUN_FAILURES` (1596); `safeRunDto` (1603-1640) — ключи-allowlist
  (1605), **баг B** на 1612, **баг A** на 1629, `retriedFrom` в ответе
  «только при truthy» (1637); `rejectRunQuery` (1642); `runContext` (1697);
  `POST /runs` (1737, `safeRunDto(upstream.body)` в 1812 → при `null` бросает
  `RUNTIME_UNAVAILABLE`); `proxyRun` (1836); `GET /runs/:runId` (1867).
  Спискового `GET /runs` нет; прецедент строгой query-валидации —
  `/operator/users` (2281+, но там bounds нет — наш вариант строже).
- **DB** (`src/db/automation-v1.js`): `listRecentRuns(limit)` (144) —
  `ORDER BY created_at DESC LIMIT ?` **без offset**, allowlist-колонки без
  `manifest_snapshot` (комментарий 140-143); `getRun`; `assertRunState` (25).
  Схема: `automation_runs_v1` (`schema.js:54-68`), индекс только по `status`
  (84) — индекса по `created_at` нет.
- **GUI**: `stores/catalogue.js` — `fetchPublic` (17), `startRun` (57),
  `refreshRun` (63), `getRunLog`; состояния `runs` (детали активного рана).
  Пагинационный прецедент — `views/Proxies.vue`: `createPageSizeStore`
  (116), `pagination` computed (119-125), `handleTableChange` (126),
  `pageSizeOptions ['10','20','50','100']`; экшен-прецедент
  `{limit, offset} → {users, total}` — `stores/admin-users.js:17` (`fetchUsers`).
- **Тесты**: `tests/integration/control-plane-automation-v1.test.js` —
  `buildApp` (81) со стабом `automationRequest`, `gatedAutomation` для
  `countActiveRuns` (86), стаб `runBody()` **без** `retriedFrom` (почему баг B
  не пойман), retry-тест (735); `tests/unit/scheduler-runtime-api.test.js` —
  единственный HTTP-тест `createAutomationRuntimeRouter` (48) с реальной БД и
  `GET /runs/active` (179); `tests/unit/control-plane-proxy-ops-gateway.test.js`
  (29) — образец теста `isAllowedRuntimePath`; `tests/unit/gui-schedules-store.test.js`
  — образец store-контракта + проверки i18n-ключей ru/en/zh;
  `tests/unit/gui-fixed-table-layout.test.js` пиннит Profiles/Proxies/Layout —
  **Projects не трогает** (инверсия пиннингов не нужна). Ни один тест не
  пиннит `RUNTIME_AUTOMATION_OPS` и runs-ветки allowlist — добавление op
  безопасно.
- **Стенд**: CP :3101, GUI :5173, runtime :3000; у runtime стенда **не задан
  `WEBMM_AUTOMATION_PYTHON`** (`_python()`, executor:76-81, →
  `EXECUTOR_UNAVAILABLE`) — это среда стенда, не баг продукта; для E2E
  переменная задаётся при перезапуске стенда (§9).

## 4. Согласованное решение (гейт №1)

1. **Path-encoded пагинация через gateway**: runtime-путь
   `/api/automation-runtime/runs/list/:limit/:offset`. Инвариант «gateway без
   query» (задокументирован в `docs/API.md:357`) сохраняется; CP-сторона
   использует обычный query `?limit=&offset=` — это публичный HTTP, а не
   gateway-канал.
2. **History — секция на странице Projects**, не отдельный экран/роут.
3. **Оба фикса (A и B) — внутрь этой задачи** (решение пользователя):
   оба в том же CP-коде, что придётся трогать для list; A нужен самой
   истории (иначе все строки — всегда `EXECUTION_FAILED`), B нужен для
   E2E-сценария «запуск → история» и есть критичный регресс ручного запуска.

Альтернативы, отклонённые: отдельный internal-адаптер для list (нужен не
он — runs-адаптер уже существует, чужие security-тесты не задеты); отдельный
роут `/runs` (согласовано — out of scope); клиентская пагинация как у
Proxies (история растёт неограниченно, нужен серверный `total` и LIMIT/OFFSET).

## 5. Функциональные требования

1. **Runtime list**: `GET /api/automation-runtime/runs/list/:limit/:offset`
   (Bearer, без query) → `200 {runs: RunSummary[], total: int}`. `limit` 1..100,
   `offset` 0..999999, оба — канонические unsigned integer (без ведущих нулей);
   иначе `400 INVALID_RUN_INPUT`. Порядок — `created_at DESC` (tie-break
   `id DESC`); `total` — полный `COUNT(*)`. В item **нет** `tasks` и
   `manifest_snapshot`.
2. **CP list**: `GET /api/v1/runs?limit=&offset=` (session, без CSRF) →
   `200 {runs, total}`. Допустимы **ровно** эти два ключа: `limit` integer
   1..100 (default 20), `offset` integer 0..999999 (default 0); любой лишний
   ключ, дробное/отрицательное/не-числовое значение → `400 INVALID_RUN_INPUT`.
   Проксируется на runtime владельца (та же target-модель, что у detail).
   Read-only — audit-событие не пишется (по прецеденту `GET /runs/:runId`).
3. **Фикс A**: CP-сериализатор принимает `failure` как строку (прежнее
   поведение) **и** как объект `{code: string, …}`; кандидат-код идёт через
   CP `PUBLIC_RUN_FAILURES`, иначе `EXECUTION_FAILED`, message — фиксированный
   `'Automation task failed'`. Невалидная форма (не строка и не объект со
   строковым `code`) → ключ `failure` отсутствует. Применяется и к detail, и
   к list (общий хелпер). Наборы `PUBLIC_RUN_FAILURES` CP и runtime остаются
   разными — нормализация использует CP-набор (как сейчас).
4. **Фикс B**: `retriedFrom: null` из runtime-`dto()` **не** отклоняется;
   в ответе CP ключ `retriedFrom` появляется только у retry-ранов (прежняя
   семантика «только при non-null provenance»). `POST /api/v1/runs` и
   `retryRun` отвечают `201` с валидным DTO.
5. **GUI History**: на странице Projects — секция History: таблица
   (runId, project, status, createdAt, failure-code), серверная пагинация
   (`current`, `pageSize`, `total` из ответа), смена страницы → новый запрос
   с новым offset; pageSize хранится через `createPageSizeStore`
   (`multimanager.projects.pageSize`), options `['10','20','50','100']`,
   default 20. История грузится при загрузке страницы, при смене страницы и
   после завершения (terminal) активного рана; есть кнопка Refresh. Секция
   не ломает существующий блок активного рана и polling.
6. **Нефункциональные**: ответы без `manifest_snapshot`/`tasks`/CDP/путей;
   bounds на обоих сторонах; дефолтные таймауты/лимиты gateway без новых
   констант (ответ ≤256КБ, 100 × ~300Б ≈ 30КБ); i18n без raw-строк.

## 6. API/DB/security contracts

**Runtime** (`/api/automation-runtime`, Bearer, `rejectQuery`):
- `GET /runs/list/:limit/:offset` → `200 {runs: [RunSummary], total}`.
  `RunSummary` = поля `safeRunDto` без `tasks`:
  `{runId, projectId, profileId, maxParallel, status, createdAt, startedAt,
  completedAt, failure?: {code, message}, retriedFrom?: uuid}`; `failure` —
  объект (runtime-нормализация через runtime `PUBLIC_RUN_FAILURES`);
  `retriedFrom` — только при non-null.
- path-параметры: `^\d{1,4}$` / `^\d{1,6}$` + canonical (без ведущих нулей) +
  bounds, иначе `400 INVALID_RUN_INPUT`; query → 400 (существующий
  `rejectQuery`).

**Gateway** (`src/control-plane/runtime-gateway.js`):
- op: `listRuns: { method: 'GET', path: '/api/automation-runtime/runs/list/:limit/:offset' }`;
- `requestRuntime`: новые параметры `limit`/`offset` — валидация
  `Number.isInteger` + bounds до подстановки, подстановка `String(n)`
  (по образцу `:runId`, 607-610); при op без `:limit` переданные
  `limit`/`offset` → reject `unexpected …` (по образцу `runId !== undefined`);
- `isAllowedRuntimePath`: дополнительно
  `^\/api\/automation-runtime\/runs\/list\/(\d{1,4})\/(\d{1,6})$` (canonical
  гарантирован подстановкой из валидированных чисел);
- `isAllowedRuntimeMethod`: GET для нового пути;
- таймаут/`responseLimit` — дефолты `requestAutomationRuntime` (45с/256КБ),
  новых констант нет.

**CP** (`/api/v1`, `requireSession`, без CSRF, GET):
- `GET /runs?limit=&offset=` → `200 {runs: [RunSummaryCP], total}`; строгая
  query-валидация (ровно 2 ключа, integer-bounds, default 20/0) → иначе
  `400 INVALID_RUN_INPUT`; upstream-ошибки — существующая маппинг-логика
  `sendRunError` (`RUNTIME_UNAVAILABLE` 503 и т.д.);
- новый `safeRunSummaryDto(body)`: allowlist ключей
  `{runId, projectId, profileId, maxParallel, status, createdAt, startedAt,
  completedAt, failure, retriedFrom}` (**без** `tasks`), та же валидация
  id/projectId/profileId/status/uuid/bounds, что в `safeRunDto`; общие
  хелперы нормализации `failure` и `retriedFrom` (фиксы A/B) используются
  обоими сериализаторами, чтобы формы не расходились;
- форма ответа `{runs, total}` не конфликтует с существующими
  `{runId, …}`/`{active}` — это первый серверный `total` в GUI (у Proxies
  пагинация клиентская).

**DB** (`src/db/automation-v1.js`):
- `listRuns(limit, offset)`: `SELECT id, project_id, profile_id, max_parallel,
  status, error_code, created_at, started_at, completed_at,
  retried_from_run_id FROM automation_runs_v1 ORDER BY created_at DESC, id DESC
  LIMIT ? OFFSET ?` — clamp limit как в `listRecentRuns` (Math.max/min);
- `countRuns()`: `SELECT COUNT(*) AS c …`;
- `manifest_snapshot` не выбирается (та же защитная логика, что в
  `listRecentRuns`, комментарий 140-143).

**Security**: единственный путь к данным — session-пользователь на своём
runtime (та же owner-модель, что у detail-роутов); allowlist-сериализаторы
без path/CDP/token; path-encoded параметры не дают инъекции в upstream-путь
(валидация до подстановки + allowlist после); никаких новых outbound-вызовов.

**Миграция/rollback**: изменений схемы нет (колонки уже есть, индекс не
добавляется — см. §8/§11); rollback = revert одного коммита; данные не
затрагиваются.

## 7. Пошаговый план (файлы)

1. **DB**: `src/db/automation-v1.js` — `listRuns(limit, offset)` +
   `countRuns()` по контракту §6 (allowlist-колонки, clamp по образцу
   `listRecentRuns`).
2. **Runtime**: `src/api/automation-runtime.js` — `runSummaryDto(run)`
   (на базе `safeRunDto`, без `tasks`, failure-объект как в `safeRunDto`) +
   роут `GET /runs/list/:limit/:offset` после `GET /runs/active`:
   regex/canonical/bounds → `400 INVALID_RUN_INPUT`, иначе
   `{runs, total}`.
3. **Gateway**: `src/control-plane/runtime-gateway.js` — op `listRuns`,
   `requestRuntime` (параметры `limit`/`offset`, валидация + подстановка +
   reject «unexpected»), `isAllowedRuntimePath`, `isAllowedRuntimeMethod`.
4. **CP-фиксы + list**: `src/control-plane/routes.js` —
   - хелпер `normalizeRunFailure(value)` (фикс A) и правка проверки
     `retriedFrom` (фикс B: пропускать `null`) — применить в `safeRunDto`;
   - `safeRunSummaryDto` (та же нормализация);
   - `GET /runs`-роут (после `POST /runs`, до `proxyRun`): строгая
     query-валидация (`rejectRunListQuery` по образцу `rejectRunQuery`),
     `automationRequest({ ...ctx.target, op: 'listRuns', limit, offset })`,
     ответ `{runs, total}`.
5. **Тесты backend**:
   - `tests/unit/scheduler-runtime-api.test.js` — HTTP-кейсы list-роута
     (вставить N ранов напрямую через db-слой): 200 `{runs,total}`, порядок
     DESC, нет `tasks`/`manifest_snapshot`, limit/offset bounds и canonical
     (напр. `01`, `0`, `101`, `1000000`) → 400, query → 400;
   - новый `tests/unit/control-plane-automation-gateway.test.js` (по образцу
     `control-plane-proxy-ops-gateway.test.js`): allowlist позитив/негатив
     (traversal, не-числовой сегмент, лишний сегмент, другой метод →
     `forbidden target`), подстановка limit/offset, `unknown op`;
   - `tests/integration/control-plane-automation-v1.test.js`:
     **regression B** — `createRun`-стаб в форме реального `dto()` с
     `retriedFrom: null` → `201` (существующий `runBody()` остаётся);
     **regression A** — `getRun`-стаб с `failure: {code:'TIMED_OUT',…}` →
     `failure.code === 'TIMED_OUT'` (не `EXECUTION_FAILED`), строковый
     `failure` → прежнее поведение, неизвестный код → `EXECUTION_FAILED`;
     list — `200 {runs,total}`, `?limit=0/101/abc/-1`, `?x=1` → `400`,
     отсутствие `tasks` в элементах;
   - `tests/unit/automation-v1.test.js` — db-кейсы `listRuns`/`countRuns`
     (колонки без `manifest_snapshot`, ORDER BY, clamp, offset).
6. **GUI**: `gui/src/renderer/stores/catalogue.js` — `history`,
   `historyTotal`, `historyLoading`, `fetchRunsHistory({limit, offset})`
   (по образцу `admin-users.js:17`); `gui/src/renderer/views/Projects.vue` —
   секция History (a-table + server-side pagination по образцу
   `Proxies.vue:116-127`, колонки §5.5, Refresh, обновление после terminal
   активного рана); `gui/src/renderer/i18n/{en,ru,zh}.json` — ключи
   `projects.history*` (заголовок, колонки, пустое состояние, failure).
7. **Тесты GUI**: новый `tests/unit/gui-catalogue-store.test.js` (по образцу
   `gui-schedules-store.test.js`): endpoint/method/params/total
   `fetchRunsHistory` + наличие всех i18n-ключей в ru/en/zh.
8. **Доки**: см. §11.
9. **E2E на стенде**: см. §9.

## 8. Migration и rollback

Миграция БД не требуется: все колонки существуют (`schema.js:54-68`),
новых таблиц/индексов нет (OFFSET-пагинация без индекса по `created_at` —
осознанно, по прецеденту `ORDER BY created_at DESC` в `listRecentRuns`;
индекс — отдельная задача при реальной нагрузке). Данные не изменяются.
Rollback: revert коммита — код мимо list-роута, прежние ответы
detail/create восстанавливаются вместе с фиксами (фикс-режим не
поддерживается отдельно, он и есть цель).

## 9. Проверки (точные команды)

```bash
npx vitest run                # дважды, 0 FAIL
npm run lint                  # 0 errors, warnings = baseline (43)
bash scripts/scheduler-runtime-loop-smoke.sh
bash scripts/scheduler-v1-handoff-smoke.sh
WEBMM_AUTOMATION_PYTHON=/usr/bin/python3 node scripts/webmm-stand.js   # перезапуск стенда перед E2E
```

E2E на стенде (CP :3101, GUI :5173, креды в `.stand/credentials.txt`):
1. login → 200;
2. `POST /api/v1/runs` (`webmm-fixture` + профиль) → **201** (не 503) с DTO
   без `retriedFrom` — живое доказательство фикса B;
3. `GET /api/v1/runs?limit=10&offset=0` → `200 {runs, total≥1}`, ран из п.2
   в списке первым, без `tasks`/`manifest_snapshot`, даты по убыванию;
4. негатив: `?limit=0`, `?limit=101`, `?limit=abc`, `?offset=-1`, `?x=1` →
   `400 INVALID_RUN_INPUT`; без query → `200`;
5. `GET /api/v1/runs/:runId` → `200`; если ран терминально `failed` —
   `failure.code` из `PUBLIC_RUN_FAILURES` и **не** всегда
   `EXECUTION_FAILED` (фикc A live; если ран завершился успешно — A доказан
   regression-тестами §7.5, зафиксировать это в отчёте);
6. GUI `http://127.0.0.1:5173/` → страница Projects: секция History видна,
   содержит созданный ран, status/дата отображаются, переключение страницы
   меняет offset (ответ содержит `total`), кнопка Refresh обновляет;
7. GUI-E2E через headless Chromium CDP :9333 (скрипт пересоздать по
  образцу прошлой задачи, `/tmp/opencode/gui-e2e.mjs`).

Примечание по среде: fixture `automation/projects/webmm-fixture/main.py`
требует `cdpEndpoint` в контексте — полный ран зависит от browser-цепочки
стенда. Если цепочка на стенде недоступна, ран корректно завершится
`failed` — это **не блокирует** E2E (п.2-4 и история работают для любого
статуса); зафиксировать фактический статус в отчёте.

## 10. Acceptance criteria

1. `GET /api/v1/runs` соответствует §6: строгая query-валидация, `{runs,
   total}`, порядок `created_at DESC`, без `tasks`/`manifest_snapshot`.
2. Runtime list-роут достижим **только** через gateway allowlist; прямые
   негативные кейсы (query, неcanonical, out-of-bounds, traversal) → 400/forbidden.
3. **Фикс B**: `POST /api/v1/runs` → `201` с реальным DTO (regression-тест с
   `retriedFrom: null`); `retryRun` не сломан.
4. **Фикс A**: объектный `failure` → реальный код, строковый → прежнее
   поведение, неизвестный → `EXECUTION_FAILED`; работает и в detail, и в list.
5. GUI: секция History на Projects с серверной пагинацией и total; i18n
   ru/en/zh без raw-строк; активный ран/polling не сломаны.
6. `npx vitest run` — 0 FAIL дважды; `npm run lint` — 0 errors,
   warnings = 43 (baseline); оба smoke PASS; E2E §9 пройден.
7. `docs/API.md`(+en/zh), `TS.md`, `CHANGELOG.md`, `ToDo.md` обновлены и не
   противоречат коду; secrets/версии/миграции в diff отсутствуют.

## 11. Риски и ограничения

- **Среда стенда**: runtime стенда без `WEBMM_AUTOMATION_PYTHON` — E2E
  требует перезапуска стенда с переменной (только стенд, не коммитится);
  browser-цепочка fixture может не подняться → ран `failed`, E2E это
  допускает (§9 примечание).
- **Смена поведения как «регресс»**: `POST /runs` 503→201 и detail
  `failure` `EXECUTION_FAILED`→реальный код — осознанные фиксы; покрыты
  regression-тестами; старых потребителей 503 не существует (это был баг).
- **Дублирование сериализаторов** `safeRunDto`/`safeRunSummaryDto` — риск
  расхождения форм; минимизируется общими хелперами нормализации (шаг 4);
  тесты фиксов гоняются против обоих.
- **OFFSET-пагинация без индекса по `created_at`** — деградация только на
  больших объёмах (до 100 строк/запрос); индекс/ключевая пагинация — вне
  scope (§8).
- **Пиннинги**: `RUNTIME_AUTOMATION_OPS`/runs-allowlist не пиннит ни один
  тест; `gui-fixed-table-layout` не покрывает Projects — инверсий нет.
- **Первый серверный total в GUI** — новый прецедент (Proxies — клиентская
  пагинация); не трогает существующие таблицы.
- Лимит ответа gateway 256КБ достаточен (100 × ~300Б); при желании —
  ужать default limit, но bounds 1..100 уже ограничивают.

## 12. Требования к документации

- `docs/API.md`: runs-секция — контракт `GET /api/v1/runs` (query, bounds,
  `{runs, total}`, порядок), примечание о нормализации `failure` (строка или
  объект) и о том, что `POST /runs`/`retry` возвращают `retriedFrom` только
  у retry; gateway-инвариант «без query» дополнен path-encoded list-путём.
- `docs/API.en.md`, `docs/API.zh.md` — синхронно с `API.md`.
- `TS.md`: §18.2 (`/runs` list — implemented), §4.1 («history и logs» —
  history закрыт этой задачей, logs существуют), §25.7 («Runs list/details;
  history и pagination» — implemented).
- `CHANGELOG.md` Unreleased: `Added` (list API runtime→gateway→CP, GUI
  History) + `Fixed` (A: `failure`-объект → реальный код; B: `retriedFrom:
  null` → 503 на `POST /api/v1/runs`).
- `ToDo.md`: проверить пункты про runs history/`GET /api/v1/runs` и
  уточнить/закрыть ссылкой на задачу.
- i18n: новые ключи во всех трёх локалях (ru/en/zh).

## 13. Definition of Done

- Все шаги §7 выполнены, acceptance §10 доказан собственными прогонами
  (команды §9 с зафиксированными exit codes), secrets/версии/миграции в diff
  нет, документация синхронизирована с кодом, оба фикса (A/B) имеют
  regression-тесты.

---

## Persistent Goal

**Итоговое состояние:** пользователь через web-GUI видит на странице
Projects секцию **History** — таблицу прошлых ранов с серверной
пагинацией (`GET /api/v1/runs?limit=&offset=` → `{runs, total}`), данные
идут через gateway op `listRuns` с path-encoded `/runs/list/:limit/:offset`
(инвариант «без query» сохранён); ручной запуск рана снова работает
(`POST /api/v1/runs` → 201, фикс B), а `failure` в detail/list несёт
реальный стабильный код, а не всегда `EXECUTION_FAILED` (фикс A).

**Evidence (все обязательны):**
- `npx vitest run` → 0 FAIL, **дважды подряд**;
- `npm run lint` → 0 errors, warnings = baseline 43;
- оба smoke → PASS;
- E2E §9 на живом стенде (201 от `POST /runs`, list-контракт, негатив
  query, GUI-секция History + GUI-E2E через CDP) — с записанными ответами/кодами;
- regression-тесты фиксов A и B присутствуют и красные без правки
  `routes.js` (можно проверить точечным revert хелпера);
- diff задачи прочитан: `manifest_snapshot`/`tasks`/CDP не утекают в list,
  пиннинги не ослаблены, `package.json`/миграции не тронуты;
- `docs/API.md`(+en/zh), `TS.md`, `CHANGELOG.md`, `ToDo.md` обновлены.

**Инварианты и границы:** gateway-канал остаётся без query (list —
path-encoded); отдельный роут `/runs` и WS-events не добавляются; фильтры/
экспорт/task-счётчики в строке не реализуются; `manifest_snapshot` не
покидает DB-слой; runtime/CP-наборы `PUBLIC_RUN_FAILURES` не смешиваются
(нормализация — по CP-набору); production/Docker-пути и
`WEBMM_DEV_RUNTIME_URL` не меняются; миграции/индексы/версии не трогаются.

**Цикл продолжения:** после любого частичного результата, падения теста или
промежуточного исследования выбрать следующий однозначный шаг из §7 и
выполнить его; не завершать работу статус-отчётом при наличии доступного
шага. Падения существующих тестов, не связанные с изменениями задачи,
расследовать до конца (pre-existing ≠ повод остановиться): либо доказать
независимость от baseline `3d1cb13`, либо чинить, если они в затрагиваемых
файлах.

**Допустимые причины остановки (исчерпывающие):** внешний доступ/secret,
требующее решения владельца расширение scope, недоступная среда
(стенд/зависимости не восстанавливаются) или доказанный blocker с точным
evidence и указанием следующего безопасного действия.
