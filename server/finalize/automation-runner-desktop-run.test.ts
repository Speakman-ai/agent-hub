import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FinalizeRunRow, RouteDeps, SessionRow } from '../types.js';

// A desktop-run session's code is on its owner's machine. At a level above
// Build, a finished turn there starts the hand-off to the Hub (the same one
// the owner's press runs); a Hub-run session keeps the Hub path.

const startFinalizeRunBackground = vi.fn(async () => ({ ok: true }));
vi.mock('./trigger-run.js', () => ({
  startFinalizeRunBackground: () => startFinalizeRunBackground(),
}));
vi.mock('./push-run.js', () => ({ runFinalizePush: vi.fn() }));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'c1' } }),
}));
vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: async () => ({ ok: true }),
}));
const startDesktop = vi.fn((..._args: unknown[]) => ({ ok: true }) as { ok: boolean });
vi.mock('../desktop-runner/finalize-handoff.js', () => ({
  startDesktopFinalizeForAutomation: (...args: unknown[]) => startDesktop(...args),
}));
import { claimDesktopHandoff, releaseDesktopHandoff } from '../desktop-runner/session-runner.js';
let ruling: unknown = null;
vi.mock('./dispute-ruling.js', () => ({
  getDisputeRulingForRun: () => ruling,
}));

import {
  maybeAutoStartFinalizeForSession,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';

let session: SessionRow;
let latest: Partial<FinalizeRunRow> | undefined;
let queued = 0;

beforeEach(() => {
  startFinalizeRunBackground.mockClear();
  startDesktop.mockClear();
  releaseDesktopHandoff('s1');
  ruling = null;
  latest = undefined;
  queued = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  session = {
    id: 's1',
    agent_id: 'a1',
    worktree_path: null,
    last_turn_error: null,
    finalize_automation: 'merge',
    runner_kind: 'desktop',
    runner_machine_id: 'm1',
    runner_machine_name: 'Laptop',
  } as unknown as SessionRow;
  setFinalizeAutomationRouteDeps({
    stmts: {
      getSession: { get: () => session },
      getLatestFinalizeRunForSession: { get: () => latest },
      getPushedFinalizeRunForSession: { get: () => undefined },
      countQueuedMessages: { get: () => ({ n: queued }) },
      getActiveTask: { get: () => undefined },
    },
    activeProcesses: new Map(),
    findAgent: () => ({ project: { id: 'p1' } }),
    broadcast: vi.fn(),
    config: {},
  } as unknown as RouteDeps);
});

describe('finalize auto-start on desktop-run sessions', () => {
  it.each(['review', 'push', 'merge'])(
    'starts the machine flow after a finished turn at %s',
    async (level) => {
      session = { ...session, finalize_automation: level } as SessionRow;
      await maybeAutoStartFinalizeForSession('s1');
      expect(startDesktop).toHaveBeenCalledTimes(1);
      const [, args] = startDesktop.mock.calls[0] as [unknown, { session: SessionRow }];
      expect(args.session.id).toBe('s1');
      expect(startFinalizeRunBackground).not.toHaveBeenCalled();
    },
  );

  it('never starts at Build', async () => {
    session = { ...session, finalize_automation: 'manual' } as SessionRow;
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).not.toHaveBeenCalled();
  });

  it('waits when the last turn errored or chat is pending', async () => {
    session = { ...session, last_turn_error: 'API Error' } as SessionRow;
    await maybeAutoStartFinalizeForSession('s1');
    session = { ...session, last_turn_error: null } as SessionRow;
    queued = 1;
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).not.toHaveBeenCalled();
  });

  it('does not start while a hand-off to the Hub is going', async () => {
    claimDesktopHandoff('s1');
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).not.toHaveBeenCalled();
  });

  it('waits for a ruling on a disputed run instead of restarting', async () => {
    latest = { id: 'r1', status: 'disputed' };
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).not.toHaveBeenCalled();
    ruling = { run_id: 'r1', ruling: 'reviewer' };
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a ruling on a disputed QA result, which takes none', async () => {
    latest = { id: 'r1', status: 'disputed', failure_reason: 'qa_disputed' };
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).toHaveBeenCalledTimes(1);
  });

  it('does not start once the session shipped', async () => {
    latest = { id: 'r1', status: 'pushed' };
    await maybeAutoStartFinalizeForSession('s1');
    expect(startDesktop).not.toHaveBeenCalled();
  });

  it('keeps the Hub path for a Hub-run session', async () => {
    session = {
      ...session,
      runner_kind: null,
      runner_machine_id: null,
      worktree_path: '/wt',
    } as unknown as SessionRow;
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);
    expect(startDesktop).not.toHaveBeenCalled();
  });
});
