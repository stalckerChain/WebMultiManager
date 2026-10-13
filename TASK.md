# TASK — WMM-20261014-01: Telegram-уведомления one-way (порт MM P-4, срез 1)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон §9 + diff-review; ToDo P-4с1 закрыть при коммите) |
| Baseline | `a9d8db5` on main (WMM-20261013-03 COMPLETED, pushed) |
| Scope | In-process реестр событий (2 типа) + `src/notify/telegram.js` (long polling, кнопки нет — только send) + конфиг в `system_config`/Settings + hot-reload. Без missed-слотов, без чат-команд, без GUI, без CP-поверхности |
| Architecture | Подписка поверх собственного mini-реестра (WS-broadcast wmm умеет только profile-status/log — не переиспользуется); точки эмиссии — `_finalizeRun` и `scheduler tick catch`; токен только в runtime-БД, в сеть — только `api.telegram.org`, без токена — ноль вызовов |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

MM P-4 (порт ТЗ-4 + ТЗ-9, зафиксировано в `ToDo.md:31-36`): модуль `notify/telegram.js` на raw Bot API (без npm-зависимостей), long polling с backoff 1→60с и `stop()`; конфиг `telegram_enabled/bot_token/chat_ids` в `system_config` + Settings (токен в GET не отдаётся, только `has_token`); allowlist chat_id; токен маскируется, ошибки обрезаются; без токена — ноль сетевых вызовов; hot-reload через `reload()` из PUT settings. Уведомления MM: missed-слот с кнопками, финиш прогона, провал задачи, сбой шедулера; идемпотентность по id+статус.

Состояние wmm (проверено 2026-10-14): `src/notify/` нет; WS (`src/core/websocket.js:52-80`) умеет только `status/log` профилей — шины под события ранов нет; **missed-сущности нет** (шедулер молча скипает DST-дыры, `scheduler-v1.js:211`, статуса missed нигде нет); финиш рана централизан в `_finalizeRun` (`automation-v1-executor.js:430-466`, терминальные переходы + идемпотентный ранний выход); сбой тика логируется в одном catch (`scheduler-v1-integration.js:256`); settings hot-reload прецедент — `notifyQueueConfigChanged` из PUT (`settings.js:103-104`); старт фоновых циклов — `bootstrap.js:209` (`runtimeSchedulerV1.start()`).

Срез 1 (этот TASK): только one-way уведомления о том, что существует — финиш рана (со статусом, счётчиками и списком упавших) и сбой шедулер-тика. Missed-слоты невозможны без missed-сущности (нет в wmm — отдельный срез политики), чат-команды/кнопки — срезы 2–3.

Цель: включённый токен → сообщение о каждом финише рана и каждом сбое тика; выключенный/без токена → тишина и ноль сетевых вызовов (тестом).

## 2. Scope

In scope:

