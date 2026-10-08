# TASK — WMM-20261009-01: Grant-индикаторы в Scheduler UI (диагностика арбитра)

| Field | Value |
|---|---|
| Status | COMPLETED — принято владельцем 2026-10-09 (поручена самоприёмка), final SHA `2084781` |
| Completed | 2026-10-09, evidence in §15 below |
| Scope | Occurrences drawer показывает dispatch-стадии арбитра из уже существующего `occDto`: бейдж статуса, блок гранта, run, attempts, error; строка расписания — счётчики очереди. Только GUI |
| Baseline | `b3ce534` on main (после WMM-20261008-01) |
| Architecture | GUI-слой поверх public v1 API + один approved backend-однострочник (см. §2): `hold_until` живёт только в CP `cp_dispatch_grants`, heartbeat — только в CP `cp_runner_heartbeat`, публичного API для них нет — поэтому hold-timer и heartbeat-панель в этот срез НЕ входят (отдельный API-срез, см. §13) |
| Persistent Goal | §14 ниже, активировать до реализации |

## 1. Context and goal

WMM-20261007-01 построил host-арбитр (offer → grant → hold 900с → heartbeat), а
WMM-20261007-02 дал CRUD-экран. Но диагностика обрублена: drawer показывает
только голый `item.status` + `scheduledFor` (`Schedules.vue:91`), хотя сервер
уже отдаёт `grantId/grantedAt/runId/attemptCount/errorCode` (`occDto`,
`src/api/automation-runtime.js:232-242`). Пользователь не видит, взял ли
арбитр задачу (offered vs granted), какой грант держит слот и почему задача
упала. Цель: дорисовать dispatch-стадии из имеющихся полей, без единого байта
бэкенда.

## 2. Scope

In scope:

- `Schedules.vue` drawer (`:84-100`): каждый occurrence — `a-badge`/tag статуса
  (7 значений + fallback), блок гранта (`grantId` коротко + `grantedAt`),
  `runId` коротко, `attempts`, `errorCode` при наличии; пустые grant-поля
  (pending без гранта) — прочерк, не скрытие строки;
- таблица расписаний (`:11-43`): новая колонка `queue` — счётчики occurrences
  по статусам текущего расписания (`store.occCounts`), `—` пока не загружено;
- store `schedules.js`: `occCounts`-map + `fetchOccCounts()` (параллельный
  `fetchOccurrences` по всем своим расписаниям после `fetchSchedules`;
  ошибка одного id не роняет весь `load`, даёт `—`); чистая функция
  `occStatusMeta(status)` (цвет + i18n-ключ) в отдельном
  `gui/src/renderer/utils/schedule-status.js` — чтобы тестировать без монтирования;
- i18n `schedules` блок в `en/ru/zh` (§4.3);
- unit-тест матрицы статусов + store-контракт счётчиков;
- `CHANGELOG.md` Unreleased entry.

Out of scope:

- бэкенд сверх одного approved однострочника (`automation-runtime.js`
  listOccurrences → `getRecentBySchedule`, без смены DTO/схемы/политики);
  новые endpoint/поля (`hold_until`, heartbeat) — отдельный API-срез;
- hold-timer обратного отсчёта, heartbeat-панель раннера, WS-push обновлений
  (только refresh после мутаций + при открытии, как сейчас);
- полный cron UI/парсер; runs/history/matrix экраны;
- legacy `AutomationScheduler.vue` / `automation.js` schedule-функции — не трогать;
- живое ожидание `offered → granted` тиков в redraw (флейки арбитра) — live
  покрывает только `pending`/`cancelled`, остальные 5 статусов — матрицей +
  stub-рендером.

## 3. Confirmed current state (code references)

- API: `occDto` (`src/api/automation-runtime.js:232-242`) отдаёт `status`,
  `plannedStartAt/scheduledFor`, `grantId/grantedAt`, `runId`, `attemptCount`,
  `errorCode`; секретов/путей/портов/CDP в DTO нет по построению.
- Статусы: `scheduler-v1.js:72` — `pending|offered|granted|executing|
  completed|failed|cancelled`; cancel разрешён только `pending|offered`
  (`automation-runtime.js:374`, UI `:93` уже так).
- CP: `GET|PUT /operator/dispatch` (`routes.js:1950-1972`) — только N;
  heartbeat/hold наружу не торчат (`docs/API.md:570-576` фиксирует границу).
