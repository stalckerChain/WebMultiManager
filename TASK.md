# TASK — WMM-20261014-04: Telegram-кнопки управления (порт MM P-4, срез 3)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review; ToDo P-4 закрыть при коммите) |
| Baseline | `ae811a0` on main (missed-policy COMPLETED, pushed) |
| Scope | Callback-кнопки: missed выполнить/отклонить, старт расписания, стоп рана, детали/что-упало текстом + команда /missed. Без повтора неуспешных, без новых сущностей/миграций, без GUI/CP |
| Architecture | `callback_query` в том же getUpdates-цикле; действия — in-process через общую логику с HTTP (без self-HTTP, как в MM): вынос run-now и holder живого executor; re-pend missed — in-place reset времени (иначе классификатор тут же снова скипнет); все действия идемпотентны с проверкой состояния |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

MM P-4/ТЗ-9 (остаток `ToDo.md:31-36`): управление из чата — missed «Выполнить/Отклонить», старт расписания, Run, дублировать/повторить, стоп, детали, «что упало»; общая логика вынесена из HTTP-хендлеров, контракты HTTP не меняются.

Состояние wmm (проверено 2026-10-14): срезы 1–2 дали отправку, цикл входящих, 3 команды; missed-политика дала `skipped` + `getByStatus`. Control-пути in-process: `executor.cancel(runId)` (`automation-v1-executor.js:672-692`, живой инстанс — router-local singleton в `automation-runtime.js:128`, наружу не торчит); run-now создаёт pending occurrence инлайном в роуте (`automation-runtime.js:416-444`, затем обычный offer); `_runTask` опрашивает `cancel_requested` в полёте (`:654`, DB-флаг работает с деградацией); tick-классификация скипает `planned < now-60с` без run (`scheduler-v1-integration.js:140-156`).

Критическая находка (зафиксировать решением): re-pend missed in-place обязан сдвигать `planned_start_at/scheduled_for` на now — иначе классификатор следующим тиком снова скипнет (время старое). Поэтому execute = reset времени + `attempt_count+1`, не голый статус-флип.

Состав кнопок (решение пользователя 2026-10-14): missed выполнить/отклонить, старт расписания, стоп рана, детали и что-упало текстом. Повтор неуспешных — вне среза (нужна retry-механика).

Цель: чат — полноценный пульт чтения+точечных действий; двойные тапы и гонки безопасны.

## 2. Scope

In scope:

- `allowed_updates` += `callback_query`; формат данных `action:targetId` (≤64 байт Bot API; UUID влезают: `mr:<uuid>` missed-run, `md:<uuid>` missed-dismiss, `sr:<uuid>` schedule-run, `rs:<uuid>` run-stop, `rd:<uuid>` run-details, `rf:<uuid>` run-failed). Строгая валидация формата; мусор → answer + игнор.
- На каждый callback: обязательный `answerCallbackQuery` (пустой чужим — без текста; своим — короткий тост ≤200 символов о результате) + снятие клавиатуры (`editMessageReplyMarkup` пустой) после терминального действия + сообщение-результат где уместно.
- Действия (идемпотентны, сначала проверка состояния, иначе тост «уже обработано»):
  - `mr`: occurrence существует + `skipped` + `run_id` NULL → in-place reset (status→pending, planned=scheduled=now, attempt+1) → обычный offer; иначе тост.
  - `md`: ack (уже терминален, БД не трогаем) + снять кнопки.
  - `sr`: общий хелпер создания pending occurrence (вынесен из run-now роута; роут переведён на него без смены поведения) → тост «запущено».
  - `rs`: общий cancel через holder живого executor (null → тост «недоступно», fail-soft).
  - `rd`/`rf`: текстовые ответы (клетки до 30 / только упавшие) новым сообщением.
