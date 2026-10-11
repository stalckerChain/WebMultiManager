# TASK — WMM-20261011-04: Унификация CP-тегов (коды ошибок, fallback, audit-имя, каталог)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-11 (review re-proof пройден лично: pre-existing доказаны worktree-тестом на baseline) |
| Completed | 2026-10-11. Контракт без исключений: INVALID_USER_INPUT ×4, fallback 500, audit-имя, каталог кодов; suites 1124/5 pre-existing + profiles 4/4 pre-existing, lint 0, build PASS. |
| Baseline | `3714639` on main (close WMM-20261011-03 cronExpr-null microfix) |
| Scope | Четыре точечные унификации control-plane без смены успешных путей: generic `INVALID_INPUT` → `INVALID_USER_INPUT` (4 места), unknown-fallback 503 → 500 (кроме upstream), смутное `audit('profile')` → `profile_target_unavailable`, центральный каталог кодов в `docs/API.md` |
| Architecture | Контракт ошибок CP уже системный (`INVALID_<RESOURCE>_INPUT`, envelope `{error:{code,message}}`, границы 503 только для unavailable) — срез убирает последние исключения из правил, а не переизобретает контракт. Публичных успешных DTO не касается; GUI на кодах не завязан (generic display — проверено grep'ом) |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Аудит `src/control-plane/*.js` (подготовка среза) показал: контракт в целом соблюдается, но есть четыре класса исключений:

1. **Generic `INVALID_INPUT`** в 4 местах против конвенции `INVALID_<RESOURCE>_INPUT` везде: `routes.js:220` (PATCH /auth/me — nothing to update), `:1997` (operator enable/disable — userId required), `:2020` (operator PATCH user — nothing to update), `users.js:298` (`setLimits` — nothing to update; плюс catch-список `:2046`).
2. **Unknown-fallback 503**: `sendRunError`/`sendScheduleError` маппят genuinely unknown локальные коды в `503 RUNTIME_UNAVAILABLE` (`map[code] || [503, ...]`). Неизвестный баг — не «runtime недоступен», а 500. (Upstream-неизвестное остаётся 503 — апстрим действительно недоступен/непонятен.)
3. **Смутное audit-имя**: `audit('profile', ...)` (`routes.js:534`, profileTarget упал) — единственное одноглавое имя среди `profile_create/get/update/...`. Audit свободный (allowlist нет, `routes.js:101-105`), переименование безопасно.
4. **Нет каталога кодов**: полный список CP-кодов живёт только в коде; `docs/API.md` фиксирует коды точечно. Дрейф контракта отследить нечем.

Цель: контракт без исключений + каталог как регресс-якорь. Поведение успешных путей и всех известных ошибок — 1:1.

## 2. Scope

In scope:

- `INVALID_USER_INPUT` (новый код, 400, текст как раньше — «Nothing to update» / «userId is required»): `routes.js:220`, `:1997`, `:2020`, `users.js:298` + catch-список `:2046` (`INVALID_INPUT` → `INVALID_USER_INPUT`). Других `INVALID_INPUT` в CP нет (проверено grep'ом при подготовке; перепроверить при реализации — ноль совпадений после).
- Fallback: `sendRunError`/`sendScheduleError` — неизвестный **локальный** код → `500 { code: INTERNAL_ERROR, message: 'Internal error' }` (текст зафиксировать при реализации, английский диагностический как у соседей). Ветка `RUNTIME_UPSTREAM`-неизвестное → 503 как сейчас (не трогать). Явные карты кодов/статусов не меняются.
- `audit('profile', ...)` `:534` → `audit('profile_target_unavailable', ...)` (тот же payload).
- `docs/API.md`: центральная таблица кодов (код → статус → значение) по всем публичным CP-ответам + пометка internal flat-shape границы (`{error, code}` внутри `/internal/*` — осознанно, не унифицировать).
- Тесты: 4 переименованные точки по HTTP (статус+код+текст), fallback 500 на синтетическом unknown-коде (оба sender'а), audit-имя (лог-шпион или grep-assert — на усмотрение), каталог-консистентность spot-check (коды из таблицы отвечают заявленными статусами — минимум изменённые + fallback).

Out of scope (строго):

- browser-маппинг (`sendBrowserError`, `BROWSER_START_FAILED` 503 — системен, не трогать);
- internal flat-envelope (`{error, code}` в `/internal/*` — осознанная граница, зафиксировать в доках);
- остальные audit-имена; provisioner-маппинг (`mapProvisionerError`, 502 — системен);
- тексты message (не переписывать, только коды и один fallback-текст);
- GUI (совпадений по кодам нет — изменений не требует; проверить grep'ом при реализации);
- cron/арбитр/БД/тик-механика.

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- `routes.js:220` (`INVALID_INPUT`, auth/me), `:1997` (enable/disable), `:2020` (operator PATCH), `:2046` (catch-список с `INVALID_INPUT`), `users.js:298` (`setLimits`).
- `sendRunError` (`routes.js:1348-1374`): карта + `|| [503, 'Runtime service is unavailable']`; `sendScheduleError` (`:1574-1591`) падает в `sendRunError` для прочего.
- `audit('profile', ...)` `:534` (profileContext catch); `audit()` `:101-105` (свободная форма).
- 503-употребления `:153-2110` — все genuine unavailable (CONTROL_PLANE_/RUNTIME_/CATALOGUE_/BROWSER_START/DISPATCH_PAUSED) — не трогать (перепроверить diff'ом при реализации: fallback-правка не должна коснуться ни одного).
- GUI: `grep RUNTIME_UNAVAILABLE|INTERNAL_ERROR|INVALID_INPUT gui/src` — пусто (проверить снова при реализации).
- Тесты-опоры: integration control-plane-* (матчат `RUNTIME_UNAVAILABLE` на genuine-путях — должны остаться green).

## 4. Required design

```text
INVALID_INPUT (4 места) -> INVALID_USER_INPUT, 400, тексты 1:1
unknown local code      -> 500 INTERNAL_ERROR (оба sender'а)
unknown upstream code   -> 503 как раньше
audit('profile')        -> audit('profile_target_unavailable')
docs/API.md             -> таблица кодов (полная по публичному CP)
```

- Новый код добавляется в обе карты (`sendRunError`-стиль мест — проверить, где `INVALID_*_INPUT` перечислены; если карты кода не содержат input-коды в явном виде — только тесты + каталог).
- Fallback-текст 500: `'Internal error'` (английский диагностический, UI локализует сам — конвенция TS §18.1).
- Каталог в доках: код, статус, односложное значение, пометка internal-границы. Каталог — часть acceptance (spot-check тестом).

## 5. Functional / non-functional requirements

- PATCH /auth/me `{}` → 400 `INVALID_USER_INPUT` (был `INVALID_INPUT`); operator enable без userId → 400 `INVALID_USER_INPUT`; operator PATCH `{}` → 400 `INVALID_USER_INPUT`; `setLimits` без лимитов → 400 `INVALID_USER_INPUT` (через `:2046`).
- Синтетический unknown-код через оба sender'а → 500 `INTERNAL_ERROR` (было 503).
- Все genuine-503/400/404/409 пути — байт-в-байт как раньше (diff ревью + suites).
- Логи: audit-имя новое только в `:534`; уровни/форматы не меняются.
- Ноль новых секретов; envelope не меняется.

## 6. Migration and rollback

Нет (строки кода). Rollback = revert. Совместимость клиентов: GUI кодов не читает; внешние интеграции, матчившие `INVALID_INPUT`, получат `INVALID_USER_INPUT` — зафиксировано как breaking-нота в CHANGELOG (риск минимальный: код был generic-мусором).

## 7. Implementation plan (пошагово, порядок обязателен)

1. [x] **Переименование.** 4 места + catch-список + тесты HTTP-матрицы.
2. [x] **Fallback 500.** Оба sender'а + тесты синтетики + genuine-пути green.
3. [x] **Audit-имя + каталог доков** (+ spot-check тест).
4. [x] **Проверки §8.** `ToDo.md` только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Build формально не затронут (GUI не меняется), но прогон обязателен как no-op gate. Живой smoke не требуется (строки ответов, покрыты HTTP-тестами; стенд не нужен).

### Фактические результаты (review re-proof, 2026-10-11)

- §8-команда: **1124 passed / 5 failed** (все 5 — `profile-path` pre-existing); `control-plane-profiles` 4 fail доказаны pre-existing лично (identical на worktree чистого baseline `34d61ed` и текущем дереве).
- Новый `control-plane-error-contract.test.js`: **10/10** (стабильно); `INVALID_INPUT` bare-совпадений в `src/control-plane` — ноль.
- `npm run lint`: **0 errors / 43 warnings**; `npm run build --prefix gui`: **PASS 11.64s**.

## 9. Acceptance criteria

1. 4 точки отвечают `INVALID_USER_INPUT` 400; `INVALID_INPUT` отсутствует в `src/control-plane` (grep-proof).
2. Unknown-local → 500 оба sender'а; genuine-пути без изменений (diff + suites).
3. Audit-имя заменено; каталог в доках + spot-check green.
4. Suites PASS (кроме pre-existing), lint 0 errors, build PASS.

## 10. Risks and stop conditions

- Тесты, завязанные на `INVALID_INPUT` (найти grep'ом — при подготовке в src совпадений кроме 4 мест нет; тесты проверить при реализации; обновить, не ослабляя).
- Fallback 500 может вскрыть места, молча глотавшие баги под 503 (это и есть цель — каждый такой кейс разобрать, не маскировать).
- GUI-матчинг перепроверить (подготовка показала пустоту).
- Стоп: требование менять browser/internal/provisioner-маппинги или тексты.

## 11. Documentation requirements

`docs/API.md` (таблица кодов + internal-граница), `CHANGELOG.md` (entry + breaking-нота `INVALID_INPUT`→`INVALID_USER_INPUT`). SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence (HTTP-матрица, grep-proofs, suites/lint/build). Исключений из контракта не осталось.

## 13. Follow-ups (не входят)

- Task-probe побочка; account-setup редизайн; deploy hardening; capacity-тест; profile-path baseline; system_config-ключи; WS-push; revoke гранта; periodic revalidation.

## 14. Open questions (закрыть до/во время реализации, решения — в evidence)

1. Точный английский текст fallback-500 (`'Internal error'` — подтвердить).
2. Формат таблицы каталога (код/статус/значение — достаточно).

## 15. Persistent Goal

Довести WMM-20261011-04 до green: четыре унификации с HTTP/grep-proofs, genuine-пути 1:1, каталог как якорь. После failure — конкретный шаг, не отчёт. Стоп только при требовании лезть в browser/internal/provisioner-контракты.
