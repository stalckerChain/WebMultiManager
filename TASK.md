# TASK — WMM-20261014-02: Telegram входящие + команды (порт MM P-4, срез 2)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review; ToDo P-4с2 закрыть при коммите) |
| Baseline | `a8eb656` on main (WMM-20261014-01 COMPLETED, pushed) |
| Scope | Long-polling входящих + backoff + allowlist чужих + текстовые `/status` `/profiles` `/help` (read-only). Без кнопок, без мутаций, без missed, без GUI/CP |
| Architecture | Цикл внутри `TelegramNotifier.start()` (каркас из среза 1); команды — чистый роутер на инжектированном read-only фасаде (мутации структурно невозможны — db-хендла у команд нет); chat_id-allowlist — единственная auth |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

MM P-4/ТЗ-9 (часть `ToDo.md:31-36`): управление из чата — `/status` (статистика + до 5 последних прогонов + активные расписания, с кнопками), `/profiles` (только статусы), `/help`. В MM long polling с backoff 1→60с, allowlist chat_id (чужие — игнор), общая логика кнопок вынесена из HTTP-хендлеров.

Состояние wmm (проверено 2026-10-14): срез 1 дал каркас (`start/stop/reload`, sendMessage, дедуп, AbortController-глобал уже разрешён в eslint, `REQUEST_TIMEOUT_MS` прецедент). Данные для команд есть: раны — `createAutomationV1Queries` (есть active-список, `automation-v1.js:128`; recent-5 SELECT дописать рядом — read-only добавка в query-слой); расписания — `getActiveSchedules`/`getRecentBySchedule`/`countByStatus` (`scheduler-v1.js:395-575`); профили — `profileQueries.getAll()` (поле `status`).

Срез 2: только текстовые read-only команды. Кнопки и любые мутации — срез 3 (там общая логика с HTTP-хендлерами, как в MM).

Цель: владелец пишет боту → получает статус/профили/помощь; чужой чат — тишина; сеть только `api.telegram.org`.

## 2. Scope

In scope:

- Цикл `getUpdates` в `TelegramNotifier`: long poll `timeout=30`, `allowed_updates=["message"]`, offset = last+1, дедуп `update_id` (redelivery после рестарта), backoff ×2 от 1с до 60с со сбросом при успехе, `stop()` — abort + выход (без висящих fetch).
- 401/403 от getUpdates (битый/отозванный токен) → остановка цикла + error-лог, дальше только ручной `reload()` (не молотить 401 вечно).
- Чужие chat_id → игнор + лог только `{chatId}` (текст/username чужих НЕ логировать — там могут быть секреты).
- Новый `src/notify/commands.js`: `createCommandRouter({queries, send})`, где queries — инжектированный фасад ТОЛЬКО чтения (`listRecentRuns(5)`, `getActiveSchedules()`, `listProfiles()`); db-хендла у модуля нет — мутация структурно невозможна.
- Команды: `/status` (счётчики + ≤5 последних ранов: статус/всего/успешно/неуспешно + активные расписания), `/profiles` (running/starting списком до 30 + stopped счётчиком), `/help` (все команды с описаниями). Парсинг: trim, суффикс `@имябота` срезать, неизвестная `/команда` → короткий хинт; не-команда → молчание (не спамить).
- Язык бота — русский (i18n — follow-up, зафиксировать). Лимит сообщения 4096 (обрезка + тест).
- Тесты с моком fetch (оба endpoint): backoff-расписание (фейковые часы), offset, чужие, unknown-команда, контент /status//profiles//help на фикстурной БД, обрезка 4096, дедуп ределивери, stop-аборт, 401-остановка. Живой сети нет.
- Доки: `docs/API.md`+`.en`+`.zh` (раздел команд + allowlist-auth), `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Кнопки (`callback_query` → игнор + лог, без ответа) и любые мутации из чата — срез 3.
- Missed-слоты — нет сущности (как в срезе 1).
- GUI/CP-поверхность, WS-трансляция, новые settings-поля — не нужны командам.
- i18n бота — follow-up (строки RU-константами, место под словарь пометить).
- Регенерация токена при компрометации — процедура в API.md (BotFather + PUT-reset), кода нет.

## 3. Confirmed current state

- `src/notify/telegram.js` (срез 1): `TelegramNotifier` (db/events/fetch-инжекции), `start/stop/reload`, дедуп `runId+status` (cap 1000), `TELEGRAM_API_BASE`-константа, `REQUEST_TIMEOUT_MS=10с` + AbortController (eslint-глобал уже добавлен), обрезка ошибок 200, токен только в URL-пути sendMessage.
- `src/notify/events.js`: on/emit/off с изоляцией (командам не нужен, не трогать).
- Рантайм-запросы: `createAutomationV1Queries(db)` (`src/db/automation-v1.js:25-128`); `createSchedulerV1Queries` (`scheduler-v1.js:395-575`: `getActiveSchedules(nowIso)`, `getRecentBySchedule`, `countByStatus`); `createProfileQueries(db).getAll()` (поле `status`).
- `getUpdates`-механики в коде нет (с нуля, по Bot API: `GET .../bot<token>/getUpdates?offset&timeout&allowed_updates`).
- `chat_ids` — серверный allowlist из среза 1 (строки, `^-?\d{5,20}$`, dedup).
- Тест-инфра среза 1: моки fetch на оба endpoint — переиспользовать стиль (`notify-telegram.test.js` 19+ кейсов).

## 4. Required design

```text
start() (enabled+token): offset=null, seenUpdateIds=Set(cap 1000),
  loop: GET getUpdates?offset=&timeout=30&allowed_updates=["message"]
    (тот же AbortController-паттерн + REQUEST_TIMEOUT_MS? long poll 30с >
    10с таймаута — решить: отдельный POLL_TIMEOUT_MS=35000 для getUpdates,
    send остаётся 10с) + signal;
  success -> backoff reset; обработать batch: offset=last+1, дедуп update_id,
    stranger? игнор+лог : route(command);
  network/API-error (кроме 401/403) -> backoff min(backoff*2,60с), сон, повтор;
  401/403 -> error-лог + остановка цикла (флаг, как stop, но started=false? —
    решить: состояние 'halted', повторный старт только через reload());
  stop()/reload() -> abort + выход из сна (прервать backoff-sleep! иначе stop
    ждёт до 60с — реализовать sleep через abortable promise).

