import { describe, expect, it, vi } from 'vitest';
import {
  FINALIZE_FIX_TURN_USER_PROMPT,
  composeFixTurnContent,
  createSpawnFinalizeFixTurn,
} from './spawn-fix-turn.js';
import { decideDesktopTurn } from '../desktop-runner/turn-policy.js';

const REVIEWER_BODY = [
  'Finalize Code Changes: phase=review, reviewer requested changes.',
  '',
  'Reviewer notes:',
  '- server/session-state.ts:38 — merge detection uses the wrong column.',
  '',
  'Please address the reviewer feedback and commit.',
].join('\n');

describe('createSpawnFinalizeFixTurn', () => {
  it('sends the full dispatch body as the turn content (reviewer notes reach the CLI)', async () => {
    const handleChat = vi.fn().mockResolvedValue(undefined);
    const spawn = createSpawnFinalizeFixTurn({
      stmts: {
        getSession: {
          get: vi.fn(() => ({ agent_id: 'lead-1' })),
        },
      } as never,
      findAgent: vi.fn(() => ({ agent: { id: 'lead-1' } })),
      handleChat,
    });

    const result = await spawn({ sessionId: 'sess-1', body: REVIEWER_BODY });

    expect(result.spawned).toBe(true);
    expect(handleChat).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        type: 'chat',
        agentId: 'lead-1',
        sessionId: 'sess-1',
        // Regression: the agent must receive the actual reviewer notes in its
        // CLI turn, not a pointer to a system message it cannot see on resume.
        content: REVIEWER_BODY,
        _skipUserMessagePersist: true,
        _finalizeInternal: true,
      }),
    );
    // The reviewer's actual finding is present in what the CLI receives.
    const sentContent = (handleChat.mock.calls[0]![1] as { content: string }).content;
    expect(sentContent).toContain('server/session-state.ts:38');
    expect(sentContent).not.toBe(FINALIZE_FIX_TURN_USER_PROMPT);
  });

  it('falls back to the generic prompt only when the body is empty', async () => {
    const handleChat = vi.fn().mockResolvedValue(undefined);
    const spawn = createSpawnFinalizeFixTurn({
      stmts: { getSession: { get: vi.fn(() => ({ agent_id: 'lead-1' })) } } as never,
      findAgent: vi.fn(() => ({ agent: { id: 'lead-1' } })),
      handleChat,
    });

    await spawn({ sessionId: 'sess-1', body: '   ' });

    expect(handleChat).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ content: FINALIZE_FIX_TURN_USER_PROMPT }),
    );
  });

  it('targets the session owner agent when a reviewer is attached elsewhere in the roster', async () => {
    const handleChat = vi.fn().mockResolvedValue(undefined);
    const findAgent = vi.fn((id: string) => (id === 'lead-1' ? { agent: { id: 'lead-1' } } : null));
    const spawn = createSpawnFinalizeFixTurn({
      stmts: { getSession: { get: vi.fn(() => ({ agent_id: 'lead-1' })) } } as never,
      findAgent,
      handleChat,
    });

    const result = await spawn({ sessionId: 'sess-1', body: REVIEWER_BODY });

    expect(result.spawned).toBe(true);
    expect(findAgent).toHaveBeenCalledWith('lead-1');
    expect(findAgent).not.toHaveBeenCalledWith('reviewer-1');
    expect(handleChat).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        agentId: 'lead-1',
        sessionId: 'sess-1',
      }),
    );
  });

  it('composeFixTurnContent prefers the body, trims, and falls back when blank', () => {
    expect(composeFixTurnContent('  notes here  ')).toBe('notes here');
    expect(composeFixTurnContent('')).toBe(FINALIZE_FIX_TURN_USER_PROMPT);
    expect(composeFixTurnContent(null)).toBe(FINALIZE_FIX_TURN_USER_PROMPT);
    expect(composeFixTurnContent(undefined)).toBe(FINALIZE_FIX_TURN_USER_PROMPT);
  });

  it('returns spawned:false when session is missing', async () => {
    const spawn = createSpawnFinalizeFixTurn({
      stmts: { getSession: { get: vi.fn(() => undefined) } } as never,
      findAgent: vi.fn(),
      handleChat: vi.fn(),
    });
    const result = await spawn({ sessionId: 'sess-missing', body: 'x' });
    expect(result.spawned).toBe(false);
  });
});

