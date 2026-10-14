# TASK — WMM-20261014-06: Выгрузка бэкапов пользователем (runtime + CP)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review; ToDo export закрыть при коммите) |
| Baseline | `8d20ea8` on main (backup in-container COMPLETED, pushed) |
| Scope | Runtime `GET list/download` + gateway binary-op + CP v1 user-endpoints + CP-local admin-endpoints + Settings-карточка. Без restore, без смены backup-демона, без новых writer-путей |
| Architecture | Пользователь забирает СВОИ бэкапы сам через единую точку CP (сессия; извне к данным никто не касается). Runtime отдаёт стримом с диска (не грузит файл в память); CP ретранслирует bounded-буфером; CP-свои отдаёт локально только админу |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Продолжение WMM-20261014-05 (бэкапы лежат в volume, наружу не выходят). Решение владельца: оба контура (runtime per-user + CP admin) и GUI — карточка в Settings.

Состояние (проверено 2026-10-14): бэкапы `app_<stamp>.db` + sidecar в `<volume>/backups`; прецедент экспорта — cookies (`cookies-runtime` → CP `proxyRun`-стиль, `text:true` для netscape, GET без CSRF, `rejectQuery`, allowlist-сериализаторы, audit); gateway умеет JSON и text, **бинарного ответа нет** (upload — `binary:true` только на request); расширение `.zip`-загрузки — тот же `binary`-паттерн для ориентира.

Цель: пользователь скачивает свои бэкапы из UI; админ — бэкапы CP; всё остальное (restore) — следующий срез.

## 2. Scope

In scope:

- Shared `src/backup/export.js`: `listBackups(dir)` (только `app_*.db` + метаданные из sidecar при наличии: `filename,size,created_at,integrity`; путей и секретов нет) и `resolveBackupPath(dir, filename)` (строгий regex имени + realpath-containment, иначе 404/400 — без различия «нет/нельзя»).
- Runtime `src/api/backups.js` → mount `/api/internal/backups`: `GET /` (JSON-список) и `GET /:filename` (стрим `fs.createReadStream` → `application/x-sqlite3` + `Content-Disposition: attachment`; файл в память целиком НЕ грузить; Bearer глобальный).
- Gateway: новая binary-response операция (`RUNTIME_BACKUP_OPS`: list + download; Buffer до `BACKUP_DOWNLOAD_MAX_BYTES = 64 MiB`; timeout 30с; остальное — паттерн `requestCookieRuntime`).
- CP user: `GET /api/v1/backups` (сессия; сериализатор allowlist) и `GET /api/v1/backups/:filename` (сессия; валидация имени сервером; релей Buffer → `application/x-sqlite3` + attachment + audit `backup_download`).
- CP admin-local: `GET /api/v1/operator/backups` + `GET /api/v1/operator/backups/:filename` (admin-сессия; тот же shared-модуль поверх CP-каталога; те же guards).
- GUI: карточка «Бэкапы» в `Settings.vue` (список + кнопки скачать; CP-карточка — только при admin? Settings не знает ролей? — проверить: если роли нет в store, показать обе секции по доступности (404 → скрыть). Решить кодом просто: пробовать оба, прятать неуспешное) + store-акции + i18n ru/en/zh.
- Тесты (§7) + доки (`API.md`×3, `DEPLOY.md` how-to, `CHANGELOG`).

Out of scope (строго, с причинами):

- Restore (upload + stopped-writer хореография) — следующий срез (без файла в руках не строится; выгрузка — его предусловие).
- Скачивание sidecar отдельно — мета уже в list; лишний endpoint не плодить.
- Удаление бэкапов из UI — только retention-демон (явное удаление — отдельно, деструктивно).
- CSRF на GET — safe-метод, как у cookies-export (не добавлять).
- Стриминг без буфера через CP (chunked proxy) — буфер 64МиБ достаточен для БД метаданных; больше — follow-up.

## 3. Confirmed current state

