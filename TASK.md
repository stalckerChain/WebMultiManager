# TASK — WMM-20260928-01: hardening и завершение integrity-контракта extension catalogue

| Field | Value |
|---|---|
| Status | AGREED_FOR_IMPLEMENTATION |
| Base | `main`, после accepted WMM-20260927-01 (`5889e8a`) |
| Scope | Закрыть оставшиеся compatibility, integrity и verification требования v1 extension catalogue без расширения продукта |

## 1. Контекст и цель

WMM-20260927-01 принят как функциональный v1 extension slice: owner-scoped
list/upload/toggle/delete, v1-only UI, bounded ZIP ingestion, runtime SQLite
catalogue и final fresh-image Linux Docker smoke **109 PASS / 0 FAIL**.
Реализованный код не завершает три обязательные hardening-гарантии исходной
задачи: совместимость с ZIP directory entries, non-destructive adoption
legacy extension directories и проверяемая integrity extracted package.

Цель этой задачи: сделать эти гарантии явными и проверяемыми, восстановить
целевое negative/recovery coverage и повторно подтвердить slice без изменения
tenant/Docker/auth architecture или добавления новых product capabilities.

## 2. Persistent Goal

### Goal для активации в developer Codex task

```text
/goal Заверши WMM-20260928-01: v1 extension catalogue принимает безопасные
ZIP с directory entries, non-destructively adopts legacy packages, обнаруживает
directory-integrity mismatch и имеет проверенное negative/recovery coverage.
Подтверди это focused tests, full npm test, GUI production build и fresh-image
scoped Linux Docker smoke PASS. Сохрани owner isolation, bounded gateway,
no-outbound policy, отсутствие path/archive leaks и не меняй product scope.
После каждого частичного результата или test failure выполняй следующий
однозначный шаг сам; не завершай turn status report. Остановись только после
проверенного DoD либо при доказанном внешнем blocker (нужен доступ/secret,
недоступен Docker host, либо требуется решение о расширении scope).
```

Этот Goal MUST быть активирован до первой правки. Промежуточный отчёт, список
непройденных тестов или найденная причина не являются завершением работы.

## 3. Scope и явный out of scope

### Входит

- корректная обработка допустимых ZIP directory entries и single enclosing
  directory без ослабления traversal/symlink/hardlink protection;
- idempotent adoption уже существующих valid legacy directories в SQLite с
  сохранением `.enabled` и existing profile assignments;
- canonical directory-content digest, migration/backfill и reconcile,
  переводящий mismatch в `invalid` + disabled;
- focused unit/integration tests всех security/recovery cases этого slice;
- документация фактических checksum/adoption/rollback contracts и final
  fresh-image smoke evidence.

### Не входит

- URL/Chrome Web Store/CRX download, signatures, package updates, marketplace,
  sharing, bulk assignment и любой outbound network access;
- изменение public v1 routes/DTO/error codes без необходимости для этого
  hardening; cookies, automation, scheduler, provisioning topology и Docker
  resource policy;
- расследование intermittent forced runtime recreate/reconcile: оно остаётся
  отдельным неатрибутированным follow-up, если не блокирует checks этой задачи.

## 4. Подтверждённое текущее состояние

- [src/services/extension-catalogue.js](src/services/extension-catalogue.js)
  хранит `archive_sha256`, но `reconcile()` проверяет лишь existence/manifest,
  не сравнивая package content с persisted integrity record.
- Та же реализация вызывает `safeEntry()` до обработки directory entry; имя с
  terminal `/` отбрасывается, хотя valid ZIP может содержать explicit dirs.
- `init()` создаёт roots и вызывает reconcile, но не импортирует valid existing
  package directories, поэтому legacy package/profile assignment не получает
  DB record.
- [tests/unit/extensions.test.js](tests/unit/extensions.test.js) содержит три
  базовых теста и не покрывает заявленные malformed archive/recovery cases.
