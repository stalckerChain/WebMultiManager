# TASK — WMM-20261015-02: i18n бота (ru/en/zh, язык из settings)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-15 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон 203+16 + diff-review incl. словарь целиком; ToDo i18n закрыть при коммите) |
| Baseline | `7d22b51` on main (run retry COMPLETED, pushed) |
| Scope | Словарь `src/notify/i18n.js` + ключ `telegram_lang` в settings + перевод всех user-facing строк бота (сообщения, тосты, кнопки, хинты, help). Без смены логики, без GUI, без CP-поверхности |
| Architecture | Один язык на бота из серверного конфига (chat_id ни к чему не привязан — per-chat языка быть не может); `t(lang, key, params)` с фолбэком на ru; язык читается при каждой отправке (hot без reload); комплектность проверяется тестом, а не глазами |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Follow-up P-4 срезов 1–3: все строки бота захардкожены по-русски (~27 литералов в `src/notify/*.js`: тексты финиша/тика/missed, команды, тосты действий, подписи кнопок, хинты, help). GUI держит 3 языка (ru/en/zh) — бот отстаёт.

Решение (зафиксировано архитектором — альтернативы нет): chat_id не связан ни с каким пользователем/профилем (сырые ID из allowlist), поэтому per-chat язык невозможен; единственный источник — серверный ключ `telegram_lang` (`ru|en|zh`, дефолт `ru`).

Цель: переключение ключа меняет язык всех исходящих бота; отсутствующий ключ/язык никогда не роняет отправку (фолбэк ru).

## 2. Scope

In scope:

- Новый `src/notify/i18n.js`: `STRINGS = {ru:{...}, en:{...}, zh:{...}}`, `t(lang, key, params)` (интерполяция `{name}`-плейсхолдеров; неизвестный ключ/язык → ru-значение; пустых строк нет — assert тестом).
- Ключ `telegram_lang` в runtime settings GET/PUT (`system_config`, strict enum, дефолт ru; GET отдаёт как есть).
- Перевод всех user-facing мест: `formatRunFinished`/`formatTickFailed` (telegram.js), команды+help+хинт (commands.js), тосты/подписи кнопок/missed-тексты (callbacks.js + buttons labels через вызывателей — сами подписи идут из вызывающего кода, словарь покрывает значения).
- telegram.js/commands/callbacks читают язык из конфига при каждой отправке (как токен/чаты — hot без reload; отдельного reload-механизма не нужно, но и не ломать существующий).
- Тесты (§7) + доки (`API.md`×3 поле, `CHANGELOG`).

Out of scope (строго, с причинами):

- Per-chat/per-user язык — невозможен (нет связки chat_id→сущность); только глобальный ключ.
- GUI-селектор языка бота — Settings.vue локальна, CP settings-поверхности нет (решения P-1/P-4); ключ правится через runtime settings API.
- Логи/аудит на английском-как-было — не трогаем (не user-facing).
- Плюрализация ICU — достаточно простых форм (числительные подставляются числом; для zh/en приемлемо, для ru — выбрать нейтральные формулировки без склонений).
- Новые языки сверх трёх — follow-up.

## 3. Confirmed current state

- Строки: `src/notify/telegram.js` (finish/tick-тексты, тосты? — в основном sender), `commands.js` (статус/профили/help/хинт — RU), `callbacks.js` (тосты mr/md/sr/rs, rd/rf-тексты, missed-тексты, подписи кнопок в вызывателях).
- GUI-словари (`gui/src/renderer/i18n/{ru,en,zh}.json` + `index.js`) — фронтенд, боту не переиспользуются (Node-бэкенд, без бандлера i18next); словарь бота живёт в `src/notify/`.
- Settings-паттерн: GET/PUT automation, strict-валидация, write-only секреты (язык — обычное enum-поле, default ru).
- Config читается при каждой отправке (`loadConfig` в `_send*` — язык подхватится тем же путём).

## 4. Required design

