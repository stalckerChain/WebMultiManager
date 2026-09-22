import { defineStore } from 'pinia';
import { ref } from 'vue';
import client, { setCsrfToken as setClientCsrfToken } from '../api/client.js';
import i18next from '../i18n/index.js';

export const useAppStore = defineStore('app', () => {
  const port = ref(3000);
  // Authenticated control-plane session (WMM-20260922-02 P1): the web UI
  // creates it via POST /api/v1/auth/login, restores it via
  // GET /api/v1/auth/me and drops it via POST /api/v1/auth/logout. The
  // session cookie is server-side (HttpOnly); only the CSRF token is kept
  // here, in memory. No runtime Bearer credential is ever read, stored or
  // sent by the web UI.
  const user = ref(null);
  const csrfToken = ref('');
  const theme = ref('dark');
  const language = ref('en');
  const serverStatus = ref('disconnected');
  const initialized = ref(false);

  function setCsrfToken(newToken) {
    csrfToken.value = newToken || '';
    setClientCsrfToken(newToken);
  }

  async function login(loginName, password) {
    const { data } = await client.post('/api/v1/auth/login', { login: loginName, password });
    setCsrfToken(data.csrfToken);
    user.value = data.user || null;
    serverStatus.value = 'connected';
    return user.value;
  }

  async function restore() {
    try {
      const { data } = await client.get('/api/v1/auth/me');
      user.value = data.user || null;
      // The server rotates the session CSRF token on every successful
      // restore (only the hash is stored); without it mutations sent after
      // a reload would fail with CSRF_FAILED.
      setCsrfToken(data.csrfToken);
      if (!user.value) setCsrfToken('');
      serverStatus.value = 'connected';
    } catch (err) {
      user.value = null;
      setCsrfToken('');
      // 401 means the server is reachable but no session exists; only a
      // transport failure counts as disconnected.
      serverStatus.value = err && err.status ? 'connected' : 'disconnected';
    }
    return user.value;
  }

  async function logout() {
    try {
      await client.post('/api/v1/auth/logout');
    } catch {
      // Server already forgot the session or is unreachable: the local
      // session state is dropped either way.
    }
    user.value = null;
    setCsrfToken('');
  }

  async function init() {
    // Readiness = session restore. Profiles and other session endpoints
    // run only after a user exists; there is no legacy /api/health probe.
    await restore();
    initialized.value = true;
  }

  function setTheme(newTheme) {
    theme.value = newTheme;
    document.documentElement.classList.remove('light', 'dark');
    if (newTheme === 'system') {
      const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.classList.add(isDark ? 'dark' : 'light');
    } else {
      document.documentElement.classList.add(newTheme);
    }
  }

  function setLanguage(lang) {
    language.value = lang;
    i18next.changeLanguage(lang);
  }

  return { port, user, csrfToken, theme, language, serverStatus, initialized, init, login, restore, logout, setCsrfToken, setTheme, setLanguage };
});
