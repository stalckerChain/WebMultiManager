# TASK — WMM-20261015-03: Restart-policy (перезапуск после ребута хоста)

| Field | Value |
|---|---|
| Status | COMPLETED 2026-10-15 — реализовано разработчиком, проверено архитектором (re-proof лично: собственный прогон + diff-review incl. reconcile-ветка и оба compose-рендера; ToDo hardening-1 закрыть при коммите) |
| Baseline | `3c9a52f` on main (bot i18n COMPLETED, pushed) |
| Scope | `restart: unless-stopped` в compose (CP) + harness + `RestartPolicy` в provisioner HostConfig + проверка совместимости с reconcile + дока. Без смены логики reconcile, без новых эндпоинтов |
| Architecture | Мелочь с подвохом: Docker-restart воскрешает контейнеры мимо provisioner-ensure, поэтому обязательна проверка, что boot-reconcile корректно подбирает уже-бегущие рантаймы (он для этого и спроектирован — `reconcileRuntimes` + registry truth). `unless-stopped` (не `always`) — уважаем ручную остановку оператора |
| Persistent Goal | §15 ниже, активировать до реализации |

## 1. Context and goal

Найдено разбором hardening (2026-10-15): нигде нет restart-политики — ни в `compose.yaml`, ни в `docker-compose.user-runtime.yml`, ни в `src/provisioner/docker.js` (grep пуст). После ребута хоста не встанет ничего: ни CP, ни user runtimes. Recovery после рестарта (TS §22, инвариант reconcile) фактически требует внешнего рестарта, которого нет.

Цель: хост ребутнулся → всё само поднялось в штатный вид (CP → reconcile → рантаймы на месте).

## 2. Scope

In scope:

- `compose.yaml`: `restart: unless-stopped` сервису control-plane (проверить остальные сервисы файла — если есть ещё, тем же).
- `docker-compose.user-runtime.yml`: `restart: unless-stopped` harness-контейнеру.
- `src/provisioner/docker.js`: `HostConfig.RestartPolicy = { Name: 'unless-stopped' }` при создании user runtime (найти место сборки HostConfig — не выдумывать; только это поле, остальное не трогать).
- Проверка reconcile-совместимости: boot при уже-бегущих контейнерах (Docker их воскресил раньше CP) — `reconcileOnBoot`/`reconcileRuntimes` обязан увидеть running и записать правду, а не пересоздать/убить. Доказать существующими тестами (`control-plane-provisioner`, `control-plane-runtime`, reconcile-юниты) + код-ревью ветки running в reconcile (какую именно — найти и сослаться в evidence).
- Доки: `docs/DEPLOY.md` (поведение при ребуте: порядок подъёма, ручной стоп уважаем), `CHANGELOG.md` (Unreleased).

Out of scope (строго, с причинами):

- `always` вместо `unless-stopped` — операторский стоп свят (документировать).
- Смена логики reconcile/ensure — только чтение+проверка, правки лишь если найдётся баг (тогда стоп и доклад — это уже другая задача).
- Healthcheck-зависимости (`depends_on` + `condition`) — отдельно (health-срез).
- Автобутылка provisioner-демона (systemd unit provisioner уже есть в `deploy/` — не трогать).

## 3. Confirmed current state

- `compose.yaml:40-` — сервис control-plane (build, image, container_name, ports loopback, healthcheck `:121-122`), restart отсутствует.
- `docker-compose.user-runtime.yml:20-` — harness `user-runtime` (limits 2cpu/4g/pids, healthcheck `:81`), restart отсутствует.
- `src/provisioner/docker.js` — `createContainer` без RestartPolicy (grep `restart|HostConfig` пуст — проверять актуальный builder при реализации).
- Reconcile: `reconcileOnBoot` (`control-plane/reconcile.js:21-40`, через `reconcileRuntimes`, fail-open warn при недоступности provisioner); registry — источник правды.
- `deploy/` — только provisioner units (app-юнитов нет — не создавать в этом срезе).

## 4. Required design

```text
compose.yaml (control-plane) += restart: unless-stopped
docker-compose.user-runtime.yml (user-runtime) += restart: unless-stopped
provisioner createContainer HostConfig += RestartPolicy: { Name: 'unless-stopped' }

Порядок подъёма после ребута (документировать как есть, не менять):
  Docker воскрешает контейнеры -> CP boot -> reconcileOnBoot сверяет
  registry с фактом (running остаётся running) -> provisioner ensure
  дотягивает отсутствующих. Ручной `docker stop` / compose stop —
  unless-stopped НЕ воскрешает (проверить чтением доки Docker? нет —
  это базовое поведение unless-stopped, фиксируется утверждением).
```

## 5. Requirements

Функциональные:

