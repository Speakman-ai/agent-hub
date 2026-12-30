import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MIGRATION_RULE } from '@shared/utils/productionDeploy';
import ProductionDeployList from './ProductionDeployList';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({
  api: {
    listDeployments: vi.fn(),
    getDeployment: vi.fn(),
    triggerDeployment: vi.fn(),
    approveDeployment: vi.fn(),
  },
}));
const mocked = vi.mocked(api);
const deployment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  ref: 'b'.repeat(40),
  status: 'success',
  started_at: '2026-12-30 10:00:00',
  completed_at: '2026-12-30 10:04:10',
  error: null,
  release: { kind: 'deploy', fromRef: 'a'.repeat(40), commits: 3, migration: 'none' },
  ...over,
});
const list = (...deployments: unknown[]) =>
  mocked.listDeployments.mockResolvedValue({ deployments });
const show = (over: { canManage?: boolean; canDeploy?: boolean } = {}) =>
  render(<ProductionDeployList projectId="shop" canManage canDeploy {...over} />);

beforeEach(() => vi.resetAllMocks());

describe('ProductionDeployList', () => {
  it('shows commit range, duration and outcome of each deploy', async () => {
    list(
      deployment('d2', { health: { state: 'verified' } }),
      deployment('d1', { release: undefined }),
    );
    show();
    const row = await screen.findByTestId('production-deploy');
    expect(row.textContent).toContain('aaaaaaa to bbbbbbb, 3 commits');
    expect(row.textContent).toContain('4 min 10 s');
    expect(row.textContent).toContain('verified');
    // One made by steps is on the environment cards.
    expect(screen.getAllByTestId('production-deploy')).toHaveLength(1);
  });

  it('says what a migration and a switch back mean for the database', async () => {
    list(
      deployment('d3', {
        release: { kind: 'switch_back', fromRef: 'c', commits: null, migration: 'done' },
      }),
      deployment('d2', {
        release: { kind: 'deploy', fromRef: null, commits: null, migration: 'done' },
      }),
      deployment('d1', {
        status: 'error',
        error: 'The migration failed.',
        release: { kind: 'deploy', fromRef: null, commits: null, migration: 'failed' },
      }),
    );
    show();
    await screen.findByText(/the old version now runs on the new database schema/);
    expect(screen.getByText('switched back')).toBeTruthy();
    expect(screen.getByText(new RegExp(MIGRATION_RULE.slice(0, 40)))).toBeTruthy();
    expect(screen.getByText(/does not undo what a migration changed/)).toBeTruthy();
  });

  it('shows the steps with the output of the one that failed', async () => {
    list(deployment('d1', { status: 'error', error: 'It failed.' }));
    mocked.getDeployment.mockResolvedValue({
      steps: [{ id: 's1', name: 'Migrate the database', status: 'error', error: 'exit code 1' }],
    });
    show();
    fireEvent.click(await screen.findByText('Show steps'));
    await screen.findByText('exit code 1');
    expect(screen.getByText(/Migrate the database: error/)).toBeTruthy();
  });

  it('deploys the latest commit, not while one is under way', async () => {
    list(deployment('d1', { health: { state: 'verified' } }));
    const { unmount } = show();
    await screen.findByTestId('production-deploy');
    mocked.triggerDeployment.mockRejectedValue(new Error('environment is busy'));
    fireEvent.click(screen.getByText('Deploy latest commit'));
    await screen.findByText('environment is busy');
    expect(mocked.triggerDeployment).toHaveBeenCalledWith('shop', 'production', { ref: 'HEAD' });
    unmount();

    list(deployment('d2', { health: { state: 'checking' } }));
    show();
    await screen.findByText('checking health');
    expect((screen.getByText('Deploy latest commit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('lets an Admin approve one that waits, and gives a member no buttons', async () => {
    list(deployment('d1', { status: 'awaiting_approval', completed_at: null }));
    const { unmount } = show();
    fireEvent.click(await screen.findByText('Approve'));
    await waitFor(() => expect(mocked.approveDeployment).toHaveBeenCalledWith('shop', 'd1'));
    unmount();
    show({ canManage: false });
    await screen.findByText('waits for approval');
    expect(screen.queryByText('Approve')).toBeNull();
    expect(screen.queryByText('Deploy latest commit')).toBeNull();
  });

  it('shows nothing for an app that has none and does not run', async () => {
    list();
    const { container } = show({ canDeploy: false });
    await waitFor(() => expect(mocked.listDeployments).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
