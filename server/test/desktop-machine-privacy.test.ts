/**
 * A person's desktop machines are theirs: another user reading the same
 * project's sessions, epics or epic run target never learns which machine
 * (id or name) they run on.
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
let registration: RunnerRegistration;
let stmts: import('../types.js').Stmts;

const as = (user: string) => ({ 'x-test-user': user });
const MACHINE_ID = 'privacy-mac-1';
const MACHINE_NAME = 'Alice Secret MacBook';

beforeAll(async () => {
  await getRequest();
  const createSessionRoutes = (await import('../routes/sessions.js')).default;
  const createBoardRoutes = (await import('../routes/board.js')).default;
  const createEpicRunTargetRoutes = (await import('../routes/epic-run-target.js')).default;
  const createFinalizeRoutes = (await import('../routes/finalize.js')).default;
  const createDesktopRunnersRoutes = (await import('../routes/desktop-runners.js')).default;
  const createNotificationsRoutes = (await import('../routes/notifications.js')).default;
  const { machinePrivacyMiddleware } = await import('../desktop-runner/machine-privacy.js');
  const { getStmts } = await import('../db.js');
  const { findAgent, findProject, getEnrichedAgent } = await import('../project-model.js');
  const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
  stmts = getStmts();
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const user = req.header('x-test-user');
    // A person signed in (desktop-run sessions need a person, not an agent key).
    if (user) Object.assign(req, { authUserId: user, authViaPersonLogin: true });
    next();
  });
  app.use(machinePrivacyMiddleware(() => false));
  const deps = {
    stmts,
    findAgent,
    findProject,
    getEnrichedAgent,
    broadcast: () => {},
    activeProcesses: new Map(),
    config: { engineValidModels: {}, engineDefaultModels: {} },
  };
  // Stands in for routes returning user-written text (notes, wiki pages).
  app.get('/api/projects/:projectId/notes-echo', (_req, res) => {
    res.json({ id: 'note-1', title: 'Deploy', content: 'Deploy to cloud from the PC' });
  });
  app.use(createSessionRoutes(deps as unknown as RouteDeps));
  app.use(createBoardRoutes(deps as unknown as RouteDeps));
  app.use(createFinalizeRoutes(deps as unknown as RouteDeps));
  app.use(createDesktopRunnersRoutes({ registry: desktopRunnerRegistry }));
  app.use(createNotificationsRoutes({ broadcast: () => {} }));
  app.use(
    createEpicRunTargetRoutes({ ...deps, registry: desktopRunnerRegistry } as unknown as Parameters<
      typeof createEpicRunTargetRoutes
    >[0]),
  );
  request = supertest.agent(app);
  const project = await createProject({ id: 'machine-privacy-proj', name: 'Privacy', cwd: '/tmp' });
  projectId = project.id as string;
  agentId = (await createAgent({ projectId, id: 'machine-privacy-agent', name: 'Privacy Agent' }))
    .id as string;
  registration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: MACHINE_ID,
      machineName: MACHINE_NAME,
      appVersion: '2.0.0',
      folders: [{ remoteProjectId: projectId, folderName: 'privacy' }],
    },
    { send: () => true, close: () => {} },
  );
});

afterAll(() => {
  registration?.unregister();
});

const leaks = (body: unknown) => {
  const text = JSON.stringify(body);
  return text.includes(MACHINE_ID) || text.includes(MACHINE_NAME);
};

describe("another person's desktop machine", () => {
  it('is withheld from session reads and creation on it is refused', async () => {
    const created = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ runner: { kind: 'desktop', machineId: MACHINE_ID } })
      .expect(200);
    expect(created.body.runner_machine_id).toBe(MACHINE_ID);
    const id = created.body.id as string;

    const own = await request.get(`/api/sessions/${id}`).set(as('alice')).expect(200);
    expect(own.body.runner_machine_name).toBe(MACHINE_NAME);
    expect(own.body.runner_machine_other_person).toBeUndefined();

    const other = await request.get(`/api/sessions/${id}`).set(as('bob')).expect(200);
    expect(leaks(other.body)).toBe(false);
    expect(other.body).toMatchObject({
      runner_kind: 'desktop',
      runner_machine_id: null,
      runner_machine_name: "another person's computer",
      runner_machine_other_person: true,
    });

    await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('bob'))
      .send({ runner: { kind: 'desktop', machineId: MACHINE_ID } })
      .expect(409);
  });

  it('is withheld from the epic list and run target, and setting it is refused', async () => {
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    const epicId = epic.body.id as string;
    const target = `/api/projects/${projectId}/board/epics/${epicId}/run-target`;

    await request
      .put(target)
      .set(as('bob'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(400);
    await request
      .put(target)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    (await import('../db.js'))
      .getDb()
      .prepare('UPDATE kanban_epics SET run_target_wait = ? WHERE id = ?')
      .run(`Waiting for ${MACHINE_NAME} to reconnect`, epicId);

    const ownList = await request
      .get(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .expect(200);
    const ownEpic = (ownList.body as Array<Record<string, unknown>>).find((e) => e.id === epicId);
    expect(ownEpic?.run_target_machine_name).toBe(MACHINE_NAME);

    const list = await request
      .get(`/api/projects/${projectId}/board/epics`)
      .set(as('bob'))
      .expect(200);
    const theirEpic = (list.body as Array<Record<string, unknown>>).find((e) => e.id === epicId);
    expect(theirEpic).toMatchObject({
      run_target_machine_id: null,
      run_target_machine_name: "another person's computer",
      run_target_other_person: true,
    });
    expect(theirEpic?.run_target_wait).toBe("Waiting for another person's computer to reconnect");
    expect(leaks(list.body)).toBe(false);

    const view = await request.get(target).set(as('bob')).expect(200);
    expect(view.body.target).toMatchObject({
      kind: 'desktop',
      machineId: null,
      machineName: "another person's computer",
      otherPerson: true,
    });
    expect(leaks(view.body)).toBe(false);

    const ownView = await request.get(target).set(as('alice')).expect(200);
    expect(ownView.body.target).toMatchObject({ machineId: MACHINE_ID, machineName: MACHINE_NAME });
  });

  it("is withheld from a card's machine wait on the Board", async () => {
    const { recordEpicMachineWait } = await import('../epic-machine-dispatch.js');
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice waiting epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    const board = await request
      .get(`/api/projects/${projectId}/board`)
      .set(as('alice'))
      .expect(200);
    const card = await request
      .post(`/api/projects/${projectId}/board/cards`)
      .set(as('alice'))
      .send({ title: 'Waiting card', columnId: board.body.columns[0].id, epic_id: epic.body.id })
      .expect((res) => expect([200, 201]).toContain(res.status));
    const cardId = card.body.id as string;
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    recordEpicMachineWait(
      stmts,
      epic.body.id,
      [cardId],
      `${MACHINE_NAME} is offline. Cards start when it reconnects.`,
      { userId: 'alice', machineId: MACHINE_ID, machineName: MACHINE_NAME },
    );

    const cardOf = async (user: string) => {
      const res = await request.get(`/api/projects/${projectId}/board`).set(as(user)).expect(200);
      return { body: res.body, card: res.body.cards.find((c: { id: string }) => c.id === cardId) };
    };
    const own = await cardOf('alice');
    expect(own.card.machine_wait).toBe(
      `${MACHINE_NAME} is offline. Cards start when it reconnects.`,
    );

    const other = await cardOf('bob');
    expect(other.card.machine_wait).toBe(
      "another person's computer is offline. Cards start when it reconnects.",
    );
    expect(other.card.machine_wait_machine_id).toBeNull();
    expect(leaks(other.body)).toBe(false);

    // Back to the cloud: the waits clear and nothing of the machine is left.
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'cloud' })
      .expect(200);
    const cleared = await cardOf('bob');
    expect(cleared.card.machine_wait).toBeNull();
    expect(cleared.card.machine_wait_machine_id ?? null).toBeNull();
    expect(cleared.card.machine_wait_machine_name ?? null).toBeNull();
    expect(leaks(cleared.body)).toBe(false);
  });

  it('is withheld when only a leftover name or id remains on the row', async () => {
    const { getDb } = await import('../db.js');
    const board = await request
      .get(`/api/projects/${projectId}/board`)
      .set(as('alice'))
      .expect(200);
    const card = await request
      .post(`/api/projects/${projectId}/board/cards`)
      .set(as('alice'))
      .send({ title: 'Stale card', columnId: board.body.columns[0].id })
      .expect((res) => expect([200, 201]).toContain(res.status));
    // Machine fields with no wait text, as an older clear left them.
    getDb()
      .prepare(
        'UPDATE kanban_cards SET machine_wait = NULL, machine_wait_user_id = ?, machine_wait_machine_id = ?, machine_wait_machine_name = ? WHERE id = ?',
      )
      .run('alice', MACHINE_ID, MACHINE_NAME, card.body.id);
    // A session handed off to the Hub keeps its machine name for history.
    const session = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ runner: { kind: 'desktop', machineId: MACHINE_ID } })
      .expect(200);
    getDb()
      .prepare('UPDATE sessions SET runner_kind = NULL, runner_machine_id = NULL WHERE id = ?')
      .run(session.body.id);

    const boardForBob = await request
      .get(`/api/projects/${projectId}/board`)
      .set(as('bob'))
      .expect(200);
    expect(leaks(boardForBob.body)).toBe(false);
    const sessionForBob = await request
      .get(`/api/sessions/${session.body.id}`)
      .set(as('bob'))
      .expect(200);
    expect(leaks(sessionForBob.body)).toBe(false);
    const own = await request.get(`/api/sessions/${session.body.id}`).set(as('alice')).expect(200);
    expect(own.body.runner_machine_name).toBe(MACHINE_NAME);
  });
});

describe("another person's machine named in text", () => {
  it('is withheld from Finalize runs, ship state, transcript notes and broadcasts', async () => {
    const { getDb } = await import('../db.js');
    const { invalidateMachineIndex } = await import('../desktop-runner/machine-privacy.js');
    const { viewerSerializer } = await import('../websocket.js');
    const created = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ runner: { kind: 'desktop', machineId: MACHINE_ID } })
      .expect(200);
    const sessionId = created.body.id as string;
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key,
           status, trigger_source, triggered_by_user_id, author_name, author_email, started_at,
           runner_machine_id, runner_machine_name)
         VALUES (?, 'card', ?, ?, 'b', 'sha', ?, 'failed', 'manual', 'alice', 'A', 'a@x', ?, ?, ?)`,
      )
      .run(
        `run-${sessionId}`,
        sessionId,
        projectId,
        `idem-${sessionId}`,
        Date.now(),
        MACHINE_ID,
        MACHINE_NAME,
      );
    // The epic manager's offline notice, as persisted into the transcript.
    const note = {
      kind: 'epic_manager_waiting_for_machine',
      epicId: 'e1',
      machine: MACHINE_NAME,
    };
    stmts.addMessage.run(
      `msg-${sessionId}`,
      sessionId,
      'system',
      `Waiting for ${MACHINE_NAME}: this epic's manager runs there and is offline.`,
      null,
      null,
      null,
      JSON.stringify(note),
      null,
      null,
      null,
    );
    invalidateMachineIndex();

    for (const path of [
      `/api/sessions/${sessionId}/finalize-runs/latest`,
      `/api/sessions/${sessionId}/finalize-ship-state`,
      `/api/sessions/${sessionId}/messages`,
    ]) {
      const theirs = await request.get(path).set(as('bob'));
      expect(theirs.status, path).toBe(200);
      expect(leaks(theirs.body), path).toBe(false);
    }
    const ownRun = await request
      .get(`/api/sessions/${sessionId}/finalize-runs/latest`)
      .set(as('alice'))
      .expect(200);
    expect(JSON.stringify(ownRun.body)).toContain(MACHINE_NAME);
    const ownMessages = await request
      .get(`/api/sessions/${sessionId}/messages`)
      .set(as('alice'))
      .expect(200);
    expect(JSON.stringify(ownMessages.body)).toContain(MACHINE_NAME);

    // The same notice as a live broadcast.
    const event = {
      type: 'message',
      sessionId,
      message: {
        role: 'system',
        content: `Waiting for ${MACHINE_NAME}: this epic's manager runs there and is offline.`,
        metadata: note,
      },
    };
    const send = viewerSerializer(event, JSON.stringify(event), () => false);
    expect(send({ userId: 'bob' })).not.toContain(MACHINE_NAME);
    expect(send({ userId: 'bob' })).toContain("Waiting for another person's computer");
    expect(send({ userId: 'alice' })).toContain(MACHINE_NAME);
  });

  it('is withheld from the Finalize start responses, Finalize notes and phase broadcasts', async () => {
    const { getDb } = await import('../db.js');
    const { createCard } = await import('./helpers.js');
    const { viewerSerializer } = await import('../websocket.js');
    const created = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ runner: { kind: 'desktop', machineId: MACHINE_ID } })
      .expect(200);
    const sessionId = created.body.id as string;
    const card = await createCard(projectId, { title: 'Finalize privacy' });
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(sessionId, card.id);

    // Starting Finalize from someone else's device is refused with a message
    // that names where the session runs.
    for (const path of [
      `/api/projects/${projectId}/sessions/${sessionId}/finalize`,
      `/api/projects/${projectId}/cards/${card.id as string}/finalize`,
    ]) {
      const theirs = await request.post(path).set(as('bob')).send({});
      expect(theirs.status, path).toBeGreaterThanOrEqual(400);
      expect(leaks(theirs.body), path).toBe(false);
      const own = await request.post(path).set(as('alice')).send({ machineId: 'elsewhere' });
      expect(own.status, path).toBe(409);
      expect(own.body.message, path).toContain(MACHINE_NAME);
    }

    // The session's Finalize notes, kept after a hand-off clears where it runs.
    const notes = [
      `**Finalize stopped on ${MACHINE_NAME}.** It is offline. The session still runs on ${MACHINE_NAME}; nothing was pushed.`,
      `**Forwarded to the Hub from ${MACHINE_NAME}.** Branch \`b\` now runs on the Hub.`,
    ];
    notes.forEach((text, i) =>
      stmts.addMessage.run(
        `note-${i}-${sessionId}`,
        sessionId,
        'system',
        text,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ),
    );
    getDb()
      .prepare(
        "UPDATE sessions SET runner_kind = 'hub', runner_machine_id = NULL, runner_machine_name = NULL WHERE id = ?",
      )
      .run(sessionId);
    const theirMessages = await request
      .get(`/api/sessions/${sessionId}/messages`)
      .set(as('bob'))
      .expect(200);
    expect(leaks(theirMessages.body)).toBe(false);
    expect(JSON.stringify(theirMessages.body)).toContain(
      "Forwarded to the Hub from another person's computer",
    );
    const ownMessages = await request
      .get(`/api/sessions/${sessionId}/messages`)
      .set(as('alice'))
      .expect(200);
    expect(JSON.stringify(ownMessages.body)).toContain(`Finalize stopped on ${MACHINE_NAME}`);

    const phase = {
      type: 'finalize_run_phase_changed',
      run_id: 'run-x',
      session_id: sessionId,
      phase: 'rebase',
      status: 'running',
      phase_detail: { kind: 'machine_wait', machine: MACHINE_NAME, until: null },
    };
    const send = viewerSerializer(phase, JSON.stringify(phase), () => false);
    expect(send({ userId: 'bob' })).not.toContain(MACHINE_NAME);
    expect(send({ userId: 'alice' })).toContain(MACHINE_NAME);
  });
});

describe('short and value-like machine names', () => {
  it("withholds a two-letter machine name and never rewrites another person's structured values", async () => {
    const { getDb } = await import('../db.js');
    const { invalidateMachineIndex } = await import('../desktop-runner/machine-privacy.js');
    const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
    const regs = [
      desktopRunnerRegistry.register(
        {
          userId: 'alice',
          machineId: 'privacy-pc',
          machineName: 'PC',
          appVersion: '2.0.0',
          folders: [{ remoteProjectId: projectId, folderName: 'privacy' }],
        },
        { send: () => true, close: () => {} },
      ),
      desktopRunnerRegistry.register(
        {
          userId: 'alice',
          machineId: 'privacy-cloud',
          machineName: 'cloud',
          appVersion: '2.0.0',
          folders: [],
        },
        { send: () => true, close: () => {} },
      ),
    ];
    try {
      invalidateMachineIndex();
      const created = await request
        .post(`/api/agents/${agentId}/sessions`)
        .set(as('alice'))
        .send({ runner: { kind: 'desktop', machineId: 'privacy-pc' } })
        .expect(200);
      const sessionId = created.body.id as string;
      getDb()
        .prepare(
          `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key,
             status, trigger_source, triggered_by_user_id, author_name, author_email, started_at,
             runner_machine_id, runner_machine_name)
           VALUES (?, 'card', ?, ?, 'b', 'sha', ?, 'failed', 'manual', 'alice', 'A', 'a@x', ?, 'privacy-pc', 'PC')`,
        )
        .run(`run-pc-${sessionId}`, sessionId, projectId, `idem-pc-${sessionId}`, Date.now());
      stmts.addMessage.run(
        `msg-pc-${sessionId}`,
        sessionId,
        'system',
        'Finalize stopped on PC: commit your changes first.',
        null,
        null,
        null,
        JSON.stringify({ kind: 'finalize_stopped', machine: 'PC' }),
        null,
        null,
        null,
      );

      const run = await request
        .get(`/api/sessions/${sessionId}/finalize-runs/latest`)
        .set(as('bob'))
        .expect(200);
      const text = JSON.stringify(run.body);
      expect(text).not.toMatch(/"PC"|privacy-pc/);
      const ship = await request
        .get(`/api/sessions/${sessionId}/finalize-ship-state`)
        .set(as('bob'))
        .expect(200);
      expect(JSON.stringify(ship.body)).not.toMatch(/"PC"|privacy-pc/);
      const messages = await request
        .get(`/api/sessions/${sessionId}/messages`)
        .set(as('bob'))
        .expect(200);
      expect(JSON.stringify(messages.body)).not.toMatch(/\bPC\b|privacy-pc/);
      const own = await request
        .get(`/api/sessions/${sessionId}/finalize-runs/latest`)
        .set(as('alice'))
        .expect(200);
      expect(JSON.stringify(own.body)).toContain('"PC"');

      // A machine named "cloud" does not change a cloud epic's target for anyone.
      const epic = await request
        .post(`/api/projects/${projectId}/board/epics`)
        .set(as('bob'))
        .send({ name: 'Bob cloud epic' })
        .expect((res) => expect([200, 201]).toContain(res.status));
      const view = await request
        .get(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
        .set(as('bob'))
        .expect(200);
      expect(view.body.target).toEqual({ kind: 'cloud' });
      // User-written text is never rewritten, even when it matches a machine name.
      const note = await request
        .get(`/api/projects/${projectId}/notes-echo`)
        .set(as('bob'))
        .expect(200);
      expect(note.body.content).toBe('Deploy to cloud from the PC');

      // A preview of that session, as broadcast.
      const { viewerSerializer } = await import('../websocket.js');
      // The shape `desktopPreviewEvent` broadcasts for a desktop-run preview.
      const preview = {
        type: 'agenthub_preview',
        sessionId,
        previewId: `local:${sessionId}`,
        logTail: ['dev server on PC ready'],
        runsOn: { machineId: 'privacy-pc', machineName: 'PC' },
      };
      const send = viewerSerializer(preview, JSON.stringify(preview), () => false);
      expect(send({ userId: 'bob' })).not.toMatch(/\bPC\b|privacy-pc/);
      expect(send({ userId: 'alice' })).toContain('"PC"');

      const theirSession = await request
        .get(`/api/sessions/${sessionId}`)
        .set(as('bob'))
        .expect(200);
      expect(theirSession.body.runner_kind).toBe('desktop');
    } finally {
      for (const r of regs) r.unregister();
      invalidateMachineIndex();
    }
  });
});

describe('a machine id two users report', () => {
  it("never gives one user's machine name to the other", async () => {
    const { getDb } = await import('../db.js');
    const { invalidateMachineIndex } = await import('../desktop-runner/machine-privacy.js');
    const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
    const created = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ runner: { kind: 'desktop', machineId: MACHINE_ID } })
      .expect(200);
    const sessionId = created.body.id as string;
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key,
           status, trigger_source, triggered_by_user_id, author_name, author_email, started_at,
           runner_machine_id, runner_machine_name)
         VALUES (?, 'card', ?, ?, 'b', 'sha', ?, 'failed', 'manual', 'alice', 'A', 'a@x', ?, ?, ?)`,
      )
      .run(
        `run-dup-${sessionId}`,
        sessionId,
        projectId,
        `idem-dup-${sessionId}`,
        Date.now(),
        MACHINE_ID,
        MACHINE_NAME,
      );
    // Bob's desktop app reports the same machine id.
    const bobs = desktopRunnerRegistry.register(
      {
        userId: 'bob',
        machineId: MACHINE_ID,
        machineName: 'Bob Laptop',
        appVersion: '2.0.0',
        folders: [],
      },
      { send: () => true, close: () => {} },
    );
    try {
      invalidateMachineIndex();
      const theirs = await request
        .get(`/api/sessions/${sessionId}/finalize-runs/latest`)
        .set(as('bob'))
        .expect(200);
      expect(JSON.stringify(theirs.body)).not.toContain(MACHINE_NAME);
      const own = await request
        .get(`/api/sessions/${sessionId}/finalize-runs/latest`)
        .set(as('alice'))
        .expect(200);
      expect(JSON.stringify(own.body)).toContain(MACHINE_NAME);
    } finally {
      bobs.unregister();
      invalidateMachineIndex();
    }
  });
});

describe("the caller's own machines", () => {
  it('keep their ids and names in runner listings and the epic picker, even with a duplicate id', async () => {
    const { invalidateMachineIndex } = await import('../desktop-runner/machine-privacy.js');
    const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice picker epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    const check = async () => {
      const listed = await request
        .get(`/api/projects/${projectId}/desktop-runners`)
        .set(as('alice'))
        .expect(200);
      expect(listed.body.runners).toContainEqual(
        expect.objectContaining({ machineId: MACHINE_ID, machineName: MACHINE_NAME, linked: true }),
      );
      const all = await request.get('/api/desktop-runners').set(as('alice')).expect(200);
      expect(all.body.runners).toContainEqual(
        expect.objectContaining({ machineId: MACHINE_ID, machineName: MACHINE_NAME }),
      );
      const view = await request
        .get(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
        .set(as('alice'))
        .expect(200);
      expect(view.body.machines).toContainEqual(
        expect.objectContaining({ machineId: MACHINE_ID, machineName: MACHINE_NAME, online: true }),
      );
      // Bob sees none of Alice's machines at all.
      const bobs = await request
        .get(`/api/projects/${projectId}/desktop-runners`)
        .set(as('bob'))
        .expect(200);
      expect(JSON.stringify(bobs.body)).not.toContain(MACHINE_NAME);
    };
    invalidateMachineIndex();
    await check();
    // Another user's desktop app reports the same machine id.
    const dup = desktopRunnerRegistry.register(
      {
        userId: 'bob',
        machineId: MACHINE_ID,
        machineName: 'Bob Laptop',
        appVersion: '2.0.0',
        folders: [],
      },
      { send: () => true, close: () => {} },
    );
    try {
      invalidateMachineIndex();
      await check();
    } finally {
      dup.unregister();
      invalidateMachineIndex();
    }
  });
});

describe("a cloud epic manager whose workers run on someone's machine", () => {
  it("does not name the epic's machine in its transcript to other users", async () => {
    const { getDb } = await import('../db.js');
    const { invalidateMachineIndex } = await import('../desktop-runner/machine-privacy.js');
    const { viewerSerializer } = await import('../websocket.js');
    // Alice's manager runs in the cloud: no runner on the session.
    const manager = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ name: 'Manager' })
      .expect(200);
    const managerId = manager.body.id as string;
    expect(manager.body.runner_machine_id ?? null).toBeNull();
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice desktop epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    getDb()
      .prepare('UPDATE kanban_epics SET manager_session_id = ? WHERE id = ?')
      .run(managerId, epic.body.id);
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    const wake = `Workers run on ${MACHINE_NAME}. ${MACHINE_NAME} is offline; cards wait.`;
    stmts.addMessage.run(
      `wake-${managerId}`,
      managerId,
      'user',
      wake,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    invalidateMachineIndex();

    const theirs = await request
      .get(`/api/sessions/${managerId}/messages`)
      .set(as('bob'))
      .expect(200);
    expect(JSON.stringify(theirs.body)).not.toContain(MACHINE_NAME);
    expect(JSON.stringify(theirs.body)).toContain("Workers run on another person's computer");
    const own = await request
      .get(`/api/sessions/${managerId}/messages`)
      .set(as('alice'))
      .expect(200);
    expect(JSON.stringify(own.body)).toContain(MACHINE_NAME);

    const event = {
      type: 'message',
      message: { session_id: managerId, role: 'user', content: wake },
    };
    const send = viewerSerializer(event, JSON.stringify(event), () => false);
    expect(send({ userId: 'bob' })).not.toContain(MACHINE_NAME);
    expect(send({ userId: 'alice' })).toContain(MACHINE_NAME);

    // The wake stays in the transcript after the target moves: back to the
    // cloud, then to another of Alice's machines.
    const target = `/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`;
    const readAsBob = async () =>
      JSON.stringify(
        (await request.get(`/api/sessions/${managerId}/messages`).set(as('bob')).expect(200)).body,
      );
    await request.put(target).set(as('alice')).send({ kind: 'cloud' }).expect(200);
    expect(await readAsBob()).not.toContain(MACHINE_NAME);
    const { desktopRunnerRegistry } = await import('../desktop-runner/registry.js');
    const second = desktopRunnerRegistry.register(
      {
        userId: 'alice',
        machineId: 'privacy-mac-2',
        machineName: 'Alice Studio',
        appVersion: '2.0.0',
        folders: [{ remoteProjectId: projectId, folderName: 'privacy' }],
      },
      { send: () => true, close: () => {} },
    );
    try {
      await request
        .put(target)
        .set(as('alice'))
        .send({ kind: 'desktop', machineId: 'privacy-mac-2' })
        .expect(200);
      const text = await readAsBob();
      expect(text).not.toContain(MACHINE_NAME);
      // A later broadcast of the old wake is withheld too.
      const later = viewerSerializer(event, JSON.stringify(event), () => false);
      expect(later({ userId: 'bob' })).not.toContain(MACHINE_NAME);
    } finally {
      second.unregister();
      invalidateMachineIndex();
    }
  });
});

describe('recorded machine history', () => {
  it("keeps a desktop worker's machine its owner's when the runner is set before the owner", async () => {
    const { setSessionOwner } = await import('../session-ownership.js');
    const workerId = `worker-${Date.now()}`;
    // The order the epic dispatcher and background agents use.
    stmts.createSession.run(workerId, agentId, 'Worker', 'claude-code', 'm', 0, 0, 1);
    stmts.setSessionDesktopRunner.run(MACHINE_ID, MACHINE_NAME, workerId);
    setSessionOwner(workerId, 'alice');
    stmts.addMessage.run(
      `w-${workerId}`,
      workerId,
      'system',
      `Finalize stopped on ${MACHINE_NAME}: commit first.`,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    const own = await request
      .get(`/api/sessions/${workerId}/messages`)
      .set(as('alice'))
      .expect(200);
    expect(JSON.stringify(own.body)).toContain(`Finalize stopped on ${MACHINE_NAME}`);
    const theirs = await request
      .get(`/api/sessions/${workerId}/messages`)
      .set(as('bob'))
      .expect(200);
    expect(JSON.stringify(theirs.body)).not.toContain(MACHINE_NAME);
  });

  it('withholds an epic machine right after a session is linked to the epic, with no manual refresh', async () => {
    const { viewerSerializer } = await import('../websocket.js');
    const session = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ name: 'Cloud session' })
      .expect(200);
    const sessionId = session.body.id as string;
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Linked desktop epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    // Bob reads the session first, so its (empty) machine scope is cached.
    await request.get(`/api/sessions/${sessionId}/messages`).set(as('bob')).expect(200);

    await request
      .put(`/api/sessions/${sessionId}/linked-epic`)
      .set(as('alice'))
      .send({ epicId: epic.body.id })
      .expect(200);
    const text = `Runs on ${MACHINE_NAME} (epic's target)`;
    stmts.addMessage.run(
      `l-${sessionId}`,
      sessionId,
      'assistant',
      text,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );

    const theirs = await request
      .get(`/api/sessions/${sessionId}/messages`)
      .set(as('bob'))
      .expect(200);
    expect(JSON.stringify(theirs.body)).not.toContain(MACHINE_NAME);
    const event = { type: 'message', message: { session_id: sessionId, content: text } };
    const send = viewerSerializer(event, JSON.stringify(event), () => false);
    expect(send({ userId: 'bob' })).not.toContain(MACHINE_NAME);
    expect(send({ userId: 'alice' })).toContain(MACHINE_NAME);
  });

  it('keeps withholding a machine a card brought into an epic after the card clears or leaves', async () => {
    const { recordEpicMachineWait, clearCardMachineWait } =
      await import('../epic-machine-dispatch.js');
    const { getDb } = await import('../db.js');
    const newEpic = async (name: string) =>
      (
        await request
          .post(`/api/projects/${projectId}/board/epics`)
          .set(as('alice'))
          .send({ name })
          .expect((res) => expect([200, 201]).toContain(res.status))
      ).body.id as string;
    const from = await newEpic('Desktop origin epic');
    const to = await newEpic('Cloud destination epic');
    const manager = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('alice'))
      .send({ name: 'Destination manager' })
      .expect(200);
    const managerId = manager.body.id as string;
    getDb()
      .prepare('UPDATE kanban_epics SET manager_session_id = ? WHERE id = ?')
      .run(managerId, to);
    const board = await request
      .get(`/api/projects/${projectId}/board`)
      .set(as('alice'))
      .expect(200);
    const card = await request
      .post(`/api/projects/${projectId}/board/cards`)
      .set(as('alice'))
      .send({ title: 'Mover', columnId: board.body.columns[0].id, epic_id: from })
      .expect((res) => expect([200, 201]).toContain(res.status));
    const cardId = card.body.id as string;
    recordEpicMachineWait(stmts, from, [cardId], `${MACHINE_NAME} is offline.`, {
      userId: 'alice',
      machineId: MACHINE_ID,
      machineName: MACHINE_NAME,
    });
    // Bob reads the manager first, caching its scope.
    await request.get(`/api/sessions/${managerId}/messages`).set(as('bob')).expect(200);

    stmts.updateKanbanCardEpic.run(to, cardId);
    stmts.addMessage.run(
      `mv-${managerId}`,
      managerId,
      'user',
      `Card Mover waits: ${MACHINE_NAME} is offline.`,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    const readAsBob = async () =>
      JSON.stringify(
        (await request.get(`/api/sessions/${managerId}/messages`).set(as('bob')).expect(200)).body,
      );
    expect(await readAsBob()).not.toContain(MACHINE_NAME);
    clearCardMachineWait(stmts, cardId);
    expect(await readAsBob()).not.toContain(MACHINE_NAME);
    stmts.updateKanbanCardEpic.run(from, cardId);
    expect(await readAsBob()).not.toContain(MACHINE_NAME);
    const own = await request
      .get(`/api/sessions/${managerId}/messages`)
      .set(as('alice'))
      .expect(200);
    expect(JSON.stringify(own.body)).toContain(MACHINE_NAME);
  });

  it("withholds another person's machine from replayed message events in one's own session", async () => {
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice replay epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    // Bob's own cloud session, linked to Alice's epic.
    const bobs = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('bob'))
      .send({ name: 'Bob linked session' })
      .expect(200);
    const sessionId = bobs.body.id as string;
    await request
      .put(`/api/sessions/${sessionId}/linked-epic`)
      .set(as('bob'))
      .send({ epicId: epic.body.id })
      .expect(200);
    const messageId = `replay-${sessionId}`;
    const text = `Workers run on ${MACHINE_NAME}.`;
    stmts.addMessage.run(
      messageId,
      sessionId,
      'assistant',
      text,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    stmts.addSessionEvent.run(
      'message',
      messageId,
      1,
      'assistant_text',
      JSON.stringify({ type: 'assistant_text', text: 'Workers run on Alice Sec', partial: true }),
    );
    stmts.addSessionEvent.run(
      'message',
      messageId,
      2,
      'assistant_text',
      JSON.stringify({ type: 'assistant_text', text, partial: false }),
    );

    const events = await request
      .get(`/api/messages/${messageId}/events`)
      .set(as('bob'))
      .expect(200);
    const body = JSON.stringify(events.body);
    expect(body).not.toMatch(/Alice Sec|MacBook/);
    expect(body).toContain("Workers run on another person's computer.");
  });

  it("withholds another person's machine from notifications about a session, live and in the inbox", async () => {
    const { insertNotification } = await import('../notifications-store.js');
    const { createUser, getUserById } = await import('../users-store.js');
    if (!getUserById('bob')) createUser({ id: 'bob', username: 'bob-privacy', passwordHash: 'x' });
    const { viewerSerializer } = await import('../websocket.js');
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice notify epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    // Bob's own session, linked to Alice's epic.
    const bobs = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('bob'))
      .send({ name: 'Bob notified session' })
      .expect(200);
    const sessionId = bobs.body.id as string;
    await request
      .put(`/api/sessions/${sessionId}/linked-epic`)
      .set(as('bob'))
      .send({ epicId: epic.body.id })
      .expect(200);
    const title = `Waiting for ${MACHINE_NAME}`;
    const body = `${MACHINE_NAME} is offline; your turn is queued.`;
    const { notification } = insertNotification({
      userId: 'bob',
      projectId,
      category: 'session',
      title,
      body,
      data: { sessionId },
    });

    // The inbox read.
    const inbox = await request.get('/api/notifications').set(as('bob')).expect(200);
    const text = JSON.stringify(inbox.body);
    expect(text).toContain(notification.id);
    expect(text).not.toContain(MACHINE_NAME);
    expect(text).toContain("Waiting for another person's computer");

    // The live event, as notification-fanout sends it.
    const event = {
      type: 'notification_created',
      ownerUserId: 'bob',
      inbox: true,
      notification,
      desktop: true,
      unreadCount: 1,
    };
    const send = viewerSerializer(event, JSON.stringify(event), () => false);
    const live = JSON.parse(send({ userId: 'bob' }));
    expect(JSON.stringify(live)).not.toContain(MACHINE_NAME);
    expect(live.notification.data).toEqual({ sessionId });
    expect(live.notification.title).toBe("Waiting for another person's computer");

    // The phone push, built per recipient by the fan-out.
    const { pushTextFor } = await import('../notification-fanout.js');
    const push = pushTextFor({ title, body, data: { sessionId } }, 'bob', false);
    expect(JSON.stringify(push)).not.toContain(MACHINE_NAME);
    expect(push.title).toBe("Waiting for another person's computer");
    expect(pushTextFor({ title, body, data: { sessionId } }, null, false).title).toBe(
      "Waiting for another person's computer",
    );
  });

  it("withholds another person's machine from a session row on every surface that carries it", async () => {
    const { viewerSerializer } = await import('../websocket.js');
    const epic = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(as('alice'))
      .send({ name: 'Alice row epic' })
      .expect((res) => expect([200, 201]).toContain(res.status));
    await request
      .put(`/api/projects/${projectId}/board/epics/${epic.body.id}/run-target`)
      .set(as('alice'))
      .send({ kind: 'desktop', machineId: MACHINE_ID })
      .expect(200);
    const bobs = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set(as('bob'))
      .send({ name: `Watch ${MACHINE_NAME}` })
      .expect(200);
    const sessionId = bobs.body.id as string;
    await request
      .put(`/api/sessions/${sessionId}/linked-epic`)
      .set(as('bob'))
      .send({ epicId: epic.body.id })
      .expect(200);

    const one = await request.get(`/api/sessions/${sessionId}`).set(as('bob')).expect(200);
    expect(one.body.name).toBe("Watch another person's computer");

    const list = await request.get(`/api/agents/${agentId}/sessions`).set(as('bob')).expect(200);
    const row = (list.body as Array<{ id: string; name: string }>).find((r) => r.id === sessionId);
    expect(row?.name).toBe("Watch another person's computer");

    const enriched = stmts.getSession.get(sessionId) as Record<string, unknown>;
    const event = { type: 'session-updated', session: enriched };
    const send = viewerSerializer(event, JSON.stringify(event), () => false);
    expect(JSON.parse(send({ userId: 'bob' })).session.name).toBe(
      "Watch another person's computer",
    );
    expect(send({ userId: 'bob' })).not.toContain(MACHINE_NAME);
    // The session's id and agent are untouched.
    expect(JSON.parse(send({ userId: 'bob' })).session.id).toBe(sessionId);
  });
});
