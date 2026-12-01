import { describe, expect, it, vi } from 'vitest';
import {
  lockSessionAfterFinalizePush,
  sessionIsLockedAfterFinalizePush,
} from './post-push-session-lock.js';

describe('post-push session lock', () => {
  it('locks a session with a stale autopilot session_mode like any chat session', () => {
    const stmts = {
      getPushedFinalizeRunForSession: {
        get: vi.fn(() => ({ status: 'pushed' })),
      },
      updateSessionAskMode: { run: vi.fn() },
      updateSessionFinalizeAutomation: { run: vi.fn() },
    };
    const staleRow = { id: 's1', session_mode: 'autopilot' };
    expect(sessionIsLockedAfterFinalizePush(stmts, staleRow)).toBe(true);
  });

  it('still locks a normal chat session after push', () => {
    const stmts = {
      getPushedFinalizeRunForSession: {
        get: vi.fn(() => ({ status: 'pushed' })),
      },
      updateSessionAskMode: { run: vi.fn() },
      updateSessionFinalizeAutomation: { run: vi.fn() },
    };
    expect(sessionIsLockedAfterFinalizePush(stmts, { id: 's1' })).toBe(true);
    lockSessionAfterFinalizePush(stmts, 's1');
    expect(stmts.updateSessionAskMode.run).toHaveBeenCalledWith(1, 's1');
    expect(stmts.updateSessionFinalizeAutomation.run).toHaveBeenCalledWith('manual', 's1');
  });
});
