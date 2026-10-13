import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { message } from '../../gui/node_modules/ant-design-vue/lib/index.js';
import { formatProfileSaveError, showProfileSaveError } from '../../gui/src/renderer/utils/profile-errors.js';

// The util module resolves the real ant-design-vue singleton from
// gui/node_modules (vitest's vi.mock does not intercept that instance), so
// the wrapper is verified by spying on that singleton — no document needed.
let errorSpy;
beforeEach(() => {
  errorSpy = vi.spyOn(message, 'error').mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
});

const root = resolve(import.meta.dirname ?? '.', '../..');

// Fake i18n: mirrors the ru.json entry (interpolation with {{name}}/{{email}}).
function t(key, params = {}) {
  const dict = {
    'profiles.emailConflict': (p) => `Email уже занят аккаунтом "${p.name}" (${p.email})`,
    'profiles.saveErrorFallback': () => 'Не удалось сохранить профиль',
  };
  return dict[key] ? dict[key](params) : key;
}

function emailErr(overrides = {}) {
  const err = new Error('Email уже назначен другому профилю');
  err.code = 'EMAIL_ALREADY_ASSIGNED';
  err.details = { email: 'dup@example.com', owner: { id: 'uuid-1', name: 'Owner Name' }, ...overrides };
  return err;
}

describe('formatProfileSaveError — duplicate email (WMM-20261013-03)', () => {
  it('names the owner with email', () => {
    expect(formatProfileSaveError(emailErr(), t)).toBe('Email уже занят аккаунтом "Owner Name" (dup@example.com)');
  });

  it('same code without owner name falls through to the server text, no invented name', () => {
    const err = emailErr({ owner: { id: 'uuid-1' } });
    expect(formatProfileSaveError(err, t)).toBe('Email уже назначен другому профилю');
  });

  it('tolerates malformed details (owner not an object)', () => {
    const err = emailErr({ owner: 'nope', email: 42 });
    expect(formatProfileSaveError(err, t)).toBe('Email уже назначен другому профилю');
  });

  it('tolerates the code with details missing entirely', () => {
    const err = new Error('Email уже назначен другому профилю');
    err.code = 'EMAIL_ALREADY_ASSIGNED';
    expect(formatProfileSaveError(err, t)).toBe('Email уже назначен другому профилю');
  });
});

describe('formatProfileSaveError — other failures', () => {
  it('shows the server message when present', () => {
    const err = Object.assign(new Error('Runtime service is unavailable'), { code: 'RUNTIME_UNAVAILABLE' });
    expect(formatProfileSaveError(err, t)).toBe('Runtime service is unavailable');
  });

  it('falls back to the generic text when no message', () => {
    expect(formatProfileSaveError({ code: 'X' }, t)).toBe('Не удалось сохранить профиль');
  });

  it('appends the first 400 detail message when details is a non-empty array', () => {
    const err = Object.assign(new Error('Invalid profile input'), {
      code: 'INVALID_PROFILE_INPUT',
      details: [{ field: 'name', message: 'Required' }, { field: 'timezone' }],
    });
    expect(formatProfileSaveError(err, t)).toBe('Invalid profile input: Required');
  });

  it('empty details array adds nothing', () => {
    const err = Object.assign(new Error('Invalid profile input'), { code: 'INVALID_PROFILE_INPUT', details: [] });
    expect(formatProfileSaveError(err, t)).toBe('Invalid profile input');
  });
});

describe('formatProfileSaveError — never leaks codes', () => {
  it('no output contains any technical code token', () => {
    const cases = [
      emailErr(),
      emailErr({ owner: null }),
      Object.assign(new Error('Email уже назначен другому профилю'), { code: 'EMAIL_ALREADY_ASSIGNED' }),
      Object.assign(new Error('Runtime service is unavailable'), { code: 'RUNTIME_UNAVAILABLE' }),
      Object.assign(new Error('Profile operation conflict'), { code: 'PROFILE_CONFLICT' }),
      Object.assign(new Error('Invalid profile input'), { code: 'INVALID_PROFILE_INPUT', details: [{ message: 'Required' }] }),
    ];
    for (const err of cases) {
      const text = formatProfileSaveError(err, t);
      for (const code of ['EMAIL_ALREADY_ASSIGNED', 'RUNTIME_UNAVAILABLE', 'PROFILE_CONFLICT', 'INVALID_PROFILE_INPUT', 'ERR_UNKNOWN']) {
        expect(text).not.toContain(code);
      }
    }
  });
});

describe('showProfileSaveError — message.error wrapper', () => {
  it('calls message.error once with the formatted text and returns it', () => {
    const err = emailErr();
    const returned = showProfileSaveError(err, t);
    expect(returned).toBe('Email уже занят аккаунтом "Owner Name" (dup@example.com)');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith('Email уже занят аккаунтом "Owner Name" (dup@example.com)');
  });

  it('a generic failure shows the server text, not the code', () => {
    const err = Object.assign(new Error('Runtime service is unavailable'), { code: 'RUNTIME_UNAVAILABLE' });
    const returned = showProfileSaveError(err, t);
    expect(returned).toBe('Runtime service is unavailable');
    expect(errorSpy).toHaveBeenCalledWith('Runtime service is unavailable');
  });
});

describe('profile-errors.js i18n keys', () => {
  it('emailConflict and saveErrorFallback exist in ru/en/zh', () => {
    for (const lang of ['ru', 'en', 'zh']) {
      const dict = JSON.parse(readFileSync(resolve(root, `gui/src/renderer/i18n/${lang}.json`), 'utf-8'));
      expect(typeof dict.profiles.emailConflict).toBe('string');
      expect(dict.profiles.emailConflict).toContain('{{name}}');
      expect(dict.profiles.emailConflict).toContain('{{email}}');
      expect(typeof dict.profiles.saveErrorFallback).toBe('string');
    }
  });
});