describe('fix turn source on a desktop-run session', () => {
  const spawnWith = (
    session: Record<string, unknown>,
    run: Record<string, unknown> | undefined,
  ) => {
    const handleChat = vi.fn().mockResolvedValue(undefined);
    const spawn = createSpawnFinalizeFixTurn({
      stmts: {
        getSession: { get: vi.fn(() => ({ agent_id: 'lead-1', ...session })) },
        getLatestFinalizeRunForSession: { get: vi.fn(() => run) },
      } as never,
      findAgent: vi.fn(() => ({ agent: { id: 'lead-1' } })),
      handleChat,
    });
    return { spawn, handleChat };
  };
  const sourceOf = (handleChat: ReturnType<typeof vi.fn>) =>
    (handleChat.mock.calls[0]![1] as { _desktopTurnSource: unknown })._desktopTurnSource;

  it('acts for the person who started the Finalize run', async () => {
    const t = spawnWith({}, { id: 'run-1', triggered_by_user_id: 'alice' });
    await t.spawn({ sessionId: 's1', body: REVIEWER_BODY });
    expect(sourceOf(t.handleChat)).toEqual({
      kind: 'finalize-automation',
      actingForUserId: 'alice',
      ref: 'run-1',
    });
  });

  it('acts for who set the automation level when automation started the run', async () => {
    const t = spawnWith(
      { finalize_automation_set_by: 'alice' },
      { id: 'run-2', triggered_by_user_id: 'automation' },
    );
    await t.spawn({ sessionId: 's1', body: REVIEWER_BODY });
    expect(sourceOf(t.handleChat)).toMatchObject({ actingForUserId: 'alice', ref: 'run-2' });
  });

  it('names nobody when neither is recorded, so a desktop-run session refuses it', async () => {
    const t = spawnWith({}, { id: 'run-3', triggered_by_user_id: 'automation' });
    await t.spawn({ sessionId: 's1', body: REVIEWER_BODY });
    expect(sourceOf(t.handleChat)).toMatchObject({ actingForUserId: null });
  });
});

describe('a review fix turn on a desktop-run session', () => {
  it('is sent as Finalize automation acting for the owner, so it runs on the laptop', async () => {
    const handleChat = vi.fn().mockResolvedValue(undefined);
    const spawn = createSpawnFinalizeFixTurn({
      stmts: {
        // A dispatched worker: no level setter recorded.
        getSession: {
          get: vi.fn(() => ({ agent_id: 'dev-1', finalize_automation_set_by: null })),
        },
        // The run automation started records the owner it acts for.
        getLatestFinalizeRunForSession: {
          get: vi.fn(() => ({ id: 'run-1', triggered_by_user_id: 'alice' })),
        },
      } as never,
      findAgent: vi.fn(() => ({ agent: { id: 'dev-1' } })),
      handleChat,
    });
    await spawn({ sessionId: 'sess-1', body: REVIEWER_BODY });
    const msg = handleChat.mock.calls[0]![1] as {
      _desktopTurnSource: { kind: string; actingForUserId: string | null; ref: string | null };
    };
    expect(msg._desktopTurnSource).toEqual({
      kind: 'finalize-automation',
      actingForUserId: 'alice',
      ref: 'run-1',
    });
    const decision = decideDesktopTurn({
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Laptop' },
      ownerUserId: 'alice',
      actor: { kind: 'automation', source: msg._desktopTurnSource as never },
      runner: { online: true, automatedTurnsAllowed: true },
    });
    expect(decision).toEqual({ action: 'allow' });
  });
});
