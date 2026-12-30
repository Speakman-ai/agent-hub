import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinalizeReviewRoundRow, FinalizeRunRow, RouteDeps, SessionRow } from '../types.js';

// A run that stopped on a dispute waits for a decision. A question asked in the
// session must not restart it, on the Hub or on the owner's machine. The commit
// that counts is the one the run stopped on: fix rounds and the rebase move HEAD
// past the commit the run was started for.

const startHub = vi.fn(async () => ({ ok: true }));
vi.mock('./trigger-run.js', () => ({ startFinalizeRunBackground: () => startHub() }));
vi.mock('./push-run.js', () => ({ runFinalizePush: vi.fn() }));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'c1' } }),
}));
vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: async () => ({ ok: true }),
}));

let head: string | null;
vi.mock('../session-worktree-io.js', () => ({
  sessionWorktreeIoFor: async () => ({
    git: async () =>
      head ? { exitCode: 0, stdout: `${head}\n`, stderr: '' } : { exitCode: 1, stdout: '' },
  }),
}));
const startDesktop = vi.fn(() => ({ ok: true }));
vi.mock('../desktop-runner/finalize-handoff.js', () => ({
  startDesktopFinalizeForAutomation: () => startDesktop(),
  readDesktopSessionHead: async () => head,
}));
let ruling: unknown;
vi.mock('./dispute-ruling.js', () => ({ getDisputeRulingForRun: () => ruling }));

import {
  maybeAutoStartFinalizeForSession,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';

const STARTED_ON = 'a'.repeat(40);
const STOPPED_ON = 'b'.repeat(40);
const NEW_COMMIT = 'c'.repeat(40);

let latest: Partial<FinalizeRunRow>;
let round: Partial<FinalizeReviewRoundRow> | undefined;

const REVIEW: Partial<FinalizeRunRow> = {
  id: 'r1',
  status: 'disputed',
  failure_reason: 'review_disputed',
  head_sha: STARTED_ON,
};
const QA: Partial<FinalizeRunRow> = {
  ...REVIEW,
  failure_reason: 'qa_disputed',
  qa_outcome: JSON.stringify({ status: 'failed', mode: 'required', headSha: STOPPED_ON }),
};

const PATHS = [
  { path: 'Hub', runner: { worktree_path: '/wt' }, start: startHub, other: startDesktop },
  {
    path: 'desktop',
    runner: { runner_kind: 'desktop', runner_machine_id: 'm1', runner_machine_name: 'Laptop' },
    start: startDesktop,
    other: startHub,
  },
];

describe.each(PATHS)('auto-start after a disputed run ($path)', ({ runner, start, other }) => {
  beforeEach(() => {
    startHub.mockClear();
    startDesktop.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    ruling = null;
    latest = REVIEW;
    round = { head_sha: STOPPED_ON };
    head = STOPPED_ON;
    const session = {
      id: 's1',
      agent_id: 'a1',
      last_turn_error: null,
      finalize_automation: 'merge',
      ...runner,
    } as unknown as SessionRow;
    setFinalizeAutomationRouteDeps({
      stmts: {
        getSession: { get: () => session },
        getLatestFinalizeRunForSession: { get: () => latest },
        getLatestFinalizeReviewRoundForRun: { get: () => round },
        getPushedFinalizeRunForSession: { get: () => undefined },
        countQueuedMessages: { get: () => ({ n: 0 }) },
        getActiveTask: { get: () => undefined },
      },
      activeProcesses: new Map(),
      findAgent: () => ({ project: { id: 'p1' } }),
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);
  });

  const turnEnds = async () => {
    await maybeAutoStartFinalizeForSession('s1');
    expect(other).not.toHaveBeenCalled();
    return start.mock.calls.length;
  };

  it('a question with no commit does not restart it', async () => {
    expect(await turnEnds()).toBe(0);
  });

  it('a new commit restarts it', async () => {
    head = NEW_COMMIT;
    expect(await turnEnds()).toBe(1);
  });

  it.each(['agent', 'reviewer'])('a ruling for the %s releases it', async (side) => {
    ruling = { run_id: 'r1', ruling: side };
    expect(await turnEnds()).toBe(1);
  });

  it('waits when the commit cannot be read or was not recorded', async () => {
    head = null;
    expect(await turnEnds()).toBe(0);
    head = NEW_COMMIT;
    round = undefined;
    expect(await turnEnds()).toBe(0);
  });

  it('a manual start takes over: the dispute no longer holds automation', async () => {
    latest = { id: 'r2', status: 'failed', failure_reason: 'checks_failed', head_sha: STOPPED_ON };
    expect(await turnEnds()).toBe(1);
  });

  it('a disputed QA result restarts on a new commit, not on a question', async () => {
    latest = QA;
    round = { head_sha: STARTED_ON };
    expect(await turnEnds()).toBe(0);
    head = NEW_COMMIT;
    expect(await turnEnds()).toBe(1);
  });

  it('a disputed QA result, which takes no ruling, goes on when the commit is unknown', async () => {
    latest = QA;
    head = null;
    expect(await turnEnds()).toBe(1);
  });
});
