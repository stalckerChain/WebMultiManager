# TASK — WMM-20261011-06: Account-setup как v1-catalogue проект (редизайн без stAuto0)

| Field | Value |
|---|---|
| Status | CANCELLED — решение владельца 2026-10-11: bulk-создание профилей не нужно, восстанавливать не будем. Работа по срезу не начиналась (вердикт §14.1 не выносился). Тело ниже — контекст, не план. |
| Baseline | `dffbb32` on main (close WMM-20261011-05 probe isolation) |
| Scope | Восстановить bulk account-setup (`create`, затем `distribute`) поверх v1-движка: привилегированный write-контракт доверенной автоматизации (создание профилей + назначение полей из процесса проекта), secret-гигиена пароля, прогресс через task-лог, визард в UI. Python-логика — операторским catalogue-проектом (контент вне репозитория); платформа даёт контракт, пример-скелет манифеста и UI |
| Architecture | Инверсия старого пути: раньше сервер спавнил чужой stAuto0-скрипт (`cwd=~/AI/stAuto0`, `MM_TOKEN` в env, журналы на fs, операции в памяти). Теперь — обычный доверенный проект каталога (`main.py --webmm-context-file`, snapshot-pin, lease, лог, cancel/timeout даром), а сервер добавляет ровно недостающее: узкий привилегированный канал записи + политику секретов. Никакого spawn-from-server, журналов и токенов в env |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Что умерло в slice 2 (факты, восстановлены из `f9783f7~1`):

- `POST /api/account-setup` (`mode: create` — count ≤500, start_number, timezone, Zerion `extension_id` + пароль + `assign_emails`; `mode: distribute` — до 500 `profile_ids`) → спавн `stAuto0/scripts/setup_accounts.py` (`python.exe`, `cwd=stAuto0`, `MM_TOKEN`/`MM_PORT` в env, payload в stdin, прогресс — stdout JSONL, журналы `stAuto0/config/account_setup/*.json`, операции — in-memory Map, `GET /:id` poll, `POST /:id/stop`).
- GUI `AccountSetupModal.vue` (пикер расширения, suggested `start_number` по `auto_NNN`-максимуму, пароль, прогресс-пул).
- Python через localhost-колбэки создавал профили и раздавал email (точный протокол Python-стороны — вне репозитория, невосстановим отсюда).

Что живо и переиспользуется: `acquireProfileSlot`/reservation (`internal.js`, slot-queue 10-04), extensions valid+enabled allowlist, v1 runs (submit/logs/cancel/timeout/lease/snapshot-pins), `Schedules/Projects` UI-паттерны.

Разрыв: v1-автоматизации намеренно не дают серверных секретов и мутаций (TS §14: строго необходимый контекст). Bulk-создание без привилегированной записи невозможно — это и есть ядро среза: узкий, аудируемый write-контракт только для доверенных catalogue-проектов.

## 2. Scope

In scope (порядок §7):

- **A. Write-контракт** (`automation-runtime` + executor): доверенный процесс проекта может запросить у рантайма строго: `profile.create` (name по `auto_NNN`-аллокатору сервера, timezone/locale из валидированного конфига), `profile.setFields` (whitelist полей: email/пароли-аккаунтов — список зафиксировать при реализации по TS §10.5, seed/private-key — никогда), `reservation.acquire/release` (существующий slot-механизм). Канал — тот же защищённый context/обратный вызов, что CDP-контекст (0600-файл/`--webmm-context-file` расширение, не env, не argv — решение при реализации, без новых секретов в `ps`). Каждый вызов — audit-запись (кто/что/когда, без значений). Всё остальное API процессу недоступно (нет токена — как сейчас).
- **B. Secret-гигиена**: пароль unlock/аккаунтов идёт только через валидированный project-config → context-файл 0600 → стирается в `finally` (паттерн TS §14); запрет попадания в run.log (redaction-гейт тестом: `grep` лога после прогона), в snapshot-ответы API, в WS-events; в БД — только необходимость (решить: хранить ли вообще; предпочтительно нет — пароль живёт время операции).
- **C. Прогресс**: per-account прогресс — через task-лог tail (существующий `log` endpoint) + парсинг `account_name/stage` строк executor'ом в task-метаданные? Решение при реализации: минимум — структурированные stage-строки в логе + UI-пул лога; без новых таблиц, если хватает.
- **D. Catalogue-скелет**: `docs/`-пример `project.json` + `main.py`-скелет account-setup проекта (контракт контекста, стадии, коды выхода) — как операторская документация, НЕ исполняемый код в `/automation` (каталог — владение оператора).
- **E. UI-визард**: модалка создания (`count/start_number/timezone/extension/password/assign_emails` — поля 1:1 со старым modal) → submit v1-run → монитор (стадии из лога, cancel) → финиш. Distribute-режим — вторым этапом внутри среза только если create закрыт и owner подтверждает (§14.1); иначе вынести.
- Тесты: unit (контракт allow/deny-матрица, secret-redaction лога, audit-строки), integration (create N=3 живьём: профили созданы серверным аллокатором, пароль нигде, lease held, cancel mid-run чистит), live smoke на стенде.
- Доки: `docs/API.md` (write-контракт + секреты), операторская дока проекта-скелета, `CHANGELOG.md`.

