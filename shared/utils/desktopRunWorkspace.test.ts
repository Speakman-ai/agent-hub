import { describe, expect, it } from 'vitest';
import { runnerBranchLabel, runnerBranchTitle, runnerWorkspaceLabel } from './desktopRunWorkspace';

const desktop = { runner_kind: 'desktop', runner_machine_id: 'm1' };

describe('desktop-run workspace labels', () => {
  it('shows the reported branch for desktop-run sessions only', () => {
    expect(runnerBranchLabel({ ...desktop, runner_branch: 'agent-hub/dev/session-1' })).toBe(
      'agent-hub/dev/session-1',
    );
    expect(runnerBranchLabel({ runner_branch: 'main' })).toBeNull();
    expect(runnerBranchLabel({ ...desktop, runner_branch: '  ' })).toBeNull();
    expect(runnerBranchLabel(null)).toBeNull();
  });

  it('shows the branch and the worktree folder in the header', () => {
    expect(
      runnerWorkspaceLabel({ ...desktop, runner_branch: 'b', runner_worktree_name: 'session-1' }),
    ).toBe('b · session-1');
    expect(runnerWorkspaceLabel({ ...desktop, runner_branch: 'b' })).toBe('b');
    expect(runnerWorkspaceLabel({ runner_branch: 'b', runner_worktree_name: 'x' })).toBeNull();
  });

  it('names the folder in the hover text when known', () => {
    expect(
      runnerBranchTitle({ ...desktop, runner_branch: 'b', runner_worktree_name: 'session-1' }),
    ).toBe('Branch b in session-1');
    expect(runnerBranchTitle({ ...desktop, runner_branch: 'b' })).toBe('Branch b');
    expect(runnerBranchTitle(desktop)).toBeNull();
  });
});
