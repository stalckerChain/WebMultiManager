# TASK — WMM-20261207-03: Proxies check/timezone/import через CP + GUI

| Field | Value |
|---|---|
| Status | **COMPLETED 2026-12-07 — гейт №1 согласован; все шаги §7 выполнены, acceptance §9 доказан (vitest ×2 = 0 FAIL, lint 0 errors/43 warnings = baseline, оба smoke PASS, E2E §8 на стенде 12/12 GUI + API-матрица)** |
| Baseline | `fb13c1b` on main (WMM-20261207-02 COMPLETED) |
| Scope | Runtime-адаптер check/timezone/import → gateway-allowlist → CP-роуты (session+CSRF) → GUI-кнопка Check + Bulk Import модалка → тесты/доки/E2E на стенде |

## 1. Context

Проверка прокси, импорт списка и таймзона существуют только в легаси desktop-роутере
`src/api/proxies.js`, который **не смонтирован** в runtime (`src/core/app.js:9-13`
монтирует лишь `proxies-runtime.js` с пятью CRUD-операциями; это закреплено тестами
`tests/unit/proxies-runtime.test.js:139-144`, `tests/integration/api-real.test.js:471-474`).
Через web-интерфейс операции недоступны: GUI-словари уже содержат `checkSelected`/
`bulkImport`, но store-экшенов и роутов нет (`gui/src/renderer/stores/proxies.js:5-8`).

TS.md §11.1/§11.2 прямо откладывают standalone check/rotation/import до задачи с
отдельной SSRF/outbound threat model — настоящая задача и есть эта задача.
Distribution (WMM-20261013-02) уже прошёл по этому пути: outbound-check живёт на
отдельном internal-адаптере (`src/api/distribute.js` на `/api/internal/distribute`)
с инжектируемым `checkFn`-seam.

**Ключевой факт:** runtime-операций check/import/timezone не существует — их нужно
создать (runtime-side), а не только пробросить через CP.

## 2. Scope

In scope:
- **Runtime**: новый адаптер `src/api/proxy-ops.js` на `/api/internal/proxy-ops`
  (2 операции, см. §6), монтирование в `src/core/app.js`.
- **Общая логика check**: вынести `performProxyCheck` (rotate → 3с sleep → check)
  из дублей в `src/services/proxy-check.js`; `src/services/proxy-distribute.js`
  (`createDefaultCheckFn`) переиспользует его (поведение байт-в-байт прежнее).
- **Gateway**: 2 op в `RUNTIME_PROFILE_OPS`, allowlist путей/методов, per-op
  таймауты и body-limit (см. §6).
- **CP**: `POST /api/v1/proxies/:proxyId/check`, `POST /api/v1/proxies/import` —
  session+CSRF, строгий zod, allowlist-сериализаторы, audit (см. §6-7).
- **GUI**: store-экшены `check`/`importProxies`; кнопка Check в колонке actions
  `Proxies.vue`; Bulk Import модалка (по образцу `BatchImportModal.vue`);
  i18n ru/en/zh; per-request axios-таймаут 60с для check.
- **Тесты**: новый unit-адаптера, gateway-allowlist unit, расширение
  `control-plane-proxy-api.test.js`, GUI-store тест, инверсия пиннингов
  `gui-fixed-table-layout.test.js`, обновление оп-списка в
  `control-plane-profiles.test.js:567`.
- **Доки**: `docs/API.md` (новые эндпоинты + threat model), `TS.md` §11.1
  (статус), `CHANGELOG.md` Unreleased, `ToDo.md`.

Out of scope:
- **Export прокси** — нигде не существует; отдельная задача (формат и вопрос
  credentials в выгрузке — отдельный security-вопрос).
- **Задание `proxy_rotation_url` через CP** — строгая zod-схема по-прежнему
  отклоняет поле; check уважает уже заполненное поле (защитный код), настройка
  rotation URL — отдельная задача со своим threat model.
- **«Check Selected» / row-selection** — bulk-чек уже покрыт distribute preview
  (фоновая операция с прогресс-модалкой).
- **Отдельный `GET /:proxyId/timezone`** — таймзона возвращается в ответе check;
  отдельный оп не добавляется.
- Прод-пути provisioner/Docker/reconcile, версия `package.json`, миграции БД.

## 3. Текущее состояние (подтверждено кодом)

