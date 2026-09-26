# TASK — Stream Gateway Security Closure and Final Acceptance

| Field | Value |
|---|---|
| Task ID | WMM-20260926-01 |
| Revision | 1 |
| Status | ACCEPTED — 2026-09-26 |
| Branch | main |
| Required predecessor | WMM-20260925-02 implementation at `ef3f5d5` |
| Final implementation SHA | `28a1139f4b80f9093dce9eeb6823a388969953c3` |
| Acceptance/evidence SHA | `19f3776` |

## Acceptance record

**Architect decision: ACCEPTED, 2026-09-26.** Review confirmed the two
original blockers are closed: production stream gateway fails closed without
one exact configured public Origin, and every foreign/query/malformed public
Upgrade is rejected and socket-closed before session, ticket or runtime work.

Final target Linux Docker evidence on implementation SHA `28a1139` reports
`94 PASS / 0 FAIL`. Independent focused verification reports 44/44 stream
tests passed; lint has 0 errors (73 documented pre-existing warnings); GUI
production build and `git diff --check` pass. No security/topology regression
was identified.

## 1. Почему нужна эта задача

В WMM-20260925-02 уже реализованы one-use stream ticket, public noVNC WSS
gateway, private runtime bridge и Vue viewer. Реализация не принята: review
нашёл два security blocker'а, а приложенный Linux smoke был выполнен из
uncommitted working tree до final SHA.

Эта задача **не строит stream заново**. Она закрывает ровно эти известные
дефекты, подтверждает их тестами и даёт final committed-SHA evidence.

## 2. Подтверждённая текущая база

- Public gateway: `src/control-plane/stream-gateway.js`,
  `GET /api/v1/browser-stream`.
- Ticket repository: `src/control-plane/stream-tickets.js`; token хранится
  только как SHA-256, TTL 60 seconds, consume atomic.
- Private bridge: `src/api/stream-bridge.js`; он один может dial
  runtime-local `ws://127.0.0.1:<allocated-port>` websockify.
- Control-plane bootstrap: `scripts/webmm-control-plane.js`.
- Current implementation commits: `32b51d9`, `ef3f5d5`.
- Existing focused tests: `tests/unit/stream-gateway.test.js`,
  `tests/unit/stream-bridge.test.js`,
  `tests/unit/control-plane-stream-tickets.test.js`,
  `tests/integration/control-plane-browser.test.js`.

Do not remove or redesign ticket binding, derived runtime Bearer, private
bridge, loopback target validation, user isolation, existing lifecycle routes,
Docker topology, browser sandbox or GUI noVNC flow.

## 3. Required outcome

After this task, the product must be able to claim the following precisely:

1. Production control plane does not start stream gateway unless one exact
   public HTTPS Origin is configured.
2. Every WebSocket upgrade on the public control-plane listener is either the
   one allowed stream endpoint or is actively rejected and socket-closed; a
   random path cannot retain a file descriptor.
3. A same-origin authenticated user can obtain one ticket and view only their
   running browser. Different users, expired/replayed tickets and all malformed
   upgrades remain denied.
4. The final committed SHA, not an uncommitted working tree, passes the target
   Linux Docker smoke with `FAIL=0`.

## 4. Mandatory corrections

### 4.1 Fail closed public Origin configuration

Production public gateway MUST require `WEBMM_CP_PUBLIC_ORIGIN`.

- It must be a single absolute HTTPS origin: scheme `https:`, no path beyond
  optional trailing slash, no query, fragment, credentials, wildcard or list.
- Normalize once at boot and compare a browser `Origin` by exact normalized
  origin, not host-only matching.
- The incoming `Host` must equal the configured origin host and port.
- Missing, malformed, HTTP, wildcard, multi-origin or mismatched configuration
  fails control-plane startup before listening; it must not silently use the
  old host-match fallback.
- Browser stream upgrades require an `Origin`. Missing Origin is denied.
- Local non-TLS development is permitted only under an explicit existing/new
  development flag with an exact `http://localhost[:port]`,
  `http://127.0.0.1[:port]` or `http://[::1][:port]` origin. It must never
  be enabled merely because production configuration is absent. Document its
  name and default false value.
- Add the production variable to the real compose/environment template and
  deployment docs. Do not put secrets in it.

Do not rely on reverse-proxy documentation for this rule: the Node control
plane must enforce it itself.

### 4.2 Reject every foreign public Upgrade

In `attachStreamGateway()`, replace the current silent return for a path other
than exactly `/api/v1/browser-stream` or any query string.

- Write a minimal fixed HTTP rejection (400 or 404; select one and document
  it), set `Connection: close`, then destroy the socket.
- Do this before `WebSocketServer.handleUpgrade`, session lookup, ticket
  parsing, rate-limit accounting or runtime contact.
- A malformed URL and all non-stream paths receive the same bounded close
  treatment. They must not be passed to another public upgrade handler unless
  an explicitly documented public WS endpoint owns that exact path.
- Preserve the legacy/private runtime `/ws` and
  `/api/browser-lifecycle/.../stream-bridge/...` dispatch in their own server
  contexts. Do not accidentally make their paths public control-plane routes.
- Ensure timers/listeners are cleared on rejection and a client that sends
  many foreign upgrades cannot retain sockets or bypass rate limits.

### 4.3 Final evidence accuracy

Do not delete the preliminary record in
`docs/STREAM_GATEWAY_RESULT.md`. Preserve it as historical evidence and
append a new final subsection only after the live final run.

The final subsection MUST state:

- UTC timestamp; full final implementation SHA; immutable runtime image digest
  and control-plane image digest;
