/**
 * The whole Hub side of moving a desktop Local session, with the real
 * hand-off: import, the machine's push (a fake runner pushing a temp laptop
 * repo into a temp bare "Hub" repo), the Hub checkout, the flip and the
 * Finalize start (mocked). A failed push leaves nothing on the Hub.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../desktop-runner/finalize-handoff.js', async (orig) => ({
  ...(await orig<typeof import('../desktop-runner/finalize-handoff.js')>()),
  desktopHandoffPushTarget: () => 'origin',
}));

import { getDb, getStmts } from '../db.js';
import type { Project, RouteDeps, SessionRow, Stmts } from '../types.js';
import type { BranchOrigin } from '../session-handoff-origin.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from '../desktop-runner/registry.js';
import { desktopRunnerTarget } from '../desktop-runner/session-runner.js';
import {
  exportProjectBundle,
  localSessionBundleId,
  movedLocalSessionId,
} from '../project-transfer.js';
import { getOrCreateBoard } from './board.js';
import createLocalSessionImportRoutes from './local-session-import.js';

const stmts = getStmts() as Stmts;
const USER = 'alice-move';
const MACHINE = 'mac-move';

// A run inside an Agent Hub session inherits its git guard, which refuses the fake push.
const GUARD_VARS = [
  'PATH',
  'AGENT_HUB_REAL_GIT',
  'AGENT_HUB_SESSION_ID',
  'AGENT_HUB_PROTECT_SESSION_BRANCH',
  'AGENT_HUB_BLOCK_GIT_WRITES',
] as const;
const savedEnv: Record<string, string | undefined> = {};
let root: string;
beforeAll(() => {
  for (const k of GUARD_VARS) {
    savedEnv[k] = process.env[k];
    if (k !== 'PATH') delete process.env[k];
  }
  process.env.PATH = (savedEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => !d.endsWith(`${path.sep}spawn-guards`))
    .join(path.delimiter);
  root = mkdtempSync(path.join(os.tmpdir(), 'local-move-'));
});
afterAll(() => {
  for (const k of GUARD_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

/** A bare Hub repo with main, and the Local worktree one commit ahead on its branch. */
function repos() {
  const dir = mkdtempSync(path.join(root, 'r-'));
  const hub = path.join(dir, 'hub.git');
  git(dir, 'init', '--bare', '-b', 'main', hub);
  const local = path.join(dir, 'local');
  git(dir, 'init', '-b', 'main', local);
  git(local, 'config', 'user.email', 't@example.com');
  git(local, 'config', 'user.name', 't');
  writeFileSync(path.join(local, 'README.md'), 'hi\n');
  git(local, 'add', '.');
  git(local, 'commit', '-m', 'init');
  git(local, 'push', hub, 'main');
  git(local, 'checkout', '-b', 'feat/local');
  writeFileSync(path.join(local, 'work.txt'), 'done\n');
  git(local, 'add', '.');
  git(local, 'commit', '-m', 'work');
  return { hub, local };
}

function origin(hub: string): BranchOrigin {
  return {
    where: 'the test Hub',
    defaultBranch: 'main',
    branchSha: async (b) => {
      try {
        return git(hub, 'rev-parse', `refs/heads/${b}`);
      } catch {
        return null;
      }
    },
    aheadBy: async (base, sha) =>
      Number(git(hub, 'rev-list', '--count', `refs/heads/${base}..${sha}`)),
  };
}

/** The desktop app: answers the Hub's push for any session id from the Local worktree. */
function runner(
  registry: DesktopRunnerRegistry,
  project: Project,
  fx: ReturnType<typeof repos>,
  refuse = false,
) {
  const pushedFor: string[] = [];
  let reg!: RunnerRegistration;
  reg = registry.register(
    {
      userId: USER,
      machineId: MACHINE,
      machineName: 'Laptop',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: project.id, folderName: 'app' }],
      capabilities: ['session-handoff'],
    },
    {
      send(frame) {
        if (frame.type !== 'push-branch') return true;
        const { requestId, sessionId } = frame;
        pushedFor.push(sessionId);
        setImmediate(() => {
          if (refuse) {
            reg.handleFrame({
              type: 'push-result',
              requestId,
              sessionId,
              ok: false,
              code: 'failed',
              message: 'Could not push feat/local to origin: rejected',
            });
            return;
          }
          const headSha = git(fx.local, 'rev-parse', 'HEAD');
          git(fx.local, 'push', fx.hub, `${headSha}:refs/heads/feat/local`);
          reg.handleFrame({
            type: 'push-result',
            requestId,
            sessionId,
            ok: true,
            branch: 'feat/local',
            headSha,
          });
        });
        return true;
      },
      close() {},
    },
  );
  return pushedFor;
}

