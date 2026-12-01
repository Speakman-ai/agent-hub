import { describe, expect, it } from 'vitest';
import { resolveSessionWorktreePath } from './workflow-session-env.js';

describe('resolveSessionWorktreePath', () => {
  const cwd = '/home/node/.agent-hub/projects/3d-models/workspace';

  it('returns project cwd for workflow sessions without a worktree_path', () => {
    expect(
      resolveSessionWorktreePath({
        worktreePath: null,
        useWorktree: 1,
        projectCwd: cwd,
        projectMode: 'workflow',
      }),
    ).toBe(cwd);
  });

  it('waits (null) for unfinished worktree provisioning on dev sessions', () => {
    expect(
      resolveSessionWorktreePath({
        worktreePath: null,
        useWorktree: 1,
        projectCwd: cwd,
        projectMode: 'dev',
      }),
    ).toBeNull();
  });

  it('prefers project cwd over a leftover worktree_path on workflow sessions', () => {
    expect(
      resolveSessionWorktreePath({
        worktreePath: '/tmp/wt',
        useWorktree: 1,
        projectCwd: cwd,
        projectMode: 'workflow',
      }),
    ).toBe(cwd);
  });

  it('prefers an existing worktree_path on dev sessions', () => {
    expect(
      resolveSessionWorktreePath({
        worktreePath: '/tmp/wt',
        useWorktree: 1,
        projectCwd: cwd,
        projectMode: 'dev',
      }),
    ).toBe('/tmp/wt');
  });

  it('returns null for deleted sessions', () => {
    expect(
      resolveSessionWorktreePath({
        worktreePath: null,
        useWorktree: 1,
        deletedAt: '2026-01-01',
        projectCwd: cwd,
        projectMode: 'workflow',
      }),
    ).toBeNull();
  });
});
