import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import { MemoryDetachedMachinesStore } from '../desktop-runner/detached-machines.js';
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
    app.use(createDesktopRunnersRoutes({ registry, detached: new MemoryDetachedMachinesStore() }));
    try {
      expect(
        (await request(app).get('/api/projects/p/desktop-runners').set('x-test-user', 'alice'))
          .body,
      ).toEqual({
        runners: [{ machineId: 'mac', machineName: 'Mac', userId: 'alice', linked: true }],
        detachedMachineIds: [],
      });
      expect(
        (await request(app).get('/api/projects/other/desktop-runners').set('x-test-user', 'alice'))
          .body.runners[0].linked,
      ).toBe(false);
      expect(
        (await request(app).get('/api/projects/p/desktop-runners').set('x-test-user', 'bob')).body,
      ).toEqual({ runners: [], detachedMachineIds: [] });
      expect((await request(app).get('/api/projects/p/desktop-runners')).status).toBe(401);
    } finally {
      registration.unregister();
    }
  });

  it('detaches an offline or unlinked machine per person and project, and refuses a linked one', async () => {
    const registry = new DesktopRunnerRegistry();
    const detached = new MemoryDetachedMachinesStore();
    const app = express();
    app.use((req, _res, next) => {
      (req as AuthenticatedRequest).authUserId = req.get('x-test-user');
      next();
    });
    app.use(createDesktopRunnersRoutes({ registry, detached }));
    const as = (user: string) => ({
      list: (project: string) =>
        request(app).get(`/api/projects/${project}/desktop-runners`).set('x-test-user', user),
      detach: (project: string, machine: string) =>
        request(app)
          .post(`/api/projects/${project}/desktop-runners/${machine}/detach`)
          .set('x-test-user', user),
    });
    const unlinked = registry.register(
      { userId: 'alice', machineId: 'pc', machineName: 'PC', appVersion: '1', folders: [] },
      { send: () => true, close: () => {} },
    );
    try {
      expect((await as('alice').detach('p', 'old-laptop')).status).toBe(200);
      expect((await as('alice').detach('p', 'pc')).status).toBe(200);
      expect((await as('alice').list('p')).body).toEqual({
        runners: [],
        detachedMachineIds: ['old-laptop', 'pc'],
      });
      // Other projects and other people are untouched.
      expect((await as('alice').list('q')).body.runners).toHaveLength(1);
      expect((await as('bob').list('p')).body.detachedMachineIds).toEqual([]);
      expect((await request(app).post('/api/projects/p/desktop-runners/pc/detach')).status).toBe(
        401,
      );
    } finally {
      unlinked.unregister();
    }

    // Connecting with a folder linked to the project puts it back.
    const linked = registry.register(
      {
        userId: 'alice',
        machineId: 'pc',
        machineName: 'PC',
        appVersion: '1',
        folders: [{ remoteProjectId: 'p', folderName: 'repo' }],
      },
      { send: () => true, close: () => {} },
    );
    try {
      expect((await as('alice').list('p')).body).toEqual({
        runners: [{ machineId: 'pc', machineName: 'PC', userId: 'alice', linked: true }],
        detachedMachineIds: ['old-laptop'],
      });
      expect(detached.list('alice', 'p')).toEqual(['old-laptop']);
      const refused = await as('alice').detach('p', 'pc');
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('machine_linked');
    } finally {
      linked.unregister();
    }
  });

  it('puts a machine back in the project when it connects linked, with no list in between', async () => {
    const registry = new DesktopRunnerRegistry();
    const detached = new MemoryDetachedMachinesStore();
    const app = express();
    app.use((req, _res, next) => {
      (req as AuthenticatedRequest).authUserId = req.get('x-test-user');
      next();
    });
    app.use(createDesktopRunnersRoutes({ registry, detached }));
    detached.add('alice', 'p', 'mac');
    detached.add('alice', 'q', 'mac');
    detached.add('alice', 'p', 'pc');
    const transport = { send: () => true, close: () => {} };
    // Connects with a folder for p, then goes offline before anyone lists runners.
    registry
      .register(
        {
          userId: 'alice',
          machineId: 'mac',
          machineName: 'Mac',
          appVersion: '1',
          folders: [{ remoteProjectId: 'p', folderName: 'repo' }],
        },
        transport,
      )
      .unregister();
    // Connects unlinked, links a folder while connected, then goes offline.
    const pc = registry.register(
      { userId: 'alice', machineId: 'pc', machineName: 'PC', appVersion: '1', folders: [] },
      transport,
    );
    expect(detached.list('alice', 'p')).toEqual(['pc']);
    pc.handleFrame({ type: 'folders', folders: [{ remoteProjectId: 'p', folderName: 'repo' }] });
    pc.unregister();
    const res = await request(app)
      .get('/api/projects/p/desktop-runners')
      .set('x-test-user', 'alice');
    expect(res.body).toEqual({ runners: [], detachedMachineIds: [] });
    expect(detached.list('alice', 'q')).toEqual(['mac']);
  });
});
