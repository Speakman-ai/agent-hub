/**
 * Finalize on a Local session of a linked project, desktop side: the checks
 * before the move, the one request to the Hub (mocked: no git, no network),
 * and what happens to the Local session after a success or any failure.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { Project, SessionRow, Stmts } from '../types.js';
import { HubGatewayError, localAgentId } from '../hub-gateway.js';
import { movedLocalSessionId } from '../project-transfer.js';
import { handoffAliasFor } from './handoff-aliases.js';
import { beginLocalProjectTurn } from '../project-link-transfer.js';
import {
  LOCAL_MOVE_IN_FLIGHT_MESSAGE,
  LOCAL_MOVE_UNCONFIRMED_MESSAGE,
  commitAllMessage,
  localSessionMovePending,
  localSessionMoveRefusal,
  moveLocalSessionToHub,
  type LocalHandoffDeps,
} from './local-session-handoff.js';

const HUB = 'http://127.0.0.1:9';
let db: Database.Database;
let stmts: Stmts;
let prevMode: string | undefined;
let tmp: string;

beforeAll(async () => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  const mod = await import('../db.js');
  db = mod.getDb();
  stmts = mod.getStmts() as Stmts;
  tmp = mkdtempSync(join(tmpdir(), 'local-handoff-'));
});

afterAll(() => {
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
  rmSync(tmp, { recursive: true, force: true });
});

function linkedProject(gateway = true): Project {
  const id = `lh-${uuidv4().slice(0, 8)}`;
  return {
    id,
    name: 'Linked',
    cwd: tmp,
    agents: [{ id: `${id}-dev`, name: 'Dev', role: 'dev', local: true }],
    remoteLink: {
      hubId: 'hub-1',
      hubUrl: HUB,
      projectId: 'remote-proj',
      projectName: 'Remote',
      gitRemoteName: 'origin',
      linkedAt: '2026-12-01',
      gateway,
    },
  } as unknown as Project;
}

function seedSession(project: Project): SessionRow {
  const id = uuidv4();
  const folder = mkdtempSync(join(tmp, 'wt-'));
  db.prepare(
    `INSERT INTO sessions (id, agent_id, name, engine, model, worktree_path, finalize_automation)
     VALUES (?, ?, 'Fix login', 'claude-code', 'opus', ?, 'merge')`,
  ).run(id, project.agents[0]!.id, folder);
  db.prepare(
    "INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'user', 'make it work')",
  ).run(uuidv4(), id);
  return stmts.getSession.get(id) as SessionRow;
}

const ready = { kind: 'ready' as const, branch: 'feat/login', headSha: 'a'.repeat(40) };

type ImportReply = (hubId: string, localId: string) => Promise<Response> | Response;

function harness(
  project: Project,
  overrides: Partial<LocalHandoffDeps> & {
    hubAnswer?: { status: number; body: unknown };
    onImport?: ImportReply;
    /** The Hub's status of the move (GET .../import-local/<id>); default `none`. */
    hubMoveState?: string;
  } = {},
) {
  const events: Array<Record<string, unknown>> = [];
  const git = vi.fn(async (_dir: string, args: string[]) =>
    args[0] === 'symbolic-ref' ? 'origin/main' : '',
  );
  const { hubAnswer, onImport, hubMoveState, ...rest } = overrides;
  const moved: ImportReply = (hubId) =>
    new Response(
      JSON.stringify({
        sessionId: hubId,
        agentId: 'remote-dev',
        alreadyMoved: false,
        branch: ready.branch,
        headSha: ready.headSha,
        relinked: ['card-1'],
        relinkFailed: [],
      }),
      { status: 200 },
    );
  const hubFetch = vi.fn(async (_target, path: string, init?: RequestInit) => {
    // The reachability check before anything is sent.
    if ((init?.method ?? 'GET') === 'GET') {
      const body = path.includes('/sessions/import-local/')
        ? JSON.stringify({ state: hubMoveState ?? 'none' })
        : '{}';
      return { res: new Response(body, { status: 200 }), done: () => {} };
    }
    const url = new URL(`${HUB}${path}`);
    const localId = url.searchParams.get('localSessionId')!;
    const hubId = movedLocalSessionId('remote-proj', localId);
    // While the Hub's request is out, its push for the new id has a folder.
    expect(handoffAliasFor(hubId)?.localSessionId).toBe(localId);
    const res = hubAnswer
      ? new Response(JSON.stringify(hubAnswer.body), { status: hubAnswer.status })
      : await (onImport ?? moved)(hubId, localId);
    return { res, done: () => {} };
  });
  const removeWorktree = vi.fn(async () => true);
  const cards = { list: vi.fn(async () => ['card-1']), forget: vi.fn(async () => {}) };
  const deps: LocalHandoffDeps = {
    stmts,
    broadcast: (e: unknown) => events.push(e as Record<string, unknown>),
    findAgent: (agentId: string) => {
      const agent = project.agents.find((a) => a.id === agentId);
      return agent ? ({ agent, project } as never) : null;
    },
    activeProcesses: new Map(),
    db: () => db,
    isRunnerSession: () => false,
    hubFetch: hubFetch as never,
    readiness: vi.fn(async () => ready),
    git,
    removeWorktree,
    cards,
    rememberIds: vi.fn(async () => {}),
    machineName: () => 'Ryans-MBP',
    turnAdmitted: () => false,
    ...rest,
  };
  const importCalls = () =>
    (hubFetch.mock.calls as Array<[unknown, string, RequestInit | undefined]>).filter(
      ([, , init]) => init?.method === 'POST',
    );
  return { deps, events, git, hubFetch, importCalls, removeWorktree, cards };
}