- Кнопки вешаются на: proactive skipped-сообщение (агрегат на schedule: ≤5 occurrences с кнопками + счётчик остальных), ответы /status (per-schedule [Старт], per-active-run [Стоп]), финишные failed/partial ([Детали] [Что упало]).
- Proactive skipped-уведомление: новое событие `occurrences.skipped {scheduleId, skippedIds[]}` из tick-классификации (там уже группировка по schedule); нотифаер шлёт 1 сообщение на schedule (≤5 кнопок-пар + «…и ещё N»).
- Команда `/missed`: список skipped ≤10 с кнопками (на случай пропущенного уведомления).
- Рефакторы без смены поведения: вынос run-now создания в scheduler-хелпер (роут regression-тестами), holder активного executor (`setActiveExecutor` в lazy `getExecutor` роутера + `getActiveExecutor` для нотифаера; тесты сбрасывают holder).
- Тесты (§7) + доки (`API.md`×3, `CHANGELOG`).

Out of scope (строго, с причинами):

- Повтор неуспешных (retry-механики нет — отдельная задача).
- Новые таблицы/миграции/настройки/GUI/CP-пути — ничего.
- Удаление/редактирование текстов сообщений (только снятие клавиатуры + новые сообщения — история сохраняется).
- i18n бота (RU как в срезе 2).

## 3. Confirmed current state

- Цикл: `_pollLoop`/`_getUpdates`/`abortableSleep`/backoff/401-halt/de dup update_id/stranger-игнор (`telegram.js`, срез 2). `allowed_updates=["message"]` — расширить.
- Роутер команд: `commands.js` (read-only фасад, truncate 4000) — кнопки добавляют колбэк-ветку рядом (команды не трогать).
- Run-now тело (`automation-runtime.js:416-444`): сборка occurrence + `createOccurrences` + 201 + UNIQUE-конфликт 409 — вынести сборку как есть в хелпер (`scheduler-v1.js`, рядом с queries), роут — тонкая обёртка.
- Cancel: `executor.cancel` (`:672-692`); holder'а нет — создать; `getExecutor` lazy (`automation-runtime.js:128`) — регистрация там.
- Missed reset: аналогов нет (новая UPDATE в `createSchedulerV1Queries`: `status→pending, planned=scheduled=now, attempt+1 WHERE id AND status='skipped' AND run_id IS NULL` — условный апдейт = атомарная идемпотентность, вернуть changes).
- Occurrence-чтения: `getOccurrence`, `getByStatus('skipped')` существуют.
- Finish-сообщения среза 1 (куда вешать [Детали]/[Что упало]) и /status-ответы среза 2 (куда вешать [Старт]/[Стоп]) — точки крепления известны.

## 4. Required design

```text
getUpdates: allowed_updates ["message","callback_query"].
callback_query: chat allowlist (чужой -> пустой answer + лог chatId, дальше игнор);
  data =~ /^(mr|md|sr|rs|rd|rf):[0-9a-f-]{36}$/i иначе answer-пусто + игнор;
  answerCallbackQuery ВСЕГДА первым (спиннер), затем действие, затем
  editMessageReplyMarkup (снять клавиатуру) +/ result-message.

Действия (каждое: перечитать состояние -> действовать/тост):
  mr(occId): resetSkipped (условный UPDATE, changes==1 -> тост «запущен через
    обычный offer»; changes==0 -> тост «уже обработан»).
    КЛЮЧ: re-pended planned=now проходит grace — следующим тиком НЕ скипается
    (регресс-тест: прогнать классификатор поверх re-pended -> остаётся pending).
  md(occId): тост «отклонено», снять кнопки (БД не трогаем).
  sr(schedId): shared createManualOccurrence (вынесен из run-now) -> тост;
    несуществующее расписание -> тост.
  rs(runId): holder = getActiveExecutor(); null -> тост «недоступно»;
    иначе shared cancel (тот же код, что роут) -> тост по исходу
    (terminal уже -> «уже завершён»).
  rd/rf(runId): текст клеток (<=30) / упавших -> НОВОЕ сообщение (не edit).

Уведомление skipped (notifier, событие occurrences.skipped из тика):
  1 сообщение/schedule: «Пропущено N: ...» + <=5 пар кнопок [▶ Вып.|✖ Откл.]
  + «…и ещё N». /missed: skipped <=10 с теми же кнопками.
```

