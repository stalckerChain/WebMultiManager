import { describe, it, expect } from 'vitest';

// WMM-20261015-02: bot i18n dictionary contract tests. No network, no
// db, no live Telegram (AGENTS_COMMON §9). Covers: completeness (every
// key present and non-empty in all three languages), fallback (unknown
// lang → ru, unknown key → ru text → key), placeholder interpolation
// (missing param → '' — never a raw {name} in a user message), frozen
// STRINGS, and total-ness of t().
const { STRINGS, LANGS, DEFAULT_LANG, t, interpolate, normalizeLang } = require('../../src/notify/i18n');

describe('i18n dictionary — completeness (WMM-20261015-02)', () => {
  it('exposes exactly the three documented languages', () => {
    expect(LANGS).toEqual(['ru', 'en', 'zh']);
    expect(Object.keys(STRINGS).sort()).toEqual(['en', 'ru', 'zh']);
    expect(DEFAULT_LANG).toBe('ru');
  });

  it('every language has the same key set (no missing translations)', () => {
    const ruKeys = Object.keys(STRINGS.ru).sort();
    for (const lang of LANGS) {
      expect(Object.keys(STRINGS[lang]).sort(), `lang=${lang}`).toEqual(ruKeys);
    }
  });

  it('no empty or whitespace-only strings anywhere', () => {
    for (const lang of LANGS) {
      for (const [key, value] of Object.entries(STRINGS[lang])) {
        expect(typeof value, `${lang}.${key}`).toBe('string');
        expect(value.trim().length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('templates use only {name}-style placeholders (interpolate target)', () => {
    const bad = [];
    for (const lang of LANGS) {
      for (const [key, value] of Object.entries(STRINGS[lang])) {
        // Any {…} group must be a simple identifier — a stray {0} or {%s}
        // would silently survive interpolation.
        for (const match of value.matchAll(/\{([^}]*)\}/g)) {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(match[1])) bad.push(`${lang}.${key}: ${match[1]}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('STRINGS and every language dict are frozen', () => {
    expect(Object.isFrozen(STRINGS)).toBe(true);
    for (const lang of LANGS) expect(Object.isFrozen(STRINGS[lang])).toBe(true);
  });

  it('ru values are the pre-migration strings (migration is 1:1 by design)', () => {
    expect(t('ru', 'unknown_command_hint')).toBe('Неизвестная команда. Доступно: /status /profiles /missed /help');
    expect(t('ru', 'toast_already_handled')).toBe('Уже обработано');
    expect(t('ru', 'missed_empty')).toBe('Пропущенных нет');
    expect(t('ru', 'run_not_found')).toBe('Ран не найден');
    expect(t('ru', 'status_no_runs')).toBe('— ранов нет');
    expect(t('ru', 'btn_details')).toBe('Детали');
  });
});

describe('i18n — fallback contract (WMM-20261015-02 §5.4)', () => {
  it('unknown language falls back to ru (never throws, never empty)', () => {
    expect(t('de', 'missed_empty')).toBe(t('ru', 'missed_empty'));
    expect(t('klingon', 'btn_stop')).toBe('⏹ Стоп');
    expect(t(null, 'help_help')).toBe('/help — эта справка');
    expect(t(undefined, 'help_help')).toBe('/help — эта справка');
  });

  it('unknown key falls back to the key itself — not empty, not a throw', () => {
    expect(t('ru', 'no_such_key_at_all')).toBe('no_such_key_at_all');
    expect(t('en', 'no_such_key_at_all')).toBe('no_such_key_at_all');
    expect(t('zh', 'no_such_key_at_all')).toBe('no_such_key_at_all');
  });

  it('normalizeLang maps anything outside the allowlist to ru', () => {
    expect(normalizeLang('ru')).toBe('ru');
    expect(normalizeLang('en')).toBe('en');
    expect(normalizeLang('zh')).toBe('zh');
    expect(normalizeLang('de')).toBe('ru');
    expect(normalizeLang('RU')).toBe('ru'); // case-sensitive, like PUT
    expect(normalizeLang(null)).toBe('ru');
    expect(normalizeLang(undefined)).toBe('ru');
    expect(normalizeLang('')).toBe('ru');
    expect(normalizeLang(42)).toBe('ru');
  });
});

describe('i18n — interpolation (WMM-20261015-02 §4)', () => {
  it('substitutes all {name} placeholders from params', () => {
    expect(t('ru', 'run_finished_totals', { total: 2, completed: 1, failed: 1, cancelled: 0 }))
      .toBe('Tasks: 2 total, 1 completed, 1 failed, 0 cancelled');
    expect(t('en', 'missed_header', { name: 'daily', count: 5 }))
      .toBe('⚠️ Missed by schedule "daily": 5');
    expect(t('zh', 'status_schedules', { count: 3 })).toBe('活跃计划：3');
  });

  it('a missing param becomes empty string — never a raw {name} (WMM-20261015-02 §5.5)', () => {
    const out = t('ru', 'missed_header', { count: 2 }); // no `name`
    expect(out).toBe('⚠️ Пропущено расписанием «»: 2');
    expect(out).not.toMatch(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/);
    expect(t('ru', 'project_line', { value: null })).toBe('Проект: ');
    expect(t('ru', 'run_finished_run', {})).toBe('Run: ');
  });

  it('without params every placeholder resolves to "" — no raw braces reach a user (§5.5)', () => {
    // Every template that carries a placeholder must render brace-free
    // when called with no params at all: missing param -> "" by contract.
    for (const lang of LANGS) {
      for (const [key, value] of Object.entries(STRINGS[lang])) {
        if (!value.includes('{')) continue;
        const rendered = t(lang, key);
        expect(rendered, `${lang}.${key}`).not.toMatch(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/);
      }
    }
  });

  it('interpolate() is exported and behaves independently of the dict', () => {
    expect(interpolate('a={x} b={y}', { x: 1 })).toBe('a=1 b=');
    expect(interpolate('no placeholders', { x: 1 })).toBe('no placeholders');
    expect(interpolate('{x}', null)).toBe('{x}'); // non-object params pass through
    expect(interpolate('{x}', { x: 'raw' })).toBe('raw');
  });

  it('numbers and codes pass through untranslated (only the wrapper is localized)', () => {
    const text = t('zh', 'run_details_header', { id: 'run-42', status: 'failed' });
    expect(text).toContain('run-42');
    expect(text).toContain('failed'); // status codes stay English everywhere
  });

  it('t() never throws for any key × any language × random params', () => {
    const garbageParams = [null, undefined, 0, '', { nope: 1 }, { name: { nested: true } }, [1, 2]];
    for (const lang of LANGS) {
      for (const key of Object.keys(STRINGS.ru)) {
        for (const params of garbageParams) {
          expect(() => t(lang, key, params)).not.toThrow();
          const out = t(lang, key, params);
          expect(typeof out).toBe('string');
          if (Object.keys(STRINGS.ru).includes(key)) expect(out.length).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe('i18n — no Markdown / control sequences (WMM-20261015-02 §6)', () => {
  it('no template carries Telegram markup or parse_mode tokens', () => {
    const offenders = [];
    for (const lang of LANGS) {
      for (const [key, value] of Object.entries(STRINGS[lang])) {
        if (/[*_`\[\]]|parse_mode|<[a-z]/i.test(value)) offenders.push(`${lang}.${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
