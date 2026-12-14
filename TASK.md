# TASK — WMM-20261214-01: Proxy export (text + JSON) через CP + кнопка Export в GUI

| Field | Value |
|---|---|
| Status | **DRAFT — записан архитектором 2026-12-14, гейт №1 согласован; передаётся пользователю, реализацию ведёт девелопер** |
| Baseline | `78525be` on main (WMM-20261212-01 COMPLETED) |
| Scope | CP `GET /api/v1/proxies/export/{text,json}` поверх существующего `listProxies` + форматтеры в proxy-serializers + GUI Export (dropdown → скачивание) + тесты/доки/E2E |

## 1. Context

`TS.md §11.1` и `ToDo.md` (п.11, «Ближайшие кандидаты») указывают **export
прокси** как открытую будущую задачу: «Rotation URL (задание/вызов), export
прокси и "check selected" — будущие задачи с отдельной outbound policy».
`docs/API.md` («User proxy catalogue»): «Экспорт и задание
`proxy_rotation_url` по-прежнему отсутствуют — для них нужен отдельный
SSRF/outbound threat model».

Фактическое состояние (проверено кодом):

- **Export отсутствует везде**: в CP (`src/control-plane/routes.js` —
  proxy-секция строки 802–1050: list/get/create/update/delete/check/import/
  distribute), в runtime (`src/api/proxies.js`), в GUI
  (`gui/src/renderer/views/Proxies.vue`: toolbar — Refresh / Bulk import /
  Add / Distribute; строка — Check / Edit / Delete).
- **Все нужные данные уже у CP**: `GET /api/v1/proxies`
  (`routes.js:802`) делает существующий gateway-op `listProxies`
  (`runtime-gateway.js:68`) и прогоняет через
  `proxySerializers.serializeProxyList` → owner read DTO
  `{id, type, host, port, username, password, has_auth, is_active,
  created_at, updated_at}` (`proxy-serializers.js:23`). **Credentials
  владельцу отдаются осознанно** (owner их видит и редактирует через
  owner-scoped API — это принятый контракт WMM-20260926-02 rev3).
  `proxy_rotation_url`, `last_ip`, `location` serializer вырезает всегда.
- **Импорт уже принимает текст**: `POST /api/v1/proxies/import {text}` →
  `parseProxyList`/`parseProxy` (`src/proxy/index.js:17`): строки
  `type://user:pass@host:port`, `host:port:user:pass` (→ http), `host:port`
  (→ http, без auth); `#`-комментарии и пустые строки пропускаются.
- Паттерны для переиспользования: cookies export
  (`routes.js:1521/1544` — литеральные пути `/export/json|netscape`,
  session без CSRF, audit `cookie_export`, `rejectCookieQuery`);
  скачивание в GUI (`stores/backups.js:54-66` — fetch → Blob →
  `URL.createObjectURL` → anchor click); `Content-Disposition: attachment`
  (`routes.js:2695`); `a-dropdown` уже используется в `Proxies.vue`;
  GUI-store тест-прецедент — `tests/unit/gui-backups-store.test.js`.
- CP-тесты прокси — `tests/integration/control-plane-proxy-api.test.js`;
  тест store прокси — `tests/unit/proxy-store.test.js`.

Известные ограничения формата (фиксировать в документации, не чинить в
этой задаче): regex `parseProxy` не пропускает `:` в username и `@` в
password и не percent-decode'ит, а `host:port`-форма несовместима с
IPv6-хостами (`hostSchema` в `proxy-validation.js:31` IPv6 допускает).
Round-trip export→import работает для стандартных credentials и
DNS/IPv4-хостов; для остальных случаев точная копия — JSON-формат.

## 2. Scope

In scope:
- CP-роуты `GET /api/v1/proxies/export/text` и `GET /api/v1/proxies/export/json`;
- форматтеры экспорта в `src/control-plane/proxy-serializers.js`;
- GUI: dropdown Export (text/json) на странице Proxies + store-экшен скачивания + i18n (en/ru/zh);
- тесты (CP-интеграция, форматтеры, GUI-store);
- документация: `docs/API.md`(+en/zh), `TS.md` §11.1, `CHANGELOG.md`, `ToDo.md`.