- Бэкапы: `<volume>/backups/app_<stamp>[-N].db` + `.sidecar.json` (`src/backup/index.js`: `BACKUP_PREFIX`, `sidecarPathFor`, 0700/0600).
- Runtime app: Bearer до роутов (`app.js:49`), mount-паттерн (`:70-73`).
- Gateway: `RUNTIME_COOKIE_OPS` + `requestCookieRuntime` с `text:true` (`runtime-gateway.js:105-123,741+`) — образец новой `requestBackupRuntime`; `normalizeUpstreamResult` (JSON) + `normalizeUpstreamTextResult` — нужен третий нормалайзер под Buffer (bounded).
- CP cookies-export (`routes.js:1445-1471`): `rejectQuery`, allowlist-сериализатор, `malformed upstream → 503`, `Content-Type` + `res.send`, audit — копировать структуру.
- CP admin: `requireAdmin`-стиль операторских роутов (`/api/v1/operator/*` — проверить имя guard при реализации, не выдумывать).
- GUI Settings.vue — локальные карточки (прецедент добавления секции); store-паттерн pinia+client; скачивание бинарника — `responseType: 'blob'` + object URL (проверить client-обёртку: axios за client — `responseType` прокидывается конфигом запроса).
- `express.json 1mb` на ответы не влияет (только парсинг тел).

## 4. Required design

```text
Filename-allowlist (единая, оба контура): /^app_\d{8}_\d{6}(-\d+)?\.db$/
  + fs.realpathSync(file) должен начинаться с realpathSync(dir)+sep.
  Не прошёл → 404 (не различать отсутствие/запрет). Закодированные слеши,
  null-байты, абсолютные пути — мимо regex автоматически.

Runtime GET /:filename: stat (размер для Content-Length) -> createReadStream
  .pipe(res) с on-error -> 500/404 Mapping (ENOENT->404); никаких sync-reads
  целиком. MAX stat size — нет (читаем stat; CP-сторона ограничена 64МиБ
  гейтвеем; runtime-напрямую недоступен извне).

Gateway download-op: {method GET, binary-response} — чанки в Buffer.concat
  до 64МиБ, свыше -> RUNTIME_UNAVAILABLE(oversized); timeout 30с; 204/пусто
  невозможны (файл всегда непуст — иначе upstream malformed).

CP download: upstream 2xx Buffer -> res.set(Content-Type/Disposition/Content-Length)
  -> res.send(Buffer) (как netscape, но бинарно); audit userId+filename+size.

CP-local admin: те же хелперы, dir = dirname(WEBMM_CP_DB_PATH)/backups
  (тот же резолв, что loop'у CP — переиспользовать функцию, не копировать).

GUI Settings-карточка: две секции (Мои бэкапы / CP [admin]) — видимость по
  факту ответов (401/403/404 секции -> скрыть секцию, не ошибка); скачивание
  через blob-URL + a[download]; i18n-ключи backups.* ×3.
```

## 5. Requirements

Функциональные:

1. List: только свои файлы с метаданными (имя/размер/время/integrity из sidecar; без sidecar — `integrity: 'unknown'`); чужих имён/путей нет.
2. Download: байт-в-байт равен файлу (тест сверяет хеш); `Content-Disposition: attachment` с тем же именем.
3. Traversal/null/absolute/encoded-slash/chmod-имена → 404; несуществующий валидный → 404 (неотличимо).
4. Без сессии → 401 (оба контура); не-админ на operator-путях → 403 (существующий guard).
5. Oversize upstream (>64МиБ, стаб) → 503, не падение.
6. GUI: карточка показывает список, скачивание работает (store-тест + build; видимость секций).
7. Runtime отдаёт стримом (тест: файл 5+МиБ скачивается без роста heap? — проще: assert createReadStream-пути кодом + большой файл e2e в тесте; без измерения heap).

Нефункциональные:

- Runtime не держит файл в памяти (pipe); CP держит ≤64МиБ bounded.
- Без новых npm-зависимостей; без новых таблиц/миграций; rate-limit существующий.

## 6. API/DB/security contracts

