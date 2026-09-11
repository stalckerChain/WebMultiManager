let httpBase = null;
let wsBase = null;

/**
 * Read import.meta.env safely.
 * Priority: globalThis.import.meta.env (test/mock) → import.meta.env (browser/Vite) → {}
 */
function getImportMetaEnv() {
  // Test/mock context
  if (globalThis.import?.meta?.env) {
    return globalThis.import.meta.env;
  }
  // Browser/Vite runtime
  try {
    if (typeof import.meta !== 'undefined' && import.meta?.env) {
      return import.meta.env;
    }
  } catch {}
  return {};
}

/**
 * Core resolve function — pure, accepts explicit window/env for testability.
 * @param {object} [opts]
 * @param {object} [opts.window] - window-like object
 * @param {object} [opts.env] - import.meta.env-like object
 * @returns {{http: string, ws: string, error?: string}}
 */
export function resolveEndpoints(opts = {}) {
  const w = opts.window || (typeof window !== 'undefined' ? window : null);
  const env = opts.env || getImportMetaEnv();

  if (!w) return { http: '', ws: '' };

  if (env?.VITE_API_BASE) {
    try {
      const url = new URL(env.VITE_API_BASE);
      if (url.username || url.password) {
        throw new Error('VITE_API_BASE must not contain credentials');
      }
      const wsProtocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      return {
        http: env.VITE_API_BASE.replace(/\/$/, ''),
        ws: `${wsProtocol}//${url.host}`,
      };
    } catch (e) {
      console.error('[EndpointResolver] Invalid VITE_API_BASE:', e.message);
      return { http: '', ws: '', error: e.message };
    }
  }

  const { protocol, host } = w.location;
  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    http: '',
    ws: `${wsProtocol}//${host}`,
  };
}

export function getHttpBase(opts = {}) {
  if (httpBase === null) {
    const resolved = resolveEndpoints(opts);
    httpBase = resolved.http;
  }
  return httpBase ?? '';
}

export function getWsBase(opts = {}) {
  if (wsBase === null) {
    const resolved = resolveEndpoints(opts);
    wsBase = resolved.ws;
  }
  return wsBase ?? '';
}

export function getResolverError(opts = {}) {
  const w = opts.window || (typeof window !== 'undefined' ? window : null);
  if (!w) return null;

  const env = opts.env || getImportMetaEnv();
  if (env?.VITE_API_BASE) {
    try {
      const url = new URL(env.VITE_API_BASE);
      if (url.username || url.password) {
        return 'VITE_API_BASE must not contain credentials';
      }
    } catch (e) {
      return e.message;
    }
  }
  return null;
}

export function resetResolver() {
  httpBase = null;
  wsBase = null;
}