- Linux/Docker/Compose/Node versions;
- exact smoke command and exact PASS/FAIL result;
- proof of configured public Origin, rejected missing/wrong Origin, rejected
  foreign upgrade and no retained socket leak;
- public two-user ticket/WSS/bridge proof, replay/expiry proof, Stop/reconnect
  proof and retained no-public-CDP/VNC/websockify/security checks;
- sanitized teardown result and a statement that no ticket, cookie, endpoint,
  credentials, raw inspect, argv or container ID was recorded.

Only a smoke started from the final committed SHA qualifies. If source changes
after it, rerun the smoke. Do not write `ACCEPTED`; developer handoff is
`READY_FOR_REVIEW`.

## 5. Exact implementation plan

1. Record `git status`, current SHA and existing test baseline. Read all
   files named in §2 plus `compose.yaml`, `.env.example`,
   `docs/DEPLOY.md`, `docs/API.md` and the control-plane test helpers.
2. Write failing focused tests first:
   - startup fails without/with malformed/wildcard/non-HTTPS production Origin;
   - a correct configured Origin + matching Host succeeds;
   - missing Origin, wrong scheme/origin and mismatched Host deny before
     session/ticket/runtime work;
   - explicit local-development exception succeeds only for allowed loopback
     origin and fails when the flag is absent;
   - every foreign/malformed/query Upgrade gets a bounded rejection and server
     socket/client count returns to baseline; no bridge dial occurs.
3. Implement one small Origin-policy parser/validator in the control-plane
   stream gateway or a narrowly named helper. Do not duplicate policy between
   bootstrap and gateway; bootstrap validates it by constructing the gateway.
4. Implement the bounded foreign-Upgrade rejection. Keep the public path
   literal and use no user-controlled forwarding.
5. Update production compose/template/deployment configuration so an operator
   cannot launch an apparently working production control plane without the
   mandatory Origin.
6. Extend `scripts/control-plane-provisioning-smoke.sh`; never replace
   existing checks. Add final assertions for absent/wrong Origin, foreign
   Upgrade closure and repeated foreign-upgrade cleanup without printing
   sensitive data.
7. Run all checks in §6. Fix only failures caused by this task. Existing
   documented Windows-only baseline failures may be reported, but any new
   stream failure blocks the handoff.
8. Run final Linux Docker smoke after committing the implementation. Append
   factual final evidence, update docs/statuses, commit those documentation
   changes, then rerun `git diff --check`. If documentation commit changes
   smoke-covered source/config, repeat the smoke.

## 6. Required verification

Run and report exact totals:

```text
npx vitest run tests/unit/control-plane-stream-tickets.test.js tests/unit/stream-gateway.test.js tests/unit/stream-bridge.test.js tests/integration/control-plane-browser.test.js
npm test
npm run lint
npm run typecheck
npm --prefix gui ci
npm --prefix gui run build
docker compose config --quiet
git diff --check
WEBMM_RUNTIME_IMAGE=<final-immutable-image> scripts/control-plane-provisioning-smoke.sh
```

The last command runs on the target Linux Docker host and is mandatory. Never
run Docker prune, remove foreign resources, restart Docker or relax sandbox/
network policy to make it pass.

## 7. Acceptance criteria

The result is ready for architect review only when all are satisfied:

1. Control plane fails before listen without a valid exact production Origin;
   no implicit Host-match or wildcard fallback exists.
2. Valid same-origin browser WSS works; missing/wrong Origin and Host fail
   before ticket consumption or bridge dial.
3. A random path, query-bearing stream path and malformed Upgrade receive an
   explicit bounded rejection and leave no retained socket; repeated attempts
   do not create a resource leak.
4. Ticket stays 32-byte random/base64url, hash-only, session/user/profile/
   instance-bound, 60-second and one-use. Token never appears in URL, storage,
   logs, errors or evidence.
5. User A cannot view/inject/replay User B's instance. Two authorised users
   stream concurrently through their own private runtimes.
6. Stop/logout/expiry/replay/crash/recreate close or revoke only affected
   streams. Viewer close still does not stop the browser or release lease.
7. noVNC GUI build succeeds from clean lockfile install; reconnect obtains a
   fresh ticket and no internal endpoint is rendered.
8. Final target Linux Docker smoke on final committed SHA reports `FAIL=0`;
   evidence is sanitized and contains all §4.3 facts.
9. Security invariants remain: Docker-first per-user runtime, no runtime host
   port/CDP/VNC/websockify exposure, non-root, read-only rootfs, CapDrop ALL,
   no-new-privileges, seccomp v2 and no Docker socket in control plane/runtime.

## 8. Documentation and handoff

After actual final verification update:

- `docs/STREAM_GATEWAY_RESULT.md` — append final evidence; retain preliminary
  attempt and uncertainty;
- `docs/API.md`, `docs/DEPLOY.md`, `README.md` — only factual accepted
  stream behavior and mandatory Origin configuration;
- `docs/DATABASE.md` if schema/retention changed;
- `CHANGELOG.md` and `ToDo.md` only after architect acceptance.

Developer handoff format:

```text
READY_FOR_REVIEW
Task: WMM-20260926-01
Branch: main
Final SHA: <full SHA>
Changes: <short list>
Verification: <each command and exact total>
Linux smoke: <image digest, PASS/FAIL>
Blockers: none | <explicit list>
```

Do not mark the task accepted. Any failed live smoke, configuration bypass,
token/endpoint leak, foreign-upgrade socket retention or security regression is
a blocker, not a reason to weaken the design.
