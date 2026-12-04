/**
 * Finalize on a desktop-run session's machine: preflight, the level's
 * stopping point, the hand-off after approval, and failures that leave the
 * session local. The runner is a fake registry; the orchestrator is a stub
 * except where the machine rebase phase is exercised on its own.
 */
import { noteReviewEngineFailure } from './desktop-reviewer.js';
import { parseFinalizeReviewEngineChoice } from '../../shared/utils/engineStartFailure.js';
import '../test/setup.js';
import { v4 as uuidv4 } from 'uuid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import type { KanbanCardRow, MessageRow, Project, RouteDeps, SessionRow } from '../types.js';
import type { FinalizeGitState } from '../../shared/utils/desktopRunnerProtocol.js';
import type { DesktopRunnerFinalizeGitOutcome } from '../desktop-runner/registry.js';
import { desktopRunnerTarget } from '../desktop-runner/session-runner.js';
import {
  buildMachineConflictMessage,
  createMachineGit,
  createMachineRebasePhase,
  desktopOrchestratorDeps,
  preflightRefusal,
  runDesktopFinalize,
  type DesktopFinalizeOptions,
} from './desktop-finalize.js';
import { abortFinalizeRunInProcess, createFinalizeRunSignal } from './run-abort-registry.js';
import { computeIdempotencyKey } from './finalize-keys.js';
import type { ReviewDiffPayload } from '../../shared/utils/desktopRunnerProtocol.js';
import type { OrchestratorDeps, OrchestratorOptions, OrchestratorOutcome } from './orchestrator.js';

const stmts = getStmts();
const OWNER = 'user-local-finalize';
const MACHINE = 'machine-1';
const HEAD = 'a'.repeat(40);
const card = { id: 'card-1', epic_id: null, pr_base_branch: null } as unknown as KanbanCardRow;
const project = { id: 'proj-local', name: 'P', agents: [] } as unknown as Project;

function createSession(level: 'manual' | 'review' | 'push' | 'merge' = 'manual'): SessionRow {
  const id = uuidv4();
  stmts.createSession.run(id, 'agent-dev', 'Laptop work', 'claude-code', 'sonnet', 0, 0, 1);
  stmts.setSessionDesktopRunner.run(MACHINE, 'Laptop', id);
  stmts.setSessionRunnerWorkspace.run('feat/x', 'session-abc', id);
  getDb().prepare('UPDATE sessions SET finalize_automation = ? WHERE id = ?').run(level, id);
  return stmts.getSession.get(id) as SessionRow;
}

const messages = (id: string) =>
  (
    getDb()
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid')
      .all(id) as MessageRow[]
  ).map((m) => m.content);

function state(over: Partial<FinalizeGitState> = {}): FinalizeGitState {
  return { branch: 'feat/x', headSha: HEAD, dirtyFiles: [], ...over };
}

/** A registry whose machine answers `finalize-git` from `answer`. */
function fakeRegistry(
  answer: (op: 'status' | 'rebase') => DesktopRunnerFinalizeGitOutcome,
  online = true,
) {
  const ops: string[] = [];
  return {
    ops,
    registry: {
      getRunner: vi.fn(() => (online ? ({ machineId: MACHINE } as never) : null)),
      requestFinalizeGit: vi.fn(
        async (_u: string, _m: string, req: { op: 'status' | 'rebase' }) => {
          ops.push(req.op);
          return answer(req.op);
        },
      ),
      on: vi.fn(),
      off: vi.fn(),
    },
  };
}

const deps = () => ({ stmts, broadcast: vi.fn() }) as unknown as RouteDeps;

function run(
  session: SessionRow,
  registry: ReturnType<typeof fakeRegistry>['registry'],
  over: Partial<DesktopFinalizeOptions> & {
    mode?: 'full' | 'review';
    automated?: boolean;
    automationGate?: () => string | null;
    reviewerEngine?: { engine: string; remember: boolean };
  } = {},
) {
  const handoff = vi.fn().mockResolvedValue(undefined);
  const runFinalize = vi
    .fn<(d: OrchestratorDeps, o: OrchestratorOptions) => Promise<OrchestratorOutcome>>()
    .mockResolvedValue({ kind: 'ready_to_push', runId: 'local-run' });
  const promise = runDesktopFinalize(
    deps(),
    {
      project,
      card,
      session,
      ownerUserId: OWNER,
      target: desktopRunnerTarget(session)!,
      pushTarget: 'hub',
      mode: over.mode ?? 'full',
      triggerSource: over.automated ? 'agent_block' : 'ui_button',
      ...(over.reviewerEngine ? { reviewerEngine: over.reviewerEngine } : {}),
      ...(over.automated
        ? {
            automated: true,
            automationGate: over.automationGate ?? (() => switchGate(registry)),
          }
        : {}),
    },
    {
      registry: registry as never,
      holdMs: 30,
      buildDeps: () => ({ stmts }) as unknown as OrchestratorDeps,
      runFinalize,
      handoff,
      defaultBranch: async () => 'main',
      ...over,
    },
  );
  return {
    promise,
    handoff,
    runFinalize: (over.runFinalize as unknown as typeof runFinalize | undefined) ?? runFinalize,
  };
}

