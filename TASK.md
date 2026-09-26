# TASK — быстрый Docker development workflow без ослабления production acceptance

| Field | Value |
|---|---|
| Task ID | WMM-20260926-03 |
| Revision | 1 |
| Status | PLANNED |
| Branch | main |
| Verified baseline | `44fb4a92f11ca8c0988473a0789f158a73ddc432` |
| Predecessor | Accepted WMM-20260926-02 revision 3 |
| Coordination | `docs/AGENTS_ARCHITECT_COORDINATOR.md` |

## 1. Outcome

Developer can iterate ordinary Vue GUI and control-plane JavaScript changes
without rebuilding a production image after every edit:

1. Vite on the Linux host watches GUI source and provides HMR on
   `http://127.0.0.1:5173`.
2. Vite proxies same-origin `/api` HTTP and WebSocket Upgrade traffic to the
   loopback-published control plane. Browser sessions, CSRF and stream Origin
   checks therefore keep their real product shape; no `VITE_API_BASE`, CORS or
   credential-bearing alternate origin is introduced.
3. A development compose override bind-mounts only control-plane source and
   its entry script read-only into the existing control-plane service and runs
   Node with `--watch`. Saving a relevant host source file becomes visible in
   the container immediately and restarts only that Node process.
4. Runtime/CloakBrowser image `webmm/user-runtime:wmm-20260926-02r3ui` stays
   an existing immutable dependency of the dev loop. It is not rebuilt for
   ordinary UI/control-plane edits.

The result is a development convenience only. Production remains a clean,
self-contained Docker build with no bind-mounted repository source. Every
final task acceptance still runs the required production build and target
Linux Docker smoke.

## 2. Facts and scope boundary

Verified developer-host facts:

- Linux `7.1.9-arch1-2`, Docker Engine `29.7.2`, Compose `v2.5.0`; Docker is
  usable without `sudo`.
- Existing final runtime image digest:
  `sha256:afb2318353903c1bf233f1728a6b8a4c832f9e4aad3d4e5913f05eb62e8481cd`.
- `scripts/control-plane-provisioning-smoke.sh` intentionally rebuilds only
  the control-plane image with `--no-cache`; last measured build was 249 s.
  This is an acceptance/reproducibility gate, not the normal edit loop.
- GUI and `src/control-plane/**` change most often; runtime/browser code and
  Dockerfile change less often.
- Port 5173 is available. Current Vite has no proxy, while web auth requires
  same-origin cookies and Origin checks.
- The host has existing `webmm-*` containers, volumes and networks, and its
  default bridge IP pools were exhausted in a previous smoke. No task command
  may globally prune, remove or alter resources outside its exact scope.

This task covers only the host GUI + existing control-plane service feedback
loop. It does not create a second control plane, a second provisioner,
parallel runtime namespace, dev Docker socket access or a generic network
cleanup mechanism.

## 3. Required implementation

### 3.1 Development compose override

Add a repository-tracked `compose.dev.yaml` which is usable only as an
explicit override together with the existing production compose file:

    docker compose -f compose.yaml -f compose.dev.yaml ...

It must override the *same* `control-plane` service; do not define a second
singleton service, alter `container_name`, project name, labels, provisioner
contract, user/runtime Docker topology, named control-plane DB volume or
public port policy.

The override must:

- bind-mount host `./src` to `/app/src` read-only;
- bind-mount only the required control-plane entry script(s) to the matching
  `/app/scripts/...` path read-only;
- keep image-owned `node_modules`; never mount host `node_modules`, npm cache,
  `.env`, database, repository root or Docker socket;
- override the command/entrypoint to use Node `--watch` for the mounted
  control-plane entry script;
- set `NODE_ENV=development`, `WEBMM_CP_DEV_MODE=true` and exact
  `WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:5173` only in this override;
- retain non-root UID, supplementary provisioner socket group, read-only root,
  tmpfs, `cap_drop: ALL`, `no-new-privileges`, provisioner socket mount and
  host-loopback-only control-plane port.

