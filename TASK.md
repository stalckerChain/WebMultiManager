# TASK — WMM-20261215-01: «Check selected» — массовый check выделенных строк прокси через CP fan-out

| Field | Value |
|---|---|
| Status | **DRAFT — подготовлен девелопером 2026-12-15 по направлению, выбранному пользователем (гейт №1: дизайн A «CP fan-out», bound ≤1000 ids); ожидает согласования пользователя перед реализацией** |
| Baseline | `847aea4` on main (WMM-20261214-01 COMPLETED) |
| Scope | CP `POST /api/v1/proxies/check-selected` поверх существующего gateway-op `checkProxy` + GUI row-selection/кнопка Check Selected + тесты/доки/E2E |

## 1. Context

`TS.md §11.1`, `ToDo.md` (п.11) и `docs/API.md` («User proxy catalogue»)
указывают **«check selected»** как последнюю открытую задачу proxy-вертикали:
«остаются задание `proxy_rotation_url` и "check selected" (отдельные задачи)».
`docs/API.md:374` прямо фиксирует текущее положение: «bulk-операции по
выделенным строкам (массовая проверка — distribute preview)» — т.е. массовой
проверки выборки строк сегодня нет, есть только distribute-preview по
режимам `used|all`.

Фактическое состояние (проверено кодом):

- **Одиночный check работает и не меняется**: `POST /api/v1/proxies/:proxyId/check`
  (`routes.js:975`) → gateway-op `checkProxy` (`runtime-gateway.js:76`,
  path `/api/internal/proxy-ops/:proxyId/check`, timeout 45с
  `RUNTIME_PROXY_CHECK_TIMEOUT_MS`) → runtime-адаптер (`src/api/proxy-ops.js:80`)
  → `performProxyCheck` (rotate при заданном `proxy_rotation_url` → 3с sleep →
  check) → персист `is_active`/`last_ip`/`type`/`location`+timezone →
  allowlist-ответ `{ok, ip, timezone, error}` через
  `serializeProxyCheckResult` (`proxy-serializers.js:64`). 200 `ok:false` —
  это успех пробы мёртвого прокси; 502 — rotation/transport.
- **Фоновый пул уже есть, но не подходит**: `createDistributeEngine`
  (`src/services/proxy-distribute.js`) — воркер-пул `proxy_check_parallel`
  (1..10, default 5), deadline-бюджет `ceil(N*10s/P)+60s`, 202/poll/stop.
  Однако: реестр операции **один на runtime** (взаимные 409 с distribute),
  source-строки выбираются только режимом `used|all` (**не по ids**),
  семантика — распределение (`working_proxy_ids`, `apply`), а не проверка.
  Расширение этого engine (вариант B) отклонено гейтом №1.
- **GUI**: в `Proxies.vue` нет row-selection (таблица `row-key="id"`,
  строки 34–36; кнопка одиночного Check в Actions, `handleCheck` строка 220);
  паттерн выделения есть в `Profiles.vue:351` (`rowSelection` +
  `selectedRowKeys`). Ключ i18n `proxies.checkSelected` **уже существует**
  во всех трёх языках (`en.json:150`, ru, zh — наследие Electron-GUI,
  в web-GUI не используется).
- **Сессия/CSRF/registry**: `profileContext` (`routes.js:584`) даёт
  409 `RUNTIME_NOT_READY` до любого upstream-контакта; отрицательные
  проверки (session/CSRF/query/валидация) должны идти до фан-аута.
- CP-тесты прокси — `tests/integration/control-plane-proxy-api.test.js`
  (там же паттерн `exportSession` — прямое создание сессии из-за
  `loginLimiter`); GUI-store тесты — `tests/unit/gui-proxy-store.test.js`
  (DOM-заглушки, environment node).

## 2. Scope

In scope:
- CP-роут `POST /api/v1/proxies/check-selected` (fan-out на существующий
  `checkProxy` с ограничением параллелизма и дедлайном);
