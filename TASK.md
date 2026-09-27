# TASK — WMM-20260928-02: безопасная v1 миграция profile cookies

| Field | Value |
|---|---|
| Status | AGREED_FOR_IMPLEMENTATION |
| Base | `main` после WMM-20260928-01 (`a4e13f6`) |
| Scope | Перенести существующую cookie queue/import/export/clear в owner-scoped v1 boundary без расширения продукта |

## 1. Контекст и цель

Profiles, browser lifecycle, stream, proxies и extensions уже проходят через
`web UI -> authenticated control plane -> runtime session-пользователя`.
Cookies остаются legacy-исключением: [src/api/cookies.js](src/api/cookies.js)
использует `/api/cookies/:profileId`, пишет supplied content в общий
`os.tmpdir()` и возвращает raw parser/CDP `details`;
[CookieImportModal.vue](gui/src/renderer/views/CookieImportModal.vue) вызывает
его напрямую. Это нельзя публиковать как server contract.

Пользователь должен импортировать, видеть pending queue, экспортировать и
очищать cookies только своего profile через v1 API. Импорт остаётся
одноразовой очередью существующего CDP apply при browser start: не создавать
второй store, не запускать browser и не менять lifecycle.

## 2. Persistent Goal

Активировать до первой правки:

```text
/goal Заверши WMM-20260928-02: перенеси profile cookies из legacy API в
owner-scoped v1 control-plane/runtime boundary. Обеспечь bounded JSON/Netscape
import без общего temp-file, безопасные list/export/clear, owner isolation,
CSRF и отсутствие cookie values/raw runtime details в logs/errors. Сохрани
одноразовую CDP cookie-queue семантику и не расширяй продукт до synchronizer,
URL import или automation. Подтверди focused tests, control-plane integration,
GUI production build, full suite и fresh-image scoped Docker smoke.

После частичного результата, test failure или исследования сам выполняй
следующий однозначный полезный шаг; не завершай turn status report. Остановись
только после evidence DoD или доказанного внешнего blocker (Docker host/secret/
access недоступен либо требуется решение расширить scope). При blocker сохрани
точную команду, результат и безопасный следующий шаг.
```

Промежуточный отчёт, найденная причина или список failures не являются
завершением задачи.

## 3. Scope

Входит:

- runtime-private cookie adapter, strict validation и safe DTO;
- public v1 allowlist list/import/export/clear только своего profile;
- migration `CookieImportModal` на v1;
- bounded in-memory JSON/Netscape parsing, без записи input в filesystem;
- owner/CSRF/gateway/redaction/queue-vs-CDP tests;
- обновление API/DB/deploy docs, README, CHANGELOG, ToDo, TASK фактами.

Не входит:

- synchronizer, account setup, individual cookie editing, bulk actions;
- URL/file-path upload, external storage, outbound HTTP/DNS, sharing, automation;
- изменение BrowserLifecycleService, CDP protocol, native Chromium store,
  profile lease, noVNC, provisioning;
- forced runtime recreate/reconcile Docker-host follow-up WMM-20260928-01.

## 4. Фактическая база

- `src/api/cookies.js` импортирует до 500 KiB через
  `cookies_<timestamp>.txt` в `os.tmpdir()`, затем удаляет и заменяет queue.
  Новый public path не должен использовать этот файл.
- `src/cookie/inject.js`: SQLite `cookies` — pending one-shot queue;
  подтверждённые после `Network.setCookies`/`Network.getAllCookies` записи
  удаляются. Сохранить без изменения.
- Export running profile читает CDP, stopped — pending SQLite queue. Новый
  adapter не вызывает start/stop/reconcile.
- `src/control-plane/runtime-gateway.js` использует literal operation maps,
  fixed headers и запрещает query/redirect/upgrade/generic proxy.
- `src/db/queries.js` уже scope-ит cookies по `profile_id`; per-user
  runtime SQLite — owner boundary, migration не нужна.
- UI preview разрешён, но local file path, cookie values и runtime credential
  не должны попасть в request/log/console.

## 5. Контракты

### Public API

Session обязательна; мутации требуют CSRF; `profileId` — canonical UUID;
user только из `req.cpUser.user_id`. Не готовый runtime: `409
RUNTIME_NOT_READY` до upstream и без auto-start.

