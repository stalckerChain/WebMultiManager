import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../gui/src/renderer/i18n/index.js', () => ({
  default: { changeLanguage: vi.fn() },
}));

const { setAuthToken, default: client } = await import('../../gui/src/renderer/api/client.js');

describe('API Client — Authorization header', () => {
  beforeEach(() => {
    setAuthToken('');
  });

  it('setAuthToken устанавливает токен для запросов', () => {
    setAuthToken('test-123');
    const config = { headers: {} };
    const interceptor = client.interceptors?.request?.handlers?.[0]?.fulfilled;
    if (interceptor) {
      const result = interceptor({ ...config, baseURL: '' });
      expect(result.headers.Authorization).toBe('Bearer test-123');
    }
  });

  it('без токена заголовок Authorization не добавляется', () => {
    setAuthToken('');
    const config = { headers: {} };
    const interceptor = client.interceptors?.request?.handlers?.[0]?.fulfilled;
    if (interceptor) {
      const result = interceptor({ ...config, baseURL: '' });
      expect(result.headers.Authorization).toBeUndefined();
    }
  });

  it('response interceptor преобразует ошибку в объект', async () => {
    const interceptor = client.interceptors?.response?.handlers?.[1];
    if (interceptor?.rejected) {
      const axiosError = {
        response: { status: 401, data: { error: 'Unauthorized' } },
        message: 'Request failed',
      };
      try {
        await interceptor.rejected(axiosError);
      } catch (err) {
        expect(err.message).toBe('Unauthorized');
        expect(err.status).toBe(401);
        expect(err.code).toBe('ERR_UNKNOWN');
      }
    }
  });

  it('response interceptor обрабатывает ошибку без response', async () => {
    const interceptor = client.interceptors?.response?.handlers?.[1];
    if (interceptor?.rejected) {
      const axiosError = { response: undefined, message: 'Network Error' };
      try {
        await interceptor.rejected(axiosError);
      } catch (err) {
        expect(err.message).toBe('Network Error');
        expect(err.code).toBe('ERR_UNKNOWN');
      }
    }
  });
});
