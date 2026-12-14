import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { initDb, getDb, getStmts } from './db.js';
import { linkLocalProject } from './remote-project-link.js';
import {
  beginLocalProjectTurn,
  createLinkTransferBarrier,
  createRunnerSessionRow,
  isRunnerSessionRow,
  runnerSessionProjectId,
  getLinkTransfer,
  saveLinkTransfer,
  transferImportQuery,
  archivedSessionIds,
  ensureLinkTransferSchema,
  isArchivedSession,
  ARCHIVED_SESSION_SOFT_DELETE,
  type ArchivedSessionSoftDelete,
} from './project-link-transfer.js';
import { importProjectBundle } from './project-transfer.js';
import { createHubGatewayMiddleware } from './hub-gateway.js';
import createProjectGroupRoutes from './routes/project-groups.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import type { Project } from './types.js';

let project: Project;
let target: Project;
let dir: string;
let bridge: RemoteHubBridge;
let mode: string | undefined;
let sessionId: string;
let cardId: string;
let wikiId: string;
const saveProjects = vi.fn();
const uploads: string[] = [];
let upload: (body: string, url: string) => Promise<Response>;
let runnerMachine: { machineId: string; machineName: string } | null;
const db = getDb();
const hub = { id: 'hub', url: 'https://hub.test', status: 'ok' };
const input = () => ({ project, hubId: hub.id, remoteProjectId: target.id });
const link = () => linkLocalProject({ saveProjects }, input());

/** The Hub side, with the machine the route would have checked as the caller's. */
async function importOnHub(body: string, url: string) {
  async function* lines() {
    yield* body.trim().split('\n');
  }
  const query = new URL(url).searchParams;
  const machineId = query.get('runnerMachineId');
  const result = await importProjectBundle(
    {
      db,
      project: target,
      importingUserId: machineId ? 'hub-user' : null,
      userExists: () => false,
      runnerMachine: machineId
        ? { machineId, machineName: query.get('runnerMachineName') ?? '' }
        : null,
    },
    lines(),
  );
  return Response.json(result);
}

beforeEach(() => {
  mode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  dir = mkdtempSync(`${tmpdir()}/project-upload-`);
  const id = `local-${randomUUID()}`;
  project = {
    id,
    name: 'Local',
    cwd: dir,
    ahw: dir,
    workInPlace: true,
    agents: [{ id: `${id}-dev`, name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  target = {
    id: `remote-${randomUUID()}`,
    name: 'Hub',
    agents: [{ id: `${id}-hub-dev`, name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `${hub.url}/git/${target.id}.git`], { cwd: dir });
  bridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) =>
      op === 'list'
        ? [hub]
        : op === 'runnerMachine'
          ? runnerMachine
          : { key: 'test-key', hubId: hub.id }) as RemoteHubBridge['request'],
  });
  runnerMachine = null;
  uploads.length = 0;
  upload = importOnHub;
  saveProjects.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/projects'))
        return Response.json([{ id: target.id, name: target.name }]);
      if (url.endsWith('/git-host')) return Response.json({ enabled: true, repoExists: true });
      if (new URL(url).pathname.endsWith('/transfer/import')) {
        expect(project.remoteLink).toBeUndefined();
        let body = '';
        for await (const chunk of init.body as unknown as AsyncIterable<string>) body += chunk;
        uploads.push(body);
        return upload(body, url);
      }
      return new Response('', { status: 404 });
    }),
  );
  sessionId = randomUUID();
  cardId = randomUUID();
  wikiId = randomUUID();
  const board = randomUUID(),
    column = randomUUID(),
    epic = randomUUID();
  db.prepare(
    "INSERT INTO kanban_boards(id, project_id, name, card_prefix) VALUES (?, ?, 'Board', 'LT')",
  ).run(board, id);
  db.prepare(
    "INSERT INTO kanban_columns(id, board_id, name, position, color) VALUES (?, ?, 'To Do', 0, '#fff')",
  ).run(column, board);
  db.prepare(
    "INSERT INTO kanban_epics(id, board_id, name, description, state, color, position) VALUES (?, ?, 'Epic', '', 'not_started', '#fff', 0)",
  ).run(epic, board);
  db.prepare(
    "INSERT INTO kanban_cards(id, board_id, column_id, title, description, priority, position, epic_id) VALUES (?, ?, ?, 'Card', 'original', 'medium', 0, ?)",
  ).run(cardId, board, column, epic);
  db.prepare(
    "INSERT INTO wiki_pages(id, project_id, slug, title, content, category) VALUES (?, ?, 'page', 'Page', 'original', 'general')",
  ).run(wikiId, id);
  getStmts().createSession.run(
    sessionId,
    project.agents[0].id,
    'Session',
    'claude-code',
    'auto',
    0,
    0,
    1,
  );
  db.prepare(
    "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'original')",
  ).run(randomUUID(), sessionId);
});

