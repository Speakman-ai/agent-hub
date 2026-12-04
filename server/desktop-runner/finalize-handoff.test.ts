/**
 * Finalize on a desktop-run session: the machine pushes, the Hub adopts the
 * branch into the same session id and starts Finalize. A real registry with
 * a fake runner transport, and a temp bare repo standing in for the Hub git
 * host. Finalize itself is a mock.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import type { KanbanCardRow, MessageRow, Project, RouteDeps, SessionRow } from '../types.js';
import type { BranchOrigin } from '../session-handoff-origin.js';
import { desktopRunComposerBlock } from '../../shared/utils/desktopRunSession.js';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import {
  desktopHandoffInFlight,
  desktopRunnerTarget,
  desktopTurnDecision,
  releaseDesktopHandoff,
} from './session-runner.js';
import { runDesktopFinalizeHandoff, startDesktopFinalizeHandoff } from './finalize-handoff.js';

const stmts = getStmts();
const USER = 'user-handoff';

// A test run inside an Agent Hub session inherits that session's git guard,
// which refuses the fake machine's push.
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
const MACHINE = 'machine-1';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

interface Fixture {
  hub: string;
  laptop: string;
  branch: string;
  project: Project;
}

/** A bare "Hub" repo with main, and a laptop clone on a session branch one commit ahead. */
function makeRepos(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'desktop-handoff-'));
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
  const laptop = path.join(root, 'laptop');
  git(root, 'clone', hub, laptop);
  git(laptop, 'config', 'user.email', 't@example.com');
  git(laptop, 'config', 'user.name', 't');
  const branch = 'feat/laptop-work';
  git(laptop, 'checkout', '-b', branch);
  writeFileSync(path.join(laptop, 'work.txt'), 'done\n');
  git(laptop, 'add', '.');
  git(laptop, 'commit', '-m', 'work');
  const project = {
    id: `p-${uuidv4().slice(0, 8)}`,
    name: 'P',
    cwd: path.join(root, 'project'),
    githubRepo: 'owner/repo',
    agents: [],
  } as unknown as Project;
  return { hub, laptop, branch, project };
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

type RunnerBehavior = 'push' | 'dirty' | 'claim-without-pushing' | 'silent';

/** Register a fake desktop app whose `push-branch` answer is `behavior`. */
function connectRunner(
  registry: DesktopRunnerRegistry,
  fx: Fixture,
  behavior: () => RunnerBehavior,
  capabilities: Array<'session-handoff'> = ['session-handoff'],
): { reg: RunnerRegistration; sent: HubToRunnerFrame[] } {
  const sent: HubToRunnerFrame[] = [];
  let reg!: RunnerRegistration;
  reg = registry.register(
    {
      userId: USER,
      machineId: MACHINE,
      machineName: 'Laptop',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: fx.project.id, folderName: 'app' }],
      capabilities,
    },
    {
      send(frame) {
        sent.push(frame);
        if (frame.type !== 'push-branch') return true;
        const { requestId, sessionId } = frame;
        setImmediate(() => {
          const mode = behavior();
          if (mode === 'silent') return;
          if (mode === 'dirty') {
            reg.handleFrame({
              type: 'push-result',
              requestId,
              sessionId,
              ok: false,
              code: 'dirty',
              message: 'app has 1 uncommitted change.',
            });
            return;
          }
          // Push whatever the laptop has checked out, refusing protected
          // branches the way the local server does.
          const branch = git(fx.laptop, 'rev-parse', '--abbrev-ref', 'HEAD');
          if (frame.protectedBranches.includes(branch)) {
            reg.handleFrame({
              type: 'push-result',
              requestId,
              sessionId,
              ok: false,
              code: 'protected_branch',
              message: `app is on ${branch}, the branch this work would merge into.`,
            });
            return;
          }
          const headSha = git(fx.laptop, 'rev-parse', 'HEAD');
          if (mode === 'push') git(fx.laptop, 'push', fx.hub, `${headSha}:refs/heads/${branch}`);
          reg.handleFrame({
            type: 'push-result',
            requestId,
            sessionId,
            ok: true,
            branch,
            headSha,
          });
        });
        return true;
      },
      close() {},
    },
  );
  return { reg, sent };
}

