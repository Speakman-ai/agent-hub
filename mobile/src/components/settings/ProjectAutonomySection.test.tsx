import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (s: any) => s },
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({
  getProjectAutonomy: vi.fn(),
  getProjectAlwaysAsk: vi.fn(),
  updateProject: vi.fn(),
  pauseProject: vi.fn(),
  resumeProject: vi.fn(),
  takeOverProject: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectAutonomySection } = await import('./ProjectAutonomySection');
const { default: ProjectAutonomyBar } = await import('../ProjectAutonomyBar');

const project = { id: 'p1', autonomy: { enabled: true } };
let server: any;

const limit = (window: string, capUsd: number | null, over = {}) => ({
  ...{ limit: 'model_spend', window, capUsd, spentUsd: 3, estimatedUsd: 2, estimatedRuns: 1 },
  ...{ reached: false, windowStart: '', resetsAt: '2026-12-31T00:00:00.000Z' },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  server = {
    autonomy: {
      ...{ enabled: true, level: 'supervised', ownerUserId: 'u1' },
      ...{ paused: false, pausedReason: null, pausedAt: null },
      modelSpend: { dailyUsd: 5, monthlyUsd: null },
    },
    ownerName: 'ana@example.com',
    canChange: true,
    stop: null,
    limits: [limit('day', 5), limit('month', null)],
  };
  api.getProjectAutonomy.mockImplementation(async () => structuredClone(server));
  api.getProjectAlwaysAsk.mockResolvedValue({
    alwaysAsk: [
      { kind: 'purchase', label: 'Purchase', description: 'Buying.', asks: true },
      { kind: 'price_change', label: 'Price change', description: 'A later kind.', asks: true },
    ],
  });
  api.updateProject.mockResolvedValue({});
  api.pauseProject.mockResolvedValue({});
  api.resumeProject.mockResolvedValue({});
  api.takeOverProject.mockResolvedValue({});
});

async function mount(element: any) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(element);
  });
  const find = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID)[0];
  const text = (testID: string) => {
    const read = (n: any): string =>
      typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
    return read(find(testID));
  };
  const run = (work: () => void) => act(async () => work());
  return { tree, find, text, run };
}

describe('ProjectAutonomySection', () => {
  const section = (p: any = project) =>
    React.createElement(ProjectAutonomySection, { project: p, revision: 1 });

  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount(section({ id: 'plain' }));
    expect(tree.toJSON()).toBeNull();
    expect(api.getProjectAutonomy).not.toHaveBeenCalled();
  });

  it('shows the same values as the web section, and saves the same ones', async () => {
    const { find, text, run } = await mount(section());
    expect(text('autonomy-owner')).toBe('ana@example.com');
    expect(text('autonomy-spend-day')).toBe(
      'Today: $3.00 of $5.00 used, including an estimated $2.00 for 1 run with no reported cost',
    );
    await run(() => find('autonomy-ask-purchase').props.onValueChange(false));
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { alwaysAsk: ['price_change'] },
    });
    await run(() => find('autonomy-cap-monthly').props.onChangeText('60'));
    await run(() => find('autonomy-caps-save').props.onPress());
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { modelSpend: { dailyUsd: 5, monthlyUsd: 60 } },
    });
    await run(() => find('autonomy-cap-total').props.onChangeText('80'));
    await run(() => find('autonomy-total-save').props.onPress());
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { totalSpend: { monthlyUsd: 80 } },
    });
    await run(() => find('autonomy-level-self_running').props.onPress());
    expect(text('autonomy-review')).toContain('Price change');
    await run(() => find('autonomy-review-confirm').props.onPress());
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { level: 'self_running' },
    });
    await run(() => find('autonomy-enabled').props.onValueChange(false));
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', { autonomy: { enabled: false } });
  });

  it('names the owner problem and takes over, as on web', async () => {
    server.ownerProblem = 'autonomy_owner_no_access';
    server.stop = { reason: 'autonomy_owner_no_access', detail: null };
    expect((await mount(section())).find('autonomy-take-over')).toBeUndefined();
    server.canTakeOver = true;
    const { find, text, run } = await mount(section());
    expect(text('autonomy-status')).toContain('it runs as ana@example.com, who can no longer open');
    await run(() => find('autonomy-take-over').props.onPress());
    expect(api.takeOverProject).toHaveBeenCalledWith('p1');
  });

  it('disables every control for someone who may not change it', async () => {
    server.canChange = false;
    const { tree, find } = await mount(section());
    expect(find('autonomy-read-only')).toBeTruthy();
    for (const type of ['TouchableOpacity', 'Switch']) {
      for (const n of tree.root.findAllByType(type)) expect(n.props.disabled).toBe(true);
    }
    for (const n of tree.root.findAllByType('TextInput')) expect(n.props.editable).toBe(false);
  });
});

describe('ProjectAutonomyBar', () => {
  const bar = (p: any = project, onOpenSettings = vi.fn()) =>
    React.createElement(ProjectAutonomyBar, { project: p, revision: 1, onOpenSettings });

  it('is absent for a project without the option and while it is off', async () => {
    expect((await mount(bar({ id: 'plain' }))).tree.toJSON()).toBeNull();
    expect(api.getProjectAutonomy).not.toHaveBeenCalled();
    server.autonomy.enabled = false;
    expect((await mount(bar())).tree.toJSON()).toBeNull();
  });

  it('pauses, and resumes a person’s pause', async () => {
    const { find, text, run } = await mount(bar());
    server.autonomy.paused = true;
    server.stop = { reason: 'project_paused', detail: null };
    await run(() => find('autonomy-bar-pause').props.onPress());
    expect(api.pauseProject).toHaveBeenCalledWith('p1', undefined);
    expect(text('autonomy-bar-text')).toBe('Paused by a person.');
    await run(() => find('autonomy-bar-resume').props.onPress());
    expect(api.resumeProject).toHaveBeenCalledWith('p1');
  });

  it('offers taking over when the owner is gone, only to who may', async () => {
    server.ownerProblem = 'autonomy_owner_missing';
    server.stop = { reason: 'autonomy_owner_missing', detail: null };
    expect((await mount(bar())).find('autonomy-bar-take-over')).toBeUndefined();
    server.canTakeOver = true;
    const { find, text, run } = await mount(bar());
    expect(text('autonomy-bar-text')).toContain('the account it ran as was removed');
    await run(() => find('autonomy-bar-take-over').props.onPress());
    expect(api.takeOverProject).toHaveBeenCalledWith('p1');
  });

  it('names the cap that stopped it and opens the settings instead of resuming', async () => {
    server.stop = { reason: 'model_spend_cap', detail: null };
    server.limits = [
      limit('day', 5, { spentUsd: 5, estimatedUsd: 0, estimatedRuns: 0, reached: true }),
      limit('month', null),
    ];
    const open = vi.fn();
    const { find, text, run } = await mount(bar(project, open));
    expect(text('autonomy-bar-text')).toContain('daily model spend cap: $5.00 of $5.00 used');
    expect(find('autonomy-bar-resume')).toBeUndefined();
    await run(() => find('autonomy-bar-caps').props.onPress());
    expect(open).toHaveBeenCalled();
  });
});