| Public route | Runtime op | Result |
|---|---|---|
| `GET /api/v1/profiles/:profileId/cookies` | `listCookies` | pending queue |
| `POST /api/v1/profiles/:profileId/cookies/import` | `importCookies` | `{ count }` |
| `GET /api/v1/profiles/:profileId/cookies/export/json` | `exportCookiesJson` | JSON array |
| `GET /api/v1/profiles/:profileId/cookies/export/netscape` | `exportCookiesNetscape` | text/plain |
| `DELETE /api/v1/profiles/:profileId/cookies` | `clearCookies` | 204 |

Форматы — отдельные literal paths, не query. Export running browser читает CDP,
stopped browser — pending queue; GET не изменяет lifecycle. Чужой/отсутствующий
profile: `404 PROFILE_NOT_FOUND`.

Import body строго `{ format: "json"|"netscape", content: string }`, JSON,
максимум 500 KiB на каждой boundary. Parser in-memory принимает только
поддержанные current formats; malformed, unknown, over-limit или invalid field
даёт `400 INVALID_COOKIE_INPUT`. Ограничить count и валидировать нормализованные
fields до записи. Invalid import оставляет старую queue неизменной; valid import
transactionally заменяет её. Не писать source в tmp/data/log/audit.

Owner response намеренно содержит cookie data. Cookie values, domains/names,
source, raw parser/CDP errors, runtime Bearer, upstream URL/IP/container
metadata не попадают в logs, audit, errors, UI console или test evidence.
Ни один cross-user response не раскрывает cookie fields.

### Gateway/runtime

Добавить ровно пять literal `RUNTIME_COOKIE_OPS` и dedicated private adapter.
Method/path/timeout/body-and-response caps/`Content-Type` константны для op.
Forward только derived runtime Bearer, Accept, Content-Type where needed,
Connection: close. Не forward browser session cookie, CSRF, Host/user headers,
query, redirect, Upgrade/WebSocket или arbitrary path.

Private adapter проверяет derived Bearer до DB/CDP, использует existing profile,
cookie queries и CDP converters; raw `details`, stack, `err.message`, CDP
body/filesystem data не возвращает. Стабильные ошибки:

- `INVALID_COOKIE_INPUT` 400;
- `PROFILE_NOT_FOUND` 404;
- `RUNTIME_NOT_READY` 409;
- `RUNTIME_UNAVAILABLE` 503 (timeout/disconnect/malformed/oversized/CDP)
  без raw cause.

Existing lifecycle log содержит только count — сохранить.

### UI / compatibility

`CookieImportModal` сохраняет local preview, но использует только v1
session/CSRF client. Не посылает local path/token и не fallback-ит на
`/api/cookies`. Safe expected errors без `console.error(err)`, способного
раскрыть response. Legacy route может остаться desktop compatibility code, но
не должен быть частью public v1 map, control plane или server UI.

## 6. План

1. В `src/cookie/` или scoped helper реализовать strict normalized in-memory
   JSON/Netscape parse; убрать temp-file из нового path.
2. Добавить runtime-private cookie adapter с existing derived Bearer pattern.
3. Добавить literal operations/public routes в
   `src/control-plane/runtime-gateway.js` и `src/control-plane/routes.js`;
   enforce UUID, fixed headers, caps и safe JSON/text serializer.
4. Не публиковать `src/api/cookies.js` через generic proxy и не делать
   несвязанную desktop cleanup.
5. Мигрировать CookieImportModal и его callers.
6. Добавить behavioural tests: parser limits, adapter auth, allowlist, CSRF,
   two-owner isolation, invalid/not-ready no upstream, atomic replacement,
   stopped/running export, redaction, no legacy UI request.
7. Обновить docs/API.md, docs/DATABASE.md/DEPLOY.md при необходимости,
   README.md, CHANGELOG.md, ToDo.md, TASK.md фактическим результатом.

## 7. Проверки

```bash
npm test -- tests/unit/cookie.test.js tests/unit/cookie-cdp.test.js tests/unit/browser-cookie-inject.test.js tests/integration/control-plane-profiles.test.js
npm test -- tests/integration/control-plane-*.test.js
npm --prefix gui run build
npm test
WEBMM_RUNTIME_IMAGE=<fresh-runtime-image> scripts/control-plane-provisioning-smoke.sh
```

