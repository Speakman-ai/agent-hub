/**
 * On-demand review service: transport per session kind, the diff it hands
 * the reviewer, the one-at-a-time rule, the Finalize interplay, and that it
 * leaves Finalize runs, the card and git alone. The reviewer, the local diff
 * and the desktop machine are fakes; no CLI runs.
 */
import '../test/setup.js';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from '../db.js';
import type { AgentLookup, Project } from '../types.js';
import type { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import type { ReviewerRunResult } from '../finalize/reviewer-dispatch.js';
import { buildFinalizeShipState } from '../finalize/ship-state.js';
import { beginFinalizeForSession, cancelOnDemandReviewForFinalize } from './finalize-hook.js';
import {
  createOnDemandReviewService,
  onDemandResultText,
  onDemandReviewTransport,
  ON_DEMAND_REVIEW_NOTE_KIND,
  type OnDemandReviewDeps,
  type OnDemandReviewerArgs,
} from './service.js';
import { ON_DEMAND_REVIEW_HISTORY, finishOnDemandReview, insertOnDemandReview } from './store.js';
import type { WorkingTreeReviewDiff } from './working-tree-diff.js';
import { DesktopReviewError } from '../finalize/desktop-reviewer.js';
import { ReviewerModelUnavailableError } from '../finalize/reviewer-provider-error.js';

const OWNER = 'user-owner';

function project(withReviewer = true): Project {
  return {
    id: `proj-${uuidv4().slice(0, 6)}`,
    name: 'Proj',
    cwd: '/tmp/proj',
    agents: [
      { id: 'dev', name: 'Dev', role: 'dev', engine: 'claude-code' },
      ...(withReviewer
        ? [{ id: 'rev', name: 'Reviewer', role: 'reviewer', engine: 'claude-code' }]
        : []),
    ],
  } as unknown as Project;
}

function seedSession(
  opts: { desktop?: boolean; worktree?: string | null; owner?: string } = {},
): string {
  const id = `odr-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, created_at, updated_at, owner_user_id,
         worktree_path, runner_kind, runner_machine_id, runner_machine_name)
       VALUES (?, 'dev', 'Odr session', datetime('now'), datetime('now'), ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.owner ?? OWNER,
      opts.worktree === undefined ? '/tmp/worktree' : opts.worktree,
      opts.desktop ? 'desktop' : null,
      opts.desktop ? 'mac-1' : null,
      opts.desktop ? 'Laptop' : null,
    );
  return id;
}

function diffWith(files: string[]): WorkingTreeReviewDiff {
  return {
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    changedFiles: files,
    unifiedDiff: files.map((f) => `diff --git a/${f} b/${f}\n+x`).join('\n'),
    omittedFileCount: 0,
    omittedFiles: [],
    severedPatch: false,
    diffDegraded: false,
    fileListUnavailable: false,
    noChanges: files.length === 0,
  };
}

function fakeRegistry(online = true, capabilities = ['review-turn', 'review-working-tree']) {
  const emitter = new EventEmitter();
  const requestReviewDiff = vi.fn(async () => ({ ok: true as const, diff: diffWith(['a.ts']) }));
  const registry = {
    getRunner: vi.fn(() => (online ? { automatedTurns: true, capabilities } : null)),
    supports: vi.fn((_u: string, _m: string, c: string) => capabilities.includes(c)),
    requestReviewDiff,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
  };
  return { registry: registry as unknown as DesktopRunnerRegistry, requestReviewDiff };
}

function setup(over: Partial<OnDemandReviewDeps> & { proj?: Project } = {}) {
  const proj = over.proj ?? project();
  const defaultReviewer = vi.fn(
    async (_args: OnDemandReviewerArgs): Promise<ReviewerRunResult> => ({
      verdict: 'changes_requested',
      threads: [
        { file_path: 'a.ts', line_start: 3, line_end: 4, body: '**[6/10]** Off by one.' },
        { file_path: 'b.ts', line_start: null, line_end: null, body: '**[2/10]** Nit.' },
      ],
    }),
  );
  const defaultDiff = vi.fn(async () => diffWith(['a.ts', 'b.ts']));
  const deps: OnDemandReviewDeps = {
    db: getDb(),
    stmts: getStmts(),
    broadcast: vi.fn(),
    findAgent: () => ({ project: proj }) as unknown as AgentLookup,
    isLocalServer: () => true,
    runReviewer: defaultReviewer,
    collectLocalDiff: defaultDiff,
    localDefaultBranch: async () => 'main',
    ...over,
  };
  return {
    service: createOnDemandReviewService(deps),
    runReviewer: deps.runReviewer as typeof defaultReviewer,
    collectLocalDiff: deps.collectLocalDiff as typeof defaultDiff,
    proj,
    deps,
  };
}

function notes(sessionId: string) {
  return (
    getDb()
      .prepare(`SELECT content, metadata FROM messages WHERE session_id = ? AND role = 'system'`)
      .all(sessionId) as Array<{ content: string; metadata: string | null }>
  ).filter((m) => m.metadata?.includes(ON_DEMAND_REVIEW_NOTE_KIND));
}

function finalizeRunCount(sessionId: string): number {
  return (
    getDb()
      .prepare('SELECT COUNT(*) AS n FROM finalize_runs WHERE session_id = ?')
      .get(sessionId) as {
      n: number;
    }
  ).n;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('onDemandReviewTransport', () => {
  it('runs desktop-run sessions on their machine and local-server sessions locally', () => {
    const desktop = {
      runner_kind: 'desktop' as const,
      runner_machine_id: 'm',
      runner_machine_name: null,
    };
    const hubRun = { runner_kind: null, runner_machine_id: null, runner_machine_name: null };
    expect(onDemandReviewTransport(desktop, { localServer: false })).toBe('desktop');
    expect(onDemandReviewTransport(hubRun, { localServer: true })).toBe('local');
    expect(onDemandReviewTransport(hubRun, { localServer: false })).toBeNull();
  });
});

describe('on-demand review service', () => {
  it('reviews the current changes locally and records findings without a Finalize run', async () => {
    const { service, runReviewer, collectLocalDiff } = setup();
    const sessionId = seedSession();
    const result = service.start({ sessionId, userId: OWNER });
    expect(result.kind).toBe('started');
    await (result as { done: Promise<void> }).done;

    expect(collectLocalDiff).toHaveBeenCalledWith({ folder: '/tmp/worktree', baseBranch: 'main' });
    const args = runReviewer.mock.calls[0][0];
    expect(args.inputs.changedFiles).toEqual(['a.ts', 'b.ts']);
    expect(args.onDemand.label).toMatch(/On-demand review/);
    expect(args.onDemand.desktop).toBeNull();

    const latest = service.latest(sessionId)!;
    expect(latest.status).toBe('changes_requested');
    expect(latest.findings.map((f) => [f.path, f.lineStart, f.severity])).toEqual([
      ['a.ts', 3, 6],
      ['b.ts', null, 2],
    ]);
    expect(finalizeRunCount(sessionId)).toBe(0);
    const note = notes(sessionId).at(-1)!;
    expect(note.content).toMatch(/Changes requested: 2 findings/);

    const ship = buildFinalizeShipState(getDb(), getStmts(), sessionId);
    expect(ship.run).toBeNull();
    expect(ship.onDemandReview).toMatchObject({ status: 'changes_requested', findingCount: 2 });
    expect(ship.findings).toHaveLength(2);
    expect(ship.findings[0]).toMatchObject({ onDemand: true, round: null, path: 'a.ts', line: 3 });
  });

  it('says there is nothing to review and runs no reviewer when nothing changed', async () => {
    const { service, runReviewer } = setup({ collectLocalDiff: vi.fn(async () => diffWith([])) });
    const sessionId = seedSession();
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(runReviewer).not.toHaveBeenCalled();
    expect(service.latest(sessionId)).toMatchObject({ status: 'no_changes', findings: [] });
    expect(notes(sessionId).at(-1)!.content).toMatch(/Nothing to review/);
  });

  it('shows a provider retry wait on the running review, then says the model was unavailable', async () => {
    let seenWhileWaiting: string | null | undefined;
    const sessionId = seedSession();
    let service!: ReturnType<typeof setup>['service'];
    ({ service } = setup({
      runReviewer: vi.fn(async (args: OnDemandReviewerArgs): Promise<ReviewerRunResult> => {
        args.onDemand.onRetryWait?.(
          'Reviewer model gpt-6-astra (Codex) is at capacity. Waiting to retry (attempt 2 of 2)',
        );
        const running = service.latest(sessionId);
        seenWhileWaiting = running?.message;
        expect(onDemandResultText(running!)).toContain('Waiting to retry');
        args.onDemand.onRetryWait?.(null);
        throw new ReviewerModelUnavailableError({
          engine: 'codex-cli',
          model: 'gpt-6-astra',
          cause: 'capacity',
          attempts: 2,
          lastErrorText: 'Selected model is at capacity. Please try a different model.',
        });
      }),
    }));

    const started = service.start({ sessionId, userId: OWNER });
    await (started as { done: Promise<void> }).done;

    expect(seenWhileWaiting).toContain('is at capacity. Waiting to retry');
    const review = service.latest(sessionId)!;
    expect(review.status).toBe('failed');
    expect(review.message).toMatch(
      /^The reviewer's model was unavailable: gpt-6-astra on codex-cli was at capacity after 2 attempts/,
    );
    expect(review.message).toContain('Try again later.');
  });

  it('runs one review per session: a second start returns the running one', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { service, runReviewer } = setup({
      runReviewer: vi.fn(async () => {
        await gate;
        return { verdict: 'approved' as const, threads: [] };
      }),
    });
    const sessionId = seedSession();
    const first = service.start({ sessionId, userId: OWNER });
    const second = service.start({ sessionId, userId: OWNER });
    expect(second.kind).toBe('running');
    expect((second as { review: { id: string } }).review.id).toBe(
      (first as { review: { id: string } }).review.id,
    );
    release();
    await (first as { done: Promise<void> }).done;
    expect(runReviewer).toHaveBeenCalledTimes(1);
    expect(service.latest(sessionId)?.status).toBe('approved');
    const third = service.start({ sessionId, userId: OWNER });
    expect(third.kind).toBe('started');
    await (third as { done: Promise<void> }).done;
  });

  it('is refused while Finalize is reviewing, and a Finalize start cancels a running one', async () => {
    const { service } = setup({
      runReviewer: vi.fn(
        (args: OnDemandReviewerArgs) =>
          new Promise<ReviewerRunResult>((_resolve, reject) => {
            args.signal.onAbort(() => reject(new Error('cancelled')));
          }),
      ),
    });
    const sessionId = seedSession();
    const runId = `run-${uuidv4().slice(0, 8)}`;
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, phase, trigger_source, worktree_path, triggered_by_user_id,
           author_name, author_email, active_seconds_consumed, started_at, mode)
         VALUES (?, 'c', ?, 'p', 'b', 'h', ?, 'reviewing', 'review', 'ui_button', '/w', ?,
           'a', 'a@a', 0, ?, 'full')`,
      )
      .run(runId, sessionId, runId, OWNER, Date.now());
    expect(service.start({ sessionId, userId: OWNER })).toMatchObject({
      kind: 'refused',
      error: 'finalize_reviewing',
    });
    getDb()
      .prepare(`UPDATE finalize_runs SET status = 'failed', ended_at = ? WHERE id = ?`)
      .run(Date.now(), runId);

    const started = service.start({ sessionId, userId: OWNER });
    expect(started.kind).toBe('started');
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelOnDemandReviewForFinalize(sessionId)).toBe(true);
    await (started as { done: Promise<void> }).done;
    expect(service.latest(sessionId)).toMatchObject({ status: 'cancelled' });
    expect(service.latest(sessionId)?.message).toMatch(/Finalize started/);
    expect(service.isRunning(sessionId)).toBe(false);
  });

  it('refuses a start between the kickoff cancel and Finalize reaching its review', async () => {
    const { service, runReviewer } = setup();
    const sessionId = seedSession();
    // Kickoff holds the exclusion while it does its git and claim work.
    const release = beginFinalizeForSession(sessionId);
    expect(service.start({ sessionId, userId: OWNER })).toMatchObject({
      kind: 'refused',
      error: 'finalize_reviewing',
    });
    // The run row exists and is rebasing, not reviewing yet: still refused.
    const runId = `run-${uuidv4().slice(0, 8)}`;
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, phase, trigger_source, worktree_path, triggered_by_user_id,
           author_name, author_email, active_seconds_consumed, started_at, mode)
         VALUES (?, 'c', ?, 'p', 'b', 'h', ?, 'rebasing', 'rebase', 'ui_button', '/w', ?,
           'a', 'a@a', 0, ?, 'full')`,
      )
      .run(runId, sessionId, runId, OWNER, Date.now());
    release();
    expect(service.start({ sessionId, userId: OWNER })).toMatchObject({
      kind: 'refused',
      error: 'finalize_reviewing',
    });
    expect(runReviewer).not.toHaveBeenCalled();
    // Parked waiting for a push: its review is done, so an on-demand one may run.
    getDb().prepare(`UPDATE finalize_runs SET status = 'ready_to_push' WHERE id = ?`).run(runId);
    const started = service.start({ sessionId, userId: OWNER });
    expect(started.kind).toBe('started');
    await (started as { done: Promise<void> }).done;
  });

  it('a Finalize kickoff cancels a running review and blocks a new one until it releases', async () => {
    const { service } = setup({
      runReviewer: vi.fn(
        (args: OnDemandReviewerArgs) =>
          new Promise<ReviewerRunResult>((_resolve, reject) => {
            args.signal.onAbort(() => reject(new Error('cancelled')));
          }),
      ),
    });
    const sessionId = seedSession();
    const started = service.start({ sessionId, userId: OWNER });
    await new Promise((r) => setTimeout(r, 10));
    const release = beginFinalizeForSession(sessionId);
    await (started as { done: Promise<void> }).done;
    expect(service.latest(sessionId)?.status).toBe('cancelled');
    expect(service.start({ sessionId, userId: OWNER }).kind).toBe('refused');
    release();
    expect(service.start({ sessionId, userId: OWNER }).kind).toBe('started');
    service.cancel(sessionId);
  });

  it('cancels on request', async () => {
    const { service } = setup({
      runReviewer: vi.fn(
        (args: OnDemandReviewerArgs) =>
          new Promise<ReviewerRunResult>((_resolve, reject) => {
            args.signal.onAbort(() => reject(new Error('cancelled')));
          }),
      ),
    });
    const sessionId = seedSession();
    const started = service.start({ sessionId, userId: OWNER });
    await new Promise((r) => setTimeout(r, 10));
    expect(service.cancel(sessionId).kind).toBe('cancelled');
    await (started as { done: Promise<void> }).done;
    expect(service.latest(sessionId)?.status).toBe('cancelled');
    expect(service.cancel(sessionId).kind).toBe('not_running');
  });

  it('refuses sessions a cloud Hub runs, without running anything', () => {
    const { service, runReviewer, collectLocalDiff } = setup({ isLocalServer: () => false });
    const sessionId = seedSession();
    expect(service.start({ sessionId, userId: OWNER })).toMatchObject({
      kind: 'refused',
      error: 'not_on_this_machine',
    });
    expect(runReviewer).not.toHaveBeenCalled();
    expect(collectLocalDiff).not.toHaveBeenCalled();
  });

  it('reads a desktop-run session on its machine, never with the local diff', async () => {
    const { registry, requestReviewDiff } = fakeRegistry();
    const { service, runReviewer, collectLocalDiff } = setup({
      isLocalServer: () => false,
      desktop: { registry, defaultBranch: async () => 'main' },
    });
    const sessionId = seedSession({ desktop: true });
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(collectLocalDiff).not.toHaveBeenCalled();
    expect(requestReviewDiff).toHaveBeenCalledWith(OWNER, 'mac-1', {
      sessionId,
      remoteProjectId: expect.any(String),
      baseBranch: 'main',
      scope: 'working_tree',
    });
    const args = runReviewer.mock.calls[0][0];
    expect(args.onDemand.desktop?.automation).toMatchObject({
      source: 'reviewer',
      actingForUserId: OWNER,
    });
    expect(service.latest(sessionId)?.ranOn).toBe('Laptop');
  });

  it('still runs on the machine now that Finalize hands desktop-run sessions to the Hub', async () => {
    // Every capability an app reports, including the ones Finalize used to run on.
    const { registry, requestReviewDiff } = fakeRegistry(true, [
      'session-handoff',
      'review-turn',
      'review-working-tree',
      'finalize-local',
    ]);
    const { service, runReviewer, collectLocalDiff } = setup({
      isLocalServer: () => false,
      desktop: { registry, defaultBranch: async () => 'main' },
    });
    const sessionId = seedSession({ desktop: true });
    const result = service.start({ sessionId, userId: OWNER });
    expect(result).toHaveProperty('done');
    await (result as { done: Promise<void> }).done;
    expect(collectLocalDiff).not.toHaveBeenCalled();
    expect(requestReviewDiff).toHaveBeenCalledWith(OWNER, 'mac-1', expect.anything());
    expect(runReviewer).toHaveBeenCalledTimes(1);
    expect(runReviewer.mock.calls[0][0].onDemand.desktop).not.toBeNull();
    expect(service.latest(sessionId)?.ranOn).toBe('Laptop');
    expect(finalizeRunCount(sessionId)).toBe(0);
  });

  it('records why a review read only the diff, on the Hub and on a machine', async () => {
    const diffOnlyReviewer = (reason: 'no_access' | 'reads_failed') =>
      vi.fn(
        async (): Promise<ReviewerRunResult> => ({
          verdict: 'approved',
          threads: [],
          diffOnly: { reason, detail: null },
        }),
      );
    const local = setup({ runReviewer: diffOnlyReviewer('no_access') });
    const localSession = seedSession();
    await (
      local.service.start({ sessionId: localSession, userId: OWNER }) as { done: Promise<void> }
    ).done;
    expect(local.service.latest(localSession)?.diffOnly).toBe('no_access');
    expect(notes(localSession).at(-1)!.content).toContain(
      'Diff-only review: the reviewer could not read the worktree',
    );
    expect(buildFinalizeShipState(getDb(), getStmts(), localSession).onDemandReview?.diffOnly).toBe(
      'no_access',
    );

    const { registry } = fakeRegistry();
    const machine = setup({
      isLocalServer: () => false,
      desktop: { registry, defaultBranch: async () => 'main' },
      runReviewer: diffOnlyReviewer('reads_failed'),
    });
    const machineSession = seedSession({ desktop: true });
    await (
      machine.service.start({ sessionId: machineSession, userId: OWNER }) as {
        done: Promise<void>;
      }
    ).done;
    expect(machine.service.latest(machineSession)).toMatchObject({
      ranOn: 'Laptop',
      diffOnly: 'reads_failed',
    });
  });

  it('reports no diff-only reason when the reviewer read the worktree', async () => {
    const { service } = setup();
    const sessionId = seedSession();
    await (service.start({ sessionId, userId: OWNER }) as { done: Promise<void> }).done;
    expect(service.latest(sessionId)?.diffOnly).toBeNull();
    expect(notes(sessionId).at(-1)!.content).not.toContain('Diff-only');
    expect(
      buildFinalizeShipState(getDb(), getStmts(), sessionId).onDemandReview?.diffOnly,
    ).toBeNull();
  });

  it('refuses a desktop-run session whose machine is offline', () => {
    const { registry } = fakeRegistry(false);
    const { service, runReviewer } = setup({ isLocalServer: () => false, desktop: { registry } });
    const sessionId = seedSession({ desktop: true });
    expect(service.start({ sessionId, userId: OWNER })).toMatchObject({
      kind: 'refused',
      error: 'machine_offline',
    });
    expect(runReviewer).not.toHaveBeenCalled();
  });

  it('fails with the reason when the machine app cannot read uncommitted changes', async () => {
    const { registry } = fakeRegistry(true, ['review-turn']);
    (registry.requestReviewDiff as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      code: 'unsupported',
      message: 'The desktop app on Laptop is too old to review uncommitted changes.',
    });
    const { service, runReviewer } = setup({ isLocalServer: () => false, desktop: { registry } });
    const sessionId = seedSession({ desktop: true });
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(runReviewer).not.toHaveBeenCalled();
    expect(service.latest(sessionId)).toMatchObject({ status: 'failed' });
    expect(service.latest(sessionId)?.message).toMatch(/too old/);
  });

  it('gives a readable reason when the reviewer engine is not installed', async () => {
    const { service } = setup({
      runReviewer: vi.fn(async () => {
        throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      }),
    });
    const sessionId = seedSession();
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(service.latest(sessionId)?.message).toBe(
      'Claude Code is not installed on this computer. Install the Claude Code CLI on this computer, or review with another engine.',
    );
  });

  it('offers the engines that pass the check when the machine cannot start the reviewer engine, once', async () => {
    const { registry } = fakeRegistry();
    const machineFailure = new DesktopReviewError(
      'engine_unavailable',
      'Codex could not start on Laptop. Its install looks incomplete. Reinstall the Codex CLI on that computer, or review with another engine.',
      { engine: 'codex-cli', kind: 'broken_install', ref: 'ab12', usableEngines: ['claude-code'] },
    );
    const { service } = setup({
      isLocalServer: () => false,
      desktop: { registry, defaultBranch: async () => 'main' },
      runReviewer: vi.fn(async () => {
        throw machineFailure;
      }),
    });
    const sessionId = seedSession({ desktop: true });
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    const latest = service.latest(sessionId)!;
    expect(latest).toMatchObject({
      status: 'failed',
      engineChoices: ['claude-code'],
      message: machineFailure.message,
    });
    const note = notes(sessionId).at(-1)!;
    // The reason appears once, and the too-large note never follows a review that did not run.
    expect(note.content.split('Codex could not start').length - 1).toBe(1);
    expect(note.content).not.toMatch(/too large/);
    expect(note.content).not.toMatch(/spawnargs|\/opt\/|PATH/);
  });

  it('runs the review with the engine the person picked, and asks the machine to save it', async () => {
    const { registry } = fakeRegistry();
    const { service, runReviewer } = setup({
      isLocalServer: () => false,
      desktop: { registry, defaultBranch: async () => 'main' },
    });
    const sessionId = seedSession({ desktop: true });
    const result = service.start({
      sessionId,
      userId: OWNER,
      engine: 'claude-code',
      rememberEngine: true,
    });
    await (result as { done: Promise<void> }).done;
    const prepared = runReviewer.mock.calls[0][0].onDemand.desktop!;
    expect(prepared).toMatchObject({ engine: 'claude-code', rememberEngine: true });
    expect(service.latest(sessionId)?.engine).toBe('claude-code');
  });

  it("uses the machine's saved reviewer engine when no engine is picked, without saving it again", async () => {
    const { registry } = fakeRegistry();
    (registry.getRunner as ReturnType<typeof vi.fn>).mockReturnValue({
      automatedTurns: true,
      capabilities: ['review-turn', 'review-working-tree'],
      reviewerEngine: 'cursor-agent',
    });
    const { service, runReviewer } = setup({
      isLocalServer: () => false,
      desktop: { registry, defaultBranch: async () => 'main' },
    });
    const sessionId = seedSession({ desktop: true });
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(runReviewer.mock.calls[0][0].onDemand.desktop).toMatchObject({
      engine: 'cursor-agent',
      rememberEngine: false,
    });
    expect(service.latest(sessionId)?.engine).toBe('cursor-agent');
  });

  it('offers other engines when the check passes but the local reviewer is rejected at sign-in', async () => {
    const enginePreflight = {
      check: vi.fn(async () => ({ ok: true as const })),
      invalidate: vi.fn(),
      usable: vi.fn(async () => ['codex-cli']),
    };
    const { service, runReviewer } = setup({
      enginePreflight,
      runReviewer: vi.fn(async () => {
        throw new Error('API Error: 401 {"error":{"message":"invalid x-api-key sk-raw"}}');
      }),
    });
    const sessionId = seedSession();
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(runReviewer).toHaveBeenCalled();
    expect(enginePreflight.invalidate).toHaveBeenCalledWith('claude-code');
    const latest = service.latest(sessionId)!;
    expect(latest).toMatchObject({
      status: 'failed',
      engineChoices: ['codex-cli'],
      message:
        'Claude Code is not signed in on this computer. Sign in to the Claude Code CLI on this computer, or review with another engine.',
    });
    expect(latest.message).not.toContain('sk-raw');
  });

  it('keeps an ordinary local failure without choices when the engine starts fine', async () => {
    const enginePreflight = {
      check: vi.fn(async () => ({ ok: true as const })),
      invalidate: vi.fn(),
      usable: vi.fn(async () => ['codex-cli']),
    };
    const { service } = setup({
      enginePreflight,
      runReviewer: vi.fn(async () => {
        throw new Error('ENOENT: no such file or directory, open src/missing.ts');
      }),
    });
    const sessionId = seedSession();
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    const latest = service.latest(sessionId)!;
    expect(latest.engineChoices).toBeNull();
    // The engine starts fine, so the reason is the run's own, not a reinstall hint.
    expect(latest.message).toBe('ENOENT: no such file or directory, open src/missing.ts');
    expect(enginePreflight.usable).not.toHaveBeenCalled();
  });

  it('refuses an engine a review cannot run with', () => {
    const { service } = setup();
    expect(
      service.start({ sessionId: seedSession(), userId: OWNER, engine: 'gemini-cli' }),
    ).toMatchObject({ kind: 'refused', error: 'invalid_engine' });
  });

  it('checks the engine starts on this server first and offers the ones that do', async () => {
    const enginePreflight = {
      check: vi.fn(async () => ({
        ok: false as const,
        kind: 'broken_install' as const,
        detail: 'raw',
      })),
      invalidate: vi.fn(),
      usable: vi.fn(async () => ['codex-cli']),
    };
    const { service, runReviewer } = setup({ enginePreflight });
    const sessionId = seedSession();
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    expect(runReviewer).not.toHaveBeenCalled();
    expect(service.latest(sessionId)).toMatchObject({
      status: 'failed',
      engineChoices: ['codex-cli'],
      message:
        'Claude Code could not start on this computer. Its install looks incomplete. Reinstall the Claude Code CLI on this computer, or review with another engine.',
    });
  });

  it('refuses a project with no reviewer agent', () => {
    const { service } = setup({ proj: project(false) });
    expect(service.start({ sessionId: seedSession(), userId: OWNER })).toMatchObject({
      kind: 'refused',
      error: 'no_reviewer',
    });
  });

  it('keeps a short history per session', async () => {
    const { service } = setup();
    const sessionId = seedSession();
    const db = getDb();
    for (let i = 0; i < ON_DEMAND_REVIEW_HISTORY + 3; i++) {
      const row = insertOnDemandReview(db, {
        sessionId,
        projectId: 'p',
        startedBy: OWNER,
        ranOn: null,
        now: 1000 + i,
      });
      finishOnDemandReview(db, row.id, {
        status: 'changes_requested',
        findings: [{ file_path: 'x.ts', line_start: 1, line_end: 1, body: 'b' }],
        now: 1000 + i,
      });
    }
    const result = service.start({ sessionId, userId: OWNER });
    await (result as { done: Promise<void> }).done;
    const count = (
      db
        .prepare('SELECT COUNT(*) AS n FROM on_demand_reviews WHERE session_id = ?')
        .get(sessionId) as {
        n: number;
      }
    ).n;
    expect(count).toBe(ON_DEMAND_REVIEW_HISTORY);
    const orphans = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM on_demand_review_findings f
            WHERE f.session_id = ? AND NOT EXISTS (SELECT 1 FROM on_demand_reviews r WHERE r.id = f.review_id)`,
        )
        .get(sessionId) as { n: number }
    ).n;
    expect(orphans).toBe(0);
    expect(service.history(sessionId)).toHaveLength(ON_DEMAND_REVIEW_HISTORY);
  });
});