Out of scope (явно):
- задание/вызов `proxy_rotation_url` — **отдельная задача** (решение гейта №1: другая security-модель — outbound SSRF-policy пользователяльского URL);
- «check selected» / bulk-проверка выделенных строк;
- JSON-import (импорт остаётся text-only);
- изменение runtime (`src/api/proxies.js`), gateway-op'ов, `parseProxy`/`parseProxyList`, схемы БД;
- sharing/экспорт вовне, квоты, отдельный роут `/proxies` и WS-events;
- `proxy_rotation_url`/`last_ip`/`location` в ответах export — не включаются никогда.

## 3. Ожидаемое пользовательское поведение

1. Пользователь открывает **Proxies** и видит в toolbar кнопку **Export**
   (dropdown): пункт **Text** и пункт **JSON**.
2. Клик по пункту скачивает файл `webmm-proxies-YYYY-MM-DD.txt|.json`
   (дата — UTC) с содержимым всех своих прокси:
   - text — по одной строке `type://username:password@host:port`, без
     auth — `type://host:port`;
   - JSON — массив `{type, host, port, username, password, is_active}`.
3. Скачанный text можно повторно импортировать через существующий Bulk
   import (round-trip для стандартных credentials/IPv4/DNS).
4. Экспорт работает и при пустом списке (200: пустое тело / `[]`).

## 4. Согласованное решение (гейт №1, 2026-12-14)

1. **Оба формата** text + JSON (выбор пользователя).
2. **Rotation URL — отдельной задачей** (выбор пользователя): не включать
   в эту задачу.
3. **Без единого нового gateway-op и runtime-роута**: CP собирает export
   из уже существующего `listProxies` (минимальный vertical slice,
   инварианты gateway-канала не затрагиваются).
4. Маршрутизация безопасна: оба пути содержат **два сегмента** после
   `/proxies` → не матчатся роутом `GET /proxies/:proxyId` (коллизии и
   порядка регистрации не требуется).

## 5. Функциональные требования

- **FR1.** `GET /api/v1/proxies/export/text` — session, без CSRF, без
  query (`rejectProxyQuery` → 400 `INVALID_PROXY_INPUT`),上游 через
  `profileRequest({op:'listProxies'})` (runtime не running → 409
  `RUNTIME_NOT_READY`, малформенный upstream → 503 `RUNTIME_UNAVAILABLE` —
  как у существующих proxy-роутов).
- **FR2.** Ответ text: `200`, `Content-Type: text/plain; charset=utf-8`,
  `Content-Disposition: attachment; filename="webmm-proxies-YYYY-MM-DD.txt"`
  (дата UTC), `Cache-Control: no-store`; тело — строки
  `type://user:pass@host:port` / `type://host:port`, по одной на запись в
  порядке `listProxies`, `\n`-разделители, trailing newline; пустой список
  → 200 с пустым телом.
- **FR3.** `GET /api/v1/proxies/export/json` — те же условия входа;
  ответ `200`, `application/json; charset=utf-8`, attachment
  `webmm-proxies-YYYY-MM-DD.json`, `Cache-Control: no-store`; тело —
  массив элементов **ровно с шестью ключами**
  `{type, host, port, username, password, is_active}`
  (`username`/`password` — string|null, `is_active` — boolean), порядок
  `listProxies`; пустой список → `[]`.
- **FR4.** Форматтеры — чистые функции в
  `src/control-plane/proxy-serializers.js`
  (`serializeProxyExportText(list)`, `serializeProxyExportJson(list)`),
  принимают результат `serializeProxyList`; malformed-вход → `null`
  (роут маппит в 503 `RUNTIME_UNAVAILABLE`), как у остальных serializer'ов.
- **FR5.** GUI: dropdown **Export** в toolbar Proxies (рядом с Bulk
  import, `a-dropdown`); пункт text/json → store-экшен
  `exportProxies(format)` по паттерну `stores/backups.js:download` (fetch
  через HTTP client → Blob → anchor `download`); i18n-ключи
  `proxies.export*` в en/ru/zh; ошибка скачивания → `message.error` по
  существующему паттерну.
- **FR6.** Audit: запись `proxy_export` с `{format: 'text'|'json',
  result: 'ok'|...}` — **без содержимого ответа, credentials и URL**.

## 6. API / DB / Security contracts

- **DB**: без изменений (миграций/индексов/`db/schema.js` не трогать).
- **Runtime/gateway**: без изменений.
- **Новые ошибки не вводятся**: используются существующие
  `INVALID_PROXY_INPUT` (400), `RUNTIME_NOT_READY` (409),
  `RUNTIME_UNAVAILABLE` (503).