Доказать valid JSON/Netscape, malformed/oversized rejection без residue,
failed-import preserves queue, atomic replacement, A/B isolation, auth/CSRF/
UUID/query rejection without upstream, read-only CDP export, idempotent scoped
clear и отсутствие cookie values/internal credentials в non-owner outputs.
Зафиксировать exact full suite и fresh final-image Docker PASS/FAIL; внешний
blocker принимается только с independently reproducible evidence.

## 8. Acceptance criteria и DoD

1. Ровно пять bounded owner-scoped v1 operations; без generic/legacy public path.
2. In-memory import валидируется до transactional replacement и не пишет
   untrusted content в shared temp filesystem.
3. Queue/CDP lifecycle semantics сохраняются, export browser не запускает.
4. Auth, CSRF, tenant isolation, redaction, literal allowlist поведением покрыты.
5. UI использует v1 и не раскрывает path/cookies в console/logs.
6. Focused, GUI build, full suite, scoped Docker smoke имеют evidence; blocker
   точен и воспроизводим.
7. Документация отражает только факт.

Статусный отчёт или частичные tests не закрывают задачу. Закрытие — только после
всех evidence и commit/push по прямой команде пользователя.

## 9. Результат реализации (факт, 2026-09-27)

План §6 выполнен полностью; scope §3 не расширялся.

Что сделано:

1. `src/cookie/parse-cookies.js` — strict normalized in-memory JSON/Netscape
   parse (500 KiB / 5000 записей / field caps, `INVALID_COOKIE_INPUT` без echo
   контента); tmp-file из нового path убран (legacy `src/cookie/index.js` и
   `src/api/cookies.js` не тронуты).
2. `src/api/cookies-runtime.js` — private adapter, пять литеральных операций
   (`/api/cookies-runtime/*`), Bearer через global authMiddleware; CDP-read
   через `getCdpPort` + `cookie/inject` (legacy `require` из
   `runtime-provider` сломан — `getProfileCookiesViaCdp` там отсутствует,
   зафиксированное расхождение); mounted в `src/core/app.js`, legacy
   `/api/cookies` оставлен только in-runtime материалом. Доработка слайса:
   `src/cookie/inject.js` (`applyCookiesToCdp`, `getCookiesFromCdp`) переведён
   с browser-level сессии на `Target.attachToTarget`-сессию page target —
   browser-level `Network.*` недоступен на CloakBrowser chromium-146;
   one-shot queue-семантика, fail-safe (ошибка — очередь цела) и count-only
   лог сохранены.
3. `src/control-plane/cookie-validation.js`, `cookie-serializers.js`,
   `RUNTIME_COOKIE_OPS` + `requestCookieRuntime` в `runtime-gateway.js`
   (per-op timeouts 5s/10s/15s, body cap 513 KiB, response cap 1 MiB,
   netscape — text/plain), пять public routes в `routes.js` (сессия + CSRF на
   мутациях, UUID/query guards до upstream, count-only лог).
4. Несмежная desktop cleanup не выполнялась; generic proxy не публиковался.
5. `CookieImportModal` + отсутствие callers подтверждено: модалка переведена на
   v1 session/CSRF client, 500 KiB preview guard, safe ошибки без
   `console.error`; legacy fallback удалён (его и не было вне модалки).
6. Tests: `tests/unit/cookie-import-parse.test.js` (8/8),
   `tests/unit/cookies-runtime-adapter.test.js` (8/8),
   `tests/integration/control-plane-cookies.test.js` (5/5: parser limits,
   adapter auth, allowlist, CSRF, A/B isolation, invalid/not-ready без
   upstream, atomic replacement, stopped/running export, redaction, legacy
   отсутствие в v1), `tests/unit/cookie-cdp.test.js` — attach-сессия page
   target (existing/create about:blank, sessionId в Network-вызовах, export
   без создания вкладок, redaction ошибок), cookie unit-файлы суммарно 58/58,
   `tests/integration/profile-launch.test.js` переведён на тот же
   target-контракт (4 passed / 5 skipped opt-in).
7. Docs: `docs/API.md` (раздел cookie queue), `README.md` (срез), `CHANGELOG.md`
   (Unreleased), `ToDo.md` (п.15), этот раздел. `DATABASE.md`/`DEPLOY.md` без
   изменений: миграции нет, топология та же.

