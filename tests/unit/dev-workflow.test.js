import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { resolveControlPlaneTarget } from '../../gui/vite.config.js';

const root = path.resolve('.');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

describe('development Docker workflow contract', () => {
  const productionCompose = read('compose.yaml');
  const developmentCompose = read('compose.dev.yaml');
  const wrapper = read('scripts/webmm-dev.sh');

  it('keeps production compose self-contained and the dev override narrowly mounted', () => {
    expect(productionCompose).not.toContain('./src');
    expect(productionCompose).not.toContain('--watch');
    expect(productionCompose).toContain('NODE_ENV: production');
    expect(developmentCompose).toContain('target: /app/src');
    expect(developmentCompose).toContain('target: /app/scripts/webmm-control-plane.js');
    expect(developmentCompose).toContain('WEBMM_CP_DEV_SOCKET_DIR');
    expect(developmentCompose).toContain('target: /run/webmm/provisioner.sock');
    expect(developmentCompose).toContain('read_only: true');
    expect(developmentCompose).toContain('entrypoint: ["node", "--watch", "scripts/webmm-control-plane.js"]');
    expect(developmentCompose).not.toContain('command:');
    expect(developmentCompose).toContain('WEBMM_CP_PUBLIC_ORIGIN: ${WEBMM_CP_PUBLIC_ORIGIN:-http://127.0.0.1:5173}');
    // Dev-only LAN publish stays parameterized (no hardcoded IP:port pair).
    expect(developmentCompose).toContain('WEBMM_CP_LAN_ADDR');
    expect(developmentCompose).not.toMatch(/docker\.sock|node_modules|\.env|repository root/i);
  });

  it('preserves control-plane hardening in the production definition', () => {
    expect(productionCompose).toContain('user: "10001:10001"');
    expect(productionCompose).toContain('read_only: true');
    expect(productionCompose).toContain('- ALL');
    expect(productionCompose).toContain('no-new-privileges:true');
    expect(productionCompose).toContain('127.0.0.1:${WEBMM_CP_HOST_PORT:-3101}:3101');
  });

  it('limits lifecycle commands to the exact labelled control-plane container', () => {
    expect(wrapper).toContain('mktemp -d /tmp/webmm-dev-XXXXXX');
    expect(wrapper).toContain('WEBMM_PROVISIONER_SOCKET="$FIXTURE_DIR/provisioner.sock"');
    expect(wrapper).toContain('WEBMM_SOCKET_GID="$FIXTURE_GID"');
    expect(wrapper).toContain("command -v node >/dev/null 2>&1");
    expect(wrapper).toContain('umask 077');
    expect(wrapper.indexOf('umask 077')).toBeLessThan(wrapper.indexOf('STATE_FILE='));
    expect(wrapper).toContain('chmod 600 "$STATE_FILE"');
    expect(wrapper).toContain('stop_fixture');
    expect(wrapper).toContain('require_host_prerequisites');
    expect(wrapper).toContain('require_up_prerequisites');
    expect(wrapper).toContain('require_production_prerequisites');
    expect(wrapper).toMatch(/down\)\s+require_host_prerequisites/s);
    expect(wrapper).toContain('runtime image is unavailable');
    expect(wrapper).toContain('WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:5173');
    expect(wrapper).toContain("labels\" = 'control-plane operator v1'");
    expect(wrapper).toContain('up -d --no-deps --force-recreate');
    expect(wrapper).toContain('rm -sf "$SERVICE"');
    expect(wrapper).not.toMatch(/system prune|network prune|volume rm|docker rm -f/);
  });
});

describe('Vite control-plane proxy', () => {
  it('uses the loopback default and preserves it for valid loopback targets', () => {
    expect(resolveControlPlaneTarget()).toBe('http://127.0.0.1:3101');
    expect(resolveControlPlaneTarget('http://localhost:3102')).toBe('http://localhost:3102');
    expect(resolveControlPlaneTarget('http://[::1]:3103')).toBe('http://[::1]:3103');
  });

  it('rejects non-loopback, credentialed and malformed targets', () => {
    expect(resolveControlPlaneTarget('https://127.0.0.1:3101')).toBe('http://127.0.0.1:3101');
    expect(resolveControlPlaneTarget('http://192.168.1.10:3101')).toBe('http://127.0.0.1:3101');
    expect(resolveControlPlaneTarget('http://user:pass@127.0.0.1:3101')).toBe('http://127.0.0.1:3101');
    expect(resolveControlPlaneTarget('not-a-url')).toBe('http://127.0.0.1:3101');
  });
});
