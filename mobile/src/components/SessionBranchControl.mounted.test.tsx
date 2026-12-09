import { describe, expect, it, vi, beforeEach } from 'vitest';

const touchables = new Map<string, any>();

function textOf(node: any): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node?.children ?? []).map(textOf).join('');
}
vi.mock('react-native', () => {
  function TouchableOpacity(props: any) {
    if (props.testID) touchables.set(props.testID, props);
    return props.children ?? null;
  }
  return {
    View: 'View',
    Text: 'Text',
    TouchableOpacity,
    ActivityIndicator: 'ActivityIndicator',
    StyleSheet: { create: (s: any) => s },
  };
});
const api = vi.hoisted(() => ({
  getSessionGitBranch: vi.fn(),
  getProjectBranches: vi.fn(),
  setSessionWorktreeBranch: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));
vi.mock('./AppIcon', () => ({ default: () => null }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { act, default: TestRenderer } = await import('react-test-renderer');
const SessionBranchControl = (await import('./SessionBranchControl')).default;
process.env.NODE_ENV = originalNodeEnv;

const session = {
  id: 's1',
  worktree_path: '/wt/s1',
  worktree_branch: 'agent-hub/dev/session-s1',
  code_changed_at: '2026-12-08T00:00:00Z',
};

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('SessionBranchControl', () => {
  beforeEach(() => {
    touchables.clear();
    api.getSessionGitBranch.mockResolvedValue({
      branch: 'agent-hub/dev/session-s1',
      upstream: null,
      ahead: 2,
      behind: null,
      localBranches: ['agent-hub/dev/session-s1', 'spike'],
    });
    api.getProjectBranches.mockResolvedValue({
      branches: [
        { name: 'main', isDefault: true },
        { name: 'feature/pr-head', isDefault: false },
      ],
    });
    api.setSessionWorktreeBranch.mockResolvedValue({});
  });

  it('shows the branch with ahead count and switches after code changes', async () => {
    let r: any;
    await act(async () => {
      r = TestRenderer.create(
        React.createElement(SessionBranchControl, { session, projectId: 'p1' }),
      );
    });
    await flush();
    expect(textOf(r.toJSON())).toContain('agent-hub/dev/session-s1');
    expect(textOf(r.toJSON())).toContain('↑2');

    await act(async () => {
      await touchables.get('session-branch-control').onPress();
    });
    await flush();
    expect(touchables.has('session-branch-option-spike')).toBe(true);
    expect(touchables.has('session-branch-option-main')).toBe(false);

    await act(async () => {
      await touchables.get('session-branch-option-feature/pr-head').onPress();
    });
    expect(api.setSessionWorktreeBranch).toHaveBeenCalledWith('s1', 'feature/pr-head');
  });

  it('names the actual checkout and the branch Finalize ships, and offers switching back', async () => {
    api.getSessionGitBranch.mockResolvedValue({
      branch: 'main',
      upstream: null,
      ahead: null,
      behind: null,
      localBranches: ['main', 'agent-hub/dev/session-s1'],
    });
    let r: any;
    await act(async () => {
      r = TestRenderer.create(
        React.createElement(SessionBranchControl, { session, projectId: 'p1' }),
      );
    });
    await flush();
    expect(textOf(r.toJSON())).toContain('ships agent-hub/dev/session-s1');
    await act(async () => {
      await touchables.get('session-branch-control').onPress();
    });
    await flush();
    expect(touchables.has('session-branch-option-agent-hub/dev/session-s1')).toBe(true);
  });

  it('refreshes when a turn ends: a second commit, then a detached HEAD', async () => {
    let r: any;
    await act(async () => {
      r = TestRenderer.create(
        React.createElement(SessionBranchControl, { session, projectId: 'p1', turnActive: false }),
      );
    });
    await flush();
    expect(textOf(r.toJSON())).toContain('↑2');

    api.getSessionGitBranch.mockResolvedValue({
      branch: 'agent-hub/dev/session-s1',
      upstream: null,
      ahead: 3,
      behind: null,
      localBranches: ['agent-hub/dev/session-s1'],
    });
    await act(async () => {
      r.update(
        React.createElement(SessionBranchControl, { session, projectId: 'p1', turnActive: true }),
      );
    });
    await flush();
    expect(textOf(r.toJSON())).toContain('↑3');

    api.getSessionGitBranch.mockResolvedValue({
      branch: null,
      upstream: null,
      ahead: null,
      behind: null,
      localBranches: ['agent-hub/dev/session-s1'],
    });
    await act(async () => {
      r.update(
        React.createElement(SessionBranchControl, { session, projectId: 'p1', turnActive: false }),
      );
    });
    await flush();
    expect(textOf(r.toJSON())).toContain('Detached HEAD');
    expect(textOf(r.toJSON())).toContain('ships agent-hub/dev/session-s1');
  });

  it('renders nothing for a desktop-run session', async () => {
    let r: any;
    await act(async () => {
      r = TestRenderer.create(
        React.createElement(SessionBranchControl, {
          session: { ...session, runner_kind: 'desktop', runner_machine_id: 'm1' },
          projectId: 'p1',
        }),
      );
    });
    expect(r.toJSON()).toBeNull();
  });

  it('summary mode shows the branch and counts but offers no switching', async () => {
    let r: any;
    await act(async () => {
      r = TestRenderer.create(
        React.createElement(SessionBranchControl, { session, projectId: 'p1', summaryOnly: true }),
      );
    });
    await flush();
    expect(textOf(r.toJSON())).toContain('agent-hub/dev/session-s1');
    expect(textOf(r.toJSON())).toContain('↑2');
    const row = touchables.get('session-branch-summary');
    expect(row.disabled).toBe(true);
    expect(touchables.has('session-branch-control')).toBe(false);
  });

  it('reports a refused switch', async () => {
    api.setSessionWorktreeBranch.mockRejectedValue(new Error('uncommitted changes'));
    const onError = vi.fn();
    await act(async () => {
      TestRenderer.create(
        React.createElement(SessionBranchControl, { session, projectId: 'p1', onError }),
      );
    });
    await act(async () => {
      await touchables.get('session-branch-control').onPress();
    });
    await flush();
    await act(async () => {
      await touchables.get('session-branch-option-spike').onPress();
    });
    expect(onError).toHaveBeenCalledWith('uncommitted changes');
  });
});
