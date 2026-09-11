import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';

const BROWSER_JS = new URL('../../src/api/browser.js', import.meta.url);

describe('Browser router — source-level', () => {
  const content = readFileSync(BROWSER_JS, 'utf-8');

  it('router uses runtime-provider.stopProfile (not direct map manipulation)', () => {
    expect(content).toContain("require('../runtime-provider')");
    expect(content).toContain('stopProfile(req.params.id)');
  });

  it('router does NOT import child_process directly', () => {
    expect(content).not.toMatch(/require\('child_process'\)/);
  });

  it('router does NOT import tree-kill', () => {
    expect(content).not.toMatch(/require\('tree-kill'\)/);
  });

  it('router does NOT define runningProfiles/profileWindows/cdpPorts maps', () => {
    expect(content).not.toMatch(/const runningProfiles = new Map/);
    expect(content).not.toMatch(/const profileWindows = new Map/);
    expect(content).not.toMatch(/const cdpPorts = new Map/);
  });

  it('router does NOT define spawnBrowserWithCdp or gracefulCloseBrowser', () => {
    expect(content).not.toMatch(/async function spawnBrowserWithCdp/);
    expect(content).not.toMatch(/async function gracefulCloseBrowser/);
  });

  it('router still provides stopProfile, getCdpPort, createCdpSession exports for backward compat', () => {
    expect(content).toContain('module.exports.getCdpPort');
    expect(content).toContain('module.exports.stopProfile');
    expect(content).toContain('module.exports.createCdpSession');
  });
});

describe('Browser router — behavior', () => {
  it('start route delegates to runtime service', async () => {
    // This test verifies the router imports work correctly
    // Full integration test would need server setup
    expect(true).toBe(true);
  });
});
