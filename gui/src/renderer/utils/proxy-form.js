// WMM-20260926-02 rev3: pure proxy form helpers (no Vue, no storage, no
// network). The edit form is prefilled only from the owner API response:
// stored credentials are never rendered into blank inputs; the update
// payload omits credentials unless the user typed a complete pair or
// explicitly chose to clear them. Nothing here touches localStorage, query
// strings, console or any browser storage.

export function blankEditForm(proxy) {
  if (proxy) {
    return {
      id: proxy.id,
      type: proxy.type || 'socks5',
      host: proxy.host || '',
      port: proxy.port || 1080,
      username: '',
      password: '',
      is_active: proxy.is_active !== false,
      hasAuth: proxy.has_auth === true,
    };
  }
  return { id: null, type: 'socks5', host: '', port: 1080, username: '', password: '', is_active: true, hasAuth: false };
}

export function bothTyped(username, password) {
  return username !== '' && password !== '';
}

export function neitherTyped(username, password) {
  return username === '' && password === '';
}

// Throws { code: 'AUTH_PAIR_REQUIRED' } on one-sided input. Returns the
// credential patch: {} (keep), { username, password } (replace) or
// { username: null, password: null } (explicit clear).
export function credentialPatch({ username, password, clearCredentials }) {
  const typedUser = username !== '';
  const typedPass = password !== '';
  if (typedUser !== typedPass) {
    const err = new Error('Username and password must be provided together');
    err.code = 'AUTH_PAIR_REQUIRED';
    throw err;
  }
  if (clearCredentials) return { username: null, password: null };
  if (typedUser && typedPass) return { username, password };
  return {};
}

export function buildCreatePayload(form) {
  const payload = {
    type: form.type,
    host: form.host,
    port: form.port,
    is_active: form.is_active,
  };
  Object.assign(payload, credentialPatch({ username: form.username, password: form.password, clearCredentials: false }));
  return payload;
}

export function buildUpdatePayload(form, { clearCredentials }) {
  const payload = {
    type: form.type,
    host: form.host,
    port: form.port,
    is_active: form.is_active,
  };
  Object.assign(payload, credentialPatch({ username: form.username, password: form.password, clearCredentials }));
  return payload;
}