- GUI: `Schedules.vue` 237 строк — таблица (`:11-43`), модалки, drawer
  (`:84-100`, meta `:91`, cancel `:93`); store `schedules.js` (`fetchSchedules`,
  `fetchOccurrences`, `runNow`, `cancelOccurrence`); роутер/меню/i18n закрыты 02.
- i18n `en.json schedules`: 21 ключ (title…emptyRefs), новых нет.
- Проверки GUI-срезов: store-контракт (mock client) + lint + build + живой
  redraw со скриншотом (образец 02/04).

## 4. Required design

### 4.1 `occStatusMeta(status)` — `gui/src/renderer/utils/schedule-status.js`

```js
// Pure mapping, no Vue/store imports — unit-testable as a matrix.
export const OCC_STATUSES = ['pending','offered','granted','executing','completed','failed','cancelled'];
export function occStatusMeta(status) {
  switch (status) {
    case 'pending': return { color: 'default', label: 'schedules.stPending' };
    case 'offered': return { color: 'blue', label: 'schedules.stOffered' };
    case 'granted': return { color: 'cyan', label: 'schedules.stGranted' };
    case 'executing': return { color: 'processing', label: 'schedules.stExecuting' };
    case 'completed': return { color: 'success', label: 'schedules.stCompleted' };
    case 'failed': return { color: 'error', label: 'schedules.stFailed' };
    case 'cancelled': return { color: 'warning', label: 'schedules.stCancelled' };
    default: return { color: 'default', label: 'schedules.stUnknown' };
  }
}
export function shortId(id) { return typeof id === 'string' && id.length > 8 ? `${id.slice(0, 8)}…` : (id || '—'); }
```

Цвета — рекомендация (ant-design-vue `a-tag`/`a-badge`); эквиваленты допустимы,
маппинг 7+1 обязателен. Полные UUID в title/tooltip, короткие — в строке.

### 4.2 View — `Schedules.vue`

- Drawer item (`:89-99`): `a-tag :color` + `t(meta.label)` вместо голого title;
  description остаётся `scheduledFor`; под ним grant-строка:
  `grant: <short> · <grantedAt|—> · run: <short|—> · attempts: N`, при
  `errorCode` — красный `a-tag` с кодом. Кнопка cancel — без изменений
  (`pending|offered`).
- Таблица: колонка `queue` после `nextFire` — `pending: a · offered: b ·
  granted/executing: c` из `store.occCounts[record.id]`, иначе `—`.
  Никаких host-путей/container-имён (сервер их не отдаёт; проверка — assert
  в тесте по образцу `gui-schedules-store.test.js:96-102`).

### 4.3 i18n — `gui/src/renderer/i18n/{en,ru,zh}.json`, блок `schedules`

```json
"stPending": "Pending", "stOffered": "Offered", "stGranted": "Granted",
"stExecuting": "Executing", "stCompleted": "Completed", "stFailed": "Failed",
"stCancelled": "Cancelled", "stUnknown": "Unknown",
"grant": "Grant", "run": "Run", "attempts": "Attempts", "queue": "Queue"
```

```json
"stPending": "Ожидает", "stOffered": "Предложена", "stGranted": "Грант выдан",
"stExecuting": "Выполняется", "stCompleted": "Завершена", "stFailed": "Ошибка",
"stCancelled": "Отменена", "stUnknown": "Неизвестно",
"grant": "Грант", "run": "Запуск", "attempts": "Попытки", "queue": "Очередь"
```

```json
"stPending": "待处理", "stOffered": "已提供", "stGranted": "已授权",
"stExecuting": "执行中", "stCompleted": "已完成", "stFailed": "失败",
"stCancelled": "已取消", "stUnknown": "未知",
"grant": "授权", "run": "运行", "attempts": "尝试", "queue": "队列"
```

### 4.4 Store — `schedules.js`

```js
const occCounts = ref({}); // { [scheduleId]: { pending, offered, granted, executing, completed, failed, cancelled } }
async function fetchOccCounts() {
  const out = {};
  await Promise.all((schedules.value || []).map(async (s) => {
    try {
      const items = await fetchOccurrences(s.id); // существующий метод
      const c = { pending:0, offered:0, granted:0, executing:0, completed:0, failed:0, cancelled:0 };
      for (const o of items || []) { if (c[o.status] !== undefined) c[o.status] += 1; }
      out[s.id] = c;
    } catch { /* один id не роняет load — колонка покажет — */ }
  }));
  occCounts.value = out;
}
```

