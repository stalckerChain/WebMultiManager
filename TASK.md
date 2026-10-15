# TASK — WMM-20261015-01: Повтор неуспешных задач рана (run retry)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-15 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review; одно осознанное отклонение §5 п.2 — см. ниже) |
| Baseline | `c79af96` on main (restore COMPLETED, pushed) |
| Scope | `executor.retryFailed` + `POST retry` (runtime + CP v1) + колонка `retried_from_run_id` + кнопка в Projects + доки. Без авто-ретраев, без мутации исходника, без чат-кнопки (она теперь строится на этом) |
| Architecture | Retry — это новый ран, а не продолжение: тот же snapshot, таски только упавших профилей, лимит наследован, происхождение в nullable-колонке. Исходный ран иммутабелен; executor сам никогда не ретраит (явный запрет в коде — сохраняем) |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Долг P-4 среза 3: кнопке «Повторить» не на что опереться — retry-механики нет, а скрытые авто-ретраи явно запрещены кодом (`automation-v1-executor.js:336,383`: «Non-retryable», «No hidden retry»).

Состояние (проверено 2026-10-15): submit — `executor.submit/submitRun` (`:100-113`, single + multi пути с lease и snapshot-валидацией); runtime `POST /runs` → `active.submit` (`automation-runtime.js:163`); CP runs — `proxyRun`-паттерн (`routes.js:1747-1771`: getRun/cancelRun/getRunLog, сессия, CSRF на POST, пустое тело); GUI — ран в `Projects.vue` (кнопка Cancel для нетерминальных, `:27`, store `cancelRun`, `:78`); колонки происхождения у ранов нет.

Цель: явный повтор неуспешных одной операцией end-to-end (API + кнопка), на котором позже строится чат-кнопка.

## 2. Scope

In scope:

- `executor.retryFailed(runId)`: исходник terminal ∈ {completed, partial, failed, timed_out} (остальное → 409; cancelled → 409 — отмена была намеренной); неуспешные = tasks failed/timed_out (пусто → 409); профили всех неуспешных существуют (иначе 409 + details); новый ран через `this.submit` (тот же snapshot-объект, profileIds упавших, maxParallel исходника); `retried_from_run_id` = id исходника. Каждый вызов — новый ран (неидемпотентно, задокументировать).
- Миграция: `ALTER TABLE automation_runs_v1 ADD COLUMN retried_from_run_id TEXT` (nullable, без FK — provenance only; аддитивно, backup-гейт не нужен; место — рядом с остальными v1-ensure).
- Runtime `POST /api/automation-runtime/runs/:runId/retry` (RUN_ID_RE как у соседей, пустое тело обязательно, stable-коды).
- Новые stable-коды runtime: `NO_RETRYABLE_TASKS`, `RETRY_PROFILE_MISSING` (+details.profiles UUIDs), `RUN_NOT_FOUND`?(проверить существующий нейминг 404 ранов — переиспользовать, не плодить) — задокументировать.
- Gateway `retryRun` + CP `POST /api/v1/runs/:runId/retry` (proxyRun-паттерн, CSRF; маппинг новых 409 1:1 + details passthrough allowlist UUIDs).
- GUI Projects.vue: кнопка «Повторить неуспешные» при терминальном failed/partial/timed_out с retryable-тасками (считать из DTO тасков в сторе), store-action, toast, refresh, i18n×3.
- Тесты (§7) + доки (`API.md`×3, `DATABASE.md` колонка, `CHANGELOG`).

Out of scope (строго, с причинами):

- Авто-ретраи/политики повтора в executor/scheduler — явный запрет в коде, не трогать.
- Мутация исходного рана — история иммутабельна (статусы/таски не переписываются).
- Идемпотентность повтора (дабл-POST = два рана) — как у create; чат-confirm позже.
- Чат-кнопка «Повторить» — follow-up (теперь есть на что опереться).
- Частичный retry (выбор тасков) — только все неуспешные целиком.
- Retry от cancelled/running/queued — 409 (cancelled — намерение пользователя).

## 3. Confirmed current state

