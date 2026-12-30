import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SETUP_STATUS_EXAMPLE_ROWS,
  setupStatusExample,
} from '../../../../shared/utils/setupStatus.testkit';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({ getProjectSetupStatus: vi.fn(), startProjectSetup: vi.fn() }));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectSetupStatus } = await import('./ProjectSetupStatus');

const session = { id: 's1', agent_id: 'dev' };
const opened = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  api.getProjectSetupStatus.mockResolvedValue(setupStatusExample());
  api.startProjectSetup.mockResolvedValue({ session });
});

async function mount(project: any = { id: 'p1', autonomy: { enabled: true } }) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProjectSetupStatus, { project, revision: 1, onSessionStarted: opened }),
    );
  });
  const all = (match: (id: string) => boolean) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && match(n.props.testID ?? ''));
  const find = (testID: string) => all((id) => id === testID)[0];
  const text = (testID: string) => {
    const read = (n: any): string =>
      typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
    return read(find(testID));
  };
  const press = (testID: string) => act(async () => find(testID).props.onPress());
  return { tree, all, find, text, press };
}

describe('ProjectSetupStatus', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProjectSetupStatus).not.toHaveBeenCalled();
  });

  it('shows the same rows, states and buttons as the web list', async () => {
    const { all, text } = await mount();
    const ids = (prefix: string) =>
      all((id) => id.startsWith(prefix)).map((n: any) => n.props.testID);
    expect(ids('setup-item-')).toEqual(SETUP_STATUS_EXAMPLE_ROWS.map(([id]) => `setup-item-${id}`));
    for (const [id, state, texts] of SETUP_STATUS_EXAMPLE_ROWS) {
      expect(text(`setup-state-${id}`)).toBe(state);
      for (const part of [`Label of ${id}`, `Reason of ${id}.`, ...texts]) {
        expect(text(`setup-item-${id}`)).toContain(part);
      }
    }
    expect(ids('setup-start-')).toEqual([
      'setup-start-finalize_checks',
      'setup-start-unattended-finalize_checks',
      'setup-start-logs',
    ]);
  });

  it('shows a change on the server within 15 seconds, as on web', async () => {
    vi.useFakeTimers();
    try {
      const { text } = await mount();
      const next = setupStatusExample();
      next.items[4]!.state = 'missing';
      api.getProjectSetupStatus.mockResolvedValue(next);
      expect(text('setup-state-added_later')).toBe('Ready');
      await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
      expect(text('setup-state-added_later')).toBe('Missing');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts the guided session, or the unattended one when chosen, and opens it', async () => {
    const { press } = await mount();
    await press('setup-start-finalize_checks');
    expect(api.startProjectSetup).toHaveBeenLastCalledWith('p1', 'finalize/setup-wizard', false);
    expect(opened).toHaveBeenCalledWith(session);
    await press('setup-start-unattended-finalize_checks');
    expect(api.startProjectSetup).toHaveBeenLastCalledWith('p1', 'finalize/setup-wizard', true);
  });

  it('shows why a start was refused', async () => {
    api.startProjectSetup.mockRejectedValue(new Error('Automatic work is paused.'));
    const { press, text } = await mount();
    await press('setup-start-logs');
    expect(text('setup-problem')).toBe('Not started: Automatic work is paused.');
    expect(opened).not.toHaveBeenCalled();
  });

  it('disables the buttons with a reason for someone below Admin', async () => {
    api.getProjectSetupStatus.mockResolvedValue({ ...setupStatusExample(), canStart: false });
    const { all, text } = await mount();
    expect(text('setup-read-only')).toContain('Only an Admin or Owner');
    const buttons = all((id) => id.startsWith('setup-start-'));
    expect(buttons).toHaveLength(3);
    for (const button of buttons) expect(button.props.disabled).toBe(true);
  });
});
