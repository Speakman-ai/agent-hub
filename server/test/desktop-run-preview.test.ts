/**
 * Session preview routes for a desktop-run session: they talk to the owner's
 * machine and never boot a preview on the Hub.
 */

import './setup.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import supertest from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, createAgent, getRequest } from './helpers.js';
import type { RouteDeps } from '../types.js';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import type { RunnerRegistration } from '../desktop-runner/registry.js';

let request: supertest.Agent;
let agentId: string;
let projectId: string;
let registration: RunnerRegistration;
const sent: HubToRunnerFrame[] = [];
const getDevServerRuntime = () => {
  throw new Error('the Hub runtime must not be used for a desktop-run session');
};

const as = (user: string) => ({ 'x-test-user': user });

beforeAll(async () => {
  await getRequest();
  const createSessionRoutes = (await import('../routes/sessions.js')).default;
  const { getStmts } = await import('../db.js');
  const { findAgent, findProject, getEnrichedAgent } = await import('../project-model.js');
  const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
  const { getSessionOwner } = await import('../session-ownership.js');
  const { createDesktopPreviewHub, setDesktopPreviewHub } =
    await import('../desktop-runner/hub-preview.js');
  const stmts = getStmts();
  setDesktopPreviewHub(
    createDesktopPreviewHub({
      registry: desktopRunnerRegistry,
      getSession: (id) => stmts.getSession.get(id) as never,
      ownerOf: getSessionOwner,
      broadcast: () => {},
    }),
  );
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const user = req.header('x-test-user');
    if (user) Object.assign(req, { authUserId: user, authRole: 'User', authViaPersonLogin: true });
    next();
  });
  app.use(
    createSessionRoutes({
      stmts,
      findAgent,
      findProject,
      getEnrichedAgent,
      broadcast: () => {},
      activeProcesses: new Map(),
      config: { engineValidModels: {}, engineDefaultModels: {} },
      getDevServerRuntime,
    } as unknown as RouteDeps),
  );
  request = supertest.agent(app);
  const project = await createProject({ id: 'desktop-preview-proj', name: 'P', cwd: '/tmp' });
  projectId = project.id as string;
  agentId = (await createAgent({ projectId, id: 'desktop-preview-agent', name: 'A' })).id as string;
  registration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-preview',
      machineName: 'Alice MacBook',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: projectId, folderName: 'app' }],
      capabilities: ['preview'],
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
});

afterAll(async () => {
  registration?.unregister();
  const { setDesktopPreviewHub } = await import('../desktop-runner/hub-preview.js');
  setDesktopPreviewHub(null);
});

describe('preview routes for a desktop-run session', () => {
  it('asks the machine, reports its localhost, and never boots on the Hub', async () => {
    const created = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ name: 'Mac', runner: { kind: 'desktop', machineId: 'mac-preview' } })
      .expect(200);
    const sessionId = created.body.id as string;

    // No dev server configured: the machine is told to watch, and the caller learns why.
    const start = await request
      .post(`/api/sessions/${sessionId}/preview/start`)
      .set(as('alice'))
      .send({})
      .expect(400);
    expect(start.body.error).toContain('no dev server configured');
    expect(sent.at(-1)).toEqual({ type: 'preview-watch', sessionId, remoteProjectId: projectId });

    expect(
      (await request.get(`/api/sessions/${sessionId}/preview/state`).set(as('alice')).expect(200))
        .body,
    ).toEqual({ event: null });

    registration.handleFrame({
      type: 'preview-status',
      sessionId,
      ports: [5173],
      server: 'idle',
      message: null,
      logTail: [],
    });
    const state = await request
      .get(`/api/sessions/${sessionId}/preview/state`)
      .set(as('alice'))
      .expect(200);
    expect(state.body.event).toMatchObject({
      kind: 'preview',
      fullUrl: 'http://localhost:5173',
      runsOn: { machineId: 'mac-preview', machineName: 'Alice MacBook' },
    });

    await request.post(`/api/sessions/${sessionId}/preview/stop`).set(as('alice')).expect(200);
    expect(sent.at(-1)).toEqual({ type: 'preview-stop', sessionId });
  });
});
