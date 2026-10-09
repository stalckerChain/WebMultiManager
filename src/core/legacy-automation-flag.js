/**
 * WMM-20261010-01 slice 1: legacy automation freeze flag.
 *
 * `WEBMM_LEGACY_AUTOMATION_ENABLED` is read exactly once per process from the
 * environment — never from a request or the DB — so a user cannot re-enable
 * the legacy surface through the API.
 *
 *   '1' / 'true'  -> legacy ON  (rollback mode)
 *   unset / '' / '0' / 'false' / anything else -> legacy OFF (default, freeze)
 *
 * The v1 engine (AutomationV1Executor, scheduler-v1*, /automation catalogue)
 * is unaffected by this flag.
 */

function isLegacyAutomationEnabled(env = process.env) {
  const raw = String(env.WEBMM_LEGACY_AUTOMATION_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

module.exports = { isLegacyAutomationEnabled };