commands.js (db-хендла НЕТ):
  route(text, chatId) -> {reply} | null(не-команда):
    /status -> строки: заголовок; активные расписания (имя + next_fire, до 10);
      последние 5 ранов (project, статус, всего/успешно/неуспешно + failed-коды);
    /profiles -> running/starting: имя + статус (до 30, дальше «…и ещё N»);
      stopped: «остановлено: N»;
    /help -> список 3 команд с описаниями;
    reply = truncate(text, 4000); send(chatId, reply) — единственный egress.
  listRecentRuns(limit) — новый SELECT в automation-v1.js:
    ORDER BY created_at DESC LIMIT ? (только нужные колонки, БЕЗ manifest_snapshot —
    в нём могут быть чувствительные дефолты; allowlist колонок!).
```

## 5. Requirements

Функциональные:

1. Владелец шлёт `/status` → ответ со статистикой, ≤5 ранами и расписаниями (данные = фикстура БД в тестах).
2. `/profiles` → running/starting списком (cap 30 + остаток), stopped счётчиком.
3. `/help` → 3 команды с описаниями; неизвестная `/x` → хинт; обычный текст → тишина.
4. Чужой chat_id → ноль send, лог без текста (тест: fetch-send не зван, лог не содержит текста).
5. Рестарт-ределивери (повтор update_id) → без повторного ответа (дедуп).
6. Backoff: 1с→2→4…→60с cap, сброс после успеха (тест с фейковыми часами, без реальных снов).
7. `stop()` во время backoff-сна → немедленный выход (аборт сна, тест: stop не ждёт).
8. 401 от getUpdates → цикл встал, лог есть, новых fetch нет (тест).
9. Ответы ≤4096 символов; секретов (токен/CDP/cookies/env/proxy/profiles-paths) нет ни в ответах, ни в логах (grep-тесты).

Нефункциональные:

- Ноль новых npm-зависимостей; команды не импортируют db (проверить grep: `require.*db` в commands.js пуст).
- Backoff-сон не блокирует event loop (await), прерываем stop-ом.
- Память: seen-update_ids с cap (как дедуп среза 1).

## 6. API/DB/security contracts

API: новых settings-полей нет; Bot API используется как `getUpdates` + `sendMessage` (оба — только `api.telegram.org`, константа). GUI/CP без изменений.

DB: +1 read-only SELECT (`listRecentRuns`) в `automation-v1.js`; миграций нет.

Security:

- Auth чата = allowlist `chat_ids` (серверный конфиг; клиент выбрать не может). Чужие — игнор без оракула (одинаковое молчание на всё, кроме лог-строки с chat_id).
- Токен: только в URL send/getUpdates (требование Bot API), никогда в логах/сообщениях/ошибках (реюз тестов среза 1 + новые на getUpdates-путь).
- Команды read-only структурно (фасад без db) + allowlist колонок runs (без `manifest_snapshot`).
- Текст чужих сообщений не логируется и не хранится.

## 7. Implementation plan

1. [x] **Query**: `listRecentRuns(limit)` в `src/db/automation-v1.js` (allowlist колонок, DESC LIMIT) + unit.
2. [x] **Commands**: `src/notify/commands.js` (парсер + 3 команды + truncate 4000 + RU-строки) + unit на фикстурной БД (контент всех команд, caps, хинт, тишина).
3. [x] **Loop**: цикл getUpdates в `telegram.js` (offset/дедуп/backoff/abortable-sleep/401-halt/stranger-игнор) + unit с моком fetch и фейковыми часами.
4. [x] **Wiring**: `start()` запускает цикл при enabled+token; `stop()`/`reload()` управляют (тесты: stop во сне, reload без рестарта).
5. [x] **Docs**: `docs/API.md`+`.en`+`.zh` (команды, allowlist-auth, процедура компрометации токена), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет. Rollback — удаление цикла/команд (срез 1 продолжает слать one-way). Offset/de dup in-memory — теряются безвредно (ределивери и так дедупится).

## 9. Verification

```bash
npx vitest run tests/unit/notify-commands.test.js tests/unit/notify-telegram.test.js tests/unit/notify-events.test.js
npm run lint
```

Docker smoke/gui build не требуются (сеть — моки; GUI/CP не тронуты). Pre-existing — через `git stash`. Отдельно: `grep -rn "require.*db" src/notify/commands.js` пуст; `grep -rn "api.telegram.org" src/ | grep -v notify/telegram` пуст.

### Фактические результаты (девелопер, 2026-10-14)

- `npx vitest run tests/unit/notify-commands.test.js tests/unit/notify-telegram.test.js tests/unit/notify-events.test.js` → **50 passed** (notify-commands 14, notify-telegram 27, notify-events 9), 0 unhandled rejections, exit 0. Не в §9-наборе, но затронуты контрактом: `tests/unit/automation-v1.test.js` 25 passed (было 24, +listRecentRuns).
- `npm run lint` → **0 errors, 43 warnings** = baseline (срез 1).
- Полный `npm test` → 28 failed / 1509 passed / 11 skipped; FAIL-список (29 строк, `grep "^ FAIL"`) **идентичен** до и после изменений (baseline через `git stash push` — tracked-only, т.к. untracked не stash-ится): control-plane-automation-v1 6, profile-path 5, scheduler-arbiter 9, control-plane-profiles 4, profile-launch 1, settings-automation 1, api-real/error-contract и прочие pre-existing. Ноль регрессий.
- Grep-гейты: `require.*db` в commands.js — только в комментарии-описании гейта (кода нет); `api.telegram.org` вне notify/telegram — пусто; `manifest_snapshot`/`profile_path` в src/notify/ — только комментарии. Секреты (токен/CDP/cookies/env/proxy/paths) в ответах и логах — grep-тесты в обоих новых наборах, зелёные.
- Живой Telegram не использовался (мок fetch, фейковые часы). Live-пруф на стенде — за владельцем (DoD §13).

### Re-proof архитектора (2026-10-14, собственный прогон + diff-review)

- §9-набор + automation-v1 одним прогоном — **75/75** (50 + 25).
- `npm run lint` — **0 errors / 43 warnings** (= baseline); grep-гейты (§9) чисты собственным прогоном.
- Diff: цикл (offset/дедуп/backoff-лестница/abortable-sleep/401-halt/пол 1с), фасад без db, allowlist-колонки runs, проекция профилей id/name/status — всё по §4; `s.project_name` корректен (колонка существует).
- Полный suite перепроверять не стал: FAIL-список разработчика до/после идентичен через `git stash push` (29 строк), сфокусированные наборы + соседи зелёные — достаточно по §9.

## 10. Acceptance criteria

1. §5 пп.1–9 — покрыты тестами, все зелёные.
2. Срез 1 без регрессий (его файлы в прогоне §9).
3. `npm run lint` — 0 errors, warnings = baseline.
4. Grep-регрессы §9 чисты; токен/чужие тексты нигде в логах (тесты, не глаза).
5. Документация §7 п.5 присутствует; P-4 ждёт срез 3 (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование кнопок/мутаций из чата — стоп (срез 3).
- Требование слать в ответах manifest/CDP/секреты «для информативности» — стоп, никогда.
- Требование отвечать чужим (хоть хинтом) — стоп (молчание; иначе оракул наличия бота + спам-вектор).
- Вечный ретрай 401 — запрещён (halt + лог).
- Живой Telegram в тестах — стоп (моки; `AGENTS_COMMON.md §9`).
- Второй reader чувствительных колонок runs вне allowlist — пересмотреть scope.
- Стоп: i18n бота сейчас (строки RU, словарь — follow-up), история событий с персистом.

## 12. Documentation requirements

`docs/API.md`+`.en`+`.zh` (3 команды с примерами ответов, allowlist-auth, 401-halt, процедура компрометации токена, явные «нет» среза); `CHANGELOG.md` Unreleased. `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Владелец на dev-стенде: пишет `/status` tweaked-боту → ответ за секунды; с чужого аккаунта — тишина. Live-пруф — за владельцем, не блокер кода.

## 14. Follow-ups (не входят)

- Срез 3: кнопки + мутации из чата (общая логика с HTTP-хендлерами, как в MM).
- Missed-политика шедулера (TS §16.3) — предусловие missed-кнопок.
- i18n бота (ru/en/zh словарь).
- Task-realtime события.

## 15. Persistent Goal

Довести WMM-20261014-02 до green: цикл входящих + 3 команды + backoff/allowlist/дедуп, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-02 (TASK.md) до green: getUpdates-цикл (offset/backoff/abort/401-halt), commands.js на read-only фасаде (/status /profiles /help), allowlist чужих. Evidence: команды §9 зелёные (§10 пп.1-4), grep-регрессы чисты, доки §7 п.5. Границы §2/§11 нерушимы (без кнопок/мутаций/missed/GUI/CP, без живой сети в тестах, commands.js без require db). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