- `src/proxy/index.js`: `checkProxy` (10с, http→socks5 fallback → до 20с для
  http), `rotateProxy` (SSRF-guard: `isPrivateAddress`, ≤5 редиректов, 10МБ,
  10с, только http/https), `getTimezoneByIp` (5с, ip-api.com), `parseProxyList`.
- `src/services/proxy-distribute.js:34-58`: production-эквивалент
  performProxyCheck + персист без timezone; `createDefaultCheckFn` не экспортируется.
- `src/control-plane/runtime-gateway.js`: `RUNTIME_PROFILE_OPS` (line 44),
  `isAllowedRuntimePath`/`isAllowedRuntimeMethod` (201/225), `requestRuntime`
  (528, дефолтный таймаут `RUNTIME_PROFILE_TIMEOUT_MS=5000`, body-limit
  64КБ / batch 1МБ), per-op таймауты уже применяются (`browserStart` 45с —
  прецедент, routes.js:1239).
- `src/control-plane/routes.js`: профильные прокси-роуты (797-951),
  `sendProxyError` (818), `checkProxyBodyLimit` (859), `rejectProxyQuery` (863),
  `profileRequest = options.runtimeRequest || withLoopback(requestRuntime)` (155).
- `src/control-plane/proxy-validation.js`: `proxyWriteSchema`/`proxyUpdateSchema`
  строгие (`.strict()`), `parseProxyIdOrThrow`, `parseOrThrow`; import-схемы нет.
- `src/control-plane/proxy-serializers.js`: `serializeProxyRecord/List`
  (credentials — owner-only, для list/detail).
- `gui/src/renderer/stores/proxies.js`: CRUD + distribute-экшены; check/import нет.
- `gui/src/renderer/views/Proxies.vue`: таблица, actions Edit/Delete,
  distribute-меню; row-selection отсутствует (осознанно, WMM-20261013-02).
- `tests/unit/gui-fixed-table-layout.test.js:84-96`: пиннинг «в proxies нет
  `row-selection`/`bulkImport`/`handleCheck`» — **будет инвертирован** (см. план).
- Лимиты CP: `express.json({ limit: '1mb' })` (scripts/webmm-control-plane.js:175),
  `checkProxyBodyLimit` ≤64КБ — для import нужен отдельный лимит (текст до 100КБ).
- GUI axios: `timeout: 30000` (client.js) — меньше бюджета check 45с →
  обязателен per-request таймаут.

## 4. Согласованное решение (гейт №1)

Вариант B: **отдельный internal-адаптер** `/api/internal/proxy-ops`, а не
расширение `proxies-runtime.js`. Три security-теста «check/import недоступны на
`/api/proxies`» остаются зелёными без правок; операция следует прецеденту
distribute. GUI — Check в строке + Bulk Import, без row-selection. Rotation URL
и export — out of scope.

## 5. Функциональные требования

1. Check одного прокси: rotate (если `proxy_rotation_url` заполнен) → 3с sleep →
   check → персист `last_ip`/`is_active`/`type` (при `detectedType`) → timezone →
   персист `location`. Ответ `{ok, ip, timezone, error}`; `ok:false` — это 200,
   не ошибка.
2. Ошибка ротации (в т.ч. SSRF-guard: приватный адрес) → 502, а не 503 и не 200.
3. Нерабочий прокси → `200 {ok:false, error}` (не 503).
4. Import: текст до 100000 символов, построчный парс (`parseProxyList`),
   дедуп по `host:port` (нормализация host), ответ `{count, duplicate_count}` —
   **без массивов записей** (никакого echo credentials); битая строка → 400.
5. GUI: кнопка Check в строке (loading, message с ip/timezone или ошибкой),
   Bulk Import модалка (textarea → result → `fetchAll`), i18n без raw-строк.
6. Каждый check/import — audit-событие (TS.md §21.5) без secret payload.

## 6. API/DB/security contracts

**Runtime** (`/api/internal/proxy-ops`, Bearer через общий authMiddleware,
`rejectQuery`, body-bound, owner-скоуп как в proxies-runtime):
- `POST /api/internal/proxy-ops/:proxyId/check` — без тела; 200
  `{ok:boolean, ip:string|null, timezone:string|null, error:string|null}`;
  404 `PROXY_NOT_FOUND`; 400 `INVALID_PROXY_INPUT` (неканонический id);
  502 `PROXY_ROTATION_FAILED`; query → 400.
- `POST /api/internal/proxy-ops/import` — `{text}`; 201
  `{count:int, duplicate_count:int}`; 400 `INVALID_PROXY_INPUT` (битый парс /
  превышен лимит / неизвестные ключи); query → 400.

