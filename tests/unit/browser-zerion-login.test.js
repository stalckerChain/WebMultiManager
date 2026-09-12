import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const browserJsPath = join(__dirname, '../../src/api/browser.js');

describe('POST /api/browser/:id/zerion-login — badRequest invariant', () => {
  const content = readFileSync(browserJsPath, 'utf-8');

  it('badRequest is imported from errors module (used in zerion-login)', () => {
    expect(content).toMatch(/const\s*\{[^}]*badRequest[^}]*\}\s*=\s*require\(['"]\.\/errors['"]\)/);
  });

  it('badRequest is used in zerion-login route (3 negative branches)', () => {
    // Extract the zerion-login route block
    const start = content.indexOf("router.post('/:id/zerion-login'");
    expect(start).toBeGreaterThan(-1);
    // Find the matching closing — count parens/braces roughly by finding the next router.post or end
    const nextRoute = content.indexOf("router.post('/:id/", start + 1);
    const end = nextRoute > -1 ? nextRoute : content.length;
    const section = content.substring(start, end);
    expect(section).toContain("throw badRequest('Не задан wallet_password в профиле')");
    expect(section).toContain("throw badRequest('Не найдено расширение Zerion в профиле')");
    expect(section).toContain("throw badRequest('Не удалось определить runtime ID расширения Zerion')");
  });

  it('ApiError has status property so badRequest returns 400', () => {
    const errorsPath = join(__dirname, '../../src/api/errors.js');
    const errorsContent = readFileSync(errorsPath, 'utf-8');
    expect(errorsContent).toContain('new ApiError(400,');
    expect(errorsContent).toContain('BAD_REQUEST');
  });
});
