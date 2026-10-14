# TASK — WMM-20261014-07: Restore из выгруженного бэкапа (self-restore on boot)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review incl. оба блокера; ToDo restore закрыть при коммите) |
| Baseline | `a893367` on main (backup export COMPLETED, pushed) |
| Scope | Upload staged-файла (валидация: integrity + таблицы приложения) + применение при старте ДО initDatabase (pre-restore копия + verify + маркер) + stop/start-кнопки в карточке + CP-зеркало admin-only. Без хост-доступа, без живой замены |
| Architecture | Ключевое решение: restore применяет сам процесс при старте, когда writer'а ещё нет (маркер + staged в volume). Живая замена запрещена конструктивно — негде: upload только stage'ит. Pre-restore копия страхует от отката не туда |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Продолжение WMM-20261014-05/06: бэкапы лежат в volume, пользователь их скачивает. Не хватает обратной дороги — restore (последний кусок MVP №19).

Состояние (проверено 2026-10-14): raw-upload прецедент — extensions (`express.raw`, runtime `api/extensions.js:9`, CP `routes.js:1126`, gateway `binary:true` ≤20МБ); runtime `initDatabase()` в `bootstrap.js:60` (точка хука ДО); CP `initControlPlaneDb` в entry; CP `POST /runtime/stop` + `ensure` существуют; GUI умеет ensure, stop-кнопки нет; staged-механики нет нигде.

Цель: пользователь заливает файл → останавливает/стартует runtime → стартует на восстановленной БД с pre-restore страховкой; битый staged никогда не ломает старт.

## 2. Scope

In scope:

- Upload: runtime `POST /api/internal/backups/restore-stage` (`express.raw application/x-sqlite3`, лимит 64МБ) + CP `POST /api/v1/backups/restore-stage` (сессия+CSRF, gateway binary-request ≤64МБ — новая оп по прецеденту `uploadExtension`) + CP-local `POST /api/v1/operator/backups/restore-stage` (admin). Валидация staged: размер>0, `integrity_check` ok, таблицы приложения есть (runtime: `profiles`; CP: `cp_users`) — иначе 400, файл не сохраняется. Имя staged генерирует сервер (`staged-<stamp>.db` в `<volume>/restore/`, НЕ из запроса) + маркер `restore.json` `{filename, requested_at}` (перезаливка заменяет; stale-маркер чистки — см. retention ниже).
- Применение при старте (оба процесса, ДО init): маркер есть → verify staged → pre-restore копия живого (`<backups>/pre-restore-<stamp>.db` + sidecar) → замена → verify живого → съесть маркер → дальше обычный boot. Verify staged провал → error-лог, маркер съесть (не ретраить каждую загрузку!), staged-файл оставить для разбора, старт на живой БД. Маркера нет → ноль поведения.
- Retention-проход чистит `restore/` старше 7 дней (staged без маркера тоже — мусор).
- List: `+restore_pending: bool` (+ `pending_filename`?) в обоих list-ответах — GUI показывает состояние.
- GUI: кнопка загрузки (file picker `.db`) + кнопки Стоп/Старт runtime в карточке + хинт последовательности + i18n×3; CP-секция — upload для админа.
- Тесты (§7) + доки (`API.md`×3, `DEPLOY.md` процедура, `CHANGELOG`).

Out of scope (строго, с причинами):