The normal `docker compose -f compose.yaml ...` must remain a production
definition: self-contained image, no source bind mounts, no `--watch`,
`NODE_ENV=production`, and its existing explicit public-origin requirement.

### 3.2 Developer commands and safe lifecycle

Add `scripts/webmm-dev.sh` as the only documented wrapper for the override.
It must be a small, auditable Bash script for the supported Linux Docker host;
do not introduce a new package/dependency.

Required commands:

- `up` — validates prerequisites and explicitly recreates/starts the existing
  control-plane service with `compose.yaml + compose.dev.yaml`; it must say
  that this switches that service into development mode.
- `logs` and `status` — scoped observation of the same compose service.
- `down` — stops/removes only the control-plane service of that compose
  project, without `-v`, without deleting user runtimes and without a global
  Docker cleanup.
- `production` — starts the normal compose service from `compose.yaml` only;
  source mounts and watch command must be absent after this switch.

The script must fail before any Docker mutation when Linux, Docker, Compose,
the source checkout, required operator environment variables, the runtime
image or the provisioner socket are unavailable. It must reject a conflicting
container that does not have the exact expected control-plane ownership labels.
It may replace the exact current `webmm-control-plane` service only as the
direct result of explicit `up` or `production`; it never performs `docker
system prune`, `docker network prune`, wildcard removal, `docker rm -f` of
arbitrary names, volume removal, IP-pool mutation, daemon reconfiguration or
automatic recovery of foreign resources.

No developer command silently runs `scripts/control-plane-provisioning-smoke.sh`
or any `docker build --no-cache`.

### 3.3 Host Vite development server

Update `gui/vite.config.js` with a development-only proxy from `/api` to the
loopback control-plane target. It must proxy HTTP and WebSocket Upgrade traffic
for the browser stream; preserve browser Origin/cookie semantics rather than
inventing a CORS workaround. The target may be configured only by a documented
non-secret dev variable with safe default `http://127.0.0.1:3101`; reject or
ignore a non-loopback target. Keep Vite `strictPort: true` and port 5173.

Document the command for host GUI development (`npm --prefix gui run dev`) and
the order: start `webmm-dev.sh up`, then Vite. Do not put the GUI in a Docker
container in this task; host Vite already provides the correct fast watcher.

### 3.4 Persistent developer guidance

Add `docs/DEV.md` as the canonical, concise workflow document. It must show:

- prerequisites and secret handling (operator environment is local only, never
  paste it into Git, task reports or logs);
- fast UI/API loop commands;
- how to switch back to production compose;
- the exact decision matrix:
  - Vue GUI or control-plane JS only → dev workflow, no image rebuild per edit;
  - Dockerfile, package/lock dependency, provisioner, runtime/browser chain,
    seccomp, image/container/network contract → rebuild the relevant image;
  - before READY_FOR_REVIEW → clean production build plus every task-required
    test and target Linux Docker smoke, never bind-mounted dev evidence;
- troubleshooting that reports IP-pool/resource conflicts but never suggests
  `prune` or deleting unknown `webmm-*` resources.

Update `docs/AGENTS_DEVELOPER.md` to make this matrix mandatory for future
tasks and to require that final evidence identifies whether it came from dev
or clean production mode. Update README with a short link to `docs/DEV.md`.
Update deployment documentation only as needed to distinguish the dev override
from the unchanged production deployment.

## 4. Explicitly out of scope

- Changing the production Dockerfile, production `compose.yaml` service
  contract, user-runtime Dockerfile/image, runtime limits, seccomp, capabilities,
  Docker socket boundary, TLS/auth/session policy or public ingress.
- Creating a second control plane/provisioner, modifying provisioner singleton
  rules, or making control-plane/runtime namespaces multi-tenant on one host.
- Docker cleanup, pruning, bridge IP pool expansion, migration of current
  containers/volumes, or repair of historical foreign resources.
- Changes to product API, proxy/browser behaviour, database schema, tests not
  needed for this workflow, dependencies or version numbers.
- Treating Vite/dev watch success as final Docker acceptance.

## 5. Implementation order

