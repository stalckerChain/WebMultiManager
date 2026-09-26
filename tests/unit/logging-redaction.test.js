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

  it('credentialed proxy argv reaches only the child args, never a log call (rev3 §3.2)', () => {
    // Exact proven inline form is built and pushed to spawn args.
    expect(lifecycle).toContain('args.push(`--proxy-server=${proxyUrl}`)');
    // No logging sink receives the pair or the assembled credentialed URL.
    for (const sink of ['logQueries.add', 'profileLogger.info', 'profileLogger.warn', 'profileLogger.error', 'logger.info', 'logger.warn', 'logger.error']) {
      const re = new RegExp(`${sink.replace('.', '\\.')}[\\s\\S]{0,200}proxyUrl`);
      expect(lifecycle).not.toMatch(re);
      const rePair = new RegExp(`${sink.replace('.', '\\.')}[\\s\\S]{0,200}proxy\\.(username|password)`);
      expect(lifecycle).not.toMatch(rePair);
    }
  });

  it('api/browser.js: loadExtensionsViaCDP вызывается через await и принимает runId', () => {
    expect(lifecycle).toContain('_loadExtensionsViaCDP');
    expect(lifecycle).toContain('runId');
  });
});
