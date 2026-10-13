# TASK — WMM-20261013-03: Внятные ошибки сохранения профиля (порт MM P-3)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-13 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон §9 + diff-review; ToDo P-3 закрыть при коммите) |
| Baseline | `c8ed2d8` on main (WMM-20261013-02 COMPLETED, pushed) |
| Scope | CP-проброс `EMAIL_ALREADY_ASSIGNED` + details → `details` в GUI-интерсепторе → общий хелпер показа → обёртки двух форм Profiles. Без смены envelope, без других кодов, без новых view |
| Architecture | В wmm цепочка длиннее, чем в MM: runtime 409 с details уже есть, но CP сплющивает любой 409 в generic `PROFILE_CONFLICT`, интерсептор режет `details`, формы без try/catch. Чинится ровно три звена одним кодом `EMAIL_ALREADY_ASSIGNED` сквозняком (прецедент проброса — extensions) |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

MM P-3 (порт ТЗ-7, релиз MM v1.7.3, зафиксировано в `ToDo.md:25-29`): дубль email на другом профиле глотался GUI — кнопка «не работала» без сообщения. Корень в MM: `handleSave` без `try/catch` + интерсептор отбрасывал `details`. Решение MM: интерсептор прокидывает `details`; общий хелпер `showProfileSaveError(err)` (дубль → «Email уже занят аккаунтом…», остальное — текст сервера + первая 400-деталь, без технических кодов); все пути сохранения обёрнуты, модалка при ошибке не закрывается; i18n.

Состояние wmm (проверено 2026-10-13): backend готов как в MM — `emailConflict` с `details={email, owner:{id,name}}` (`src/db/queries.js:265-270`), runtime 409 с кодом+details (`src/api/profiles.js:18-24`), backend-тесты зелёные без правок (`tests/unit/profile-email.test.js`). Разрывы — два wmm-специфичных плюс один общий с MM: (1) CP `sendProfileError` маппит ЛЮБОЙ runtime 409 в generic `PROFILE_CONFLICT` (`src/control-plane/routes.js:422-425`, details теряются на шлюзе); (2) GUI `extractError` возвращает только message+code (`gui/src/renderer/api/client.js:37-60`); (3) `handleSave`/`handleOneClick` без try/catch (`gui/src/renderer/views/Profiles.vue:405-427`) — ошибка уходит в unhandled, ничего не показывается. Аудит путей сохранения: только эти два места во views зовут `create/update` (batch/assignEmail из views не вызываются — хелпер делается переиспользуемым впрок).

Согласованные решения пользователя 2026-10-13: проброс кода как в MM (не новый код каталога); details глобально в интерсептор + хелпер; правило показа MM; обёртки форм + хелпер впрок.

Цель: дубль email → всплывашка с именем владельца, модалка открыта; остальные ошибки — читаемый текст сервера вместо тишины.

## 2. Scope

In scope:

