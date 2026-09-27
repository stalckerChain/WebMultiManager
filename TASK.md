# TASK — нет активной задачи

| Field | Value |
|---|---|
| Status | NO_ACTIVE_TASK |
| Last accepted task | WMM-20260928-02 — безопасная v1 миграция profile cookies |
| Accepted implementation SHA | `ba33363` |
| Branch | `main` |

WMM-20260928-02 принят как завершённый vertical slice. Пользователь управляет
cookies только своего profile через authenticated v1 control plane и приватный
runtime adapter: list, bounded in-memory JSON/Netscape import, JSON/Netscape
export и clear. Legacy `/api/cookies` не является public v1 route.

Подтверждённые contracts:

- пять literal owner-scoped operations, session и CSRF для мутаций; без generic
  proxy, query forwarding или runtime auto-start;
- import до 500 KiB и 5000 entries валидируется до transactional replacement
  pending one-shot queue; untrusted source не пишется в tmp/data/log/audit;
- running export читает CDP, stopped export — pending queue; операция export не
  запускает/останавливает browser;
- `Network.setCookies` и `Network.getAllCookies` выполняются в page-target
  `Target.attachToTarget` session. Apply создаёт `about:blank` только при
  отсутствии page target, export никогда не создаёт вкладку;
- cookie values, raw CDP/parser errors, credentials и runtime internals не
  попадают в non-owner responses, logs, audit или errors.

Evidence:

- архитектурный review: CDP transport поддерживает `sessionId`; target-session
  вызовы и fail-safe queue semantics покрыты тестами;
- локальная проверка после финального commit: **62 passed, 5 skipped** в
  cookie/CDP/control-plane/profile-launch наборе; GUI production build PASS;
- developer evidence на Linux: full `npm test` — **1213 passed, 7 skipped,
  5 pre-existing profile-path failures**; Windows additionally has documented
  legacy `provisioner-socket` test baseline;
- fresh final-image scoped Docker smoke: **33/33 PASS**, включая
  `import 200 -> start running -> export running 200 -> queue consumed ->
  stop -> clear -> remove`. Evidence sanitized: no cookie values/secrets.

Незакрытые product directions, не являющиеся частью этого slice: cookie
synchronizer, account setup, individual editing, bulk actions, URL/file-path
import, sharing и automation. Новая задача формируется только после отдельного
выбора следующего scope.
