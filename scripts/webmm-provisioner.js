'use strict';

/**
 * Host-side provisioner daemon entry (WMM-20260921-01 §4.2).
 *
 * The ONLY component with Docker socket access. Listens on a private Unix
 * socket; no TCP listener. Run as a dedicated host user (see
 * deploy/webmm-provisioner.service and docs/DEPLOY.md).
 *
 * Env:
 *   WEBMM_PROVISIONER_SOCKET  default /run/webmm/provisioner.sock
 *   WEBMM_PROVISIONER_TOKEN   deployment secret (required)
 *   WEBMM_DOCKER_SOCKET       default /var/run/docker.sock
 *   WEBMM_RUNTIME_IMAGE       pinned user-runtime image reference
 *   WEBMM_HOST_ROOT           required absolute host state root
 *                              (control-plane/, automation/, users/<suffix>/...)
 *   WEBMM_AUTOMATION_ROOT     optional override, must be inside WEBMM_HOST_ROOT
 *                              (default <WEBMM_HOST_ROOT>/automation)
 *   WEBMM_CONFIG_ROOT         optional operator config root
 *   WEBMM_SECCOMP_PROFILE     default ./seccomp/webmm-user-runtime-v2.json
 *   WEBMM_RUNTIME_AUTH_KEY    per-deployment master key (min 32 bytes, required)
 */

const fs = require('fs');
const path = require('path');
const { createProvisioner } = require('../src/provisioner/service');
const { assertValidRuntimeAuthKey } = require('../src/runtime-auth');

async function main() {
  const socketPath = process.env.WEBMM_PROVISIONER_SOCKET || '/run/webmm/provisioner.sock';
  const authToken = process.env.WEBMM_PROVISIONER_TOKEN;
  const dockerSocket = process.env.WEBMM_DOCKER_SOCKET || '/var/run/docker.sock';
  const runtimeAuthKey = process.env.WEBMM_RUNTIME_AUTH_KEY;
  const hostRoot = process.env.WEBMM_HOST_ROOT;
  if (!authToken || authToken.length < 16) {
    process.stderr.write('webmm-provisioner: WEBMM_PROVISIONER_TOKEN is required (min 16 chars), fails closed\n');
    process.exit(1);
  }
  try {
    assertValidRuntimeAuthKey(runtimeAuthKey);
  } catch {
    process.stderr.write('webmm-provisioner: WEBMM_RUNTIME_AUTH_KEY is required (min 32 bytes entropy), fails closed\n');
    process.exit(1);
  }
  if (!hostRoot || !path.isAbsolute(hostRoot)) {
    process.stderr.write('webmm-provisioner: WEBMM_HOST_ROOT is required as an absolute host path, fails closed\n');
    process.exit(1);
  }
  if (!fs.existsSync(dockerSocket)) {
    process.stderr.write(`webmm-provisioner: Docker socket not found: ${dockerSocket}\n`);
    process.exit(1);
  }
  const provisioner = createProvisioner({ dockerSocket, provisionerSocket: socketPath, authToken });
  const server = await provisioner.start();
  process.stdout.write(`webmm-provisioner: listening on ${socketPath}\n`);
  const shutdown = () => {
    server.close(() => {
      try { if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath); } catch { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`webmm-provisioner failed: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { main };
