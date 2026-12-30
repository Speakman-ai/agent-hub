import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act, create } = TestRenderer;

const { api } = vi.hoisted(() => ({
  api: {
    listDeployments: vi.fn(),
    getDeployment: vi.fn(),
    triggerDeployment: vi.fn(),
    approveDeployment: vi.fn(),
  },
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active' },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../utils/api', () => ({ api }));

const { default: ProductionDeployList } = await import('./ProductionDeployList');

it('shows range, duration, outcome and notes, and deploys, approves and opens the steps', async () => {
  api.listDeployments.mockResolvedValue({
    deployments: [
      {
        id: 'd2',
        ref: 'c'.repeat(40),
        status: 'error',
        error: 'The migration failed.',
        started_at: '2026-12-30 10:00:00',
        completed_at: '2026-12-30 10:00:42',
        release: { kind: 'deploy', fromRef: 'b'.repeat(40), commits: 1, migration: 'failed' },
      },
      {
        id: 'd1',
        ref: 'a'.repeat(40),
        status: 'success',
        health: { state: 'verified' },
        release: { kind: 'switch_back', fromRef: 'b'.repeat(40), commits: null, migration: 'done' },
      },
    ],
  });
  api.getDeployment.mockResolvedValue({
    steps: [{ id: 's', name: 'Migrate the database', status: 'error', error: 'exit code 1' }],
  });
  let tree!: ReturnType<typeof create>;
  await act(async () => {
    tree = create(<ProductionDeployList projectId="shop" canManage canDeploy />);
  });
  const text = () => JSON.stringify(tree.toJSON());
  const press = (label: string) =>
    act(async () =>
      tree.root.findAll((n: any) => n.props.accessibilityLabel === label)[0]!.props.onPress(),
    );
  for (const shown of [
    'bbbbbbb to ccccccc, 1 commit',
    '42 s',
    'failed',
    'verified, switched back',
    'does not undo what a migration changed',
    'the old version now runs on the new database schema',
  ]) {
    expect(text()).toContain(shown);
  }
  await press('Show steps');
  expect(text()).toContain('exit code 1');
  await press('Deploy latest commit');
  expect(api.triggerDeployment).toHaveBeenCalledWith('shop', 'production', { ref: 'HEAD' });
  expect(text()).not.toContain('Approve');

  api.listDeployments.mockResolvedValue({
    deployments: [
      {
        id: 'd3',
        ref: 'd'.repeat(40),
        status: 'awaiting_approval',
        release: { kind: 'deploy', fromRef: null, commits: null, migration: 'none' },
      },
    ],
  });
  await press('Deploy latest commit');
  await press('Approve');
  expect(api.approveDeployment).toHaveBeenCalledWith('shop', 'd3');
  tree.unmount();
});
