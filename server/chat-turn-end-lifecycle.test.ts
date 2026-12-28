/**
 * What a chat turn guarantees when its CLI closes, driven through the real
 * `handleChat` with a mocked CLI process:
 *
 * - a stopped or interrupted run saves its partial reply and settles the
 *   session before the queue drains, and never runs the ReAct actions or the
 *   continuation its partial reply asked for;
 * - an auto-review session is completed on its terminal turn, not while a
 *   ReAct continuation is still pending, and an errored one ends as an error.
 */
import './test/setup.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter, once } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import type { ActiveChatProcess } from './active-chat-process.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getStmts } from './db.js';
import { buildRunCancelledSystemMessage } from './process-termination.js';
import { clearReactChainCancel } from './react-chain-cancel.js';
import { cancelSessionChatRun } from './session-chat-cancel.js';
import type { Agent, EnrichedAgent, Project, SessionRow } from './types.js';

const FAKE_CLI = '/fake-cli/agent';

class FakeCli extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = undefined;
  signals: string[] = [];

  say(text: string): void {
    this.stdout.write(
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`,
    );
  }

  /** Close like Node does (after stdio ends) and wait for the close handling. */
  async close(code: number | null, signal: NodeJS.Signals | null = null): Promise<void> {
    const drained = Promise.all([once(this.stdout, 'end'), once(this.stderr, 'end')]);
    this.stdout.end();
    this.stderr.end();
    await drained;
    this.emit('exit', code, signal);
    await Promise.all(this.listeners('close').map((listener) => listener(code, signal)));
  }
}

const clis: FakeCli[] = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      const cli = new FakeCli();
      clis.push(cli);
      setImmediate(() => cli.emit('spawn'));
      return cli;
    }),
  };
});

// The fake has no pid, so record the signal instead of signalling a real group.
vi.mock('./process-groups.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./process-groups.js')>()),
  killProcessGroup: (proc: unknown, signal: string) => {
    (proc as FakeCli).signals.push(signal);
  },
}));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
}));

const testPrefix = `turn-end-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-reviewer`;
const projectId = `${testPrefix}-project`;
const agent = {
  id: agentId,
  name: 'Turn-end Reviewer',
  engine: 'claude-code',
  role: 'reviewer',
} as Agent;
let project: Project;
let tmpRoot: string;

// Auto-review completion looks the reviewer up in the project model itself.
vi.mock('./project-model.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./project-model.js')>();
  return {
    ...actual,
    findAgent: (id: string) => (id === agentId ? { project, agent } : actual.findAgent(id)),
  };
});

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'turn-end-'));
  project = {
    id: projectId,
    name: 'Turn-end project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    gitHost: 'agenthub',
    agents: [agent],
  } as Project;
});
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  clis.length = 0;
});

/** A reply whose ReAct action loads context, so the Hub continues the chain. */
const REACT_REPLY = `Let me check first.\n<agenthub:react>${JSON.stringify({
  actions: [{ tool: 'design', op: 'render', html: '<h1>context</h1>' }],
})}</agenthub:react>`;

interface SettledView {
  processRegistered: boolean;
  activeTask: boolean;
  state: string | null | undefined;
  replies: string[];
  cancelLines: string[];
  sawInterrupted: boolean;
}

function startHarness(sessionName: string) {
  const sessionId = `${testPrefix}-s-${randomUUID().slice(0, 8)}`;
  const stmts = getStmts();
  stmts.createSession.run(sessionId, agentId, sessionName, 'claude-code', 'auto', 0, 0, 1);

  const broadcasts: Array<Record<string, unknown>> = [];
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const session = () => stmts.getSession.get(sessionId) as SessionRow & { state?: string | null };
  const contents = (role: string) =>
    (stmts.getMessages.all(sessionId) as Array<{ role: string; content: string }>)
      .filter((m) => m.role === role)
      .map((m) => m.content);
  const view = (): SettledView => ({
    processRegistered: activeProcesses.has(sessionId),
    activeTask: stmts.getActiveTask.get(sessionId) !== undefined,
    state: session().state,
    replies: contents('assistant'),
    cancelLines: contents('system'),
    sawInterrupted: broadcasts.some((b) => b.type === 'interrupted'),
  });

  /** What the next queued turn would find, recorded at every drain. */
  const drains: SettledView[] = [];
  const renderDesign = vi.fn(async () => ({
    ok: true as const,
    imageBase64: 'iVBORw0KGgo=',
    mime: 'image/png' as const,
  }));
  const deps: ChatHandlerDeps = {
    broadcast: (msg: unknown) => {
      broadcasts.push(msg as Record<string, unknown>);
    },
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) =>
      id === agentId
        ? ({
            ...agent,
            projectId,
            cwd: tmpRoot,
            ahw: tmpRoot,
            workspace: tmpRoot,
          } as unknown as EnrichedAgent)
        : null,
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    drainQueue: () => {
      drains.push(view());
    },
    renderDesign,
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  const { handleChat } = createChatHandler(deps);
  return {
    sessionId,
    broadcasts,
    activeProcesses,
    drains,
    renderDesign,
    session,
    view,
    handleChat,
    send: (content: string, extra: { interrupt?: boolean } = {}) =>
      handleChat(null, { type: 'chat', agentId, sessionId, content, ...extra }),
  };
}

async function nthCli(n: number): Promise<FakeCli> {
  await vi.waitFor(() => expect(clis.length).toBeGreaterThanOrEqual(n), { timeout: 10_000 });
  return clis[n - 1];
}

/** Long enough for a wrongly scheduled continuation to reach the CLI. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

describe('a cancelled chat run', () => {
  const stops = [
    {
      name: 'Stop',
      reason: 'user_cancel' as const,
      stop: async (h: ReturnType<typeof startHarness>) => {
        cancelSessionChatRun({
          sessionId: h.sessionId,
          activeProcesses: h.activeProcesses,
          scheduleEscalation: () => undefined,
        });
      },
    },
    {
      // Unlike Stop, an interrupt does not cancel the ReAct chain, so only the
      // termination handling keeps the interrupted reply from continuing.
      name: 'interrupt',
      reason: 'chat_interrupt' as const,
      stop: async (h: ReturnType<typeof startHarness>) => {
        await h.send('Do this instead.', { interrupt: true });
        // The interrupt also drains on its own; let that pass before the close.
        await vi.waitFor(() => expect(h.drains).toHaveLength(1));
      },
    },
  ];

  let sessionId: string | null = null;
  afterEach(() => {
    if (!sessionId) return;
    clearReactChainCancel(sessionId);
    getStmts().clearSessionQueue.run(sessionId);
  });

  it.each(stops)(
    'settles the session before draining the queue, and does not continue ($name)',
    async ({ reason, stop }) => {
      const h = startHarness('cancel test');
      sessionId = h.sessionId;
      await h.send('Start the work.');
      const cli = await nthCli(1);
      cli.say(REACT_REPLY);
      expect(h.view()).toMatchObject({ processRegistered: true, activeTask: true });
      expect(h.session().state).toBe('working');

      await stop(h);
      expect(cli.signals).toEqual(['SIGTERM']);
      // Only what the close itself does counts from here on.
      h.drains.length = 0;
      h.broadcasts.length = 0;
      await cli.close(null, 'SIGTERM');
      await settle();

      expect(h.drains).toHaveLength(1);
      expect(h.drains[0]).toMatchObject({
        processRegistered: false,
        activeTask: false,
        replies: [expect.stringContaining('Let me check first.')],
        cancelLines: [buildRunCancelledSystemMessage(reason)],
        sawInterrupted: true,
      });
      expect(h.drains[0].state).toBeTruthy();
      expect(h.drains[0].state).not.toBe('working');
      expect(h.broadcasts).toContainEqual(
        expect.objectContaining({ type: 'session_state', sessionId: h.sessionId }),
      );
      expect(h.renderDesign).not.toHaveBeenCalled();
      expect(clis).toHaveLength(1);
    },
  );
});

describe('auto-review completion at turn end', () => {
  let nextPr = 1;

  async function startReview() {
    const prNumber = nextPr++;
    const stmts = getStmts();
    const now = Date.now();
    stmts.insertPullRequest.run(
      randomUUID(),
      projectId,
      prNumber,
      'A change',
      '',
      `feature-${prNumber}`,
      'main',
      'deadbeef',
      'someone',
      now,
      now,
    );
    const h = startHarness(`[Review PR #${prNumber}] external push @ deadbeef`);
    const taskId = randomUUID();
    stmts.insertBackgroundTask.run(taskId, h.sessionId, agentId, 'Review it.');
    await h.send('Review it.');
    return {
      ...h,
      archived: () => !!h.session().deleted_at,
      archiveEvents: () => h.broadcasts.filter((b) => b.type === 'session_deleted').length,
      taskStatus: () => (stmts.getBackgroundTask.get(taskId) as { status: string }).status,
      taskEvents: () => h.broadcasts.filter((b) => b.type === 'task_complete').map((b) => b.status),
      reviews: () =>
        stmts.listPullRequestReviewsForPr.all(projectId, prNumber) as Array<{
          state: string;
          body: string;
        }>,
    };
  }

  /** First turn asks for context; resolves once its continuation is running. */
  async function startReviewWithContinuation() {
    const review = await startReview();
    const first = await nthCli(1);
    first.say(REACT_REPLY);
    await first.close(0);
    const second = await nthCli(2);
    expect(review.renderDesign).toHaveBeenCalledTimes(1);
    expect(review.archived()).toBe(false);
    expect(review.archiveEvents()).toBe(0);
    return { review, second };
  }

  it('keeps the session until the pending ReAct continuation has finished', async () => {
    const { review, second } = await startReviewWithContinuation();
    second.say('Looks good.');
    await second.close(0);

    expect(review.archived()).toBe(true);
    expect(review.archiveEvents()).toBe(1);
    expect(review.reviews()).toEqual([]);
    expect(clis).toHaveLength(2);
  });

  it('still reports the failure on the PR when the continuation fails', async () => {
    const { review, second } = await startReviewWithContinuation();
    await second.close(1);

    expect(review.reviews()).toEqual([
      expect.objectContaining({
        state: 'commented',
        body: expect.stringContaining('Auto-review failed'),
      }),
    ]);
    expect(review.archived()).toBe(true);
  });

  it('completes the background task as an error when the turn had output and an error', async () => {
    const review = await startReview();
    const cli = await nthCli(1);
    cli.say('Partial review.');
    await cli.close(1);

    expect(review.taskStatus()).toBe('error');
    expect(review.taskEvents()).toEqual(['error']);
    expect(review.reviews()).toHaveLength(1);
    expect(review.archived()).toBe(true);
  });
});