afterEach(() => {
  setRemoteHubBridge(bridge);
  vi.unstubAllGlobals();
  if (mode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = mode;
  rmSync(dir, { recursive: true, force: true });
});

describe('durable local project upload', () => {
  it('retains admission through continuation gaps but cannot revive a finished interaction', async () => {
    const first = beginLocalProjectTurn(project.id)!;
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    const scheduled = first.retain()!;
    expect(scheduled).not.toBeNull();
    first();
    first(); // release is idempotent; it cannot release the scheduled turn.
    expect(first.retain()).toBeNull();
    expect(beginLocalProjectTurn(project.id)).toBeNull();
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    expect(uploads).toHaveLength(0);
    const running = scheduled.retain()!;
    scheduled();
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    running();
    expect(running.retain()).toBeNull();
    await link();
    expect(uploads).toHaveLength(1);
    expect(beginLocalProjectTurn(project.id)).toBeNull();
  });

  it('waits for admitted turns, freezes new turns, and uploads board, epics, wiki and history', async () => {
    const release = beginLocalProjectTurn(project.id)!;
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    expect(uploads).toHaveLength(0);
    expect(getLinkTransfer(project.id)?.phase).toBe('waiting');
    expect(beginLocalProjectTurn(project.id)).toBeNull();
    release();
    await link();
    expect(project.remoteLink).toMatchObject({
      gateway: true,
      archiveBundleId: getLinkTransfer(project.id)?.bundleId,
    });
    expect(project.cwd).toBe(dir);
    expect(project.id).toMatch(/^local-/);
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    for (const type of ['card', 'epic', 'wiki_page', 'session', 'message'])
      expect(uploads[0]).toContain(`"type":"${type}"`);
    expect(db.prepare('SELECT content FROM wiki_pages WHERE id = ?').get(wikiId)).toEqual({
      content: 'original',
    });
    expect(() =>
      db.prepare("UPDATE wiki_pages SET content = 'changed' WHERE id = ?").run(wikiId),
    ).toThrow(/read-only/);
    expect(() => db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(cardId)).toThrow(
      /read-only/,
    );
    expect(archivedSessionIds(project.id)).toEqual([sessionId]);
    expect(
      db.prepare('SELECT COUNT(*) n FROM wiki_pages WHERE project_id = ?').get(target.id),
    ).toEqual({ n: 1 });
  });

  it("uploads sessions as this computer's Local sessions and runs the next turn in a new runner row", async () => {
    runnerMachine = { machineId: 'mac-1', machineName: 'Studio Mac' };
    await link();
    const hubSession = db
      .prepare(
        'SELECT id, owner_user_id, runner_kind, runner_machine_id, runner_machine_name FROM sessions WHERE agent_id = ?',
      )
      .get(target.agents[0].id) as Record<string, string>;
    expect(hubSession).toMatchObject({
      owner_user_id: 'hub-user',
      runner_kind: 'desktop',
      runner_machine_id: 'mac-1',
      runner_machine_name: 'Studio Mac',
    });
    expect(
      db.prepare('SELECT content FROM messages WHERE session_id = ?').all(hubSession.id),
    ).toEqual([{ content: 'original' }]);

    // The Hub turn for that session arrives under its Hub id: a fresh runner
    // row takes it, and the archived pre-link row stays as it was.
    expect(hubSession.id).not.toBe(sessionId);
    // Hub and desktop share this test's database; the desktop has no Hub row.
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(hubSession.id);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(hubSession.id);
    createRunnerSessionRow(project.id, hubSession.id, () =>
      getStmts().createSession.run(
        hubSession.id,
        project.agents[0].id,
        'Session',
        'claude-code',
        'auto',
        0,
        0,
        1,
      ),
    );
    const turn = beginLocalProjectTurn(project.id, {
      sessionId: hubSession.id,
      hubRunnerTurn: true,
    });
    expect(turn).not.toBeNull();
    turn!();
    expect(beginLocalProjectTurn(project.id, { sessionId, hubRunnerTurn: true })).toBeNull();
    expect(() => db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(sessionId)).toThrow(
      /read-only/,
    );
  });

  it('keeps the upload retryable while the Hub cannot attribute the machine yet', async () => {
    runnerMachine = { machineId: 'mac-1', machineName: 'Studio Mac' };
    // The Hub route's answer while this machine's runner has never connected.
    upload = async () =>
      Response.json(
        {
          error:
            'This Hub does not know that machine as one of your desktop machines. Allow local sessions from this Hub in the desktop app, then retry.',
        },
        { status: 409 },
      );
    await expect(link()).rejects.toThrow(/Allow local sessions from this Hub/);
    expect(getLinkTransfer(project.id)?.phase).toBe('failed');
    expect(project.remoteLink).toBeUndefined();
    expect(
      db.prepare('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?').get(target.agents[0].id),
    ).toEqual({ n: 0 });

    // Once the runner is known, the retry imports the same snapshot as Local.
    upload = importOnHub;
    await link();
    expect(uploads[1]).toBe(uploads[0]);
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    expect(
      db
        .prepare('SELECT runner_kind, runner_machine_id FROM sessions WHERE agent_id = ?')
        .get(target.agents[0].id),
    ).toEqual({ runner_kind: 'desktop', runner_machine_id: 'mac-1' });
  });

  it('uploads sessions without a machine when the desktop app cannot name one', async () => {
    await link();
    expect(
      db
        .prepare('SELECT runner_kind, runner_machine_id FROM sessions WHERE agent_id = ?')
        .get(target.agents[0].id),
    ).toEqual({ runner_kind: null, runner_machine_id: null });
  });

  it('waits for a running local task before snapshotting its final data', async () => {
    const message = db.prepare('SELECT id FROM messages WHERE session_id = ?').get(sessionId) as {
      id: string;
    };
    getStmts().insertActiveTask.run(
      sessionId,
      message.id,
      project.agents[0].id,
      null,
      'test',
      'claude-code',
      'auto',
    );
    await expect(link()).rejects.toMatchObject({
      code: 'sessions_running',
      details: { busySessionIds: [sessionId] },
    });
    expect(uploads).toHaveLength(0);
    // The existing turn can still finish before the snapshot is frozen.
    db.prepare("UPDATE messages SET content = 'final reply' WHERE id = ?").run(message.id);
    getStmts().deleteActiveTask.run(sessionId);
    await link();
    expect(uploads[0]).toContain('final reply');
  });

  it('keeps local data unlinked and unchanged after a failed upload, and refuses a new target', async () => {
    upload = async () => {
      throw new Error('Network lost');
    };
    await expect(link()).rejects.toThrow('Network lost');
    expect(project.remoteLink).toBeUndefined();
    expect(saveProjects).not.toHaveBeenCalled();
    expect(getLinkTransfer(project.id)?.phase).toBe('failed');
    expect(db.prepare('SELECT description FROM kanban_cards WHERE id = ?').get(cardId)).toEqual({
      description: 'original',
    });
    expect(() =>
      db.prepare("UPDATE sessions SET name = 'changed' WHERE id = ?").run(sessionId),
    ).toThrow(/read-only/);
    await expect(
      linkLocalProject({ saveProjects }, { ...input(), remoteProjectId: 'another' }),
    ).rejects.toMatchObject({ code: 'transfer_target_locked' });
    upload = importOnHub;
    await link();
    expect(uploads[1]).toBe(uploads[0]);
  });

  it('replays the same snapshot after remote commit loses its response without duplicating data', async () => {
    upload = async (body, url) => {
      await importOnHub(body, url);
      throw new Error('Response lost');
    };
    await expect(link()).rejects.toThrow('Response lost');
    const savedId = getLinkTransfer(project.id)?.bundleId;
    // A new connection sees both the durable identity and the database write barrier.
    const restarted = new Database(db.name);
    expect(getLinkTransfer(project.id, restarted)?.bundleId).toBe(savedId);
    expect(() =>
      restarted.prepare("UPDATE wiki_pages SET content = 'race' WHERE id = ?").run(wikiId),
    ).toThrow(/read-only/);
    restarted.close();
    project = JSON.parse(JSON.stringify(project));
    upload = importOnHub;
    await link();
    expect(uploads[1]).toBe(uploads[0]);
    expect(
      db.prepare('SELECT COUNT(*) n FROM wiki_pages WHERE project_id = ?').get(target.id),
    ).toEqual({ n: 1 });
    expect(
      db.prepare('SELECT COUNT(*) n FROM sessions WHERE agent_id = ?').get(target.agents[0].id),
    ).toEqual({ n: 1 });
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
  });

  it('accepts an idempotent response before the Hub consumes the retried request body', async () => {
    upload = async (body, url) => {
      await importOnHub(body, url);
      throw new Error('Response lost');
    };
    await expect(link()).rejects.toThrow('Response lost');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          bundleId: getLinkTransfer(project.id)?.bundleId,
          status: 'already_imported',
        }),
      ),
    );
    await link();
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
  });

  it('recovers after confirmed import but before saving project ownership', async () => {
    saveProjects.mockImplementationOnce(() => {
      throw new Error('Disk write failed');
    });
    await expect(link()).rejects.toThrow('Disk write failed');
    expect(project.remoteLink).toBeUndefined();
    expect(getLinkTransfer(project.id)?.phase).toBe('imported');
    await link();
    expect(uploads).toHaveLength(1);
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
  });

  it('does not archive a partial import and serializes concurrent attempts', async () => {
    let finish!: (response: Response) => void;
    upload = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = link();
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    await expect(link()).rejects.toMatchObject({ code: 'link_in_progress' });
    const failed = expect(pending).rejects.toThrow(/not confirmed/);
    finish(
      Response.json(
        { bundleId: getLinkTransfer(project.id)?.bundleId, status: 'in_progress' },
        { status: 202 },
      ),
    );
    await failed;
    expect(project.remoteLink).toBeUndefined();
    expect(getLinkTransfer(project.id)?.phase).toBe('failed');
  });

  it('can restart the server database with an archived project', async () => {
    await link();
    const restartDir = mkdtempSync(`${tmpdir()}/link-restart-`);
    const originalDir = process.env.AGENT_HUB_DATA_DIR!;
    try {
      await db.backup(`${restartDir}/agent-hub.db`);
      initDb(restartDir);
      expect(getLinkTransfer(project.id)?.phase).toBe('archived');
      expect(() => getDb().prepare('DELETE FROM wiki_pages WHERE id = ?').run(wikiId)).toThrow(
        /read-only/,
      );
    } finally {
      initDb(originalDir);
      rmSync(restartDir, { recursive: true, force: true });
    }
  });

  it('blocks local REST edits while waiting, but permits stopping an existing session', async () => {
    const release = beginLocalProjectTurn(project.id)!;
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    const app = express();
    app.use(express.json());
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.use((_req, res) => res.json({ ok: true }));
    expect(
      (await request(app).put(`/api/projects/${project.id}`).send({ name: 'race' })).status,
    ).toBe(409);
    expect((await request(app).post(`/api/sessions/${sessionId}/stop`)).status).toBe(200);
    const shells = `/api/sessions/${sessionId}/background-shells`;
    expect((await request(app).post(`${shells}/shell-1/stop`)).status).toBe(200);
    expect((await request(app).post(`${shells}/watch/cancel`)).status).toBe(200);
    expect((await request(app).post(shells).send({ command: 'new work' })).status).toBe(409);
    expect(
      (await request(app).post(`${shells}/shell-1/input`).send({ input: 'more work' })).status,
    ).toBe(409);
    expect((await request(app).post(`/api/agents/${project.agents[0].id}/sessions`)).status).toBe(
      409,
    );
    release();
    await link();
    expect((await request(app).post(`${shells}/shell-1/stop`)).status).toBe(409);
    expect((await request(app).post(`${shells}/watch/cancel`)).status).toBe(409);
  });

  it("lets a runner row's own writes through the barrier while the archive stays locked", async () => {
    await link();
    const runnerId = randomUUID();
    createRunnerSessionRow(project.id, runnerId, () =>
      getStmts().createSession.run(
        runnerId,
        project.agents[0].id,
        'Session',
        'claude-code',
        'auto',
        0,
        0,
        1,
      ),
    );
    expect(isRunnerSessionRow(runnerId)).toBe(true);
    expect(isRunnerSessionRow(randomUUID())).toBe(false);
    // The gateway routes a runner row to this project's Hub.
    expect(runnerSessionProjectId(runnerId)).toBe(project.id);
    expect(runnerSessionProjectId(randomUUID())).toBeNull();
    const app = express();
    app.use(express.json());
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.use((_req, res) => res.json({ ok: true }));
    const post = (id: string, tail: string) =>
      request(app).post(`/api/sessions/${id}/${tail}`).send({ command: 'npm test' });

    for (const phase of ['archived', 'failed', 'uploading'] as const) {
      saveLinkTransfer(project.id, { ...getLinkTransfer(project.id)!, phase });
      expect((await post(runnerId, 'background-shells')).status).toBe(200);
      expect((await post(runnerId, 'pollers')).status).toBe(200);
      expect((await post(sessionId, 'background-shells')).status).toBe(409);
    }
    saveLinkTransfer(project.id, { ...getLinkTransfer(project.id)!, phase: 'restoring' });
    expect((await post(runnerId, 'background-shells')).status).toBe(409);
  });

  it("lets the caller set an archived linked project's group label", async () => {
    await link();
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    const app = express();
    app.use(express.json());
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.use((req, _res, next) => {
      (req as unknown as { authLocalOrgBypass: boolean }).authLocalOrgBypass = true;
      next();
    });
    app.use(
      createProjectGroupRoutes({
        getProjects: () => [project],
        findProject: (id) => (id === project.id ? project : null),
      }),
    );
    const res = await request(app)
      .put('/api/me/project-groups')
      .send({ projectId: project.id, label: 'Work' });
    expect(res.status).toBe(200);
    expect(res.body.projects[project.id]).toBe('Work');
    expect((await request(app).put(`/api/projects/${project.id}`).send({ name: 'x' })).status).toBe(
      409,
    );
  });

  it('lets the folder sync of an archived linked project through the gateway and barrier', async () => {
    await link();
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    const barrier = createLinkTransferBarrier({
      findProject: (id) => (id === project.id ? project : null),
      findAgent: (id) => (id === project.agents[0].id ? { project } : null),
    });
    const handled = vi.fn((_req: express.Request, res: express.Response) => res.json({ ok: true }));
    const app = express();
    app.use(express.json());
    app.use(
      createHubGatewayMiddleware({
        findProject: (id) => (id === project.id ? project : null),
        getProjects: () => [project],
        hasLocalSession: () => false,
        hasLocalMessage: () => false,
      }),
    );
    app.use(barrier);
    app.use(handled);
    const sync = `/api/projects/${project.id}/default-branch-sync`;
    expect((await request(app).post(sync)).status).toBe(200);
    expect((await request(app).get(sync)).status).toBe(200);
    expect(
      (await request(app).patch(`/api/projects/${project.id}`).send({ syncDefaultBranch: true }))
        .status,
    ).toBe(200);
    expect(handled).toHaveBeenCalledTimes(3);

    const barrierOnly = express();
    barrierOnly.use(express.json());
    barrierOnly.use(barrier);
    barrierOnly.use((_req, res) => res.json({ ok: true }));
    expect((await request(barrierOnly).post(`/api/projects/${project.id}/other`)).status).toBe(409);
  });
});