## 5. Requirements

Функциональные:

1. Тап «Выполнить» → occurrence pending с now-временами, attempt+1; следующий тик его НЕ скипает (тест), offer подхватывает (flow-тест до offer или пометка границы).
2. Двойной тап «Выполнить»/«Отклонить» → второй раз тост «уже обработан», БД не меняется (тест дабла).
3. «Старт» расписания → новая pending occurrence (тот же_row что run-now; роут-регрессия зелёная).
4. «Стоп» живого рана → cancel через общий код (stub-holder в тестах); holder null → тост, без исключений.
5. «Детали»/«Что упало» → текст ≤4000, клетки ≤30; без секретов (grep-тесты как в срезах 1–2).
6. Чужой callback → ноль действий, пустой answer, лог только chatId.
7. Мусорный data → answer + игнор, цикл жив.
8. `/missed` при пустых skipped → «пропущенных нет», без кнопок.
9. Proactive skipped: 1 сообщение/schedule, ≤5 пар кнопок, остаток счётчиком.

Нефункциональные:

- Все действия идемпотентны и TOCTOU-безопасны (условные апдейты/перечитывание).
- Рефакторы run-now/holder не меняют HTTP-поведение (существующие тесты зелёные без правок, кроме явно разрешённых).
- Ноль новых npm-зависимостей; миграций нет.

## 6. API/DB/security contracts

API: Bot API +`answerCallbackQuery`/`editMessageReplyMarkup` (тот же константный хост). Внутренних HTTP-путей нет (без self-HTTP). GUI/CP без изменений.

DB: +1 UPDATE-хелпер (условный, §4) и чтение — в query-слое; миграций нет.

Security:

- Auth = allowlist (команды и колбэки одинаково); чужим — пустой answer (оракула нет).
- Callback-data — только `action:UUID`, строгий regex; id врага не подсунуть (проверка существования + состояния + принадлежности своему runtime-БД — per-user изоляция как везде).
- Состояние перепроверяется в момент действия (дабл-тап/гонка с GUI-оператором безопасны).
- Кнопки не несут секретов (id only); ответы — allowlist как в срезах 1–2.
- Audit: runtime-лог действий с ids (кто — chat_id из allowlist).

## 7. Implementation plan

1. [x] **Query**: условный reset-хелпер skipped→pending в `createSchedulerV1Queries` + unit (changes 1/0, времена=now, attempt+1, чужой статус не трогает).
2. [x] **Shared**: вынос run-now сборки в хелпер + holder executor (`set/getActiveExecutor`, регистрация в lazy `getExecutor`, сброс для тестов).
3. [x] **Callback-ветка**: allowed_updates + parse/validate + answer-first + stranger-молчание + снятие клавиатуры.
4. [x] **Действия**: mr/md/sr/rs/rd/rf по §4 (тосты ≤200, идемпотентность) + proactive skipped + `/missed`.
5. [x] **Крепления**: кнопки на finish/статус/missed-сообщениях (≤5 пар + счётчики).
6. [x] **Тесты**: parse/validate, дабл-тапы, re-pend-не-скипается, shared-run-now ( + роут-регрессия без правок), stop через stub-holder и null-holder, caps 30/4000, чужие/муcop, /missed пусто/полно, proactive-агрегат. Мок fetch (4 endpoint), фейковые часы. Живой сети нет.
7. [x] **Docs**: `docs/API.md`+`.en`+`.zh` (кнопки/действия/форматы data), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет. Rollback — удаление ветки/действий (срезы 1–2 шлют и отвечают как раньше; кнопки в старых сообщениях дадут «уже обработан»/тишину — Telegram покажет пустой answer, приемлемо). Состояния кнопок нигде не персистятся.

## 9. Verification

```bash
npx vitest run tests/unit/notify-buttons.test.js tests/unit/notify-telegram.test.js tests/unit/notify-commands.test.js tests/unit/scheduler-v1.test.js
npm run lint
```

