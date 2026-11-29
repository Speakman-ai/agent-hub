import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RouteDeps, SessionRow } from '../types.js';

// Regression: a turn ended at Auto Merge while the user had a message queued
// (or sent interrupt-now). End-of-turn auto-start kicked off Finalize, which
// locks the worktree, and drainQueue refuses to run while it is locked, so the
// user's message sat behind rebase/review/checks instead of reaching the agent.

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
let onProbe: () => void = () => {};
vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: async () => {
    onProbe();
    return { ok: true };
  },
}));

import {
  maybeAutoStartFinalizeForSession,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';

const session = {
  id: 's1',
  agent_id: 'a1',
  worktree_path: '/wt',
  last_turn_error: null,
} as unknown as SessionRow;

let queued = 0;
let activeTask: unknown;
const activeProcesses = new Map<string, unknown>();

function wire(): void {
  setFinalizeAutomationRouteDeps({
    stmts: {
      getSession: { get: () => session },
      getLatestFinalizeRunForSession: { get: () => undefined },
      getPushedFinalizeRunForSession: { get: () => undefined },
      countQueuedMessages: { get: () => ({ n: queued }) },
      getActiveTask: { get: () => activeTask },
    },
    activeProcesses,
    findAgent: () => ({ project: { id: 'p1' } }),
    broadcast: vi.fn(),
    config: {},
  } as unknown as RouteDeps);
}

describe('finalize auto-start — pending chat gate', () => {
  beforeEach(() => {
    startFinalizeRunBackground.mockClear();
    queued = 0;
    activeTask = undefined;
    activeProcesses.clear();
    onProbe = () => {};
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    wire();
  });

  it('starts Finalize when nothing is pending', async () => {
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);
  });

  it('does not start Finalize while a message is queued', async () => {
    queued = 1;
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });

  it('does not start Finalize while a new turn is already running', async () => {
    activeProcesses.set('s1', {});
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });

  it('re-checks after the worktree probe so a message sent mid-probe wins', async () => {
    onProbe = () => {
      queued = 1;
    };
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });
});
