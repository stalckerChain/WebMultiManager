# TASK — WMM-20261016-01: Health split (live vs ready, оба процесса)

| Field | Value |
|---|---|
| Status | Согласована — передана разработчику 2026-10-16 |
| Baseline | `00a4ac4` on main (restart-policy COMPLETED, pushed) |
| Scope | `GET /health/live` + `GET /health/ready` в runtime и CP (позиция auth как у `/health` сегодня), ready = DB-handle + `SELECT 1`, rate-limit skip, доки. Без смены legacy `/health`, без compose-правок, без метрик |
| Architecture | Live не трогает БД вообще (дышит — жив); ready — дешёвая проверка открытости БД (не integrity — тяжёлая, не scheduler — чужая зона). Auth-границы не двигаем: runtime за Bearer (как `/health`, тест 401 жив), CP loopback-публично. Оркестратор пока смотрит на legacy — его не трогаем |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Продолжение restart-среза: политика рестарта без readiness — слепой рестарт. TS §18.2 требует оба конца (`/health/live` — liveness, `/health/ready` — DB/runtime readiness).

Состояние (проверено 2026-10-16): runtime `GET /health → {status:'ok'}` (`core/app.js:53-55`, ЗА authMiddleware `:49`, rate-limit skip только `/health` `:38`); CP `GET /health → {status:'ok', component}` (`webmm-control-plane.js:176`, публичный loopback); compose-пробы бьют в `/health` (обе, с токеном где надо); gateway-тесты про другое `/health` (v1 runtime/health — не трогать).

Цель: оркестратор и оператор различают «процесс жив» и «готов обслуживать»; legacy-контракты целы.

## 2. Scope

In scope:

- Runtime (`core/app.js`, рядом с `/health`, за auth): `GET /health/live → 200 {status:'ok'}` (БД не трогать вообще — доказать тестом при неинициализированной БД); `GET /health/ready` → DB-handle + `SELECT 1`: ok → 200 `{status:'ok', checks:{database:'ok'}}`, fail → 503 `{status:'unavailable', checks:{database:'error'}}` (без stack/secrets).
- CP (`webmm-control-plane.js`, рядом, публично): то же парой (CP-БД). Форматы ответов — одинаковые в обоих процессах.
- Rate-limit skip расширить на 3 пути (`/health`, `/health/live`, `/health/ready`) — пробы не должны съедать лимит.
- Тесты: live без БД, ready ok/fail (закрытая/сломанная БД), auth сохранён (runtime 401 без Bearer; CP публично), legacy `/health` 1:1, skip лимита.
- Доки: `DEPLOY.md` (раздел health: семантика live/ready, кто куда смотрит), `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Смена legacy `/health` (форма/авторизация/пробы) — заморожен тестами и compose.
- Перевод compose-проб на `/ready` — отдельно (ready-fail ≠ повод рестартовать; политика рестарта по readiness — решение с оркестратором, не здесь).
- `integrity_check`/scheduler-state в ready — тяжело/чужое (метрики и scheduler-health — отдельные срезы).
- `/metrics`, алерты, дашборды — monitoring-срез.
- WS/stream-health — не трогать.

## 3. Confirmed current state

- Runtime app: `apiLimiter skip req.path === '/health'` (`:38`); `authMiddleware` (`:49`); `/health` (`:53-55`).
- CP app: `/health` публичный (`webmm-control-plane.js:176`); CP DB-модуль `control-plane/db.js` (`getControlPlaneDb` — бросает до init, как runtime).
- Gateway `/api/v1/runtime/health` — другой контракт (сессия+registry+upstream), не трогать.
- DB-check прецедент: `SELECT 1 ... LIMIT 1` (`automation-v1-executor.js:136` — дешёвый паттерн).

## 4. Required design

```text
GET /health/live:  return res.json({ status: 'ok' }) — кода БД нет вообще.
GET /health/ready:
  try { const db = getDatabase(); db.prepare('SELECT 1').get();
        return res.json({ status: 'ok', checks: { database: 'ok' } }); }
  catch { return res.status(503).json({ status: 'unavailable', checks: { database: 'error' } }); }
  (CP: getControlPlaneDb() аналогично; тексты/коды 1:1 с runtime.)

