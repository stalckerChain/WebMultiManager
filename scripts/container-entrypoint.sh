#!/bin/sh
# User runtime container entrypoint (Task WMM-20260919-03 §4.1.6).
#
# - `set -eu`, no `eval`, no background orchestration;
# - verifies binaries and the HOME-compatible CloakBrowser path used by the
#   unchanged lifecycle resolver ($HOME/.cloakbrowser/chromium-*/chrome);
# - checks that only the explicitly allowed writable paths are writable
#   (/data, /logs, /tmp incl. the X11/runtime socket roots);
# - refuses to run as root (no root fallback);
# - then `exec node src/index.js`. Xvfb/browser processes are started only by
#   LocalXvfbRuntime through the production lifecycle path, never here.
#
# No secrets are printed. Extra arguments are passed to node (e.g. --port=).
set -eu

APP_DIR="/app"
DATA_DIR="${MULTIMANAGER_DATA_DIR:-/data}"
LOGS_DIR="/logs"
TMP_DIR="/tmp"
PORT="${PORT:-3000}"

fail() {
  echo "entrypoint: ERROR: $1" >&2
  exit 1
}

warn() {
  echo "entrypoint: WARN: $1" >&2
}

# --- 0. Never run as root in the final image. ---
if [ "$(id -u)" = "0" ]; then
  fail "refusing to run as root; the user runtime must run as UID 10001 (multimanager)"
fi

# --- 1. Required executables (honour MM_* overrides, names/paths only). ---
XVFB_BIN="${MM_XVFB_BIN:-Xvfb}"
X11VNC_BIN="${MM_X11VNC_BIN:-x11vnc}"
WEBSOCKIFY_BIN="${MM_WEBSOCKIFY_BIN:-websockify}"

command -v "$XVFB_BIN" >/dev/null 2>&1 \
  || fail "missing executable for MM_XVFB_BIN='$XVFB_BIN' (LocalXvfbRuntime cannot start Xvfb)"
command -v "$X11VNC_BIN" >/dev/null 2>&1 \
  || fail "missing executable for MM_X11VNC_BIN='$X11VNC_BIN' (LocalXvfbRuntime cannot start x11vnc)"
command -v "$WEBSOCKIFY_BIN" >/dev/null 2>&1 \
  || fail "missing executable for MM_WEBSOCKIFY_BIN='$WEBSOCKIFY_BIN' (LocalXvfbRuntime cannot start websockify)"

# --- 2. CloakBrowser via the same HOME-compatible layout the lifecycle
# --- resolver uses (mirrors BrowserLifecycleService._getBrowserPath). ---
HOME_DIR="${HOME:-/home/multimanager}"
CACHE_DIR="$HOME_DIR/.cloakbrowser"
BROWSER_BIN=""
if [ -d "$CACHE_DIR" ]; then
  for candidate in "$CACHE_DIR"/chromium-*/chrome; do
    if [ -x "$candidate" ]; then
      if [ -z "$BROWSER_BIN" ]; then
        BROWSER_BIN="$candidate"
      elif [ "$candidate" \> "$BROWSER_BIN" ]; then
        BROWSER_BIN="$candidate"
      fi
    fi
  done
fi
[ -n "$BROWSER_BIN" ] \
  || fail "CloakBrowser chrome not found under $CACHE_DIR/chromium-*/chrome (install it at image build time)"
[ -x "$BROWSER_BIN" ] \
  || fail "CloakBrowser binary is not executable (check image build ownership)"

# --- 3. Writable paths: only the explicitly allowed roots. ---
for writable in "$DATA_DIR" "$LOGS_DIR" "$TMP_DIR"; do
  mkdir -p "$writable" 2>/dev/null \
    || fail "cannot create writable path '$writable' (check volume/tmpfs mounts and ownership)"
  if ! touch "$writable/.writability-check" 2>/dev/null; then
    fail "path '$writable' is not writable (check volume/tmpfs mounts and ownership)"
  fi
  rm -f "$writable/.writability-check"
done

# X11 socket root and a private XDG runtime root (both under tmpfs /tmp).
mkdir -p "$TMP_DIR/.X11-unix" 2>/dev/null \
  || fail "cannot create X11 socket root '$TMP_DIR/.X11-unix'"
XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$TMP_DIR/mm-runtime}"
export XDG_RUNTIME_DIR
mkdir -p "$XDG_RUNTIME_DIR" 2>/dev/null \
  || fail "cannot create runtime socket root '$XDG_RUNTIME_DIR'"
if ! touch "$XDG_RUNTIME_DIR/.writability-check" 2>/dev/null; then
  fail "runtime socket root '$XDG_RUNTIME_DIR' is not writable"
fi
rm -f "$XDG_RUNTIME_DIR/.writability-check"

# --- 4. Read-only operator mounts must exist (presence check only). ---
[ -d "/config" ] || warn "/config is not mounted (operator configuration unavailable)"
[ -d "/automation" ] || warn "/automation is not mounted (shared trusted catalogue unavailable)"

echo "entrypoint: ok (user=$(id -un) port=$PORT data=$DATA_DIR)" >&2
exec node "$APP_DIR/src/index.js" "$@"
