import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import createDesktopRunnersRoutes from './desktop-runners.js';
import type { AuthenticatedRequest } from '../auth.js';

describe('project desktop runners', () => {
  it('lists only the signed-in caller machines and checks folders against the requested project', async () => {
    const registry = new DesktopRunnerRegistry();
    const registration = registry.register(
      {
        userId: 'alice',
        machineId: 'mac',
        machineName: 'Mac',
        appVersion: '1',
        folders: [{ remoteProjectId: 'p', folderName: 'repo' }],
      },
      { send: () => true, close: () => {} },
    );
    const app = express();
    app.use((req, _res, next) => {
      (req as AuthenticatedRequest).authUserId = req.get('x-test-user');
      next();
    });
    app.use(createDesktopRunnersRoutes({ registry }));
    try {
      expect(
        (await request(app).get('/api/projects/p/desktop-runners').set('x-test-user', 'alice'))
          .body,
      ).toEqual({
        runners: [{ machineId: 'mac', machineName: 'Mac', userId: 'alice', linked: true }],
      });
      expect(
        (await request(app).get('/api/projects/other/desktop-runners').set('x-test-user', 'alice'))
          .body.runners[0].linked,
      ).toBe(false);
      expect(
        (await request(app).get('/api/projects/p/desktop-runners').set('x-test-user', 'bob')).body,
      ).toEqual({ runners: [] });
      expect((await request(app).get('/api/projects/p/desktop-runners')).status).toBe(401);
    } finally {
      registration.unregister();
    }
  });
});