- Executor: `submit/submitRun` (`:100-113`), `_submitSingle/_submitMulti` (lease, snapshot-check, `maxParallel` clamp, `MAX_TASKS_PER_RUN`); `cancel(runId)` (`:672-692`); `requestCancel` + cancel-polling (`:218,286,312,353,425,460,540,654`).
- Queries: `create(run, tasks)`, `getRun/getTasks`, `markRun/markTask` (`automation-v1.js:26-136`); runs-DDL/ensure — найти рядом при реализации.
- Runtime router: RUN_ID_RE (`automation-runtime.js:31`), `stable()/sendStable` коды, пустое тело на cancel-прецеденте.
- CP: `proxyRun` + `automationRequest` (`routes.js:1747-1771`), CSRF на POST, error-mapping рядом (дописать 2 кода).
- Gateway automation-ops (`RUNTIME_AUTOMATION_OPS` + `requestAutomationRuntime`, timeout 45с — retry идёт тем же путём, синхронный submit быстрый).
- GUI: `Projects.vue:27,49,78` (Cancel/terminal/store), store-паттерн; i18n automation-ключи.

## 4. Required design

```text
executor.retryFailed(runId):
  run = getRun else 404; terminal? {completed,partial,failed,timed_out} else 409;
  failedProfiles = tasks[failed|timed_out].profileIds (dedupe);
  пусто -> 409 NO_RETRYABLE_TASKS;
  profiles существуют? нет -> 409 RETRY_PROFILE_MISSING + details.profiles;
  snapshot = JSON.parse(run.manifest_snapshot) (тот же объект);
  newRun = this.submit({snapshot, profileIds: failedProfiles, maxParallel: run.max_parallel});
  проставить retried_from_run_id=newRun.id<-run.id (в create или UPDATE сразу после;
    create-сигнатуру не ломать — отдельным UPDATE в той же операции, транзакционно
    где возможно);
  return newRun (DTO как у create).

POST /runs/:runId/retry -> 201 run-DTO (та же форма, что create) + поле retriedFrom? —
  DTO рантайма: добавить retried_from_run_id как есть (snake, как остальные поля
  DTO? проверить стиль dto() — следовать ему); CP-сериализатор — по существующему
  run-сериализатору + поле.

GUI: hasRetryable = tasks.some(failed|timed_out) && terminal && !cancelled;
  кнопка рядом с Cancel-зоной (только когда видна история рана); после успеха —
  toast + переход/обновление к новому рану (как делает create-путь — переиспользовать).
```

## 5. Requirements

Функциональные:

1. Ран partial с 2 failed из 5 → retry создаёт ран ровно на 2 профиля, snapshot байт-идентичен, maxParallel наследован, `retried_from_run_id` проставлен.
2. Матрица guards: несуществующий → 404; running/queued/cancelled → 409; all-ok completed → 409 NO_RETRYABLE_TASKS; удалённый профиль → 409 RETRY_PROFILE_MISSING + details.
3. Повторный POST → второй новый ран (неидемпотентность задокументирована + тест двух вызовов).
4. Retry-of-retry работает естественно (`retried_from` = непосредственный родитель; цепочек специально не строим).
5. Миграция: pre-колонки БД → колонка есть, старые строки NULL, второй проход no-op.
6. GUI: кнопка видна только при hasRetryable; клик → новый ран + toast.
7. Executor сам не ретраит (grep-контроль: новых вызовов retryFailed внутри executor/tick нет — только роут).

Нефункциональные:

- Новый ран идёт обычным путём (lease, concurrency, отмена) — никаких спецрежимов.
- Без новых npm-зависимостей; без новых таблиц.

## 6. API/DB/security contracts

API: `POST /api/automation-runtime/runs/:runId/retry` → 201 (+404/409); `POST /api/v1/runs/:runId/retry` (сессия+CSRF) с теми же кодами 1:1. GUI — кнопка+toast.

DB: `+retried_from_run_id TEXT NULL` (без FK). Rollback кода безвреден (колонка игнорируется).

Security: retry — мутация (создание) → CSRF как у cancel; профили — только свои runtime (существующая изоляция); details — только UUIDs; audit создание рана как у create (тот же путь — бесплатно).

## 7. Implementation plan

