'use strict';

/**
 * Server-side automation snapshot builder (WMM-20261009-04 §2).
 *
 * Extracted from the control-plane manual-run handler (formerly
 * `runSnapshot()` in src/control-plane/routes.js) so both the manual path and
 * the v1 scheduler tick resolve snapshots from the same read-only catalogue.
 *
 * Contract (TS §15 snapshot fidelity):
 * - The snapshot is ALWAYS resolved server-side; a client-supplied snapshot is
 *   never accepted.
 * - manifestSha256 / entrypointSha256 hash-pins are computed here and re-verified
 *   by the executor (validateManifestSnapshot) before any process spawns.
 * - `requireEnabled: true` keeps the manual-path policy gate (project must be
 *   in the operator enabled-projects policy); the scheduler tick passes
 *   `requireEnabled: false` (policy is a create-time concern; the tick has no
 *   access to the CP policy file).
 *
 * @param {string} projectId
 * @param {object} [opts]
 * @param {string} [opts.catalogueRoot] - catalogue root (default: <cwd>/automation,
 *                                       or WEBMM_CATALOGUE_ROOT / WEBMM_AUTOMATION_ROOT)
 * @param {boolean} [opts.requireEnabled=true] - enforce the enabled-projects policy
 * @returns {{ projectId: string, manifestSha256: string, entrypointSha256: string, manifest: object }}
 * @throws {Error} with a stable code: PROJECT_NOT_FOUND | PROJECT_NOT_ENABLED |
 *         PROJECT_UNAVAILABLE
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cataloguePolicy = require('./control-plane/catalogue-policy');

function buildSnapshot(projectId, opts = {}) {
  const requireEnabled = opts.requireEnabled !== false;
  const catalogueRoot = opts.catalogueRoot
    ? path.resolve(String(opts.catalogueRoot))
    : cataloguePolicy.getCatalogueRoot(process.env);
  const records = cataloguePolicy.scanCatalogue(catalogueRoot);
  const record = records.get(projectId);
  const validIds = new Set([...records.values()].filter((item) => item.valid).map((item) => item.projectId));
  let enabled;
  if (requireEnabled) {
    const policyPath = opts.policyPath || cataloguePolicy.getPolicyPath(process.env);
    enabled = new Set(cataloguePolicy.readPolicy(policyPath, validIds).enabledIds);
  }
  if (!record) throw Object.assign(new Error('unknown'), { code: 'PROJECT_NOT_FOUND' });
  if (requireEnabled && !enabled.has(projectId)) throw Object.assign(new Error('disabled'), { code: 'PROJECT_NOT_ENABLED' });
  if (!record.valid || !record.manifest) throw Object.assign(new Error('invalid'), { code: 'PROJECT_UNAVAILABLE' });
  const manifestPath = path.join(catalogueRoot, 'projects', projectId, 'project.json');
  const raw = fs.readFileSync(manifestPath);
  const entrypointPath = path.join(catalogueRoot, 'projects', projectId, record.manifest.entrypoint);
  const entrypoint = fs.readFileSync(entrypointPath);
  return {
    projectId,
    manifestSha256: crypto.createHash('sha256').update(raw).digest('hex'),
    entrypointSha256: crypto.createHash('sha256').update(entrypoint).digest('hex'),
    manifest: record.manifest,
  };
}

module.exports = { buildSnapshot };
