let httpBase = null;
let wsBase = null;

/**
 * Core resolve function — pure, accepts explicit window/env for testability.
 * @param {object} [opts]
 * @param {object} [opts.window] - window-like object
 * @param {object} [opts.env] - import.meta.env-like object
 * @returns {{http: string, ws: string, error?: string}}
 */
export function resolveEndpoints(opts = {}) {
  const w = opts.window || (typeof window !== 'undefined' ? window : null);
  const env = opts.env;

  if (!w) return { http: '', ws: '' };

  // Vite dev override (только для dev-сервера, не для secrets)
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

  // Same-origin default
  const { protocol, host } = w.location;
  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    http: '', // относительные URL = same-origin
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

  const env = opts.env;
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
