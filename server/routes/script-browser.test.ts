import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

let ownsSession = true;
vi.mock('../session-ownership.js', () => ({
  userOwnsSession: () => ownsSession,
  getSessionOwner: () => null,
}));

const ensureScriptBrowser = vi.fn();
vi.mock('../script-browser.js', () => ({
  ensureScriptBrowser: (...args: unknown[]) => ensureScriptBrowser(...args),
}));

const { default: createScriptBrowserRoutes } = await import('./script-browser.js');

function buildApp(
  opts: { session?: unknown; agent?: { browserToolsEnabled?: boolean }; project?: object } = {},
) {
  const broadcast = vi.fn();
  const session =
    opts.session === undefined
      ? { id: 'sess-1', agent_id: 'agent-1', deleted_at: null }
      : opts.session;
  const deps = {
    stmts: { getSession: { get: () => session } },
    findAgent: () => ({ agent: opts.agent ?? {}, project: opts.project ?? {} }),
    broadcast,
  } as unknown as Parameters<typeof createScriptBrowserRoutes>[0];
  const app = express();
  app.use(express.json());
  app.use(createScriptBrowserRoutes(deps));
  return { app, broadcast };
}

describe('POST /api/sessions/:sessionId/script-browser', () => {
  beforeEach(() => {
    ownsSession = true;
    ensureScriptBrowser.mockReset();
  });

  it('returns the DevTools address and tells clients when it started the browser', async () => {
    ensureScriptBrowser.mockResolvedValue({ cdpUrl: 'http://127.0.0.1:43363', started: true });
    const { app, broadcast } = buildApp();

    const res = await supertest(app).post('/api/sessions/sess-1/script-browser');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cdpUrl: 'http://127.0.0.1:43363', started: true });
    expect(ensureScriptBrowser).toHaveBeenCalledWith('sess-1', undefined);
    expect(broadcast).toHaveBeenCalledWith({ type: 'script_browser_started', sessionId: 'sess-1' });
  });

  it('does not re-announce a browser that was already running', async () => {
    ensureScriptBrowser.mockResolvedValue({ cdpUrl: 'http://127.0.0.1:43363', started: false });
    const { app, broadcast } = buildApp();

    const res = await supertest(app).post('/api/sessions/sess-1/script-browser');

    expect(res.status).toBe(200);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('404s for a session the caller does not own, or a deleted one', async () => {
    ownsSession = false;
    expect(
      (await supertest(buildApp().app).post('/api/sessions/sess-1/script-browser')).status,
    ).toBe(404);
    ownsSession = true;
    const deleted = buildApp({
      session: { id: 'sess-1', agent_id: 'a', deleted_at: '2026-01-01' },
    });
    expect((await supertest(deleted.app).post('/api/sessions/sess-1/script-browser')).status).toBe(
      404,
    );
    expect(ensureScriptBrowser).not.toHaveBeenCalled();
  });

  it('refuses when the agent has browser tools off', async () => {
    const { app } = buildApp({ agent: { browserToolsEnabled: false } });

    const res = await supertest(app).post('/api/sessions/sess-1/script-browser');

    expect(res.status).toBe(403);
    expect(ensureScriptBrowser).not.toHaveBeenCalled();
  });

  it('503s with the launch error when Chromium cannot start', async () => {
    ensureScriptBrowser.mockRejectedValue(new Error('Script browser failed to start: boom'));
    const { app } = buildApp();

    const res = await supertest(app).post('/api/sessions/sess-1/script-browser');

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/boom/);
  });
});