- **Security contract:**
  - export — owner-scoped read того же DTO, что владелец и так получает в
    `GET /api/v1/proxies`; новых субъектов доступа нет;
  - `proxy_rotation_url`, `last_ip`, `location`, id/timestamps не
    включаются в оба формата (инвариант serializer'а сохраняется);
  - credentials в теле ответа — осознанное owner-исключение (TS.md §11.2);
    они **не попадают** в логи, audit, ошибки, URL и evidence (audit —
    только format/result);
  - `Cache-Control: no-store` + `Content-Disposition: attachment` —
    запрет кэширования секретов в браузере/прокси и скачивание файлом;
  - сетевых вызовов при экспорте нет (outbound policy не затрагивается).

## 7. Пошаговый план (файлы)

1. **Форматтеры** — `src/control-plane/proxy-serializers.js`: добавить
   `serializeProxyExportText` и `serializeProxyExportJson` + экспорт в
   `module.exports` (строки 81-89).
2. **Роуты** — `src/control-plane/routes.js`: два GET в proxy-секции
   (после `POST /proxies/import`, строка ~1020), по образцу
   `GET .../cookies/export/netscape` (1544): `requireSession`,
   `rejectProxyQuery`, `profileRequest({op:'listProxies'})`,
   `serializeProxyList` → форматтер → заголовки → `audit('proxy_export',
   {...})`; общий обработчик ошибок — `sendProxyError`.
3. **CP-тесты** — `tests/integration/control-plane-proxy-api.test.js`:
   text/json 200 (заголовки attachment/no-store, содержимое), пустой
   список, 6-ключовый allowlist JSON, отсутствие rotation_url/last_ip,
   `?x=1` → 400, malformed upstream → 503, audit-вызов без credentials;
   unit-кейсы форматтеров — рядом с существующими тестами
   proxy-serializers (найти по `grep -rn serializeProxyRecord tests/`).
4. **GUI** — `gui/src/renderer/stores/proxies.js` (экшен
   `exportProxies(format)`), `gui/src/renderer/views/Proxies.vue`
   (dropdown в toolbar), `gui/src/renderer/i18n/{en,ru,zh}.json`
   (`proxies.export*`).
5. **GUI-тест** — `tests/unit/proxy-store.test.js`: fetch → blob → anchor
   (по образцу `tests/unit/gui-backups-store.test.js`).
6. **Доки** — `docs/API.md` (секция User proxy catalogue: два новых
   роута, снять «Экспорт отсутствует», зафиксировать security contract),
   `docs/API.en.md`, `docs/API.zh.md`; `TS.md` §11.1 (export реализован,
   WMM-20261214-01; rotation URL и check selected остаются);
   `CHANGELOG.md` Unreleased; `ToDo.md` п.11 (export закрыт → остаётся
   только rotation URL).
7. **Проверки** — §9.

## 8. Migration / rollback

Миграций нет (БД не меняется). Rollback = revert одного коммита: код
мимо list-роута, прежние ответы не меняются, данные не затрагиваются.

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
2. `GET /api/v1/proxies/export/text` → 200, `text/plain`,
   `Content-Disposition: attachment`, тело — строки `type://...`, без
   `rotation_url`/`last_ip` (curl с `-D -` для заголовков);
3. `GET /api/v1/proxies/export/json` → 200, массив (возможно пустой),
   элементы — ровно 6 ключей;
4. негатив: `?x=1` → 400 `INVALID_PROXY_INPUT`; без session → redirect/401
   (как у соседних proxy-роутов);
5. **round-trip**: export/text → `POST /api/v1/proxies/import {text}` →
   `201 {count: 0, duplicate_count: N}` (host:port уже заняты — формат
   парсится импортом);
6. GUI `http://127.0.0.1:5173/` → страница Proxies: dropdown Export с
   двумя пунктами; клик text → файл скачан (имя
   `webmm-proxies-YYYY-MM-DD.txt`), запрос
   `/api/v1/proxies/export/text` виден в network/performance;
   GUI-E2E через CDP (скрипт `/tmp/opencode/gui-e2e.mjs` пересоздать:
   login → Proxies → клик Export/Text → resource-запрос export/text 200).

## 10. Acceptance criteria

1. Оба роута отвечают по контракту §5/§6 (заголовки, allowlist полей,
   пустой список, негатив query, 503 на malformed upstream).
2. `rotation_url`/`last_ip`/`location` отсутствуют в обоих форматах;
   credentials не встречаются в логах/audit/evidence (audit — только
   format/result).
3. Round-trip text → import доказан на стенде (п.5 §9).
4. GUI: dropdown Export работает, файл скачивается, i18n на трёх языках.
5. `npx vitest run` дважды 0 FAIL; lint 0 errors/43 warnings = baseline;
   build PASS; оба smoke PASS.
6. E2E §9 выполнен, ответы/коды записаны в отчёт.
7. Документация §11 обновлена; runtime/gateway/БД/`parseProxy` не
   изменялись (diff задачи прочитан).

## 11. Риски и ограничения

- **text round-trip не полон**: credentials с `:`/`@` и IPv6-хосты не
  проходят regex/форму `parseProxy` — ограничение документируется, JSON
  даёт точную копию; import в этой задаче не расширяется.
- Export содержит secrets по контракту owner DTO — защищается no-store/
  attachment/audit-минимализмом; при желании владельца — вне scope.
- Ответ формируется на CP из upstream ≤256 KiB (лимит gateway) —
  дополнительный лимит не нужен.
- `filename` детерминирован (только UTC-дата) — injection исключён.

## 12. Требования к документации

- `docs/API.md`, `docs/API.en.md`, `docs/API.zh.md` — секция proxy
  catalogue: два роута, контракты ответов, security notes, снять
  утверждение «экспорт отсутствует»;
- `TS.md` §11.1 — отметить export реализованным (WMM-20261214-01),
  rotation URL/check selected остаются будущими;
- `CHANGELOG.md` Unreleased (Added);
- `ToDo.md` п.11 — закрыть export, оставить rotation URL.

## 13. Definition of Done

Все пункты §9 пройдены с записанными результатами, acceptance §10
доказаны, документация §12 обновлена, diff прочитан (изменены только
файлы §7), финальный отчёт по формату `AGENTS_DEVELOPER.md` §6.
Коммит — только по прямому указанию пользователя.

---

**Persistent Goal (активируется девелопером до первой реализации):**

**Итоговое состояние:** пользователь через web-GUI на странице Proxies
скачивает свой список прокси файлом (text `type://user:pass@host:port`
или JSON `{type, host, port, username, password, is_active}`) с новых
роутов `GET /api/v1/proxies/export/{text,json}` (session, без query,
attachment, no-store), собранных CP из существующего `listProxies` без
изменений runtime/gateway/БД; text проходит round-trip через существующий
import.

**Evidence (все обязательны):**
- `npx vitest run` → 0 FAIL, **дважды подряд**;
- `npm run lint` → 0 errors, warnings = baseline 43;
- `npm run build` → PASS;
- оба smoke → PASS;
- E2E §9 на живом стенде (заголовки/тело обоих роутов, негативы,
  round-trip import, GUI-скачивание + GUI-E2E через CDP) — с записанными
  ответами/кодами;
- diff задачи прочитан: runtime/gateway/`parseProxy`/`db/schema` не
  тронуты, `rotation_url`/`last_ip` не утекают в ответы, пиннинги и
  `package.json` не изменены;
- документация §12 обновлена.

**Инварианты и границы:** export — owner-scoped read существующего DTO;
никаких новых gateway-op/runtime-роутов/ошибок; `proxy_rotation_url`
(задание/вызов) и «check selected» — отдельные задачи; import-контракт
(`parseProxy`) не меняется; outbound сетевых вызовов при экспорте нет;
credentials не попадают в логи/audit/evidence; версии не трогаются.

**Цикл продолжения:** после любого частичного результата, падения теста
или промежуточного исследования выбрать следующий однозначный шаг из §7 и
выполнить его; не завершать работу статус-отчётом при наличии доступного
шага. Падения существующих тестов расследовать до конца (pre-existing ≠
повод остановиться): либо доказать независимость от baseline `78525be`,
либо чинить, если они в затрагиваемых файлах.

**Допустимые причины остановки (исчерпывающие):** внешний доступ/secret,
требующее решения владельца расширение scope, недоступная среда
(стенд/зависимости не восстанавливаются) или доказанный blocker с точным
evidence и указанием следующего безопасного действия.