- allowlist-сериализатор bulk-ответа в `proxy-serializers.js`;
- GUI: row-selection на таблице Proxies + кнопка **Check Selected** +
  store-экшен + i18n (en/ru/zh);
- тесты (CP-интеграция, сериализатор, GUI-store);
- документация: `docs/API.md`(+en/zh), `TS.md` §11.1, `CHANGELOG.md`, `ToDo.md`.

Out of scope (явно):
- задание/вызов `proxy_rotation_url` — отдельная задача (другая
  security-модель: outbound SSRF-policy пользовательского URL);
- **новые gateway-op, runtime-роуты, runtime-адаптеры** — fan-аут идёт
  только на существующий `checkProxy`; `src/api/*`, `runtime-gateway.js`,
  `proxy-distribute.js`, `parseProxy`/`parseProxyList`, `db/schema` не
  изменяются;
- async-операция (202 + poll/stop, как distribute) и endpoint остановки —
  при необходимости остаётся следующим срезом;
- автоматический retry/dо-проверка хвоста в GUI при `truncated`;
- новые коды ошибок (используются существующие);
- bulk-delete/прочие bulk-действия по выделенным строкам;
- изменение одиночного check, distribute-preview и их контрактов;
- rate-limit/глобальный lock на bulk-запросы (см. §11).

## 3. Ожидаемое пользовательское поведение

1. На странице **Proxies** у таблицы появляется колонка чекбоксов
   (row-selection, паттерн Profiles) и счётчик выбранных.
2. В toolbar — кнопка **Check Selected** (ключ `proxies.checkSelected`
   уже есть): disabled при пустом выделении, loading во время запроса.
3. Клик → один `POST /api/v1/proxies/check-selected {proxy_ids}` →
   CP проверяет выбранные прокси параллельным пулом через существующий
   check-канал → ответ со счётчиками и per-id результатами.
4. GUI показывает итоговое сообщение (`checked/ok/failed`), при
   `truncated:true` — предупреждение «время вышло, проверено X из Y —
   повторите», таблица обновляется (`fetchAll` — статусы `is_active`
   уже персистнуты runtime'ом). Выделение сохраняется (позволяет
   повторить хвост).
5. Одиночные Check/Edit/Delete в строках работают как раньше.

## 4. Согласованное решение (гейт №1, 2026-12-15)

1. **Дизайн A — CP fan-out** над существующим `checkProxy` (выбор
   пользователя): ни одного нового gateway-op/runtime-роута; сервер
   контролирует параллелизм, ids и бюджет.
2. **Bound ≤1000 ids** (выбор пользователя) — как в `apply`
   (`working_proxy_ids.max(10000)` здесь не нужен: выборка из таблицы).
3. Синхронный ответ с **дедлайном и `truncated`** (см. FR2): при
   нехватке времени возвращается проверенная часть, а не ошибка —
   иначе большие выборки делали бы запрос неограниченно долгим.
4. Маршрутизация безопасна: `POST /proxies/check-selected` — **один**
   сегмент после `/proxies`; среди POST-роутов нет односегментного
   `:proxyId` (есть только двухсегментный `:proxyId/check`), поэтому
   коллизии нет независимо от порядка регистрации.

## 5. Функциональные требования

- **FR1.** `POST /api/v1/proxies/check-selected` — `requireSession`,
  `requireCsrf`, без query (`rejectProxyQuery` → 400
  `INVALID_PROXY_INPUT`), тело — строгая zod-схема
  `{proxy_ids: [positive canonical int ≤ 2147483647], length 1..1000}`,
  `.strict()` (unknown keys → 400), byte-limit 64 КиБ; дубликаты
  **дедуплицируются** с сохранением порядка первого вхождения.
  Порядок: session → CSRF → query → валидация тела → `profileContext`
  (409 до upstream) → фан-аут. Все негативы не порождают
  runtime-контактов.