/** The machine-switch part of the real gate (`desktopAutomationRefusal`). */
function switchGate(registry: { getRunner: (u: string, m: string) => unknown }): string | null {
  const info = registry.getRunner(OWNER, MACHINE) as { automatedTurns?: boolean } | null;
  return info?.automatedTurns === false
    ? 'automated turns are turned off in the desktop app on Laptop.'
    : null;
}

describe('preflight on the machine', () => {
  it('refuses uncommitted changes, another branch and a detached HEAD', () => {
    const session = { runner_branch: 'feat/x' } as SessionRow;
    expect(preflightRefusal(state({ dirtyFiles: ['a.ts'] }), session, 'Laptop')).toContain(
      'uncommitted changes (`a.ts`)',
    );
    expect(preflightRefusal(state({ branch: 'main' }), session, 'Laptop')).toContain(
      'not the session branch `feat/x`',
    );
    expect(preflightRefusal(state({ branch: null }), session, 'Laptop')).toContain('detached');
    expect(preflightRefusal(state(), session, 'Laptop')).toBeNull();
  });

  it('stops before any run when the worktree is dirty, and stays local', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state({ dirtyFiles: ['src/a.ts'] }) }));
    const { promise, handoff, runFinalize } = run(session, fake.registry);
    expect(await promise).toMatchObject({ kind: 'refused' });
    expect(runFinalize).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('Finalize stopped on Laptop');
    expect(messages(session.id).at(-1)).toContain('nothing was pushed');
  });

  it('waits for an offline machine, then stops when it does not come back', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }), false);
    const { promise, runFinalize } = run(session, fake.registry);
    expect(await promise).toMatchObject({ kind: 'refused' });
    expect(fake.registry.requestFinalizeGit).not.toHaveBeenCalled();
    expect(runFinalize).not.toHaveBeenCalled();
    const notes = messages(session.id);
    expect(notes.some((n) => n.includes('waiting for Laptop to reconnect'))).toBe(true);
    expect(notes.at(-1)).toContain('did not reconnect in time');
    expect(desktopRunnerTarget(stmts.getSession.get(session.id) as SessionRow)).not.toBeNull();
  });
});