Out of scope (строго):

- сам Python-контент `setup_accounts.py` (пишет оператор по скелету D — вне репозитория и приёмки);
- произвольные серверные мутации из автоматизации (только whitelist A);
- хранение seed-phrase/private keys (запрет TS §10.5 — без исключений);
- distribute-режим — только после create + вердикт §14.1 (иначе follow-up);
- перепроектирование setup-reservation (жив и достаточен);
- cron/арбитр/БД-механика, WS-push, revoke.

## 3. Confirmed current state (code references — проверять на baseline перед правками)

- Удалены slice 2: `api/account-setup.js` (spawn/journal/operations-Map), `AccountSetupModal.vue`, `api/internal-runs.js` (часть колбэков), `config/stauto0-config.js`.
- Живо: `acquireProfileSlot` + `releaseSetupReservationsForOwner` (`api/internal.js:11-17,159-177`, экспортируется), slot-queue (`services/profile-slot-queue.js`), extensions allowlist, v1 executor (`submit/queries/cancel`, caps константами, lease), context-file паттерн (`--webmm-context-file`, 0600, `finally` — строки зафиксировать при реализации).
- Старая валидация (ориентир полей, не код): `validate.js:130-141` (`accountSetupSchema`: create count 1-500/start_number/timezone 1-100/extension_id/password 1-500/assign_emails; distribute profile_ids UUID ≤500).
- Старый modal (ориентир UX): suggested start по `auto_NNN`-max, Zerion-пикер по enabled, пароль очищается в UI после финиша (`form.password=''`).
- TS границы: §10.5 (секреты), §14 (минимум контекста, 0600, finally), §11-12 (прокси/расширения), §17 (auth на каждый вызов — процесс без токена, авторизация = сам факт доверенного запуска + audit).

## 4. Required design

### 4.1 Write-канал (сердце среза)

```text
trusted run --(context file 0600, рядом с CDP-контекстом)--> runtime broker:
  profile.create { nameHint?, timezone, locale } -> { profileId } (имя аллоцирует СЕРВЕР: auto_NNN max+1, атомарно)
  profile.setFields { profileId, fields⊂whitelist } -> ok (whitelist §2A; значения — только из валидированного конфига запуска)
  reservation.acquire/release (существующий механизм, ownerId = runTaskId)
любой иной вызов -> отказ + audit; audit каждого вызова (без значений полей)
```

- Никакого bearer-токена процессу (граница 07-01/09-03 не меняется); авторизация — «этот процесс = этот доверенный run» (контекст уже это доказывает для CDP).
- Rate-limit/validator на каждый вызов (count ≤500 суммарно на run — анти-абуз аллокатором).
- Whitelist полей фиксируется в коде константой + тест allow/deny; расширение — только код-ревью, не конфиг.

### 4.2 Секреты

```text
UI password -> POST /runs config (TLS) -> валидация -> context-файл 0600
  -> процесс читает -> finally: shred файла; run.log: redacted (***)
  -> API/WS/БД: пароля нет нигде (assert'ы)
```

- `assign_emails`/аккаунтные пароли — та же труба. Seed/private keys — reject на валидации конфига.

### 4.3 Прогресс и завершение

- Стадии `queued → creating(N/M) → assigning → completed/partial/failed` — строками в task-лог (формат зафиксировать) + агрегация executor'ом в task.status/error_code по существующим правилам; cancel mid-run — существующий graceful→kill + cleanup слотов (проверить живьём).
- UI пулит лог/status (паттерн Runs UI, без нового WS).

## 5. Functional / non-functional requirements