1. [x] **Миграция + queries**: колонка + `create`-цепочка (retried_from) + unit (pre-схема, NULL, no-op).
2. [x] **Executor**: `retryFailed` (guards, submit, происхождение) + unit-матрица (§5 пп.1–4 + grep-контроль п.7).
3. [x] **Runtime route + gateway op + CP route/mapping** + интеграция (201-форма, пустое тело, UUID, CSRF, codes/details).
4. [x] **GUI**: кнопка + store + i18n×3 + видимость-условие.
5. [x] **Docs**: `API.md`×3 (семантика, коды, неидемпотентность), `DATABASE.md` (колонка), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Аддитивная колонка, backup-гейт не нужен, integrity после (паттерн). Rollback — код мимо колонки (старые данные целы; retried_from теряется только у новых — приемлемо, строкой в CHANGELOG).

## 9. Verification

```bash
npx vitest run tests/unit/automation-retry.test.js tests/unit/automation-v1.test.js
npx vitest run tests/integration/control-plane-automation-v1.test.js tests/integration/control-plane-error-contract.test.js
npm run lint
npm --prefix gui run build
```

Имена — рекомендация. Docker smoke не требуется. Pre-existing — через `git stash`. Отдельно: `grep -rn "retryFailed" src/services/ src/scheduler/` показывает только определение + роут (автовызовов нет).

### Re-proof архитектора (2026-10-15, собственный прогон + diff-review)

- 6 файлов §9 — **109/109**; `npm run lint` — **0 errors / 43 warnings** (= baseline); `gui build` — **PASS** (11.06с) собственным прогоном.
- Миграция аккуратная (ADD COLUMN до rebuild + безусловный ensure, integrity-тексты); `retryFailed` идёт единственным `submit`-путём;_holder'ов и новых writer-путей нет; HTTP-контракты run-now/cancel не дрогнули (их тесты без правок).
- Осознанное отклонение §5 п.2/§6 (зафиксировано здесь, не разработчиком): `details.profiles` не пробрасывается — frozen-контракт `stable()` (`automation-runtime.js:16-23`, WMM-20260930-01 §4.1/§4.2: «только fixed safe message and stable code») вскрывать ради nice-to-have списка архитектор запретил; 409 несёт читаемый текст, UI его показывает. Коды/статусы — как в TASK.
- `executor` держит один raw `prepare` (проверка существования профилей) вместо query-слоя — принято как локальное исключение (одноразовый `SELECT 1`, рядом нет подходящего хелпера; перенос создал бы шум).

## 10. Acceptance criteria

1. §5 пп.1–7 — покрыты тестами, все зелёные.
2. Соседи (executor/scheduler/CP-runs/GUI-projects) — без новых падений.
3. `npm run lint` — 0 errors, warnings = baseline; `gui build` — PASS.
4. Grep-регресс п.7 + отсутствие новых writer-путей мимо submit.
5. Документация §7 п.5 присутствует; дальше — чат-кнопка/прочее (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование авто-ретраев/ретрай-политик — стоп (запрет в коде).
- Требование мутировать исходник/дописывать таски в него — стоп (иммутабельность).
- Требование идемпотентного повтора — стоп (как create; чат-confirm позже).
- Требование частичного выбора тасков — стоп (все неуспешные целиком).
- Требование retry cancelled-рана — стоп (намерение пользователя).
- Живой второй submit-путь в обход `submit()` — пересмотреть scope (один путь!).
- Стоп: чат-кнопка в этом срезе, S3, billing.

## 12. Documentation requirements

`API.md`+`.en`+`.zh` (эндпоинт, семантика subset-run, коды, неидемпотентность), `DATABASE.md` (колонка + provenance-без-FK), `CHANGELOG.md` Unreleased. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. После — чат-кнопка «Повторить» строится на `retryFailed` без новой механики (зафиксировать в ToDo follow-up).

## 14. Follow-ups (не входят)

- Чат-кнопка «Повторить неуспешные».
- Retry-политика планировщика (только ручной вызов в этом срезе).
- Bulk/частичный retry.

## 15. Persistent Goal

Довести WMM-20261015-01 до green: миграция + `retryFailed` + 2 роута + gateway/CP + GUI, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261015-01 (TASK.md) до green: retried_from_run_id, executor.retryFailed (guards+submit+происхождение), POST retry (runtime+CP+gateway), GUI-кнопка с hasRetryable. Evidence: команды §9 зелёные (§10 пп.1-4), grep-контроль автовызовов пуст, доки §7 п.5. Границы §2/§11 нерушимы (без авто-ретраев/мутации исходника/идемпотентности/частичного выбора, один submit-путь). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
