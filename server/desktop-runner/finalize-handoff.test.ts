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
import { desktopRunComposerState } from '../../shared/utils/desktopRunSession.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import {
  desktopHandoffInFlight,
  desktopRunnerTarget,
  desktopTurnDecision,
  releaseDesktopHandoff,
} from './session-runner.js';
import {
  restartDesktopFinalizeForRuling,
  runDesktopFinalizeHandoff,
  desktopAutomationRefusal,
  startDesktopFinalizeForAutomation,
  startDesktopFinalizeHandoff,
} from './finalize-handoff.js';
import { desktopFinalizeInFlight, releaseDesktopFinalize } from '../finalize/desktop-finalize.js';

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
  capabilities: DesktopRunnerCapability[] = ['session-handoff'],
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

    // From here on the session is Hub-run: anyone who can see it sends as usual.
    expect(desktopRunComposerState(row, { clientMachineId: null, viewerUserId: 'bob' })).toEqual({
      block: null,
      note: null,
    });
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

  it("keeps a laptop worker's Finalize wait when the hand-off fails, and clears it once adopted", async () => {
    const clearWait = vi.spyOn(stmts.setKanbanCardMachineWait, 'run');
    connectRunner(registry, fx, () => 'dirty');
    const failed = createDesktopSession();
    await run(failed, provisionFrom(fx).fn);
    // The worker stays on the machine, still done and still off the machine's cap.
    expect(clearWait).not.toHaveBeenCalled();

    registry = new DesktopRunnerRegistry();
    connectRunner(registry, fx, () => 'push');
    const adopted = createDesktopSession();
    await run(adopted, provisionFrom(fx).fn);
    expect(clearWait).toHaveBeenCalledWith(null, null, 'card-1');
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

describe('desktop Finalize on the machine first', () => {
  let fx: Fixture;
  let registry: DesktopRunnerRegistry;
  const card = { id: 'card-1' } as KanbanCardRow;
  const LOCAL: DesktopRunnerCapability[] = ['session-handoff', 'review-turn', 'finalize-local'];

  beforeEach(() => {
    fx = makeRepos();
    registry = new DesktopRunnerRegistry();
  });

  function startWith(
    sessionId: string,
    runLocal: ReturnType<typeof vi.fn>,
    extra: {
      mode?: 'full' | 'review' | 'checks';
      provision?: (id: string) => Promise<string>;
      reviewerEngine?: { engine: string; remember: boolean };
      clientMachineId?: string | null;
    } = {},
    startFinalize = vi.fn().mockResolvedValue({ ok: true, runId: 'hub-run', status: 'queued' }),
  ) {
    return startDesktopFinalizeHandoff(
      {
        stmts,
        broadcast: vi.fn(),
        activeProcesses: new Map(),
        provisionSessionWorkspace: extra.provision,
      } as unknown as RouteDeps,
      {
        project: fx.project,
        card,
        session: session(sessionId),
        userId: USER,
        clientMachineId: extra.clientMachineId === undefined ? MACHINE : extra.clientMachineId,
        mode: extra.mode,
        ...(extra.reviewerEngine ? { reviewerEngine: extra.reviewerEngine } : {}),
      },
      {
        registry,
        ownerOf: () => USER,
        startFinalize: startFinalize as never,
        originFor: async () => bareOrigin(fx.hub),
        removeWorktree: async (dir: string) => rmSync(dir, { recursive: true, force: true }),
        queueCleanup: vi.fn() as never,
        pushTimeoutMs: 2_000,
        runLocal: runLocal as never,
      },
    );
  }

  it('passes the engine picked with Review with another engine to the machine run', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = createDesktopSession();
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    startWith(id, runLocal, { reviewerEngine: { engine: 'claude-code', remember: true } });
    await vi.waitFor(() => expect(runLocal).toHaveBeenCalled());
    expect(runLocal.mock.calls[0][1]).toMatchObject({
      reviewerEngine: { engine: 'claude-code', remember: true },
    });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
  });

  it('lets the owner pick a review engine from another device, but nothing else', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = createDesktopSession();
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    expect(startWith(id, runLocal, { clientMachineId: null })).toMatchObject({
      ok: false,
      error: 'desktop_run_wrong_machine',
    });
    expect(
      startWith(id, runLocal, {
        clientMachineId: null,
        mode: 'checks',
        reviewerEngine: { engine: 'claude-code', remember: false },
      }),
    ).toMatchObject({ ok: false, error: 'desktop_run_wrong_machine' });
    expect(
      startWith(id, runLocal, {
        clientMachineId: null,
        reviewerEngine: { engine: 'claude-code', remember: false },
      }),
    ).toMatchObject({ ok: true, local: true });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(runLocal).toHaveBeenCalledTimes(1);
  });

  it('starts Finalize on the machine without handing off when the app can run it', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = createDesktopSession();
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    const started = startWith(id, runLocal);
    expect(started).toMatchObject({ ok: true, local: true });
    expect(desktopFinalizeInFlight(id)).toBe(true);
    expect(startWith(id, runLocal)).toMatchObject({ ok: false, error: 'finalize_in_progress' });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(runLocal).toHaveBeenCalledTimes(1);
    expect(runLocal.mock.calls[0][1]).toMatchObject({
      ownerUserId: USER,
      mode: 'full',
      triggerSource: 'ui_button',
    });
    // Still desktop-run: nothing was pushed or adopted.
    expect(desktopRunnerTarget(session(id))).not.toBeNull();
    expect(messages(id).at(-1)!.content).toContain('Finalize is running on Laptop');
  });

  it('keeps a review-only press on the machine', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = createDesktopSession();
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    startWith(id, runLocal, { mode: 'review' });
    await vi.waitFor(() => expect(runLocal).toHaveBeenCalled());
    expect(runLocal.mock.calls[0][1]).toMatchObject({ mode: 'review' });
    releaseDesktopFinalize(id);
  });

  it('hands off first, as before, for an app that cannot run Finalize there', () => {
    connectRunner(registry, fx, () => 'silent', ['session-handoff']);
    const id = createDesktopSession();
    const runLocal = vi.fn();
    expect(startWith(id, runLocal)).toMatchObject({ ok: true });
    expect(runLocal).not.toHaveBeenCalled();
    expect(desktopHandoffInFlight(id)).toBe(true);
    expect(messages(id).at(-1)!.content).toContain(
      'cannot run Finalize reviews on the machine, so the Hub reviews it',
    );
    releaseDesktopHandoff(id);
  });

  it('after approval, pushes, adopts and starts the Hub run with the approval', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = createDesktopSession();
    const provision = provisionFrom(fx);
    const headSha = git(fx.laptop, 'rev-parse', 'HEAD');
    const startFinalize = vi
      .fn()
      .mockResolvedValue({ ok: true, runId: 'hub-run', status: 'queued' });
    const runLocal = vi.fn(async (_deps: unknown, _args: unknown, opts: { handoff: Function }) => {
      // The session is still local while the machine reviews.
      expect(desktopRunnerTarget(session(id))).not.toBeNull();
      await opts.handoff({ approvalRunId: 'local-run', headSha });
      return { kind: 'handed_off' };
    });
    startWith(id, runLocal, { provision: provision.fn }, startFinalize);
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));

    expect(desktopRunnerTarget(session(id))).toBeNull();
    expect(startFinalize).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ localApprovalRunId: 'local-run', allowPushedHead: true }),
    );
    const forwarded = messages(id).find((m) => m.content.includes('Forwarded to the Hub'))!;
    expect(forwarded.content).toContain('which is starting checks');
    expect(JSON.parse(forwarded.metadata!)).toMatchObject({
      desktopHandoff: { approvalRunId: 'local-run', headSha },
    });
    expect(desktopHandoffInFlight(id)).toBe(false);
  });

  it.each(['manual', 'merge'] as const)(
    'keeps a checks-only press checks-only on the Hub at %s',
    async (level) => {
      connectRunner(registry, fx, () => 'push', LOCAL);
      const id = createDesktopSession();
      getDb().prepare('UPDATE sessions SET finalize_automation = ? WHERE id = ?').run(level, id);
      const provision = provisionFrom(fx);
      const startFinalize = vi
        .fn()
        .mockResolvedValue({ ok: true, runId: 'hub-run', status: 'queued' });
      const runLocal = vi.fn();
      expect(
        startWith(id, runLocal, { mode: 'checks', provision: provision.fn }, startFinalize),
      ).toMatchObject({ ok: true });
      expect(runLocal).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(desktopHandoffInFlight(id)).toBe(false));
      expect(startFinalize).toHaveBeenCalledTimes(1);
      expect(startFinalize.mock.calls[0][1]).toMatchObject({
        mode: 'checks',
        localApprovalRunId: null,
        allowPushedHead: true,
      });
    },
  );

  it('starts a full Hub run when an older app hands off first', async () => {
    connectRunner(registry, fx, () => 'push', ['session-handoff']);
    const id = createDesktopSession();
    const provision = provisionFrom(fx);
    const startFinalize = vi
      .fn()
      .mockResolvedValue({ ok: true, runId: 'hub-run', status: 'queued' });
    startWith(id, vi.fn(), { provision: provision.fn }, startFinalize);
    await vi.waitFor(() => expect(desktopHandoffInFlight(id)).toBe(false));
    expect(startFinalize.mock.calls[0][1]).toMatchObject({
      mode: 'full',
      localApprovalRunId: null,
    });
  });

  it('runs Finalize on the machine again after a ruling, acting for the owner', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = createDesktopSession();
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    const result = restartDesktopFinalizeForRuling(
      { stmts, broadcast: vi.fn() } as unknown as RouteDeps,
      { project: fx.project, card, session: session(id) },
      { registry, ownerOf: () => USER, runLocal: runLocal as never },
    );
    expect(result).toMatchObject({ ok: true, status: 'finalizing_local' });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(runLocal.mock.calls[0][1]).toMatchObject({
      ownerUserId: USER,
      mode: 'full',
      triggerSource: 'agent_block',
    });
  });
});

