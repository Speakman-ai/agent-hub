/**
 * Desktop-run sessions over REST: creating one with `runner`, and the routes
 * that gate automation on it (pollers, ship automation, modes).
 */

import './setup.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import supertest from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, createAgent, getRequest } from './helpers.js';
import type { RouteDeps } from '../types.js';
import type { RunnerRegistration } from '../desktop-runner/registry.js';

let request: supertest.Agent;
let agentId: string;
let projectId: string;
const broadcasts: Record<string, unknown>[] = [];
let registration: RunnerRegistration;
let currentRegistration: RunnerRegistration;
let switchlessRegistration: RunnerRegistration;
let getStmtsRef: typeof import('../db.js').getStmts;

const as = (user: string) => ({ 'x-test-user': user });

beforeAll(async () => {
  await getRequest();
  const createSessionRoutes = (await import('../routes/sessions.js')).default;
  const createSessionPollerRoutes = (await import('../routes/session-pollers.js')).default;
  const createFinalizeRoutes = (await import('../routes/finalize.js')).default;
  const { getStmts } = await import('../db.js');
  const { findAgent, findProject, getEnrichedAgent } = await import('../project-model.js');
  const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
  const { SessionPollerStore } = await import('../session-pollers/session-poller-store.js');
  const { default: Database } = await import('better-sqlite3');
  const pollerStore = new SessionPollerStore(new Database(':memory:'));
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const user = req.header('x-test-user');
    if (user) {
      // A person signed in, unless the test presents an agent's spawn key.
      const spawn = req.header('x-test-spawn-session');
      Object.assign(
        req,
        spawn
          ? { authUserId: user, authViaUserApiKey: true, authSpawnSessionId: spawn }
          : { authUserId: user, authViaPersonLogin: true },
      );
    }
    next();
  });
  const deps = {
    stmts: getStmts(),
    findAgent,
    findProject,
    getEnrichedAgent,
    broadcast: (e: Record<string, unknown>) => broadcasts.push(e),
    activeProcesses: new Map(),
    config: { engineValidModels: {}, engineDefaultModels: {} },
  };
  app.use(createSessionRoutes(deps as unknown as RouteDeps));
  app.use(
    createSessionPollerRoutes({
      ...deps,
      getSessionPollerStore: () => pollerStore,
    } as unknown as Parameters<typeof createSessionPollerRoutes>[0]),
  );
  app.use(createFinalizeRoutes(deps as unknown as RouteDeps));
  request = supertest.agent(app);
  const project = await createProject({
    id: 'desktop-run-proj',
    name: 'Desktop',
    cwd: '/tmp',
  });
  projectId = project.id as string;
  // A GitHub repo gives the Finalize hand-off somewhere to push.
  await (await getRequest())
    .patch(`/api/projects/${projectId}`)
    .send({ githubRepo: 'acme/desktop-run' })
    .expect(200);
  agentId = (await createAgent({ projectId, id: 'desktop-run-agent', name: 'Desktop Agent' }))
    .id as string;
  registration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice MacBook',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: projectId, folderName: 'desktop-run' }],
    },
    { send: () => true, close: () => {} },
  );
  // A current desktop app: applies a turn's read-only access.
  currentRegistration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-3',
      machineName: 'Alice Studio',
      appVersion: '2.0.0',
      folders: [{ remoteProjectId: projectId, folderName: 'desktop-run' }],
      capabilities: ['turn-access', 'turn-mode'],
    },
    { send: () => true, close: () => {} },
  );
  // An app that runs read-only turns but predates mode switches.
  switchlessRegistration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-4',
      machineName: 'Alice Laptop',
      appVersion: '1.5.0',
      folders: [{ remoteProjectId: projectId, folderName: 'desktop-run' }],
      capabilities: ['turn-access'],
    },
    { send: () => true, close: () => {} },
  );
  getStmtsRef = getStmts;
});

afterAll(() => {
  registration?.unregister();
  currentRegistration?.unregister();
  switchlessRegistration?.unregister();
});

async function createDesktopSession(machineId = 'mac-1'): Promise<Record<string, unknown>> {
  const res = await request
    .post(`/api/agents/${agentId}/sessions`)
    .set(as('alice'))
    .send({ name: 'On my Mac', runner: { kind: 'desktop', machineId } })
    .expect(200);
  return res.body as Record<string, unknown>;
}

