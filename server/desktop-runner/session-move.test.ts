/**
 * Moving a session between the Hub and its owner's machine. A real registry
 * with a fake runner transport, a temp bare repo standing in for the git
 * host, and temp clones standing in for the Hub worktree and the laptop.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSessionWorktreeIoResolver } from '../session-worktree-io.js';
import { HostWorktreeIo } from '../session-env/worktree-io.js';
import { getDb, getStmts } from '../db.js';
import type { MessageRow, Project, RouteDeps, SessionRow } from '../types.js';
import type { BranchOrigin } from '../session-handoff-origin.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';
import {
  getSessionWorktreeLockOwner,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { beginTurnTail, endTurnTail } from '../session-turn-tail.js';
import {
  buildMovePushArgs,
  hubWorkspaceOf,
  sessionMoveInFlight,
  sessionMoveToMachineInFlight,
  startMoveToHub,
  startMoveToMachine,
  type SessionMoveOptions,
} from './session-move.js';

const stmts = getStmts();
const USER = 'user-move';
const MACHINE = 'machine-move';

// A test run inside an Agent Hub session inherits that session's git guard,
// which refuses the fake pushes.
const GUARD_VARS = [
  'PATH',
  'AGENT_HUB_REAL_GIT',
  'AGENT_HUB_SESSION_ID',
  'AGENT_HUB_PROTECT_SESSION_BRANCH',
  'AGENT_HUB_BLOCK_GIT_WRITES',
] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of GUARD_VARS) {
    savedEnv[k] = process.env[k];
    if (k !== 'PATH') delete process.env[k];
  }
  process.env.PATH = (savedEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => !d.endsWith(`${path.sep}spawn-guards`))
    .join(path.delimiter);
});
afterAll(() => {
  for (const k of GUARD_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

interface Fixture {
  hub: string;
  /** A clone on a feature branch one commit ahead: the laptop or the Hub worktree. */
  clone: string;
  branch: string;
  project: Project;
}