describe('archive protection by enumeration', () => {
  const newSession = (id = randomUUID()) => {
    getStmts().createSession.run(id, project.agents[0].id, 'New', 'claude-code', 'auto', 0, 0, 1);
    return id;
  };
  const barrierApp = () => {
    const app = express();
    app.use(express.json());
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.use((_req, res) => res.json({ ok: true }));
    return app;
  };

  it('refuses writes to archived sessions, messages, session agents and events', async () => {
    const messageId = (
      db.prepare('SELECT id FROM messages WHERE session_id = ?').get(sessionId) as { id: string }
    ).id;
    db.prepare(
      "INSERT INTO session_events(parent_kind, parent_id, seq, event_type, payload) VALUES ('message', ?, 0, 'text', '{}')",
    ).run(messageId);
    await link();
    expect(isArchivedSession(sessionId)).toBe(true);
    for (const sql of [
      "UPDATE sessions SET name = 'x' WHERE id = ?",
      'DELETE FROM sessions WHERE id = ?',
      "INSERT INTO messages(id, session_id, role, content) VALUES (lower(hex(randomblob(8))), ?, 'user', 'x')",
      "UPDATE messages SET content = 'x' WHERE session_id = ?",
      "INSERT INTO session_agents(session_id, agent_id) VALUES (?, 'other')",
    ])
      expect(() => db.prepare(sql).run(sessionId)).toThrow(/read-only/);
    expect(() =>
      db
        .prepare(
          "INSERT INTO session_events(parent_kind, parent_id, seq, event_type, payload) VALUES ('message', ?, 1, 'text', '{}')",
        )
        .run(messageId),
    ).toThrow(/read-only/);
    expect(() =>
      db
        .prepare("DELETE FROM session_events WHERE parent_kind = 'message' AND parent_id = ?")
        .run(messageId),
    ).toThrow(/read-only/);
  });

  it('runs a new local session on a local agent of the linked project', async () => {
    await link();
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    const local = newSession();
    expect(isArchivedSession(local)).toBe(false);
    const turn = beginLocalProjectTurn(project.id, { sessionId: local, hubRunnerTurn: false });
    expect(turn).not.toBeNull();
    expect(turn!.retain()).not.toBeNull();
    turn!();
    const message = randomUUID();
    db.prepare(
      "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'hi')",
    ).run(message, local);
    db.prepare(
      "INSERT INTO session_events(parent_kind, parent_id, seq, event_type, payload) VALUES ('message', ?, 0, 'text', '{}')",
    ).run(message);
    db.prepare("INSERT INTO session_agents(session_id, agent_id) VALUES (?, 'other')").run(local);
    db.prepare("UPDATE sessions SET name = 'renamed' WHERE id = ?").run(local);
    db.prepare('DELETE FROM session_events WHERE parent_id = ?').run(message);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(local);
    expect(getStmts().getSession.get(local)).toBeUndefined();
    // The archive still takes no local turn.
    expect(beginLocalProjectTurn(project.id, { sessionId, hubRunnerTurn: false })).toBeNull();
  });

  it('keeps runner rows insertable and routable', async () => {
    await link();
    const runnerId = randomUUID();
    createRunnerSessionRow(project.id, runnerId, () => newSession(runnerId));
    db.prepare(
      "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'x')",
    ).run(randomUUID(), runnerId);
    expect(isRunnerSessionRow(runnerId)).toBe(true);
    expect(isArchivedSession(runnerId)).toBe(false);
    // A runner row is not a local session: a local chat without the Hub's prompt is refused.
    expect(
      beginLocalProjectTurn(project.id, { sessionId: runnerId, hubRunnerTurn: false }),
    ).toBeNull();
  });

  it('lets an archived project create and write local sessions through the barrier only', async () => {
    const app = barrierApp();
    const agentSessions = `/api/agents/${project.agents[0].id}/sessions`;
    const release = beginLocalProjectTurn(project.id)!;
    await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
    // Waiting is unchanged: no new sessions.
    expect((await request(app).post(agentSessions)).status).toBe(409);
    release();
    await link();
    expect((await request(app).post(agentSessions).send({ name: 'x' })).status).toBe(200);
    expect(
      (await request(app).post(`/api/agents/${project.agents[0].id}/session-folders`)).status,
    ).toBe(200);
    const local = newSession();
    expect((await request(app).put(`/api/sessions/${local}/settings`).send({})).status).toBe(200);
    expect((await request(app).post(`/api/sessions/${local}/background-shells`)).status).toBe(200);
    expect((await request(app).delete(`/api/sessions/${local}`)).status).toBe(200);
    const localMessage = randomUUID();
    db.prepare(
      "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'x')",
    ).run(localMessage, local);
    expect((await request(app).patch(`/api/messages/${localMessage}`).send({})).status).toBe(200);
    // A Session forward card starts a new local session the same way.
    const dispatch = `/api/projects/${project.id}/sessions/dispatch`;
    expect((await request(app).post(dispatch).send({ prompt: 'x' })).status).toBe(200);
    // The archive, the board, the wiki, settings and agent edits stay refused.
    const archivedMessage = (
      db.prepare('SELECT id FROM messages WHERE session_id = ?').get(sessionId) as { id: string }
    ).id;
    expect((await request(app).put(`/api/sessions/${sessionId}/settings`).send({})).status).toBe(
      409,
    );
    expect((await request(app).patch(`/api/messages/${archivedMessage}`).send({})).status).toBe(
      409,
    );
    expect((await request(app).delete(agentSessions)).status).toBe(409);
    expect((await request(app).patch(`/api/agents/${project.agents[0].id}`).send({})).status).toBe(
      409,
    );
    expect((await request(app).post(`/api/projects/${project.id}/board/cards`)).status).toBe(409);
    expect((await request(app).post(`/api/projects/${project.id}/wiki`)).status).toBe(409);
    expect((await request(app).post(`/api/projects/${project.id}/sessions`)).status).toBe(409);
    expect((await request(app).put(dispatch).send({})).status).toBe(409);
    expect((await request(app).put(`/api/projects/${project.id}`).send({ name: 'x' })).status).toBe(
      409,
    );
    // Uploading is unchanged too.
    saveLinkTransfer(project.id, { ...getLinkTransfer(project.id)!, phase: 'uploading' });
    expect((await request(app).post(agentSessions)).status).toBe(409);
    expect((await request(app).post(dispatch).send({ prompt: 'x' })).status).toBe(409);
    expect((await request(app).put(`/api/sessions/${local}/settings`).send({})).status).toBe(409);
  });

  /**
   * The barrier plus a stand-in for the session archive route: awaits
   * `teardown` like the real route's runtime teardown, then soft deletes
   * through the barrier's archive wrapper.
   */
  const archiveRouteApp = (teardown: () => Promise<void>) => {
    const app = express();
    app.use(express.json());
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.delete('/api/sessions/:id', async (req, res) => {
      try {
        await teardown();
      } catch {
        return res.status(500).json({ error: 'teardown failed' });
      }
      const softDelete = () => getStmts().softDeleteSession.run(req.params.id);
      const release = res.locals[ARCHIVED_SESSION_SOFT_DELETE] as
        | ArchivedSessionSoftDelete
        | undefined;
      if (release) release(softDelete);
      else softDelete();
      res.json({ ok: true, archived: true });
    });
    app.use((_req, res) => res.json({ ok: true }));
    return app;
  };
  const deferred = () => {
    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const deletedAt = (id: string) =>
    (getStmts().getSession.get(id) as { deleted_at: string | null }).deleted_at;

  it('lets an archived session be archived, releasing only that row from the archive', async () => {
    await link();
    const other = randomUUID();
    db.prepare(
      'INSERT INTO project_link_archived_sessions(session_id, project_id) VALUES (?, ?)',
    ).run(other, project.id);
    const app = archiveRouteApp(async () => {});

    const refused = await request(app).put(`/api/sessions/${sessionId}/settings`).send({});
    expect(refused.status).toBe(409);
    expect(refused.body.error).not.toMatch(/Resume linking/);

    expect((await request(app).delete(`/api/sessions/${sessionId}`)).status).toBe(200);
    expect(isArchivedSession(sessionId)).toBe(false);
    expect(deletedAt(sessionId)).toBeTruthy();
    // The rest of the archive stays read-only.
    expect(isArchivedSession(other)).toBe(true);
    expect((await request(app).put(`/api/projects/${project.id}`).send({ name: 'x' })).status).toBe(
      409,
    );
  });

  it('keeps the session protected while teardown runs and after it fails', async () => {
    await link();
    const teardown = deferred();
    let started!: () => void;
    const teardownStarted = new Promise<void>((r) => (started = r));
    const app = archiveRouteApp(() => {
      started();
      return teardown.promise;
    });
    const archiving = request(app)
      .delete(`/api/sessions/${sessionId}`)
      .then((r) => r);
    await teardownStarted;
    // Mid-teardown the session is still archive: the barrier and the triggers refuse writes.
    expect(isArchivedSession(sessionId)).toBe(true);
    expect((await request(app).put(`/api/sessions/${sessionId}/settings`).send({})).status).toBe(
      409,
    );
    expect(() => db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(sessionId)).toThrow(
      /read-only/,
    );
    expect(beginLocalProjectTurn(project.id, { sessionId, hubRunnerTurn: false })).toBeNull();
    teardown.reject(new Error('boom'));
    expect((await archiving).status).toBe(500);
    expect(isArchivedSession(sessionId)).toBe(true);
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('keeps the session in the archive when the client disconnects and teardown then fails', async () => {
    await link();
    const teardown = deferred();
    let started!: () => void;
    const teardownStarted = new Promise<void>((r) => (started = r));
    const server = archiveRouteApp(() => {
      started();
      return teardown.promise;
    }).listen(0);
    try {
      const port = (server.address() as import('node:net').AddressInfo).port;
      // The suite stubs fetch, so the request goes through node:http directly.
      const closed = new Promise<void>((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          method: 'DELETE',
          path: `/api/sessions/${sessionId}`,
        });
        req.on('error', () => resolve());
        req.on('close', () => resolve());
        req.end();
        void teardownStarted.then(() => req.destroy());
      });
      await teardownStarted;
      await closed;
      teardown.reject(new Error('boom'));
      await new Promise((r) => setImmediate(r));
      expect(isArchivedSession(sessionId)).toBe(true);
      expect(deletedAt(sessionId)).toBeNull();
      expect(() =>
        db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(sessionId),
      ).toThrow(/read-only/);
    } finally {
      server.close();
    }
  });

  it('releases nothing when the soft delete itself fails', async () => {
    await link();
    const app = express();
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.delete('/api/sessions/:id', (_req, res) => {
      const release = res.locals[ARCHIVED_SESSION_SOFT_DELETE] as ArchivedSessionSoftDelete;
      try {
        release(() => {
          throw new Error('disk full');
        });
      } catch {
        return res.status(500).end();
      }
      res.json({ ok: true });
    });
    expect((await request(app).delete(`/api/sessions/${sessionId}`)).status).toBe(500);
    expect(isArchivedSession(sessionId)).toBe(true);
  });

  it('keeps archived sessions undeletable while the project is still uploading', async () => {
    await link();
    saveLinkTransfer(project.id, { ...getLinkTransfer(project.id)!, phase: 'uploading' });
    const app = express();
    app.use(
      createLinkTransferBarrier({
        findProject: (id) => (id === project.id ? project : null),
        findAgent: (id) => (id === project.agents[0].id ? { project } : null),
      }),
    );
    app.use((_req, res) => res.json({ ok: true }));
    const res = await request(app).delete(`/api/sessions/${sessionId}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Resume linking/);
    expect(isArchivedSession(sessionId)).toBe(true);
  });

  it('enumerates an archive linked by an older build once at startup', async () => {
    await link();
    // As left by a build that protected the archive by agent.
    db.prepare('DELETE FROM project_link_archived_sessions WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM project_link_archive_enumerated WHERE project_id = ?').run(project.id);
    const runnerId = randomUUID();
    createRunnerSessionRow(project.id, runnerId, () => newSession(runnerId));
    const first = new Database(db.name);
    ensureLinkTransferSchema(first);
    expect(archivedSessionIds(project.id, first)).toEqual([sessionId]);
    first.close();
    expect(() => db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(sessionId)).toThrow(
      /read-only/,
    );
    // Sessions created afterwards are local, also across the next start.
    const local = newSession();
    const second = new Database(db.name);
    ensureLinkTransferSchema(second);
    expect(archivedSessionIds(project.id, second)).toEqual([sessionId]);
    second.close();
    db.prepare("UPDATE sessions SET name = 'local' WHERE id = ?").run(local);
  });
});

describe('transfer import query', () => {
  it('names the machine only when there is one', () => {
    expect(transferImportQuery(null)).toBe('');
    expect(transferImportQuery({ machineId: 'mac-1', machineName: 'Studio Mac' })).toBe(
      '?runnerMachineId=mac-1&runnerMachineName=Studio+Mac',
    );
    expect(transferImportQuery({ machineId: 'mac-1', machineName: '' })).toBe(
      '?runnerMachineId=mac-1',
    );
  });
});
