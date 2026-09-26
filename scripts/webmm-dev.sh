#!/usr/bin/env bash
# Local control-plane edit loop. It never manages user runtimes or global Docker state.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE=(docker compose -f "$REPO/compose.yaml")
DEV_COMPOSE=(docker compose -f "$REPO/compose.yaml" -f "$REPO/compose.dev.yaml")
SERVICE="control-plane"
CONTAINER="webmm-control-plane"
RUNTIME_IMAGE="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20260926-02r3ui}"

usage() {
  printf 'Usage: %s {up|logs|status|down|production}\n' "${0##*/}" >&2
}

fail() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

require_prerequisites() {
  [ "$(uname -s)" = "Linux" ] || fail 'Linux Docker host required'
  command -v docker >/dev/null 2>&1 || fail 'docker is required'
  docker info >/dev/null 2>&1 || fail 'Docker daemon is unavailable'
  docker compose version >/dev/null 2>&1 || fail 'Docker Compose v2 is required'
  [ -f "$REPO/compose.yaml" ] && [ -f "$REPO/compose.dev.yaml" ] && [ -f "$REPO/scripts/webmm-control-plane.js" ] || fail 'run from a complete WebMM source checkout'
  [ -n "${WEBMM_PROVISIONER_TOKEN:-}" ] || fail 'WEBMM_PROVISIONER_TOKEN is required'
  [ -n "${WEBMM_RUNTIME_AUTH_KEY:-}" ] || fail 'WEBMM_RUNTIME_AUTH_KEY is required'
  [ -S /run/webmm/provisioner.sock ] || fail 'provisioner socket is unavailable: /run/webmm/provisioner.sock'
  docker image inspect "$RUNTIME_IMAGE" >/dev/null 2>&1 || fail "runtime image is unavailable: $RUNTIME_IMAGE"
}

check_control_plane_ownership() {
  local id labels
  id="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
  [ -z "$id" ] && return
  labels="$(docker inspect --format '{{ index .Config.Labels "webmm.component" }} {{ index .Config.Labels "webmm.managed-by" }} {{ index .Config.Labels "webmm.gateway-contract" }}' "$id" 2>/dev/null || true)"
  [ "$labels" = 'control-plane operator v1' ] || fail "refusing conflicting container $CONTAINER"
}

dev_compose() {
  # compose interpolates the production required value before merging this
  # override, so supply the same fixed loopback origin for that parse step.
  WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:5173 "${DEV_COMPOSE[@]}" "$@"
}

case "${1:-}" in
  up)
    require_prerequisites
    check_control_plane_ownership
    printf 'Switching %s into development mode with read-only source mounts and Node watch.\n' "$CONTAINER"
    dev_compose up -d --no-deps --force-recreate "$SERVICE"
    ;;
  logs)
    require_prerequisites
    check_control_plane_ownership
    dev_compose logs --tail=200 "$SERVICE"
    ;;
  status)
    require_prerequisites
    check_control_plane_ownership
    dev_compose ps "$SERVICE"
    ;;
  down)
    require_prerequisites
    check_control_plane_ownership
    dev_compose rm -sf "$SERVICE"
    ;;
  production)
    require_prerequisites
    check_control_plane_ownership
    printf 'Switching %s back to production compose without source mounts or watch.\n' "$CONTAINER"
    "${COMPOSE[@]}" up -d --no-deps --force-recreate "$SERVICE"
    ;;
  *)
    usage
    exit 2
    ;;
esac