function makeRepos(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'session-move-'));
  const hub = path.join(root, 'hub.git');
  git(root, 'init', '--bare', '-b', 'main', hub);
  const seed = path.join(root, 'seed');
  git(root, 'init', '-b', 'main', seed);
  git(seed, 'config', 'user.email', 't@example.com');
  git(seed, 'config', 'user.name', 't');
  writeFileSync(path.join(seed, 'README.md'), 'hi\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'init');
  git(seed, 'push', hub, 'main');
  const clone = path.join(root, 'clone');
  git(root, 'clone', hub, clone);
  git(clone, 'config', 'user.email', 't@example.com');
  git(clone, 'config', 'user.name', 't');
  const branch = 'agent-hub/agent-dev/session-move';
  git(clone, 'checkout', '-b', branch);
  writeFileSync(path.join(clone, 'work.txt'), 'done\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'work');
  const project = {
    id: `p-${uuidv4().slice(0, 8)}`,
    name: 'P',
    cwd: path.join(root, 'project'),
    githubRepo: 'owner/repo',
    agents: [],
  } as unknown as Project;
  return { hub, clone, branch, project };
}

function bareOrigin(hub: string): BranchOrigin {
  return {
    where: 'the test Hub',
    defaultBranch: 'main',
    branchSha: async (branch) => {
      try {
        return git(hub, 'rev-parse', `refs/heads/${branch}`);
      } catch {
        return null;
      }
    },
    aheadBy: async (base, sha) =>
      Number(git(hub, 'rev-list', '--count', `refs/heads/${base}..${sha}`)),
  };
}

/** A fake desktop app: pushes its clone on `push-branch`, answers `adopt-branch` with `adopt`. */
function connectRunner(
  registry: DesktopRunnerRegistry,
  fx: Fixture,
  opts: {
    capabilities?: DesktopRunnerCapability[];
    adopt?: 'ok' | 'fail' | 'no_local_server';
    linked?: boolean;
    /** The machine has no folder for the session (default: when the clone is gone). */
    noFolder?: () => boolean;
  } = {},
): { reg: RunnerRegistration; sent: HubToRunnerFrame[] } {
  const sent: HubToRunnerFrame[] = [];
  let reg!: RunnerRegistration;
  reg = registry.register(
    {
      userId: USER,
      machineId: MACHINE,
      machineName: 'Laptop',
      appVersion: '1.0.0',
      folders: opts.linked === false ? [] : [{ remoteProjectId: fx.project.id, folderName: 'app' }],
      capabilities: opts.capabilities ?? ['session-handoff', 'session-adopt'],
    },
    {
      send(frame) {
        sent.push(frame);
        if (frame.type === 'adopt-branch') {
          const { requestId, sessionId } = frame;
          setImmediate(() =>
            reg.handleFrame(
              opts.adopt === 'no_local_server'
                ? {
                    type: 'adopt-result',
                    requestId,
                    sessionId,
                    ok: false,
                    code: 'local_server_unavailable',
                    message: 'The Agent Hub desktop app is not running its local server.',
                  }
                : opts.adopt === 'fail'
                  ? {
                      type: 'adopt-result',
                      requestId,
                      sessionId,
                      ok: false,
                      code: 'folder_exists',
                      message: 'This computer still has a folder for this session.',
                    }
                  : { type: 'adopt-result', requestId, sessionId, ok: true },
            ),
          );
        }
        if (frame.type === 'push-branch') {
          const { requestId, sessionId } = frame;
          setImmediate(() => {
            if ((opts.noFolder ?? (() => !existsSync(fx.clone)))()) {
              reg.handleFrame({
                type: 'push-result',
                requestId,
                sessionId,
                ok: false,
                code: 'no_worktree',
                message: 'This session has not run on this computer, so there is nothing to push.',
              });
              return;
            }
            const branch = git(fx.clone, 'rev-parse', '--abbrev-ref', 'HEAD');
            const headSha = git(fx.clone, 'rev-parse', 'HEAD');
            git(fx.clone, 'push', fx.hub, `${headSha}:refs/heads/${branch}`);
            reg.handleFrame({
              type: 'push-result',
              requestId,
              sessionId,
              ok: true,
              branch,
              headSha,
            });
          });
        }
        return true;
      },
      close() {},
    },
  );
  return { reg, sent };
}

const session = (id: string) => stmts.getSession.get(id) as SessionRow;
const lastNote = (id: string) =>
  (
    getDb()
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(id) as MessageRow | undefined
  )?.content ?? '';

function createHubSession(worktreePath: string | null, branch: string | null): string {
  const id = uuidv4();
  stmts.createSession.run(id, 'agent-dev', 'Hub work', 'claude-code', 'sonnet', 1, 0, 1);
  if (worktreePath) stmts.updateSessionWorktreePath.run(worktreePath, branch, id);
  getDb().prepare('UPDATE sessions SET engine_session_id = ? WHERE id = ?').run('hub-resume', id);
  return id;
}

function createDesktopSession(worktreeName: string | null): string {
  const id = uuidv4();
  stmts.createSession.run(id, 'agent-dev', 'Laptop work', 'claude-code', 'sonnet', 0, 0, 1);
  stmts.setSessionDesktopRunner.run(MACHINE, 'Laptop', id);
  if (worktreeName) stmts.setSessionRunnerWorkspace.run('feat/x', worktreeName, id);
  return id;
}

describe('session move', () => {
  let fx: Fixture;
  let registry: DesktopRunnerRegistry;
  let broadcast: ReturnType<typeof vi.fn>;

  const deps = (provision?: (id: string) => Promise<string>) =>
    ({
      stmts,
      broadcast,
      activeProcesses: new Map(),
      provisionSessionWorkspace: provision,
    }) as unknown as RouteDeps;

  const baseOpts = (): SessionMoveOptions => ({
    registry,
    ownerOf: () => USER,
    originFor: async () => bareOrigin(fx.hub),
    removeWorktree: async (dir: string) => rmSync(dir, { recursive: true, force: true }),
    queueCleanup: vi.fn() as never,
    pushTimeoutMs: 2_000,
    adoptTimeoutMs: 2_000,
  });

  beforeEach(() => {
    fx = makeRepos();
    registry = new DesktopRunnerRegistry();
    broadcast = vi.fn();
  });

  describe('to a machine', () => {
    const start = (id: string, opts: SessionMoveOptions, userId: string | null = USER) =>
      startMoveToMachine(
        deps(),
        {
          project: fx.project,
          session: session(id),
          userId,
          machineId: MACHINE,
          agentRole: null,
          workflowProject: false,
        },
        opts,
      );

    it('pushes the Hub branch, has the machine fetch it, then flips the row', async () => {
      const { sent } = connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      const headSha = git(fx.clone, 'rev-parse', 'HEAD');
      const teardown = vi.fn().mockResolvedValue(undefined);
      const pushHubBranch = vi.fn(async (a: { worktreePath: string; branch: string }) => {
        git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
      });
      const resetBefore = Number(session(id).conversation_reset_pending ?? 0);

      const res = start(id, { ...baseOpts(), pushHubBranch, teardownHubRuntime: teardown });
      expect(res.ok).toBe(true);
      expect(sessionMoveToMachineInFlight(id)).toBe(true);
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).not.toBeNull());

      const row = session(id);
      expect(row.runner_machine_id).toBe(MACHINE);
      expect(row.runner_branch).toBe(fx.branch);
      expect(row.runner_worktree_name).toBeNull();
      expect(row.runner_history_pending).toBe(1);
      expect(Number(row.conversation_reset_pending)).toBe(resetBefore + 1);
      expect(row.engine_session_id).toBeNull();
      expect(row.worktree_path).toBeNull();
      expect(row.use_worktree).toBe(0);
      expect(git(fx.hub, 'rev-parse', `refs/heads/${fx.branch}`)).toBe(headSha);
      const adopt = sent.find((f) => f.type === 'adopt-branch');
      expect(adopt).toMatchObject({ branch: fx.branch, headSha, target: 'origin' });
      expect(lastNote(id)).toContain('Moved to Laptop');
      // The Hub clone and runtime go only after the flip.
      await vi.waitFor(() => expect(existsSync(fx.clone)).toBe(false));
      expect(teardown).toHaveBeenCalledWith(id);
      await vi.waitFor(() => expect(sessionMoveToMachineInFlight(id)).toBe(false));
    });

    it('keeps the session on the Hub when the worktree has uncommitted changes', async () => {
      const { sent } = connectRunner(registry, fx);
      writeFileSync(path.join(fx.clone, 'loose.txt'), 'x\n');
      const id = createHubSession(fx.clone, fx.branch);
      const pushHubBranch = vi.fn();

      expect(start(id, { ...baseOpts(), pushHubBranch }).ok).toBe(true);
      await vi.waitFor(() => expect(lastNote(id)).toContain('Move to Laptop failed'));

      expect(lastNote(id)).toContain('1 uncommitted change');
      expect(desktopRunnerTarget(session(id))).toBeNull();
      expect(session(id).worktree_path).toBe(fx.clone);
      expect(pushHubBranch).not.toHaveBeenCalled();
      expect(sent.some((f) => f.type === 'adopt-branch')).toBe(false);
    });

    it('keeps the session on the Hub when the machine cannot take the branch', async () => {
      connectRunner(registry, fx, { adopt: 'fail' });
      const id = createHubSession(fx.clone, fx.branch);

      start(id, { ...baseOpts(), pushHubBranch: vi.fn().mockResolvedValue(undefined) });
      await vi.waitFor(() => expect(lastNote(id)).toContain('did not take the branch'));

      expect(desktopRunnerTarget(session(id))).toBeNull();
      expect(existsSync(fx.clone)).toBe(true);
    });

    it('carries a branch picked before the Hub worktree existed', async () => {
      const { sent } = connectRunner(registry, fx);
      // The branch is on the git host; the session never opened a worktree.
      git(fx.clone, 'push', fx.hub, `HEAD:refs/heads/${fx.branch}`);
      const headSha = git(fx.hub, 'rev-parse', `refs/heads/${fx.branch}`);
      const id = createHubSession(null, null);
      stmts.setSessionWorktreeCheckoutBranch.run(fx.branch, id);

      start(id, baseOpts());
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).not.toBeNull());

      expect(sent.find((f) => f.type === 'adopt-branch')).toMatchObject({
        branch: fx.branch,
        headSha,
      });
      // The first desktop checkout opens it (checkoutBranch until a folder is reported).
      expect(session(id).runner_branch).toBe(fx.branch);
      expect(session(id).runner_worktree_name).toBeNull();
      expect(lastNote(id)).toContain(fx.branch);
    });

    it('refuses a picked branch the git host does not have', async () => {
      const { sent } = connectRunner(registry, fx);
      const id = createHubSession(null, null);
      stmts.setSessionWorktreeCheckoutBranch.run('feat/never-pushed', id);

      start(id, baseOpts());
      await vi.waitFor(() => expect(lastNote(id)).toContain('Move to Laptop failed'));
      expect(lastNote(id)).toContain('is not on the test Hub');
      expect(desktopRunnerTarget(session(id))).toBeNull();
      expect(session(id).worktree_checkout_branch).toBe('feat/never-pushed');
      expect(sent.some((f) => f.type === 'adopt-branch')).toBe(false);
    });

    it('moves a session with no Hub worktree after the machine agreed to take it', async () => {
      const { sent } = connectRunner(registry, fx);
      const id = createHubSession(null, null);

      start(id, baseOpts());
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).not.toBeNull());

      expect(session(id).runner_branch).toBeNull();
      // The handshake ran, with nothing to fetch.
      expect(sent.map((f) => f.type)).toEqual(['adopt-branch']);
      expect(sent[0]).not.toHaveProperty('branch');
    });

    for (const [adopt, reason] of [
      ['no_local_server', 'not running its local server'],
      ['fail', 'still has a folder for this session'],
    ] as const) {
      it(`keeps a session with nothing to carry on the Hub when the machine refuses (${adopt})`, async () => {
        connectRunner(registry, fx, { adopt });
        const id = createHubSession(null, null);

        start(id, baseOpts());
        await vi.waitFor(() => expect(lastNote(id)).toContain('Move to Laptop failed'));

        expect(lastNote(id)).toContain(reason);
        expect(desktopRunnerTarget(session(id))).toBeNull();
        expect(session(id).use_worktree).toBe(1);
      });
    }

    it('refuses a move back to the Hub until the move to the machine finished its cleanup', async () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      let finishTeardown!: () => void;
      const teardown = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishTeardown = resolve;
          }),
      );
      start(id, {
        ...baseOpts(),
        teardownHubRuntime: teardown,
        pushHubBranch: async (a) => {
          git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
        },
      });
      await vi.waitFor(() => expect(teardown).toHaveBeenCalled());
      // Flipped and broadcast, but the Hub clone is not removed yet.
      expect(desktopRunnerTarget(session(id))).not.toBeNull();
      expect(existsSync(fx.clone)).toBe(true);

      const provision = vi.fn();
      const back = () =>
        startMoveToHub(
          deps(provision),
          { project: fx.project, session: session(id), userId: USER },
          baseOpts(),
        );
      expect(back()).toMatchObject({ status: 409, error: 'move_in_progress' });
      expect(provision).not.toHaveBeenCalled();

      finishTeardown();
      await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));
      expect(existsSync(fx.clone)).toBe(false);
      expect(getSessionWorktreeLockOwner(id)).toBeNull();
    });

    it('never overwrites commits on the git host that the Hub worktree lacks', () => {
      // Another checkout pushed to the session branch first.
      git(fx.clone, 'push', fx.hub, `HEAD:refs/heads/${fx.branch}`);
      const other = mkdtempSync(path.join(os.tmpdir(), 'session-move-other-'));
      git(other, 'clone', '--branch', fx.branch, fx.hub, '.');
      git(other, 'config', 'user.email', 't@example.com');
      git(other, 'config', 'user.name', 't');
      writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
      git(other, 'add', '.');
      git(other, 'commit', '-m', 'theirs');
      git(other, 'push', 'origin', fx.branch);
      const remoteTip = git(fx.hub, 'rev-parse', `refs/heads/${fx.branch}`);
      // The Hub worktree diverged (a rewritten commit).
      git(fx.clone, 'commit', '--amend', '-m', 'rewritten');
      git(fx.clone, 'remote', 'set-url', 'origin', fx.hub);

      const args = buildMovePushArgs(fx.branch, git(fx.clone, 'rev-parse', 'HEAD'));
      expect(args.some((a) => a.startsWith('--force') || a.startsWith('+'))).toBe(false);
      expect(() => git(fx.clone, ...args)).toThrow();
      expect(git(fx.hub, 'rev-parse', `refs/heads/${fx.branch}`)).toBe(remoteTip);
    });

    it('keeps the session on the Hub when a file is saved while the machine fetches', async () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      let movingDuringFetch = false;
      vi.spyOn(registry, 'requestAdopt').mockImplementation(async () => {
        movingDuringFetch = sessionMoveInFlight(id);
        // A save that got through while the machine was fetching.
        writeFileSync(path.join(fx.clone, 'saved-mid-move.txt'), 'edit\n');
        return { ok: true };
      });
      const removeWorktree = vi.fn();

      start(id, {
        ...baseOpts(),
        removeWorktree,
        pushHubBranch: async (a) => {
          git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
        },
      });
      await vi.waitFor(() => expect(lastNote(id)).toContain('Move to Laptop failed'));

      expect(movingDuringFetch).toBe(true);
      expect(lastNote(id)).toContain('changed while the session was moving');
      expect(desktopRunnerTarget(session(id))).toBeNull();
      expect(session(id).worktree_path).toBe(fx.clone);
      expect(existsSync(path.join(fx.clone, 'saved-mid-move.txt'))).toBe(true);
      expect(removeWorktree).not.toHaveBeenCalled();
    });

    it('keeps the Hub worktree when something wrote to it after the switch', async () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      const removeWorktree = vi.fn();
      start(id, {
        ...baseOpts(),
        removeWorktree,
        // A shell still writing while the runtime is torn down.
        teardownHubRuntime: async () => {
          writeFileSync(path.join(fx.clone, 'late.txt'), 'late\n');
        },
        pushHubBranch: async (a) => {
          git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
        },
      });
      await vi.waitFor(() => expect(lastNote(id)).toContain('The Hub kept its copy'));
      await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));

      expect(desktopRunnerTarget(session(id))).not.toBeNull();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(existsSync(path.join(fx.clone, 'late.txt'))).toBe(true);
    });

    describe('with a resolver that reads the live row, as in production', () => {
      // After the switch the row names no worktree, so the resolver answers
      // with the project checkout, a different folder from the clone.
      let projectCheckout: string;
      const install = () =>
        setSessionWorktreeIoResolver(async (sessionId) => {
          const row = session(sessionId);
          return new HostWorktreeIo(row?.worktree_path || projectCheckout);
        });
      afterEach(() => setSessionWorktreeIoResolver(null));

      it('keeps a clone written to after the switch even when the project checkout looks clean', async () => {
        connectRunner(registry, fx);
        const id = createHubSession(fx.clone, fx.branch);
        install();
        const removeWorktree = vi.fn();
        start(id, {
          ...baseOpts(),
          removeWorktree,
          teardownHubRuntime: async () => {
            // The project checkout sits on exactly the moved commit, clean.
            projectCheckout = mkdtempSync(path.join(os.tmpdir(), 'session-move-project-'));
            git(projectCheckout, 'clone', '--branch', fx.branch, fx.hub, '.');
            writeFileSync(path.join(fx.clone, 'late.txt'), 'late\n');
          },
          pushHubBranch: async (a) => {
            git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
          },
        });
        await vi.waitFor(() => expect(lastNote(id)).toContain('The Hub kept its copy'));
        await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));
        expect(removeWorktree).not.toHaveBeenCalled();
        expect(existsSync(path.join(fx.clone, 'late.txt'))).toBe(true);
      });

      it('removes a clean clone even though the project checkout is on another branch', async () => {
        connectRunner(registry, fx);
        const id = createHubSession(fx.clone, fx.branch);
        projectCheckout = mkdtempSync(path.join(os.tmpdir(), 'session-move-project-'));
        git(projectCheckout, 'clone', fx.hub, '.');
        install();
        start(id, {
          ...baseOpts(),
          pushHubBranch: async (a) => {
            git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
          },
        });
        await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));
        expect(desktopRunnerTarget(session(id))).not.toBeNull();
        expect(existsSync(fx.clone)).toBe(false);
        expect(lastNote(id)).not.toContain('The Hub kept its copy');
      });
    });

    it("refuses to push onto the PR target the session inherits from its card's epic", async () => {
      const { sent } = connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      // session.pr_base_branch is null; the epic names the clone's branch as its target.
      vi.spyOn(stmts.getKanbanCardBySession, 'get').mockImplementation(((sid: string) =>
        sid === id
          ? { id: 'card-1', session_id: id, pr_base_branch: null, epic_id: 'epic-1' }
          : undefined) as never);
      vi.spyOn(stmts.getKanbanEpic, 'get').mockImplementation(((eid: string) =>
        eid === 'epic-1' ? { id: 'epic-1', pr_base_branch: fx.branch } : undefined) as never);
      const pushHubBranch = vi.fn();

      start(id, { ...baseOpts(), pushHubBranch });
      await vi.waitFor(() => expect(lastNote(id)).toContain('Move to Laptop failed'));

      expect(lastNote(id)).toContain('the branch its work would merge into');
      expect(pushHubBranch).not.toHaveBeenCalled();
      expect(sent.some((f) => f.type === 'adopt-branch')).toBe(false);
      vi.restoreAllMocks();
    });

    it("protects a card's inherited PR target when the machine pushes for a move to the Hub", async () => {
      const { sent } = connectRunner(registry, fx, { noFolder: () => true });
      const id = createDesktopSession(null);
      vi.spyOn(stmts.getKanbanCardBySession, 'get').mockImplementation(((sid: string) =>
        sid === id
          ? { id: 'card-1', session_id: id, pr_base_branch: 'release/2.3', epic_id: null }
          : undefined) as never);
      startMoveToHub(
        deps(vi.fn().mockRejectedValue(new Error('stop here'))),
        { project: fx.project, session: session(id), userId: USER },
        baseOpts(),
      );
      await vi.waitFor(() => expect(sent.some((f) => f.type === 'push-branch')).toBe(true));
      const push = sent.find((f) => f.type === 'push-branch') as Extract<
        HubToRunnerFrame,
        { type: 'push-branch' }
      >;
      expect(push.protectedBranches).toEqual(['main', 'release/2.3']);
      await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));
      vi.restoreAllMocks();
    });

    it('refuses a session that works in the shared project folder, committed or dirty', () => {
      const { sent } = connectRunner(registry, fx);
      for (const dirty of [false, true]) {
        const id = uuidv4();
        // use_worktree = 0: the session's turns run in the project folder.
        stmts.createSession.run(id, 'agent-dev', 'In place', 'claude-code', 'sonnet', 0, 0, 1);
        if (dirty) writeFileSync(path.join(fx.clone, `loose-${id}.txt`), 'x\n');
        expect(start(id, baseOpts())).toMatchObject({
          status: 400,
          error: 'shared_folder',
          message: expect.stringContaining('project folder'),
        });
        expect(desktopRunnerTarget(session(id))).toBeNull();
        expect(sessionMoveInFlight(id)).toBe(false);
      }
      expect(sent).toEqual([]);
    });

    it("refuses a sidebar session that works in its parent's checkout", () => {
      connectRunner(registry, fx);
      const id = createHubSession(null, null);
      getDb().prepare('UPDATE sessions SET sidebar_parent_id = ? WHERE id = ?').run('parent', id);
      expect(start(id, baseOpts())).toMatchObject({ status: 400, error: 'shared_folder' });
    });

    it('classifies where a Hub session works', () => {
      expect(
        hubWorkspaceOf({ worktree_path: '/w', use_worktree: 1, sidebar_parent_id: null }),
      ).toEqual({ kind: 'worktree', path: '/w' });
      expect(
        hubWorkspaceOf({ worktree_path: null, use_worktree: 1, sidebar_parent_id: null }),
      ).toEqual({ kind: 'unopened', checkoutBranch: null });
      expect(
        hubWorkspaceOf({
          worktree_path: null,
          use_worktree: 1,
          sidebar_parent_id: null,
          worktree_checkout_branch: 'feat/picked',
        }),
      ).toEqual({ kind: 'unopened', checkoutBranch: 'feat/picked' });
      expect(
        hubWorkspaceOf({ worktree_path: null, use_worktree: 0, sidebar_parent_id: null }).kind,
      ).toBe('shared');
    });

    it('refuses while a background shell runs in the session', () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      const shells = {
        getBackgroundShellRuntime: () => ({
          stopBySessionId: async () => 0,
          listRunning: () => [{ id: 'sh1', session_id: id, status: 'running' }],
        }),
      };
      const res = startMoveToMachine(
        { ...deps(), ...shells } as unknown as RouteDeps,
        {
          project: fx.project,
          session: session(id),
          userId: USER,
          machineId: MACHINE,
          agentRole: null,
          workflowProject: false,
        },
        baseOpts(),
      );
      expect(res).toMatchObject({ status: 409, error: 'background_shell_running' });
      expect(sessionMoveInFlight(id)).toBe(false);
    });

    it('refuses a session with advisors, which a machine cannot run, and keeps it on the Hub', () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      stmts.addSessionAgent.run(uuidv4(), id, 'agent-advisor', null, null, id);

      expect(start(id, baseOpts())).toMatchObject({
        status: 400,
        error: 'cannot_run_on_machine',
        message: expect.stringContaining('Advisors'),
      });
      expect(desktopRunnerTarget(session(id))).toBeNull();
      expect(existsSync(fx.clone)).toBe(true);
    });

    it('keeps the session on the Hub when an advisor is added while it moves', async () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      const pushHubBranch = vi.fn(async (a: { worktreePath: string; branch: string }) => {
        stmts.addSessionAgent.run(uuidv4(), id, 'agent-advisor', null, null, id);
        git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
      });

      expect(start(id, { ...baseOpts(), pushHubBranch }).ok).toBe(true);
      await vi.waitFor(() => expect(lastNote(id)).toContain('Move to Laptop failed'));

      expect(lastNote(id)).toContain('Advisors');
      expect(desktopRunnerTarget(session(id))).toBeNull();
      expect(session(id).worktree_path).toBe(fx.clone);
      expect(existsSync(fx.clone)).toBe(true);
    });

    it('holds the worktree lock for the whole move and refuses while other work holds it', async () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);

      expect(tryAcquireSessionWorktreeLock(id, 'push')).toBe(true);
      expect(start(id, baseOpts())).toMatchObject({ status: 409, error: 'worktree_busy' });
      releaseSessionWorktreeLock(id, 'push');

      beginTurnTail(id);
      expect(start(id, baseOpts())).toMatchObject({ status: 409, error: 'turn_running' });
      endTurnTail(id);

      let releasePush!: () => void;
      const pushHubBranch = vi.fn(
        (a: { worktreePath: string; branch: string }) =>
          new Promise<void>((resolve) => {
            releasePush = () => {
              git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
              resolve();
            };
          }),
      );
      expect(start(id, { ...baseOpts(), pushHubBranch }).ok).toBe(true);
      await vi.waitFor(() => expect(pushHubBranch).toHaveBeenCalled());
      // A branch switch or Finalize step arriving mid-move cannot take the checkout.
      expect(getSessionWorktreeLockOwner(id)).toBe('session-move');
      expect(tryAcquireSessionWorktreeLock(id, 'branch-switch')).toBe(false);
      releasePush();
      await vi.waitFor(() => expect(sessionMoveToMachineInFlight(id)).toBe(false));
      expect(existsSync(fx.clone)).toBe(false);
      expect(getSessionWorktreeLockOwner(id)).toBeNull();
    });

    it('refuses before any work: not the owner, offline, not linked, too old, already there', () => {
      const id = createHubSession(fx.clone, fx.branch);
      expect(start(id, baseOpts(), 'someone-else')).toMatchObject({ status: 403 });
      expect(start(id, baseOpts(), null)).toMatchObject({ status: 403 });
      expect(start(id, baseOpts())).toMatchObject({ error: 'desktop_runner_offline' });

      const unlinked = connectRunner(registry, fx, { linked: false });
      expect(start(id, baseOpts())).toMatchObject({ error: 'not_linked' });
      unlinked.reg.unregister();

      const fresh = new DesktopRunnerRegistry();
      registry = fresh;
      connectRunner(fresh, fx, { capabilities: ['session-handoff'] });
      expect(start(id, baseOpts())).toMatchObject({ error: 'desktop_runner_unsupported' });

      const onMachine = createDesktopSession(null);
      expect(start(onMachine, baseOpts())).toMatchObject({ error: 'already_on_machine' });
      expect(sessionMoveToMachineInFlight(id)).toBe(false);
    });
  });

  describe('to the Hub', () => {
    it('adopts the pushed branch without starting Finalize', async () => {
      connectRunner(registry, fx);
      const id = createDesktopSession('session-abc');
      const headSha = git(fx.clone, 'rev-parse', 'HEAD');
      const startFinalize = vi.fn();
      const provision = vi.fn(async (sessionId: string) => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'session-move-ws-'));
        const branch = session(sessionId).worktree_checkout_branch!;
        git(dir, 'clone', '--branch', branch, fx.hub, '.');
        stmts.updateSessionWorktreePath.run(dir, branch, sessionId);
        return dir;
      });

      const res = startMoveToHub(
        deps(provision),
        { project: fx.project, session: session(id), userId: USER },
        { ...baseOpts(), startFinalize: startFinalize as never },
      );
      expect(res.ok).toBe(true);
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).toBeNull());

      const row = session(id);
      expect(row.worktree_branch).toBe(fx.branch);
      expect(git(row.worktree_path!, 'rev-parse', 'HEAD')).toBe(headSha);
      expect(lastNote(id)).toContain('Moved to the Hub from Laptop');
      expect(startFinalize).not.toHaveBeenCalled();
    });

    it('moves a session the machine says never opened a folder', async () => {
      const { sent } = connectRunner(registry, fx, { noFolder: () => true });
      const id = createDesktopSession(null);
      const provision = vi.fn(async (sessionId: string) => {
        stmts.updateSessionWorktreePath.run('/tmp/x', 'agent-hub/agent-dev/new', sessionId);
        return '/tmp/x';
      });

      const res = startMoveToHub(
        deps(provision),
        { project: fx.project, session: session(id), userId: USER },
        baseOpts(),
      );
      expect(res.ok).toBe(true);
      await vi.waitFor(() => expect(provision).toHaveBeenCalledWith(id));
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).toBeNull());
      expect(session(id).use_worktree).toBe(1);
      // Asked first, and asked again right before the switch.
      expect(sent.filter((f) => f.type === 'push-branch')).toHaveLength(2);
    });

    it('refuses when the machine cannot be asked: offline or too old', () => {
      const id = createDesktopSession(null);
      const provision = vi.fn();
      const move = () =>
        startMoveToHub(
          deps(provision),
          { project: fx.project, session: session(id), userId: USER },
          baseOpts(),
        );
      expect(move()).toMatchObject({ error: 'desktop_runner_offline' });
      connectRunner(registry, fx, { capabilities: ['session-worktree'] });
      expect(move()).toMatchObject({ error: 'desktop_runner_unsupported' });
      expect(provision).not.toHaveBeenCalled();
      expect(desktopRunnerTarget(session(id))).not.toBeNull();
    });

    it('keeps the machine folder closed while the Hub provisions, and aborts if one appears', async () => {
      let machineHasFolder = false;
      connectRunner(registry, fx, {
        capabilities: ['session-handoff', 'session-worktree', 'preview'],
        noFolder: () => !machineHasFolder,
      });
      const id = createDesktopSession(null);
      let finishProvision!: () => void;
      const provision = vi.fn(
        (sessionId: string) =>
          new Promise<string>((resolve) => {
            finishProvision = () => {
              stmts.updateSessionWorktreePath.run('/tmp/hub-x', 'agent-hub/agent-dev/x', sessionId);
              resolve('/tmp/hub-x');
            };
          }),
      );
      startMoveToHub(
        deps(provision),
        { project: fx.project, session: session(id), userId: USER },
        baseOpts(),
      );
      await vi.waitFor(() => expect(provision).toHaveBeenCalled());

      // Opening the terminal on the machine now never reaches it.
      const ptyOpen = {
        type: 'pty-open' as const,
        sessionId: id,
        remoteProjectId: fx.project.id,
        cols: 80,
        rows: 24,
      };
      expect(registry.sendPty(USER, MACHINE, ptyOpen)).toBe(false);

      // The machine's own Code mode (not through the Hub) opened a folder, and
      // its report has not reached the Hub: only asking the machine finds it.
      machineHasFolder = true;
      finishProvision();
      await vi.waitFor(() => expect(lastNote(id)).toContain('Move to the Hub failed'));
      expect(lastNote(id)).toContain('opened a folder for this session');
      expect(desktopRunnerTarget(session(id))).not.toBeNull();
      expect(session(id).worktree_path).toBeNull();
      await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));
      // Released: the terminal opens again.
      expect(registry.sendPty(USER, MACHINE, ptyOpen)).toBe(true);
    });

    it('keeps the session on the machine when the Hub cannot create its worktree', async () => {
      connectRunner(registry, fx, { noFolder: () => true });
      const id = createDesktopSession(null);
      const provision = vi.fn().mockRejectedValue(new Error('clone failed'));

      startMoveToHub(
        deps(provision),
        { project: fx.project, session: session(id), userId: USER },
        baseOpts(),
      );
      await vi.waitFor(() =>
        expect(lastNote(id)).toContain('Move to the Hub failed: clone failed'),
      );

      expect(desktopRunnerTarget(session(id))).not.toBeNull();
      expect(session(id).use_worktree).toBe(0);
      expect(session(id).worktree_path).toBeNull();
      expect(session(id).worktree_checkout_branch).toBeNull();
    });

    it('brings a session moved to a machine back on its branch when no turn ran there', async () => {
      connectRunner(registry, fx);
      const id = createHubSession(fx.clone, fx.branch);
      const headSha = git(fx.clone, 'rev-parse', 'HEAD');
      startMoveToMachine(
        deps(),
        {
          project: fx.project,
          session: session(id),
          userId: USER,
          machineId: MACHINE,
          agentRole: null,
          workflowProject: false,
        },
        {
          ...baseOpts(),
          pushHubBranch: async (a) => {
            git(a.worktreePath, 'push', fx.hub, `HEAD:refs/heads/${a.branch}`);
          },
        },
      );
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).not.toBeNull());
      await vi.waitFor(() => expect(sessionMoveToMachineInFlight(id)).toBe(false));

      const provision = vi.fn(async (sessionId: string) => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'session-move-back-'));
        const branch = session(sessionId).worktree_checkout_branch!;
        git(dir, 'clone', '--branch', branch, fx.hub, '.');
        stmts.updateSessionWorktreePath.run(dir, branch, sessionId);
        return dir;
      });
      startMoveToHub(
        deps(provision),
        { project: fx.project, session: session(id), userId: USER },
        baseOpts(),
      );
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).toBeNull());

      const row = session(id);
      expect(row.worktree_branch).toBe(fx.branch);
      expect(git(row.worktree_path!, 'rev-parse', 'HEAD')).toBe(headSha);
    });

    it('pushes the machine folder even when the Hub never got its report', async () => {
      // Moved to the machine, then a folder opened there whose report was lost.
      connectRunner(registry, fx);
      const id = createDesktopSession(null);
      stmts.setSessionRunnerWorkspace.run(fx.branch, null, id);
      const headSha = git(fx.clone, 'rev-parse', 'HEAD');
      const provision = vi.fn(async (sessionId: string) => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'session-move-lost-'));
        const branch = session(sessionId).worktree_checkout_branch!;
        git(dir, 'clone', '--branch', branch, fx.hub, '.');
        stmts.updateSessionWorktreePath.run(dir, branch, sessionId);
        return dir;
      });
      startMoveToHub(
        deps(provision),
        { project: fx.project, session: session(id), userId: USER },
        baseOpts(),
      );
      await vi.waitFor(() => expect(desktopRunnerTarget(session(id))).toBeNull());
      // The machine's newer commit came along, not the branch the Hub once pushed.
      expect(git(session(id).worktree_path!, 'rev-parse', 'HEAD')).toBe(headSha);
    });

    it('refuses a moved session whose machine is offline instead of assuming it is unopened', () => {
      const id = createDesktopSession(null);
      stmts.setSessionRunnerWorkspace.run(fx.branch, null, id);
      const provision = vi.fn();
      expect(
        startMoveToHub(
          deps(provision),
          { project: fx.project, session: session(id), userId: USER },
          baseOpts(),
        ),
      ).toMatchObject({ status: 409, error: 'desktop_runner_offline' });
      expect(provision).not.toHaveBeenCalled();
    });

    it('refuses a Hub session, another user, and an offline machine', () => {
      const hub = createHubSession(null, null);
      const move = (id: string, userId: string | null) =>
        startMoveToHub(deps(), { project: fx.project, session: session(id), userId }, baseOpts());
      expect(move(hub, USER)).toMatchObject({ error: 'already_on_hub' });
      const id = createDesktopSession('session-abc');
      expect(move(id, 'someone-else')).toMatchObject({ status: 403 });
      expect(move(id, USER)).toMatchObject({ error: 'desktop_runner_offline' });
    });
  });
});