- CP: ветка `EMAIL_ALREADY_ASSIGNED` в `sendProfileError` (до generic 409) — 409 + код + allowlist-details; audit `email_conflict`; расширение `control-plane-error-contract.test.js` + CP-интеграция стабом.
- GUI `client.js`: аттач `details` в нормализованную ошибку (без смены отображаемого поведения остальных мест) + кейсы в `api-client.test.js`.
- Новый `gui/src/renderer/utils/profile-errors.js`: чистая `formatProfileSaveError(err, t)` + обёртка `showProfileSaveError` (message.error) + unit-тест (mock `ant-design-vue` message).
- `Profiles.vue`: try/catch в `handleSave` и `handleOneClick`, `modalOpen=false` только на успехе + source-контракт тест (образец `gui-fixed-table-layout.test.js` — SFC не монтируются в этом репо).
- i18n-ключ `profiles.emailConflict` в ru/en/zh.
- Доки: `docs/API.md`+`.en`+`.zh` (секция 409 профилей), `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Маппинг `PROFILE_EMAIL_ALREADY_SET` — остаётся generic (другая ситуация: email уже задан у ЭТОГО профиля; не дубль чужого). Поведение не меняется.
- Смена error-envelope (TS §18.1) — как в прошлых срезах, отдельной задачей.
- Batch-view / новые view — batch из GUI никто не зовёт, view не создавать.
- Backend (`queries.js`, `src/api/profiles.js`, `profile-email.test.js`) — не трогать вообще (уже зелёные, как в MM-приёмке).
- `docs/DATABASE.md` — без изменений (схема не меняется).

## 3. Confirmed current state

- Runtime: `emailConflict` (`queries.js:265-270`, код + `details.email/owner{id,name}`); `rethrowProfileError` → 409 conflict с пробросом (`src/api/profiles.js:18-24`, `ApiError.toJSON` → `{error, code, details}`).
- Gateway: `gatewayUpstreamError` цепляет распарсенный body (`runtime-gateway.js:186-188`) — details до CP доезжают.
- CP: `sendProfileError` (`routes.js:403-435`): `INVALID_PROFILE_INPUT` → 400, `PROFILE_REFERENCE_NOT_FOUND` → 404, `RUNTIME_UPSTREAM` → 404/409-generic/400/503. Все 4 profile-мутации (create/batch/update/assign-email) идут через неё (`routes.js:591-671`) — одна точка правки покрывает всё включая будущий batch.
- GUI client: `extractError` (`client.js:37-49`) — details нет; `api-client.test.js` details не проверяет (grep пуст) — существующих ожиданий не ломаем.
- Store: `profiles.create/update` пробрасывают ошибку наверх без показа (`stores/profiles.js:68-89`) — правильно, показ живёт во view через хелпер (прецедент `remove` с message — наоборот, view-уровень; хелпер централизует).
- Views: `handleSave` (`Profiles.vue:412-427`) и `handleOneClick` (`:405-410`) без try/catch; `modalOpen=false` после await (при throw пропускается — модалка открыта, но тишина).
- GUI-тесты — source-контракты + store/composable-юниты, SFC не монтируются (`gui-fixed-table-layout.test.js` читает `.vue` текстом); `gui/package.json` без test-скрипта (тесты гоняет корневой vitest).
- i18n с интерполяцией `{{...}}` — живой паттерн (`distributeSuccess` с `{{assigned}}`).

## 4. Required design

```text
CP (sendProfileError, RUNTIME_UPSTREAM-ветка, ДО generic st===409):
  st===409 && upstreamCode==='EMAIL_ALREADY_ASSIGNED'
    -> details = allowlist(upstreamBody.details):
         {email?: string, owner?: {id?: string, name?: string}} — только
         непустые строки; левое дропается; пусто -> поле details опустить
    -> audit(result 'email_conflict')
    -> 409 {error:{code:'EMAIL_ALREADY_ASSIGNED',
         message:'Email is already assigned to another profile', details?}}

GUI client (extractError): err.details = nested.details если есть (as-is,
  форматирует хелпер); отсутствие -> undefined. Остальное поведение 1:1.

Helper (utils/profile-errors.js):
  formatProfileSaveError(err, t):
    EMAIL_ALREADY_ASSIGNED && details?.owner?.name (непустая строка)
      -> t('profiles.emailConflict', {name, email: details.email || ''})
    иначе base = err.message || t('profiles.saveErrorFallback');
      + если details — непустой массив: `: ${first.message || first.field || ''}`
    Технические коды в текст не попадают никогда.
  showProfileSaveError(err, t): message.error(format(...)); возвращает текст.

Views (Profiles.vue): try { ...; modalOpen=false } catch(err){ showProfileSaveError(err,t) }
  в handleSave и handleOneClick. Batch/assignEmail view-вызовов нет — хелпер готов.

i18n profiles.emailConflict:
  ru 'Email уже занят аккаунтом "{{name}}" ({{email}})' / en / zh (перевод по соседним ключам).