describe('POST /api/agents/:agentId/sessions with runner', () => {
  it('stores the runner target and reports the machine online', async () => {
    const body = await createDesktopSession();
    expect(body).toMatchObject({
      runner_kind: 'desktop',
      runner_machine_id: 'mac-1',
      runner_machine_name: 'Alice MacBook',
      runner_online: true,
      use_worktree: 0,
    });
  });

  it('starts sessions on each of two connected machines, each naming its own', async () => {
    const onMac = await createDesktopSession('mac-1');
    const onStudio = await createDesktopSession('mac-3');
    expect(onMac).toMatchObject({
      runner_machine_id: 'mac-1',
      runner_machine_name: 'Alice MacBook',
    });
    expect(onStudio).toMatchObject({
      runner_machine_id: 'mac-3',
      runner_machine_name: 'Alice Studio',
      runner_online: true,
    });
  });

  it('leaves other sessions without a runner', async () => {
    const res = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ name: 'Cloud' })
      .expect(200);
    expect(res.body.runner_kind ?? null).toBeNull();
    expect(res.body.runner_online).toBeNull();
  });

  it('refuses a machine that is not connected', async () => {
    const res = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ runner: { kind: 'desktop', machineId: 'mac-2' } })
      .expect(409);
    expect(res.body.error).toMatch(/not connected/);
  });

  it("refuses another user's machine", async () => {
    await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('bob'))
      .send({ runner: { kind: 'desktop', machineId: 'mac-1' } })
      .expect(409);
  });

  it("refuses an agent's spawn key, though it carries the owner's id", async () => {
    const res = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set({ ...as('alice'), 'x-test-spawn-session': 'other-session' })
      .send({ runner: { kind: 'desktop', machineId: 'mac-1' } })
      .expect(403);
    expect(res.body.error).toMatch(/signed-in user/);
  });

  it('refuses a caller with no user', async () => {
    const res = await request
      .post(`/api/agents/${agentId}/sessions`)
      .send({ runner: { kind: 'desktop', machineId: 'mac-1' } })
      .expect(403);
    expect(res.body.error).toMatch(/signed-in user/);
  });

  it('refuses a seed that would start a turn nobody sent', async () => {
    await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({
        runner: { kind: 'desktop', machineId: 'mac-1' },
        seedMessage: 'go',
        autoStart: true,
      })
      .expect(400);
  });
});

describe('runner_local_sessions_off', () => {
  it('reports a machine whose owner turned local sessions off, in detail and list', async () => {
    const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
    const info = {
      userId: 'alice',
      machineId: 'mac-off',
      machineName: 'Alice Laptop',
      appVersion: '2.0.0',
      folders: [{ remoteProjectId: projectId, folderName: 'desktop-run' }],
    };
    const transport = { send: () => true, close: () => {} };
    const first = desktopRunnerRegistry.register(info, transport);
    const created = await createDesktopSession('mac-off');
    expect(created.runner_local_sessions_off).toBe(false);
    first.unregister();
    const offline = await request.get(`/api/sessions/${created.id}`).set(as('alice')).expect(200);
    expect(offline.body).toMatchObject({ runner_online: false, runner_local_sessions_off: false });
    desktopRunnerRegistry.register(info, transport).unregister({ turnedOff: true });
    try {
      const detail = await request.get(`/api/sessions/${created.id}`).set(as('alice')).expect(200);
      expect(detail.body).toMatchObject({ runner_online: false, runner_local_sessions_off: true });
      const list = await request
        .get(`/api/agents/${agentId}/sessions`)
        .set(as('alice'))
        .expect(200);
      const rows = (Array.isArray(list.body) ? list.body : list.body.sessions) as Array<
        Record<string, unknown>
      >;
      expect(rows.find((r) => r.id === created.id)).toMatchObject({
        runner_local_sessions_off: true,
      });
    } finally {
      desktopRunnerRegistry.register(info, transport).unregister();
    }
    const after = await request.get(`/api/sessions/${created.id}`).set(as('alice')).expect(200);
    expect(after.body.runner_local_sessions_off).toBe(false);
  });
});

describe('automation on a desktop-run session', () => {
  it('lets the owner start a poller and refuses anyone else', async () => {
    const session = await createDesktopSession();
    const body = { pollerId: 'p', task: 'check', intervalMinutes: 5, durationMinutes: 60 };
    const refused = await request
      .post(`/api/sessions/${session.id}/pollers`)
      .set(as('bob'))
      .send(body);
    // Bob cannot see Alice's session at all, or is refused as a non-owner.
    expect([403, 404]).toContain(refused.status);
    const res = await request
      .post(`/api/sessions/${session.id}/pollers`)
      .set(as('alice'))
      .send(body)
      .expect(201);
    expect(res.body.poller).toMatchObject({ pollerId: 'p', status: 'active' });
  });

  it('takes an automation level for after the hand-off, but no other mode', async () => {
    const session = await createDesktopSession();
    await request
      .patch(`/api/sessions/${session.id}`)
      .set(as('alice'))
      .send({ finalize_automation: 'merge' })
      .expect(200);
    const { getStmts } = await import('../db.js');
    const row = getStmts().getSession.get(session.id) as Record<string, unknown>;
    expect(row.finalize_automation_set_by).toBe('alice');
    const res = await request
      .patch(`/api/sessions/${session.id}`)
      .set(as('alice'))
      .send({ session_mode: 'orchestrate' })
      .expect(400);
    expect(res.body.error).toBe('desktop_run_session');
  });
});

