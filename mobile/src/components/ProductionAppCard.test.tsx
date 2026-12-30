import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act, create } = TestRenderer;

const { alert, api } = vi.hoisted(() => ({
  alert: vi.fn(),
  api: {
    getProductionApp: vi.fn(),
    getProductionAppLogs: vi.fn(),
    startProductionApp: vi.fn(),
    stopProductionApp: vi.fn(),
    listDeployments: vi.fn(async () => ({ deployments: [] })),
  },
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert },
  AppState: { currentState: 'active' },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../utils/api', () => ({ api }));

const { default: ProductionAppCard } = await import('./ProductionAppCard');

const environment = {
  instanceId: 'i1',
  state: 'unhealthy',
  reason: 'keeps_crashing',
  detail: 'It kept ending.',
  stopping: false,
  commit: 'abcdef0123',
  size: 'small',
  restarts: 5,
  ephemeralServices: ['db'],
  skippedSteps: [],
  createdAt: 1,
  liveSince: null,
};

async function show(canManage = true) {
  let tree!: ReturnType<typeof create>;
  await act(async () => {
    tree = create(<ProductionAppCard projectId="shop" canManage={canManage} />);
  });
  const press = (label: string) =>
    act(async () =>
      tree.root.find((n: any) => n.props.accessibilityLabel === label).props.onPress(),
    );
  return { text: () => JSON.stringify(tree.toJSON()), press };
}

it('shows an app that is down, with its logs, and starts it again', async () => {
  api.getProductionApp.mockResolvedValue({ environment, canRestart: true });
  api.getProductionAppLogs.mockResolvedValue({ logs: 'boom' });
  api.startProductionApp.mockResolvedValue({
    environment: { ...environment, state: 'starting', detail: null },
    canRestart: true,
  });
  const card = await show();
  expect(card.text()).toContain('"Unhealthy"');
  expect(card.text()).toContain('It kept ending.');
  expect(card.text()).toContain('Data in db is not durable');
  await card.press('Show logs');
  expect(card.text()).toContain('boom');
  await card.press('Start last version again');
  expect(api.startProductionApp).toHaveBeenCalledWith('shop', 'last');
  expect(card.text()).toContain('"Starting"');
});

it('asks before it stops a live app, and only an Admin has buttons', async () => {
  api.getProductionApp.mockResolvedValue({
    environment: { ...environment, state: 'live', reason: null, detail: null },
    canRestart: true,
  });
  api.stopProductionApp.mockResolvedValue({
    environment: { ...environment, state: 'stopped', stopping: true },
    canRestart: true,
  });
  const card = await show();
  await card.press('Stop');
  expect(api.stopProductionApp).not.toHaveBeenCalled();
  await act(async () => alert.mock.calls[0]![2][1].onPress());
  expect(card.text()).toContain('"Stopping"');
  expect((await show(false)).text()).not.toContain('TouchableOpacity');
});