function createDesktopSession(): string {
  const id = uuidv4();
  stmts.createSession.run(id, 'agent-dev', 'Laptop work', 'claude-code', 'sonnet', 0, 0, 1);
  stmts.setSessionDesktopRunner.run(MACHINE, 'Laptop', id);
  stmts.setSessionRunnerWorkspace.run('feat/laptop-work', 'session-abc', id);
  getDb()
    .prepare('UPDATE sessions SET engine_session_id = ? WHERE id = ?')
    .run('laptop-resume', id);
  return id;
}

const session = (id: string) => stmts.getSession.get(id) as SessionRow;
const messages = (id: string) =>
  getDb()
    .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid')
    .all(id) as MessageRow[];

const ROUTING_COLUMNS = [
  'runner_kind',
  'runner_machine_id',
  'runner_machine_name',
  'runner_branch',
  'runner_worktree_name',
  'engine_session_id',
  'use_worktree',
  'worktree_path',
  'worktree_branch',
  'worktree_checkout_branch',
] as const;
const routing = (id: string) =>
  Object.fromEntries(ROUTING_COLUMNS.map((c) => [c, session(id)[c as keyof SessionRow]]));

/** Clone the bare repo onto the session's chosen branch, like the Hub's provisioning. */
function provisionFrom(fx: Fixture, opts: { wrongBranch?: boolean } = {}) {
  const made: string[] = [];
  const fn = vi.fn(async (sessionId: string) => {
    const row = session(sessionId);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'desktop-handoff-ws-'));
    made.push(dir);
    const branch = opts.wrongBranch ? 'main' : row.worktree_checkout_branch!;
    git(dir, 'clone', '--branch', branch, fx.hub, '.');
    stmts.updateSessionWorktreePath.run(dir, branch, sessionId);
    return dir;
  });
  return { fn, made };
}

