import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RouteDeps, SessionRow } from '../types.js';

// A desktop-run session's code is on its owner's machine. Its automation
// level may be set ahead of time, but only the owner's Finalize click hands
// the session to the Hub; end-of-turn automation must never start Finalize
// while the session is still desktop-run.

const startFinalizeRunBackground = vi.fn(async () => ({ ok: true }));
vi.mock('./trigger-run.js', () => ({
  startFinalizeRunBackground: () => startFinalizeRunBackground(),
}));
vi.mock('./push-run.js', () => ({ runFinalizePush: vi.fn() }));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'c1' } }),
}));
vi.mock('./automation.js', () => ({
  resolveSessionFinalizeAutomation: () => 'merge',
  shouldAutoStartFinalize: () => true,
  shouldAutoPushAfterReady: () => true,
  shouldEnableAutoMergeForAutomation: () => false,
}));
vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: async () => ({ ok: true }),
}));

import {
  maybeAutoStartFinalizeForSession,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';

let session: SessionRow;

beforeEach(() => {
  startFinalizeRunBackground.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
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
      getLatestFinalizeRunForSession: { get: () => undefined },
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

describe('finalize auto-start on desktop-run sessions', () => {
  it('never starts Finalize while the session runs on a machine', async () => {
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });

  it('applies the level once the hand-off made the session Hub-run', async () => {
    session = {
      ...session,
      runner_kind: null,
      runner_machine_id: null,
      worktree_path: '/wt',
    } as unknown as SessionRow;
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);
  });
});
