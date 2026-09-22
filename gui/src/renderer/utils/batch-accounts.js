// Batch account payload parsing for the profile import dialog
// (WMM-20260922-02 P1). The dialog accepts a JSON array of accounts and
// forwards it to POST /api/v1/profiles/batch through the profiles store.
// Pure and unit-tested; the server re-validates everything strictly.

const PLATFORMS = ['windows', 'macos', 'linux'];

export function parseBatchAccounts(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: 'invalid-json' };
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > 500) {
    return { error: 'count' };
  }
  for (let i = 0; i < value.length; i += 1) {
    const problem = validateAccount(value[i], i);
    if (problem) return { error: problem };
  }
  return { accounts: value };
}

export function validateAccount(item, index) {
  const label = `#${index + 1}`;
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return `${label}: must be an object`;
  }
  if (typeof item.name !== 'string' || item.name.length < 1 || item.name.length > 100) {
    return `${label}: name is required (1..100)`;
  }
  if (!PLATFORMS.includes(item.platform)) {
    return `${label}: platform must be windows, macos or linux`;
  }
  if (item.timezone !== undefined && item.timezone !== null && typeof item.timezone !== 'string') {
    return `${label}: timezone must be a string`;
  }
  return null;
}
