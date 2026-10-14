# TASK — WMM-20261014-05: Бэкапы внутри контейнеров (rev.2, MVP №19)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-14 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review; ToDo backup закрыть при коммите) |
| Baseline | `ae811a0` on main (missed-policy COMPLETED, pushed) |
| Scope | Периодические бэкапы ВНУТРИ каждого контейнера (runtime per-user + CP): in-process интервал, verify, sidecar, retention. Без хост-скриптов, без cron снаружи, без выноса данных наружу, без restore в этом срезе |
| Architecture | Rev.2 по решению владельца: данные пользователя не покидают его volume. Планировщик — внутрипроцессный (внешний крону туда нельзя — это и есть изоляция). Выгрузка бэкапов пользователем и restore — следующие срезы («потом порешаем») |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

TS §24 + MVP №19 требуют проверенных backup/restore. Состояние: hot backup только при bootstrap (`src/backup/index.js:31`), без verify, без расписания; CP-БД — только ручные копии.

Решение владельца 2026-10-14 (rev.2, отменяет внешнекрон-вариант): бэкап создаётся ВНУТРИ контейнера в собственный persistent volume; пользователь забирает файлы сам (механизм — отдельный срез); извне доступа к данным пользователя нет. Значит: никакого хост-скрипта, читающего user volumes; никакого cron снаружи; планировщик — внутрипроцессный.

Цель среза: в каждом контейнере лежат свежие (≤24ч) проверенные бэкапы своей БД с метаданными; старые чистятся; всё best-effort (бэкап никогда не роняет сервер).

## 2. Scope

In scope:

- `src/backup/index.js`: `performBackup` + verify (`integrity_check`, переиспользовать check-логику) + sidecar JSON (`created_at`, source, app version, integrity) — поведение вызова то же.
- Планировщик `startBackupLoop({db, intervalMs=24ч, backupDir?}) → stop()`: первый прогон вскоре после старта (как сегодня при bootstrap — сохранить), далее по интервалу; best-effort (ошибка → warn-лог, цикл живёт); `stop()` на shutdown (таймер unref, чтобы не держать процесс).
- Wiring: runtime `bootstrap.js` (рядом с существующим вызовом) + CP entry (`scripts/webmm-control-plane.js`, свой volume/путь через его env) — один код, два процесса.
- Retention в том же модуле (дни параметром, дефолт 7; пары db+sidecar; чужие файлы не трогать).
- Тесты: loop с фейковыми часами (срабатывание, stop останавливает, ошибка не убивает цикл, unref? — assert по поведению), verify/sidecar/retention, конкурентные записи во время бэкапа (integrity ok).
- Доки: `docs/DEPLOY.md` (где лежат бэкапы в volume, расписание, retention, права, политика «данные не покидают volume»), `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- Хост-скрипты и внешний cron — запрещены решением (изоляция данных).
- Выгрузка бэкапов пользователем (download endpoint / volume-инструкция) — следующий срез («потом порешаем»).
- Restore-процедура — следующий срез вместе с выгрузкой/загрузкой (без файла в руках restore не строится).
- Бэкап profile-директорий — как раньше: только SQLite (политика).
- Шифрование бэкапов — граница api_token (каталог уже изолирован per-user volume).
- Health-интеграция ошибок бэкапа — warn-лога достаточно в этом срезе (эндпоинты не расширяем).

## 3. Confirmed current state

- `src/backup/index.js:1-57` — `performBackup` (`db.backup()`), `cleanupOldBackups` (7 дней, `app_`), `getBackupDir` (appDir/backups); verify/sidecar/loop нет.
- Вызов: `bootstrap.js:105-106` (best-effort); CP entry бэкапа не делает вообще.
- Unit: `tests/unit/backup.test.js` (9 кейсов).
- Shutdown-пути: runtime (`index.js` → `createShutdownHandler`) и CP — оба умеют останавливать фоновое (прецеденты scheduler/notifier stop).
- Volumes per-user изолированы provisioner'ом (чужие runtime не видят чужие volumes — на это опирается изоляция бэкапов).

## 4. Required design

```text
startBackupLoop({ db, getBackupDir?, intervalMs = 24*3600*1000, logger? }):
  runOnce() = performBackup+verify+sidecar+retention (throw наружу НЕ летит —
    catch+warn внутри); первый запуск отложенный (setTimeout ~60с после старта,
    чтобы не тормозить boot — решить константой STARTUP_DELAY_MS) — hmm,
    bootstrap сегодня делает бэкап СРАЗУ: сохранить синхронный первый прогон
    как есть (не менять поведение), loop — дополнительно. Точнее: loop{schedule}
    + существующий boot-вызов не трогаем.
  timer = setInterval(runOnce, intervalMs); timer.unref?.(); stop() = clearInterval.
  Перекрытие прогонов: если предыдущий ещё идёт — скип (флаг inFlight), без очереди.

