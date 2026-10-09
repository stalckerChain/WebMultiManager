/**
 * WMM-20261010-01 slice 1: legacy automation freeze stub.
 *
 * Tiny middleware with no business logic: every legacy prefix answers
 * `410 { error, code: 'LEGACY_GONE', docs }` deterministically while the
 * freeze is on. 410 (not 404) so a grep-audit can tell "removed on purpose"
 * from a typo. The log line carries the prefix only — no URL, no secrets.
 */

const { logger } = require('../logger');

const MESSAGE = 'Legacy automation отключён (slice 1 freeze)';

function legacyGoneStub(req, res) {
  try {
    logger.warn({ prefix: req.baseUrl || req.originalUrl || '' }, 'Legacy automation request rejected (freeze slice 1)');
  } catch { /* logger must never break the response */ }
  res.status(410).json({
    error: MESSAGE,
    code: 'LEGACY_GONE',
    // Pointer into this repo's docs — the 410 table lives there (slice 1).
    docs: 'docs/API.md#legacy-automation-freeze',
  });
}

module.exports = { legacyGoneStub, LEGACY_GONE_MESSAGE: MESSAGE };
