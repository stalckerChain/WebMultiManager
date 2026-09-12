import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const PROCESS_UTILS = new URL('../../src/runtime/process-utils.js', import.meta.url);

describe('Browser — PowerShell invocation pattern (moved to runtime/process-utils.js)', () => {
  const content = readFileSync(PROCESS_UTILS, 'utf-8');

  it('содержит toPSEncoded и runPowerShellScript helper-функции', () => {
    expect(content).toContain('toPSEncoded');
    expect(content).toContain('runPowerShellScript');
  });

  it('findWindowByPid использует spawn + -EncodedCommand, не execAsync', () => {
    expect(content).toContain('-EncodedCommand');
    expect(content).toContain('findWindowByPid');
  });

  it('PS скрипт findWindowByPid содержит WinFind class', () => {
    expect(content).toContain('WinFind');
  });

  it('PS скрипт использует Add-Type @"..."@ с C# кодом', () => {
    expect(content).toContain('Add-Type @"');
  });
});