performBackup (+verify/sidecar):
  db.backup(path) -> открыть копию -> integrity_check=='ok' иначе throw ( intentional,
    наружу в loop — warn) -> sidecar {created_at, source basename (НЕ полный путь?
    путь внутри volume — не секрет, но basename достаточно), version, integrity:'ok'}.

CP wiring: scripts/webmm-control-plane.js — тот же startBackupLoop со своим
  getBackupDir (рядом с WEBMM_CP_DB_PATH) + stop на его shutdown (найти рядом,
  не выдумывать).
```

## 5. Requirements

Функциональные:

1. Через интервал — новый проверенный бэкап + sidecar; `integrity_check` копии ok.
2. Ошибка прогона (закрытая БД/нет места — эмулировать) → warn, цикл продолжает тикать (тест фейковыми часами: fail→tick→success).
3. `stop()` → новых прогонов нет (тест); процесс не висит из-за таймера (unref — тест через `timer.unref` spy? или `hasRef()===false` — зафиксировать способ).
4. Retention: пары старше N дней удаляются; свежие + чужие файлы целы; N параметризуется.
5. Concurrent writes во время бэкапа → integrity ok, снапшот читается.
6. CP-процесс: тот же модуль, свой каталог (тест с другим getBackupDir).

Нефункциональные:

- Бэкап никогда не бросает в вызывателя (bootstrap/shutdown/loop) — внутри всегда try/catch+warn.
- Без новых npm-зависимостей; без новых API/портов/эндпоинтов; ФС — только свой volume.

## 6. API/DB/security contracts

API: нет. GUI: нет. Cron: нет.

DB: схема не меняется; читаются живые writer-БД через `db.backup()` (shared-lock, writer'ы не страдают).

Security: бэкапы содержат те же секреты, что прод-БД → лежат только в изолированном per-user volume (изоляция — provisioner, перепроверена в P-1/доках); наружу в этом срезе не отдаются никак (ни API, ни монтирования, ни логов путей ВНЕ appDir? — пути внутри volume в логах допустимы как раньше: `performBackup` уже логирует путь; оставить). Egress бэкапов — ноль (тест: модуль не импортирует net/http/fetch — grep-гейт).

## 7. Implementation plan

1. [x] **Модуль**: verify+sidecar в `performBackup`, `startBackupLoop/stop`, retention-параметр (`src/backup/index.js`) + unit (loop фейковыми часами, verify, sidecar, retention, concurrent-writes, unref).
2. [x] **Wiring runtime**: loop в `bootstrap.js` (boot-вызов не трогать) + stop в shutdown-пути.
3. [x] **Wiring CP**: loop + stop в `scripts/webmm-control-plane.js` (пути через его env).
4. [x] **Docs**: `docs/DEPLOY.md` (где лежат, расписание, retention, права, политика изоляции + явные follow-ups: выгрузка/restore), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет. Rollback — удалить loop-wiring (boot-бэкап как был); verify/sidecar безвредны. Старые бэкапы без sidecar валидны как раньше.

## 9. Verification

```bash
npx vitest run tests/unit/backup.test.js tests/unit/backup-loop.test.js
npm run lint
```

Имена — рекомендация. Docker smoke не требуется (таймеры мокаются; ФС — tmp-фикстуры). Pre-existing — через `git stash`. Отдельно: `grep -rn "require.*net\|require.*http\|fetch(" src/backup/` пуст (egress-гейт).

### Фактические результаты (2026-10-14, dev-режим, host Linux)

- `npx vitest run tests/unit/backup.test.js tests/unit/backup-loop.test.js` — 27 passed (19 новых loop/verify/sidecar/retention/concurrent/unref + 8 адаптированных под контракт `{backupPath,...}`).
- `npm run lint` — 0 errors, 43 warnings (baseline через `git stash push -u`: тоже 43; +0).
- egress-гейт `grep -rn "require.*net\|require.*http\|fetch(" src/backup/` — пусто (exit 1).
- Полный `npm test` — 4 failed files (profile-path 5, control-plane-profiles 4, profile-launch 1, proxy-distribute 3): идентично baseline (stash -u); proxy-distribute — известный pre-existing флейк module-level engine-синглтона (25/25 изолированно и на baseline, и с изменениями). Новый `backup-loop.test.js` зелёный в полном прогоне.
- Соседи `bootstrap-ordering` + `bootstrap-scheduler-v1` — 13 passed (skipBackup=true, loop не стартует).
- Docker smoke не требуется (§9). Live-пруф на стенде — за владельцем (§13).

### Re-proof архитектора (2026-10-14, собственный прогон + diff-review)

- 4 файла — **40/40** (27 + 13 соседей); `npm run lint` — **0 errors / 43 warnings** (= baseline); egress-grep пуст собственным прогоном.
- Diff: verify с удалением битого файла, sidecar 0600/dir 0700, unref-таймер, in-flight скип, stop в обоих shutdown-путях, CP-каталог через его env под try/catch — всё по §4.
- Возвратный контракт `performBackup` (string→object) безопасен: единственный прод-вызыватель (bootstrap) возврат игнорирует; остальные — тесты.
- Нит (не блокер): комментарий retention про «исторические бэкапы без sidecar не трогаются» неточен — сами `.db` по префиксу чистятся (правильно), guard стоит только на sidecar. Поправить при случае одной строкой.

## 10. Acceptance criteria

1. §5 пп.1–6 — покрыты тестами, все зелёные.
2. Соседи (`backup.test.js`, bootstrap рядом) — без новых падений.
3. `npm run lint` — 0 errors, warnings = baseline.
4. В volume появляются свежие бэкапы с sidecar (тесты на tmp; live-пруф на стенде — за владельцем).
5. Документация §7 п.4 присутствует; дальше — выгрузка + restore (статус обновляет владелец).

## 11. Risks and stop conditions

- Требование хост-скриптов/внешнего cron — стоп (rev.2 запрещает доступ извне).
- Требование выгрузки/restore в этом срезе — стоп (следующие срезы).
- Требование бэкапа profile-директорий — стоп (политика §2).
- Требование шифрования — стоп (граница api_token).
- Требование новой API-поверхности — стоп.
- Долгий бэкап блокирует loop (перекрытие скипается флагом — в дизайне; очередь запрещена).
- Стоп: S3/offsite, systemd-юниты.

## 12. Documentation requirements

`docs/DEPLOY.md` (раздел: где лежат, интервал, retention, права, политика изоляции данных + follow-ups списком), `CHANGELOG.md` Unreleased. `DATABASE.md` не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Владелец на стенде видит свежие бэкапы в volume (live-пруф — за владельцем, не блокер кода).

## 14. Follow-ups (не входят)

- Выгрузка бэкапов пользователем («потом порешаем» — дизайн retrieval).
- Restore-процедура (после выгрузки/загрузки).
- S3/offsite, шифрование, systemd-альтернативы.

## 15. Persistent Goal

Довести WMM-20261014-05 (rev.2) до green: loop + verify/sidecar/retention + wiring обоих процессов + доки, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261014-05 rev.2 (TASK.md) до green: startBackupLoop/stop + verify/sidecar/retention в src/backup, wiring runtime-bootstrap и CP-entry, доки DEPLOY/CHANGELOG. Evidence: команды §9 зелёные (§10 пп.1-4), egress-grep пуст. Границы §2/§11 нерушимы (без хост-скриптов/cron/API/profile-директорий/шифрования, данные не покидают volume). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