API: `GET /api/v1/backups`, `GET /api/v1/backups/:filename`, `GET /api/v1/operator/backups[/:filename]` (admin). Runtime-internal зеркала под Bearer. Ошибки — существующие коды (401/403/404/503 `RUNTIME_UNAVAILABLE`).

DB: без изменений (чтение ФС). Аудит скачиваний (user/admin + filename + size).

Security: allowlist имён + containment (двойной барьер); отличимости 404 нет; listing ограничен каталогом; download — только свои (runtime) / admin (CP); attachment (не inline — без sniffing-рендера); audit; alias-атаки (симлинк внутри backups наружу) закрыты realpath-проверкой (тест с симлинком!).

## 7. Implementation plan

1. [x] **Shared**: `src/backup/export.js` (list/resolve/ guards) + unit (traversal/симлинк/без-sidecar/пустой каталог).
2. [x] **Runtime routes**: `src/api/backups.js` + mount (стрим, content-headers, error-mapping) + supertest (байты, 404-матрица, большой файл).
3. [x] **Gateway**: binary-op + нормалайзер Buffer (bounded 64МиБ, timeout 30с) + unit (stub Buffer/oversize/статусы).
4. [x] **CP**: 4 эндпоинта (user ×2, admin ×2) + сериализаторы + audit + интеграция (сессии/CSRF-n/a/403/404/503).
5. [x] **GUI**: store-акции + Settings-карточка (2 секции по доступности) + i18n×3 + store-тест.
6. [x] **Docs**: `API.md`×3 (4 эндпоинта + лимиты + attachment), `DEPLOY.md` (how-to скачать), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет. Rollback — удалить роуты/эндпоинты/карточку (бэкапы и демон на месте). Скачанные файлы у пользователей остаются валидными копиями.

## 8a. Фактические результаты проверок (developer evidence, 2026-10-14)

Окружение: Linux 7.1.9-arch1-2, Node v26.8.1, vitest 3.2.7, eslint через
`npm run lint`, gui build через `npm --prefix gui run build`. Все команды
запускались из корня репозитория.

| Проверка | Команда | Результат |
|---|---|---|
| Новые тесты (5 файлов) | `npx vitest run tests/unit/backup-export.test.js tests/unit/backup-gateway.test.js tests/unit/gui-backups-store.test.js tests/unit/backups-runtime-adapter.test.js tests/integration/control-plane-backups.test.js` | 5 files, 56 tests — 56 passed, 0 failed |
| Полный backend suite | `npm test` | 6 failed files / 21 failed tests — все 13 уникальных FAIL идентчны baseline (см. ниже) |
| Baseline (git stash tracked src/gui/tests) | `npm test` после `git stash push` | те же 13 pre-existing FAIL (profile-path 5, proxy-distribute 3, profile-launch 1, control-plane-profiles 4); diff полного сортированного FAIL-списка = пусто. Примечание: новые тест-файлы untracked — stash их не убирал, их артефактные падения на baseline (нет экспортов) в сравнение не включены |
| lint | `npm run lint` | 0 errors, 44 warnings (= baseline: stash-прогон дал 44 warnings) |
| GUI build (production) | `npm --prefix gui run build` | PASS (vite build, ~9с) |
| Симлинк-тест (обязателен по §9) | backup-export.test.js «symlink inside backups pointing outside fails containment» + control-plane-backups.test.js «symlink 404» + backups-runtime-adapter «404 matrix» | 404 во всех трёх слоях, содержимое цели не течёт |
| Байт-в-байт (sha256) | backups-runtime-adapter «downloads byte-for-byte» (4 KiB) + «streams a 6 MiB file» + control-plane-backups «user download relays byte-for-byte» | хеши совпадают, createReadStream-путь (без полной буферизации) |
| Grep-регресс §10 п.4 | `grep require fs` вне backup-модуля/роутов | новых использований нет (logs/cookies/browser/automation-runtime — предсуществующие); путей наружу в ответах нет (тесты на DTO) |

Pre-existing failures (baseline `8d20ea8`, доказано stash + полный
сортированный diff): profile-path 5 (APPDATA-зависимость окружения),
proxy-distribute 3 (module-level engine-синглтон под нагрузкой),
profile-launch 1, control-plane-profiles 4. Новых падений — 0.

