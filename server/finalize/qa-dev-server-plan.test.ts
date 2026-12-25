import { describe, expect, it, vi } from 'vitest';
import { devServerQaPlan } from './qa-dev-server-plan.js';
import { QaEnvironmentConfigError } from './qa-environment.js';
import type { DevServerEnvironmentSpec } from './runner-environment-dev-server.js';

const SHA = 'a1b2c3d4e5f6'.padEnd(40, '0');
const plan = (devServer: unknown, secrets: Record<string, string> = {}) => {
  const loadSecrets = vi.fn(() => secrets);
  const res = devServerQaPlan({ devServer, headSha: SHA, loadSecrets });
  return { ...res, spec: res.spec as DevServerEnvironmentSpec, loadSecrets };
};

describe('devServerQaPlan', () => {
  it('turns a minimal config into a one-port environment on the default port', () => {
    const { spec, env, ports, loadSecrets } = plan({ startCommand: 'npm run dev' });
    expect(spec).toEqual({
      kind: 'dev_server',
      composeProject: 'qa-a1b2c3d4e5f6',
      startCommand: 'npm run dev',
      ports: [{ port: 3000, label: 'app' }],
      health: '/',
      captureContainerLogs: true,
      verifyTeardown: true,
    });
    expect(env).toEqual({
      NODE_ENV: 'development',
      NPM_CONFIG_INCLUDE: 'dev',
      AGENT_HUB_HOST_PORT: '3000',
      COMPOSE_PROJECT_NAME: 'qa-a1b2c3d4e5f6',
      PORT: '3000',
    });
    expect(ports).toBeUndefined();
    expect(loadSecrets).not.toHaveBeenCalled();
  });

  it('carries every command, and puts the primary port first', () => {
    const { spec, env, ports } = plan({
      buildCommand: 'npm ci',
      seedCommand: 'npm run seed',
      startCommand: 'docker compose up',
      stopCommand: 'docker compose down',
      cwd: 'apps/web',
      healthPath: '/healthz',
      readyTimeoutMs: 600_000,
      portMap: [
        { internalPort: 8000, label: 'api' },
        { internalPort: 4200, label: 'web', primary: true },
      ],
    });
    expect(spec).toMatchObject({
      buildCommand: 'npm ci',
      seedCommand: 'npm run seed',
      startCommand: 'docker compose up',
      stopCommand: 'docker compose down',
      cwd: 'apps/web',
      health: '/healthz',
      healthTimeoutMs: 600_000,
      ports: [
        { port: 4200, label: 'web' },
        { port: 8000, label: 'api' },
      ],
    });
    expect(env).toMatchObject({ PORT: '4200', AGENT_HUB_HOST_PORT: '4200' });
    expect(ports).toEqual([
      { port: 4200, label: 'web', path: '/' },
      { port: 8000, label: 'api', path: '/api/sessions/qa-environment/preview/proxy/p/8000/' },
    ]);
  });

  it('resolves only the named secrets, and notes a missing one without any value', () => {
    const { spec, env } = plan(
      { env: { API: 'x', COMPOSE_PROJECT_NAME: 'mine' }, secretKeys: ['DB_PASSWORD', 'GONE'] },
      { DB_PASSWORD: 'hunter2', OTHER: 'unused' },
    );
    expect(env).toMatchObject({ API: 'x', DB_PASSWORD: 'hunter2', COMPOSE_PROJECT_NAME: 'mine' });
    expect(env).not.toHaveProperty('OTHER');
    expect(env).not.toHaveProperty('GONE');
    expect(spec.composeProject).toBe('mine');
    expect(spec.notes).toEqual(['secretKeys not stored for this project: GONE']);
    expect(JSON.stringify(spec)).not.toContain('hunter2');
  });

  it('installs valid apt packages, skips what the image has, and reports the rest', () => {
    const { spec } = plan({ aptPackages: ['imagemagick', 'libpq-dev=16.4-1', 'awscli', '--x', 7] });
    expect(spec.aptPackages).toEqual(['imagemagick', 'libpq-dev=16.4-1']);
    expect(spec.notes).toHaveLength(2);
    expect(plan({ aptPackages: 'imagemagick' }).spec).not.toHaveProperty('aptPackages');
  });

  it('blames the config for what the project has to fix', () => {
    for (const bad of [
      undefined,
      { startCommand: '' },
      { portMap: [{ internalPort: 18080, label: 'web' }] },
    ]) {
      expect(() => plan(bad)).toThrow(QaEnvironmentConfigError);
    }
  });
});