- Новый `src/notify/events.js`: mini-реестр (`on/emit`, синхронный fan-out, изоляция исключений подписчиков, без хранения истории). Типы среза: `run.finished {runId, projectId, profileId?, status, totals:{...}, failedTasks:[{taskId, profileId, errorCode}]}` и `scheduler.tick_failed {error}`.
- Эмиссия: `_finalizeRun` — ровно в ветке терминального перехода (после `markRun`, до/вместе с `_drainChildren`; ранний выход для уже-терминальных НЕ эмитит — идемпотентность); tick-catch (`integration.js:256`) — эмитит и логирует как раньше.
- Новый `src/notify/telegram.js`: конфиг из `system_config` (`telegram_enabled`, `telegram_bot_token`, `telegram_chat_ids` — namespaced-имена лучше MM-оригинала, принято архитектором при ревью; хранится CSV), `start()/stop()/reload()`, long polling только как keepalive-адрес? Нет: в срезе 1 polling НЕ нужен вообще (только sendMessage) — polling-loop отложить до среза команд. Решение архитектора: срезу 1 нужен только `sendMessage` + `start/stop` как no-op-совместимый каркас (`start` валидирует конфиг, `stop` — флаг; цикл polling — срез 2). Backoff 1→60с — тоже срез 2 (нечего бэкоффить без цикла).
- Settings: GET `automation` — GET отдаёт `telegram_enabled`, `telegram_has_token`, `telegram_chat_ids`, никогда токен; PUT пишет + вызывает `reload()` (паттерн `notifyQueueConfigChanged`). Токен в БД plaintext (как `api_token` — та же граница).
- Lifecycle: старт модуля из bootstrap рядом с `runtimeSchedulerV1.start()` (только если enabled+токен, иначе no-op); `stop()` на shutdown-пути (где останавливается шедулер — проверить место, не выдумывать).
- Тесты (образцом MM-32, без живой сети — глобальный fetch мокается): конфиг (has_token, запись токена), ноль fetch-вызовов при disabled/без токена, allowlist (чужой chat — ноль send), формат сообщений (секретов нет), дедуплика (повторный финиш не шлёт — через идемпотентность `_finalizeRun` + unit дедупа по runId+status), reload() при PUT меняет поведение без рестарта, stop() останавливает отправку.
- Доки: `docs/API.md`+`.en`+`.zh` (runtime settings-поля + события), `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Missed-слоты с кнопками — нет missed-сущности в wmm (срез политики missed — отдельно, опирается на TS §16.3).
- Long polling входящих, команды `/status`/`/profiles`/`/help`, кнопки — срезы 2–3 (там своя auth-поверхность чата).
- GUI и CP-поверхность настроек — как решено в P-1: runtime settings API оператора, Settings.vue не трогать, `/api/v1/settings/*` не создавать.
- WS-трансляция событий наружу — реестр in-process only (WS-контракт не расширяется).
- Шифрование токена — как `api_token`, plaintext в per-user runtime SQLite (TS §20.4 — до внешнего production-доступа; отдельно).

## 3. Confirmed current state

- `src/core/websocket.js:52-80` — `broadcast/broadcastStatus/broadcastLog` (только profile-status/log); подписного реестра нет — не переиспользовать, не расширять.
- `automation-v1-executor.js:430-466` — `_finalizeRun`: ранний выход для терминальных (идемпотентность даром), терминальный переход через `markRun(status)` + `_drainChildren` + удаление из `running`. Точка эмиссии — сразу после `markRun` в терминальной ветке (строки ~457-463).
- `scheduler-v1-integration.js:99-` — `tick()`; `:256` — `logger.error(... 'Scheduler v1 tick failed')` — точка эмиссии №2 (рядом, поведение сохранить).
- `settings.js:40-91` — GET/PUT automation-паттерн (оба нейминга, clamp, GET без секретов — `api_token` никогда не отдаётся); `:103-104` — hot-reload вызовом наружу.
- `bootstrap.js:209` — старт фоновых циклов (`runtimeSchedulerV1.start()`); рядом стартовать telegram (проверить shutdown-путь шедулера в том же файле при реализации).
- `system_config` через `createSystemConfigQueries` (`get/set`, `src/db/queries.js:582`) — новые ключи без миграции (kv-таблица без схемы).
- Глобальный `fetch` — доступен (Node 20+, MM делал так же); новых npm-зависимостей ноль.
- Токен-маскировка в логах — прецедент: proxy credentials/CPD никогда не логируются (`AGENTS_COMMON.md §7`); тест на отсутствие токена в логах обязателен.

## 4. Required design

```text
events.js: on(type, fn) -> off; emit(type, payload) — try/catch вокруг
  каждого подписчика (чужой throw не роняет чужую доставку и эмиттера).

executor._finalizeRun: после markRun(terminal) -> emit('run.finished',
  {runId, projectId, status, totals:{total, completed, failed, cancelled},
   failedTasks:[{taskId, profileId, errorCode}]}); tasks брать из
  this.queries.getTasks(runId) (уже загружены выше по функции — переиспользовать).
  Ранний выход (уже терминальный) — БЕЗ эмита.

integration tick catch: emit('scheduler.tick_failed', {error: message-обрезок})
  + существующий logger.error без изменений.

telegram.js:
  loadConfig(db) -> {enabled: bool, hasToken: bool, token?: string, chatIds: string[]}
  start({db, events, fetch=globalThis.fetch, logger}) — no-op если !enabled||!token;
    иначе подписывается на 2 типа; stop() — отписка + флаг (отправка прекращается).
  reload() — перечитать конфиг, переподписаться/отписаться без рестарта процесса.
  send(run.finished) -> текст: статус-иконка, projectId, runId-короткий?? —
    НЕТ: runId целиком светить можно (не секрет), но короче читается; решить:
    полный runId (grep-контроль отсутствия CDP/cookies/env/token в тексте).
    Формат фиксируется тестами (снапшоты строк).
  send идёт только в chatIds из конфига (allowlist); strangers-концепта в срезе 1
    нет (нет входящих). Ошибка сети/API — лог обрезанный (первые 200 символов),
    без токена и без chat-полного дампа; throw наружу не летит (уведомления
    best-effort, рантайм не роняют).
  Дедуп: Set(runId+status), чистка при переполнении (cap 1000, FIFO) — защита памяти.
  Фиксированный endpoint https://api.telegram.org (константа модуля, не из конфига).

settings: GET automation += {telegram_enabled, telegram_has_token, telegram_chat_ids};
  PUT += telegram_enabled (bool), telegram_bot_token (строка, write-only,
  пустая = явный сброс — задокументировано),
  telegram_chat_ids (CSV-строка или массив строк-цифр — принять оба, хранить CSV);
  после успешной записи -> telegram.reload() (best-effort try/catch).
```

## 5. Requirements

Функциональные:

1. Enabled+токен+чаты: финиш рана (любой терминальный статус) → ровно одно сообщение в каждый chat_id (дедуп по runId+status).
2. Сообщение содержит статус, projectId, счётчики, упавшие таски с кодами; НЕ содержит: токен, CDP, cookies, env, proxy-credentials, profile paths (grep-тест).
3. Сбой тика → сообщение `scheduler.tick_failed` (обрезанная ошибка), шедулер продолжает тикать.
4. Disabled/без токена/пустые chat_ids → ноль fetch-вызовов (тест считает вызовы мока).
5. GET settings никогда не отдаёт токен (`has_token` bool); PUT токена отражается со следующего события без рестарта (reload-тест).
6. `stop()` → отправка прекращается (подписки сняты).
7. Исключение в чужом подписчике events.js не роняет эмит и других подписчиков.

Нефункциональные:

- Ноль новых npm-зависимостей; CommonJS; SQL только в query-слое (тут вообще без новых таблиц — только `system_config` kv).
- Уведомления best-effort: сбой отправки не меняет статусы ранов и не кидает в executor/scheduler.
- Дедуп-сет с cap (без утечки памяти на долгоживущем процессе).

## 6. API/DB/security contracts

API (runtime-internal Bearer, только settings): GET `automation` += 3 поля; PUT += 3 поля (валидация: enabled bool, token строка ≤500, chat_ids CSV/массив ≤20 чатов? — зафиксировать лимиты: токен ≤500 символов, чатов ≤20, chat_id — `^-?\d{5,20}$`). CP/GUI без изменений.

DB: изменений схемы нет (kv-ключи `telegram_enabled/telegram_bot_token/telegram_chat_ids`).

Security (outbound-поверхность — описать до реализации):

- Угрозы: (а) утечка токена в GET/логи/ошибки; (б) спам/утечка данных в чужой чат; (в) секреты ранов в сообщениях; (г) SSRF через конфигурируемый endpoint.
- Решения: (а) токен только write-path, в логах маскировка/отсутствие (тест grep по захваченным логам); (б) отправка только в allowlist chat_ids из серверного конфига (клиент чаты не выбирает — входящих в срезе нет); (в) allowlist полей сообщения (статус/счётчики/коды/id — тест на отсутствие запрещённых подстрок); (г) endpoint — константа `https://api.telegram.org`, не из конфига/входящих.
- Токен в БД plaintext = граница `api_token` (зафиксировано отклонение от TS §20.4 до внешнего production-доступа, как раньше).

## 7. Implementation plan

1. [x] **Events**: `src/notify/events.js` (on/emit/off, изоляция подписчиков) + unit (доставка N подписчикам, throw-изоляция, off).
2. [x] **Эмиссия**: `_finalizeRun` (терминальная ветка, без дабла при раннем выходе) + tick-catch; unit на моках queries (эмит ровно 1 раз; уже-терминальный — 0).
3. [x] **Telegram**: `src/notify/telegram.js` (loadConfig/start/stop/reload/send/дедуп/обрезка/константа endpoint) — fetch инжектится (дефолт globalThis.fetch).
4. [x] **Settings**: GET/PUT-поля + `reload()` вызов (best-effort) + тесты (has_token, write-only токена, сброс пустой строкой, оба формата chat_ids, clamp-лимиты, reload меняет поведение).
5. [x] **Lifecycle**: старт в bootstrap рядом с шедулером + stop на shutdown-пути (найти рядом, не выдумывать).
6. [x] **Тесты**: файл(ы) `tests/unit/notify-*.test.js` (образцом MM-32, все с моком fetch; ноль-вызовов-тест; grep-тесты секретов в сообщениях/логах; дедуп; backoff НЕ тестировать — нет цикла).
7. [x] **Docs**: `docs/API.md`+`.en`+`.zh` (settings-поля, события, границы среза), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет (kv-ключи появляются первой записью). Rollback кода — модуль не стартует, ключи в `system_config` безвредны (GET их покажет как disabled/без токена? старый код ключей не знает — GET-ответ без новых полей; приемлемо). Токен при откате остаётся в БД — стереть вручную (`DELETE FROM system_config WHERE key='bot_token'`) при остановленном writer, строкой в CHANGELOG.

## 9. Verification

```bash
npx vitest run tests/unit/notify-events.test.js tests/unit/notify-telegram.test.js tests/unit/automation-v1.test.js
npm run lint
```

Docker smoke/gui build не требуются (сеть — только моки; GUI/CP не тронуты). Pre-existing — через `git stash`, новых падений ноль. Отдельно: `grep -rn "api.telegram.org" src/ | grep -v notify/telegram` обязан быть пуст (единственная точка выхода).

### Фактические результаты (проверка архитектора, 2026-10-14, собственный прогон)

- 8 файлов §9+ — **84/84** (events 9, telegram 19→22 с супрессией тиков, emission 7, tick-emission 3, settings-telegram 13, settings-automation 5, settings-token 4, automation-v1 24).
- Соседи (scheduler-v1, bootstrap-*) — без новых падений (проверено в round 1).
- Ревью-замечания (все в scope, проверены в diff): тихие терминалы single-пути теперь эмитят (setup-fail/pre-cancel + тесты); супрессия одинаковых tick-ошибок 15 мин (`TICK_SUPPRESS_MS`, тесты с фейковыми часами); парсер chat_id — единый источник (`notify/telegram`, цикла нет); warning убран голым `catch`; drive-by `del→delete` покрыт тестом PUT-reset.
- Имена ключей `telegram_*` приняты как лучшие MM-оригинала, §4/§6 приведены к факту.
- `npm run lint` — **0 errors / 43 warnings** (= baseline).

## 10. Acceptance criteria

1. §5 пп.1–7 — покрыты тестами, все зелёные.
2. Соседи (`automation-v1`, settings-рядом, scheduler-v1) — без новых падений.
3. `npm run lint` — 0 errors.
4. Grep-регрессы: секреты в сообщениях/логах; единственная точка выхода; GET без токена (тестом, не только глазами).
5. Документация §7 п.7 присутствует; ToDo P-4 остаётся кандидатом до срезов 2–3 (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование missed-кнопок/команд/GUI в этом срезе — стоп (срезы 2–3).
- Требование CP/GUI-поверхности настроек — стоп (решено как в P-1).
- Требование шифрования токена сейчас — стоп (граница api_token, зафиксировано).
- Требование слать секреты ранов «для отладки» — стоп, никогда.
- Живой Telegram в тестах (реальный токен/чат) — стоп (только моки; тесты не ходят в прод/платные сервисы по `AGENTS_COMMON.md §9`).
- Второй writer `system_config`-ключей вне settings/telegram — пересмотреть scope.
- Стоп: WS-трансляция событий, история событий с персистом.

## 12. Documentation requirements

`docs/API.md`+`.en`+`.zh` (новые settings-поля с write-only семантикой токена, 2 события, явные «нет» среза: missed/команды/GUI); `CHANGELOG.md` Unreleased (+rollback-строка §8). `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Владелец включает токен на dev-стенде и получает одно сообщение о тестовом финише рана (ручной live-пруф — за владельцем, не блокер приёмки кода). Без токена стенд молчит (ноль egress — контролируется кодом, не файрволом).

## 14. Follow-ups (не входят)

- Срез 2: long polling входящих + backoff + allowlist чужих + команды `/status`/`/profiles`/`/help`.
- Срез 3: кнопки missed/run-управления из чата (после missed-политики).
- Missed-политика шедулера (TS §16.3) как предусловие кнопок.
- Task-realtime события (сейчас только финишный summary).

## 15. Persistent Goal

Довести WMM-20261014-01 до green: реестр + 2 эмиссии + telegram one-way + settings + lifecycle, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-01 (TASK.md) до green: events-реестр, эмиссии из _finalizeRun и tick-catch, telegram one-way (только send), settings-поля + reload, lifecycle в bootstrap. Evidence: команды §9 зелёные (§10 пп.1-4), grep-регрессы чисты, доки §7 п.7. Границы §2/§11 нерушимы (без missed/команд/GUI/CP-поверхности/WS-трансляции, без живой сети в тестах). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
