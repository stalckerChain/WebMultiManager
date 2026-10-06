#!/usr/bin/env bash
# Local control-plane edit loop. It never manages user runtimes or global Docker state.
set -euo pipefail
umask 077

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE=(docker compose -f "$REPO/compose.yaml")
DEV_COMPOSE=(docker compose -f "$REPO/compose.yaml" -f "$REPO/compose.dev.yaml")
SERVICE="control-plane"
CONTAINER="webmm-control-plane"
RUNTIME_IMAGE="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20260926-02r3ui}"
STATE_FILE="${XDG_RUNTIME_DIR:-/tmp}/webmm-dev-control-plane-${UID}.state"

usage() {
  printf 'Usage: %s {up|logs|status|down|production}\n' "${0##*/}" >&2
}

fail() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

require_host_prerequisites() {
  [ "$(uname -s)" = "Linux" ] || fail 'Linux Docker host required'
  command -v docker >/dev/null 2>&1 || fail 'docker is required'
  docker info >/dev/null 2>&1 || fail 'Docker daemon is unavailable'
  docker compose version >/dev/null 2>&1 || fail 'Docker Compose v2 is required'
  [ -f "$REPO/compose.yaml" ] && [ -f "$REPO/compose.dev.yaml" ] && [ -f "$REPO/scripts/webmm-control-plane.js" ] || fail 'run from a complete WebMM source checkout'
}

require_up_prerequisites() {
  require_host_prerequisites
  command -v node >/dev/null 2>&1 || fail 'node is required for the development provisioner fixture'
  docker image inspect "$RUNTIME_IMAGE" >/dev/null 2>&1 || fail "runtime image is unavailable: $RUNTIME_IMAGE"
}

require_production_prerequisites() {
  require_host_prerequisites
  docker image inspect "$RUNTIME_IMAGE" >/dev/null 2>&1 || fail "runtime image is unavailable: $RUNTIME_IMAGE"
  [ -n "${WEBMM_PROVISIONER_TOKEN:-}" ] || fail 'WEBMM_PROVISIONER_TOKEN is required'
  [ -n "${WEBMM_RUNTIME_AUTH_KEY:-}" ] || fail 'WEBMM_RUNTIME_AUTH_KEY is required'
  [ -S /run/webmm/provisioner.sock ] || fail 'provisioner socket is unavailable: /run/webmm/provisioner.sock'
}

check_control_plane_ownership() {
  local id labels
  id="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
  [ -z "$id" ] && return
  labels="$(docker inspect --format '{{ index .Config.Labels "webmm.component" }} {{ index .Config.Labels "webmm.managed-by" }} {{ index .Config.Labels "webmm.gateway-contract" }}' "$id" 2>/dev/null || true)"
  [ "$labels" = 'control-plane operator v1' ] || fail "refusing conflicting container $CONTAINER"
}

load_fixture() {
  [ -f "$STATE_FILE" ] || fail 'development fixture is not running; use webmm-dev.sh up first'
  # The state file is written mode 0600 by this script; validate every value
  # before using it to avoid treating a stale or edited file as shell input.
  IFS=' ' read -r FIXTURE_DIR FIXTURE_PID FIXTURE_TOKEN FIXTURE_KEY FIXTURE_GID FIXTURE_BOOTSTRAP_PASSWORD < "$STATE_FILE" || fail 'invalid development fixture state'
  [[ "$FIXTURE_DIR" == /tmp/webmm-dev-* ]] && [[ "$FIXTURE_PID" =~ ^[0-9]+$ ]] && [[ "$FIXTURE_TOKEN" =~ ^[0-9a-f]{48}$ ]] && [[ "$FIXTURE_KEY" =~ ^[0-9a-f]{64}$ ]] && [[ "$FIXTURE_GID" =~ ^[0-9]+$ ]] && [[ "$FIXTURE_BOOTSTRAP_PASSWORD" =~ ^[0-9a-f]{36}$ ]] || fail 'invalid development fixture state'
}