describe('where each level stops', () => {
  it.each([
    ['manual', false],
    ['review', false],
    ['push', true],
    ['merge', true],
  ] as const)('%s: hands off after approval = %s', async (level, handsOff) => {
    const session = createSession(level);
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const { promise, handoff, runFinalize } = run(session, fake.registry);
    const result = await promise;

    // The machine run: review only, recorded on the machine, acting for the owner.
    expect(runFinalize).toHaveBeenCalledTimes(1);
    expect(runFinalize.mock.calls[0][1]).toMatchObject({
      mode: 'review',
      runner: { machineId: MACHINE, machineName: 'Laptop' },
      worktreePath: `desktop:${MACHINE}`,
      triggeredByUserId: OWNER,
      headSha: HEAD,
      branch: 'feat/x',
      baseBranch: 'main',
    });
    if (handsOff) {
      expect(result).toMatchObject({ kind: 'handed_off', runId: 'local-run' });
      expect(handoff).toHaveBeenCalledWith({ approvalRunId: 'local-run', headSha: HEAD });
    } else {
      expect(result).toMatchObject({ kind: 'approved_local' });
      expect(handoff).not.toHaveBeenCalled();
      expect(messages(session.id).at(-1)).toContain('Approved on Laptop');
      expect(messages(session.id).at(-1)).toContain('Nothing was pushed');
    }
  });

  it('reads the level again at approval: lowered to Build and Review mid-review, it stays local', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const runFinalize = vi.fn(async () => {
      getDb()
        .prepare('UPDATE sessions SET finalize_automation = ? WHERE id = ?')
        .run('review', session.id);
      return { kind: 'ready_to_push', runId: 'local-run' } as OrchestratorOutcome;
    });
    const { promise, handoff } = run(session, fake.registry, { runFinalize: runFinalize as never });
    expect(await promise).toMatchObject({ kind: 'approved_local' });
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('Build and Review');
  });

  it('reads the level again at approval: raised to Auto Merge mid-review, it hands off', async () => {
    const session = createSession('manual');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const runFinalize = vi.fn(async () => {
      getDb()
        .prepare('UPDATE sessions SET finalize_automation = ? WHERE id = ?')
        .run('merge', session.id);
      return { kind: 'ready_to_push', runId: 'local-run' } as OrchestratorOutcome;
    });
    const { promise, handoff } = run(session, fake.registry, { runFinalize: runFinalize as never });
    expect(await promise).toMatchObject({ kind: 'handed_off' });
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('passes a picked review engine to the run, and offers the usable ones when the engine could not start', async () => {
    const session = createSession('review');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const runFinalize = vi.fn(async (_d: OrchestratorDeps, o: OrchestratorOptions) => {
      expect(o.reviewerEngine).toEqual({ engine: 'codex-cli', remember: false });
      o.onRunCreated?.('local-run-engine');
      noteReviewEngineFailure('local-run-engine', {
        engine: 'codex-cli',
        kind: 'broken_install',
        usableEngines: ['claude-code'],
      });
      return {
        kind: 'failed',
        runId: 'local-run-engine',
        failureReason: 'review_failed',
        detail: 'reviewer agent failed: Codex could not start on Laptop.',
      } as OrchestratorOutcome;
    });
    const { promise } = run(session, fake.registry, {
      runFinalize: runFinalize as never,
      reviewerEngine: { engine: 'codex-cli', remember: false },
    });
    expect(await promise).toMatchObject({ kind: 'failed' });
    const note = (
      getDb()
        .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid')
        .all(session.id) as MessageRow[]
    ).at(-1)!;
    expect(note.content.split('Codex could not start').length - 1).toBe(1);
    expect(parseFinalizeReviewEngineChoice(note.metadata)).toEqual({
      projectId: expect.any(String),
      sessionId: session.id,
      cardId: expect.any(String),
      machine: 'Laptop',
      engine: 'codex-cli',
      engineChoices: ['claude-code'],
    });
  });

  it('does not hand off when Stop lands after approval', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const runFinalize = vi.fn(async (_d: OrchestratorDeps, o: OrchestratorOptions) => {
      o.onRunCreated?.('local-run-stop');
      abortFinalizeRunInProcess('local-run-stop');
      return { kind: 'ready_to_push', runId: 'local-run-stop' } as OrchestratorOutcome;
    });
    const { promise, handoff } = run(session, fake.registry, { runFinalize: runFinalize as never });
    expect(await promise).toMatchObject({ kind: 'failed' });
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('cancelled after the review approved');
  });

  it('does not hand off a session that left the machine or was archived meanwhile', async () => {
    for (const change of [
      'UPDATE sessions SET runner_kind = NULL WHERE id = ?',
      "UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?",
    ]) {
      const session = createSession('merge');
      const fake = fakeRegistry(() => ({ ok: true, state: state() }));
      const runFinalize = vi.fn(async () => {
        getDb().prepare(change).run(session.id);
        return { kind: 'ready_to_push', runId: 'local-run' } as OrchestratorOutcome;
      });
      const { promise, handoff } = run(session, fake.registry, {
        runFinalize: runFinalize as never,
      });
      expect(await promise).toMatchObject({ kind: 'failed' });
      expect(handoff).not.toHaveBeenCalled();
    }
  });

  it('a review-only press never hands off, even at Auto Merge', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const { promise, handoff } = run(session, fake.registry, { mode: 'review' });
    expect(await promise).toMatchObject({ kind: 'approved_local' });
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('review-only run');
  });

  it('continues from a stored approval of the same head without reviewing again', async () => {
    const session = createSession('manual');
    const runId = `approved-${uuidv4()}`;
    stmts.insertFinalizeRun.run(
      runId,
      card.id,
      session.id,
      project.id,
      'feat/x',
      HEAD,
      `key-${runId}`,
      'queued',
      null,
      'ui_button',
      `desktop:${MACHINE}`,
      OWNER,
      OWNER,
      `${OWNER}@local`,
      null,
      Date.now(),
      'review',
    );
    stmts.setFinalizeRunRunner.run(MACHINE, 'Laptop', null, runId);
    stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
    stmts.markFinalizeRunReadyToPush.run(HEAD, runId);

    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const { promise, handoff, runFinalize } = run(session, fake.registry);
    expect(await promise).toMatchObject({ kind: 'handed_off', runId });
    expect(runFinalize).not.toHaveBeenCalled();
    expect(handoff).toHaveBeenCalledWith({ approvalRunId: runId, headSha: HEAD });

    // A commit after the approval means a fresh review on the machine.
    const moved = createSession('manual');
    getDb().prepare('UPDATE finalize_runs SET session_id = ? WHERE id = ?').run(moved.id, runId);
    const fake2 = fakeRegistry(() => ({ ok: true, state: state({ headSha: 'b'.repeat(40) }) }));
    const second = run(moved, fake2.registry);
    expect(await second.promise).toMatchObject({ kind: 'approved_local' });
    expect(second.runFinalize).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'failed',
      {
        kind: 'failed',
        runId: 'r',
        status: 'failed',
        failureReason: 'review_failed',
        detail: 'claude-code is not signed in on Laptop',
      },
    ],
    ['cancelled', { kind: 'cancelled', runId: 'r' }],
    ['stalled', { kind: 'stalled', runId: 'r' }],
  ] as const)('a %s run stays on the machine with the reason', async (_label, outcome) => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const runFinalize = vi.fn().mockResolvedValue(outcome);
    const { promise, handoff } = run(session, fake.registry, { runFinalize: runFinalize as never });
    expect(await promise).toMatchObject({ kind: 'failed' });
    expect(handoff).not.toHaveBeenCalled();
    const last = messages(session.id).at(-1)!;
    expect(last).toContain('Finalize stopped on Laptop');
    expect(last).toContain('still runs on Laptop');
    if (outcome.kind === 'failed') expect(last).toContain('not signed in');
    expect(desktopRunnerTarget(stmts.getSession.get(session.id) as SessionRow)).not.toBeNull();
  });
});

