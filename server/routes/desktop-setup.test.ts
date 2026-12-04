import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import createDesktopSetupRoutes, { type DesktopSetupDeps } from './desktop-setup.js';
import type { EnginePreflight, EnginePreflightResult } from '../desktop-runner/engine-preflight.js';

function makePreflight(results: Record<string, EnginePreflightResult>) {
  const pf: EnginePreflight = {
    check: vi.fn(
      async (engine: string) => results[engine] ?? { ok: false, kind: 'not_installed', detail: '' },
    ),
    invalidate: vi.fn(),
    usable: vi.fn(async () => []),
  };
  return pf;
}

function makeApp(deps: Partial<DesktopSetupDeps> & { preflight: EnginePreflight }) {
  const app = express();
  app.use(express.json());
  app.use(
    createDesktopSetupRoutes({
      testEngine: async () => ({ ok: true }),
      platform: 'darwin',
      isLocal: () => true,
      ...deps,
    }),
  );
  return app;
}

describe('desktop setup routes', () => {
  it('reports each engine from the shared start check, with its sign-in state', async () => {
    const preflight = makePreflight({
      'claude-code': { ok: true, auth: 'signed_in' },
      'codex-cli': { ok: false, kind: 'not_signed_in', detail: 'x' },
      'grok-cli': { ok: true, auth: 'unknown' },
    });
    const res = await request(makeApp({ preflight })).get('/api/desktop-setup/engines');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      platform: 'darwin',
      engines: [
        { engine: 'claude-code', status: 'ready', auth: 'signed_in' },
        { engine: 'codex-cli', status: 'not_signed_in' },
        { engine: 'cursor-agent', status: 'not_installed' },
        { engine: 'grok-cli', status: 'ready', auth: 'unknown' },
      ],
    });
    expect(preflight.invalidate).not.toHaveBeenCalled();
  });

  it('Recheck drops the cached pass before checking', async () => {
    const preflight = makePreflight({});
    await request(makeApp({ preflight })).get('/api/desktop-setup/engines?recheck=1');
    expect(preflight.invalidate).toHaveBeenCalledWith('claude-code');
    expect(preflight.invalidate).toHaveBeenCalledTimes(4);
  });

  it('a recheck after installing picks the CLI up', async () => {
    const results: Record<string, EnginePreflightResult> = {};
    const preflight = makePreflight(results);
    const app = makeApp({ preflight });
    const before = await request(app).get('/api/desktop-setup/engines');
    expect(before.body.engines[0].status).toBe('not_installed');
    results['claude-code'] = { ok: true, auth: 'signed_in' };
    const after = await request(app).get('/api/desktop-setup/engines?recheck=1');
    expect(after.body.engines[0]).toEqual({
      engine: 'claude-code',
      status: 'ready',
      auth: 'signed_in',
    });
  });

  it('is refused off the desktop app local server', async () => {
    const res = await request(makeApp({ preflight: makePreflight({}), isLocal: () => false })).get(
      '/api/desktop-setup/engines',
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('requires_local_mode');
  });

  it('the test request reports pass or a sanitized failure', async () => {
    const testEngine = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'Not logged in at /Users/me/.grok/auth.json' });
    const app = makeApp({ preflight: makePreflight({}), testEngine });
    const ok = await request(app).post('/api/desktop-setup/engines/grok-cli/test');
    expect(ok.body).toEqual({ result: 'passed', message: null });
    const bad = await request(app).post('/api/desktop-setup/engines/grok-cli/test');
    expect(bad.body.result).toBe('failed');
    expect(bad.body.message).not.toContain('/Users/me');
    expect(testEngine).toHaveBeenCalledWith('grok-cli');
  });

  it('refuses an unknown engine and an agent caller', async () => {
    const testEngine = vi.fn();
    const app = makeApp({ preflight: makePreflight({}), testEngine });
    const unknown = await request(app).post('/api/desktop-setup/engines/nope/test');
    expect(unknown.status).toBe(400);
    const agent = await request(app)
      .post('/api/desktop-setup/engines/claude-code/test')
      .set('X-Agent-Hub-Session-Id', 's1');
    expect(agent.status).toBe(403);
    expect(testEngine).not.toHaveBeenCalled();
  });
});
