import { describe, expect, it } from 'vitest';

const { publicOperation } = require('../../src/api/account-setup');

describe('account setup safe status projection', () => {
  it('never returns a child handle or password', () => {
    const status = publicOperation({
      id: 'a', status: 'running', stage: 'importing', password: 'do-not-return', child: { pid: 1 },
    });
    expect(status).toEqual({ id: 'a', status: 'running', stage: 'importing' });
  });
});