- **FR2.** Фан-аут: пул **параллелизма 5** (константа CP, инжектируемая
  опцией роутера для тестов; runtime-настройка `proxy_check_parallel`
  сюда не читается — это осознанное ограничение, см. §11), каждый вызов —
  существующий `profileRequest({op:'checkProxy', proxyId, timeoutMs: 45000})`.
  **Дедлайн запроса 120с** (константа, инжектируемая): перед диспатчем
  каждого следующего id проверяется `now < deadline`; уже запущенные
  вызовы дорабатывают (худший суммарный ответ ≤ 120с + 45с). По
  достижении дедлайна: `truncated = true`, недопроверенные ids
  **не включаются** в `results` (счётчики сообщают масштаб).
- **FR3.** Ответ `200` — ровно пять ключей:
  `{results, selected_count, checked_count, ok_count, failed_count,
  truncated}`; `results` — массив элементов **ровно с пятью ключами**
  `{id, ok, ip, timezone, error}` (`ok` — boolean, `ip`/`timezone`/
  `error` — string|null; лимиты как у `serializeProxyCheckResult`:
  ip ≤200, timezone ≤64, error ≤500), **в порядке дедуплицированного
  входа**; `selected_count` = размер входа после дедупа,
  `checked_count` = `results.length`, `ok_count`/`failed_count` — по
  `ok`, `truncated` — boolean.
- **FR4.** Маппинг per-id upstream (внутри фан-аута, без `sendProxyError`):
  - `200` + валидный body → элемент через
    `serializeProxyCheckResult` + `id`;
  - `404 PROXY_NOT_FOUND` → `{id, ok:false, ip:null, timezone:null,
    error:'PROXY_NOT_FOUND'}` (устаревшая строка выборки — не валит батч);
  - `502` → `{id, ok:false, ..., error: upstreamBody.code ||
    'PROXY_CHECK_FAILED'}` (rotation/check transport);
  - **любой другой статус / `RUNTIME_UNAVAILABLE` (timeout, connect,
    malformed body) / невалидный элемент ответа → abort всего запроса
    c `503 RUNTIME_UNAVAILABLE`** (fail-closed, как у соседних
    proxy-роутов; уже персистнутые результаты остаются в runtime —
    GUI увидит их после `fetchAll`).
- **FR5.** Сериализатор — чистая функция
  `serializeProxyCheckSelectedResult(id, body)` в
  `src/control-plane/proxy-serializers.js` (обёртка над
  `serializeProxyCheckResult` + `id`), malformed → `null` (роут маппит
  в 503). Счётчики и `truncated` считает роут.
- **FR6.** Audit: одна запись `proxy_check_selected` с
  `{result:'ok', gateway:{selected, checked, ok, failed, truncated}}` —
  **без ids, credentials, ip/timezone и тела ответа**; ошибки входа —
  `result:'invalid_input'` через `sendProxyError` (format-паттерн
  WMM-20261214-01 не нужен — bulk-аудит и так только со счётчиками).
- **FR7.** GUI: `rowSelection` по паттерну `Profiles.vue:351`
  (`selectedRowKeys` + `row-key="id"` — таблица client-side paginated,
  выделение переживает страницы); кнопка Check Selected в toolbar
  (рядом с Distribute), disabled при пустом выделении; store-экшен
  `checkSelected(ids)` → `client.post('/api/v1/proxies/check-selected',
  {proxy_ids: ids}, { timeout: 180000 })` (дедлайн 120с + запас на
  in-flight 45с + накладные); обработчик: success →
  `message.success(checkSelectedResult)` (+ `message.warning` при
  truncated через отдельный ключ), `fetchAll()`, выделение не очищается;
  ошибка → `message.error(checkSelectedError)`; i18n-ключи
  `proxies.checkSelectedResult/checkSelectedTruncated/checkSelectedError`
  в en/ru/zh (кнопка использует уже существующий `checkSelected`).
  Кнопка одиночного Check не блокируется bulk-запросом (флаги
  независимы), но одиночный Check блокирует сам себя (`checkingId`).

## 6. API / DB / Security contracts