describe('desktop Finalize hand-off', () => {
  let fx: Fixture;
  let registry: DesktopRunnerRegistry;
  let broadcast: ReturnType<typeof vi.fn>;
  let startFinalize: ReturnType<typeof vi.fn>;
  let queueCleanup: ReturnType<typeof vi.fn>;
  // Whether the row was already adopted when the laptop cleanup was queued.
  let adoptedWhenQueued: boolean[];
  const card = { id: 'card-1' } as KanbanCardRow;

  const deps = (provision?: (id: string) => Promise<string>) =>
    ({
      stmts,
      broadcast,
      activeProcesses: new Map(),
      provisionSessionWorkspace: provision,
    }) as unknown as RouteDeps;

  const run = (sessionId: string, provision?: (id: string) => Promise<string>) =>
    runDesktopFinalizeHandoff(
      deps(provision),
      {
        project: fx.project,
        card,
        session: session(sessionId),
        userId: USER,
        target: desktopRunnerTarget(session(sessionId))!,
        pushTarget: 'origin',
      },
      {
        registry,
        startFinalize: startFinalize as never,
        originFor: async () => bareOrigin(fx.hub),
        // The real remover only deletes under the workspaces root.
        removeWorktree: async (dir: string) => rmSync(dir, { recursive: true, force: true }),
        queueCleanup: queueCleanup as never,
        pushTimeoutMs: 2_000,
      },
    );

  beforeEach(() => {
    fx = makeRepos();
    registry = new DesktopRunnerRegistry();
    broadcast = vi.fn();
    startFinalize = vi.fn().mockResolvedValue({ ok: true, runId: 'run-1', status: 'queued' });
    adoptedWhenQueued = [];
    queueCleanup = vi.fn((row: SessionRow) => {
      adoptedWhenQueued.push(desktopRunnerTarget(session(row.id)) === null);
      return 'cleanup-1';
    });
  });

  afterEach(() => {
    // A hand-off that did not adopt the session never touches the laptop.
    if (startFinalize.mock.calls.length === 0) expect(queueCleanup).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('adopts the pushed branch into the same session id and starts Finalize', async () => {
    connectRunner(registry, fx, () => 'push');
    const id = createDesktopSession();
    const provision = provisionFrom(fx);
    const headSha = git(fx.laptop, 'rev-parse', 'HEAD');

    await run(id, provision.fn);

    const row = session(id);
    expect(desktopRunnerTarget(row)).toBeNull();
    expect(row.runner_machine_name).toBe('Laptop');
    expect(row.runner_branch).toBeNull();
    // The laptop CLI's resume id does not carry over; the next Hub turn replays history.
    expect(row.engine_session_id).toBeNull();
    expect(row.worktree_branch).toBe(fx.branch);
    expect(git(row.worktree_path!, 'rev-parse', 'HEAD')).toBe(headSha);
    // The laptop worktree goes only after the flip, named from the row before it.
    expect(queueCleanup).toHaveBeenCalledTimes(1);
    expect(queueCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ id, runner_kind: 'desktop', runner_worktree_name: 'session-abc' }),
      'handoff',
      { pushedSha: headSha, remoteProjectId: fx.project.id },
    );
    expect(adoptedWhenQueued).toEqual([true]);

    const note = messages(id).at(-1)!;
    expect(note.role).toBe('system');
    expect(note.content).toContain('Forwarded to the Hub from Laptop');
    expect(note.content).toContain(fx.branch);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session-updated',
        session: expect.objectContaining({ id }),
      }),
    );

    expect(startFinalize).toHaveBeenCalledTimes(1);
    const [, args] = startFinalize.mock.calls[0];
    expect(args).toMatchObject({ triggerSource: 'ui_button', allowPushedHead: true });
    expect(args.session.id).toBe(id);
    expect(args.session.runner_kind).toBeNull();

    // From here on the session is Hub-run: a browser or phone may send.
    expect(desktopRunComposerBlock(row, null)).toBeNull();
  });

  it('names the default branch in the push request, so a laptop on it pushes nothing', async () => {
    const { sent } = connectRunner(registry, fx, () => 'push');
    git(fx.laptop, 'checkout', '-q', 'main');
    writeFileSync(path.join(fx.laptop, 'direct.txt'), 'unreviewed\n');
    git(fx.laptop, 'add', '.');
    git(fx.laptop, 'commit', '-q', '-m', 'on main');
    const hubMainBefore = git(fx.hub, 'rev-parse', 'refs/heads/main');
    const id = createDesktopSession();
    const before = routing(id);

    await run(id, provisionFrom(fx).fn);

    const request = sent.find((f) => f.type === 'push-branch');
    expect(request).toMatchObject({ protectedBranches: ['main'] });
    expect(git(fx.hub, 'rev-parse', 'refs/heads/main')).toBe(hubMainBefore);
    expect(routing(id)).toEqual(before);
    expect(startFinalize).not.toHaveBeenCalled();
    expect(messages(id).at(-1)!.content).toContain('the branch this work would merge into');
  });

  it('leaves the session desktop-run when the machine refuses (uncommitted changes)', async () => {
    connectRunner(registry, fx, () => 'dirty');
    const id = createDesktopSession();
    const before = routing(id);
    const provision = provisionFrom(fx);

    await run(id, provision.fn);

    expect(routing(id)).toEqual(before);
    expect(provision.fn).not.toHaveBeenCalled();
    expect(startFinalize).not.toHaveBeenCalled();
    const last = messages(id).at(-1)!;
    expect(last.content).toContain('Hand-off to the Hub failed');
    expect(last.content).toContain('uncommitted');
    expect(last.content).toContain('still runs on Laptop');
  });

  it('leaves the session untouched when the machine is offline', async () => {
    const id = createDesktopSession();
    const before = routing(id);

    await run(id, provisionFrom(fx).fn);

    expect(routing(id)).toEqual(before);
    expect(startFinalize).not.toHaveBeenCalled();
    expect(messages(id).at(-1)!.content).toContain('not connected');
  });

  it('leaves the session untouched when the branch never reached the Hub', async () => {
    connectRunner(registry, fx, () => 'claim-without-pushing');
    const id = createDesktopSession();
    const before = routing(id);

    await run(id, provisionFrom(fx).fn);

    expect(routing(id)).toEqual(before);
    expect(startFinalize).not.toHaveBeenCalled();
    expect(messages(id).at(-1)!.content).toContain('is not on the test Hub');
  });

  it('times out a machine that never answers', async () => {
    connectRunner(registry, fx, () => 'silent');
    const id = createDesktopSession();
    const before = routing(id);

    await run(id, provisionFrom(fx).fn);

    expect(routing(id)).toEqual(before);
    expect(messages(id).at(-1)!.content).toContain('did not finish the push in time');
  });

  it('removes a Hub worktree made before adoption failed and restores the row', async () => {
    connectRunner(registry, fx, () => 'push');
    const id = createDesktopSession();
    const before = routing(id);
    const provision = provisionFrom(fx, { wrongBranch: true });

    await run(id, provision.fn);

    expect(provision.made).toHaveLength(1);
    expect(existsSync(provision.made[0])).toBe(false);
    expect(routing(id)).toEqual(before);
    expect(startFinalize).not.toHaveBeenCalled();
    expect(messages(id).at(-1)!.content).toContain('instead of the pushed branch');
  });
});