const notes = (sessionId: string) =>
  (
    db
      .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
      .all(sessionId) as Array<{ content: string }>
  ).map((m) => m.content);

describe('moveLocalSessionToHub', () => {
  beforeEach(() => vi.clearAllMocks());

  it('moves the session, removes the Local copy and points windows at the Hub session', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project);
    const out = await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    const hubId = movedLocalSessionId('remote-proj', session.id);
    const agentId = localAgentId(HUB, 'remote-dev');
    expect(out).toEqual({ ok: true, sessionId: hubId, agentId, relinkFailed: [] });

    const [, path, init] = h.importCalls()[0]!;
    const url = new URL(`${HUB}${path}`);
    expect(url.pathname).toBe('/api/projects/remote-proj/sessions/import-local');
    expect(url.searchParams.get('runnerMachineId')).toBe('mac-1');
    expect(url.searchParams.get('cardIds')).toBe('card-1');
    const lines = String(init!.body)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.type === 'session').map((l) => l.row.id)).toEqual([session.id]);
    expect(lines.some((l) => ['card', 'wiki_page', 'epic'].includes(l.type))).toBe(false);

    expect(stmts.getSession.get(session.id)).toBeUndefined();
    expect(h.removeWorktree).toHaveBeenCalledWith(session.worktree_path);
    expect(h.cards.forget).toHaveBeenCalledWith(session.id);
    expect(h.events).toContainEqual({
      type: 'session_deleted',
      sessionId: session.id,
      movedTo: { sessionId: hubId, agentId, projectId: project.id },
    });
    expect(handoffAliasFor(hubId)).toBeNull();
  });

  it('sends the level the person chose for the Hub to finalize at', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project);
    const out = await moveLocalSessionToHub(h.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'review',
    });
    expect(out.ok).toBe(true);
    const [, , init] = h.importCalls()[0]!;
    const row = String(init!.body)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((l) => l.type === 'session')!.row;
    expect(row.finalize_automation).toBe('review');
  });

  it('sends the chosen level even when another client changes it while the move awaits the Hub', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    stmts.updateSessionFinalizeAutomation.run('review', session.id);
    // Refused, so the session and its notes stay here to inspect.
    const h = harness(project, { hubAnswer: { status: 409, body: { message: 'No.' } } });
    const inner = h.deps.hubFetch!;
    let changed = false;
    h.deps.hubFetch = (async (...args: Parameters<typeof inner>) => {
      if (!changed) {
        changed = true; // during the reachability check
        stmts.updateSessionFinalizeAutomation.run('merge', session.id);
      }
      return inner(...args);
    }) as typeof inner;
    await moveLocalSessionToHub(h.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'review',
    });
    const [, , init] = h.importCalls()[0]!;
    const row = String(init!.body)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((l) => l.type === 'session')!.row;
    expect(row.finalize_automation).toBe('review');
    expect(notes(session.id).join('\n')).toContain('starting Finalize at Build and Review there');
  });

  it('names the level it exported when no level was chosen and the saved one changed', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, { hubAnswer: { status: 409, body: { message: 'No.' } } });
    const inner = h.deps.hubFetch!;
    let changed = false;
    h.deps.hubFetch = (async (...args: Parameters<typeof inner>) => {
      if (!changed) {
        changed = true;
        stmts.updateSessionFinalizeAutomation.run('push', session.id);
      }
      return inner(...args);
    }) as typeof inner;
    await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    const [, , init] = h.importCalls()[0]!;
    const row = String(init!.body)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((l) => l.type === 'session')!.row;
    expect(row.finalize_automation).toBe('push');
    expect(notes(session.id).join('\n')).toContain('starting Finalize at Build and Push there');
  });

  it('refuses an unknown level before anything is sent', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project);
    const out = await moveLocalSessionToHub(h.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'yolo',
    });
    expect(out).toMatchObject({ ok: false, status: 400, error: 'bad_automation' });
    expect(h.hubFetch).not.toHaveBeenCalled();
    expect((stmts.getSession.get(session.id) as SessionRow).finalize_automation).toBe('merge');
  });

  it('asks before committing uncommitted work, then commits it all with the generated message', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const readiness = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'dirty', changed: 3 })
      .mockResolvedValueOnce({ kind: 'dirty', changed: 3 })
      .mockResolvedValue(ready);
    const h = harness(project, { readiness });
    const asked = await moveLocalSessionToHub(h.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
    });
    expect(asked).toMatchObject({
      ok: false,
      status: 409,
      error: 'uncommitted',
      changed: 3,
      commitMessage: commitAllMessage(session),
    });
    expect(h.git).not.toHaveBeenCalledWith(expect.anything(), ['add', '-A']);
    expect(h.hubFetch).not.toHaveBeenCalled();

    const moved = await moveLocalSessionToHub(h.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      commitAll: true,
    });
    expect(moved.ok).toBe(true);
    expect(h.git).toHaveBeenCalledWith(session.worktree_path, ['add', '-A']);
    expect(h.git).toHaveBeenCalledWith(session.worktree_path, [
      'commit',
      '--quiet',
      '-m',
      commitAllMessage(session),
    ]);
  });

  it('asks for a branch on a detached HEAD or the default branch, and creates the one named', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const onMain = harness(project, {
      readiness: vi.fn(async () => ({ ...ready, branch: 'main' })),
    });
    const asked = await moveLocalSessionToHub(onMain.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
    });
    expect(asked).toMatchObject({
      error: 'needs_branch',
      suggestedBranch: `agent-hub/${project.agents[0]!.id}/session-${session.id.slice(0, 8)}`,
    });
    expect((asked as { message: string }).message).toMatch(/on main, the branch this work/);

    const detached = harness(project, {
      readiness: vi
        .fn()
        .mockResolvedValueOnce({ kind: 'detached' })
        .mockResolvedValue({ ...ready, branch: 'feat/named' }),
    });
    const moved = await moveLocalSessionToHub(detached.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      branchName: 'feat/named',
    });
    expect(moved.ok).toBe(true);
    expect(detached.git).toHaveBeenCalledWith(session.worktree_path, [
      'switch',
      '--quiet',
      '-c',
      'feat/named',
    ]);
  });

  it('keeps an unlinked project on local Finalize', async () => {
    const project = linkedProject(false);
    const session = seedSession(project);
    const h = harness(project);
    const out = await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    expect(out).toMatchObject({ ok: false, status: 400, error: 'not_linked' });
    expect(h.hubFetch).not.toHaveBeenCalled();
  });

  it('refuses a runner copy of a Hub session, a missing machine id and a running turn', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const runner = harness(project, { isRunnerSession: () => true });
    expect(
      await moveLocalSessionToHub(runner.deps, { sessionId: session.id, machineId: 'mac-1' }),
    ).toMatchObject({ error: 'not_local' });
    const noMachine = harness(project);
    expect(
      await moveLocalSessionToHub(noMachine.deps, { sessionId: session.id, machineId: null }),
    ).toMatchObject({ error: 'no_machine' });
    const busy = harness(project, { activeProcesses: new Map([[session.id, {}]]) });
    expect(
      await moveLocalSessionToHub(busy.deps, { sessionId: session.id, machineId: 'mac-1' }),
    ).toMatchObject({ error: 'turn_running', status: 409 });
    for (const h of [runner, noMachine, busy]) expect(h.hubFetch).not.toHaveBeenCalled();
    // The refused turn check released its claim.
    expect(localSessionMoveRefusal(session.id, db)).toBeNull();
    expect(stmts.getSession.get(session.id)).toBeDefined();
  });

  it('leaves the session local and says why when the Hub is offline', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, {
      hubFetch: vi.fn(async () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      }) as never,
    });
    const out = await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    expect(out).toMatchObject({ ok: false, status: 502, error: 'hub_offline' });
    expect(stmts.getSession.get(session.id)).toBeDefined();
    expect(h.removeWorktree).not.toHaveBeenCalled();
    expect(notes(session.id).at(-1)).toMatch(
      /did not move this session to the Hub: Hub unreachable/,
    );
    expect(handoffAliasFor(movedLocalSessionId('remote-proj', session.id))).toBeNull();
  });

  it.each([
    ['a push failure', 'handoff_failed', 'Ryans-MBP did not push: rejected'],
    [
      'an import failure',
      'unknown_machine',
      'This Hub does not know that machine as one of your desktop machines. Allow local sessions from this Hub in the desktop app, then retry.',
    ],
  ])(
    'leaves the session local on %s and shows the Hub message as is',
    async (_l, error, message) => {
      const project = linkedProject();
      const session = seedSession(project);
      const h = harness(project, { hubAnswer: { status: 409, body: { error, message } } });
      const out = await moveLocalSessionToHub(h.deps, {
        sessionId: session.id,
        machineId: 'mac-1',
      });
      expect(out).toMatchObject({ ok: false, error: 'hub_refused', message });
      expect(stmts.getSession.get(session.id)).toBeDefined();
      expect(h.removeWorktree).not.toHaveBeenCalled();
      expect(h.cards.forget).not.toHaveBeenCalled();
      expect(h.events.some((e) => e.type === 'session_deleted')).toBe(false);
    },
  );

  it('refuses a session with no worktree on this computer', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    db.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(
      join(tmp, 'gone'),
      session.id,
    );
    const h = harness(project);
    expect(
      await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' }),
    ).toMatchObject({ ok: false, status: 409, error: 'no_worktree' });
    expect(h.hubFetch).not.toHaveBeenCalled();
  });

  it('refuses a second move and every turn while one is running', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    let release!: () => void;
    const h = harness(project, {
      onImport: async (hubId) => {
        // A turn sent now is refused, and so is a second Finalize.
        expect(localSessionMoveRefusal(session.id, db)).toBe(LOCAL_MOVE_IN_FLIGHT_MESSAGE);
        const second = await moveLocalSessionToHub(h.deps, {
          sessionId: session.id,
          machineId: 'mac-1',
        });
        expect(second).toMatchObject({ error: 'in_progress' });
        await new Promise<void>((r) => (release = r));
        return new Response(
          JSON.stringify({ sessionId: hubId, agentId: 'remote-dev', headSha: ready.headSha }),
          { status: 200 },
        );
      },
    });
    const first = moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    expect((await first).ok).toBe(true);
    expect(localSessionMoveRefusal(session.id, db)).toBeNull();
  });

  it('keeps everything when git cannot commit or create the branch', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const commitFails = harness(project, {
      readiness: vi.fn(async () => ({ kind: 'dirty' as const, changed: 2 })),
      git: vi.fn(async (_d: string, args: string[]) => {
        if (args[0] === 'commit') throw new Error('hook failed');
        return '';
      }),
    });
    expect(
      await moveLocalSessionToHub(commitFails.deps, {
        sessionId: session.id,
        machineId: 'mac-1',
        commitAll: true,
      }),
    ).toMatchObject({ error: 'git_failed', message: expect.stringMatching(/commit/) });
    const branchFails = harness(project, {
      readiness: vi.fn(async () => ({ kind: 'detached' as const })),
      git: vi.fn(async (_d: string, args: string[]) => {
        if (args[0] === 'switch') throw new Error('exists');
        return args[0] === 'symbolic-ref' ? 'origin/main' : '';
      }),
    });
    expect(
      await moveLocalSessionToHub(branchFails.deps, {
        sessionId: session.id,
        machineId: 'mac-1',
        branchName: 'feat/x',
      }),
    ).toMatchObject({ error: 'git_failed', message: expect.stringMatching(/feat\/x/) });
    for (const h of [commitFails, branchFails]) expect(h.hubFetch).not.toHaveBeenCalled();
    expect(stmts.getSession.get(session.id)).toBeDefined();
    expect(localSessionMovePending(session.id, db)).toBe(false);
  });

  it('holds turns after a lost answer and finishes the move on retry without losing work', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const lost = harness(project, {
      onImport: () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      },
    });
    const out = await moveLocalSessionToHub(lost.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
    });
    expect(out).toMatchObject({ ok: false, status: 502, error: 'move_unconfirmed' });
    // Nothing removed, and no new work can start until the move settles.
    expect(stmts.getSession.get(session.id)).toBeDefined();
    expect(lost.removeWorktree).not.toHaveBeenCalled();
    expect(localSessionMoveRefusal(session.id, db)).toBe(LOCAL_MOVE_UNCONFIRMED_MESSAGE);

    // Retry: the Hub already has it (no new push) at the same commit.
    const retry = harness(project, {
      onImport: (hubId) =>
        new Response(
          JSON.stringify({
            sessionId: hubId,
            agentId: 'remote-dev',
            alreadyMoved: true,
            headSha: ready.headSha,
          }),
          { status: 200 },
        ),
    });
    const done = await moveLocalSessionToHub(retry.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
    });
    expect(done.ok).toBe(true);
    expect(retry.removeWorktree).toHaveBeenCalledWith(session.worktree_path);
    expect(localSessionMoveRefusal(session.id, db)).toBeNull();
  });

  it('refuses a different level after a lost answer and finishes at the level first sent', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const lost = harness(project, {
      onImport: () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      },
    });
    const out = await moveLocalSessionToHub(lost.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'merge',
    });
    expect(out).toMatchObject({ ok: false, error: 'move_unconfirmed' });
    // The session menu changing the level meanwhile does not change what was sent.
    stmts.updateSessionFinalizeAutomation.run('push', session.id);

    const retry = harness(project);
    const changed = await moveLocalSessionToHub(retry.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'manual',
    });
    expect(changed).toMatchObject({
      ok: false,
      status: 409,
      error: 'level_locked',
      automation: 'merge',
    });
    expect((changed as { message: string }).message).toContain('Auto Merge');
    expect(retry.hubFetch).not.toHaveBeenCalled();
    expect((stmts.getSession.get(session.id) as SessionRow).finalize_automation).toBe('push');

    const done = await moveLocalSessionToHub(retry.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'merge',
    });
    expect(done.ok).toBe(true);
  });

  it('authorizes the level an unconfirmed move sent, not a local downgrade, on a retry', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const lost = harness(project, {
      onImport: () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      },
    });
    const first = await moveLocalSessionToHub(lost.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      automation: 'merge',
    });
    expect(first).toMatchObject({ ok: false, error: 'move_unconfirmed' });
    // An agent lowers the local level (not gated), then retries naming none.
    stmts.updateSessionFinalizeAutomation.run('manual', session.id);

    const asked: Array<[string, boolean]> = [];
    const refuseShipping = (level: string, spend: boolean) => {
      asked.push([level, spend]);
      return level === 'push' || level === 'merge'
        ? { message: 'needs approval', action: `finalize_${level}`, target: session.id }
        : null;
    };
    const retry = harness(project);
    const refused = await moveLocalSessionToHub(retry.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      authorizeLevel: refuseShipping,
    });
    expect(refused).toMatchObject({
      ok: false,
      status: 403,
      error: 'approval_required',
      action: 'finalize_merge',
    });
    expect(asked).toEqual([['merge', false]]);
    // Refused before git, the Hub or any write.
    expect(retry.hubFetch).not.toHaveBeenCalled();
    expect(retry.git).not.toHaveBeenCalled();
    expect((stmts.getSession.get(session.id) as SessionRow).finalize_automation).toBe('manual');

    // Approved: asked again with the same level where it is fixed, then sent.
    asked.length = 0;
    const done = await moveLocalSessionToHub(retry.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      authorizeLevel: (level, spend) => {
        asked.push([level, spend]);
        return null;
      },
    });
    expect(done.ok).toBe(true);
    expect(asked).toEqual([
      ['merge', false],
      ['merge', true],
    ]);
  });

  it('authorizes the requested level, else the saved one, for a first move', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    stmts.updateSessionFinalizeAutomation.run('push', session.id);
    const asked: string[] = [];
    const h = harness(project);
    const out = await moveLocalSessionToHub(h.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
      authorizeLevel: (level) => {
        asked.push(level);
        return { message: 'needs approval', action: `finalize_${level}`, target: session.id };
      },
    });
    expect(out).toMatchObject({ status: 403, action: 'finalize_push' });
    expect(asked).toEqual(['push']);
    expect(h.importCalls()).toHaveLength(0);
  });

  it('keeps a worktree that is past the commit the Hub has', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, {
      onImport: (hubId) =>
        new Response(
          JSON.stringify({ sessionId: hubId, agentId: 'remote-dev', headSha: 'b'.repeat(40) }),
          { status: 200 },
        ),
    });
    const out = await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    expect(out).toMatchObject({ ok: true, keptWorktree: expect.any(String) });
    expect(h.removeWorktree).not.toHaveBeenCalled();
  });

  it('archives instead of deleting a transcript that changed after it was sent', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, {
      onImport: (hubId) => {
        db.prepare(
          "INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'user', 'late')",
        ).run(uuidv4(), session.id);
        return new Response(
          JSON.stringify({ sessionId: hubId, agentId: 'remote-dev', headSha: ready.headSha }),
          { status: 200 },
        );
      },
    });
    expect(
      (await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' })).ok,
    ).toBe(true);
    expect(stmts.getSession.get(session.id)).toMatchObject({ deleted_at: expect.any(String) });
  });

  it('does not hold turns when the Hub is offline before anything was sent', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, {
      hubFetch: vi.fn(async () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      }) as never,
    });
    expect(
      await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' }),
    ).toMatchObject({ error: 'hub_offline' });
    expect(localSessionMoveRefusal(session.id, db)).toBeNull();
  });

  it('refuses a move while a turn is admitted but not yet running, and the turn while the move runs', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    // Real turn admission: the turn holds the session from admission to its end.
    const turn = beginLocalProjectTurn(project.id, {
      sessionId: session.id,
      hubRunnerTurn: false,
    })!;
    const h = harness(project, { turnAdmitted: undefined });
    delete (h.deps as { turnAdmitted?: unknown }).turnAdmitted;
    expect(
      await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' }),
    ).toMatchObject({ error: 'turn_running' });
    expect(h.hubFetch).not.toHaveBeenCalled();
    turn();

    let refusalDuringMove: string | null = null;
    const moving = harness(project, {
      onImport: (hubId) => {
        refusalDuringMove = localSessionMoveRefusal(session.id, db);
        return new Response(
          JSON.stringify({ sessionId: hubId, agentId: 'remote-dev', headSha: ready.headSha }),
          { status: 200 },
        );
      },
    });
    delete (moving.deps as { turnAdmitted?: unknown }).turnAdmitted;
    expect(
      (await moveLocalSessionToHub(moving.deps, { sessionId: session.id, machineId: 'mac-1' })).ok,
    ).toBe(true);
    expect(refusalDuringMove).toBe(LOCAL_MOVE_IN_FLIGHT_MESSAGE);
  });

  it('keeps an unconfirmed move pending when a retry is refused but the Hub has the session', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const lost = harness(project, {
      onImport: () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      },
    });
    await moveLocalSessionToHub(lost.deps, { sessionId: session.id, machineId: 'mac-1' });
    // handoff_in_progress with no session row yet (the first request is still
    // streaming its bundle) is the case a row lookup would get wrong.
    for (const [error, state] of [
      ['desktop_runner_offline', 'unsettled'],
      ['handoff_in_progress', 'in_progress'],
    ]) {
      const retry = harness(project, {
        hubAnswer: { status: 409, body: { error, message: `refused: ${error}` } },
        hubMoveState: state,
      });
      const out = await moveLocalSessionToHub(retry.deps, {
        sessionId: session.id,
        machineId: 'mac-1',
      });
      expect(out).toMatchObject({ ok: false, error: 'move_unconfirmed' });
      expect(localSessionMoveRefusal(session.id, db)).toBe(LOCAL_MOVE_UNCONFIRMED_MESSAGE);
      expect(retry.removeWorktree).not.toHaveBeenCalled();
    }
    // The Hub's status says nothing of the move is there: undone, turns run again.
    const undone = harness(project, {
      hubAnswer: { status: 409, body: { error: 'handoff_failed', message: 'push rejected' } },
      hubMoveState: 'none',
    });
    expect(
      await moveLocalSessionToHub(undone.deps, { sessionId: session.id, machineId: 'mac-1' }),
    ).toMatchObject({ error: 'hub_refused', message: 'push rejected' });
    expect(localSessionMoveRefusal(session.id, db)).toBeNull();
    expect(stmts.getSession.get(session.id)).toBeDefined();
  });

  it('keeps a transcript newer than the first send when a retry finds the session already moved', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const lost = harness(project, {
      onImport: () => {
        throw new HubGatewayError('hub_offline', 502, project.id, '127.0.0.1', 'Hub unreachable.');
      },
    });
    await moveLocalSessionToHub(lost.deps, { sessionId: session.id, machineId: 'mac-1' });
    // A message the Hub never got (written outside a turn).
    db.prepare(
      "INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'user', 'after')",
    ).run(uuidv4(), session.id);
    const retry = harness(project, {
      readiness: vi.fn(async () => ({ ...ready, headSha: 'c'.repeat(40) })),
      onImport: (hubId) =>
        new Response(
          JSON.stringify({
            sessionId: hubId,
            agentId: 'remote-dev',
            alreadyMoved: true,
            headSha: ready.headSha,
          }),
          { status: 200 },
        ),
    });
    const out = await moveLocalSessionToHub(retry.deps, {
      sessionId: session.id,
      machineId: 'mac-1',
    });
    expect(out).toMatchObject({ ok: true, keptWorktree: expect.any(String) });
    expect(retry.removeWorktree).not.toHaveBeenCalled();
    expect(stmts.getSession.get(session.id)).toMatchObject({ deleted_at: expect.any(String) });
    expect(
      db
        .prepare("SELECT 1 FROM messages WHERE session_id = ? AND content = 'after'")
        .get(session.id),
    ).toBeDefined();
  });

  it('does not move when it cannot read the cards the session created', async () => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, {
      cards: { list: vi.fn(async () => Promise.reject(new Error('db locked'))), forget: vi.fn() },
    });
    const out = await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    expect(out).toMatchObject({ ok: false, error: 'cards_unreadable' });
    expect(h.importCalls()).toHaveLength(0);
    expect(stmts.getSession.get(session.id)).toBeDefined();
    expect(localSessionMoveRefusal(session.id, db)).toBeNull();
    expect(notes(session.id).at(-1)).toMatch(/could not read the list of Hub cards/);
  });

  it.each([
    ['refuses (returns false)', vi.fn(async () => false)],
    [
      'throws',
      vi.fn(async () => {
        throw new Error('EBUSY');
      }),
    ],
  ])('reports the worktree as kept when its removal %s', async (_label, removeWorktree) => {
    const project = linkedProject();
    const session = seedSession(project);
    const h = harness(project, { removeWorktree: removeWorktree as never });
    const out = await moveLocalSessionToHub(h.deps, { sessionId: session.id, machineId: 'mac-1' });
    expect(out).toMatchObject({
      ok: true,
      keptWorktree: expect.any(String),
      keptReason: 'remove_failed',
    });
    expect(removeWorktree).toHaveBeenCalledWith(session.worktree_path);
  });
});