**Gateway** (`runtime-gateway.js`):
- ops: `checkProxy: POST /api/internal/proxy-ops/:proxyId/check`,
  `importProxies: POST /api/internal/proxy-ops/import`;
- `isAllowedRuntimePath`: литеральный `/api/internal/proxy-ops/import` +
  `/api/internal/proxy-ops/<canonical positive int>/check` (canonical-проверка
  та же, что для `/api/proxies/:proxyId`);
- `isAllowedRuntimeMethod`: POST для обоих;
- таймауты: `RUNTIME_PROXY_CHECK_TIMEOUT_MS=45000` (10 rotate + 3 sleep +
  20 check-fallback + 5 timezone + запас), `RUNTIME_PROXY_IMPORT_TIMEOUT_MS=15000`;
  выбираются per-op по прецеденту `cookieTimeoutForOp`/`browserStart`;
- body: `RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES=128*1024` (текст 100КБ + обёртка)
  отдельно от `RUNTIME_PROFILE_MAX_BODY_BYTES`.

**CP** (`/api/v1`, только runtime session-пользователя, registry `running`):
- `POST /api/v1/proxies/:proxyId/check` — `requireSession, requireCsrf`,
  `rejectProxyQuery`, `parseProxyIdOrThrow`, без тела; сериализатор
  `serializeProxyCheckResult` — allowlist ровно `{ok, ip, timezone, error}`
  (типизированные проверки: `ok` — boolean, строки ≤200/≤64 символов, иначе
  malformed → 503); audit `proxy_check`.
- `POST /api/v1/proxies/import` — session+CSRF, zod-схема
  `proxyImportSchema = z.object({ text: z.string().min(1).max(100000) }).strict()`,
  отдельный body-limit 128КБ; сериализатор `serializeProxyImportResult`
  — `{count, duplicate_count}` (оба non-negative int); audit `proxy_import`.
- `sendProxyError`: добавить ветку upstream 502 → `502 PROXY_CHECK_FAILED`
  (rotation/transport), upstream 400 → существующий `400 INVALID_PROXY_INPUT`;
  404 → существующий `PROXY_NOT_FOUND`; прочее → 503 как сейчас.
- **Ответы не содержат**: `username`, `password`, `last_ip`, `location` raw,
  `proxy_rotation_url`, `created_at/updated_at` (кроме owner-CRUD DTO).

**DB**: изменений схемы нет (`last_ip`, `last_checked_at`, `is_active`,
`location` уже есть, schema.js:140-153). Миграция/rollback: не требуются.

**Threat model (SSRF/outbound)** — фиксируется в `docs/API.md`:
- исходящая цель check — только сохранённый `host:port` прокси (та же
  reachability, что уже используется browser start) + фиксированный
  `api.ipify.org`; пользователь не выбирает URL/порт назначения;
- rotation: только http/https, `isPrivateAddress` → отказ, ≤5 редиректов,
  10МБ ответ, 10с; поле недоступно на запись через CP (out of scope);
- timezone: фиксированный `ip-api.com`, `ip` валидируется как IP-литерал перед
  подстановкой (защита от «злого» proxy, вернувшего мусор);
- import: без сетевых вызовов, строгий парсинг, bounded input;
- ошибки coarse (без credentials/URL/stack), все ответы bounds+таймауты;
  runtime rate-limit (500/min) покрывает серийные check.

## 7. Пошаговый план (файлы)

1. `src/services/proxy-check.js` (новый): `performProxyCheck(proxy)` +
   `persistProxyCheckResult(proxy, result, queries, db)` (с timezone);
   `src/services/proxy-distribute.js` — `createDefaultCheckFn` вызывает
   `performProxyCheck` (персист остаётся distribute-свой, без timezone).
2. `src/api/proxy-ops.js` (новый): 2 роута по контракту §6; паттерн
   `proxies-runtime.js` (rejectQuery, body-bound, canonical id, owner-скоуп,
   стабильные коды). `src/core/app.js`: `app.use('/api/internal/proxy-ops', …)`
   рядом с distribute (line 106).
3. `src/control-plane/runtime-gateway.js`: ops, allowlist, таймауты, import
   body-limit (константы экспортировать для тестов).
