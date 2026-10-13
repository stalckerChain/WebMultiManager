// WMM-20261013-03 (MM P-3): readable profile-save errors.
// Pure formatting is separated from the ant-design-vue message wrapper so
// the rule set is unit-testable without mounting SFCs (this repo's GUI
// tests are source contracts + pure/composable units — SFCs are not mounted).
//
// Never show technical codes. A duplicate email names the owner; every other
// failure shows the server text plus the first 400 detail when present.
import { message } from 'ant-design-vue';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function firstDetailSuffix(details) {
  if (!Array.isArray(details) || details.length === 0) return '';
  const first = details[0];
  if (!first || typeof first !== 'object') return '';
  const text = nonEmptyString(first.message) || nonEmptyString(first.field) || '';
  return text ? `: ${text}` : '';
}

export function formatProfileSaveError(err, t) {
  const details = err && err.details;
  if (err && err.code === 'EMAIL_ALREADY_ASSIGNED' && details && typeof details === 'object') {
    const owner = details.owner && typeof details.owner === 'object' ? details.owner : null;
    const ownerName = owner ? nonEmptyString(owner.name) : null;
    if (ownerName) {
      return t('profiles.emailConflict', {
        name: ownerName,
        email: nonEmptyString(details.email) || '',
      });
    }
    // Same code, malformed details: still no owner name to show — fall
    // through to the server message without inventing a name.
  }
  const base = nonEmptyString(err && err.message) || t('profiles.saveErrorFallback');
  return `${base}${firstDetailSuffix(details)}`;
}

// Shows the formatted text and returns it so callers/tests can assert the
// exact string passed to message.error.
export function showProfileSaveError(err, t) {
  const text = formatProfileSaveError(err, t);
  message.error(text);
  return text;
}