describe('the rebase on the machine', () => {
  function phaseDeps() {
    return {
      stmts: {
        getFinalizeRun: { get: vi.fn() },
        updateFinalizeRunPhase: { run: vi.fn() },
        updateFinalizeRunActiveSeconds: { run: vi.fn() },
        failFinalizeRun: { run: vi.fn() },
      },
      broadcast: vi.fn(),
      dispatchAndWaitForTurnEnd: vi.fn().mockResolvedValue({ userMessagePersisted: true }),
    };
  }
  const phaseOpts = {
    runId: 'run-1',
    worktreePath: 'desktop:m',
    baseBranch: 'main',
    card,
    project,
  };

  it('sends a conflict to the session agent, then rebases again', async () => {
    const answers: DesktopRunnerFinalizeGitOutcome[] = [
      { ok: true, state: state({ rebase: 'conflict', conflictFiles: ['src/a.ts'] }) },
      { ok: true, state: state({ rebase: 'rebased', headSha: 'c'.repeat(40) }) },
    ];
    const machineGit = vi.fn(async () => answers.shift()!);
    const d = phaseDeps();
    const outcome = await createMachineRebasePhase(machineGit, {
      sessionId: 's1',
      machine: 'Laptop',
    })(d as never, phaseOpts);
    expect(outcome).toMatchObject({
      kind: 'success',
      rebaseKind: 'rebased',
      conflictsDispatchedCount: 1,
    });
    expect(d.dispatchAndWaitForTurnEnd).toHaveBeenCalledWith({
      sessionId: 's1',
      cardId: card.id,
      body: buildMachineConflictMessage('main', ['src/a.ts'], 'Laptop'),
    });
    expect(machineGit).toHaveBeenCalledTimes(2);
  });

  it('fails the run when conflicts keep coming back, or the machine cannot rebase', async () => {
    const conflict: DesktopRunnerFinalizeGitOutcome = {
      ok: true,
      state: state({ rebase: 'conflict', conflictFiles: ['x'] }),
    };
    const d = phaseDeps();
    const stuck = await createMachineRebasePhase(
      vi.fn(async () => conflict),
      {
        sessionId: 's1',
        machine: 'Laptop',
      },
    )(d as never, phaseOpts);
    expect(stuck).toMatchObject({ kind: 'failed', failureReason: 'rebase_aborted' });
    expect(d.dispatchAndWaitForTurnEnd).toHaveBeenCalledTimes(3);

    const offline = await createMachineRebasePhase(
      vi.fn(
        async () =>
          ({ ok: false, code: 'offline', message: 'Laptop did not reconnect in time.' }) as const,
      ),
      { sessionId: 's1', machine: 'Laptop' },
    )(phaseDeps() as never, phaseOpts);
    expect(offline).toMatchObject({ kind: 'failed' });
    expect((offline as { detail: string }).detail).toContain('did not reconnect');
  });

  it('stops after a conflict-fix turn when Finalize is cancelled meanwhile', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    const machineGit = vi.fn(async () => ({
      ok: true as const,
      state: state({ rebase: 'conflict', conflictFiles: ['src/a.ts'] }),
    }));
    const d = phaseDeps();
    d.dispatchAndWaitForTurnEnd.mockImplementation(async () => {
      abort();
      return { userMessagePersisted: true };
    });
    const outcome = await createMachineRebasePhase(machineGit, {
      sessionId: 's1',
      machine: 'Laptop',
      signal,
    })(d as never, phaseOpts);
    expect(machineGit).toHaveBeenCalledTimes(1);
    expect(d.dispatchAndWaitForTurnEnd).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ kind: 'failed', detail: 'cancelled' });
    // The cancel route owns the run's status.
    expect(d.stmts.failFinalizeRun.run).not.toHaveBeenCalled();
  });

  it('sends nothing to an online machine once Finalize is cancelled', async () => {
    const session = createSession();
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const { signal, abort } = createFinalizeRunSignal();
    const machineGit = createMachineGit(
      deps(),
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        ownerUserId: OWNER,
        target: desktopRunnerTarget(session)!,
        baseBranch: 'main',
        signal,
      },
      { registry: fake.registry as never },
    );
    abort();
    expect(await machineGit('rebase')).toMatchObject({ ok: false, code: 'cancelled' });
    expect(fake.registry.requestFinalizeGit).not.toHaveBeenCalled();
  });

  it('pins the branch preflight accepted on every later machine step', async () => {
    const session = createSession();
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const machineGit = createMachineGit(
      deps(),
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        ownerUserId: OWNER,
        target: desktopRunnerTarget(session)!,
        baseBranch: 'main',
      },
      { registry: fake.registry as never },
    );
    await machineGit('status');
    machineGit.lockBranch('feat/x');
    await machineGit('rebase');
    const calls = fake.registry.requestFinalizeGit.mock.calls as unknown as Array<
      [string, string, Record<string, unknown>]
    >;
    expect(calls[0][2]).not.toHaveProperty('expectedBranch');
    expect(calls[1][2]).toMatchObject({ op: 'rebase', expectedBranch: 'feat/x' });
  });

  it('reads the head and uncommitted files from the machine', async () => {
    const machineGit = vi.fn(async () => ({
      ok: true as const,
      state: state({ headSha: 'd'.repeat(40), dirtyFiles: ['a.ts'] }),
    }));
    const d = desktopOrchestratorDeps({} as OrchestratorDeps, machineGit, {
      sessionId: 's1',
      machine: 'Laptop',
    });
    expect(await d.resolveHeadSha!('desktop:m')).toBe('d'.repeat(40));
    expect(await d.resolveUncommittedChanges!('desktop:m')).toEqual({
      dirty: true,
      summary: ['a.ts'],
    });
  });

  it('asks the machine with the session, project and base', async () => {
    const session = createSession();
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const machineGit = createMachineGit(
      deps(),
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        ownerUserId: OWNER,
        target: desktopRunnerTarget(session)!,
        baseBranch: 'release/1',
      },
      { registry: fake.registry as never },
    );
    await machineGit('rebase');
    expect(fake.registry.requestFinalizeGit).toHaveBeenCalledWith(
      OWNER,
      MACHINE,
      { sessionId: session.id, remoteProjectId: project.id, op: 'rebase', baseBranch: 'release/1' },
      undefined,
    );
  });
});

