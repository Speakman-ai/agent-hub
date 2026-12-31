/**
 * The in-session reviewer on a desktop-run session: the turn goes to the
 * session's machine through the runner registry, never to a Hub CLI.
 *
 * A real `DesktopRunnerRegistry` is used with a fake transport that plays
 * the desktop app: it answers `review-diff` with a diff and a review `turn`
 * with stream events. The Hub spawn is a fake that fails the test if called.
 */
import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';

vi.mock('../per-user-cli-spawn.js', () => ({
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

import { getDb } from '../db.js';
import { reviewerTransportFor, runReviewerTurn } from './in-session-reviewer.js';
import { ReviewerModelUnavailableError } from './reviewer-provider-error.js';
import { ReviewerWorktreeUnreadableError } from './reviewer-read-access.js';
import { runReviewerDispatch } from './reviewer-dispatch.js';
import { DesktopReviewError } from './desktop-reviewer.js';
import { CODEX_LAUNCHER_DUMP } from '../../shared/utils/__fixtures__/codexLauncherDump.js';
import { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
  HubTurnFrame,
  ReviewDiffPayload,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { AppConfig, EnrichedAgent, KanbanCardRow, Project, SessionRow } from '../types.js';

const OWNER = 'user-1';
const MACHINE = 'mach-1';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

const card = {
  id: 'card-1',
  title: 'Machine review',
  description: '',
  session_id: 'sess-1',
} as unknown as KanbanCardRow;

const project = {
  id: 'proj-1',
  name: 'agent-hub',
  agents: [
    { id: 'lead-1', name: 'Lead', engine: 'claude-code', role: 'lead' },
    { id: 'rev-1', name: 'Reviewer', engine: 'claude-code', role: 'reviewer' },
  ],
} as unknown as Project;

const hubInputs = {
  baseSha: 'hubbase',
  headSha: 'hubhead',
  changedFiles: ['hub-only.ts'],
  unifiedDiff: 'diff --git a/hub-only.ts b/hub-only.ts\n',
};

const machineDiff: ReviewDiffPayload = {
  baseSha: BASE_SHA,
  headSha: HEAD_SHA,
  changedFiles: ['server/foo.ts'],
  unifiedDiff: 'diff --git a/server/foo.ts b/server/foo.ts\n+const x = 1;\n',
  omittedFileCount: 0,
  omittedFiles: [],
  severedPatch: false,
  diffDegraded: false,
  fileListUnavailable: false,
};

const desktopSession = {
  id: 'sess-1',
  agent_id: 'lead-1',
  worktree_path: null,
  owner_user_id: OWNER,
  runner_kind: 'desktop',
  runner_machine_id: MACHINE,
  runner_machine_name: 'Ryan MacBook',
  pr_base_branch: 'main',
  finalize_automation_set_by: OWNER,
} as unknown as SessionRow;

const config = {
  engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
  engineDefaultModels: { 'claude-code': 'claude-opus-4-8' },
  codexDangerBypass: true,
} as unknown as AppConfig;

const REPLY = `Looks mostly fine.

<agenthub:review-verdict>
{"verdict":"changes_requested","threads":[{"file_path":"server/foo.ts","line_start":1,"line_end":1,"body":"**[6/10]** x is unused"}]}
</agenthub:review-verdict>`;

interface Laptop {
  registry: DesktopRunnerRegistry;
  frames: HubToRunnerFrame[];
  connect(opts?: {
    capabilities?: DesktopRunnerCapability[];
    automatedTurns?: boolean;
    reviewerEngine?: string;
  }): void;
  /** Send a frame from the app, as its connection would. */
  fromApp(frame: Record<string, unknown>): void;
}

/**
 * A registry plus a fake desktop app. `onTurn` decides how the app answers a
 * turn; the default streams REPLY and finishes.
 */
function makeLaptop(
  onTurn?: (frame: HubTurnFrame, reply: (f: Record<string, unknown>) => void) => void,
): Laptop {
  const registry = new DesktopRunnerRegistry();
  const frames: HubToRunnerFrame[] = [];
  let reg: ReturnType<DesktopRunnerRegistry['register']> | null = null;
  const connect: Laptop['connect'] = (opts = {}) => {
    const reply = (f: Record<string, unknown>) => setImmediate(() => reg?.handleFrame(f as never));
    reg = registry.register(
      {
        userId: OWNER,
        machineId: MACHINE,
        machineName: 'Ryan MacBook',
        appVersion: '1.0.0',
        folders: [{ remoteProjectId: 'proj-1', folderName: 'agent-hub' }],
        capabilities: opts.capabilities ?? ['turn-access', 'review-turn'],
        ...(opts.automatedTurns === false ? { automatedTurns: false } : {}),
        ...(opts.reviewerEngine ? { reviewerEngine: opts.reviewerEngine } : {}),
      },
      {
        send: (frame) => {
          frames.push(frame);
          if (frame.type === 'review-diff') {
            reply({
              type: 'review-diff-result',
              requestId: frame.requestId,
              sessionId: frame.sessionId,
              ok: true,
              diff: machineDiff,
            });
          }
          if (frame.type === 'turn') {
            const t = frame;
            if (onTurn) onTurn(t, reply);
            else {
              reply({
                type: 'event',
                turnId: t.turnId,
                sessionId: t.sessionId,
                event: { type: 'stream', sessionId: t.sessionId, content: 'Looks mostly' },
              });
              reply({
                type: 'event',
                turnId: t.turnId,
                sessionId: t.sessionId,
                event: { type: 'review-reply', sessionId: t.sessionId, text: REPLY },
              });
              reply({ type: 'turn-done', turnId: t.turnId, sessionId: t.sessionId });
            }
          }
          return true;
        },
        close: () => {},
      },
    );
  };
  return { registry, frames, connect, fromApp: (f) => reg?.handleFrame(f as never) };
}

function hubSpawnThatMustNotRun(): typeof import('child_process').spawn {
  return (() => {
    throw new Error('the Hub spawned a reviewer CLI for a desktop-run session');
  }) as never;
}

/** A Hub spawn that streams `text` the way the Claude CLI does. */
function hubSpawnReplying(text: string): typeof import('child_process').spawn {
  return (() => {
    const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = null;
    proc.pid = undefined;
    proc.kill = () => true;
    setImmediate(() => {
      (proc.stdout as EventEmitter).emit(
        'data',
        Buffer.from(
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) +
            '\n' +
            JSON.stringify({ type: 'result', is_error: false }) +
            '\n',
        ),
      );
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as never;
}

function makeDeps(
  laptop: Laptop | null,
  opts: {
    session?: SessionRow;
    spawn?: typeof import('child_process').spawn;
    holdMs?: number;
  } = {},
) {
  const messages: Array<{ role: string; content: string; metadata: unknown }> = [];
  const notes: string[] = [];
  const details: Array<{ runId: string; detail: unknown }> = [];
  const deps = {
    stmts: {
      addSessionAgent: { run: vi.fn() },
      removeSessionAgent: { run: vi.fn() },
      getSessionAgents: { all: vi.fn(() => []) },
      addMessage: {
        run: vi.fn((_id: string, _s: string, role: string, content: string, ...rest: unknown[]) => {
          messages.push({ role, content, metadata: rest[3] });
        }),
      },
      touchSession: { run: vi.fn() },
      getSession: { get: vi.fn(() => ({ ...(opts.session ?? desktopSession) })) },
    } as never,
    broadcast: vi.fn(),
    getEnrichedAgent: vi.fn(
      () =>
        ({
          id: 'rev-1',
          name: 'Reviewer',
          engine: 'claude-code',
          role: 'reviewer',
          color: '#abc',
        }) as unknown as EnrichedAgent,
    ),
    buildEnrichedPrompt: () => 'REVIEWER-PROMPT',
    getClaudeBin: () => '/fake/claude',
    getCursorBin: () => '/fake/cursor',
    getGeminiBin: () => '/fake/gemini',
    getCodexBin: () => '/fake/codex',
    getGrokBin: () => '/fake/grok',
    getConfig: () => config,
    spawn: opts.spawn ?? hubSpawnThatMustNotRun(),
    readAccess: { check: async () => ({ mode: 'sandbox' as const, file: 'package.json' }) },
    probeAvailability: vi.fn(async () => {
      throw new Error('a machine review must not probe Hub engines');
    }),
    timeoutMs: 5_000,
    newId: () => 'msg-1',
    log: vi.fn(),
    ...(laptop
      ? {
          desktop: {
            registry: laptop.registry,
            postNote: (_sessionId: string, body: string) => notes.push(body),
            holdMs: opts.holdMs ?? 2_000,
            reportPhaseDetail: (runId: string, detail: unknown) => details.push({ runId, detail }),
          },
        }
      : {}),
  };
  return { deps, messages, notes, details };
}

const runArgs = {
  runId: 'run-1',
  worktreePath: '/hub/wt',
  card,
  project,
  inputs: hubInputs,
  sessionId: 'sess-1',
};

function turnFrames(laptop: Laptop): HubTurnFrame[] {
  return laptop.frames.filter((f): f is HubTurnFrame => f.type === 'turn');
}

describe('reviewerTransportFor', () => {
  it('sends desktop-run sessions to their machine and keeps others on the Hub', () => {
    expect(reviewerTransportFor(desktopSession)).toBe('desktop');
    expect(
      reviewerTransportFor({
        runner_kind: null,
        runner_machine_id: null,
        runner_machine_name: null,
      } as never),
    ).toBe('hub');
  });
});

describe('runReviewerTurn on a desktop-run session', () => {
  describe('after a commit on top of an approved one', () => {
    const ticket = { ...card, description: '- [ ] The archive can be restored' };
    const review = async (headSha: string) => {
      const laptop = makeLaptop();
      laptop.connect();
      const { deps } = makeDeps(laptop);
      const inputs = {
        ...hubInputs,
        headSha,
        approvedSha: 'feedc0de',
        changedFiles: ['seed/new.ts'],
        unifiedDiff: 'diff --git a/seed/new.ts b/seed/new.ts\n+new\n',
      };
      await runReviewerTurn(deps as never, { ...runArgs, card: ticket, inputs });
      return turnFrames(laptop)[0]!.review!;
    };

    it('reviews only that commit when the machine is on it', async () => {
      const { userPrompt, reviewCorpus } = await review(HEAD_SHA);
      expect(userPrompt).toContain('`feedc0de` (reviewed and approved');
      expect(userPrompt).not.toContain('The archive can be restored');
      expect(reviewCorpus).toContain('seed/new.ts');
      expect(reviewCorpus).not.toContain('server/foo.ts');
    });

    it('reviews the whole branch when the machine is on another commit', async () => {
      const { userPrompt, reviewCorpus } = await review('hubhead');
      expect(userPrompt).not.toContain('feedc0de');
      expect(userPrompt).toContain('The archive can be restored');
      expect(reviewCorpus).toContain('server/foo.ts');
      expect(reviewCorpus).not.toContain('seed/new.ts');
    });
  });

  it('runs the reviewer on the machine and records the verdict like a Hub review', async () => {
    const laptop = makeLaptop();
    laptop.connect();
    const { deps, messages } = makeDeps(laptop);

    const result = await runReviewerTurn(deps as never, runArgs);

    expect(result.verdict).toBe('changes_requested');
    expect(result.threads).toEqual([
      { file_path: 'server/foo.ts', line_start: 1, line_end: 1, body: '**[6/10]** x is unused' },
    ]);

    // The diff was computed on the machine against the session's base.
    const diffReq = laptop.frames.find((f) => f.type === 'review-diff');
    expect(diffReq).toMatchObject({
      sessionId: 'sess-1',
      remoteProjectId: 'proj-1',
      baseBranch: 'main',
    });

    const [turn] = turnFrames(laptop);
    expect(turn).toBeDefined();
    expect(turn!.agentId).toBe('rev-1');
    expect(turn!.engine).toBe('claude-code');
    // A separate conversation: never the session agent's resume id.
    expect(turn!.cliSessionId).toBeNull();
    expect(turn!.access).toEqual({
      readOnly: true,
      blockCodeMutationTools: true,
      blockGitWrites: true,
    });
    expect(turn!.automation).toEqual({ source: 'reviewer', actingForUserId: OWNER, ref: 'run-1' });
    // The prompt is the Hub's builder over the machine's diff, not the Hub's inputs.
    expect(turn!.review!.userPrompt).toContain(HEAD_SHA);
    expect(turn!.review!.userPrompt).not.toContain('hubhead');
    expect(turn!.review!.reviewCorpus).toContain('server/foo.ts');
    expect(turn!.review!.reviewCorpus).not.toContain('hub-only.ts');
    expect(turn!.systemPrompt).toContain('In-session Reviewer (read-only)');

    // The reply is in the timeline as the reviewer's message, with its source.
    const stored = messages.find((m) => m.role === 'assistant');
    expect(stored?.content).toBe('Looks mostly fine.');
    expect(JSON.parse(stored!.metadata as string)).toEqual({
      desktopTurnSource: { kind: 'reviewer', actingForUserId: OWNER, ref: 'run-1' },
    });
    // Streamed text reached the session as the reviewer's stream.
    expect(deps.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'stream', agentId: 'rev-1', content: 'Looks mostly' }),
    );
  });

  it('parses a runner reply exactly as the Hub path parses the same reply', async () => {
    const laptop = makeLaptop();
    laptop.connect();
    const onMachine = await runReviewerTurn(makeDeps(laptop).deps as never, runArgs);
    const onHub = await runReviewerTurn(
      makeDeps(null, {
        session: { ...desktopSession, runner_kind: null, runner_machine_id: null } as never,
        spawn: hubSpawnReplying(REPLY),
      }).deps as never,
      runArgs,
    );
    expect(onMachine).toEqual(onHub);
  });

  it('retries a reply without a verdict on the machine, not on the Hub', async () => {
    let calls = 0;
    const laptop = makeLaptop((t, reply) => {
      calls += 1;
      const text = calls === 1 ? 'I will read the files now.' : REPLY;
      reply({
        type: 'event',
        turnId: t.turnId,
        sessionId: t.sessionId,
        event: { type: 'review-reply', sessionId: t.sessionId, text },
      });
      reply({ type: 'turn-done', turnId: t.turnId, sessionId: t.sessionId });
    });
    laptop.connect();
    const result = await runReviewerTurn(makeDeps(laptop).deps as never, runArgs);
    expect(result.verdict).toBe('changes_requested');
    expect(turnFrames(laptop)).toHaveLength(2);
    expect(turnFrames(laptop)[1]!.review!.userPrompt).toContain('WITHOUT the required');
  });

  it('waits for an offline machine and runs when it reconnects', async () => {
    const laptop = makeLaptop();
    const { deps, notes } = makeDeps(laptop, { holdMs: 5_000 });
    const pending = runReviewerTurn(deps as never, runArgs);
    await new Promise((r) => setTimeout(r, 20));
    expect(notes[0]).toMatch(/^Waiting for Ryan MacBook: review automation will run/);
    expect(laptop.frames).toHaveLength(0);
    laptop.connect();
    const result = await pending;
    expect(result.verdict).toBe('changes_requested');
    expect(turnFrames(laptop)).toHaveLength(1);
  });

  it('gives up with a reason when the machine does not come back in time', async () => {
    const laptop = makeLaptop();
    const { deps, notes } = makeDeps(laptop, { holdMs: 30 });
    await expect(runReviewerTurn(deps as never, runArgs)).rejects.toMatchObject({
      code: 'hold_expired',
      message: expect.stringContaining('did not reconnect in time'),
    });
    expect(notes).toHaveLength(2);
  });

  describe('the Finalize run while the review waits for the machine', () => {
    it('says it waits by name, then clears when the machine reconnects', async () => {
      const laptop = makeLaptop();
      const { deps, details } = makeDeps(laptop, { holdMs: 5_000 });
      const pending = runReviewerTurn(deps as never, runArgs);
      await vi.waitFor(() => expect(details).toHaveLength(1));
      expect(details[0]).toEqual({
        runId: 'run-1',
        detail: expect.objectContaining({
          kind: 'waiting_for_machine',
          machine: 'Ryan MacBook',
          expiresAt: expect.any(String),
        }),
      });
      laptop.connect();
      await pending;
      expect(details.map((d) => d.detail)).toEqual([expect.anything(), null]);
    });

    it('shows the hold-expired reason when it gives up', async () => {
      const laptop = makeLaptop();
      const { deps, details } = makeDeps(laptop, { holdMs: 30 });
      await expect(runReviewerTurn(deps as never, runArgs)).rejects.toMatchObject({
        code: 'hold_expired',
      });
      expect(details.map((d) => d.detail)).toEqual([
        expect.objectContaining({ kind: 'waiting_for_machine' }),
        { kind: 'machine_hold_expired', machine: 'Ryan MacBook' },
      ]);
    });

    it('shows that automated turns are off instead of waiting', async () => {
      const laptop = makeLaptop();
      laptop.connect({ automatedTurns: false });
      const { deps, details } = makeDeps(laptop);
      await expect(runReviewerTurn(deps as never, runArgs)).rejects.toMatchObject({
        code: 'automation_off',
      });
      expect(details).toEqual([
        { runId: 'run-1', detail: { kind: 'machine_automation_off', machine: 'Ryan MacBook' } },
      ]);
    });
  });

  it('refuses when automated turns are switched off on the machine', async () => {
    const laptop = makeLaptop();
    laptop.connect({ automatedTurns: false });
    const { deps, notes } = makeDeps(laptop);
    const err = await runReviewerTurn(deps as never, runArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopReviewError);
    expect((err as DesktopReviewError).code).toBe('automation_off');
    expect((err as Error).message).toContain('automated turns are turned off');
    expect(notes).toEqual([(err as Error).message]);
    expect(laptop.frames).toHaveLength(0);
  });

  it('refuses automation someone other than the owner set up', async () => {
    const laptop = makeLaptop();
    laptop.connect();
    const { deps } = makeDeps(laptop);
    await expect(
      runReviewerTurn(deps as never, { ...runArgs, actingForUserId: 'someone-else' }),
    ).rejects.toMatchObject({ code: 'not_owners_automation' });
    expect(laptop.frames).toHaveLength(0);
  });

  it('asks for a desktop app update when the app cannot run reviews', async () => {
    const laptop = makeLaptop();
    laptop.connect({ capabilities: ['turn-access'] });
    const { deps } = makeDeps(laptop);
    await expect(runReviewerTurn(deps as never, runArgs)).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('too old to run reviews'),
    });
  });

  it('reports a reviewer engine missing on the machine without falling back to the Hub', async () => {
    const laptop = makeLaptop((t, reply) =>
      reply({
        type: 'turn-error',
        turnId: t.turnId,
        sessionId: t.sessionId,
        code: 'engine_unavailable',
        message: 'The reviewer uses claude-code, which is not installed on this computer.',
      }),
    );
    laptop.connect();
    const { deps } = makeDeps(laptop);
    await expect(runReviewerTurn(deps as never, runArgs)).rejects.toMatchObject({
      code: 'engine_unavailable',
      message: expect.stringContaining('claude-code, which is not installed'),
    });
    expect(deps.probeAvailability).not.toHaveBeenCalled();
    expect(turnFrames(laptop)).toHaveLength(1);
  });

  it('names the machine and the engine once when the reviewer engine cannot start there, with no internals', async () => {
    const laptop = makeLaptop((t, reply) =>
      reply({
        type: 'turn-error',
        turnId: t.turnId,
        sessionId: t.sessionId,
        code: 'engine_unavailable',
        message: 'Codex could not start on this computer.',
        engineFailure: {
          engine: 'codex-cli',
          kind: 'broken_install',
          ref: 'ab12cd34',
          usableEngines: ['claude-code'],
        },
      }),
    );
    laptop.connect();
    const { deps } = makeDeps(laptop);
    const err = (await runReviewerTurn(deps as never, runArgs).catch((e: unknown) => e)) as
      | DesktopReviewError
      | undefined;
    expect(err).toBeInstanceOf(DesktopReviewError);
    expect(err!.code).toBe('engine_unavailable');
    expect(err!.message).toBe(
      'Codex could not start on Ryan MacBook. Its install looks incomplete. Reinstall the Codex CLI on that computer, or run Finalize again with another review engine. Details are in the desktop app log (ref ab12cd34).',
    );
    expect(err!.engineFailure?.usableEngines).toEqual(['claude-code']);
    // Automated Finalize review: no Hub CLI and no other engine was tried.
    expect(deps.probeAvailability).not.toHaveBeenCalled();
    expect(turnFrames(laptop)).toHaveLength(1);
  });

  it('retries a machine review whose model is at capacity, on the machine, discarding the partial reply', async () => {
    let turns = 0;
    const laptop = makeLaptop((t, reply) => {
      turns++;
      if (turns === 1) {
        // Some text streamed, then the provider refused the rest.
        reply({
          type: 'event',
          turnId: t.turnId,
          sessionId: t.sessionId,
          event: { type: 'stream', sessionId: t.sessionId, content: 'Half a review' },
        });
        reply({
          type: 'turn-error',
          turnId: t.turnId,
          sessionId: t.sessionId,
          code: 'failed',
          message: 'Selected model is at capacity. Please try a different model.',
        });
        return;
      }
      reply({
        type: 'event',
        turnId: t.turnId,
        sessionId: t.sessionId,
        event: { type: 'review-reply', sessionId: t.sessionId, text: REPLY },
      });
      reply({ type: 'turn-done', turnId: t.turnId, sessionId: t.sessionId });
    });
    laptop.connect();
    const { deps, messages, details } = makeDeps(laptop);
    const sleep = vi.fn().mockResolvedValue(undefined);

    const result = await runReviewerTurn({ ...deps, sleep } as never, runArgs);

    expect(result.verdict).toBeDefined();
    expect(turnFrames(laptop)).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(deps.probeAvailability).not.toHaveBeenCalled();
    // One reviewer message, which says a partial attempt was dropped.
    const reviewer = messages.filter((m) => m.role === 'assistant');
    expect(reviewer).toHaveLength(1);
    expect(reviewer[0]!.content).toContain('partial output was discarded');
    expect(reviewer[0]!.content).not.toContain('Half a review');
    expect(details.map((d) => (d.detail as { kind?: string } | null)?.kind ?? null)).toEqual([
      'review_retry_wait',
      null,
    ]);
  });

  it('fails a machine review as model unavailable when the fallback engine cannot start there', async () => {
    const laptop = makeLaptop((t, reply) => {
      if (t.engine === 'claude-code') {
        reply({
          type: 'turn-error',
          turnId: t.turnId,
          sessionId: t.sessionId,
          code: 'failed',
          message: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
        });
        return;
      }
      reply({
        type: 'turn-error',
        turnId: t.turnId,
        sessionId: t.sessionId,
        code: 'engine_unavailable',
        message: 'Codex could not start on this computer.',
        engineFailure: { engine: 'codex-cli', kind: 'not_installed', ref: null },
      });
    });
    laptop.connect();
    const { deps } = makeDeps(laptop);
    deps.getEnrichedAgent = vi.fn(
      () =>
        ({
          id: 'rev-1',
          name: 'Reviewer',
          engine: 'claude-code',
          role: 'reviewer',
          reviewFallback: { engine: 'codex-cli', model: 'gpt-5.4' },
        }) as unknown as EnrichedAgent,
    );
    const sleep = vi.fn().mockResolvedValue(undefined);

    const err = await runReviewerTurn({ ...deps, sleep } as never, runArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewerModelUnavailableError);
    expect((err as Error).message).toContain('could not start on Ryan MacBook');
    expect(turnFrames(laptop).map((f) => f.engine)).toEqual([
      'claude-code',
      'claude-code',
      'codex-cli',
    ]);
  });

  it('runs a Finalize review with the engine picked for it and asks the machine to keep it', async () => {
    const laptop = makeLaptop();
    laptop.connect();
    const { deps } = makeDeps(laptop);
    await runReviewerTurn(
      deps as never,
      {
        ...runArgs,
        reviewerEngine: { engine: 'codex-cli', remember: true },
      } as never,
    ).catch(() => {});
    const [turn] = turnFrames(laptop);
    expect(turn!.engine).toBe('codex-cli');
    expect(turn!.review!.rememberEngine).toBe(true);
  });

  it('records the engine failure of a Finalize review on the run', async () => {
    const laptop = makeLaptop((t, reply) =>
      reply({
        type: 'turn-error',
        turnId: t.turnId,
        sessionId: t.sessionId,
        code: 'engine_unavailable',
        message: 'x',
        engineFailure: {
          engine: 'claude-code',
          kind: 'not_installed',
          usableEngines: ['codex-cli'],
        },
      }),
    );
    laptop.connect();
    const { deps, details } = makeDeps(laptop);
    await runReviewerTurn(deps as never, runArgs).catch(() => {});
    // Stored on the run, so every client can offer the engines that can start.
    expect(details.at(-1)).toEqual({
      runId: 'run-1',
      detail: {
        kind: 'review_engine_unavailable',
        machine: 'Ryan MacBook',
        engine: 'claude-code',
        failure: 'not_installed',
        usableEngines: ['codex-cli'],
        ref: null,
      },
    });
  });

  it('cuts a raw dump from an older app down to one line before it is shown', async () => {
    const laptop = makeLaptop((t, reply) =>
      reply({
        type: 'turn-error',
        turnId: t.turnId,
        sessionId: t.sessionId,
        code: 'failed',
        message: CODEX_LAUNCHER_DUMP,
      }),
    );
    laptop.connect();
    const { deps } = makeDeps(laptop);
    const err = (await runReviewerTurn(deps as never, runArgs).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('The review on Ryan MacBook failed: Error: spawn a local file ENOENT');
  });

  it("runs with the engine saved for the machine, at that engine's default model", async () => {
    const laptop = makeLaptop();
    laptop.connect({ reviewerEngine: 'codex-cli' });
    const { deps } = makeDeps(laptop);
    await runReviewerTurn(deps as never, runArgs as never).catch(() => {});
    const [turn] = turnFrames(laptop);
    expect(turn!.engine).toBe('codex-cli');
    expect(turn!.review!.rememberEngine).toBeUndefined();
  });

  it('refuses when this Hub has no machine transport wired', async () => {
    const { deps } = makeDeps(null);
    await expect(runReviewerTurn(deps as never, runArgs)).rejects.toBeInstanceOf(
      DesktopReviewError,
    );
  });

  it.each([
    ['after it streamed text', true, 1],
    ['before any sign of work', false, 0],
  ])('books a review that fails on the machine %s', async (_when, streams, booked) => {
    const laptop = makeLaptop((t, reply) => {
      const ids = { turnId: t.turnId, sessionId: t.sessionId };
      if (streams) {
        const event = { type: 'stream', sessionId: t.sessionId, content: 'Reading the diff' };
        reply({ type: 'event', ...ids, event });
      }
      reply({ type: 'turn-error', ...ids, code: 'automation_disabled', message: 'off' });
    });
    laptop.connect();
    const { deps } = makeDeps(laptop);
    const unpriced = () =>
      getDb()
        .prepare(
          `SELECT COUNT(*) FROM model_spend_turns
            WHERE session_id = 'sess-1' AND agent_id = 'rev-1' AND cost_usd IS NULL`,
        )
        .pluck()
        .get() as number;
    const before = unpriced();
    await expect(runReviewerTurn(deps as never, runArgs)).rejects.toThrow();
    expect(unpriced() - before).toBe(booked);
  });

  it('cancelling the review cancels the turn on the machine', async () => {
    const laptop = makeLaptop(() => {
      /* the CLI keeps running until cancelled */
    });
    laptop.connect();
    const listeners: Array<() => void> = [];
    const signal = {
      aborted: false,
      onAbort(l: () => void) {
        listeners.push(l);
        return () => {};
      },
    };
    const { deps } = makeDeps(laptop);
    const pending = runReviewerTurn(deps as never, { ...runArgs, signal });
    await new Promise((r) => setTimeout(r, 20));
    const [turn] = turnFrames(laptop);
    expect(turn).toBeDefined();
    signal.aborted = true;
    for (const l of listeners) l();
    expect(laptop.frames).toContainEqual({ type: 'cancel', turnId: turn!.turnId });
    // The app answers the cancel with a cancelled turn-done.
    laptop.fromApp({
      type: 'turn-done',
      turnId: turn!.turnId,
      sessionId: 'sess-1',
      cancelled: true,
    });
    await expect(pending).rejects.toThrow('cancelled');
  });
});

describe('runReviewerTurn for an on-demand review', () => {
  it('uses the diff and machine the caller prepared, labels the reply, and leaves the session slot free', async () => {
    const laptop = makeLaptop();
    laptop.connect({ capabilities: ['turn-access', 'review-turn', 'review-working-tree'] });
    const { deps, messages } = makeDeps(laptop);
    const activeProcesses = new Map();
    const prepared = {
      sessionId: 'sess-1',
      ownerUserId: OWNER,
      target: { kind: 'desktop' as const, machineId: MACHINE, machineName: 'Ryan MacBook' },
      remoteProjectId: 'proj-1',
      automation: { source: 'reviewer' as const, actingForUserId: OWNER, ref: 'odr-1' },
      engine: null,
      rememberEngine: false,
    };
    const workingTree = { ...machineDiff, headSha: 'c'.repeat(40) };

    const result = await runReviewerTurn({ ...(deps as object), activeProcesses } as never, {
      ...runArgs,
      inputs: workingTree,
      onDemand: {
        reviewId: 'odr-1',
        label: '**On-demand review** of the current changes.',
        desktop: prepared,
      },
    });

    expect(result.verdict).toBe('changes_requested');
    // No committed-branch diff was asked for: the caller's working-tree diff is used.
    expect(laptop.frames.some((f) => f.type === 'review-diff')).toBe(false);
    const [turn] = turnFrames(laptop);
    expect(turn!.review!.userPrompt).toContain('c'.repeat(40));
    expect(turn!.review!.userPrompt).toContain('uncommitted work');
    expect(turn!.automation).toEqual(prepared.automation);
    expect(activeProcesses.size).toBe(0);
    const reply = messages.find((m) => m.role === 'assistant')!;
    expect(reply.content.startsWith('**On-demand review**')).toBe(true);
    expect(JSON.parse(reply.metadata as string)).toMatchObject({ onDemandReviewId: 'odr-1' });
  });

  it('refuses a desktop-run session when the caller did not prepare the machine', async () => {
    const laptop = makeLaptop();
    laptop.connect();
    const { deps } = makeDeps(laptop);
    await expect(
      runReviewerTurn(deps as never, {
        ...runArgs,
        onDemand: { reviewId: 'odr-2', label: 'On-demand review' },
      }),
    ).rejects.toBeInstanceOf(DesktopReviewError);
    expect(turnFrames(laptop)).toHaveLength(0);
  });
});

describe('machine reviewer cannot read the worktree', () => {
  const unreadableTurn = (frame: HubTurnFrame, reply: (f: Record<string, unknown>) => void) =>
    reply({
      type: 'turn-error',
      turnId: frame.turnId,
      sessionId: frame.sessionId,
      code: 'failed',
      reason: 'worktree_unreadable',
      message:
        'The reviewer could not read the worktree: its sandbox refused every file read it tried (2 of 2 reads refused).',
    });

  it('surfaces as the unreadable infrastructure error, not a turn failure', async () => {
    const laptop = makeLaptop(unreadableTurn);
    laptop.connect();
    const err = await runReviewerTurn(makeDeps(laptop).deps as never, runArgs).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ReviewerWorktreeUnreadableError);
    expect((err as Error).message).toBe(
      'The reviewer could not read the worktree: on Ryan MacBook, its sandbox refused every file read it tried (2 of 2 reads refused).',
    );
  });

  it('ends the Finalize review as reviewer_worktree_unreadable through the dispatcher', async () => {
    const laptop = makeLaptop(unreadableTurn);
    laptop.connect();
    const { deps } = makeDeps(laptop);
    const addMessage = vi.fn();
    const failFinalizeRun = vi.fn();
    const outcome = await runReviewerDispatch(
      {
        stmts: {
          getFinalizeRun: { get: vi.fn(() => ({ session_id: 'sess-1', loop_round: 1 })) },
          updateFinalizeRunPhase: { run: vi.fn() },
          updateFinalizeRunActiveSeconds: { run: vi.fn() },
          updateFinalizeRunReviewerVerdict: { run: vi.fn() },
          insertReviewerThread: { run: vi.fn() },
          deleteReviewerThreadsForRun: { run: vi.fn() },
          failFinalizeRun: { run: failFinalizeRun },
          addMessage: { run: addMessage },
          touchSession: { run: vi.fn() },
          getMessageById: { get: vi.fn() },
        } as never,
        broadcast: vi.fn(),
        runReviewer: (a) => runReviewerTurn(deps as never, { ...a, baseBranch: 'main' }),
        transactional: (fn) => fn(),
      },
      {
        runId: 'run-1',
        worktreePath: '/hub/wt',
        inputs: hubInputs,
        card,
        project,
        sessionId: 'sess-1',
        baseBranch: 'main',
      },
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      failureReason: 'reviewer_worktree_unreadable',
    });
    expect(failFinalizeRun).toHaveBeenCalledWith(
      'infra_error',
      'reviewer_worktree_unreadable',
      'run-1',
    );
    const notice = addMessage.mock.calls.find((c) =>
      String(c[7]).includes('finalize_review_unreadable'),
    );
    expect(notice?.[3]).toContain('on Ryan MacBook');
  });

  it('an older desktop app without the reason still fails as a plain turn failure', async () => {
    const laptop = makeLaptop((frame, reply) =>
      reply({
        type: 'turn-error',
        turnId: frame.turnId,
        sessionId: frame.sessionId,
        code: 'failed',
        message: 'boom',
      }),
    );
    laptop.connect();
    const err = await runReviewerTurn(makeDeps(laptop).deps as never, runArgs).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DesktopReviewError);
  });
});

describe('machine review read counts', () => {
  const countsTurn =
    (readStats: Record<string, number> | null) =>
    (frame: HubTurnFrame, reply: (f: Record<string, unknown>) => void) => {
      reply({
        type: 'event',
        turnId: frame.turnId,
        sessionId: frame.sessionId,
        event: {
          type: 'review-reply',
          sessionId: frame.sessionId,
          text: REPLY,
          ...(readStats ? { readStats } : {}),
        },
      });
      reply({ type: 'turn-done', turnId: frame.turnId, sessionId: frame.sessionId });
    };
  const allRefused = { readAttempts: 2, readSuccesses: 0, sandboxDenials: 2 };
  const diffOnlyProject = { ...project, finalizeReview: { allowDiffOnly: true } } as Project;

  it('asks the machine for its read counts', async () => {
    const laptop = makeLaptop(countsTurn(null));
    laptop.connect();
    await runReviewerTurn(makeDeps(laptop).deps as never, runArgs);
    expect(turnFrames(laptop)[0]!.review).toMatchObject({ reportReadStats: true });
  });

  it('marks the review diff-only when every read on the machine was refused', async () => {
    const laptop = makeLaptop(countsTurn(allRefused));
    laptop.connect();
    const { deps, messages } = makeDeps(laptop);
    const result = await runReviewerTurn(deps as never, { ...runArgs, project: diffOnlyProject });
    expect(result.diffOnly).toEqual({ reason: 'reads_failed', detail: null });
    const stored = messages.find((m) => m.role === 'assistant');
    expect(stored?.content).toContain('Looks mostly fine.');
    expect(stored?.content.toLowerCase()).toContain('diff');
  });

  it('fails as unreadable without the project opt-in, naming the machine', async () => {
    const laptop = makeLaptop(countsTurn(allRefused));
    laptop.connect();
    const err = await runReviewerTurn(makeDeps(laptop).deps as never, runArgs).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ReviewerWorktreeUnreadableError);
    expect((err as Error).message).toBe(
      'The reviewer could not read the worktree: on Ryan MacBook, its sandbox refused every file read it tried (2 of 2 reads refused)',
    );
  });

  it('does not mark a review where some reads worked', async () => {
    const laptop = makeLaptop(countsTurn({ readAttempts: 3, readSuccesses: 1, sandboxDenials: 2 }));
    laptop.connect();
    const result = await runReviewerTurn(makeDeps(laptop).deps as never, {
      ...runArgs,
      project: diffOnlyProject,
    });
    expect(result.diffOnly).toBeUndefined();
  });

  it('does not mark a review from an app that sent no counts, and logs why', async () => {
    const laptop = makeLaptop(countsTurn(null));
    laptop.connect();
    const { deps } = makeDeps(laptop);
    const result = await runReviewerTurn(deps as never, { ...runArgs, project: diffOnlyProject });
    expect(result.diffOnly).toBeUndefined();
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('sent no read counts'));
  });

  it('records the diff-only review on the run and in the timeline through the dispatcher', async () => {
    const laptop = makeLaptop(countsTurn(allRefused));
    laptop.connect();
    const { deps } = makeDeps(laptop);
    const addMessage = vi.fn();
    const updateFinalizeRunReviewerDiffOnly = vi.fn();
    const outcome = await runReviewerDispatch(
      {
        stmts: {
          getFinalizeRun: { get: vi.fn(() => ({ session_id: 'sess-1', loop_round: 1 })) },
          updateFinalizeRunPhase: { run: vi.fn() },
          updateFinalizeRunActiveSeconds: { run: vi.fn() },
          updateFinalizeRunReviewerVerdict: { run: vi.fn() },
          updateFinalizeRunReviewerDiffOnly: { run: updateFinalizeRunReviewerDiffOnly },
          insertReviewerThread: { run: vi.fn() },
          deleteReviewerThreadsForRun: { run: vi.fn() },
          failFinalizeRun: { run: vi.fn() },
          addMessage: { run: addMessage },
          touchSession: { run: vi.fn() },
          getMessageById: { get: vi.fn() },
        } as never,
        broadcast: vi.fn(),
        runReviewer: (a) => runReviewerTurn(deps as never, { ...a, baseBranch: 'main' }),
        transactional: (fn) => fn(),
      },
      {
        runId: 'run-1',
        worktreePath: '/hub/wt',
        inputs: hubInputs,
        card,
        project: diffOnlyProject,
        sessionId: 'sess-1',
        baseBranch: 'main',
      },
    );
    expect(outcome).toMatchObject({ kind: 'success' });
    expect(updateFinalizeRunReviewerDiffOnly).toHaveBeenCalledWith('reads_failed', 'run-1');
    const round = addMessage.mock.calls.find((c) => String(c[7]).includes('finalize_review_round'));
    expect(round?.[3]).toContain('diff only');
  });
});