1. Read `compose.yaml`, `Dockerfile.control-plane`, `scripts/webmm-control-plane.js`,
   `gui/vite.config.js`, endpoint resolver, current Docker smoke scripts and
   `docs/AGENTS_DEVELOPER.md`. Record clean Git state and current Docker
   resources read-only before modifying anything.
2. Add the smallest compose override and wrapper; inspect merged compose config
   before bringing it up. Do not edit production compose/Dockerfile.
3. Add the Vite same-origin HTTP + WebSocket proxy with loopback-only validation.
4. Add focused automated/static checks for merged compose hardening, wrapper
   safeguards and Vite proxy configuration. Update existing compose contract
   tests rather than duplicating their production assertions.
5. On the Linux developer host, use disposable/local dev configuration to prove
   source mount visibility, watch restart and no source mount after
   `webmm-dev.sh production`. Do not create real user runtime data merely to
   prove a GUI edit loop.
6. Update `docs/DEV.md`, `docs/AGENTS_DEVELOPER.md`, README and any necessary
   deployment note.
7. Run the verification below. Commit implementation before final production
   proof. Do not begin any other task.

## 6. Required verification

Report commands and exact result for:

1. Focused unit/integration tests for compose contract, wrapper validation and
   Vite proxy/loopback validation; existing affected control-plane and GUI
   tests remain green.
2. `npm run lint` and `npm --prefix gui run build` (record existing baseline
   warnings separately; do not claim `TS18003` as green type coverage).
3. `docker compose -f compose.yaml config --quiet` with required local env;
   inspect rendered production config and prove it has no source bind mount,
   no watch command and production environment values.
4. `docker compose -f compose.yaml -f compose.dev.yaml config --quiet` with
   required local env; inspect rendered dev config and prove exactly the
   permitted read-only source/script mounts, Node watch command, loopback
   port, hardening and no Docker socket.
5. Linux live dev proof: `webmm-dev.sh up`, a source-change watch reload (with
   sanitized log evidence), `webmm-dev.sh production`, then inspect that the
   production container has no host source mount. Vite successfully proxies a
   same-origin API request and WebSocket upgrade path; do not disclose
   credentials, cookies, tickets, endpoints beyond loopback or raw inspect.
6. For final acceptance, rebuild a clean production control-plane image from
   the unchanged Dockerfile, run production compose/config checks and run the
   existing relevant Linux Docker smoke with no dev override. The accepted
   smoke report must show `FAIL=0`.
7. `git diff --check` and a clean working tree after commit.

## 7. Acceptance criteria

1. Ordinary GUI and control-plane JS edits use host Vite / bind-mounted source
   plus watch, with no production image build in that edit loop.
2. Vite HTTP and browser-stream WebSocket proxy preserve one browser origin;
   no CORS relaxation, credentialed alternative URL, token or secret appears.
3. Dev override changes only the exact control-plane service and retains every
   production security boundary except intentionally mounted code and watch/
   local-dev origin values.
4. Production compose and Dockerfile remain self-contained, hardened and free
   of dev source mounts/watch command. A clean production image + smoke passes
   without the override.
5. Wrapper never touches foreign Docker resources, never prunes, never deletes
   volumes by default and fails safely on missing prerequisites/conflicts.
6. `docs/DEV.md`, `docs/AGENTS_DEVELOPER.md`, README and deployment guidance
   make the fast-loop/final-acceptance distinction unambiguous.
7. No user-runtime rebuild occurs for GUI/control-plane-only changes; runtime
   rebuild is explicitly required for its own code/image-contract changes.

## 8. Handoff

    READY_FOR_REVIEW
    Task: WMM-20260926-03 revision 1
    Branch: main
    TASK SHA: <full SHA>
    Result SHA: <full SHA>
    Fast loop: <commands, measured reload/restart result>
    Production boundary: <proof source mounts/watch absent from prod config>
    Vite proxy: <HTTP + Upgrade result without secrets>
    Tests: <each command and exact result>
    Final Linux smoke: <image digest, PASS/FAIL>
    Limitations: <explicit list>
    Blockers: none | <explicit list>

Developer may commit and push only changes within this task. Do not write
`ACCEPTED`; wait for architect review.
