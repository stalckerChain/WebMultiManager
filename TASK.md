# TASK — WMM-20261011-03: cronExpr:null на create = отсутствие ключа (микрофикс)

| Field | Value |
|---|---|
| Status | DRAFT — согласовано с владельцем 2026-10-11 (замечание ревью 11-02 из «Наблюдений»; контекст свеж, правка точечная), к реализации |
| Baseline | `4f61a1b` on main (close WMM-20261011-02 full cron UI) |
| Scope | Одна строка семантики ×2 слоя + тесты: `cronExpr: null` в create трактуется как отсутствие ключа (weekly-режим по `timeOfDay/daysOfWeek`; без них — 400). PATCH/preview не меняются (там `null` уже корректен) |
| Architecture | Выравнивание create-контракта с PATCH (`null` = clear/сброс) и preview (`hasCron` уже исключает `null`, `routes.js:1741`): `null` — не значение режима, а отсутствие значения. Публичный CP-путь и так отвечал 400 на голый `null`; меняется только прямой runtime-путь (503 → детерминированный 201/400) и CP-кейс `null`+weekly (400 → 201) |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Замечание ревью 11-02 (ToDo «Наблюдения»): прямой `POST /api/automation-runtime/schedules` с `{cronExpr: null}` (+валидный проект) падает **503** — `computeNextFromTimeOfDay(undefined)` бросает TypeError, маппится в `RUNTIME_UNAVAILABLE`. Причины: runtime create-ветка (`automation-runtime.js:257`) считает режим по наличию ключа (`keys.includes('cronExpr')`), а обработчик — по значению (`isCron`, строка 306+ уже null-safe). Публичный CP-путь страдает иначе: `{cronExpr: null, timeOfDay, daysOfWeek}` отвечает 400 (`hasCron` по наличию ключа, `routes.js:1627`), хотя по смыслу это обычное weekly-создание.

Расхождение в одном условии в двух местах. Цель: `null` везде = «ключа нет».

## 2. Scope

In scope:

- Runtime (`automation-runtime.js:257-261`): эффективное присутствие `cronExpr` = `keys.includes('cronExpr') && body.cronExpr !== undefined && body.cronExpr !== null`. Следствия без нового кода: `{cronExpr: null, timeOfDay, daysOfWeek}` → weekly 201; голый `{cronExpr: null}` → ветка «neither» → 400. Обработчик `:306+` уже null-safe (`isCron` по строке) — не трогать.
- CP create (`routes.js:1627`): `hasCron = b.cronExpr !== undefined && b.cronExpr !== null` (байт-в-байт как preview `:1741`). Следствия: `{cronExpr: null, timeOfDay, daysOfWeek}` → weekly-валидация → 201 passthrough; голый `{cronExpr: null}` → weekly-required → 400. Остальные ветки create не меняются.
- Тесты: матрица 2×2 (null+weekly → 201; null alone → 400) на CP-слое и runtime-слое (минимум через gateway e2e + прямой runtime-вызов — бывшие 503-кейсы).
- `CHANGELOG.md` (одна строка в Unreleased). Доки/DTO/GUI не меняются (снаружи контракт стабилен: CP и так отвечал 400 на голый null; меняется только ранее-503 прямой вызов и ранее-400 null+weekly).

Out of scope: PATCH (`null` = clear уже верен), preview (уже верен), weekly/tick/парсер, любые другие коды, GUI.

## 3. Confirmed current state

- Runtime: `:257` (`keys.includes('cronExpr')` → cron-ветка), `:261` (weekly-required), `:273` (partial-mixed только для non-null — уже верен), `:306+` (`isCron` по непустой строке — null-safe).
- CP: create `:1627` (`hasCron` по наличию ключа), patch (`null` = clear — верен), preview `:1741` (`null` исключён — верен).
- Проверено ревьюером живьём: прямой вызов с валидным проектом → 503 `RUNTIME_UNAVAILABLE`; публичный CP-путь → 400.

## 4. Required design

```text
presence(cronExpr) := key present && value !== undefined && value !== null
create: presence ? cron-mode : weekly-mode (weekly требует оба поля, иначе 400)
```

- Никаких новых кодов/текстов/DTO: используются существующие `INVALID_SCHEDULE_INPUT` 400 и weekly-путь.
- `undefined` ведёт себя как раньше (ключа нет — его и не было); меняется только явный `null`.

## 5. Requirements

- `{cronExpr: null, timeOfDay: '09:00', daysOfWeek: [1]}` → 201 weekly на CP и runtime (на runtime — бывшие 503).
- `{cronExpr: null}` без weekly → 400 оба слоя.
- `{cronExpr: '  '}`/невалидный cron → 400 как раньше (не тронуто).
- PATCH `{cronExpr: null, timeOfDay, daysOfWeek}` → по-прежнему weekly-переключение (регрессионный кейс 11-02 green).

## 6. Migration and rollback

Нет (валидация в памяти). Rollback = revert.

## 7. Implementation plan

1. [ ] **Runtime**: условие присутствия + тесты 2×2 (прямой вызов).
2. [ ] **CP**: `hasCron` + тесты 2×2 (gateway e2e).
3. [ ] **CHANGELOG.** Проверки §8.

## 8. Verification

```bash
npx vitest run tests/unit tests/integration/control-plane-scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
```

Build GUI не требуется (GUI не меняется), живой smoke не требуется (валидация в памяти, покрыта e2e; стенд не нужен).

## 9. Acceptance criteria

1. Матрица §5 green на обоих слоях (бывший 503-кейс → 201/400 детерминированно).
2. Регрессии 11-02 отсутствуют (PATCH/preview/weekly кейсы green).
3. Suites PASS (кроме pre-existing), lint 0 errors.

## 10. Risks and stop conditions

Риск минимален (два условия). Стоп: тесты 11-02 краснеют от правки не по причине alpha (разбираться, не давить).

## 11. Documentation requirements

`CHANGELOG.md` одной строкой. SLO нет.

## 12. Definition of Done

Критерии §9 с evidence. `null` мёртв как значение режима везде.

## 13. Follow-ups (не входят)

Остальные «Наблюдения»: probe-чистка, profile-path baseline, system_config-ключи; CP-теги; cron UI доработки.

## 14. Open questions

Нет (семантика `null` = отсутствие зафиксирована PATCH/preview как прецедент).

## 15. Persistent Goal

Довести WMM-20261011-03 до green одной точечной правкой с матрицей 2×2 на двух слоях. После failure — конкретный шаг, не отчёт. Стоп только при красной регрессии 11-02.
