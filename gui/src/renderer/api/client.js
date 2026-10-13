import axios from 'axios';
import { getHttpBase } from './endpoint-resolver.js';

// Control-plane web session (WMM-20260922-02): the browser authenticates via
// POST /api/v1/auth/login and the server-side session cookie. Mutations
// additionally attach the CSRF token issued at login. The CSRF token lives
// only in memory here — never in localStorage, URLs, logs or runtime
// config. This client never reads, stores or sends a runtime Bearer
// credential: Authorization headers are not part of the web contract.
let csrfToken = '';

export function setCsrfToken(token) {
  csrfToken = token || '';
}

export function getCsrfToken() {
  return csrfToken;
}

const client = axios.create({
  timeout: 30000,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

client.interceptors.request.use((config) => {
  config.baseURL = getHttpBase();
  const method = String(config.method || 'get').toLowerCase();
  if (csrfToken && ['post', 'put', 'patch', 'delete'].includes(method)) {
    config.headers['X-CSRF-Token'] = csrfToken;
  }
  return config;
});

function extractError(payload, fallbackMessage) {
  const nested = payload?.error;
  if (typeof nested === 'string') {
    return { message: nested, code: payload?.code || 'ERR_UNKNOWN' };
  }
  if (nested && typeof nested === 'object') {
    return {
      message: nested.message || fallbackMessage,
      code: nested.code || payload?.code || 'ERR_UNKNOWN',
      // WMM-20261013-03 (MM P-3): pass allowlisted conflict details through
      // as-is; the profile save helper decides what to show. Undefined when
      // the envelope has none — display behaviour elsewhere is unchanged.
      details: nested.details !== undefined ? nested.details : undefined,
    };
  }
  return { message: fallbackMessage, code: payload?.code || 'ERR_UNKNOWN' };
}

client.interceptors.response.use(
  (response) => response,
  (error) => {
    const { message, code, details } = extractError(error.response?.data, error.message);
    const status = error.response?.status;
    const err = new Error(message);
    err.code = code;
    err.status = status;
    if (details !== undefined) err.details = details;
    return Promise.reject(err);
  }
);

export default client;