describe('session modes on a desktop-run session', () => {
  const patch = (id: unknown, body: Record<string, unknown>) =>
    request.patch(`/api/sessions/${id}`).set(as('alice')).send(body);

  it('takes Epic mode, Skill Builder and ask mode (Consult)', async () => {
    const session = await createDesktopSession('mac-3');
    const epic = await patch(session.id, { session_mode: 'scoping' }).expect(200);
    expect(epic.body.session_mode).toBe('scoping');
    const sb = await patch(session.id, { session_mode: 'skill-builder' }).expect(200);
    expect(sb.body.session_mode).toBe('skill-builder');
    await patch(session.id, { session_mode: 'chat' }).expect(200);
    // Ask mode is stored as Consult.
    const ask = await patch(session.id, { ask_mode: true }).expect(200);
    expect(ask.body.session_mode).toBe('consult');
    await patch(session.id, { session_mode: 'chat' }).expect(200);
    await request
      .put(`/api/sessions/${session.id}/ask-mode`)
      .set(as('alice'))
      .send({ enabled: true })
      .expect(200);
  });

  it('takes Orchestrate and still refuses Design', async () => {
    const session = await createDesktopSession('mac-3');
    const orch = await patch(session.id, { session_mode: 'orchestrate' }).expect(200);
    expect(orch.body.session_mode).toBe('orchestrate');
    await request
      .put(`/api/sessions/${session.id}/mode`)
      .set(as('alice'))
      .send({ mode: 'orchestrate' })
      .expect(200);
    // Design stays closed (its other guards answer first on this session).
    await patch(session.id, { session_mode: 'design' }).expect(400);
  });

  it('takes Epic mode coming back with planning off (the epic manager)', async () => {
    const session = await createDesktopSession('mac-3');
    getStmtsRef().setSessionEpicPlanning.run(0, session.id);
    const res = await patch(session.id, { session_mode: 'scoping' }).expect(200);
    expect(res.body.session_mode).toBe('scoping');
  });

  it('tells an app that cannot run read-only turns to update', async () => {
    const session = await createDesktopSession('mac-1');
    const res = await patch(session.id, { session_mode: 'scoping' }).expect(400);
    expect(res.body.message).toMatch(/^Update the Agent Hub desktop app/);
    await patch(session.id, { ask_mode: true }).expect(400);
    const orch = await patch(session.id, { session_mode: 'orchestrate' }).expect(400);
    expect(orch.body.message).toMatch(/^Update the Agent Hub desktop app/);
    // Skill Builder needs no read-only access, but an app this old cannot
    // take any mode switch.
    const sb = await patch(session.id, { session_mode: 'skill-builder' }).expect(400);
    expect(sb.body.message).toMatch(/to switch modes/);
  });

  it('tells an app that cannot carry a mode switch to update, and leaves the mode', async () => {
    const session = await createDesktopSession('mac-4');
    const res = await patch(session.id, { session_mode: 'skill-builder' }).expect(400);
    expect(res.body.message).toMatch(
      /^Update the Agent Hub desktop app on this machine to switch modes/,
    );
    await request
      .put(`/api/sessions/${session.id}/ask-mode`)
      .set(as('alice'))
      .send({ enabled: true })
      .expect(400);
    const row = getStmtsRef().getSession.get(session.id) as { session_mode: string };
    expect(row.session_mode).toBe('chat');
    // Re-sending the current mode is not a switch.
    await patch(session.id, { session_mode: 'chat' }).expect(200);
  });
});

describe('Finalize on a desktop-run session', () => {
  const finalize = (sessionId: unknown, body: Record<string, unknown> = {}) =>
    request
      .post(`/api/projects/${projectId}/sessions/${sessionId}/finalize`)
      .set(as('alice'))
      .send(body);

  it('starts the hand-off only from the machine the session runs on', async () => {
    const session = await createDesktopSession();
    const res = await finalize(session.id).expect(409);
    expect(res.body).toMatchObject({ error: 'desktop_run_wrong_machine' });
    expect(res.body.message).toContain('Start Finalize from the desktop app there');
  });

  it('tells an app without the hand-off capability to update, leaving the session as it was', async () => {
    const session = await createDesktopSession();
    const res = await finalize(session.id, { machineId: 'mac-1' }).expect(409);
    expect(res.body).toMatchObject({ error: 'desktop_runner_unsupported' });
    const { getStmts } = await import('../db.js');
    const row = getStmts().getSession.get(session.id) as Record<string, unknown>;
    expect(row).toMatchObject({
      runner_kind: 'desktop',
      runner_machine_id: 'mac-1',
      use_worktree: 0,
    });
  });
});