describe('starting the desktop hand-off', () => {
  let fx: Fixture;
  let registry: DesktopRunnerRegistry;
  const card = { id: 'card-1' } as KanbanCardRow;
  const deps = (active = new Map()) =>
    ({ stmts, broadcast: vi.fn(), activeProcesses: active }) as unknown as RouteDeps;
  const start = (
    sessionId: string,
    over: Partial<{ userId: string | null; clientMachineId: string | null }> = {},
    active?: Map<string, unknown>,
  ) =>
    startDesktopFinalizeHandoff(
      deps(active),
      {
        project: fx.project,
        card,
        session: session(sessionId),
        userId: USER,
        clientMachineId: MACHINE,
        ...over,
      },
      {
        registry,
        ownerOf: () => USER,
        startFinalize: vi
          .fn()
          .mockResolvedValue({ ok: true, runId: 'r', status: 'queued' }) as never,
        originFor: async () => bareOrigin(fx.hub),
        pushTimeoutMs: 50,
      },
    );

  beforeEach(() => {
    fx = makeRepos();
    registry = new DesktopRunnerRegistry();
  });

  it('refuses callers other than the owner, and clicks from another device', () => {
    connectRunner(registry, fx, () => 'silent');
    const id = createDesktopSession();
    expect(start(id, { userId: 'someone-else' })).toMatchObject({ ok: false, status: 403 });
    expect(start(id, { userId: null })).toMatchObject({ ok: false, status: 403 });
    expect(start(id, { clientMachineId: null })).toMatchObject({
      ok: false,
      status: 409,
      error: 'desktop_run_wrong_machine',
    });
  });

  it('refuses an offline machine and an app too old to push', () => {
    const id = createDesktopSession();
    expect(start(id)).toMatchObject({ ok: false, error: 'desktop_runner_offline' });
    connectRunner(registry, fx, () => 'silent', []);
    expect(start(id)).toMatchObject({
      ok: false,
      status: 409,
      error: 'desktop_runner_unsupported',
    });
  });

  it('refuses while a turn runs, and a second hand-off while one is under way', () => {
    connectRunner(registry, fx, () => 'silent');
    const id = createDesktopSession();
    expect(start(id, {}, new Map([[id, {}]]))).toMatchObject({ error: 'turn_running' });

    const first = start(id);
    expect(first.ok).toBe(true);
    expect(desktopHandoffInFlight(id)).toBe(true);
    expect(start(id)).toMatchObject({ ok: false, error: 'handoff_in_progress' });
    expect(messages(id).at(-1)!.content).toContain('Laptop is pushing its branch');
    releaseDesktopHandoff(id);
  });

  it('refuses a project with no git host to push to', () => {
    connectRunner(registry, fx, () => 'silent');
    fx.project = { ...fx.project, githubRepo: undefined } as Project;
    const id = createDesktopSession();
    expect(start(id)).toMatchObject({ ok: false, status: 400, error: 'no_git_host' });
  });
});

describe('automated senders on a desktop-run session', () => {
  it('stay refused until the hand-off clears the runner target', () => {
    const target = { kind: 'desktop' as const, machineId: MACHINE, machineName: 'Laptop' };
    expect(
      desktopTurnDecision(
        target,
        USER,
        {
          senderUserId: null,
          fromServer: true,
          fromQueue: false,
          finalizeInternal: true,
          source: { kind: 'finalize-automation', actingForUserId: null },
        },
        { online: true, automatedTurnsAllowed: true },
      ),
    ).toMatchObject({ action: 'refuse', code: 'unattributed' });
  });
});