Позиции: runtime — после authMiddleware рядом с /health (401 без Bearer сохраняется);
CP — рядом с /health (публично). Rate-limit: skip точным списком 3 путей.
Форматы ответов live/ready — одинаковые в обоих процессах (без `component`).
Legacy `/health` в CP сохраняет `component: 'control-plane'` (не тронут).
```

## 5. Requirements

Функциональные:

1. Live отвечает 200 при неинициализированной/закрытой БД (доказать: БД не трогается — тест).
2. Ready 200 при живой БД; 503 `{status:'unavailable'}` при закрытой (тест закрытием).
3. Runtime без Bearer: live/ready/health — все 401 (как сегодня).
4. CP без всего: все три — 200/503 по состоянию (публично).
5. Legacy `/health` — байт-в-байт как был (тело+статус+auth) в обоих процессах.
6. Пробы под лимитом не считаются (тест: 500+ быстрых запросов к live — не 429; аккуратно с временем — использовать лимит-конфиг теста, не ждать минуту).

Нефункциональные:

- Ready — O(1), без сканирований (никаких integrity/analyse).
- Без новых npm-зависимостей; без миграций/таблиц.

## 6. API/DB/security contracts

API: +4 эндпоинта (2×2 процесса), формы §4. `/health` untouched. GUI/CP-v1 без изменений.

DB: только чтение (`SELECT 1`); писателей нет.

Security: auth-позиции как у `/health` (runtime — Bearer, CP — loopback); тела без секретов/путей/версий (только status/checks); 503 без stack.

## 7. Implementation plan

1. [x] **Runtime**: 2 роута + skip-список (`core/app.js`) + тесты (live-без-БД, ready ok/fail, 401-матрица, legacy-пины).
2. [x] **CP**: 2 роута в entry + тесты (публичность, ready ok/fail).
3. [x] **Docs**: `DEPLOY.md` (health-раздел), `CHANGELOG.md` (Unreleased).

## 8. Verification (фактические результаты)

Выполнено на HEAD `00a4ac4` + изменения среза (Linux, node, без Docker):

- `npx vitest run tests/unit/health-split.test.js` — **21 passed**
  (2026-10-16 + доработано 2026-10-19): live-без-БД `200 {status:'ok'}`, ready fail-closed
  `503 {status:'unavailable', checks:{database:'error'}}` до init
  и после `db.close()`, `200/checks.database='ok'}` с живым хендлом CP —
  в обоих процессах; 401-матрица (без токена / неверный токен) на все
  три пути runtime; legacy `/health` форма+auth 1:1 (телом и пином
  исходника); тела без stack/paths/SQL; real-app 505 запросов к
  `/health/live` без единого `429` + предикат skip на мини-приложении
  (health-пути не лимитятся, `/api/...` лимитится max=2); grep-гейт
  «live-хендлер без db» в файлах обоих процессов; **CP `/health/live` и
  `/health/ready` возвращают тела 1:1 с runtime (без `component`)** —
  проверено `expect(live.body).not.toHaveProperty('component')` и
  аналогично для ready 503.
- Соседи: `npx vitest run tests/integration/api-real.test.js
  tests/integration/control-plane-boundary.test.js
  tests/integration/control-plane-automation-v1.test.js
  tests/integration/control-plane-gateway.test.js
  tests/unit/settings-telegram.test.js` — **151 passed / 1 skipped**.
- `npm run lint` — **0 errors, 43 warnings** (= pre-existing baseline,
  ни одного нового предупреждения).
- Docker smoke не выполнялся: compose-файлы не менялись, поведение
  проверено supertest против реальных Express-приложений (§9).
- Grep (требование §9 отдельно): live-хендлеры не импортируют
  db-модуль (`src/core/app.js` и `scripts/webmm-control-plane.js`,
  db-require ленивый только внутри `/health/ready`).

## 9. Verification

```bash
npx vitest run tests/unit/health-split.test.js tests/integration/api-real.test.js
npm run lint
```

Имена — рекомендация. Docker smoke не требуется (пробы — локальные supertest; compose-файлы не меняются). Pre-existing — через `git stash`. Отдельно: live-хендлер не импортирует db-модуль вообще (grep-контроль).

## 10. Acceptance criteria

1. §5 пп.1–6 — покрыты тестами, все зелёные.
2. Соседи (app/auth/settings рядом, gateway-тесты) — без новых падений.
3. `npm run lint` — 0 errors, warnings = baseline.
4. Grep: live-хендлеры без db-импорта; секретов в телах нет.
5. Документация §7 п.3 присутствует; дальше — лимиты/прокси/мониторинг (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование публичного runtime-live без Bearer — стоп (граница зафиксирована §2).
- Требование integrity/scheduler в ready — стоп (тяжело/чужое).
- Требование переключить compose-пробы — стоп (отдельное решение).
- Требование метрик/алертов здесь — стоп (monitoring-срез).
- Живой оркестратор в CI — невозможен; поведение проб — live-пруф владельца.

## 12. Documentation requirements

`docs/DEPLOY.md` (health-раздел: live vs ready, кто куда смотрит, auth-позиции), `CHANGELOG.md` Unreleased. `API.md` не трогать (не публичный v1-контракт — health операционен). Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Оркестратор различает жив/готов (проверяется curl на стенде владельцем).

## 14. Follow-ups (не входят)

- Перевод проб на `/ready` + restart-политика по readiness.
- Метрики/алерты, scheduler-health.
- TLS-прокси, лимиты (ждут решений владельца).

## 15. Persistent Goal

Довести WMM-20261016-01 до green: 4 эндпоинта + skip + доки, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261016-01 (TASK.md) до green: /health/live (без БД) + /health/ready (SELECT 1, 503) в runtime и CP, rate-limit skip ×3, доки. Evidence: команды §9 зелёные (§10 пп.1-4), live без db-импорта. Границы §2/§11 нерушимы (без смены legacy/health, без compose-правок, без integrity/scheduler в ready, без метрик). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