Evidence (режим указан):

- focused (production code, vitest): 21/21 PASS.
- legacy + profiles: 55/55 PASS.
- `control-plane-*.test.js`: 10 файлов, 81/81 PASS.
- `npm --prefix gui run build` (production): PASS.
- full suite: команда `npm test`, host Linux 7.1.9-arch1-2, node v26.8.1 —
  1213 passed / 7 skipped / 5 failed; все 5 — предсуществующий
  `tests/unit/profile-path.test.js` (те же 5 на чистом дереве без изменений
  слайса; по ходу найден и закрыт в скоупе один собственный контрактный
  провал `profile-launch` — browser-level стаб переведён на target-сессию). В одном соседнем прогоне наблюдался transient
  `browser-lifecycle-durable.test.js > status DTO exposes no internals`,
  на повторном полном прогоне не воспроизвёлся. Full suite НЕ называется
  зелёным.
- Windows baseline (по внешнему отчёту; на Linux-хосте Windows-прогон
  невозможен, механизм подтверждён чтением кода, а не локальным прогоном):
  полный `npm test` на Windows дополнительно роняет 3
  `tests/unit/provisioner-socket.test.js` — тест вызывает
  `process.getegid()`/`process.getuid()` напрямую
  (`provisioner-socket.test.js:19,35,38,47,64`), которых нет на win32
  (`process.getegid is not a function`, `process.getuid is not a function`),
  плюс timeout проверки socket ownership (unix-socket path). На Linux эти 3
  теста проходят (3/3). Связи с cookie-слайсом нет: слайс не трогает
  provisioner ownership, `src/provisioner/service.js` уже содержит
  `typeof`-гарды; падает сам тест, а не продуктовый код. Регрессий слайса на
  Windows не зафиксировано, но и не доказано локально.
- fresh-image Docker (production images `webmm/user-runtime:wmm-20260928-02`,
  `webmm/control-plane:wmm-20260928-02`, собранные из этого дерева):
  базовый `control-plane-provisioning-smoke.sh` — 104 PASS / 5 FAIL, сигнатура
  идентична прогону до изменения (первый browser start A, `container remove
  409` на recreate, каскадный `RUNTIME_NOT_READY`; cookie-зона не затронута —
  вне scope);
  новый scoped `scripts/cookie-v1-docker-smoke.sh` (singleton из свежего
  образа без bind mounts → свежий runtime → 5 ops, isolation, guards,
  отсутствие `cookies_*.txt` в live `/tmp`, scoped teardown) — 27/27 PASS
  в двух прогонах (2026-09-27, images `wmm-20260928-02` обеих сторон),
  cookie values в evidence отсутствуют.
- Live-цепочка running browser → v1 export → CDP (2026-09-27, runtime image
  `webmm/user-runtime:wmm-20260928-02` digest
  `sha256:23c139c5…` с фиксом target-сессии, control plane без изменений):
  v1-import 200 `{count:2}` → v1-start 200 running с первой попытки →
  v1-export running **200** с обеими applied cookies (имена/домены в evidence,
  values отсутствуют) → очередь потреблена one-shot apply (0) → v1-stop 200 →
  v1-clear 204 → remove absent. Полный scoped smoke после фикса: **33/33
  PASS** (`.smoke-reports/cookie-v1-ck-smoke-20260927-185311-3250273.log`).
- Ранее зафиксированный барьер снят доработкой слайса (не новой задачей):
  browser-level CDP-сессия CloakBrowser chromium-146 не предоставляет
  `Network.setCookies/getAllCookies`; `src/cookie/inject.js` переведён на
  `Target.attachToTarget`-сессию page target (`about:blank` создаётся только
  для apply на старте; export вкладок не открывает). Контракты сохранены:
  owner isolation, Bearer/private adapter, CSRF, bounded input, отсутствие
  cookie values/raw CDP errors в логах и ошибках, export не запускает и не
  останавливает browser. Acceptance criterion «export запущенного профиля»
  выполнен — DoD подтверждён.

Git: коммит `cd3d09d`, пуш в `origin/main` выполнены по прямой команде;
ниже — дооформление после live-проверки (новый коммит — по команде).