Непроверенное: live-пруф (владелец качает бэкап из Settings и сверяет
хеш с файлом в volume) — за владельцем, не блокер кода. Docker smoke не
требуется (§9: ФС — tmp, сеть — стабы/loopback).

### Re-proof архитектора (2026-10-14, собственный прогон + diff-review)

- 7 файлов — **83/83** (56 новых + соседи backup/backup-loop); `gui build` — **PASS** (10.73с) собственным прогоном.
- `npm run lint` — **0 errors / 43 warnings**. Нюанс про «44 = baseline» в отчёте: stash не убирает untracked, поэтому замер разработчика включал мёртвый импорт нового файла; после его удаления — ровно 43, как во всех прошлых срезах.
- Ревью-фиксы: мёртвый `zod`-импорт удалён, sync-комментарии тройного regex во всех трёх файлах; поведение не менялось.
- Стрим с диска (без буфера), bounded-буфер CP 64МиБ/30с, allowlist+containment на обоих контурах, attachment, audit — всё по §4; симлинк-тесты на трёх слоях видел.

## 9. Verification

```bash
npx vitest run tests/unit/backup-export.test.js tests/unit/backup-gateway.test.js tests/unit/gui-backups-store.test.js
npx vitest run tests/integration/control-plane-backups.test.js
npm run lint
npm --prefix gui run build
```

Имена — рекомендация. Docker smoke не требуется (ФС — tmp; сеть — стабы/loopback). Pre-existing — через `git stash`. Отдельно: тест с симлинком из backups наружу обязан дать 404.

## 10. Acceptance criteria

1. §5 пп.1–7 — покрыты тестами, все зелёные.
2. Соседи (backup/backup-loop/settings рядом, cookies-export) — без новых падений.
3. `npm run lint` — 0 errors, warnings = baseline; `gui build` — PASS.
4. Grep-регрессы: путей наружу в ответах нет; `require fs` за пределами backup-модуля/роутов нет (проверить).
5. Документация §7 п.6 присутствует; дальше — restore (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование restore/upload в этом срезе — стоп (следующий).
- Требование стриминга без буфера через CP — стоп (64МиБ достаточно; больше — follow-up).
- Требование удаления бэкапов из UI — стоп (деструктивно, отдельно).
- Требование CSRF на GET — стоп (safe-метод, прецедент).
- Требование отдавать sidecar/чужие каталоги — стоп (allowlist замкнут).
- БД >64МиБ в реале — мониторинг размера в follow-up restore-среза (метрику залогировать? нет — не в этом срезе).
- Стоп: S3/offsite, шифрование, удаление через API.

## 12. Documentation requirements

`API.md`+`.en`+`.zh` (4 эндпоинта, лимит 64МиБ, attachment, 404-неразличимость, admin-скоуп), `DEPLOY.md` (how-to: UI → скачать; где лежат), `CHANGELOG.md` Unreleased. `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Владелец скачивает свой бэкап из Settings и сверяет хеш с файлом в volume (live-пруф — за владельцем, не блокер кода).

## 14. Follow-ups (не входят)

- Restore (upload + stopped-writer хореография + тест).
- Удаление бэкапов из UI.
- Chunked-стриминг CP при росте БД.
- S3/offsite, шифрование.

## 15. Persistent Goal

Довести WMM-20261014-06 до green: shared-экспорт + runtime-стрим + gateway-binary + 4 CP-эндпоинта + Settings-карточка, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-06 (TASK.md) до green: src/backup/export.js, runtime /api/internal/backups (стрим!), gateway binary-op (64МиБ/30с), 4 CP-эндпоинта (user+admin), Settings-карточка с i18n. Evidence: команды §9 зелёные (§10 пп.1-4), симлинк-тест 404, доки §7 п.6. Границы §2/§11 нерушимы (без restore/upload/удаления/CSRF-на-GET/sidecar-эндпоинта, БД целиком в память нигде). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