```

## 5. Requirements

Функциональные:

1. Дубль email (create и update): 409 `EMAIL_ALREADY_ASSIGNED` сквозняком runtime→CP→GUI с details; всплывашка «Email уже занят аккаунтом "<name>" (<email>)»; модалка остаётся открытой, введённые данные на месте.
2. Повторный показ: details с кривой формой (нет owner/не строки) → тот же код, текст без имени (не падает, поле дропается слойно: CP чистит, хелпер терпит).
3. Остальные 409/400/503 сохранений: текст сервера как раньше + первая 400-деталь при наличии; коды в UI не светятся.
4. Остальные 409 (не-email) — по-прежнему `PROFILE_CONFLICT` (регресс-тест).
5. One-click create при дубле (практически недостижим без email, но обёртка есть) → toast вместо unhandled.
6. i18n: ключ во всех трёх языках; fallback-текст тоже через i18n.

Нефункциональные:

- Backend-файлы не тронуты (проверить diff: `src/db/`, `src/api/profiles.js`, `profile-email.test.js` без изменений).
- `details` в CP — только email/owner-id/name строками (секретам неоткуда взяться: runtime кладёт только их; валидация формы обязательна).
- Без новых npm-зависимостей.

## 6. API/DB/security contracts

API: новое — только тело 409 create/update/batch/assign-email: `{error:{code:'EMAIL_ALREADY_ASSIGNED', message, details:{email, owner:{id,name}}}}`. Остальные коды/статусы 1:1. GUI `err.details` — новое поле нормализованной ошибки (опциональное).

DB: изменений нет, миграций нет.

Security: details проходят два allowlist-фильтра (CP-форма + терпимый хелпер); owner id/name и email — идентификаторы, показываемые в UI по дизайну (не секреты); секреты профиля в details не попадают ни на одном слое (runtime кладёт только три поля — grep-регресс). Ослаблений auth/net нет.

## 7. Implementation plan

1. [x] **CP**: ветка `EMAIL_ALREADY_ASSIGNED` в `sendProfileError` + allowlist-чистка details + audit; helper чистки рядом (маленькая чистая функция, unit-покрываемая).
2. [x] **CP-тесты**: интеграция стабом (`requestFn`/distribute-прецедент): 409+details → 409 с тем же кодом и details; кривые details → код цел, поле дропано; чужой 409 → `PROFILE_CONFLICT`; расширение `control-plane-error-contract.test.js` новым кодом.
3. [x] **Interceptor**: аттач `details` в `extractError` + кейсы `api-client.test.js` (есть/нет details, string-форма без изменений).
4. [x] **Helper + i18n**: `utils/profile-errors.js` (pure format + wrapper) + ключ в 3 языках + unit (дубль с/без owner, без details, 400-first-detail, отсутствие кодов в тексте; mock message).
5. [x] **Views**: try/catch в `handleSave`/`handleOneClick` + source-контракт тест `gui-profile-save-errors.test.js` (try/catch вокруг store-вызовов, вызов хелпера, `modalOpen=false` внутри try).
6. [x] **Docs**: `docs/API.md`+`.en`+`.zh` (409-секция профилей: код + форма details), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет, схема не меняется. Rollback кода — удаление ветки/хелпера/обёрток возвращает тишину дубля (деградация к текущему, данные не затрагиваются). Флаговать нечем (детерминированное поведение).

## 9. Verification

```bash
npx vitest run tests/unit/profile-email.test.js tests/unit/api-client.test.js tests/unit/gui-profile-save-errors.test.js tests/unit/gui-profiles-store.test.js
npx vitest run tests/integration/control-plane-profiles.test.js tests/integration/control-plane-error-contract.test.js
npm run lint
npm --prefix gui run build
```

GUI unit нового хелпера — в том же корневом прогоне (файл `tests/unit/profile-save-errors.test.js`). Docker smoke не требуется (сеть/логика не задеты). Pre-existing — сверять с baseline через `git stash`, новых падений ноль. Отдельно: `git diff --stat` обязан показать ноль изменений в `src/db/`, `src/api/profiles.js`, `tests/unit/profile-email.test.js`.

### Фактические результаты (проверка архитектора, 2026-10-13, собственный прогон)

- 7 файлов §9 — **63 passed, 4 failed** (ровно pre-existing четвёрка control-plane-profiles, имена совпали с baseline; новые: 3 CP-интеграции, 12 helper, 5 source-контракт).
- `git diff --stat` чист по backend: `src/db/`, `src/api/profiles.js`, `profile-email.test.js` не тронуты.
- По ходу ревью найден и закрыт третий путь сохранения (`BatchImportModal.vue` в `components/` — вне первичного аудита): инлайн через `format` (без двойного тоста), покрыт кейсом source-контракта.
- Разблокировка тестов: 503 был не pollution, а непокрытая `listProfiles`-ветка стаба при квотном префлайте (`max_profiles=10`); фикс — ветка в стабе, файл не переносился.
- `npm run lint` — **0 errors / 43 warnings** (baseline); `gui build` — **PASS**.
- Документация §7 п.6 принята: `docs/API.md`+`.en`+`.zh` + `CHANGELOG.md` (4 файла, 58 insertions), включая правку перечня стабильных ошибок (`PROFILE_CONFLICT` больше не покрывает email-конфликты); в en/zh — отдельным разделом (зеркальной секции мутаций там нет — зафиксировано разработчиком, принято).

## 10. Acceptance criteria

1. Дубль email (create + update): всплывашка с именем владельца, модалка открыта (§5 п.1, тест хелпера + source-контракт + CP-интеграция).
2. §5 пп.2–6 — покрыты тестами, все зелёные.
3. Backend-тесты email-дубля зелёные БЕЗ правок (файлы из §9 не тронуты — проверить diff).
4. `npm run lint` — 0 errors; `gui build` — PASS.
5. Документация §7 п.6 присутствует; ToDo P-3 остаётся кандидатом до приёмки (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование показать технические коды в UI — стоп (решено: коды никогда).
- Требование слать в details что-то кроме email/owner — стоп (allowlist замкнут).
- Требование чинить `PROFILE_EMAIL_ALREADY_SET`-текст отдельно — вне скоупа (маппинг не меняется).
- Живой второй writer email-уникальности вне `queries.js` — пересмотреть scope (уникальность только там).
- Требование монтировать SFC в тестах — стоп (в репо принят source-контракт; смена инфры — отдельная задача).
- Стоп: смена envelope, новые view, batch-view.

## 12. Documentation requirements

`docs/API.md`+`.en`+`.zh` (409 create/update: код + форма details + пример); `CHANGELOG.md` Unreleased (фича + «backend без изменений»). `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence (команды §9 + вывод). Ручная проверка владельцем: дубль email в модалке → именная всплывашка, модалка открыта (автоматизируемо только source-контрактом в этом репо — зафиксировано). CP не отдаёт details шире allowlist (доказано кодом + тестами кривых форм).

## 14. Follow-ups (не входят)

- Отдельный текст для `PROFILE_EMAIL_ALREADY_SET` (assign-email на себя).
- Batch-view (если появится) — хелпер уже готов.
- SFC-mount инфра для GUI-тестов.

## 15. Persistent Goal

Довести WMM-20261013-03 до green: CP-проброс + интерсептор + хелпер + обёртки форм, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261013-03 (TASK.md) до green: CP-ветка EMAIL_ALREADY_ASSIGNED с allowlist-details, details в интерсепторе, хелпер profile-errors + i18n, try/catch в handleSave/handleOneClick. Evidence: команды §9 зелёные (§10 пп.1-4), diff без src/db и src/api/profiles.js, доки §7 п.6. Границы §2/§11 нерушимы (без смены envelope/кодов, без новых view, без SFC-инфры). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
