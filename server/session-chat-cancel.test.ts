import './test/setup.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { wrapHostChildProcess, type ActiveChatProcess } from './active-chat-process.js';

const killProcessGroupMock = vi.hoisted(() => vi.fn());
const markSessionTerminationMock = vi.hoisted(() => vi.fn());
const requestReactChainCancelMock = vi.hoisted(() => vi.fn());

vi.mock('./process-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./process-groups.js')>();
  return { ...actual, killProcessGroup: killProcessGroupMock };
});

vi.mock('./process-termination.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./process-termination.js')>();
  return { ...actual, markSessionTermination: markSessionTerminationMock };
});

vi.mock('./react-chain-cancel.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./react-chain-cancel.js')>();
  return { ...actual, requestReactChainCancel: requestReactChainCancelMock };
});

const { cancelSessionChatRun, launchCancelDecision, CANCEL_SIGKILL_GRACE_MS } =
  await import('./session-chat-cancel.js');

function wrap(proc: ChildProcess): ActiveChatProcess {
  return wrapHostChildProcess(proc);
}

describe('cancelSessionChatRun', () => {
  beforeEach(() => {
    killProcessGroupMock.mockClear();
    markSessionTerminationMock.mockClear();
    requestReactChainCancelMock.mockClear();
  });

  it('marks user_cancel before SIGTERM when a proc is active', () => {
    const sessionId = 'sess-cancel-order';
    const proc = Object.assign(new EventEmitter(), { pid: 99 }) as ChildProcess;
    const activeProcesses = new Map<string, ActiveChatProcess>([[sessionId, wrap(proc)]]);

    cancelSessionChatRun({ sessionId, activeProcesses });

    expect(markSessionTerminationMock).toHaveBeenCalledTimes(1);
    expect(markSessionTerminationMock).toHaveBeenCalledWith(sessionId, 'user_cancel');
    expect(killProcessGroupMock).toHaveBeenCalledTimes(1);
    expect(killProcessGroupMock).toHaveBeenCalledWith(proc, 'SIGTERM');
    expect(markSessionTerminationMock.mock.invocationCallOrder[0]).toBeLessThan(
      killProcessGroupMock.mock.invocationCallOrder[0],
    );
  });

  it('records mode_change when a mode switch stops the run', () => {
    const sessionId = 'sess-mode-change';
    const proc = Object.assign(new EventEmitter(), { pid: 98 }) as ChildProcess;
    cancelSessionChatRun({
      sessionId,
      activeProcesses: new Map<string, ActiveChatProcess>([[sessionId, wrap(proc)]]),
      reason: 'mode_change',
      scheduleEscalation: () => undefined,
    });
    expect(markSessionTerminationMock).toHaveBeenCalledWith(sessionId, 'mode_change');
    expect(killProcessGroupMock).toHaveBeenCalledWith(proc, 'SIGTERM');
  });

  it('hands the mode_change reason to the chain whether or not a CLI is registered', () => {
    cancelSessionChatRun({
      sessionId: 'sess-idle-mode',
      activeProcesses: new Map(),
      reason: 'mode_change',
    });
    expect(requestReactChainCancelMock).toHaveBeenCalledWith('sess-idle-mode', 'mode_change');

    requestReactChainCancelMock.mockClear();
    const proc = Object.assign(new EventEmitter(), { pid: 97 }) as ChildProcess;
    cancelSessionChatRun({
      sessionId: 'sess-live-mode',
      activeProcesses: new Map<string, ActiveChatProcess>([['sess-live-mode', wrap(proc)]]),
      reason: 'mode_change',
      scheduleEscalation: () => undefined,
    });
    // A registered process may already have exited cleanly and report no
    // signal, so the chain keeps the reason too.
    expect(requestReactChainCancelMock).toHaveBeenCalledWith('sess-live-mode', 'mode_change');
  });

  it('always requests a ReAct chain-cancel, including when a proc is active', () => {
    const sessionId = 'sess-chain-cancel';
    const proc = Object.assign(new EventEmitter(), { pid: 7 }) as ChildProcess;
    cancelSessionChatRun({
      sessionId,
      activeProcesses: new Map<string, ActiveChatProcess>([[sessionId, wrap(proc)]]),
    });
    expect(requestReactChainCancelMock).toHaveBeenCalledWith(sessionId, undefined);
  });

  // Regression: "Sessions kill processes but continue to wait". Every terminal
  // frame that releases the client's streaming state is emitted from the chat
  // `close` handler. A CLI that traps or blocks SIGTERM therefore never closes,
  // never emits, and leaves the session spinning with no way back. Stop must
  // escalate to SIGKILL, which cannot be caught.
  it('escalates to SIGKILL when the proc is still registered after the grace window', () => {
    const sessionId = 'sess-sigterm-ignored';
    const proc = Object.assign(new EventEmitter(), { pid: 4242 }) as ChildProcess;
    const activeProcesses = new Map<string, ActiveChatProcess>([[sessionId, wrap(proc)]]);
    let escalate: (() => void) | null = null;

    cancelSessionChatRun({
      sessionId,
      activeProcesses,
      scheduleEscalation: (fn, ms) => {
        expect(ms).toBe(CANCEL_SIGKILL_GRACE_MS);
        escalate = fn;
      },
    });

    expect(killProcessGroupMock).toHaveBeenCalledWith(proc, 'SIGTERM');
    expect(escalate).toBeTypeOf('function');
    escalate!();
    expect(killProcessGroupMock).toHaveBeenCalledWith(proc, 'SIGKILL');
  });

  it('does not escalate once the close handler has deregistered the proc', () => {
    const sessionId = 'sess-clean-exit';
    const proc = Object.assign(new EventEmitter(), { pid: 4343 }) as ChildProcess;
    const activeProcesses = new Map<string, ActiveChatProcess>([[sessionId, wrap(proc)]]);
    let escalate: (() => void) | null = null;

    cancelSessionChatRun({
      sessionId,
      activeProcesses,
      scheduleEscalation: (fn) => {
        escalate = fn;
      },
    });

    // The chat `close` handler deletes the entry — the child honoured SIGTERM.
    activeProcesses.delete(sessionId);
    escalate!();
    expect(killProcessGroupMock).toHaveBeenCalledTimes(1);
    expect(killProcessGroupMock).toHaveBeenCalledWith(proc, 'SIGTERM');
  });

  it('does not escalate when a newer proc replaced the cancelled one', () => {
    const sessionId = 'sess-replaced';
    const proc = Object.assign(new EventEmitter(), { pid: 1 }) as ChildProcess;
    const nextProc = Object.assign(new EventEmitter(), { pid: 2 }) as ChildProcess;
    const activeProcesses = new Map<string, ActiveChatProcess>([[sessionId, wrap(proc)]]);
    let escalate: (() => void) | null = null;

    cancelSessionChatRun({
      sessionId,
      activeProcesses,
      scheduleEscalation: (fn) => {
        escalate = fn;
      },
    });

    activeProcesses.set(sessionId, wrap(nextProc));
    escalate!();
    expect(killProcessGroupMock).toHaveBeenCalledTimes(1);
    expect(killProcessGroupMock).toHaveBeenCalledWith(proc, 'SIGTERM');
  });

  it('still requests chain-cancel when no proc is active', () => {
    const sessionId = 'sess-idle';
    cancelSessionChatRun({
      sessionId,
      activeProcesses: new Map(),
    });
    expect(requestReactChainCancelMock).toHaveBeenCalledWith(sessionId, undefined);
    expect(killProcessGroupMock).not.toHaveBeenCalled();
    expect(markSessionTerminationMock).not.toHaveBeenCalled();
  });
});

