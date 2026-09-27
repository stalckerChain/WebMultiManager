# WebMM user runtime container — isolated environment of exactly one user.
#
# Task: WMM-20260919-03. This image is NOT a shared server and NOT a control
# plane. It runs the WebMM backend, its SQLite data, executor/scheduler and
# LocalXvfbRuntime (Xvfb -> CloakBrowser -> x11vnc -> websockify) for a single
# future user. One disposable container per user; persistent state lives only
# in mounted /data and /logs volumes.
#
# Security posture (mirrors Phase 0 lessons, without its spike shortcuts):
# - final runtime runs as non-root `multimanager` (fixed UID/GID 10001);
#   no sudo, no privileged mode, no root fallback (entrypoint refuses UID 0);
# - CDP/VNC/websockify bind 127.0.0.1 inside the container only; this file
#   exposes only the backend API port;
# - no API tokens, proxy credentials or other secrets are baked into the image;
#   server secrets never reach browser children (strict child-env allowlist
#   in src/runtime/local-xvfb-runtime.js);
# - Xvfb/browser processes are started only by LocalXvfbRuntime via the
#   production lifecycle path, never by the entrypoint/router/compose command.

# Pinned base: Node 22 LTS on Debian bookworm.
# NOTE: better-sqlite3@13 (lock file, unchanged by this task) declares
# engines node>=22; its prebuilt binding segfaults on Node 20, so Node 20
# images are NOT usable for this backend. Repo engines (>=20) stay satisfied.
ARG NODE_BASE=node:22.21.0-bookworm-slim
ARG CLOAKBROWSER_LAUNCHER_VERSION=0.5.10

# ---------------------------------------------------------------------------
# Stage 1 (build, root): install production Node dependencies from the
# existing lock file. Package manifests/lock files are not modified here.
# ---------------------------------------------------------------------------
FROM ${NODE_BASE} AS deps

# Build tools for native modules (better-sqlite3 compiles via node-gyp).
# Builder stage only — the final image ships no compilers.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---------------------------------------------------------------------------
# Stage 2 (final image). apt/user setup runs at build time as root; the
# resulting runtime process is USER multimanager (see entrypoint guard).
# ---------------------------------------------------------------------------
FROM ${NODE_BASE} AS final

ARG CLOAKBROWSER_LAUNCHER_VERSION

ENV HOME=/home/multimanager \
     MULTIMANAGER_DATA_DIR=/data \
     WEBMM_AUTOMATION_PYTHON=/usr/bin/python3 \
    PORT=3000 \
    NODE_ENV=production

# OS packages: Xvfb + x11vnc + websockify for LocalXvfbRuntime, python3 as the
# websockify runtime, ca-certificates for TLS, procps (`ps` is required by
# the production `tree-kill` dependency for scoped process-group signals —
# without it the first signal crashes the server with `spawn ps ENOENT`),
# and the shared libraries required by the pinned headful CloakBrowser/
# Chromium. No recommended extras.
# NOTE: the base is Debian bookworm, where the ALSA library is still
# `libasound2` (the `libasound2t64` rename applies to Ubuntu 24.04 only).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        xvfb \
        x11vnc \
        websockify \
        python3 \
        ca-certificates \
        procps \
        libnss3 \
        libatk1.0-0 \
        libatk-bridge2.0-0 \
        libatspi2.0-0 \
        libcups2 \
        libdrm2 \
        libxkbcommon0 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxrandr2 \
        libgbm1 \
        libpango-1.0-0 \
        libcairo2 \
        libasound2 \
        libx11-xcb1 \
        libxcursor1 \
        libxss1 \
        fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

# Fixed non-root runtime identity. No sudo is installed; there is no way back
# to root inside the final container.
RUN groupadd -r -g 10001 multimanager \
    && useradd -r -m -u 10001 -g multimanager -d /home/multimanager -s /usr/sbin/nologin multimanager \
    && mkdir -p /app /data /logs /config /automation \
    && chown -R multimanager:multimanager /app /home/multimanager \
    && chown multimanager:multimanager /data /logs

WORKDIR /app

# Application source (backend only; the web SPA is served by the reverse
# proxy, not by this image) plus the production node_modules built above.
COPY --chown=multimanager:multimanager package.json package-lock.json ./
COPY --from=deps --chown=multimanager:multimanager /app/node_modules ./node_modules
COPY --chown=multimanager:multimanager src ./src
COPY --chown=multimanager:multimanager scripts/container-entrypoint.sh ./scripts/container-entrypoint.sh

# CloakBrowser is installed at image build time (never at container start)
# into the HOME-compatible cache path, so the unchanged lifecycle resolver
# ($HOME/.cloakbrowser/chromium-*/chrome) finds it for USER multimanager.
# Pinned launcher; the resulting Chromium build is recorded in
# docs/USER_RUNTIME_CONTAINER_RESULT.md at smoke time.
# Bounded retry (3 attempts): the 206MB download has a primary + GitHub
# fallback inside the installer, but the network itself may flap.
RUN chmod +x ./scripts/container-entrypoint.sh \
    && for i in 1 2 3; do su multimanager -s /bin/sh -c 'npx -y cloakbrowser@${CLOAKBROWSER_LAUNCHER_VERSION} install' && break || { if [ "$i" = 3 ]; then exit 1; fi; sleep 15; }; done \
    && su multimanager -s /bin/sh -c 'test -x $(ls -d $HOME/.cloakbrowser/chromium-*/chrome 2>/dev/null | sort -V -r | head -n 1)'

USER multimanager

# Only the backend API port. Runtime ranges, CDP/VNC/websockify/X11 ports are
# loopback-only inside the container and are intentionally not exposed.
EXPOSE 3000

ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]