- Create N=3 живьём: 3 профиля `auto_K..K+2` созданы серверным аллокатором (атомарно, без дублей при повторе), timezone/locale применены, Zerion-гейт (disabled → отказ до запуска), пароль отсутствует в логе/API/WS/БД (grep-assert), lease held весь run, heartbeat alive, грант released.
- Distribute — только по §14.1 (иначе срез закрывается на create + follow-up).
- Отрицательные: недоверенный/некаталог-процесс каналом не обладает (архитектурно — не вызывается); whitelistнарушение → отказ+audit; count>500 → 400; повтор submit (Idempotency-Key/тот же конфиг) не дублирует профили (аллокатор идемпотентен по runId — решение при реализации).
- Perf: аллокатор — одна транзакция; audit — best-effort (не валит вызов).

## 6. Migration and rollback

Схема: только если понадобится audit-таблица — предпочтительно БЕЗ неё (audit в лог, как сейчас `audit()`); если таблица — аддитивная миграция. Rollback = revert + удаление скелета из доков (каталог оператора не трогаем — его там и нет).

## 7. Implementation plan (пошагово, порядок обязателен)

1. [ ] **Вердикт §14.1** (create-only vs +distribute) — до кода, с владельцем.
2. [ ] **Write-контракт A** (broker + allow/deny + audit) + unit-матрица.
3. [ ] **Секреты B** (труба + redaction-гейты) + negative-тесты.
4. [ ] **Прогресс C** (формат стадий + агрегация, без новых таблиц если хватает).
5. [ ] **Скелет D + UI E** (визард + монитор + i18n).
6. [ ] **Smoke live** (create N=3 + cancel + distribute-если-вердикт) + доки + CHANGELOG.
7. [ ] **Проверки §8.**

## 8. Verification

```bash
npx vitest run tests/unit tests/unit/scheduler-arbiter.test.js tests/integration/control-plane-provisioner.test.js
npm run lint
npm run build --prefix gui
```

Плюс живой smoke на approved host (образ с пересборкой): create-mode end-to-end §5 + secret-grep лога/БД + cancel-mid-run + (distribute по вердикту).

## 9. Acceptance criteria

1. Write-allow/deny матрица green; вне-whitelist вызовы невозможны архитектурно (не флагом).
2. Пароль нигде кроме 0600-контекста времени операции (grep-asserts по логу/API/WS/БД).
3. Live create N=3 по §5 (аллокатор, Zerion-гейт, lease, cancel, audit без значений).
4. Suites PASS (кроме pre-existing), lint 0, build PASS, живой smoke PASS.
5. Distribute: либо закрыт живьём, либо вынесен follow-up вердиктом §14.1.

## 10. Risks and stop conditions

- Привилегированная запись из автоматизации — самый чувствительный контракт проекта: любое расширение whitelist сверх §2A — стоп с security decision владельца, не молча.
- Аллокатор `auto_NNN` при конкурентных runs — только транзакцией; дубль имени = блокер приёмки.
- Пароль в любом персистентном месте (лог/снапшот/БД/WS) = блокер приёмки, чинить до green.
- Python-контент пишет оператор: скелет D обязан быть исполняемо-точным (версия протокола контекста!), иначе acceptance висит — скелет тестируется фикстурным main.py в smoke.
- Стоп: требование токена процессу, seed-ключи, схема сверх audit-аддитива, смена executor/grant-протокола.

## 11. Documentation requirements

`docs/API.md` (write-контракт, секреты, стадии), операторская дока скелета (контекст/коды выхода), `CHANGELOG.md`. SLO нет.

## 12. Definition of Done

Все критерии §9 с evidence. Bulk-setup снова работает — без единой stAuto0-строки, с секретами чище, чем было.

## 13. Follow-ups (не входят)

- Distribute (если вердикт create-only); periodic revalidation; revoke; WS-push; CP-теги-добивки; probe/profile-path/ключи; capacity; deploy hardening.
- Удаление старого `profiles.setup.*` i18n (если orphan после E — проверить).

## 14. Open questions (закрыть ДО кода, решения — в evidence)

1. **Вердикт: create-only vs create+distribute в этом срезе** (рекомендация: create-only — distribute тянет email-политику).
2. Точный whitelist `setFields` (старт: email, account-пароли, timezone/locale через create; остальное — нет).
3. Идемпотентность аллокатора при повторе submit (ключ — runId; подтвердить).
4. Хранить ли пароль где-либо после операции (рекомендация: нет).

## 15. Persistent Goal

Довести WMM-20261011-06 до green начиная с вердикта §14.1: узкий write-контракт, чистая secret-труба, живой create N=3 с grep-доказательствами, скелет для оператора. После failure — конкретный шаг, не отчёт. Стоп только при расширении whitelist, секрете в персистентности, требовании токена процессу или схеме сверх аддитива.
