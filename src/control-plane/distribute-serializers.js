'use strict';

/**
 * Distribute allowlist serializers (WMM-20261013-02 §4/§6).
 *
 * Public responses of the proxy distribution slice carry only ids and
 * counters. No proxy rows, credentials, rotation URLs, last_ip or
 * runtime details ever cross this boundary — for success bodies and
 * for the mapped error bodies alike.
 */

const OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_STATES = new Set(['completed', 'stopped']);

function count(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function bool(value) {
  return value === true;
}

function operationId(value) {
  return typeof value === 'string' && OPERATION_ID_RE.test(value) ? value : null;
}

// POST preview -> 202 passthrough (операция стартовала).
function serializePreviewStart(body) {
  const src = body && typeof body === 'object' ? body : {};
  const id = operationId(src.operation_id);
  if (!id) return null;
  if (src.mode !== 'used' && src.mode !== 'all') return null;
  return {
    operation_id: id,
    mode: src.mode,
    profiles_count: count(src.profiles_count),
    proxy_count: count(src.proxy_count),
    parallel: count(src.parallel),
    state: 'running',
  };
}

// GET poll / active / stop -> полный снимок операции. working_proxy_ids
// приходят только в terminal states — иначе поле отсутствует.
function serializePreviewStatus(body) {
  const src = body && typeof body === 'object' ? body : {};
  const id = operationId(src.operation_id);
  if (!id) return null;
  if (src.mode !== 'used' && src.mode !== 'all') return null;
  if (src.state !== 'running' && src.state !== 'completed' && src.state !== 'stopped') return null;
  const dto = {
    operation_id: id,
    mode: src.mode,
    state: src.state,
    checked_count: count(src.checked_count),
    working_count: count(src.working_count),
    failed_count: count(src.failed_count),
    profiles_count: count(src.profiles_count),
    proxy_count: count(src.proxy_count),
    parallel: count(src.parallel),
    truncated: bool(src.truncated),
    updated_at: typeof src.updated_at === 'string' ? src.updated_at : null,
  };
  if (TERMINAL_STATES.has(src.state) && Array.isArray(src.working_proxy_ids)) {
    dto.working_proxy_ids = src.working_proxy_ids
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);
  }
  return dto;
}

// POST apply -> { assigned_profiles, used_proxies }.
function serializeApplyResult(body) {
  // WMM-20261013-02 review D: fail-closed — битый upstream (не-объект)
  // должен давать 503 через !dto-guard в роуте, а не «успех с нулями».
  const src = body && typeof body === 'object' ? body : null;
  if (!src) return null;
  return {
    assigned_profiles: count(src.assigned_profiles),
    used_proxies: count(src.used_proxies),
  };
}

module.exports = {
  serializePreviewStart,
  serializePreviewStatus,
  serializeApplyResult,
};