describe('Finalize automation on a desktop-run session', () => {
  let fx: Fixture;
  let registry: DesktopRunnerRegistry;
  const card = { id: 'card-1' } as KanbanCardRow;
  const LOCAL: DesktopRunnerCapability[] = ['session-handoff', 'review-turn', 'finalize-local'];

  beforeEach(() => {
    fx = makeRepos();
    registry = new DesktopRunnerRegistry();
  });

  function automatedSession(level: string, setBy: string | null): string {
    const id = createDesktopSession();
    getDb()
      .prepare(
        'UPDATE sessions SET finalize_automation = ?, finalize_automation_set_by = ? WHERE id = ?',
      )
      .run(level, setBy, id);
    return id;
  }

  function start(id: string, runLocal: ReturnType<typeof vi.fn>, extra: object = {}) {
    return startDesktopFinalizeForAutomation(
      { stmts, broadcast: vi.fn(), activeProcesses: new Map() } as unknown as RouteDeps,
      { project: fx.project, card, session: session(id) },
      {
        registry,
        ownerOf: () => USER,
        originFor: async () => bareOrigin(fx.hub),
        runLocal: runLocal as never,
        ...extra,
      },
    );
  }

  it('starts the machine flow acting for the owner who set the level', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('merge', USER);
    const runLocal = vi.fn().mockResolvedValue({ kind: 'handed_off' });
    expect(start(id, runLocal)).toEqual({ ok: true });
    // A second turn end while the run is going does not start another.
    expect(start(id, runLocal)).toMatchObject({ ok: false, reason: 'busy' });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(runLocal).toHaveBeenCalledTimes(1);
    expect(runLocal.mock.calls[0][1]).toMatchObject({
      ownerUserId: USER,
      mode: 'full',
      triggerSource: 'agent_block',
      automated: true,
    });
  });

  it('never starts at Build', () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('manual', USER);
    const runLocal = vi.fn();
    expect(start(id, runLocal)).toMatchObject({ ok: false, reason: 'manual' });
    expect(runLocal).not.toHaveBeenCalled();
    expect(messages(id)).toHaveLength(0);
  });

  it('refuses a level someone else set, saying so once', () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('merge', 'someone-else');
    const runLocal = vi.fn();
    expect(start(id, runLocal)).toMatchObject({ ok: false, reason: 'level_not_owners' });
    expect(start(id, runLocal)).toMatchObject({ ok: false, reason: 'level_not_owners' });
    expect(runLocal).not.toHaveBeenCalled();
    const notes = messages(id).filter((m) => m.content.includes('someone other than its owner'));
    expect(notes).toHaveLength(1);
  });

  it('refuses a level nobody recorded setting', () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('push', null);
    expect(start(id, vi.fn())).toMatchObject({ ok: false, reason: 'level_not_owners' });
    expect(messages(id).at(-1)!.content).toContain('cannot tell that its owner set');
  });

  it("counts a dispatched worker's default level as the epic starter's", async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('merge', null);
    getDb().prepare('UPDATE sessions SET linked_epic_id = ? WHERE id = ?').run('epic-1', id);
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    const withEpic = (startedBy: string) => ({
      ...stmts,
      getKanbanEpic: { get: () => ({ id: 'epic-1', autonomous_enabled_by: startedBy }) },
      getKanbanCardBySession: { get: () => undefined },
    });
    const run = (startedBy: string) =>
      startDesktopFinalizeForAutomation(
        {
          stmts: withEpic(startedBy),
          broadcast: vi.fn(),
          activeProcesses: new Map(),
        } as unknown as RouteDeps,
        { project: fx.project, card, session: session(id) },
        {
          registry,
          ownerOf: () => USER,
          originFor: async () => bareOrigin(fx.hub),
          runLocal: runLocal as never,
        },
      );
    expect(run('another-user')).toMatchObject({ ok: false, reason: 'level_not_owners' });
    expect(run(USER)).toEqual({ ok: true });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(runLocal).toHaveBeenCalledTimes(1);
  });

  it('does not start when automated turns are switched off, and says so once', () => {
    const { reg } = connectRunner(registry, fx, () => 'push', LOCAL);
    reg.handleFrame({ type: 'runner-settings', automatedTurns: false });
    const id = automatedSession('merge', USER);
    const runLocal = vi.fn();
    expect(start(id, runLocal)).toMatchObject({ ok: false, reason: 'automation_off' });
    expect(start(id, runLocal)).toMatchObject({ ok: false, reason: 'automation_off' });
    expect(runLocal).not.toHaveBeenCalled();
    expect(messages(id).filter((m) => m.content.includes('turned off'))).toHaveLength(1);
  });

  it('refuses an app too old to run Finalize on the machine', () => {
    connectRunner(registry, fx, () => 'push', ['session-handoff']);
    const id = automatedSession('merge', USER);
    expect(start(id, vi.fn())).toMatchObject({
      ok: false,
      reason: 'desktop_runner_unsupported',
    });
  });

  it('starts while the machine is offline; the run waits for it', async () => {
    const id = automatedSession('merge', USER);
    const runLocal = vi.fn().mockResolvedValue({ kind: 'refused', reason: 'hold ran out' });
    expect(start(id, runLocal)).toEqual({ ok: true });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(runLocal.mock.calls[0][1]).toMatchObject({ automated: true });
  });

  it('records the Hub run after the hand-off as automation-started', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('merge', USER);
    const provision = provisionFrom(fx);
    const headSha = git(fx.laptop, 'rev-parse', 'HEAD');
    const startFinalize = vi
      .fn()
      .mockResolvedValue({ ok: true, runId: 'hub-run', status: 'queued' });
    const runLocal = vi.fn(async (_d: unknown, _a: unknown, opts: { handoff: Function }) => {
      await opts.handoff({ approvalRunId: 'local-run', headSha });
      return { kind: 'handed_off' };
    });
    startDesktopFinalizeForAutomation(
      {
        stmts,
        broadcast: vi.fn(),
        activeProcesses: new Map(),
        provisionSessionWorkspace: provision.fn,
      } as unknown as RouteDeps,
      { project: fx.project, card, session: session(id) },
      {
        registry,
        ownerOf: () => USER,
        originFor: async () => bareOrigin(fx.hub),
        runLocal: runLocal as never,
        startFinalize: startFinalize as never,
        removeWorktree: async (dir: string) => rmSync(dir, { recursive: true, force: true }),
        queueCleanup: vi.fn() as never,
        pushTimeoutMs: 2_000,
      },
    );
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(desktopRunnerTarget(session(id))).toBeNull();
    expect(startFinalize.mock.calls[0][1]).toMatchObject({
      triggerSource: 'agent_block',
      triggeredByUserId: USER,
      localApprovalRunId: 'local-run',
    });
  });

  it('does not push when automated turns were switched off before the hand-off', async () => {
    const { reg, sent } = connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('merge', USER);
    const headSha = git(fx.laptop, 'rev-parse', 'HEAD');
    const startFinalize = vi.fn();
    const runLocal = vi.fn(async (_d: unknown, _a: unknown, opts: { handoff: Function }) => {
      // The review approved; the machine reconnected with the switch off.
      reg.handleFrame({ type: 'runner-settings', automatedTurns: false });
      await opts.handoff({ approvalRunId: 'local-run', headSha });
      return { kind: 'handed_off' };
    });
    expect(start(id, runLocal, { startFinalize })).toEqual({ ok: true });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(sent.some((f) => f.type === 'push-branch')).toBe(false);
    expect(startFinalize).not.toHaveBeenCalled();
    expect(desktopRunnerTarget(session(id))).not.toBeNull();
    expect(messages(id).at(-1)!.content).toContain('automation did not push the branch');
  });

  it('hands the run a gate that rechecks the live session and machine', async () => {
    const { reg } = connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('review', USER);
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    expect(start(id, runLocal)).toEqual({ ok: true });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    const gate = (runLocal.mock.calls[0][1] as { automationGate: () => string | null })
      .automationGate;
    expect(gate()).toBeNull();
    // Another member raises the level while the run waits.
    getDb()
      .prepare(
        "UPDATE sessions SET finalize_automation = 'push', finalize_automation_set_by = ? WHERE id = ?",
      )
      .run('someone-else', id);
    expect(gate()).toContain('someone other than its owner');
    expect(
      desktopAutomationRefusal({ stmts }, id, { registry, ownerOf: () => USER }),
    ).toMatchObject({ reason: 'level_not_owners' });
    // The owner sets it back; then the machine's switch goes off.
    getDb()
      .prepare('UPDATE sessions SET finalize_automation_set_by = ? WHERE id = ?')
      .run(USER, id);
    expect(gate()).toBeNull();
    reg.handleFrame({ type: 'runner-settings', automatedTurns: false });
    expect(gate()).toContain('automated turns are turned off');
    // Lowered to Build: automation stops too.
    reg.handleFrame({ type: 'runner-settings', automatedTurns: true });
    getDb().prepare("UPDATE sessions SET finalize_automation = 'manual' WHERE id = ?").run(id);
    expect(gate()).toContain('at Build');
  });

  it('does not push when the level drops to Build and Review during the hand-off', async () => {
    const { sent } = connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('merge', USER);
    const headSha = git(fx.laptop, 'rev-parse', 'HEAD');
    const startFinalize = vi.fn();
    const runLocal = vi.fn(async (_d: unknown, _a: unknown, opts: { handoff: Function }) => {
      await opts.handoff({ approvalRunId: 'local-run', headSha });
      return { kind: 'handed_off' };
    });
    // The owner lowers the level while the hand-off resolves the origin.
    const originFor = async () => {
      getDb().prepare("UPDATE sessions SET finalize_automation = 'review' WHERE id = ?").run(id);
      return bareOrigin(fx.hub);
    };
    expect(start(id, runLocal, { startFinalize, originFor })).toEqual({ ok: true });
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    expect(sent.some((f) => f.type === 'push-branch')).toBe(false);
    expect(startFinalize).not.toHaveBeenCalled();
    expect(desktopRunnerTarget(session(id))).not.toBeNull();
    expect(messages(id).at(-1)!.content).toContain('Build and Review, which stops after review');
  });

  it('lets review steps go on at Build and Review but not a push', async () => {
    connectRunner(registry, fx, () => 'push', LOCAL);
    const id = automatedSession('review', USER);
    const runLocal = vi.fn().mockResolvedValue({ kind: 'approved_local' });
    start(id, runLocal);
    await vi.waitFor(() => expect(desktopFinalizeInFlight(id)).toBe(false));
    const gate = (runLocal.mock.calls[0][1] as { automationGate: (p?: boolean) => string | null })
      .automationGate;
    expect(gate()).toBeNull();
    expect(gate(true)).toContain('stops after review');
  });
});
