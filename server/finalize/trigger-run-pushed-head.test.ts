/**
 * A handoff session checks out a branch that is already pushed, so it has no
 * unpushed commits. Its kickoff must judge the net diff of HEAD instead.
 */
import { describe, expect, it, vi } from 'vitest';
import type { KanbanCardRow, Project, RouteDeps, SessionRow } from '../types.js';

const committable = vi.hoisted(() => vi.fn());

vi.mock('./worktree-changes.js', () => ({ getSessionCommittableChanges: committable }));
vi.mock('../session-worktree-io.js', () => ({ sessionWorktreeIoFor: vi.fn(async () => ({})) }));
vi.mock('../session-retarget.js', () => ({
  settleSessionRetarget: vi.fn(async ({ session }: { session: SessionRow }) => session),
}));
vi.mock('../epic-spec.js', () => ({
  isSpikeSession: () => false,
  SPIKE_SESSION_SHIP_ERROR: 'spike',
  SPIKE_SESSION_SHIP_MESSAGE: 'spike',
}));
vi.mock('./post-push-session-lock.js', () => ({
  sessionIsLockedAfterFinalizePush: () => false,
  POST_FINALIZE_PUSH_LOCK_ERROR: 'locked',
  POST_FINALIZE_PUSH_LOCK_MESSAGE: 'locked',
}));
vi.mock('./pre-finalize-background-shells.js', () => ({
  suppressBackgroundShellWakesForFinalize: vi.fn(),
}));

const { startFinalizeRunBackground } = await import('./trigger-run.js');

function deps(session: SessionRow): RouteDeps {
  return {
    stmts: {
      getSession: { get: () => session },
      getKanbanEpic: { get: () => undefined },
      getLatestFinalizeRunForSession: { get: () => undefined },
      clearSessionPendingRetarget: { run: vi.fn() },
    },
  } as unknown as RouteDeps;
}

describe('startFinalizeRunBackground allowPushedHead', () => {
  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])('allowPushedHead=%s asks the gate for requirePushableHead=%s', async (allow, expected) => {
    committable.mockReset();
    committable.mockResolvedValue({ ok: false, error: 'no_committable_changes', message: 'x' });
    const session = {
      id: `s-${String(allow)}`,
      agent_id: 'dev',
      worktree_path: '/tmp/wt',
      worktree_branch: 'feat/x',
    } as SessionRow;
    const result = await startFinalizeRunBackground(deps(session), {
      project: { id: 'p' } as Project,
      card: { id: 'c' } as KanbanCardRow,
      session,
      allowPushedHead: allow,
    });
    expect(result).toMatchObject({ ok: false, error: 'no_committable_changes' });
    expect(committable).toHaveBeenCalledTimes(1);
    expect(committable.mock.calls[0][1]).toMatchObject({ requirePushableHead: expected });
  });
});