describe('launchCancelDecision', () => {
  const chat = { session_mode: 'chat', ask_mode: 0 };
  const none = () => null;

  it('launches when the mode is unchanged and no cancel is pending', () => {
    expect(
      launchCancelDecision({
        builtFor: chat,
        current: chat,
        chainCancelled: false,
        takeNotice: none,
      }),
    ).toEqual({ cancel: false });
  });

  it('stops with mode_change when the stored mode moved, even without a cancel', () => {
    expect(
      launchCancelDecision({
        builtFor: chat,
        current: { session_mode: 'consult', ask_mode: 0 },
        chainCancelled: false,
        takeNotice: none,
      }),
    ).toEqual({ cancel: true, reason: 'mode_change' });
  });

  it('consumes the chain notice so it is not posted twice', () => {
    const takeNotice = vi.fn(() => 'mode_change' as const);
    expect(
      launchCancelDecision({
        builtFor: chat,
        current: { session_mode: 'consult' },
        chainCancelled: true,
        takeNotice,
      }),
    ).toEqual({ cancel: true, reason: 'mode_change' });
    expect(takeNotice).toHaveBeenCalledTimes(1);
  });

  it('stops silently for a plain Stop during preparation', () => {
    expect(
      launchCancelDecision({
        builtFor: chat,
        current: chat,
        chainCancelled: true,
        takeNotice: none,
      }),
    ).toEqual({ cancel: true, reason: null });
  });
});
