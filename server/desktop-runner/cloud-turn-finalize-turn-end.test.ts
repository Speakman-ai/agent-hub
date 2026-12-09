import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import {
  finalizeSignalForDesktopTurn,
  runDesktopRunnerTurn,
  type DesktopTurnArgs,
  type DesktopTurnDeps,
} from './cloud-turn.js';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import type { ActiveChatProcess } from '../active-chat-process.js';
import {
  dispatchFixMessage,
  type FixDispatchDeps,
  type FixDispatchResult,
} from '../finalize/fix-dispatch.js';
import {
  __testFinalizeTurnEndListenerCount,
  __testResetFinalizeTurnEndListeners,
  finalizeTurnEndSubscriber,
} from '../finalize/turn-end.js';

// A desktop-run session's Finalize review loop runs on the Hub, but its fix
// turns run on the owner's machine. The loop waits for the fix turn to end
// before it reviews the new commit, so a machine turn must send the same
// turn-end signal a Hub turn does.

const target = { kind: 'desktop' as const, machineId: 'mac-1', machineName: 'Alice Mac' };

function machine() {
  const registry = new DesktopRunnerRegistry();
  const sent: HubToRunnerFrame[] = [];
  const reg: RunnerRegistration = registry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
  const deps: DesktopTurnDeps = {
    registry,
    stmts: {
      addMessage: { run: vi.fn() },
      addSessionEvent: { run: vi.fn() },
      touchSession: { run: vi.fn() },
      insertActiveTask: { run: vi.fn() },
      deleteActiveTask: { run: vi.fn() },
    },
    broadcast: () => {},
    activeProcesses: new Map<string, ActiveChatProcess>(),
    recomputeState: vi.fn(),
    drainQueue: vi.fn(),
    logger: { warn: () => {} },
  };
  const turnArgs = (message: string): DesktopTurnArgs => ({
    sessionId: 'sess-1',
    ownerUserId: 'alice',
    target,
    remoteProjectId: 'proj',
    agent: { id: 'proj-dev', role: 'dev' },
    engine: 'claude-code',
    model: 'opus',
    message,
    content: message,
    systemPrompt: 'SYSTEM',
    cliSessionId: null,
  });
  return { sent, reg, deps, turnArgs };
}

function fixStmts() {
  return {
    updateFinalizeRunPhase: { run: vi.fn() },
    updateFinalizeRunActiveSeconds: { run: vi.fn() },
    addMessage: { run: vi.fn() },
    getMessageById: {
      get: vi.fn((id: string) => ({ id, session_id: 'sess-1', role: 'system', content: '' })),
    },
    touchSession: { run: vi.fn() },
    failFinalizeRun: { run: vi.fn() },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

afterEach(() => __testResetFinalizeTurnEndListeners());

describe('Finalize fix turn run on the machine', () => {
  it('settles the review loop wait when the machine finishes the fix turn', async () => {
    const m = machine();
    const turns: Array<Promise<unknown>> = [];
    let settled: FixDispatchResult | null = null;
    // Automation-started runs arm no stall watchdog, so without the signal
    // this wait never ends and review never re-runs.
    const dispatch = dispatchFixMessage(
      {
        stmts: fixStmts() as unknown as FixDispatchDeps['stmts'],
        broadcast: () => {},
        turnEnd: finalizeTurnEndSubscriber,
        // What chat.ts does for a desktop-run session: hand the turn to the machine.
        spawnFixTurn: async ({ body }) => {
          turns.push(runDesktopRunnerTurn(m.deps, m.turnArgs(body)));
          return { spawned: true };
        },
      },
      {
        runId: 'run-1',
        sessionId: 'sess-1',
        projectId: 'proj',
        cardId: 'card-1',
        triggerSource: 'agent_block',
        trigger: {
          reviewerVerdict: 'changes_requested',
          reviewerThreads: [
            {
              id: 't1',
              run_id: 'run-1',
              file_path: 'a.ts',
              line_start: 1,
              line_end: 1,
              body: 'Fix the null check.',
              author: 'reviewer-agent',
              created_at: 0,
            },
          ],
        },
      },
    ).then((r) => (settled = r));

    await tick();
    const turn = m.sent.find((f) => f.type === 'turn') as { turnId: string; message: string };
    expect(turn.message).toContain('reviewer requested changes');
    expect(__testFinalizeTurnEndListenerCount('sess-1')).toBe(1);

    // The agent fixes the finding, commits on the machine and ends its turn.
    m.reg.handleFrame({
      type: 'event',
      turnId: turn.turnId,
      sessionId: 'sess-1',
      event: {
        type: 'done',
        sessionId: 'sess-1',
        message: { id: 'a1', role: 'assistant', content: 'Fixed and committed.' },
      },
    });
    m.reg.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 'sess-1' });
    await Promise.all(turns);
    await dispatch;

    expect(settled).toMatchObject({ outcome: 'turn_ended' });
    expect(__testFinalizeTurnEndListenerCount('sess-1')).toBe(0);
  });

  it('settles the wait as failed when the machine turn errors, so the loop can re-dispatch', async () => {
    const m = machine();
    const outcomes: string[] = [];
    finalizeTurnEndSubscriber.subscribe('sess-1', (o) => outcomes.push(o));
    const run = runDesktopRunnerTurn(m.deps, m.turnArgs('fix it'));
    await tick();
    const { turnId } = m.sent.find((f) => f.type === 'turn') as { turnId: string };
    m.reg.handleFrame({
      type: 'turn-error',
      turnId,
      sessionId: 'sess-1',
      code: 'failed',
      message: 'claude exited 1',
    });
    await run;
    expect(outcomes).toEqual(['spawn_failed']);
  });
});

describe('finalizeSignalForDesktopTurn', () => {
  it('maps a finished turn to turn_ended', () => {
    expect(finalizeSignalForDesktopTurn({ status: 'completed' })).toEqual({
      outcome: 'turn_ended',
    });
  });

  it('treats an unexplained cancel as a Stop, which ends the run', () => {
    expect(finalizeSignalForDesktopTurn({ status: 'cancelled' })).toEqual({
      outcome: 'spawn_failed',
      detail: { terminationReason: 'user_cancel' },
    });
  });

  it('leaves the wait open on a Hub shutdown so boot recovery re-runs it', () => {
    expect(
      finalizeSignalForDesktopTurn({ status: 'cancelled', terminationReason: 'server_shutdown' }),
    ).toBeNull();
  });

  it('sends nothing for a message queued behind a busy machine', () => {
    expect(
      finalizeSignalForDesktopTurn({
        status: 'failed',
        disconnected: false,
        delivered: false,
        requeued: true,
      }),
    ).toBeNull();
  });

  it('reports a failed or undelivered turn as spawn_failed', () => {
    expect(
      finalizeSignalForDesktopTurn({ status: 'failed', disconnected: true, delivered: true }),
    ).toEqual({ outcome: 'spawn_failed' });
  });
});