function setup(opts: { refuse?: boolean } = {}) {
  const fx = repos();
  const target = {
    id: `mv-${uuidv4().slice(0, 8)}`,
    name: 'Hub',
    agents: [{ id: 'mv-dev', name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  const desktop = {
    id: `dk-${uuidv4().slice(0, 8)}`,
    name: 'Desk',
    agents: [{ id: 'dk-dev', name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  getOrCreateBoard(stmts, target.id);
  const localId = uuidv4();
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, engine, model, finalize_automation) VALUES (?, 'dk-dev', 'Fix', 'claude-code', 'opus', 'merge')`,
    )
    .run(localId);
  getDb()
    .prepare("INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'user', 'go')")
    .run(uuidv4(), localId);
  const body = `${[
    ...exportProjectBundle({
      db: getDb(),
      project: desktop,
      bundleId: localSessionBundleId(localId),
      onlySessionIds: [localId],
    }),
  ]
    .map((l) => JSON.stringify(l))
    .join('\n')}\n`;

  const registry = new DesktopRunnerRegistry();
  const pushedFor = runner(registry, target, fx, opts.refuse);
  const startFinalize = vi.fn().mockResolvedValue({ ok: true, runId: 'run-1', status: 'queued' });
  const clones: string[] = [];
  const deps = {
    stmts,
    broadcast: () => {},
    findProject: (id: string) => (id === target.id ? target : null),
    findAgent: () => null,
    activeProcesses: new Map(),
    // The Hub's provisioning: clone the branch the hand-off chose.
    provisionSessionWorkspace: async (sessionId: string) => {
      const row = stmts.getSession.get(sessionId) as SessionRow;
      const dir = mkdtempSync(path.join(root, 'hubws-'));
      clones.push(dir);
      git(dir, 'clone', '--branch', row.worktree_checkout_branch!, fx.hub, '.');
      stmts.updateSessionWorktreePath.run(dir, row.worktree_checkout_branch, sessionId);
      return dir;
    },
  } as unknown as RouteDeps;
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { authUserId: USER, authRole: 'User' });
    next();
  });
  app.use(
    createLocalSessionImportRoutes(deps, {
      db: getDb,
      userExists: (id) => id === USER,
      findUserMachine: (_db, user, m) =>
        user === USER && m === MACHINE ? { machineId: m, machineName: 'Laptop' } : null,
      registry,
      handoffOptions: {
        originFor: async () => origin(fx.hub),
        startFinalize: startFinalize as never,
        removeWorktree: async (d: string) => rmSync(d, { recursive: true, force: true }),
        pushTimeoutMs: 5_000,
      },
    }),
  );
  const post = () =>
    request(app)
      .post(
        `/api/projects/${target.id}/sessions/import-local?localSessionId=${localId}&runnerMachineId=${MACHINE}`,
      )
      .set('content-type', 'application/x-ndjson')
      .send(body);
  return {
    fx,
    target,
    localId,
    hubId: movedLocalSessionId(target.id, localId),
    post,
    pushedFor,
    startFinalize,
  };
}

describe('moving a Local session through the real hand-off', () => {
  it('imports, has the machine push for the new id, checks out, flips and starts Finalize', async () => {
    const t = setup();
    const res = await t.post();
    expect(res.status).toBe(200);
    const pushed = git(t.fx.local, 'rev-parse', 'HEAD');
    expect(res.body).toMatchObject({ sessionId: t.hubId, branch: 'feat/local', headSha: pushed });
    expect(t.pushedFor).toEqual([t.hubId]);
    const row = stmts.getSession.get(t.hubId) as SessionRow;
    expect(desktopRunnerTarget(row)).toBeNull();
    expect(row.owner_user_id).toBe(USER);
    expect(git(row.worktree_path!, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(t.startFinalize).toHaveBeenCalledTimes(1);
    expect(t.startFinalize.mock.calls[0][1]).toMatchObject({
      mode: 'full',
      triggeredByUserId: USER,
    });

    // A retry whose first answer was lost: same session, no second push, same commit back.
    const again = await t.post();
    expect(again.body).toMatchObject({ sessionId: t.hubId, alreadyMoved: true, headSha: pushed });
    expect(t.pushedFor).toEqual([t.hubId]);
  });

  it('leaves nothing on the Hub when the machine cannot push', async () => {
    const t = setup({ refuse: true });
    const res = await t.post();
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/rejected/);
    expect(stmts.getSession.get(t.hubId)).toBeUndefined();
    expect(
      getDb()
        .prepare('SELECT 1 FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?')
        .get(t.target.id, localSessionBundleId(t.localId)),
    ).toBeUndefined();
    expect(t.startFinalize).not.toHaveBeenCalled();
  });
});