```text
i18n.js: const STRINGS = Object.freeze({ru: Object.freeze({...}), ...});
  t(lang, key, params={}): dict = STRINGS[lang] || STRINGS.ru;
  template = dict[key] ?? STRINGS.ru[key] ?? key (последнее — не пустота);
  interpolate {name} плейсхолдеры (неизвестный плейсхолдер — оставить как есть? нет:
    missing param -> '' — решить и зафиксировать тестом; рекомендую '' во избежание
    сырого {name} у пользователя).
  Ключи — плоские snake_case по смыслу (run_finished_title, ...), БЕЗ вложений.

Миграция строк: каждое RU-место заменяется t(lang, key, {...}) с тем же порядком
  слов по смыслу (не дословный machine-перевод: en — естественный, zh — простой).
  Коды/статусы/UUID/числа в строках не переводятся (только обёртка).

settings: GET automation += telegram_lang (дефолт 'ru' при отсутствии);
  PUT telegram_lang: только 'ru'|'en'|'zh', иначе 400 (строка, case-sensitive?
  решить: строго lowercase как есть, без нормализации — задокументировать).
```

## 5. Requirements

Функциональные:

1. `telegram_lang=en` → /status, финиш, missed, тосты, кнопки, help — всё по-английски (тест: полный прогон команд на en-фикстуре).
2. `zh` — аналогично (тест выборочно: help + finish + одна кнопка; полный — по желанию).
3. Невалидный PUT (`'de'`, число, null) → 400, значение не меняется.
4. Неизвестный ключ в коде → ru-текст, не пустота и не исключение (тест).
5. Плейсхолдеры подставлены все (тест: ни один ответ не содержит `{[a-z_]+\}` regex).
6. Переключение ru→en применяется со следующего сообщения без рестарта (тест: два send с PUT между).
7. Логи не меняются (тексты logger-вызовов notify 1:1 как были — проверить diff).

Нефункциональные:

- Словарь frozen; `t()` total (никогда не бросает).
- Без новых npm-зависимостей; без миграций (kv-ключ); без новых API-путей (поле в существующих settings).

## 6. API/DB/security contracts

API: settings GET/PUT ± `telegram_lang` (400 на мусор). GUI/CP без изменений.

DB: без изменений схемы (kv-ключ `telegram_lang`).

Security: язык не влияет на allowlist/валидацию; переводы не содержат управляющих последовательностей Telegram (Markdown НЕ используем — plain text как раньше; parse_mode не включать!); плейсхолдеры подставляют только серверные значения (имена проектов/профилей из БД — как раньше текстом, без разметки).

## 7. Implementation plan

1. [x] **Словарь**: `src/notify/i18n.js` (3 языка × все ключи, freeze, `t` + интерполяция) + unit (комплектность: каждый ключ во всех языках непустой; fallback; плейсхолдеры; `t` не бросает).
2. [x] **Миграция строк**: telegram.js + commands.js + callbacks.js (+подписи кнопок в вызывателях) на `t()` + unit-контент (снапшоты ключевых ответов en + spot-check zh).
3. [x] **Settings**: GET/PUT `telegram_lang` + тесты (дефолт, 400-матрица, hot-применение).
4. [x] **Docs**: `API.md`×3 (поле + семантика + фолбэк), `CHANGELOG.md` (Unreleased).

## 8. Verification (фактические результаты)

```bash
npx vitest run tests/unit/notify-i18n.test.js tests/unit/notify-commands.test.js \
  tests/unit/notify-buttons.test.js tests/unit/notify-telegram.test.js \
  tests/unit/settings-telegram.test.js tests/unit/settings-automation.test.js \
  tests/unit/notify-tick-emission.test.js tests/unit/notify-events.test.js \
  tests/unit/notify-emission.test.js
```

- Тесты затронутого слоя: **160 passed / 160** (9 файлов; env: node v26.8.1,
  vitest 3.2.7, `npx vitest run`, exit 0). Новых падений нет.
- Baseline-доказательство: те же 4 файла до правок (`git stash push -u --
  src/notify tests/unit src/api/settings.js`) — 92 passed; stash pop;
  набор FAIL не изменился.
- Полный `npm test`: 31 FAIL, полный отсортированный список **идентичен**
  baseline (stash-прогон до правок, diff пуст — pre-existing флейки:
  scheduler-arbiter 9, profile-path 5, control-plane-profiles 4,
  control-plane-automation-v1 6, control-plane-error-contract 4,
  proxy-distribute 3, profile-launch 1).
