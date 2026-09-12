import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import { readFileSync } from 'fs';

// Source-level validation that router imports badRequest and zerion-login uses it
const BROWSER = new URL('../../src/api/browser.js', import.meta.url);

describe('Browser — zerion-login source-level invariants', () => {
  const content = readFileSync(BROWSER, 'utf-8');

  it('imports badRequest from ./errors', () => {
    expect(content).toContain("require('./errors')");
    expect(content).toMatch(/badRequest/);
  });

  it('throw badRequest on missing wallet_password', () => {
    expect(content).toMatch(/throw badRequest\(['"]Не задан wallet_password/);
  });

  it('throw badRequest on missing zerion extension', () => {
    expect(content).toMatch(/throw badRequest\(['"]Не найдено расширение Zerion/);
  });

  it('throw badRequest on unresolved runtime ID', () => {
    expect(content).toMatch(/throw badRequest\(['"]Не удалось определить runtime ID/);
  });
});
