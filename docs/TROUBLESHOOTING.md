# Troubleshooting: доступ с LAN и noVNC-стрим

Живой опыт отладки dev-стенда через LAN (`10.0.0.13`, Vite `:5173`,
control plane `:3101`). Симптом → проверка → причина → фикс.

## 0. Быстрая матрица проверок (с хоста)

```bash
curl -s -o /dev/null -w "gui:%{http_code}\n" https://10.0.0.13:5173/
curl -s -o /dev/null -w "health:%{http_code}\n" http://10.0.0.13:3101/health
ss -tlnp | grep -E '5173|3101'
sudo journalctl -k --since "10 minutes ago" | grep "UFW BLOCK" | grep -v "224.0.0.1"
docker logs webmm-control-plane --since 10m | grep -E "login_|viewer bridged|upgrade rejected|gateway timeout"
```

## 1. `ERR_CONNECTION_TIMED_OUT` на голом `http://<ip>`

На порту 80 ничего не слушает — панель живёт на `:5173` (GUI) и `:3101`
(API). Открывать только с портом. Если таймаут и с портом — смотреть
`[UFW BLOCK] ... DPT=5173` в `dmesg`/`journalctl -k`: UFW по умолчанию
`deny incoming`, нужные порты открываются явно:

```bash
sudo ufw allow from 10.0.0.0/24 to any port 5173 comment 'dev GUI LAN'
sudo ufw allow from 10.0.0.0/24 to any port 3101 comment 'control-plane LAN'
```

## 2. Пустая страница на `:5173` (200, но `#app` пуст)

Vite-proxy `'/api'` перехватывал фронтовые исходники
`src/renderer/api/*.js` (`/api/client.js` уходил на бэкенд и давал 404) —
Vue не монтировался. Правило: проксировать только реальные бэкенд-префиксы
(`/api/v1`, `/api/settings`, …), см. `gui/vite.config.js`. Диагностика:
`curl .../api/client.js` должен отдать `200` с JS, а не 404.

## 3. Логин «не пускает» без сообщений

- Сначала проверить, доходит ли POST: в логах control plane должны быть
  `login_success` / `login_failure`. Нет записей — запрос не долетает
  (сеть/фаервол/прокси), а не «неверный пароль».
- Если `login_success` есть, а сессия слетает: cookie `webmm_session`
  ставится с `Secure` — браузер по plain-HTTP её выкидывает. В dev-режиме
  (`WEBMM_CP_DEV_MODE=true`) `Secure` опускается, в production — всегда
  ставится. Проверка: `curl -D- .../auth/login | grep -i set-cookie`.
- Отдельно: `a-form` без `:model` + `name` у полей молча глотает submit
  (`@finish` не срабатывает) — см. `Login.vue`.

## 4. Страницы пустые после логина (только верхнее меню)

Классика: исключение в setup дочернего компонента валит весь роут.
Ловится по первой красной строке в `F12 → Console`. Пример из практики:
`ProfileModal.vue` — `watch(() => ... form ...)`, объявленный выше
`const form = reactive(...)` → `ReferenceError: Cannot access 'form'
before initialization`, падала вся страница Profiles. Лечится порядком
объявлений. Проверять также `Proxies/Extensions/Projects` тем же способом.

## 5. `404` на `/api/settings/*`, `/api/logs/*`, `/api/schedules/*`

Это legacy-эндпоинты монолита (`src/core/app.js`), которых нет в
control-plane слайсе (`scripts/webmm-control-plane.js` монтирует только
`/health` + `/api/v1/*`). GUI местами их ещё дёргает (Settings save,
LogPanel, missed runs) — будет 404, это пробел продукта, а не сети.
LogPanel из layout убран, чтобы не спамил.

## 6. Стрим: чёрный/серый экран, `Connecting...`

Чеклист по порядку (каждый пункт — гейт, дальше не идти пока не зелёный):

1. **Secure context.** noVNC требует `window.isSecureContext`: только
   `https:` или loopback. Признак: `noVNC requires a secure context (TLS)`
   в консоли. Для dev — самоподписанный серт в `gui/.dev-cert/`
   (Vite сам включает `https`, origin тогда `https://<lan-ip>:5173`).
2. **Origin.** Gateway сверяет `Origin` == `WEBMM_CP_PUBLIC_ORIGIN` (точно)
   и `Host` == его host. Чужие апгрейды режутся до auth (`1008`,
   в логах `Stream gateway upgrade rejected` со stage).
3. **Тикет.** Single-use, TTL 60 с, привязка user+session+instance.
   Повторный прозрачный ретрай той же сессии в пределах 15 с
   допускается (`STREAM_TICKET_RETRY_GRACE_MS`), остальное — reject.
4. **Очередь сокетов.** Висящие WS-хендшейки занимают слоты 6-соединений
   браузера; апгрейд, прождавший дольше TTL тикета, прилетает протухшим.
   Источники висяков лечить, а не наращивать ретраи: legacy `/ws`
   в control-plane слайсе не существует — автостук в него выключен
   (`useWebSocket.js`), у noVNC — до 5 попыток со свежими тикетами.
5. **CSP и кадры.** Tight-JPEG декодируется noVNC через `data:`-URL
   картинок: без `img-src data: blob:` в CSP кадры прилетают, но режутся
   браузером — канвас правильный (1280x800), коннект есть, пикселей нет
   (серый фон). Симптом в консоли: пачки `Loading the image
   'data:image/jpeg...' violates ... img-src`.

## 7. Что смотреть при жалобе на стрим

- Консоль браузера: строки `[Stream]` — `attempt=`, `ticketAge=` (возраст
  тикета в мс), `secure=`, исход (`connected in …ms` / `disconnected …
  after …ms` / `failed: …`). `ticketAge` в секундах при TTL 60 с —
  апгрейд встал в очередь, чинить сеть/шторм, а не тикеты.
- Сервер: `Stream viewer bridged` (мост встал), `Stream viewer close`
  (код/длительность), `Stream gateway upgrade rejected` со stage гейта,
  `Stream gateway timeout` (5 с без завершения валидации).
- Рантайм изнутри (read-only): процессы `Xvfb/chrome/x11vnc/websockify`,
  табы через CDP `http://127.0.0.1:13000/json/list`, скриншот дисплея
  через VNC-клиент на `127.0.0.1:<wsPort>` (порт — из статуса инстанса).

## 8. Dev-пароль

Bootstrap-пароль (`WEBMM_BOOTSTRAP_ADMIN_LOGIN/_PASSWORD`) применяется
только на пустой БД и требует минимум 12 символов (`validatePassword`).
Смена на существующей БД — только прямой правкой `password_hash`
(`src/control-plane/password.js#hashPassword`) — исключительно для dev,
слетает при сносе volume. Продакшн так не чинить.
