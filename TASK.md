# TASK — WMM-20261207-02: Доделать dev-стенд без Docker (CP ↔ runtime сквозняком)

| Field | Value |
|---|---|
| Status | **COMPLETED 2026-12-07** — acceptance 7/7: стенд перезапущен (login OK), GET /profiles 200 / POST 201 / повторный GET видит профиль, GET /proxies 200, browser/status — runtime-DTO 200 через loopback, **реальный browser-запуск**: browser/start 200 → Xvfb+chrome(CDP Chrome/146)+x11vnc+websockify → stop 200 чистый; host-пререквизиты установлены (Xvfb/x11vnc/websockify + CloakBrowser 0.5.10 pin) и проверяются preflight'ом ланчера; vitest 0 FAIL дважды подряд; lint 0 errors/43 warnings (= baseline); оба smoke PASS |
| Baseline | `2ea121d` on main (WMM-20261207-01 COMPLETED) |
| Scope | Довести WIP dev-стенда (`scripts/webmm-stand.js` + loopback-транспорт в CP) до рабочего сквозного пути: логин → профили (list/create) → browser/proxies-операции через CP при runtime как host-процессе; production-путь не затрагивается |

## 1. Context

В рабочем дереве лежит незакоммиченный WIP dev-стенда (без Docker daemon):
runtime `src/index.js` на loopback:3000, CP `scripts/webmm-control-plane.js`
на loopback:3101, Vite GUI на 5173, всё с одноразовыми секретами в
gitignored `.stand/`. Транспорт CP→runtime переключается на loopback
исключительно env `WEBMM_DEV_RUNTIME_URL` (`withLoopback` в
`src/control-plane/routes.js` + `src/control-plane/webmm-dev-host-runtime.js`).

Стенд поднят, но **не работает сквозняком** — две ошибки:

1. **Пустой `cp_runtime_registry`**: ланчер никогда не регистрирует
   runtime (в production это делает provisioner/reconcile) → каждый
   профильный запрос → `409 RUNTIME_NOT_READY`
   (`requireRunningRegistry`, routes.js:411).
2. **Рассиндрон userId**: ланчер заводил runtime с токеном,
   выведенным для фиксированного `WEBMM_STAND_USER_ID=a1b2c3d4...`,
   а bootstrap-admin в БД CP получает случайный userId
   (`generateUserId()`, users.js:153) → даже после регистрации строки шлюз
   деривировал бы bearer для другого userId → runtime отверг бы токен.

Плюс замеченные пробелы:
- не все транспорты CP→runtime обёрнуты `withLoopback`
  (`gatewayFetch` /health-пробы, `distributeRequest`, `schedulerRequest`);
- noVNC stream-gateway диалит `ws://<runtime-alias>:3000` напрямую
  (stream-gateway.js:254) — на стенде DNS-алиаса нет;
- `scripts/webmm-dev-host-runtime.js` — мёртвый дубль
  `src/control-plane/webmm-dev-host-runtime.js` (никто не require'ит);
- повторный стенд перезаписывал бы пароль админа в `credentials.txt`
  новым случайным, тогда как БД (с сохранённым хешем) его не меняет.

## 2. Scope

In scope:
- `scripts/webmm-stand.js`: порядок CP → чтение userId bootstrap-админа
  из БД → вывод токена для него → старт runtime → регистрация
  `ensureRow + setState('running')` (writes через WAL busyTimeout);
  сохранение пароля из существующего `credentials.txt`; обновление шапки.
- `src/control-plane/routes.js`: `withLoopback` для оставшихся
  транспортов (`gatewayFetch`, `distributeRequest`, `schedulerRequest`) —
  блок devLoopback вынести выше их определений.
- `src/control-plane/stream-gateway.js`: loopback-диал bridge при
  `WEBMM_DEV_RUNTIME_URL` (только URL хоста/порта; alias+bearer резолвятся
  как раньше).
- Удалить мёртвый `scripts/webmm-dev-host-runtime.js`.
- `.gitignore` (`.stand/`) и `gui/vite.config.js` (bind 127.0.0.1) — уже
  в WIP, остаются как есть.
- Доки: CHANGELOG Unreleased, ToDo.md.

Out of scope:
- Production-пути provisioner/Docker/reconcile — не меняются
  (loopback включается только `WEBMM_DEV_RUNTIME_URL`, в тестах и
  production не задан → транспорт байт-в-байт прежний).
- Установка CloakBrowser на хост — **вошла в scope по ходу задачи**
  (заказчик: «поднять стенд — значит подготовить его к запуску
  полностью»): `xorg-server-xvfb`, `x11vnc` (pacman), `websockify` (AUR),
  `cloakbrowser@0.5.10` → `~/.cloakbrowser`, preflight в ланчере.
- Регистрация на стенде пользователей кроме bootstrap-админа
  (однопользовательский стенд; допользователи без provisioner — 409 по
  дизайну).

## 3. Acceptance

1. Стенд перезапущен скриптом; логин `admin` работает.
2. `GET /api/v1/profiles` → 200 (не 409), `POST /api/v1/profiles` → 201,
   повторный GET видит профиль.
3. `GET /api/v1/proxies` → 200 (транспорт listProxies через loopback).
4. Browser-чтение через CP доходит до runtime (runtime-ответ, а не
   503/409 от CP); stream-gateway — код ветки loopback покрыт прогоном.
   **Host-пререквизиты установлены**: Xvfb/x11vnc (pacman), websockify
   (AUR), CloakBrowser `cloakbrowser@0.5.10` → `~/.cloakbrowser`; ланчер
   пишет preflight OK. Реальный цикл `browser/start` → CDP отвечает →
   `browser/stop` чистый.
5. `npx vitest run` — 0 FAIL (два прогона подряд); `npm run lint` —
   0 errors, warnings = baseline (43).
6. Оба smoke PASS.

## 4. Verification

```bash
node scripts/webmm-stand.js        # перезапуск стенда
# E2E через CP: login -> profiles list/create -> proxies
npx vitest run                     # дважды
npm run lint
bash scripts/scheduler-runtime-loop-smoke.sh
bash scripts/scheduler-v1-handoff-smoke.sh
```
