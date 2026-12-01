import { describe, expect, it, vi } from 'vitest';
import { SESSION_WORKSPACE_STEP } from '../../shared/utils/sessionEnvLaunch.js';
import {
  emitSessionStartupProgress,
  emitSessionWorkspaceProgress,
} from './session-env-progress.js';
import { SESSION_STARTUP_STEP } from './session-startup-hooks.js';

function mockStmts(completeChanges = 1) {
  return {
    addSessionEvent: { run: vi.fn() },
    addSessionProgress: { run: vi.fn() },
    completeSessionProgress: { run: vi.fn().mockReturnValue({ changes: completeChanges }) },
  };
}

describe('emitSessionStartupProgress', () => {
  it('persists failure detail on the Session setup step', () => {
    const stmts = mockStmts(1);
    const broadcast = vi.fn();
    emitSessionStartupProgress({
      stmts,
      broadcast,
      sessionId: 'sess-1',
      status: 'failed',
      startedAt: 1000,
      finishedAt: 2000,
      detail: '$ pip install (exit 1)\nerror: no such file',
    });
    expect(stmts.completeSessionProgress.run).toHaveBeenCalledWith(
      'failed',
      2000,
      '$ pip install (exit 1)\nerror: no such file',
      'sess-1',
      SESSION_STARTUP_STEP,
    );
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session-progress',
        step: SESSION_STARTUP_STEP,
        status: 'failed',
        detail: '$ pip install (exit 1)\nerror: no such file',
      }),
    );
  });
});

describe('emitSessionWorkspaceProgress', () => {
  it('persists and broadcasts Preparing session workspace', () => {
    const stmts = mockStmts();
    const broadcast = vi.fn();
    emitSessionWorkspaceProgress({
      stmts,
      broadcast,
      sessionId: 'sess-1',
      status: 'started',
      startedAt: 1000,
    });
    expect(stmts.addSessionProgress.run).toHaveBeenCalledWith(
      'sess-1',
      '__session_workspace__',
      SESSION_WORKSPACE_STEP,
      'started',
      1000,
      null,
      null,
    );
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session-progress',
        sessionId: 'sess-1',
        step: SESSION_WORKSPACE_STEP,
        status: 'started',
        startedAt: 1000,
      }),
    );
  });

  it('forwards an optional detail sub-line to persistence and broadcast', () => {
    const stmts = mockStmts();
    const broadcast = vi.fn();
    emitSessionWorkspaceProgress({
      stmts,
      broadcast,
      sessionId: 'sess-1',
      status: 'started',
      startedAt: 1000,
      detail: 'First-time setup: cloning the repository and installing dependencies.',
    });
    expect(stmts.addSessionProgress.run).toHaveBeenCalledWith(
      'sess-1',
      '__session_workspace__',
      SESSION_WORKSPACE_STEP,
      'started',
      1000,
      null,
      'First-time setup: cloning the repository and installing dependencies.',
    );
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session-progress',
        step: SESSION_WORKSPACE_STEP,
        status: 'started',
        detail: 'First-time setup: cloning the repository and installing dependencies.',
      }),
    );
  });
});