- Замена живой БД без рестарта — запрещена конструктивно (хендла writer'а на момент boot нет; в живую не лезем).
- Скачивание/удаление sidecar, удаление staged из UI — staged управляется маркером и retention.
- Шифрование/проверка «свой/чужой» бэкап (чужой валидный бэкап того же приложения технически применим — как физический доступ к volume; граница — auth upload + изоляция volume).
- S3/offsite, systemd — как раньше.

## 3. Confirmed current state

- Raw-паттерн: `express.raw({type, limit})` + строгий content-type-check + send/stable-маппинг (extensions оба слоя).
- Gateway request-binary: `def.binary` (`runtime-gateway.js:595-624`: Buffer, bounds, Content-Type) — новая оп своим лимитом 64МиБ (`BACKUP_UPLOAD_MAX_BYTES`, симметрия download).
- Boot-порядок: `initDatabase()` (`bootstrap.js:60`, deps-инжектится — seam для тестов!); CP entry `initControlPlaneDb` (seam аналогичный — проверить при реализации).
- CP runtime stop/ensure: `POST /runtime/stop|ensure` (`routes.js:286,319`, сессия+CSRF); GUI store умеет ensure (`profiles.js:138`), stop-контрола нет.
- Query-слой БД при restore не задействован (файловые операции до init — отдельный маленький модуль `src/backup/restore.js`: stage/apply/consume-marker/sweep).
- `updateProxyAssignments`-подобных site-эффектов нет — чистая файловая механика + существующие init/migrate.

## 4. Required design

```text
POST .../restore-stage (raw x-sqlite3 ≤64МБ, CSRF где POST):
  размер>0 иначе 400; записать tmp -> integrity_check -> таблицы приложения?
  нет/бито -> 400 + удалить tmp; иначе mv в restore/staged-<stamp>.db +
  маркер restore.json {filename, requested_at} (перезапись) ->
  201 {staged: filename, restore_pending: true}.
  Имя клиента НЕ используется никак (даже для отображения — только staged).

Boot (runtime + CP, ДО initDatabase):
  маркер? нет -> выход (ноль поведения).
  staged verify ok? нет -> error-лог + съесть маркер + staged оставить + boot live.
  да -> pre-restore копия live в backups/ (+sidecar) -> замена staged->live ->
    verify live ok? нет -> error-лог (pre-restore на месте, чинить руками по доке),
    live、用? — live-файл уже заменён битым: boot ПРОДОЛЖАЕТСЯ (migrate упадёт
    громко, не молча) — решить явно: не маскировать, loudly fail с понятным
    логом «restore target failed integrity» (наблюдаемость важнее зомби-бута).
    да -> съесть маркер (+staged удалить? — файл уже перемещён как live; staged
    исходник удалить после успеха) -> обычный boot.

Retention: restore/ старше 7 дней (маркер/staged) — в чистку.

GUI карточка: Upload (.db) -> toast staged + restore_pending=true ->
  кнопки Стоп/Старт (существующие v1-эндпоинты; start = ensure) + хинт
  «применится при старте»; pre-restore упомянут в хинте.
```

## 5. Requirements

Функциональные:

1. Валидный staged → после stop/start процесс на восстановленных данных (round-trip: пометить live → upload staged → restart → данные staged; pre-restore копия содержит бывшие live).
2. Битый staged (порча после upload — править файл напрямую в тесте) → boot на живой, маркер съеден, error-лог, staged цел.
3. Не-таблица-приложения (валидный SQLite чужой схемы) → 400 на upload, ничего не сохранено.
4. Пустое тело / >64МБ / чужой content-type → 400/413/400 (как extensions-прецедент).
5. Перезаливка заменяет staged (один маркер, один файл; старых кусков нет).
6. `restore_pending` в list true/false корректно (маркер есть/нет).
7. Без сессии → 401; не-админ на operator → 403; чужой runtime — изоляцией (существующей).
8. Stale staged (>7д) чистится retention-проходом.

Нефункциональные:

- Boot без маркера — побайтово то же поведение (регрессия bootstrap-тестами).
- Upload не грузит файл дважды в память без нужды (raw-буфер gateway bounded 64МиБ — как download; runtime пишет стримом? express.raw уже буферит — принять как прецедент extensions).
- Без новых npm-зависимостей.

## 6. API/DB/security contracts

API: `POST .../restore-stage` (3 шт.: runtime-internal, CP user, CP operator-admin) + `restore_pending` в list-DTO. Ошибки: 400 validation / 401 / 403 / 413 oversize / 503 upstream. GUI: upload + stop/start.

DB: схема не меняется; staged/restore — файлы. Pre-restore копия — обычный бэкап-плюс (читается list? нет — префикс `pre-restore-` мимо allowlist list'а; скачать можно? не надо — внутренний страховочный; зафиксировать).

Security (заливка — самая чувствительная поверхность среза):

- Угрозы: (а) oversize/пустышка; (б) битый/чужой SQLite; (в) hostile-SQLite парсинг (CVE-класс, residual); (г) traversal через имя (имя генерирует сервер — неактуально, но тест); (д) подмена живого мимо guard'а; (е) старые rotation_url в восстановленной БД.
- Решения: (а) лимиты на всех слоях; (б) integrity + таблицы приложения до сохранения; (в) граница доверия = свой volume + auth (зафиксировать; парсинг только readonly-открытием); (г) серверные имена; (д) применение только на boot до init (writer'а нет по построению); (е) use-time SSRF-guard уже валидирует rotation_url при каждом использовании (существует — сослаться).
- Audit: upload/stage/apply/fail (ids + размеры, без содержимого).

## 7. Implementation plan

1. [x] **Модуль** `src/backup/restore.js` (stage/verify/marker/apply/sweep, чистые функции + ФС) + unit (все ветки §5: битый/чужой/перезалив/stale/marker-еденный).
2. [x] **Boot-хуки** (runtime + CP, до init; fail-safe живого старта) + тесты на deps-инжектах (без ребута процесса).
3. [x] **Upload-пути** (3 эндпоинта + gateway binary-op 64МБ + сериализаторы ошибок) + интеграция (401/403/400/413/201 + pending-флаг).
4. [x] **GUI** (upload + stop/start + hint + pending + i18n×3) + store-тест.
5. [x] **Docs**: `API.md`×3 (эндпоинты + flow + staged-семантика), `DEPLOY.md` (restore-процедура полностью), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет. Rollback — удалить пути/хуки (staged-файлы остаются мусором до retention; маркер без кода игнорируется — boot как раньше). Pre-restore копии читаются обычным restore (вручную).

### Verification evidence (2026-10-14/15, девелопер)

- §9 targeted: `npx vitest run tests/unit/backup-restore.test.js tests/unit/backup-restore-boot.test.js tests/unit/gui-backups-store.test.js tests/integration/control-plane-backups-restore.test.js` — 58/58 PASS.
- `npm run lint` — 0 errors, warnings 43 (baseline 44; §9-совместимо, baseline = тот же порог).
- `npm --prefix gui run build` — PASS (8.98s, только chunk-size warning).
- Full `npm test` (152 файла): 149 passed, 3 failed файла — все pre-existing (profile-path ×5, control-plane-profiles ×4, profile-launch) — идентично baseline через `git stash -u` (сортированный FAIL-diff пуст по backup/proxy-группам).
- Ручной e2e на tmp-фикстурах (артефакты удалены): (1) round-trip stage→marker→boot-apply: live = данные staged, pre-restore = бывший live, маркер съеден; (2) порча staged после upload: apply=false с громким логом, маркер съеден, staged цел, live байт-в-байт не тронут.
- Известная особенность (не регрессия): `backup-loop.test.js` (fake-timers) флейкует единично при смешивании с нетаймерными backup-restore файлами в одном vitest-прогоне (1 из 8 повторов; baseline через stash даёт тот же флейк) — тот же класс, что proxy-distribute в полном прогоне. Изолированно — 19/19.

### Review-фиксы A–D (2026-10-15)

- **A** (блокер): CP-boot-хук вынесен в именованную `applyCpRestoreOnBoot({cpDbPath, getBackupDir, logger})` в `scripts/webmm-control-plane.js` с top-level `path` (был голый path.join в main → ReferenceError глушился try/catch). Экспортирована; 3 unit-теста на tmp-каталогах (применён до init / ноль поведения без маркера / битый staged).
- **B** (блокер): 413 реализован через scoped error-middleware `entity.too.large` → `413 INVALID_RESTORE_INPUT` на обоих restore-путях (runtime `src/api/backups.js` + CP `routes.js`); общий app-wide хендлер не тронут; guard в `sendRestoreStageError`. Unit-тест прямым вызовом middleware (65МБ грузы не таскаются).
- **C** (флейки, только тесты): backup-loop ×3 (stop/ошибка-прогона/по-интервалу) — фиксированные дренажи заменены на poll-until-present с границей 200; bootstrap-ordering — бюджет 30мс заменён на `vi.waitFor(() => events содержит 'reconcile:start')`. Production не тронут. Серия 15 прогонов связки backup-restore+backup-loop: 0 флейков после фикса.
- **D** (микро): pre-restore копия дополняется sidecar (`checkBackupIntegrity` + `writeSidecar`); DEPLOY.md:565 обновлён (restore + выгрузка ✅).

## 9. Verification

```bash
npx vitest run tests/unit/backup-restore.test.js tests/unit/backup-restore-boot.test.js tests/unit/gui-backups-restore.test.js
npx vitest run tests/integration/control-plane-backups-restore.test.js
npm run lint
npm --prefix gui run build
```

Имена — рекомендация. Docker smoke/reboot-тест не требуется (boot-хук тестируется на deps-инжектах; живой ребут — live-пруф владельца). Pre-existing — через `git stash`. Отдельно: e2e на tmp-фикстурах руками (upload→marker→boot-apply→данные→pre-restore), артефакты не коммитить.

### Re-proof архитектора (2026-10-14, собственный прогон + diff-review)

- 7–8 файлов — **94/94**, затем связка из 8 дважды **104/104** (флейки C после харденинга не воспроизводятся).
- Оба блокера проверены кодом: CP-`path` top-level + именованная `applyCpRestoreOnBoot` с unit (CP-restore больше не мёртв); 413 scoped-middleware на обоих путях (общий хендлер не тронут).
- Pre-restore sidecar на месте; `npm run lint` — **0 errors / 43 warnings** (= baseline); GUI-файлы этого среза собирались ранее (build PASS), в фиксовой итерации GUI не менялся.

## 10. Acceptance criteria

1. §5 пп.1–8 — покрыты тестами, все зелёные.
2. Соседи (backup/export/gateway/settings/bootstrap рядом) — без новых падений.
3. `npm run lint` — 0 errors, warnings = baseline; `gui build` — PASS.
4. Ручной e2e разработчика пройден (§9), описан в evidence TASK.
5. Документация §7 п.5 присутствует; MVP №19 закрывается полностью (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование живой замены без рестарта — стоп (конструктивно запрещено §2).
- Требование хост-доступа/копирования руками — стоп (изоляция rev.2).
- Требование принимать бэкапы без integrity/таблиц — стоп (валидация обязательна).
- Требование шифрования staged — стоп (граница api_token).
- Staged как персистентное «переключение БД» (несколько staged/выбор) — стоп (один маркер, одна замена).
- Boot-кирпич при битом staged — запрещён дизайном (fail-safe живого старта; громкий fail только при битой ЦЕЛИ после замены).
- Стоп: S3/offsite, удаление через API, systemd.

## 12. Documentation requirements

`API.md`+`.en`+`.zh` (upload-эндпоинты, staged-семантика, pending-флаг, pre-restore, границы), `DEPLOY.md` (полная restore-процедура для пользователя и оператора CP), `CHANGELOG.md` Unreleased. `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence + ручной e2e. Владелец повторяет e2e на стенде (live-пруф — за владельцем, не блокер кода). После этого backup-история закрыта.

## 14. Follow-ups (не входят)

- Удаление бэкапов/staged из UI.
- S3/offsite, шифрование.
- Retry неуспешных, i18n бота, deploy hardening.

## 15. Persistent Goal

Довести WMM-20261014-07 до green: staged-upload + boot-apply + GUI + доки, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-07 (TASK.md) до green: POST restore-stage ×3 (валидация integrity+таблицы, серверные имена), boot-apply до init (pre-restore + verify + съеденный маркер, fail-safe живого старта), GUI upload/stop/start/pending, доки. Evidence: команды §9 зелёные (§10 пп.1-4) + ручной e2e. Границы §2/§11 нерушимы (без живой замены/хост-доступа/шифрования, writer останавливается рестартом, а не кодом). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