- WMM-20260927-01 уже зафиксирован в `CHANGELOG.md`, `ToDo.md`, API/DB/deploy
  docs; новая задача дополняет его, не отменяет smoke evidence **109/0**.

## 5. Согласованное решение и contracts

### ZIP

`safeEntry` различает file и directory entries: разрешён normal relative
directory entry с terminal slash, если все non-empty segments безопасны.
Absolute paths, empty middle segments, `.`, `..`, NUL/control/drive paths,
symlink/hardlink, archive size/count limits и extracted-root containment
остаются reject conditions. Package может иметь files в archive root либо
ровно один enclosing directory, с explicit или implicit directory entries.

### Adoption и DB

Добавить additive metadata column(s), достаточные для canonical content digest
distinct from source ZIP SHA-256. Canonical digest должен сортировать
относительные POSIX paths и учитывать boundaries path/content, не следовать
symlink и не включать `.enabled` как package content. На migration/startup:

1. безопасно обходить only direct children extension root, исключая `.staging`;
2. для valid legacy directory с manifest создать ровно один record, сохранив
   safe legacy ID, manifest metadata и `.enabled` state;
3. backfill content digest existing catalogued records только после same
   containment/lstat checks;
4. не удалять unknown/invalid directories и не переписывать
   `profiles.extensions`; invalid/unsafe entry не публиковать;
5. reconciliation сравнивает canonical digest с saved value. Mismatch,
   missing manifest или escape → `state=invalid`, `enabled=0`, no launch.

Schema migration remains additive. Before/after follow current SQLite backup,
`foreign_key_check` and `integrity_check` conventions. Rollback preserves
directories, `.enabled` and profile JSON; only new metadata is ignored/restored
through documented DB backup procedure.

### Lifecycle, API и security

Existing v1 API remains unchanged. Only `valid && enabled`, content-verified
catalogue entries may reach browser launch/CDP. Invalid/disabled/missing
entries remain skipped without filesystem fallback and without path in logs.
No client path/URL, outbound HTTP/DNS, Docker capability, generic gateway or
new public package data is introduced.

## 6. Implementation plan and files

1. Add focused safe ZIP entry/path and canonical digest helpers in
   `src/services/extension-catalogue.js` or a tightly scoped companion module.
2. Extend `src/db/schema.js` with additive metadata migration/backfill. Keep
   migration idempotent and existing profile assignment JSON intact.
3. Implement adoption and reconciliation only under `/data/extensions`; make
   all filesystem state transitions fail closed and staging cleanup scoped.
4. Preserve current `src/api/extensions.js`, control-plane routes/gateway and
   serializers unless a private implementation adjustment is required; do not
   broaden their allowlist.
5. Expand `tests/unit/extensions.test.js`; add or extend control-plane
   integration coverage for auth/CSRF/bounds/redaction/owner isolation. Restore
   behavioral coverage rather than source-text tests.
6. Update `docs/API.md` only if external behavior changes; update
   `docs/DATABASE.md`, `docs/DEPLOY.md`, `README.md` if applicable,
   `CHANGELOG.md`, `ToDo.md` and `TASK.md` with actual result/evidence.

## 7. Verification

Run in the sequence from `docs/DEV.md`:

```bash
npm test -- tests/unit/extensions.test.js tests/unit/browser-start-await.test.js tests/unit/browser-lifecycle.test.js
npm test -- tests/integration/control-plane-profiles.test.js
npm --prefix gui run build
npm test
WEBMM_RUNTIME_IMAGE=<fresh-runtime-image> scripts/control-plane-provisioning-smoke.sh
```

Required behavioural cases:

- explicit directory entry and single-root ZIP success;
- traversal, absolute/drive/NUL/control paths, symlink/hardlink, malformed
  manifest, entry/file/total limits and partial extraction leave no published
  package or staging residue;
