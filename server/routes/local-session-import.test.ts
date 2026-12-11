/**
 * The Hub end of Finalize on a desktop Local session: a member imports one
 * session as having run on their machine, the desktop-run hand-off runs
 * (mocked here: no runner, git or clone), and the session's cards are linked.
 * Failures leave nothing behind; retries never make a second session.
 */
import express, { type Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { Project, RouteDeps, SessionRow, Stmts } from '../types.js';

vi.mock('../desktop-runner/finalize-handoff.js', async (orig) => ({
  ...(await orig<typeof import('../desktop-runner/finalize-handoff.js')>()),
  desktopHandoffPushTarget: () => 'hub',
}));

import createLocalSessionImportRoutes, { localMoveState } from './local-session-import.js';
import { claimDesktopHandoff, releaseDesktopHandoff } from '../desktop-runner/session-runner.js';
import { getOrCreateBoard } from './board.js';
import {
  exportProjectBundle,
  localSessionBundleId,
  movedLocalSessionId,
  type TransferLine,
} from '../project-transfer.js';

let db: Database.Database;
let stmts: Stmts;
const projects: Project[] = [];

beforeAll(async () => {
  const mod = await import('../db.js');
  db = mod.getDb();
  stmts = mod.getStmts() as Stmts;
});

/** A Hub project with its board, as every Hub project has. */
function makeTarget(): Project {
  const project = makeProject();
  getOrCreateBoard(stmts, project.id);
  return project;
}

function makeProject(): Project {
  const id = `lsi-${uuidv4().slice(0, 8)}`;
  const project = {
    id,
    name: 'LSI',
    agents: [{ id: `${id}-dev`, name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  projects.push(project);
  return project;
}

/** A desktop project with one Local session and its transcript, as a bundle. */
function localSessionBundle(opts: { extraLine?: Record<string, unknown> } = {}): {
  localId: string;
  body: string;
} {
  const desktop = makeProject();
  const localId = uuidv4();
  db.prepare(
    `INSERT INTO sessions (id, agent_id, name, engine, model, owner_user_id, worktree_path, finalize_automation)
     VALUES (?, ?, 'Fix login', 'claude-code', 'opus', 'local-owner', '/tmp/wt-local', 'merge')`,
  ).run(localId, `${desktop.id}-dev`);
  db.prepare(
    "INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'user', 'make it work')",
  ).run(uuidv4(), localId);
  const lines: TransferLine[] = [
    ...exportProjectBundle({
      db,
      project: desktop,
      bundleId: localSessionBundleId(localId),
      onlySessionIds: [localId],
    }),
  ];
  const rendered = lines.map((l) => JSON.stringify(l));
  if (opts.extraLine) rendered.splice(1, 0, JSON.stringify(opts.extraLine));
  return { localId, body: `${rendered.join('\n')}\n` };
}

const handoff = vi.fn();
const startFinalize = vi.fn();

function app(
  target: Project,
  userId: string | null = 'alice',
  viaApiKey = false,
  runnerOnline = true,
): Express {
  const a = express();
  a.use((req, _res, next) => {
    Object.assign(req, { authUserId: userId, authViaApiKey: viaApiKey, authRole: 'User' });
    next();
  });
  const deps = {
    stmts,
    broadcast: () => {},
    findProject: (id: string) => projects.find((p) => p.id === id) ?? null,
    findAgent: () => null,
  } as unknown as RouteDeps;
  a.use(
    createLocalSessionImportRoutes(deps, {
      db: () => db,
      userExists: (id) => id === 'alice',
      findUserMachine: (_db, user, machineId) =>
        user === 'alice' && machineId === 'mac-1'
          ? { machineId: 'mac-1', machineName: 'Ryans-MBP' }
          : null,
      registry: {
        getRunner: () => (runnerOnline ? ({} as never) : null),
        supports: () => true,
      },
      handoff,
      handoffOptions: { startFinalize: startFinalize as never },
    }),
  );
  void target;
  return a;
}

function post(a: Express, target: Project, localId: string, body: string, query = '') {
  return request(a)
    .post(
      `/api/projects/${target.id}/sessions/import-local?localSessionId=${localId}&runnerMachineId=mac-1${query}`,
    )
    .set('content-type', 'application/x-ndjson')
    .send(body);
}

/** What the real hand-off does on success: the row becomes Hub-run. */
function flip(sessionId: string) {
  db.prepare(
    "UPDATE sessions SET runner_kind = NULL, runner_machine_id = NULL, runner_machine_name = NULL, worktree_path = '/hub/wt' WHERE id = ?",
  ).run(sessionId);
}

function sessionCount(id: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(id) as { n: number }).n;
}

function importRecord(projectId: string, bundleId: string) {
  return db
    .prepare('SELECT status FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?')
    .get(projectId, bundleId);
}

beforeEach(() => {
  handoff.mockReset();
  startFinalize.mockReset();
  startFinalize.mockResolvedValue({ ok: true, runId: 'run-1', status: 'queued' });
});

describe('POST /api/projects/:projectId/sessions/import-local', () => {
  it('imports the session for a member, hands it off at the asked level and links its cards', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    handoff.mockImplementation(async (_deps, args) => {
      expect(args.session.runner_machine_id).toBe('mac-1');
      expect(args.userId).toBe('alice');
      flip(args.session.id);
      return { moved: true };
    });
    const res0 = await post(app(target), target, localId, body, '&mode=full');
    expect(res0.status).toBe(200);
    expect(res0.body.sessionId).toBe(hubId);
    expect(res0.body.alreadyMoved).toBe(false);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(handoff.mock.calls[0][2].mode).toBe('full');

    const row = stmts.getSession.get(hubId) as SessionRow;
    expect(row.owner_user_id).toBe('alice');
    expect(row.agent_id).toBe(`${target.id}-dev`);
    expect(row.finalize_automation).toBe('merge');
    const messages = db.prepare('SELECT content FROM messages WHERE session_id = ?').all(hubId);
    expect(messages).toEqual(expect.arrayContaining([{ content: 'make it work' }]));
  });

  it('links listed cards after the move and reports the ones it cannot', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    handoff.mockImplementation(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true };
    });
    const { board, columns } = getOrCreateBoard(stmts, target.id);
    const boardId = board.id;
    const columnId = columns[0].id;
    const mine = uuidv4();
    const someoneElses = uuidv4();
    for (const [id, by] of [
      [mine, 'alice'],
      [someoneElses, 'bob'],
    ]) {
      db.prepare(
        "INSERT INTO kanban_cards (id, column_id, board_id, title, priority, position, created_by) VALUES (?, ?, ?, 'Follow-up', 'medium', 0, ?)",
      ).run(id, columnId, boardId, by);
    }
    const missing = uuidv4();

    const res = await post(
      app(target),
      target,
      localId,
      body,
      `&cardIds=${mine},${someoneElses},${missing}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.relinked).toEqual([mine]);
    expect(res.body.relinkFailed.map((f: { cardId: string }) => f.cardId)).toEqual([
      someoneElses,
      missing,
    ]);
    const card = stmts.getKanbanCard.get(mine) as { session_id: string };
    expect(card.session_id).toBe(hubId);
    // Failed relinks are listed in the session stream.
    const note = db
      .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
      .all(hubId) as Array<{ content: string }>;
    expect(note.some((n) => n.content.includes(someoneElses))).toBe(true);
  });

  it('answers a retry after the move with the same session and imports nothing twice', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    handoff.mockImplementation(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true };
    });
    expect((await post(app(target), target, localId, body)).status).toBe(200);
    const again = await post(app(target), target, localId, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ sessionId: hubId, alreadyMoved: true });
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(sessionCount(hubId)).toBe(1);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(hubId) as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });

  it('confirms a finished move on retry even when the machine is offline now', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    handoff.mockImplementation(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) };
    });
    expect((await post(app(target), target, localId, body)).status).toBe(200);
    const again = await post(app(target, 'alice', false, false), target, localId, body);
    expect(again.status).toBe(200);
    expect(again.body.alreadyMoved).toBe(true);
  });

  it('refuses a second request while the first is still streaming its bundle in', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    handoff.mockImplementation(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) };
    });
    const a = app(target);
    const url = `/api/projects/${target.id}/sessions/import-local?localSessionId=${localId}&runnerMachineId=mac-1`;
    // The first request sends its header and holds the rest of the bundle.
    const cut = body.indexOf('\n') + 1;
    const first = request(a).post(url).set('content-type', 'application/x-ndjson');
    first.write(body.slice(0, cut));
    await vi.waitFor(() => expect(sessionCount(hubId)).toBe(0));
    await new Promise((r) => setTimeout(r, 50));

    const second = await post(a, target, localId, body);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('handoff_in_progress');
    expect(handoff).not.toHaveBeenCalled();

    first.write(body.slice(cut));
    const done = await first;
    expect(done.status).toBe(200);
    expect(sessionCount(hubId)).toBe(1);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(hubId) as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });

  it('starts Finalize on retry for a moved session whose run never started, and only once', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    // The flip landed, then the Hub stopped before Finalize started.
    handoff.mockImplementation(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) };
    });
    expect((await post(app(target), target, localId, body)).status).toBe(200);
    expect(startFinalize).not.toHaveBeenCalled();

    const retry = await post(app(target), target, localId, body);
    expect(retry.body.alreadyMoved).toBe(true);
    expect(startFinalize).toHaveBeenCalledTimes(1);
    expect(startFinalize.mock.calls[0][1]).toMatchObject({
      allowPushedHead: true,
      triggeredByUserId: 'alice',
      mode: 'full',
    });
    expect(startFinalize.mock.calls[0][1].session.id).toBe(hubId);

    // With a run on record, another retry starts nothing.
    const latest = vi
      .spyOn(stmts.getLatestFinalizeRunForSession, 'get')
      .mockReturnValue({ id: 'run-1' } as never);
    try {
      await post(app(target), target, localId, body);
    } finally {
      latest.mockRestore();
    }
    expect(startFinalize).toHaveBeenCalledTimes(1);
  });

  it('re-imports a session whose import stopped partway instead of handing off a partial transcript', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    // First attempt: imported, then the hand-off never settled (row still desktop-run).
    handoff.mockResolvedValueOnce({ moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) });
    await post(app(target), target, localId, body);
    // Make it look like the Hub stopped mid-apply: an `applying` record and rows missing.
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(hubId);
    db.prepare(
      "UPDATE project_transfer_imports SET status = 'applying' WHERE project_id = ? AND bundle_id = ?",
    ).run(target.id, localSessionBundleId(localId));

    handoff.mockImplementationOnce(async (_deps, args) => {
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
            .get(args.session.id) as {
            n: number;
          }
        ).n,
      ).toBe(1);
      flip(args.session.id);
      return { moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) };
    });
    const res = await post(app(target), target, localId, body);
    expect(res.status).toBe(200);
    expect(res.body.alreadyMoved).toBe(false);
    expect(importRecord(target.id, localSessionBundleId(localId))).toEqual({ status: 'completed' });
    expect(
      (
        db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(hubId) as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });

  it('leaves nothing on the Hub when the hand-off fails, so a retry imports cleanly', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    handoff.mockResolvedValueOnce({ moved: false, message: 'Ryans-MBP did not push: rejected' });
    const failed = await post(app(target), target, localId, body);
    expect(failed.status).toBe(409);
    expect(failed.body).toEqual({
      error: 'handoff_failed',
      message: 'Ryans-MBP did not push: rejected',
    });
    expect(sessionCount(hubId)).toBe(0);
    expect(importRecord(target.id, localSessionBundleId(localId))).toBeUndefined();
    expect(stmts.getKanbanCardBySession.get(hubId)).toBeUndefined();

    handoff.mockImplementation(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true };
    });
    const retried = await post(app(target), target, localId, body);
    expect(retried.status).toBe(200);
    expect(sessionCount(hubId)).toBe(1);
  });

  it('hands off again, without importing, a session left by a move that stopped midway', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    // The import landed but the row never flipped (the Hub stopped mid hand-off).
    handoff.mockResolvedValueOnce({ moved: true });
    await post(app(target), target, localId, body);
    expect(stmts.getSession.get(hubId)).toMatchObject({ runner_machine_id: 'mac-1' });
    const messagesBefore = db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
      .get(hubId);

    handoff.mockImplementationOnce(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true };
    });
    const res = await post(app(target), target, localId, body);
    expect(res.status).toBe(200);
    expect(res.body.alreadyMoved).toBe(false);
    expect(handoff).toHaveBeenCalledTimes(2);
    expect(sessionCount(hubId)).toBe(1);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(hubId),
    ).toEqual(messagesBefore);
  });

  it('refuses a bundle carrying anything but the one session and writes nothing', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle({
      extraLine: { n: 99, type: 'wiki_page', row: { id: 'w1', slug: 'x', title: 'x' } },
    });
    const res = await post(app(target), target, localId, body);
    expect(res.status).toBe(400);
    expect(sessionCount(movedLocalSessionId(target.id, localId))).toBe(0);
    expect(handoff).not.toHaveBeenCalled();
  });

  it("says the Hub's message when the machine is not one of the caller's", async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const res = await request(app(target))
      .post(
        `/api/projects/${target.id}/sessions/import-local?localSessionId=${localId}&runnerMachineId=other`,
      )
      .set('content-type', 'application/x-ndjson')
      .send(body);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/Allow local sessions from this Hub in the desktop app/);
  });

  it('needs a signed-in person, not the global key', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const res = await post(app(target, null, true), target, localId, body);
    expect(res.status).toBe(401);
  });
});

describe('GET /api/projects/:projectId/sessions/import-local/:localSessionId', () => {
  const stateOf = async (target: Project, localId: string) =>
    (await request(app(target)).get(`/api/projects/${target.id}/sessions/import-local/${localId}`))
      .body.state;

  it('reports in_progress while a request holds the move, before any session row exists', async () => {
    const target = makeTarget();
    const localId = uuidv4();
    const hubId = movedLocalSessionId(target.id, localId);
    expect(await stateOf(target, localId)).toBe('none');
    expect(claimDesktopHandoff(hubId)).toBe(true);
    try {
      expect(sessionCount(hubId)).toBe(0);
      expect(await stateOf(target, localId)).toBe('in_progress');
    } finally {
      releaseDesktopHandoff(hubId);
    }
  });

  it('reports unsettled for a stopped import or desktop-run row, and moved after the flip', async () => {
    const target = makeTarget();
    const { localId, body } = localSessionBundle();
    const hubId = movedLocalSessionId(target.id, localId);
    handoff.mockResolvedValueOnce({ moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) });
    await post(app(target), target, localId, body);
    expect(await stateOf(target, localId)).toBe('unsettled');
    db.prepare('DELETE FROM sessions WHERE id = ?').run(hubId);
    // The import record alone still means the Hub has part of the move.
    expect(localMoveState(db, { stmts }, target.id, localId, 'alice').state).toBe('unsettled');
    db.prepare('DELETE FROM project_transfer_imports WHERE project_id = ?').run(target.id);
    expect(await stateOf(target, localId)).toBe('none');

    const again = localSessionBundle();
    handoff.mockImplementationOnce(async (_deps, args) => {
      flip(args.session.id);
      return { moved: true, branch: 'feat/x', headSha: 'a'.repeat(40) };
    });
    await post(app(target), target, again.localId, again.body);
    expect(await stateOf(target, again.localId)).toBe('moved');
  });
});
