let httpBase = null;
let wsBase = null;

/**
 * Core resolve function — pure, accepts explicit window/env for testability.
 * @param {object} [opts]
 * @param {object} [opts.window] - window-like object
 * @returns {{http: string, ws: string, error?: string}}
 */
export function resolveEndpoints(opts = {}) {
  const w = opts.window || (typeof window !== 'undefined' ? window : null);
  if (!w) return { http: '', ws: '' };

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

export function resetResolver() {
  httpBase = null;
  wsBase = null;
}
