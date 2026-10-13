import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../gui/src/renderer/i18n/index.js', () => ({
  default: { changeLanguage: vi.fn() },
}));

const { setCsrfToken, getCsrfToken, default: client } = await import('../../gui/src/renderer/api/client.js');

function requestInterceptor() {
  return client.interceptors?.request?.handlers?.[0]?.fulfilled;
}

describe('API Client — control-plane session (no Bearer)', () => {
  beforeEach(() => {
    setCsrfToken('');
  });

  it('never sends an Authorization header', () => {
    const interceptor = requestInterceptor();
    const result = interceptor({ method: 'post', headers: {} });
    expect(result.headers.Authorization).toBeUndefined();
  });

  it('attaches the CSRF token to mutations only', () => {
    setCsrfToken('csrf-123');
    expect(getCsrfToken()).toBe('csrf-123');
    const interceptor = requestInterceptor();
    expect(interceptor({ method: 'post', headers: {} }).headers['X-CSRF-Token']).toBe('csrf-123');
    expect(interceptor({ method: 'put', headers: {} }).headers['X-CSRF-Token']).toBe('csrf-123');
    expect(interceptor({ method: 'delete', headers: {} }).headers['X-CSRF-Token']).toBe('csrf-123');
    expect(interceptor({ method: 'get', headers: {} }).headers['X-CSRF-Token']).toBeUndefined();
  });

  it('sends no CSRF header when no token is stored', () => {
    const interceptor = requestInterceptor();
    expect(interceptor({ method: 'post', headers: {} }).headers['X-CSRF-Token']).toBeUndefined();
  });

  it('maps the control-plane error envelope to code/message', async () => {
    const interceptor = client.interceptors?.response?.handlers?.[0];
    const axiosError = {
      response: { status: 409, data: { error: { code: 'RUNTIME_NOT_READY', message: 'Runtime is not running' } } },
      message: 'Request failed',
    };
    try {
      await interceptor.rejected(axiosError);
      expect.unreachable();
    } catch (err) {
      expect(err.message).toBe('Runtime is not running');
      expect(err.code).toBe('RUNTIME_NOT_READY');
      expect(err.status).toBe(409);
    }
  });

  it('response interceptor преобразует ошибку в объект', async () => {
    const interceptor = client.interceptors?.response?.handlers?.[0];
    const axiosError = {
      response: { status: 401, data: { error: 'Unauthorized' } },
      message: 'Request failed',
    };
    try {
      await interceptor.rejected(axiosError);
      expect.unreachable();
    } catch (err) {
      expect(err.message).toBe('Unauthorized');
      expect(err.status).toBe(401);
      expect(err.code).toBe('ERR_UNKNOWN');
    }
  });

  it('response interceptor обрабатывает ошибку без response', async () => {
    const interceptor = client.interceptors?.response?.handlers?.[0];
    const axiosError = { response: undefined, message: 'Network Error' };
    try {
      await interceptor.rejected(axiosError);
      expect.unreachable();
    } catch (err) {
      expect(err.message).toBe('Network Error');
      expect(err.code).toBe('ERR_UNKNOWN');
    }
  });
});

// WMM-20261013-03 (MM P-3): the interceptor passes allowlisted conflict
// details through to the normalized error. object-form with details carries
// them; object-form without leaves the field undefined (not present);
// string-form envelope is unchanged (no details attached).
describe('API Client — details passthrough (WMM-20261013-03)', () => {
  function rejectedInterceptor() {
    return client.interceptors?.response?.handlers?.[0];
  }

  it('object-form error with details attaches them as-is', async () => {
    const interceptor = rejectedInterceptor();
    const details = { email: 'dup@example.com', owner: { id: 'uuid-1', name: 'Owner Bob' } };
    const axiosError = {
      response: { status: 409, data: { error: { code: 'EMAIL_ALREADY_ASSIGNED', message: 'dup', details } } },
      message: 'Request failed',
    };
    try {
      await interceptor.rejected(axiosError);
      expect.unreachable();
    } catch (err) {
      expect(err.code).toBe('EMAIL_ALREADY_ASSIGNED');
      expect(err.status).toBe(409);
      expect(err.details).toEqual(details);
    }
  });

  it('object-form error without details leaves the field undefined', async () => {
    const interceptor = rejectedInterceptor();
    const axiosError = {
      response: { status: 409, data: { error: { code: 'PROFILE_CONFLICT', message: 'conflict' } } },
      message: 'Request failed',
    };
    try {
      await interceptor.rejected(axiosError);
      expect.unreachable();
    } catch (err) {
      expect(err.code).toBe('PROFILE_CONFLICT');
      expect(err.details).toBeUndefined();
    }
  });

  it('string-form envelope is unchanged (no details attached)', async () => {
    const interceptor = rejectedInterceptor();
    const axiosError = {
      response: { status: 401, data: { error: 'Unauthorized', details: { email: 'x' } } },
      message: 'Request failed',
    };
    try {
      await interceptor.rejected(axiosError);
      expect.unreachable();
    } catch (err) {
      expect(err.message).toBe('Unauthorized');
      expect(err.code).toBe('ERR_UNKNOWN');
      expect(err.details).toBeUndefined();
    }
  });
});