- `npm run lint`: 0 errors, 44 warnings (baseline: 43 warnings — +1 от
  нового `catch {` в тесте telegram hot-switch; тот же
  pre-existing-паттерн `_e`/bare catch в проекте, стиль проекта).
- Grep-гейт §9: `grep -rn "[А-ЯЁ]" src/notify/*.js` — совпадения ТОЛЬКО
  в `src/notify/i18n.js` (словарь); закреплено тестом
  «grep gate — cyrillic only in i18n.js» (logger-строки исключены,
  логи 1:1 не тронуты — §5.7).
- Docker smoke / GUI build: не требовались (GUI/CP не тронуты; сеть —
  моки; TASK §9).
- §10 п.4: качество en/zh-переводов — на вычитке владельца (zh — не
  носитель; follow-up «Правки zh носителем» в §14).

### Re-proof архитектора (2026-10-15, собственный прогон + diff-review словаря)

- Notify-слой — **203/203** (136 + 67) + i18n **16/16** после zh-фикса; `npm run lint` — **0 errors / 43 warnings** (= baseline).
- Словарь прочитан целиком: en — бегло и корректно; zh — приемлемо, термин «профиль» приведён к GUI-`配置文件` (3 строки, проверены grep + тестом).
- Проводка языка через конфиг при каждой отправке, strict-enum settings, фолбэк-тотал — по §4; логи не тронуты.

## 9. Migration and rollback

Миграций нет. Rollback — revert (строки RU захардкожены обратно? нет — revert коммита целиком; kv-ключ игнорируется старым кодом). Переводыладелец может поправить zh постфактум (follow-up).

## 10. Verification (план §9 — выполнено, см. §8 выше)

```bash
npx vitest run tests/unit/notify-i18n.test.js tests/unit/notify-telegram.test.js tests/unit/notify-commands.test.js tests/unit/settings-telegram.test.js
npm run lint
```

Docker smoke/gui build не требуются (GUI не тронут; сеть — моки). Pre-existing — через `git stash`. Отдельно: `grep -rn "[А-ЯЁ]" src/notify/*.js` после миграции показывает ТОЛЬКО словарь/комментарии/логи (проверка глазами + тест на отсутствие кириллицы вне i18n.js и logger-строк — сформулировать тест аккуратно, чтобы не хрупко).

## 11. Acceptance criteria

1. §5 пп.1–7 — покрыты тестами, все зелёные.
2. Соседи (notify/settings) — без новых падений.
3. `npm run lint` — 0 errors, warnings = baseline.
4. Владелец читает en/zh-ответы (DoD-качество перевода — за владельцем, отметить в TASK evidence строкой).
5. Документация §7 п.4 присутствует; дальше — deploy hardening/прочее (статус обновляет владелец).

## 12. Risks and stop conditions

- Требование per-chat языка — стоп (невозможен, §2).
- Требование MarkdownV2-разметки в сообщениях — стоп (экранирование — отдельная attack surface; plain text).
- Требование плюрализации ICU — стоп (нейтральные формулировки).
- Требование GUI-селектора — стоп (нет CP-поверхности).
- Живой носитель zh для вычитки — за владельцем (не блокер).
- Стоп: новые языки сейчас, смена логики команд под перевод.

## 13. Documentation requirements

`API.md`+`.en`+`.zh` (поле, дефолт, фолбэк, список ключей? — нет, только семантика), `CHANGELOG.md` Unreleased. `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 14. Definition of Done

§10 полностью с evidence + строка владельца про качество en/zh (принять как есть или поправить следом — его решение, зафиксировать).

## 15. Follow-ups (не входят)

- Правки zh носителем.
- Deploy hardening.
- Retry-политика планировщика.

## 16. Persistent Goal

Довести WMM-20261015-02 до green: словарь + миграция строк + settings-поле, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261015-02 (TASK.md) до green: src/notify/i18n.js (ru/en/zh, freeze, t с фолбэком), перевод всех user-facing строк бота, telegram_lang в settings (strict, hot). Evidence: команды §9 зелёные (§10 пп.1-4), kirillica-grep чист, доки §7 п.4. Границы §2/§11 нерушимы (без per-chat/GUI/Markdown/ICU, логи не трогать, без живой сети). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