- **DB**: без изменений (миграций/`db/schema.js` не трогать).
- **Runtime/gateway**: без изменений — используются только уже
  существующие `checkProxy` и его allowlist-путь.
- **Новые ошибки не вводятся**: `INVALID_PROXY_INPUT` (400),
  `CSRF_FAILED` (403), `UNAUTHORIZED` (401), `RUNTIME_NOT_READY` (409),
  `RUNTIME_UNAVAILABLE` (503) — те же, что у соседних proxy-роутов.
- **Коллизии маршрутов**: нет (см. §4 п.4); `GET /proxies/check-selected`
  (если кто-то попробует) уйдёт в `GET /proxies/:proxyId` → 400
  `INVALID_PROXY_INPUT`, что корректно.
- **Security contract:**
  - fan-аут идёт только в runtime **сессионного** пользователя: чужие ids
    → per-id `PROXY_NOT_FOUND` из его же БД, кросс-пользовательского
    чтения нет (owner-scoped, как одиночный check);
  - ответ — allowlist `{id, ok, ip, timezone, error}`: **никаких**
    credentials, `proxy_rotation_url`, `last_ip`, хостов/портов;
  - audit — только счётчики (без ids/ip/timezone/тела);
  - bound ids ≤1000 + byte-limit 64 КиБ + пул 5 + дедлайн 120с
    ограничивают количество и скорость исходящих проб (SSRF-нагрузка
    не выше, чем у пользователя, жмущего одиночные Check вручную);
  - без query, session+CSRF на мутации — как у всего proxy-секшена.

## 7. Пошаговый план (файлы)

1. **Сериализатор** — `src/control-plane/proxy-serializers.js`: добавить
   `serializeProxyCheckSelectedResult(id, body)` + экспорт в
   `module.exports` (строки 141–146).
2. **Роут** — `src/control-plane/routes.js`: секция после
   `POST /proxies/import` (строка ~1002): схема в
   `src/control-plane/proxy-validation.js`
   (`proxyCheckSelectedSchema`, рядом с `proxyImportSchema:94`),
   инжектируемые опции `checkSelectedParallel` (default 5) и
   `checkSelectedBudgetMs` (default 120000) в `options` роутера
   (паттерн `options.runtimeRequest`), инлайн-пул (~20 строк: воркеры
   тянут ids из общего курсора, проверка deadline перед диспатчем),
   маппинг FR4, ответ FR3, `audit('proxy_check_selected', ...)`.
3. **CP-тесты** — `tests/integration/control-plane-proxy-api.test.js`,
   новый describe (паттерн `exportSession` — хелпер поднять из
   export-блока на уровень файла): 401/403/query/валидация (пустой
   массив, 1001 id, 0/отрицательные, не-int, unknown key, >64 КиБ) без
   runtime-контакта; happy-path (N вызовов `checkProxy` с верными
   `proxyId`, точная форма ответа, порядок, strip лишних полей upstream);
   дедуп `[1,1,2]` → 2 вызова; per-id 404/502; malformed upstream → 503;
   незапущенный registry → 409 без контакта; параллелизм (stub со
   счётчиком in-flight, опция parallel=2 → max ≤2); truncated (опция
   budgetMs=0 → `checked_count:0`, `truncated:true`); audit-запись со
   счётчиками без ids/credentials (spy `logger.info` — приём из
   export-блока).
4. **Сериализатор-тест** — `tests/unit/control-plane-proxy-serializers.test.js`
   (файл создан WMM-20261214-01): кейсы `serializeProxyCheckSelectedResult`
   (валидный, null-поля, malformed → null, лишние поля upstream).
5. **GUI** — `gui/src/renderer/stores/proxies.js` (экшен
   `checkSelected(ids)`), `gui/src/renderer/views/Proxies.vue`
   (`rowSelection` + кнопка в toolbar + обработчик), i18n
   `{en,ru,zh}.json` (3 новых ключа; `checkSelected` уже есть).
6. **GUI-тест** — `tests/unit/gui-proxy-store.test.js`: describe
   `checkSelected` (POST body/URL/timeout, возврат данных, проброс
   ошибки, никаких других HTTP-вербов).
