// WMM-20260926-02 rev3: pure proxy form helpers (no Vue, no storage, no
// network). The owner sees and edits their own credentials: the edit form
// is prefilled from the owner API response and submits the visible pair.
// Clearing is an explicit checkbox action sending null/null. Nothing here
// touches browser storage, query strings, console or unrelated endpoints.

export function blankEditForm(proxy) {
  if (proxy) {
    return {
      id: proxy.id,
      type: proxy.type || 'socks5',
      host: proxy.host || '',
      port: proxy.port || 1080,
      // Owner prefill (rev3 §3.1): the authenticated owner reads their own
      // stored pair into editable inputs; missing pair stays blank.
      username: typeof proxy.username === 'string' ? proxy.username : '',
      password: typeof proxy.password === 'string' ? proxy.password : '',
      is_active: proxy.is_active !== false,
      hasAuth: proxy.has_auth === true,
    };
  }
  return { id: null, type: 'socks5', host: '', port: 1080, username: '', password: '', is_active: true, hasAuth: false };
}

// Credential patch for submit. Throws { code: 'AUTH_PAIR_REQUIRED' } when
// the visible fields are one-sided or both erased without the explicit
// clear action. allowAbsent (create mode only) permits a credential-less
// proxy; edit mode requires the complete pair unless cleared.
export function credentialPatch({ username, password, clearCredentials, allowAbsent }) {
  if (clearCredentials) return { username: null, password: null };
  const hasUser = typeof username === 'string' && username.length > 0;
  const hasPass = typeof password === 'string' && password.length > 0;
  if (hasUser && hasPass) return { username, password };
  if (!hasUser && !hasPass && allowAbsent) return {};
  const err = new Error('Username and password must be provided together');
  err.code = 'AUTH_PAIR_REQUIRED';
  throw err;
}

export function buildCreatePayload(form) {
  const payload = {
    type: form.type,
    host: form.host,
    port: form.port,
    is_active: form.is_active,
  };
  Object.assign(payload, credentialPatch({ username: form.username, password: form.password, clearCredentials: false, allowAbsent: true }));
  return payload;
}

export function buildUpdatePayload(form, { clearCredentials }) {
  const payload = {
    type: form.type,
    host: form.host,
    port: form.port,
    is_active: form.is_active,
  };
  Object.assign(payload, credentialPatch({ username: form.username, password: form.password, clearCredentials, allowAbsent: false }));
  return payload;
}