Имена — рекомендация. Docker smoke/gui build не требуются (сеть — моки; GUI/CP не тронуты, HTTP-контракты — регрессией). Pre-existing — через `git stash`. Отдельно: callback-data всех кнопок матчится строгим regex (тест на каждую кнопку из кода — генерировать кнопки только через один builder!). Кнопки строить ТОЛЬКО через `buildButton(action, id)`-хелпер (единая точка формата).

### Re-proof архитектора (2026-10-14, собственный прогон + diff-review)

- §9-набор + соседи (automation-v1, scheduler-missed): **131/131**; кластер scheduler+notify+CP разработчика — 217 без регрессий (проверен составом, полный suite — по stash-сравнению разработчика: 12 failed = baseline + известный proxy-флейк).
- `npm run lint` — **0 errors / 43 warnings** (= baseline); grep-гейты (egress/builder/db-handle/секреты) чисты собственным прогоном.
- Shared-рефакторы (run-now хелпер, executor-holder) HTTP-поведение не меняют — их тесты без правок зелёные; holder замыканием на роутер (без глобального загрязнения), bootstrap-wiring под try/catch.
- Ревью-фикс (снятие клавиатуры при успехе mr): код + 2 теста + доки в 3 языках; дабл-тап безопасен условным UPDATE. Нюанс принят сознательно: успех/дабл различаются по тексту тоста (связь зафиксирована тестами — переформулировка тоста уронит тест видимо, а не тихо).
- `requestCancel` возвращает строку в любом исходе (терминал → «Уже завершён», нет id → «Ран не найден») — ветка «недоступно» только при null-holder. Всё по §4.

## 10. Acceptance criteria

1. §5 пп.1–9 — покрыты тестами, все зелёные.
2. HTTP run-now/cancel поведение 1:1 (их тесты без правок).
3. `npm run lint` — 0 errors, warnings = baseline.
4. Grep-регрессы (секреты/egress/db-хендл у команд) чисты.
5. Документация §7 п.7 присутствует; P-4 закрывается целиком (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование повтора неуспешных — стоп (нет retry-механики, решено).
- Требование мутаций сверх §4 (удаление/правка профилей из чата и т.п.) — стоп.
- Требование self-HTTP из нотифаера в свой runtime — стоп (только in-process).
- Требование кнопок в GUI — стоп (чат-only).
- Живой Telegram в тестах — стоп.
- Второй writer occurrence-статусов вне query-слоя — пересмотреть scope.
- Стоп: персист состояний кнопок, редактирование текстов сообщений (только снятие клавиатуры).

## 12. Documentation requirements

`docs/API.md`+`.en`+`.zh` (все кнопки: вид/данные/действия/тосты, /missed, дабл-тап семантика, чего нет — повтора); `CHANGELOG.md` Unreleased. `DATABASE.md` не трогать (схема неизменна). Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Владелец на стенде: пропуск → сообщение с кнопками → «Выполнить» → ран создаётся обычным offer-путём; дабл-тап безопасен. Live-пруф — за владельцем, не блокер кода. P-4 после этого закрыт целиком.

## 14. Follow-ups (не входят)

- Retry неуспешных (новая механика).
- i18n бота.
- Кнопки в GUI.

## 15. Persistent Goal

Довести WMM-20261014-04 до green: callback-ветка + 6 действий + крепления + /missed + shared-рефакторы, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-04 (TASK.md) до green: callback_query-ветка (answer-first, строгий data-формат через единый builder), действия mr/md/sr/rs/rd/rf по §4 (идемпотентно, с перепроверкой состояния), proactive skipped + /missed, shared run-now + executor-holder без смены HTTP-поведения. Evidence: команды §9 зелёные (§10 пп.1-4), grep-регрессы чисты, доки §7 п.7. Границы §2/§11 нерушимы (без повтора/мутаций-сверх/self-HTTP/GUI, без живой сети). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