7. **Доки** — `docs/API.md` (секция User proxy catalogue: новый роут +
   контракт + security notes; поправить `API.md:374` — bulk-проверка
   теперь есть; `API.md:845` — снять «check selected вне скоупа»),
   `docs/API.en.md`, `docs/API.zh.md`; `TS.md` §11.1 (check selected
   реализован WMM-20261215-01, остаётся только rotation URL);
   `CHANGELOG.md` Unreleased; `ToDo.md` п.11 (закрыть check selected).
8. **Проверки** — §9.

## 8. Migration / rollback

Миграций нет (БД не меняется). Rollback = revert одного коммита: новый
роут исчезает, одиночный check/distribute/GUI-выделение не меняли
контрактов, данные не затрагиваются.

## 9. Проверки (точные команды)

```bash
npx vitest run                # дважды, 0 FAIL
npm run lint                  # 0 errors, warnings = baseline (43)
npm run build                 # GUI PASS
bash scripts/scheduler-runtime-loop-smoke.sh
bash scripts/scheduler-v1-handoff-smoke.sh
```

E2E на стенде (CP :3101, GUI :5173, креды в `.stand/credentials.txt`):
1. login → 200;
2. `POST /api/v1/proxies/check-selected {"proxy_ids":[1,2]}` (CSRF) →
   200, форма FR3, `ok:false` для .invalid-хостов, время ответа записать;
3. негативы: `[]` → 400; 1001 id → 400; неизвестный ключ тела → 400;
   `?x=1` → 400; без session → 401; без CSRF → 403; без runtime
   (если воспроизводимо) → 409 — все **без** runtime-контакта;
4. audit: в `.stand/logs/control-plane.log` запись `proxy_check_selected`
   со счётчиками, без ids/credentials (grep);
5. GUI: колонка чекбоксов, выбор строк → кнопка Check Selected →
   `POST /api/v1/proxies/check-selected` 200 в network, итоговый тост,
   статусы в таблице обновились; GUI-E2E через CDP (скрипт
   `/tmp/opencode/gui-e2e.mjs` пересоздать: login → Proxies → отметить
   2 чекбокса → клик Check Selected → resource-запрос 200 + тост);
6. i18n: кнопка/тосты на en/ru/zh (переключатель языка в toolbar).

## 10. Acceptance criteria

1. Роут отвечает по контракту §5/§6: точная форма FR3, per-id
   allowlist, порядок входа, дедуп, bound ≤1000, негативы до
   runtime-контакта, 503 на malformed/infra-upstream.
2. Ответ и audit не содержат credentials/`proxy_rotation_url`/`last_ip`/
   хостов; audit — только счётчики.
3. Параллелизм ≤5 и дедлайн доказаны тестами (in-flight stub,
   budgetMs=0 → truncated).
4. GUI: выделение строк, кнопка (disabled/loading), тосты
   (success/truncated/error), обновление таблицы, i18n на трёх языках.
5. `npx vitest run` дважды 0 FAIL; lint 0 errors/43 warnings = baseline;
   build PASS; оба smoke PASS.
6. E2E §9 выполнен, ответы/коды записаны в отчёт.
7. Документация §12 обновлена; runtime/gateway/`parseProxy`/БД/пиннинги/
   `package.json` не изменялись (diff задачи прочитан).

## 11. Риски и ограничения

- **Синхронный ответ ограничен дедлайном 120с**: большие выборки
  (сотни медленных прокси) вернут `truncated:true` и требуют повторного
  клика — осознанный компромисс дизайна A; async-срез (202+poll) —
  будущая задача. GUI-таймаут 180с покрывает дедлайн + in-flight 45с.
- **Инфраструктурная ошибка (503) обнуляет ответ**, хотя уже
  персистнутые проверки остаются в runtime — GUI увидит их после
  `fetchAll`; повторный клик безопасен (check идемпотентен по эффекту).
