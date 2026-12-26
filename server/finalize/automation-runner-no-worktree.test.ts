import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteDeps, SessionRow } from '../types.js';

// A session that lost its worktree works in the shared checkout, where Finalize
// cannot run. The skip used to be silent, so people asked why nothing shipped.

const startFinalizeRunBackground = vi.fn(async () => ({ ok: true }));
vi.mock('./trigger-run.js', () => ({
  startFinalizeRunBackground: () => startFinalizeRunBackground(),
}));

import {
  maybeAutoStartFinalizeForSession,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';
import { NO_WORKTREE_NOTICE_KIND } from './no-worktree-notice.js';

let messages: Array<{ content: string; kind: string }>;

function wire(overrides: Partial<SessionRow>, project: Record<string, unknown> = {}): void {
  const session = {
    id: 's1',
    agent_id: 'a1',
    use_worktree: 0,
    worktree_path: '/ws/session-1',
    finalize_automation: 'merge',
    session_mode: 'chat',
    ...overrides,
  };
  setFinalizeAutomationRouteDeps({
    stmts: {
      getSession: { get: () => session },
      countQueuedMessages: { get: () => ({ n: 0 }) },
      getActiveTask: { get: () => undefined },
      getLatestFinalizeRunForSession: { get: () => undefined },
      getPushedFinalizeRunForSession: { get: () => undefined },
      countSessionSystemMessagesByKind: {
        get: (_id: string, kind: string) => ({ n: messages.filter((m) => m.kind === kind).length }),
      },
      addMessage: {
        run: (...a: unknown[]) =>
          messages.push({ content: String(a[3]), kind: JSON.parse(String(a[7])).kind }),
      },
      touchSession: { run: () => {} },
      getMessageById: { get: () => undefined },
    },
    findAgent: () => ({ project: { id: 'p1', ...project } }),
    broadcast: vi.fn(),
    config: {},
  } as unknown as RouteDeps);
}

describe('auto-Finalize without a worktree', () => {
  beforeEach(() => {
    messages = [];
    startFinalizeRunBackground.mockClear();
  });

  it.each([
    ['review', 'Build and Review'],
    ['push', 'Build and Push'],
    ['merge', 'Auto Merge'],
  ])('tells a %s session once that Finalize was skipped', async (level, label) => {
    wire({ finalize_automation: level });
    await maybeAutoStartFinalizeForSession('s1');
    await maybeAutoStartFinalizeForSession('s1');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].kind).toBe(NO_WORKTREE_NOTICE_KIND);
    expect(messages[0].content).toContain('Finalize did not start');
    expect(messages[0].content).toContain(label);
  });

  it.each([
    ['a Build session', { finalize_automation: 'manual' }, {}],
    ['a consult session', { session_mode: 'consult' }, {}],
    ['a workflow project', {}, { mode: 'workflow' }],
  ])('says nothing to %s, which never auto-finalizes', async (_label, session, project) => {
    wire(session as Partial<SessionRow>, project);
    await maybeAutoStartFinalizeForSession('s1');
    expect(messages).toEqual([]);
  });
});