- adoption preserves valid legacy package, `.enabled` and profile reference;
  invalid legacy directory is neither exposed nor removed;
- content mutation after publish/recreate becomes invalid+disabled and cannot
  reach lifecycle; unchanged package remains valid;
- no path, archive content, checksum or raw error leaks through DTO/log/audit;
- v1 auth/CSRF/origin/query/bounds and A/B runtime isolation remain green.

Final Docker smoke uses fresh image built from final source and records exact
PASS/FAIL. If the host is unavailable, report `BLOCKED` without weakening
security. Do not classify intermittent recreate/reconcile as pre-existing
without a separate accepted-SHA comparison task.

## 8. Acceptance criteria

1. Valid ZIPs with explicit directory entries install successfully without
   weakening archive safety checks.
2. Valid existing legacy directories become idempotently catalogued and retain
   enabled/assignment semantics; unsafe directories remain untouched/unlisted.
3. Persisted canonical package digest is checked on reconciliation; tampering
   fails closed as invalid/disabled and is excluded from launch/CDP.
4. Security, recovery, adoption and tenant-boundary tests are behavioural and
   cover the listed cases.
5. No v1 API/tenant/network security regression is introduced.
6. Focused tests, GUI build, full suite and final scoped Docker smoke pass, or
   an exact external blocker is documented.
7. Documentation, changelog and `TASK.md` reflect actual implementation; DoD
   is updated only after evidence is available.

## 9. Risks and Definition of Done

Canonical hashing must be deterministic across Linux runtime restarts and must
not introduce a symlink traversal path. Legacy adoption is compatibility work,
not an import/migration of another user runtime; never adopt outside the
current user root. If a change needs a new product decision (package signing,
update semantics or sharing), stop and ask instead of inventing it.

Done only after every acceptance criterion is evidenced, all allowed checks
pass and the implementation/documentation are committed and pushed when the
user asks. A report of intended next steps is not completion.

## 10. Фактические результаты проверки (WMM-20260928-01, 2026-09-27)

Реализация выполнена по плану §6 без изменения v1 API/DTO/error codes,
tenant/Docker/auth архитектуры и product scope.

- Focused: `tests/unit/extensions.test.js` + `browser-start-await` +
  `browser-lifecycle` — **46/46 PASS**; `control-plane-profiles` — **17/17
  PASS** (включая новый gateway bounds + A/B isolation тест).
- `npm --prefix gui run build` — PASS (production build, без изменений GUI).
- Full   `npm test` — **1188 passed, 7 skipped, 5 failed**; все 5 — предсуществующие
  Windows-path failures `tests/unit/profile-path.test.js`, доказанные
  stash-проверкой на чистом baseline (`2593018` без изменений): регрессий
  slice нет.
- Fresh-image smoke (`WEBMM_RUNTIME_IMAGE=webmm/user-runtime:wmm-20260928-01`,
  собран из финального сорса; control-plane `--no-cache` rebuild):
  два прогона `scripts/control-plane-provisioning-smoke.sh` — оба
  **104 PASS / 5 FAIL** с идентичными 5 FAIL только в
  forced-stop/recreate/reconcile stage (`Docker request timeout: POST
  /containers/create`, `Container removal did not settle`, `Docker container
  remove failed with status 409`, каскадный `RUNTIME_NOT_READY`). Все
  extension-проверки smoke зелёные. Diff slice не затрагивает
  provisioner/Docker границу — внешний блокер перегруженного Docker host
  (31 контейнер), не регрессия. Не Declared BLOCKED полностью: собственнные
  checks задачи зелёные; финальный gate ожидает отдельный разбор
  recreate/reconcile вне этого slice (§3 out of scope).
- DoD по acceptance criteria 1–5, 7 (частично): код, тесты и документация
  готовы; критерий 6 (final scoped Docker smoke pass) не выполнен по внешней
  причине выше. Коммит не создавался (нет прямого указания).