describe('machine review spend', () => {
  type Row = Record<string, unknown>;
  const allRows = () =>
    getDb().prepare('SELECT * FROM model_spend_turns ORDER BY rowid').all() as Row[];
  const claude = {
    costUsd: 0.42,
    inputTokens: 100,
    cachedInputTokens: 2000,
    cacheWriteTokens: 300,
    outputTokens: 50,
  };

  /** Runs one review whose machine sends `spend`, and returns the rows it added. */
  async function rowsAfter(
    spend: unknown,
    opts: { fails?: boolean; engine?: string } = {},
  ): Promise<Row[]> {
    const laptop = makeLaptop((t, reply) => {
      const ids = { turnId: t.turnId, sessionId: t.sessionId };
      const sent = spend === undefined ? {} : { spend };
      if (opts.fails) {
        reply({ type: 'event', ...ids, event: { type: 'review-spend', ...sent } });
        reply({ type: 'turn-error', ...ids, code: 'automation_disabled', message: 'off' });
        return;
      }
      const event = { type: 'review-reply', sessionId: t.sessionId, text: REPLY, ...sent };
      reply({ type: 'event', ...ids, event });
      reply({ type: 'turn-done', ...ids });
    });
    laptop.connect(opts.engine ? { reviewerEngine: opts.engine } : {});
    const before = allRows().length;
    const run = runReviewerTurn(makeDeps(laptop).deps as never, runArgs);
    if (opts.fails) await expect(run).rejects.toThrow();
    else expect((await run).verdict).toBe('changes_requested');
    expect(turnFrames(laptop)[0]!.review).toMatchObject({ reportSpend: true });
    return allRows().slice(before);
  }

  it('records the relayed cost and tokens in exactly one row', async () => {
    const rows = await rowsAfter({ threadId: 'conv', results: [claude] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      project_id: 'proj-1',
      session_id: 'sess-1',
      agent_id: 'rev-1',
      cost_usd: 0.42,
      input_tokens: 100,
      cached_input_tokens: 2000,
      cache_write_tokens: 300,
      output_tokens: 50,
    });
  });

  it('records them when the review then fails', async () => {
    const rows = await rowsAfter({ threadId: null, results: [claude] }, { fails: true });
    expect(rows).toMatchObject([{ cost_usd: 0.42 }]);
  });

  it('counts each Codex review by its own thread', async () => {
    const codex = (threadId: string) => ({
      threadId,
      results: [{ costUsd: null, inputTokens: 900, cachedInputTokens: 600, outputTokens: 40 }],
    });
    const engine = 'codex-cli';
    const first = await rowsAfter(codex('review-th-1'), { engine });
    const second = await rowsAfter(codex('review-th-2'), { engine });
    for (const rows of [first, second]) {
      expect(rows).toMatchObject([
        { engine, input_tokens: 300, cached_input_tokens: 600, output_tokens: 40 },
      ]);
    }
  });

  it.each([
    ['an older app that sends none', undefined],
    ['a negative cost', { threadId: null, results: [{ ...claude, costUsd: -5 }] }],
    ['an absurd cost', { threadId: null, results: [{ ...claude, costUsd: 1e12 }] }],
    ['garbage', 'free'],
  ])('finishes the review and leaves it unpriced with %s', async (_what, spend) => {
    const rows = await rowsAfter(spend);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cost_usd: null,
      estimated_usd: null,
      input_tokens: null,
      output_tokens: null,
    });
  });
});
