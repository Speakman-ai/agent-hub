import { describe, it, expect } from 'vitest';
import { assessFinalizeReadiness, type FinalizeReadinessFacts } from './session-readiness.js';

const ready: FinalizeReadinessFacts = {
  modeBlocksFinalize: false,
  pushedLocked: false,
  desktopRunMachine: null,
  hasWorktree: true,
  hasUncommitted: false,
  committable: true,
  baseBranch: 'main',
  behindBase: 0,
  turnRunning: false,
  latestRun: null,
};

const codes = (facts: Partial<FinalizeReadinessFacts>) =>
  assessFinalizeReadiness({ ...ready, ...facts }).blockers.map((b) => b.code);

describe('assessFinalizeReadiness', () => {
  it('is ready with committed work, current with its base, idle, and no open run', () => {
    expect(assessFinalizeReadiness(ready)).toEqual({ ready: true, blockers: [] });
    expect(codes({ latestRun: { id: 'r', status: 'failed' } })).toEqual([]);
    expect(codes({ latestRun: { id: 'r', status: 'pushed' } })).toEqual([]);
  });

  it('refuses each condition the Server Agent must not finalize through', () => {
    expect(codes({ hasUncommitted: true })).toEqual(['uncommitted_changes']);
    expect(codes({ behindBase: 3 })).toEqual(['behind_base']);
    expect(codes({ turnRunning: true })).toEqual(['turn_running']);
    expect(codes({ latestRun: { id: 'r', status: 'running' } })).toEqual(['run_in_progress']);
    expect(codes({ latestRun: { id: 'r', status: 'queued' } })).toEqual(['run_in_progress']);
    expect(codes({ latestRun: { id: 'r', status: 'ready_to_push' } })).toEqual([
      'run_ready_to_push',
    ]);
    expect(codes({ latestRun: { id: 'r', status: 'failed' }, reviewNeedsPerson: true })).toEqual([
      'review_needs_person',
    ]);
    expect(codes({ committable: false })).toEqual(['nothing_to_ship']);
    expect(codes({ modeBlocksFinalize: true })).toEqual(['session_mode']);
    expect(codes({ pushedLocked: true })).toEqual(['pushed_locked']);
    expect(codes({ desktopRunMachine: 'Ryans-MBP' })).toEqual(['desktop_run']);
    expect(codes({ hasWorktree: false })).toEqual(['no_worktree']);
    expect(codes({ baseUnresolvedReason: '' })).toEqual(['base_unresolved']);
  });

  it('names the base and the count in the behind message', () => {
    const [b] = assessFinalizeReadiness({ ...ready, behindBase: 2 }).blockers;
    expect(b!.message).toContain('2 commit(s) behind main');
  });

  it('does not double-report uncommitted work as nothing to ship', () => {
    expect(codes({ hasUncommitted: true, committable: false })).toEqual(['uncommitted_changes']);
  });

  it('is not ready when a readable worktree could not be compared with its base', () => {
    expect(codes({ behindBase: null })).toEqual(['base_unresolved']);
    expect(codes({ baseBranch: null, behindBase: null })).toEqual(['base_unresolved']);
  });

  it('is not ready when the worktree could not be read', () => {
    expect(codes({ hasUncommitted: null, committable: null, behindBase: null })).toEqual([
      'worktree_unreadable',
    ]);
  });

  it("reports only the machine for a desktop-run session, whose worktree the Hub can't read", () => {
    expect(
      codes({ desktopRunMachine: 'Ryans-MBP', hasUncommitted: null, committable: null }),
    ).toEqual(['desktop_run']);
  });
});
