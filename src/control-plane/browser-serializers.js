'use strict';

/**
 * Safe manual browser lifecycle DTO (WMM-20260922-03 §5.2).
 *
 * The only public shape:
 *   { profile_id, browser_instance_id, state, updated_at, failure? }
 * failure is absent/null unless state is failed, and carries only a stable
 * safe code (BROWSER_START_REJECTED | BROWSER_START_FAILED) plus a fixed
 * safe message. No process/display/port/CDP/VNC/websockify, path/argv,
 * credential/token, Docker metadata or raw error is ever returned.
 * Returns null for malformed upstream (caller maps to RUNTIME_UNAVAILABLE).
 */

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES = Object.freeze(['starting', 'running', 'stopping', 'stopped', 'failed']);
const { toIsoUtc } = require('../core/iso-time');

const SAFE_FAILURES = Object.freeze({
  BROWSER_START_REJECTED: 'Browser launch configuration is invalid',
  BROWSER_START_FAILED: 'Browser failed to start',
});

function serializeBrowserStatus(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const profileId = body.profile_id;
  const state = body.state;
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) return null;
  if (!STATES.includes(state)) return null;
  let instanceId = body.browser_instance_id;
  if (instanceId === undefined) instanceId = null;
  if (instanceId !== null && (typeof instanceId !== 'string' || !PROFILE_ID_RE.test(instanceId))) return null;
  // Stopped without retained current instance reports a null instance ID;
  // failed keeps the terminal instance ID for correlation (opaque UUID).
  if (state === 'stopped' && instanceId !== null) return null;
  // updated_at is always re-emitted as ISO-8601 UTC, even when upstream
  // carries the SQLite UTC convention (`YYYY-MM-DD HH:MM:SS`). Anything
  // outside the two known shapes stays malformed (null → RUNTIME_UNAVAILABLE).
  const updatedRaw = typeof body.updated_at === 'string' ? body.updated_at.trim() : '';
  const knownShape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/.test(updatedRaw)
    || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,3})?$/.test(updatedRaw);
  if (!knownShape) return null;
  const updatedAt = toIsoUtc(updatedRaw);
  if (!updatedAt || Number.isNaN(Date.parse(updatedAt))) return null;
  const out = {
    profile_id: profileId,
    browser_instance_id: instanceId,
    state,
    updated_at: updatedAt,
  };
  const failure = body.failure;
  if (state === 'failed') {
    const code = failure && typeof failure.code === 'string' ? failure.code : 'BROWSER_START_FAILED';
    if (!Object.prototype.hasOwnProperty.call(SAFE_FAILURES, code)) return null;
    out.failure = { code, message: SAFE_FAILURES[code] };
  }
  return out;
}

module.exports = { serializeBrowserStatus, SAFE_FAILURES };