4. `src/control-plane/proxy-validation.js`: `proxyImportSchema` (+ экспорт).
   `src/control-plane/proxy-serializers.js`: 2 сериализатора (+ экспорт).
   `src/control-plane/routes.js`: 2 роута после `DELETE /proxies/:proxyId`
   (line 951), ветка 502 в `sendProxyError`, `checkProxyBodyLimit` → отдельная
   проверка 128КБ для import.
5. GUI: `stores/proxies.js` — `check(id)` (`POST /api/v1/proxies/${id}/check`,
   `{ timeout: 60000 }`) и `importProxies(text)`; `views/Proxies.vue` — кнопка
   Check в actions (ширина колонки 180→240), кнопка Bulk Import в шапке рядом
   с Distribute; новый `components/ProxyBulkImportModal.vue` по образцу
   `BatchImportModal.vue` (textarea, `importResult` с count/duplicates, ошибка →
   alert, успех → `fetchAll`); i18n `proxies.*` в `ru/en/zh.json` (ключи:
   `check`, `checkOk` ({{ip}}, {{timezone}}), `checkFailed`, `checkRotationFailed`,
   `importTitle`, `importHint`, `importButton`, `importResult` ({{count}},
   {{duplicates}}), `importError`); существующие `bulkImport` — подпись кнопки.
6. Тесты:
   - новый `tests/unit/proxy-ops-adapter.test.js`: check ok/false/rotation-502
     (стабы сети через `vi.mock` `src/proxy/index.js`), timezone-персист, import
     (парс/дедуп/битая строка/лимит/query/чужой id 404), отсутствие credentials
     в ответах;
   - новый `tests/unit/control-plane-proxy-ops-gateway.test.js`: allowlist
     путей/методов (позитив + traversal/неканонический id/чужой метод →
     `forbidden target`), per-op таймауты и import body-limit, `unknown op`;
   - `tests/integration/control-plane-proxy-api.test.js`: CSRF-отказ до runtime
     contact, валидация (битой id, query, неизвестные ключи, text>100000),
     сериализация (нет username/password/last_ip), маппинг upstream
     404/400/502/timeout, audit-вызовы;
   - `tests/integration/control-plane-profiles.test.js:567`: оп-список
     дополнить `checkProxy`, `importProxies`;
   - `tests/unit/gui-proxies-store.test.js`: экшены check/importProxies
     (endpoint, method, timeout);
   - `tests/unit/gui-fixed-table-layout.test.js:93-95`: инвертировать
     `not.toMatch(/bulkImport|importBulk|handleCheck/)` → позитивные пиннинги
     (`handleCheck`, `ProxyBulkImportModal`); `row-selection` остаётся запрещённым.
7. Доки: `docs/API.md` — раздел «User proxy catalogue»: 2 новых эндпоинта,
   заменить фразу «проверка/ротация/импорт/экспорт намеренно отсутствуют»
   (line ~310-312) на фактический контракт + threat model, явно указав, что
   export и задание rotation URL отсутствуют; `TS.md` §11.1/§11.2 — check/import
   реализованы через CP-slice, standalone rotation URL и export остаются future;
   `CHANGELOG.md` Unreleased; `ToDo.md`.

## 8. Проверки (точные команды)

```bash
npx vitest run                # дважды, 0 FAIL
npm run lint                  # 0 errors, warnings = baseline (43)
bash scripts/scheduler-runtime-loop-smoke.sh
bash scripts/scheduler-v1-handoff-smoke.sh
node scripts/webmm-stand.js   # перезапуск стенда перед E2E
```

E2E на стенде (CP :3101, креды в `.stand/credentials.txt`):
1. login → 200;
2. `POST /api/v1/proxies` (мёртвый host) → 201; `POST .../:id/check` →
   **200 `{ok:false, error, timezone:null}`** (не 503/404); отсутствие
   `username`/`password`/`last_ip` в ответе (для созданного с кредами —
   проверить, что пароль не эхоится);
3. `POST /api/v1/proxies/import` со списком из 2 строк + дубликат →
   **201 `{count, duplicate_count}`**; повтор → `count:0`;
4. rotation-ветка: в БД стенда напрямую проставить `proxy_rotation_url =
   'http://127.0.0.1:1/rotate'` → check → **502 PROXY_CHECK_FAILED**
   (SSRF-guard), значение не попадает в ответ/логи;
5. негатив: без CSRF → 403; `?x=1` → 400; `text` 100001 симв. → 400;
6. GUI: `http://127.0.0.1:5173/` → страница прокси 200, кнопка Check даёт
   message, Bulk Import импортирует и обновляет таблицу.