function diff(changedFiles: string[]): ReviewDiffPayload {
  return {
    baseSha: 'b'.repeat(40),
    headSha: HEAD,
    changedFiles,
    unifiedDiff: changedFiles.length ? 'diff --git a/x b/x' : '',
    omittedFileCount: 0,
    omittedFiles: [],
    severedPatch: false,
    diffDegraded: false,
    fileListUnavailable: false,
  };
}

function insertRun(sessionId: string, status: string, mode: 'review' | 'full' = 'review'): string {
  const runId = `run-${uuidv4()}`;
  const key = computeIdempotencyKey({
    projectId: project.id,
    branch: 'feat/x',
    headSha: HEAD,
    mode,
    attempt: 1,
  });
  stmts.insertFinalizeRun.run(
    runId,
    card.id,
    sessionId,
    project.id,
    'feat/x',
    HEAD,
    key,
    'queued',
    null,
    'agent_block',
    `desktop:${MACHINE}`,
    OWNER,
    OWNER,
    `${OWNER}@local`,
    null,
    Date.now(),
    mode,
  );
  getDb().prepare('UPDATE finalize_runs SET status = ? WHERE id = ?').run(status, runId);
  return runId;
}

describe('started by Finalize automation', () => {
  // Every test uses the same project, branch and head, so the same run keys.
  beforeEach(() => {
    getDb().prepare('DELETE FROM finalize_runs WHERE project_id = ?').run(project.id);
  });

  it('runs the same review flow and hands off at Auto Merge', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const requestReviewDiff = vi.fn(async () => ({ ok: true as const, diff: diff(['a.ts']) }));
    const { promise, handoff, runFinalize } = run(
      session,
      { ...fake.registry, requestReviewDiff } as never,
      { automated: true },
    );
    expect(await promise).toMatchObject({ kind: 'handed_off', runId: 'local-run' });
    expect(runFinalize.mock.calls[0][1]).toMatchObject({
      triggerSource: 'agent_block',
      triggeredByUserId: OWNER,
      mode: 'review',
    });
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('stops at approval at Build and Review', async () => {
    const session = createSession('review');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const { promise, handoff } = run(session, fake.registry, { automated: true });
    expect(await promise).toMatchObject({ kind: 'approved_local' });
    expect(handoff).not.toHaveBeenCalled();
  });

  it('skips quietly when the branch on the machine has nothing against the base', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const requestReviewDiff = vi.fn(async () => ({ ok: true as const, diff: diff([]) }));
    const { promise, runFinalize, handoff } = run(
      session,
      { ...fake.registry, requestReviewDiff } as never,
      { automated: true },
    );
    expect(await promise).toMatchObject({ kind: 'skipped' });
    expect(requestReviewDiff).toHaveBeenCalledWith(OWNER, MACHINE, {
      sessionId: session.id,
      remoteProjectId: project.id,
      baseBranch: 'main',
    });
    expect(runFinalize).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id)).toHaveLength(0);
  });

  it.each(['failed', 'disputed', 'cancelled'])(
    'does not open another run for a commit whose run is %s',
    async (status) => {
      const session = createSession('merge');
      insertRun(session.id, status);
      const fake = fakeRegistry(() => ({ ok: true, state: state() }));
      const { promise, runFinalize } = run(session, fake.registry, { automated: true });
      expect(await promise).toMatchObject({ kind: 'skipped' });
      expect(runFinalize).not.toHaveBeenCalled();
      expect(messages(session.id)).toHaveLength(0);
    },
  );

  it('never switches engine after a review whose engine could not start; a person picks one', async () => {
    const session = createSession('merge');
    const failedId = insertRun(session.id, 'failed');
    getDb()
      .prepare('UPDATE finalize_runs SET phase_detail = ? WHERE id = ?')
      .run(
        JSON.stringify({
          kind: 'review_engine_unavailable',
          machine: 'Laptop',
          engine: 'codex-cli',
          failure: 'broken_install',
          usableEngines: ['claude-code'],
          ref: null,
        }),
        failedId,
      );
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    // Automation at turn end: the failed run stands, nothing retries or switches.
    for (let i = 0; i < 2; i++) {
      const auto = run(session, fake.registry, { automated: true });
      expect(await auto.promise).toMatchObject({ kind: 'skipped' });
      expect(auto.runFinalize).not.toHaveBeenCalled();
    }
    // The person picks Claude Code: a fresh attempt reviews with it.
    const picked = run(session, fake.registry, {
      reviewerEngine: { engine: 'claude-code', remember: true },
    });
    await picked.promise;
    expect(picked.runFinalize).toHaveBeenCalledTimes(1);
    expect(picked.runFinalize.mock.calls[0][1]).toMatchObject({
      attempt: 2,
      reviewerEngine: { engine: 'claude-code', remember: true },
    });
  });

  it('does not hand off a stored approval below Build and Push', async () => {
    const session = createSession('review');
    const runId = insertRun(session.id, 'queued');
    stmts.setFinalizeRunRunner.run(MACHINE, 'Laptop', null, runId);
    stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
    stmts.markFinalizeRunReadyToPush.run(HEAD, runId);
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const { promise, handoff, runFinalize } = run(session, fake.registry, { automated: true });
    expect(await promise).toMatchObject({ kind: 'skipped' });
    expect(handoff).not.toHaveBeenCalled();
    expect(runFinalize).not.toHaveBeenCalled();
  });

  it('says once that the worktree is dirty, not at every turn end', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state({ dirtyFiles: ['a.ts'] }) }));
    expect(await run(session, fake.registry, { automated: true }).promise).toMatchObject({
      kind: 'refused',
    });
    expect(await run(session, fake.registry, { automated: true }).promise).toMatchObject({
      kind: 'refused',
    });
    expect(messages(session.id).filter((m) => m.includes('uncommitted changes'))).toHaveLength(1);
  });

  it('waits for an offline machine and starts when it reconnects', async () => {
    const session = createSession('merge');
    let online = false;
    let onConnect: ((info: { userId: string; machineId: string }) => void) | null = null;
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => (online ? ({ machineId: MACHINE } as never) : null)),
      on: vi.fn((_e: string, fn: typeof onConnect) => {
        onConnect = fn;
      }),
    };
    const { promise, runFinalize, handoff } = run(session, registry, {
      automated: true,
      holdMs: 60_000,
    });
    await vi.waitFor(() => expect(onConnect).not.toBeNull());
    expect(messages(session.id).at(-1)).toContain('waiting for Laptop to reconnect');
    expect(runFinalize).not.toHaveBeenCalled();
    online = true;
    onConnect!({ userId: OWNER, machineId: MACHINE });
    expect(await promise).toMatchObject({ kind: 'handed_off' });
    expect(runFinalize).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('fails cleanly at the hold limit and leaves the session local', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }), false);
    const { promise, runFinalize, handoff } = run(session, fake.registry, { automated: true });
    expect(await promise).toMatchObject({ kind: 'refused' });
    expect(runFinalize).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('did not reconnect in time');
    expect(desktopRunnerTarget(stmts.getSession.get(session.id) as SessionRow)).not.toBeNull();
  });

  it('a step mid-run waits for the machine and resumes when it is back', async () => {
    const session = createSession('merge');
    let online = true;
    let onConnect: ((info: { userId: string; machineId: string }) => void) | null = null;
    const fake = fakeRegistry(() => ({ ok: true, state: state({ rebase: 'rebased' }) }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => (online ? ({ machineId: MACHINE } as never) : null)),
      on: vi.fn((_e: string, fn: typeof onConnect) => {
        onConnect = fn;
      }),
    };
    const machineGit = createMachineGit(
      deps(),
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        ownerUserId: OWNER,
        target: desktopRunnerTarget(session)!,
        baseBranch: 'main',
      },
      { registry: registry as never, holdMs: 60_000 },
    );
    expect(await machineGit('status')).toMatchObject({ ok: true });
    online = false;
    const rebase = machineGit('rebase');
    await vi.waitFor(() => expect(onConnect).not.toBeNull());
    expect(messages(session.id).at(-1)).toContain('waiting for Laptop to reconnect');
    online = true;
    onConnect!({ userId: OWNER, machineId: MACHINE });
    expect(await rebase).toMatchObject({ ok: true, state: { rebase: 'rebased' } });
    expect(fake.ops).toEqual(['status', 'rebase']);
  });

  describe('the run while a machine step waits', () => {
    function rebasingRun(sessionId: string): string {
      const runId = `run-${uuidv4()}`;
      stmts.insertFinalizeRun.run(
        runId,
        card.id,
        sessionId,
        project.id,
        'feat/x',
        HEAD,
        `key-${runId}`,
        'rebasing',
        'rebase',
        'ui_button',
        `desktop:${MACHINE}`,
        OWNER,
        OWNER,
        `${OWNER}@local`,
        null,
        Date.now(),
        'review',
      );
      return runId;
    }

    function offlineMachine() {
      let online = true;
      let onConnect: ((info: { userId: string; machineId: string }) => void) | null = null;
      const fake = fakeRegistry(() => ({ ok: true, state: state({ rebase: 'rebased' }) }));
      const registry = {
        ...fake.registry,
        getRunner: vi.fn(() => (online ? ({ machineId: MACHINE } as never) : null)),
        on: vi.fn((_e: string, fn: typeof onConnect) => {
          onConnect = fn;
        }),
      };
      return {
        registry,
        setOnline: (v: boolean) => {
          online = v;
        },
        connect: () => onConnect?.({ userId: OWNER, machineId: MACHINE }),
        connected: () => onConnect !== null,
      };
    }

    const phaseEvents = (broadcast: ReturnType<typeof vi.fn>) =>
      broadcast.mock.calls
        .map(([e]) => e as Record<string, unknown>)
        .filter((e) => e.type === 'finalize_run_phase_changed');

    it('says the rebase waits for the machine, then reads rebasing again', async () => {
      const session = createSession('merge');
      const runId = rebasingRun(session.id);
      const machine = offlineMachine();
      const broadcast = vi.fn();
      const machineGit = createMachineGit(
        { stmts, broadcast } as unknown as RouteDeps,
        {
          sessionId: session.id,
          remoteProjectId: project.id,
          ownerUserId: OWNER,
          target: desktopRunnerTarget(session)!,
          baseBranch: 'main',
        },
        { registry: machine.registry as never, holdMs: 60_000 },
      );
      machineGit.bindRun(runId);
      machine.setOnline(false);
      const rebase = machineGit('rebase');
      await vi.waitFor(() => expect(machine.connected()).toBe(true));
      expect(phaseEvents(broadcast)).toEqual([
        expect.objectContaining({
          run_id: runId,
          session_id: session.id,
          phase: 'rebase',
          status: 'rebasing',
          phase_detail: expect.objectContaining({ kind: 'waiting_for_machine', machine: 'Laptop' }),
        }),
      ]);
      expect(
        JSON.parse((stmts.getFinalizeRun.get(runId) as { phase_detail: string }).phase_detail),
      ).toMatchObject({ kind: 'waiting_for_machine', machine: 'Laptop' });
      machine.setOnline(true);
      machine.connect();
      expect(await rebase).toMatchObject({ ok: true });
      expect(phaseEvents(broadcast).at(-1)).toMatchObject({
        phase: 'rebase',
        status: 'rebasing',
        phase_detail: null,
      });
      expect(
        (stmts.getFinalizeRun.get(runId) as { phase_detail: string | null }).phase_detail,
      ).toBe(null);
    });

    it('records that the machine did not come back when the hold runs out', async () => {
      const session = createSession('merge');
      const runId = rebasingRun(session.id);
      const machine = offlineMachine();
      const broadcast = vi.fn();
      const machineGit = createMachineGit(
        { stmts, broadcast } as unknown as RouteDeps,
        {
          sessionId: session.id,
          remoteProjectId: project.id,
          ownerUserId: OWNER,
          target: desktopRunnerTarget(session)!,
          baseBranch: 'main',
        },
        { registry: machine.registry as never, holdMs: 20 },
      );
      machineGit.bindRun(runId);
      machine.setOnline(false);
      expect(await machineGit('rebase')).toMatchObject({ ok: false, code: 'offline' });
      expect(phaseEvents(broadcast).map((e) => e.phase_detail)).toEqual([
        expect.objectContaining({ kind: 'waiting_for_machine' }),
        { kind: 'machine_hold_expired', machine: 'Laptop' },
      ]);
    });

    it('preflight waits before the run exists, so only the session note says it', async () => {
      const session = createSession('merge');
      const machine = offlineMachine();
      const broadcast = vi.fn();
      machine.setOnline(false);
      const machineGit = createMachineGit(
        { stmts, broadcast } as unknown as RouteDeps,
        {
          sessionId: session.id,
          remoteProjectId: project.id,
          ownerUserId: OWNER,
          target: desktopRunnerTarget(session)!,
          baseBranch: 'main',
        },
        { registry: machine.registry as never, holdMs: 20 },
      );
      await machineGit('status');
      expect(phaseEvents(broadcast)).toEqual([]);
      expect(messages(session.id).at(-1)).toContain('waiting for Laptop to reconnect');
    });
  });

  it('stops when the machine reconnects with automated turns switched off', async () => {
    const session = createSession('merge');
    let info: { machineId: string; automatedTurns?: boolean } | null = null;
    let onConnect: ((i: { userId: string; machineId: string }) => void) | null = null;
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => info as never),
      on: vi.fn((_e: string, fn: typeof onConnect) => {
        onConnect = fn;
      }),
    };
    const { promise, runFinalize, handoff } = run(session, registry, {
      automated: true,
      holdMs: 60_000,
    });
    await vi.waitFor(() => expect(onConnect).not.toBeNull());
    info = { machineId: MACHINE, automatedTurns: false };
    onConnect!({ userId: OWNER, machineId: MACHINE });
    expect(await promise).toMatchObject({ kind: 'refused' });
    // Nothing reaches the machine once it is back with the switch off.
    expect(fake.ops).toEqual([]);
    expect(runFinalize).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('automated turns are turned off');
  });

  it('does not hand off when automated turns are switched off during the review', async () => {
    const session = createSession('merge');
    let automatedTurns = true;
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => ({ machineId: MACHINE, automatedTurns }) as never),
    };
    const runFinalize = vi.fn(async () => {
      automatedTurns = false;
      return { kind: 'ready_to_push', runId: 'local-run' };
    });
    const { promise, handoff } = run(session, registry, {
      automated: true,
      runFinalize: runFinalize as never,
    });
    expect(await promise).toMatchObject({ kind: 'approved_local' });
    expect(handoff).not.toHaveBeenCalled();
    expect(messages(session.id).at(-1)).toContain('automated turns are turned off');
  });

  it('a person pressing Finalize is not stopped by the switch', async () => {
    const session = createSession('merge');
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => ({ machineId: MACHINE, automatedTurns: false }) as never),
    };
    const { promise, handoff } = run(session, registry);
    expect(await promise).toMatchObject({ kind: 'handed_off' });
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('sends no rebase when the machine reconnects mid-run with automated turns off', async () => {
    const session = createSession('merge');
    let info: { machineId: string; automatedTurns?: boolean } | null = { machineId: MACHINE };
    let onConnect: ((i: { userId: string; machineId: string }) => void) | null = null;
    const fake = fakeRegistry(() => ({ ok: true, state: state({ rebase: 'rebased' }) }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => info as never),
      on: vi.fn((_e: string, fn: typeof onConnect) => {
        onConnect = fn;
      }),
    };
    const machineGit = createMachineGit(
      deps(),
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        ownerUserId: OWNER,
        target: desktopRunnerTarget(session)!,
        baseBranch: 'main',
        automationGate: () => switchGate(registry),
      },
      { registry: registry as never, holdMs: 60_000 },
    );
    expect(await machineGit('status')).toMatchObject({ ok: true });
    info = null;
    const rebase = machineGit('rebase');
    await vi.waitFor(() => expect(onConnect).not.toBeNull());
    info = { machineId: MACHINE, automatedTurns: false };
    onConnect!({ userId: OWNER, machineId: MACHINE });
    expect(await rebase).toMatchObject({ ok: false, code: 'automation_off' });
    expect(fake.ops).toEqual(['status']);
  });

  it('does not hand off a stored approval when someone else changed the level during the wait', async () => {
    const session = createSession('review');
    const runId = insertRun(session.id, 'queued');
    stmts.setFinalizeRunRunner.run(MACHINE, 'Laptop', null, runId);
    stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
    stmts.markFinalizeRunReadyToPush.run(HEAD, runId);
    let online = false;
    let onConnect: ((i: { userId: string; machineId: string }) => void) | null = null;
    const fake = fakeRegistry(() => ({ ok: true, state: state() }));
    const registry = {
      ...fake.registry,
      getRunner: vi.fn(() => (online ? ({ machineId: MACHINE } as never) : null)),
      on: vi.fn((_e: string, fn: typeof onConnect) => {
        onConnect = fn;
      }),
    };
    let setBy = OWNER;
    const { promise, handoff } = run(session, registry, {
      automated: true,
      holdMs: 60_000,
      automationGate: () =>
        setBy === OWNER ? null : 'someone other than its owner set its Finalize level.',
    });
    await vi.waitFor(() => expect(onConnect).not.toBeNull());
    // Raised to Auto Merge by another member while the machine was away.
    getDb()
      .prepare("UPDATE sessions SET finalize_automation = 'merge' WHERE id = ?")
      .run(session.id);
    setBy = 'someone-else';
    online = true;
    onConnect!({ userId: OWNER, machineId: MACHINE });
    expect(await promise).toMatchObject({ kind: 'refused' });
    expect(handoff).not.toHaveBeenCalled();
    expect(fake.ops).toEqual([]);
    expect(messages(session.id).at(-1)).toContain('someone other than its owner');
  });
});
