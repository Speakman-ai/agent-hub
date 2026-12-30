import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductionEnvironmentWire } from '@shared/utils/productionEnvironment';
import ProductionAppCard from './ProductionAppCard';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({
  api: {
    getProductionApp: vi.fn(),
    getProductionAppLogs: vi.fn(),
    startProductionApp: vi.fn(),
    stopProductionApp: vi.fn(),
    listDeployments: vi.fn(),
  },
}));
const mocked = vi.mocked(api);
const env = (over: Partial<ProductionEnvironmentWire> = {}): ProductionEnvironmentWire => ({
  instanceId: 'i1',
  state: 'live',
  reason: null,
  detail: null,
  stopping: false,
  commit: 'abcdef0123',
  size: 'small',
  restarts: 0,
  ephemeralServices: [],
  skippedSteps: [],
  createdAt: 1,
  liveSince: 2,
  ...over,
});
const answer = (e: ProductionEnvironmentWire | null, canRestart = false) => ({
  environment: e,
  canRestart,
});
const show = (canManage = true) =>
  render(<ProductionAppCard projectId="shop" canManage={canManage} />);

beforeEach(() => {
  vi.resetAllMocks();
  mocked.listDeployments.mockResolvedValue({ deployments: [] });
});

describe('ProductionAppCard', () => {
  it('starts the first version', async () => {
    mocked.getProductionApp.mockResolvedValue(answer(null));
    mocked.startProductionApp.mockResolvedValue(answer(env({ state: 'building' })));
    show();
    await screen.findByText('Nothing is running in production yet.');
    expect(screen.queryByText('Start last version again')).toBeNull();
    fireEvent.click(screen.getByText('Start latest commit'));
    await waitFor(() =>
      expect(screen.getByTestId('production-app-state').textContent).toBe('Building'),
    );
    expect(mocked.startProductionApp).toHaveBeenCalledWith('shop', 'latest');
  });

  it('asks before it stops a live app', async () => {
    mocked.getProductionApp.mockResolvedValue(
      answer(env({ ephemeralServices: ['db'], skippedSteps: ['seed'] })),
    );
    mocked.stopProductionApp.mockResolvedValue(answer(env({ state: 'stopped', stopping: true })));
    show();
    await screen.findByText(/Data in db is not durable/);
    expect(screen.getByText(/Not run in production: seed/)).toBeTruthy();
    expect(screen.queryByText('Start latest commit')).toBeNull();
    fireEvent.click(screen.getByText('Stop'));
    expect(mocked.stopProductionApp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Stop app'));
    await waitFor(() =>
      expect(screen.getByTestId('production-app-state').textContent).toBe('Stopping'),
    );
  });

  it('shows why it is down, its logs, and why it cannot start', async () => {
    const down = env({ state: 'unhealthy', reason: 'keeps_crashing', detail: 'It kept ending.' });
    mocked.getProductionApp.mockResolvedValue(answer(down, true));
    mocked.getProductionAppLogs.mockResolvedValue({ logs: 'boom' });
    mocked.startProductionApp.mockRejectedValue(new Error('The production hosts are full'));
    show();
    await screen.findByText('It kept ending.');
    fireEvent.click(screen.getByText('Show logs'));
    expect((await screen.findByTestId('production-app-logs')).textContent).toBe('boom');
    fireEvent.click(screen.getByText('Start last version again'));
    expect((await screen.findByRole('alert')).textContent).toContain('hosts are full');
  });

  it('links to the public address when there is one', async () => {
    mocked.getProductionApp.mockResolvedValue({ ...answer(env()), publicUrl: 'https://a.test' });
    show();
    expect((await screen.findByTestId('production-app-url')).getAttribute('href')).toBe(
      'https://a.test',
    );
    expect(screen.queryByText(/no public address/)).toBeNull();
  });

  it('gives someone who is not an Admin no buttons', async () => {
    mocked.getProductionApp.mockResolvedValue(answer(env()));
    show(false);
    await screen.findByTestId('production-app-state');
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});