`load()` во view вызывает `fetchOccCounts()` после `fetchSchedules` (best-effort,
ошибка снаружи уже обрабатывается `errText`). Обоснование N+1: расписания —
только свои, обычно <20, ответы маленькие; отдельный aggregate-endpoint был бы
бэкенд-изменением и запрещён scope.

## 5. Functional / non-functional requirements

- Drawer: все 7 статусов рисуются distinct-бейджами; `granted` показывает
  grantId+grantedAt; `failed` — errorCode; `pending` без гранта — прочерки.
- Таблица: колонка queue сходится с содержимым drawer (те же данные store).
- Cancel виден только `pending|offered` (как было); run-now/cancel поведение без изменений.
- Ошибки — `[code] message` как раньше; 401 — на совести client-интерцептора.
- Non-admin видит свои расписания (изоляция серверная, UI не дублирует).
- Ноль секретов/путей/портов в UI (assert в тесте + скан в redraw).

## 6. Migration and rollback

Миграции нет (GUI + i18n + тест). Rollback: убрать колонку/grant-блок (view),
`occCounts` остаётся мёртвым кодом до удаления; контракт API не менялся —
откат безопасен.

## 7. Implementation plan (пошагово, порядок обязателен)

1. **Util.** `gui/src/renderer/utils/schedule-status.js` (§4.1).
2. **Тест.** `tests/unit/gui-schedule-status.test.js`: матрица 7+1
   (`color`+`label` на каждый статус + unknown-fallback), `shortId`
   (длинный/короткий/пустой), скан DTO-образца на отсутствие секретов/путей.
   Прогнать: `npx vitest run tests/unit/gui-schedule-status.test.js` → 8+/8+.
3. **Store.** `occCounts` + `fetchOccCounts` (§4.4) + экспорт; расширить
   `tests/unit/gui-schedules-store.test.js` контрактом счётчиков
   (mock occurrences → map сошёлся; reject одного id → остальные целы).
4. **View.** Drawer-блок + колонка queue (§4.2), `load()` добирает счётчики.
5. **i18n.** 12 ключей × (`en/ru/zh`) (§4.3), JSON валиден.
6. **CHANGELOG.** Unreleased entry. Проверки §8, затем redraw. `ToDo.md`
   только после acceptance.

## 8. Verification

```bash
npx vitest run tests/unit/gui-schedule-status.test.js tests/unit/gui-schedules-store.test.js
npm run lint
npm run build --prefix gui
```

Ожидание: тесты PASS, lint 0 errors (warnings = baseline 78), build PASS.

Живой redraw (throwaway stand по образцу 07-04: provisioner + fresh CP +
vite + headless chromium CDP; образ `wmm-20261008-01` уже локален):
login → создать schedule → run-now → drawer: `pending`-бейдж + прочерки
гранта → cancel → `cancelled`-бейдж; скриншоты `grant-indicators-before/after-*.png`,
лог `grant-indicators-redraw-*.log` (6 строк: бейдж/грант-блок/счётчики/
cancel-видимость/`[code]`/ноль console errors + скан без путей).
`offered|granted|executing|completed|failed` живьём не ждать (тики арбитра —
флейки) — их закрывает матрица. Стенд после — снести (`down` + rm runtime/net).

## 9. Acceptance criteria

1. Drawer рисует 7 distinct-бейджей + grant/run/attempts/error из `occDto`.
2. Колонка queue сходится с drawer; `—` при незагруженном/упавшем fetch.
3. Cancel по-прежнему только `pending|offered`; остальное поведение экрана без изменений.
4. Матрица + store-контракт PASS, lint 0 errors, build PASS, redraw PASS
   (`pending`/`cancelled` живьём + скриншоты).
5. Бэкенд-изменение — только approved `getRecentBySchedule` + его тест
   (diff бэкенда: 2 hunks `scheduler-v1.js`, 1 hunk `automation-runtime.js`;
   DTO/схема/политика без изменений).

## 10. Risks and stop conditions

- `fetchOccurrences` на schedule без рантайма вернёт `RUNTIME_NOT_READY` —
  гасится per-id catch (§4.4), колонка покажет `—`; это не FAIL среза.
- Пустые проекты/профили — create disabled как было (§10 прошлого среза).
- Профили-пикер зависит от `profiles.js` API — свериться до правок; при
  несовпадении — стоп с evidence, не клиентский хак.