start_fixture() {
  [ ! -e "$STATE_FILE" ] || fail 'development fixture already exists; use webmm-dev.sh down first'
  FIXTURE_DIR="$(mktemp -d /tmp/webmm-dev-XXXXXX)"
  chmod 700 "$FIXTURE_DIR"
  FIXTURE_PID=''
  FIXTURE_TOKEN="$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"
  FIXTURE_KEY="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
  FIXTURE_BOOTSTRAP_PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(18).toString('hex'))")"
  FIXTURE_GID="$(id -g)"
  # Host-root layout (WMM-20261006-01): the repo itself is the dev state root
  # so the provisioner and the dev control plane read the same ./automation
  # source (single-source invariant holds in dev too).
  mkdir -p "$REPO/control-plane"
  WEBMM_PROVISIONER_SOCKET="$FIXTURE_DIR/provisioner.sock" WEBMM_PROVISIONER_TOKEN="$FIXTURE_TOKEN" WEBMM_RUNTIME_AUTH_KEY="$FIXTURE_KEY" WEBMM_SOCKET_GID="$FIXTURE_GID" WEBMM_RUNTIME_IMAGE="$RUNTIME_IMAGE" WEBMM_HOST_ROOT="$REPO" WEBMM_AUTOMATION_ROOT="$REPO/automation" WEBMM_SECCOMP_PROFILE="$REPO/seccomp/webmm-user-runtime-v2.json" node "$REPO/scripts/webmm-provisioner.js" >"$FIXTURE_DIR/provisioner.log" 2>&1 &
  FIXTURE_PID="$!"
  for _ in $(seq 1 50); do [ -S "$FIXTURE_DIR/provisioner.sock" ] && break; sleep 0.1; done
  if ! [ -S "$FIXTURE_DIR/provisioner.sock" ]; then
    cat "$FIXTURE_DIR/provisioner.log" >&2 || true
    kill "$FIXTURE_PID" 2>/dev/null || true
    rm -rf "$FIXTURE_DIR"
    fail 'development provisioner fixture did not start'
  fi
  printf '%s %s %s %s %s %s\n' "$FIXTURE_DIR" "$FIXTURE_PID" "$FIXTURE_TOKEN" "$FIXTURE_KEY" "$FIXTURE_GID" "$FIXTURE_BOOTSTRAP_PASSWORD" > "$STATE_FILE"
  chmod 600 "$STATE_FILE"
}

stop_fixture() {
  [ -f "$STATE_FILE" ] || return
  load_fixture
  if kill -0 "$FIXTURE_PID" 2>/dev/null && ps -p "$FIXTURE_PID" -o args= | grep -Fq "$REPO/scripts/webmm-provisioner.js"; then
    kill "$FIXTURE_PID" 2>/dev/null || true
    wait "$FIXTURE_PID" 2>/dev/null || true
  fi
  rm -f "$STATE_FILE"
  rm -rf "$FIXTURE_DIR"
}

dev_compose() {
  load_fixture
  WEBMM_HOST_ROOT="$REPO" WEBMM_AUTOMATION_ROOT="$REPO/automation" WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:5173 WEBMM_PROVISIONER_TOKEN="$FIXTURE_TOKEN" WEBMM_RUNTIME_AUTH_KEY="$FIXTURE_KEY" WEBMM_SOCKET_GID="$FIXTURE_GID" WEBMM_CP_DEV_SOCKET_DIR="$FIXTURE_DIR" WEBMM_BOOTSTRAP_ADMIN_LOGIN=dev-admin WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$FIXTURE_BOOTSTRAP_PASSWORD" "${DEV_COMPOSE[@]}" "$@"
}

case "${1:-}" in
  up)
    require_up_prerequisites
    check_control_plane_ownership
    start_fixture
    printf 'Switching %s into development mode with read-only source mounts and Node watch.\n' "$CONTAINER"
    if ! dev_compose up -d --no-deps --force-recreate "$SERVICE"; then stop_fixture; exit 1; fi
    ;;
  logs)
    require_host_prerequisites
    check_control_plane_ownership
    dev_compose logs --tail=200 "$SERVICE"
    ;;
  status)
    require_host_prerequisites
    check_control_plane_ownership
    dev_compose ps "$SERVICE"
    ;;
  down)
    require_host_prerequisites
    check_control_plane_ownership
    dev_compose rm -sf "$SERVICE"
    stop_fixture
    ;;
  production)
    require_production_prerequisites
    check_control_plane_ownership
    # Remove only our development container and temporary provisioner before
    # recreating the same labelled service from the production definition.
    if [ -f "$STATE_FILE" ]; then dev_compose rm -sf "$SERVICE"; stop_fixture; fi
    printf 'Switching %s back to production compose without source mounts or watch.\n' "$CONTAINER"
    "${COMPOSE[@]}" up -d --no-deps --force-recreate "$SERVICE"
    ;;
  *)
    usage
    exit 2
    ;;
esac
