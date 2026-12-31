import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProductionHealthWire } from '@shared/utils/productionHealth';
import InfrastructurePage from './InfrastructurePage';
import { api } from '../../utils/api';

vi.mock('../../utils/api', () => ({
  api: new Proxy({} as Record<string, unknown>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn(async () => ({}))),
  }),
}));
const read = vi.mocked(api.getProductionHealth);

const health = (over: Partial<ProductionHealthWire> = {}): ProductionHealthWire => ({
  ...{ state: 'live', stopping: false, detail: null, commit: 'a', liveSince: Date.now() - 7.2e6 },
  size: { name: 'small', cpus: 0.5, memoryMib: 1024, diskGib: 10 },
  now: { at: 1, cpus: 0.1, memoryMib: 256, diskMib: 512 },
  day: { uptime: 0.995, restarts: 2 },
  week: { uptime: 1, restarts: 3 },
  history: [
    { at: 0, up: true, cpus: 0.1, memoryMib: 200, diskMib: null },
    { at: 600_000, up: false, cpus: null, memoryMib: null, diskMib: null },
  ],
  ...over,
});
const page = (project: object) =>
  render(
    <InfrastructurePage
      {...{ projectId: 'shop', projectName: 'Shop', project, onOpenSession: vi.fn() }}
    />,
  );

beforeEach(() => vi.clearAllMocks());

it('shows uptime, restarts and use of a self-running project, and nothing of AWS', async () => {
  read.mockResolvedValue(health());
  const { container } = page({ autonomy: { enabled: true } });
  await screen.findByText('Up for 2 h 0 min');
  expect(screen.getByText('99.5%')).toBeTruthy();
  expect(screen.getByText('3 in 7 days')).toBeTruthy();
  expect(screen.getByTestId('production-usage-cpus').textContent).toContain('0.1 of 0.5 cores');
  expect(screen.getByTestId('production-usage-memoryMib').textContent).toContain('256 MiB');
  expect(screen.getByTestId('production-usage-diskMib').textContent).toContain('512 MiB');
  expect(container.textContent).not.toMatch(/AWS|profile|scope|Set up with AI|[–—]/);
  expect(api.getInfraSetupDraft).not.toHaveBeenCalled();
  expect(api.getInfraMetricPacks).not.toHaveBeenCalled();
});

it('says why there is nothing to show', async () => {
  read.mockResolvedValue(health({ state: null, size: null, now: null, history: [] }));
  const first = page({ autonomy: { enabled: false } });
  await screen.findByTestId('production-health-empty');
  first.unmount();
  read.mockResolvedValue(
    health({ state: 'unhealthy', liveSince: null, detail: 'Down.', now: null }),
  );
  const second = page({ autonomy: { enabled: true } });
  await screen.findByText('Unhealthy');
  expect(screen.getByText('Down.')).toBeTruthy();
  expect(screen.getByText(/No figures from its host/)).toBeTruthy();
  second.unmount();
  read.mockRejectedValue(new Error('offline'));
  page({ autonomy: { enabled: true } });
  expect((await screen.findByRole('alert')).textContent).toContain('offline');
});