1. Во всех трёх местах политика стоит (grep-proof + compose-config валидация: `docker compose config` парсится без ошибок — выполнить, Docker daemon для этого не нужен).
2. Reconcile при уже-running контейнере: recorded truth = running, без recreate/remove (тест: существующий reconcile-набор зелёный + указать в evidence, какая ветка это покрывает).
3. Ручной стоп не воскрешает (утверждение по семантике unless-stopped + дока; живого ребута хоста в CI нет — live-пруф за владельцем).
4. Provisioner-тесты зелёные (ensure/remove/reconcile/concurrency — без новых падений).

Нефункциональные:

- Ноль изменений поведения при нормальной работе (политика срабатывает только на daemon-restart).
- Без новых зависимостей/эндпоинтов/таблиц.

## 6. API/DB/security contracts

API/DB без изменений. Security: рестартнутый контейнер стартует с тем же server-owned контрактом (labels/volumes/networks не меняются политикой); новых capability нет. Дока фиксирует порядок подъёма.

## 7. Implementation plan

1. [ ] **Compose**: 2 строки + `docker compose config` (+ harness-файл если парсится отдельно).
2. [ ] **Provisioner**: `RestartPolicy` в HostConfig + unit/integration существующими тестами (fake-Docker assert на поле).
3. [ ] **Reconcile-аудит**: найти ветку running, сослаться + прогнать reconcile-набор.
4. [ ] **Docs**: `DEPLOY.md` (ребут-поведение), `CHANGELOG.md` (Unreleased).

## 8. Migration and rollback

Миграций нет. Rollback — убрать 3 строки/поле (контейнеры остаются как были; уже-рестартнутые не пострадают).

## 9. Verification

```bash
docker compose config
npx vitest run tests/integration/control-plane-provisioner.test.js tests/integration/control-plane-runtime.test.js
npm run lint
```

Docker daemon для `config` не нужен. Живой ребут хоста — live-пруф владельца (не блокер). Pre-existing — через `git stash`.

### Re-proof архитектора (2026-10-15, собственный прогон + diff-review)

- 3 политики: обе compose-строки в рендере (`restart: unless-stopped` — проверено `docker compose config` с фиктивным env, daemon не нужен), `RestartPolicy` в `buildContainerConfig` + hardening-контракт (absence `always` проверена).
- Reconcile-ветку видел глазами (§10 п.4 закрыт): found → только `setState`, orphans — только диагностика («no automatic deletion»); новый reboot-тест (updated: 0, один read-only `reconcileRuntimes`) зелёный.
- Затронутый набор — **31/31**; `npm run lint` — **0 errors / 43 warnings** (= baseline).
- Расхождение +3 в полном прогоне разрешено: изолированный `control-plane-profiles` даёт ровно baseline-четвёрку (4/4) и на detached-HEAD worktree, и в рабочем дереве — это load-флейк полного сьюта, не регрессия среза (срез профилей не касается вообще). Worktree удалён.

## 10. Acceptance criteria

1. §5 пп.1–4 — evidence (config-вывод + тесты + ссылка на reconcile-ветку).
2. `npm run lint` — 0 errors, warnings = baseline.
3. Документация §7 п.4 присутствует; дальше — остальные hardening-пункты (статус обновляет владелец).

## 11. Risks and stop conditions

- Reconcile при running делает recreate/remove — стоп, доклад (баг вне скоупа).
- Требование `always` — стоп (unless-stopped решено).
- Требование depends_on/health-условий — стоп (health-срез).
- Требование systemd-юнитов приложения — стоп (не в этом срезе).
- Живой ребут в CI — невозможен, live-пруф за владельцем.

## 12. Documentation requirements

`docs/DEPLOY.md` (ребут-поведение + unless-stopped семантика), `CHANGELOG.md` Unreleased. Остальное не трогать. Русский — основной. SLO нет.

## 13. Definition of Done

§10 полностью с evidence. Владелец ребутает стенд и видит самоподъём (live-пруф — за владельцем, не блокер кода).

## 14. Follow-ups (не входят)

- Health split (live/ready) + depends_on.
- Лимиты в provisioner.
- Reverse-proxy артефакт.

## 15. Persistent Goal

Довести WMM-20261015-03 до green: 3 политики + reconcile-аудит + доки, §10 с evidence. После failure — конкретный следующий шаг из §7/§9, не status report. Стоп только по §11.

```text
/goal
Доведи WMM-20261015-03 (TASK.md) до green: restart unless-stopped в compose/harness/provisioner-HostConfig, reconcile-аудит running-ветки, DEPLOY+CHANGELOG. Evidence: docker compose config + тесты provisioner/runtime + lint (§10 пп.1-2). Границы §2/§11 нерушимы (без смены reconcile, без always, без health-зависимостей). После каждой неудачи — следующий конкретный шаг, не отчёт. Стоп только по §11 с доказательством и следующим безопасным действием. Перед первой правкой активируй этот goal.
Девелопер: активируй этот блок до первой реализации.
```