- **Нет глобального lock**: два одновременных bulk-запроса дадут 10
  параллельных проб (как и ручные одиночные Check) — приемлемо,
  фиксируется здесь, lock — при необходимости отдельным срезом.
- **`proxy_check_parallel` runtime не используется** (CP не читает БД
  runtime): параллелизм фиксирован 5; синхронизация настроек — будущее.
- **Длинный ответ может упереться в таймауты прокси на проде**
  (nginx default 60с): mitigation — truncated + повторные клики; таймауты
  инфраструктуры — вне этой задачи.
- Bulk-проверка выполняет outbound-пробы по воле владельца — та же
  outbound-policy, что у одиночного check (никаких новых классов
  сетевых вызовов); `rotation_url`-пробы возможны только для строк,
  где поле уже задано (легаси), rotate идёт тем же кодом.

## 12. Требования к документации

- `docs/API.md`, `docs/API.en.md`, `docs/API.zh.md` — секция proxy
  catalogue: новый роут, контракт FR3, security notes; снять
  утверждение «bulk-проверки нет» (`API.md:374`) и «check selected вне
  скоупа» (`API.md:845`);
- `TS.md` §11.1 — отметить check selected реализованным
  (WMM-20261215-01), остаётся только rotation URL;
- `CHANGELOG.md` Unreleased (Added);
- `ToDo.md` п.11 — закрыть check selected, оставить rotation URL.

## 13. Definition of Done

Все пункты §9 пройдены с записанными результатами, acceptance §10
доказаны, документация §12 обновлена, diff прочитан (изменены только
файлы §7), финальный отчёт по формату `AGENTS_DEVELOPER.md` §6.
Коммит — только по прямому указанию пользователя.

---

**Persistent Goal (активируется девелопером до первой реализации):**

**Итоговое состояние:** пользователь через web-GUI на странице Proxies
выделяет строки чекбоксами и жмёт **Check Selected** — CP одним
`POST /api/v1/proxies/check-selected {proxy_ids≤1000}` проверяет выборку
параллельным пулом (5) через **существующий** gateway-op `checkProxy` с
дедлайном 120с и отвечает allowlist `{results:[{id, ok, ip, timezone,
error}], selected_count, checked_count, ok_count, failed_count,
truncated}`; runtime/gateway/БД/`parseProxy` не изменялись.

**Evidence (все обязательны):**
- `npx vitest run` → 0 FAIL, **дважды подряд**;
- `npm run lint` → 0 errors, warnings = baseline 43;
- `npm run build` → PASS;
- оба smoke → PASS;
- E2E §9 на живом стенде (happy-path, все негативы, audit-запись,
  GUI-выделение/тост/обновление + GUI-E2E через CDP) — с записанными
  ответами/кодами;
- diff задачи прочитан: runtime/gateway/`parseProxy`/`db/schema` не
  тронуты, credentials/`proxy_rotation_url`/`last_ip` не утекают в ответы
  и audit, пиннинги и `package.json` не изменены;
- документация §12 обновлена.

**Инварианты и границы:** fan-аут только на существующий `checkProxy;
никаких новых gateway-op/runtime-роутов/ошибок/миграций; одиночный check,
distribute-preview и их контракты не меняются; `proxy_rotation_url`
(задание/вызов) — отдельная задача; ответ/audit — allowlist и счётчики
без credentials/ids/ip; версии не трогаются.

**Цикл продолжения:** после любого частичного результата, падения теста
или промежуточного исследования выбрать следующий однозначный шаг из §7 и
выполнить его; не завершать работу статус-отчётом при наличии доступного
шага. Падения существующих тестов расследовать до конца (pre-existing ≠
повод остановиться): либо доказать независимость от baseline `847aea4`,
либо чинить, если они в затрагиваемых файлах.

**Допустимые причины остановки (исчерпывающие):** внешний доступ/secret,
требующее решения владельца расширение scope, недоступная среда
(стенд/зависимости не восстанавливаются) или доказанный blocker с точным
evidence и указанием следующего безопасного действия.