## 9. Acceptance criteria

1. Оба новых runtime-роута работают только с Bearer; legacy `/api/proxies/:id/check`
   и пр. на `/api/proxies` по-прежнему 404 (старые тесты не ослаблены).
2. CP-ответы check/import не содержат credentials, `last_ip`, `location`,
   rotation URL — подтверждено тестами сериализации.
3. Check мёртвого прокси → 200 `ok:false`; ошибка ротации → 502
   `PROXY_CHECK_FAILED`; битый import → 400; всё без сетевых вызовов в тестах.
4. `npx vitest run` — 0 FAIL дважды; `npm run lint` — 0 errors, warnings=43;
   оба smoke PASS.
5. E2E-сценарий §8 пройден, GUI проверен на стенде.
6. `docs/API.md`, `TS.md`, `CHANGELOG.md`, `ToDo.md` обновлены и не
   противоречат коду.

## 10. Риски и ограничения

- **Длительность check** (до ~45с) превышает дефолтный axios 30с — обходится
  per-request таймаутом 60с (шаг 5); серверный бюджет — 45с.
- **Внешние ipify/ip-api** могут быть недоступны из среды — check корректно
  вернёт `ok:false`/`timezone:null`; E2E опирается на мёртвый прокси, а не на
  внешний сервис.
- **Инверсия пиннингов** `gui-fixed-table-layout.test.js` — осознанное,
  зафиксированное изменение ревью-решения WMM-20261013-02 (row-selection
  по-прежнему запрещён).
- Import сериализуется одной строкой до 128КБ — укладывается в лимиты
  `express.json('1mb')` и gateway response 256КБ (ответ — только 2 int).
- Смена `RUNTIME_PROFILE_OPS` ломает точечный пиннинг оп-списка — правится
  в том же коммите (шаг 6).

## 11. Требования к документации

`docs/API.md` (эндпоинты + threat model), `TS.md` (§11.1/§11.2 статус),
`CHANGELOG.md` Unreleased, `ToDo.md` (export / rotation URL — будущие задачи).
Переводы: новые ключи во всех трёх локалях (ru/en/zh).

## 12. Definition of Done

- Все шаги §7 выполнены, acceptance §9 доказан собственными прогонами
  (команды §8 с зафиксированными exit codes), секретов и версиональных
  изменений в diff нет, документация синхронизирована с кодом.

---

## Persistent Goal

**Итоговое состояние:** пользователь через web-GUI может проверить один прокси
(с ротацией, если поле заполнено), увидеть ip/timezone/ошибку, и импортировать
список прокси текстом; всё через CP session+CSRF поверх литерального
gateway-allowlist на новый runtime-адаптер `/api/internal/proxy-ops`; export и
задание rotation URL отсутствуют по согласованию.

**Evidence (все обязательны):**
- `npx vitest run` → 0 FAIL, **дважды подряд**;
- `npm run lint` → 0 errors, warnings = baseline 43;
- оба smoke → PASS;
- E2E §8 на живом стенде (включая 502-ветку rotation и GUI-сценарий) —
  с записанными ответами/кодами;
- diff задачи прочитан: credentials/last_ip не утекают, старые 404-тесты
  `/api/proxies` не ослаблены, `package.json`/миграции не тронуты;
- `docs/API.md`, `TS.md`, `CHANGELOG.md`, `ToDo.md` обновлены.

**Инварианты и границы:** runtime-legacy `/api/proxies` не монтируется; row-selection
в Proxies.vue не добавляется; `proxy_rotation_url` остаётся отклоняемым полем CP-схемы;
export не реализуется; production-пути и loopback-переключатель не меняются
(`WEBMM_DEV_RUNTIME_URL` не задаётся вне стенда).

**Цикл продолжения:** после любого частичного результата, падения теста или
промежуточного исследования выбрать следующий однозначный шаг из §7 и выполнить
его; не завершать работу статус-отчётом при наличии доступного шага. Падения
существующих тестов, не связанные с изменениями задачи, расследовать до конца
(pre-existing ≠ повод остановиться): либо доказать независимость от baseline
`fb13c1b`, либо чинить, если они в затрагиваемых файлах.

**Допустимые причины остановки (исчерпывающие):** внешний доступ/secret,
требующее решения владельца расширение scope, недоступная среда (стенд/зависимости
не восстанавливаются) или доказанный blocker с точным evidence и указанием
следующего безопасного действия.
