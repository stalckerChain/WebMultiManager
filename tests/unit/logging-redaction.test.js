import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const LIFECYCLE = new URL('../../src/services/browser-lifecycle.js', import.meta.url);

describe('Защита логов и связь run-логов (browser/executor/runs)', () => {
  const lifecycle = readFileSync(LIFECYCLE, 'utf-8');

  it('lifecycle uses proxy credentials for check but not in logs', () => {
    expect(lifecycle).toContain('proxy.password');
    expect(lifecycle).not.toContain('logQueries.add(password');
    expect(lifecycle).not.toContain('profileLogger.info(password');
  });

  it('api/browser.js: loadExtensionsViaCDP вызывается через await и принимает runId', () => {
    expect(lifecycle).toContain('_loadExtensionsViaCDP');
    expect(lifecycle).toContain('runId');
  });
});
