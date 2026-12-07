import express, { type Express } from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { KanbanEpicRow, Project, Stmts } from '../types.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from '../desktop-runner/registry.js';
import createEpicRunTargetRoutes from './epic-run-target.js';

let stmts: Stmts;
let getDb: () => import('better-sqlite3').Database;
const registry = new DesktopRunnerRegistry();
let reg: RunnerRegistration | null = null;
const projects: Project[] = [];

beforeAll(async () => {
  const db = await import('../db.js');
  stmts = db.getStmts();
  getDb = db.getDb;
});
afterEach(() => {
  reg?.unregister();
  reg = null;
});

function setup(startedBy: string | null) {
  const projectId = `rt-${uuidv4().slice(0, 8)}`;
  projects.push({ id: projectId, name: 'RT', agents: [] } as unknown as Project);
  const boardId = uuidv4();
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'RT');
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, boardId, 'Epic', '', '#888888', 0, null);
  if (startedBy) stmts.setEpicAutonomousEnabledBy.run(startedBy, epicId);
  reg = registry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: projectId, folderName: 'repo' }],
    },
    { send: () => true, close: () => {} },
  );
  return { projectId, epicId };
}

function app(userId: string | null, onTargetChanged = vi.fn()): Express {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { authUserId: string | null }).authUserId = userId;
    next();
  });
  a.use(
    createEpicRunTargetRoutes({
      stmts,
      findProject: (id: string) => projects.find((p) => p.id === id) ?? null,
      broadcast: () => {},
      registry,
      onTargetChanged,
    }),
  );
  return a;
}

const url = (p: { projectId: string; epicId: string }) =>
  `/api/projects/${p.projectId}/board/epics/${p.epicId}/run-target`;

describe('epic run target routes', () => {
  it('reads This computer and refuses a change on a project with no Hub', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    try {
      const p = setup('alice');
      const got = await request(app('alice')).get(url(p)).expect(200);
      expect(got.body).toEqual({
        target: { kind: 'local' },
        wait: null,
        machines: [],
        canSetMachine: false,
      });
      await request(app('alice'))
        .put(url(p))
        .send({ kind: 'desktop', machineId: 'mac-1' })
        .expect(409);
      expect((stmts.getKanbanEpic.get(p.epicId) as KanbanEpicRow).run_target_machine_id).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists the caller's machines and sets one when the caller started the epic", async () => {
    const p = setup('alice');
    const onChange = vi.fn();
    const got = await request(app('alice')).get(url(p)).expect(200);
    expect(got.body).toMatchObject({
      target: { kind: 'cloud' },
      canSetMachine: true,
      machines: [{ machineId: 'mac-1', machineName: 'Alice Mac', online: true, linked: true }],
    });
    const set = await request(app('alice', onChange))
      .put(url(p))
      .send({ kind: 'desktop', machineId: 'mac-1' })
      .expect(200);
    expect(set.body.target).toEqual({
      kind: 'desktop',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      userId: 'alice',
    });
    expect(onChange).toHaveBeenCalledWith(p.projectId);
    const row = stmts.getKanbanEpic.get(p.epicId) as KanbanEpicRow;
    expect(row.run_target_user_id).toBe('alice');
  });

  it('refuses a machine target from someone other than the starter', async () => {
    const p = setup('bob');
    const res = await request(app('alice'))
      .put(url(p))
      .send({ kind: 'desktop', machineId: 'mac-1' })
      .expect(403);
    expect(res.body.error).toMatch(/Only the person who started this epic/);
    expect((await request(app('alice')).get(url(p))).body.canSetMachine).toBe(false);
  });

  it("refuses another user's machine and the global key", async () => {
    const p = setup(null);
    await request(app('bob')).put(url(p)).send({ kind: 'desktop', machineId: 'mac-1' }).expect(400);
    await request(app(null)).put(url(p)).send({ kind: 'desktop', machineId: 'mac-1' }).expect(403);
  });

  it('lets anyone set the cloud and clears waiting cards', async () => {
    const p = setup('alice');
    stmts.setEpicRunTarget.run('mac-1', 'Alice Mac', 'alice', p.epicId);
    getDb()
      .prepare('UPDATE kanban_epics SET run_target_wait = ? WHERE id = ?')
      .run('Waiting for Alice Mac', p.epicId);
    const res = await request(app('bob')).put(url(p)).send({ kind: 'cloud' }).expect(200);
    expect(res.body).toMatchObject({ target: { kind: 'cloud' }, wait: null });
  });
});
