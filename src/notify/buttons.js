'use strict';

/**
 * Telegram inline-button contract (WMM-20261014-04, slice 3).
 *
 * THE single builder/parser point for callback data — every button in
 * the bot (proactive skipped, /status, /missed, finish messages) is
 * generated through buildButton, so a format drift is structurally
 * impossible (grep-gated in tests: no other module may compose
 * `callback_data`).
 *
 * Format: `<action>:<uuid>` — 39 bytes max, well under the 64-byte Bot
 * API cap. Actions:
 *   mr — missed-run:     re-pend a skipped occurrence (in-place reset)
 *   md — missed-dismiss: acknowledge a skipped occurrence (no DB write)
 *   sr — schedule-run:   create a pending occurrence (shared run-now)
 *   rs — run-stop:       cancel a live run through the shared executor
 *   rd — run-details:    task table as a new message
 *   rf — run-failed:     failed tasks as a new message
 *
 * Security invariants:
 * - Callback data carries ids only — never secrets, never state.
 * - Parsing is strict: any shape deviation (unknown action, wrong id
 *   length, extra segments) is rejected (null) — the caller answers
 *   empty and ignores, so enemy ids can't be smuggled through a
 *   hand-crafted data string.
 */

const CALLBACK_ACTIONS = Object.freeze(['mr', 'md', 'sr', 'rs', 'rd', 'rf']);

// Same UUID shape as the runtime routers' id regexes (v4: version nibble
// [1-8], variant nibble [89ab]).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CALLBACK_DATA_RE = /^(mr|md|sr|rs|rd|rf):[0-9a-f-]{36}$/i;
// Bot API hard cap on callback_data bytes (defence in depth — the regex
// already bounds the string, this documents the ceiling).
const MAX_CALLBACK_DATA_BYTES = 64;

/**
 * Build the canonical callback_data string for (action, id).
 * Throws on a non-allowlisted action or a malformed id — a programming
 * error must fail loudly here rather than silently ship a button that
 * the parser will reject.
 */
function buildCallbackData(action, id) {
  if (!CALLBACK_ACTIONS.includes(action)) {
    throw new Error(`unknown callback action: ${action}`);
  }
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new Error('callback id must be a UUID string');
  }
  return `${action}:${id}`;
}

/**
 * Build an inline-keyboard button object ({ text, callback_data }).
 * The ONLY way buttons are produced in the bot.
 */
function buildButton(action, id, label) {
  if (typeof label !== 'string' || !label) {
    throw new Error('button label must be a non-empty string');
  }
  return { text: label, callback_data: buildCallbackData(action, id) };
}

/** Group buttons into inline-keyboard rows: [[btn],[btn]] … */
function buildKeyboard(rows) {
  return { inline_keyboard: rows.map((row) => (Array.isArray(row) ? row : [row])) };
}

/**
 * Parse callback_data strictly. Returns { action, id } or null for any
 * deviation (trash data, wrong byte length, unknown action).
 */
function parseCallbackData(data) {
  if (typeof data !== 'string') return null;
  if (Buffer.byteLength(data) > MAX_CALLBACK_DATA_BYTES) return null;
  if (!CALLBACK_DATA_RE.test(data)) return null;
  const sep = data.indexOf(':');
  const action = data.slice(0, sep);
  const id = data.slice(sep + 1);
  // The regex already bound both halves; the enum check is the strict
  // allowlist (defence in depth against regex drift).
  if (!CALLBACK_ACTIONS.includes(action)) return null;
  if (!UUID_RE.test(id)) return null;
  return { action, id };
}

module.exports = {
  CALLBACK_ACTIONS,
  UUID_RE,
  MAX_CALLBACK_DATA_BYTES,
  buildCallbackData,
  buildButton,
  buildKeyboard,
  parseCallbackData,
};