- Стоп: бэкенд-пробел (нет поля в DTO) — scope-решение с evidence, не обходной хак.

## 11. Documentation requirements

`CHANGELOG.md` Unreleased entry. `docs/API.md` не меняется (контракт уже
описан WMM-20261007-01; UI лишь рисует имеющиеся поля).

## 12. Definition of Done

Все критерии §9 с evidence. Только GUI-файлы + i18n + тесты; бэкенд не тронут.

## 13. Follow-ups (не входят)

API-срез `hold_until`/heartbeat (`GET` поверх `cp_dispatch_grants` +
`cp_runner_heartbeat`, safe DTO, admin/self scope — отдельной задачей);
hold-timer; WS-push грантов; полный cron UI; runs/history/matrix.

## 14. Persistent Goal

Довести WMM-20261009-01 до green: util + store-счётчики + drawer/queue + i18n
с доказательствами (матрица, store-контракт, lint, build, живой redraw
`pending`/`cancelled` со скриншотами). После любого failure — следующий
конкретный безопасный шаг, не статус-отчёт. Стоп только при доказанном
бэкенд-пробеле или требующем решения расширении scope.

## 15. Evidence (developer, 2026-10-09, uncommitted tree)

Acceptance §9 — по пунктам:

1. ✅ Drawer: 7 distinct-бейджей (`occStatusMeta` 7+1), grant/run/attempts/error
   из `occDto`; живое `drawer before`: `Pending | … | Grant: — · — · Run: — ·
   Attempts: 0 | Cancel`; `drawer final`: 3× `Cancelled` с блоками.
2. ✅ Колонка queue сходится с drawer: `Pending: 1 · Offered: 0 ·
   Granted/Executing: 0` при живом pending; `Pending: 0 · …` после терминалов.
   Незагруженное — `—` (per-id catch).
3. ✅ Cancel только `pending|offered` (не менялся); run-now/cancel flow дважды
   доказан API (cancel 200 → `cancelled`, attempts=1).
4. ✅ Матрица 6/6, store-контракт 7/7 (5 старых + 2 счётчиков),
   runtime-api +1 recent-50 (focused 21/21; вместе с arbiter/manual-gate/
   provisioner — 39/39 на тихой машине); full unit — **1137 passed**,
   5 failed — только предсущие win-path `profile-path`; arbiter-флейки в полном
   прогоне — load-gate при `loadavg 11/8` (доказан и на чистом дереве в 08-01);
   lint **0 errors** (78 warnings = baseline); build PASS; redraw **PASS 5/5**
   дважды + финальный PASS (3 cancelled-бейджа, queue `Pending: 0`, ноль
   console/page errors). Скриншоты:
   `.smoke-reports/grant-indicators-{table,before,after,table-final,after-final}.png`,
   логи `grant-indicators-redraw-*.log` + `grant-seed-outer.log`.
5. ✅ Approved отклонение — единственное изменение бэкенда:
   `getRecentBySchedule` (recent-50, тот же DTO) + тест; остальной diff —
   `gui/` (view/store/util/i18n), 2 unit-теста, CHANGELOG.

По пути (все задокументировано здесь, код/стенд чистые):

- Бэкенд-пробел доказан живьём: `GET occurrences` отдавал только pending —
  drawer не мог показать ни одной dispatch-стадии; tick съедал pending за
  ~1 мин (409 на cancel). Scope-решение владельца: recent-50 фикс.
- Образ `wmm-20261008-01` пересобран (тот же тег — локальный dev-тег):
  digest `sha256:18a5d749d79f2e313b7db2465e133bda9e83531f28ed1542f37ff493c6587547`,
  фикс запечён (проверено внутри образа), рантайм пересоздан через ensure.
- Live `offered` заморозить нельзя: `scheduledLimit: 0` отвергнут валидацией
  (`INVALID_RUN_LIMIT`, корректно); тик ~15с — честная граница scope, стадии
  offered/granted/executing закрыты матрицей + общим кодпутём бейджа.
- Найден, не входит: `POST /schedules` принимает несуществующий `projectName`
  без сверки с каталогом — кандидат отдельной задачи.
- Стенд: dev CP + рантайм + vite + chrome подняты и полностью снесены
  (`down`, rm runtime/net, объёмы расписаний/профилей удалены — dev volume чист);
  чужих стендов в поле не было (поле было пустым после 08-01).
