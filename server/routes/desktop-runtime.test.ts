import '../test/setup.js';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import createDesktopRuntimeRoutes, { type DesktopRuntimeRouteDeps } from './desktop-runtime.js';

function app(deps: DesktopRuntimeRouteDeps) {
  const a = express();
  a.use(createDesktopRuntimeRoutes(deps));
  return a;
}

describe('GET /api/desktop/runtime', () => {
  it('reports a Hub-docker container by default', async () => {
    const res = await request(
      app({ configured: () => 'auto', finalizeRunnerBackend: () => undefined }),
    ).get('/api/desktop/runtime');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      available: true,
      configured: 'auto',
      kind: 'container',
      containerPlacement: 'hub-docker',
      screen: { width: 1280, height: 800 },
    });
    expect(res.body).not.toHaveProperty('firecrackerRegistered');
    expect(res.body).not.toHaveProperty('desktopRootfs');
  });

  it('reports the container placement on the runner fleet', async () => {
    const res = await request(
      app({ configured: () => 'container', finalizeRunnerBackend: () => 'remote' }),
    ).get('/api/desktop/runtime');
    expect(res.body).toMatchObject({
      available: true,
      kind: 'container',
      containerPlacement: 'runner-fleet',
    });
  });
});
