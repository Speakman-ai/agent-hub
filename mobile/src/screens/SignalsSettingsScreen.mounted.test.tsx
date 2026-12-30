import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  signalSettings,
  type SignalOwnerList,
  type SignalSettings,
  type SignalSourceSettings,
} from '@shared/utils/signals';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
vi.mock('../hooks/useEventsMissed', () => {
  const subscribe = () => () => {};
  return { useEventsMissed: () => subscribe };
});
const app = vi.hoisted(() => ({ projects: [] as unknown[], applyProjectUpdate: vi.fn() }));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  updateProject: vi.fn(),
  getSignalOwners: vi.fn(),
  getEpics: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: SignalsSettingsScreen } = await import('./SignalsSettingsScreen');
process.env.NODE_ENV = originalNodeEnv;

const ANA = { userId: 'u1', name: 'Ana' };
const BEN = { userId: 'u2', name: 'Ben' };
const owned: SignalOwnerList = {
  owners: [ANA, BEN],
  current: { ...ANA, available: true },
  canChange: true,
};
const push = vi.fn();
let stored: SignalSettings;
let mounted: any = null;

beforeEach(() => {
  vi.resetAllMocks();
  stored = signalSettings(null);
  app.projects = [{ id: 'p1', signals: null }];
  api.getProject.mockImplementation(async () => ({ id: 'p1', signals: stored }));
  api.updateProject.mockImplementation(async () => ({ id: 'p1', signals: stored }));
  api.getSignalOwners.mockResolvedValue({ ...owned, current: null });
  api.getEpics.mockResolvedValue([
    { id: 'e1', name: 'Kiosk problems', state: 'in_progress' },
    { id: 'e2', name: 'Shipped', state: 'done' },
  ]);
});
afterEach(() => {
  act(() => mounted?.unmount());
  mounted = null;
});

async function show() {
  await act(async () => {
    mounted = TestRenderer.create(
      <SignalsSettingsScreen
        route={{ params: { projectId: 'p1' } }}
        navigation={{ push, goBack: vi.fn() }}
      />,
    );
  });
}
const ids = (testID: string): any[] => mounted.root.findAll((n: any) => n.props.testID === testID);
/** The host element with that id. */
const el = (testID: string) => ids(testID).find((n) => typeof n.type === 'string');
const textOf = (node: any): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const text = (testID: string) => textOf(el(testID));
const press = (testID: string) => act(async () => el(testID).props.onPress());
const pick = async (testID: string, value: string) => {
  await press(testID);
  await press(`${testID}-${value}`);
};
const patches = () => api.updateProject.mock.calls.map(([, body]) => body);
const withSource = (value: Partial<SignalSourceSettings>, key = 'logIssues' as const) => {
  const next = signalSettings(null);
  next.sessionOwnerUserId = 'u1';
  next.sources[key] = { ...next.sources[key], ...value };
  return next;
};
const sessionsOn = () => {
  stored = withSource({ fileCards: true, autoCreateSessions: true });
  api.getSignalOwners.mockResolvedValue(owned);
};

describe('the source blocks', () => {
  it('start with everything off, and say why the rest is disabled', async () => {
    await show();
    for (const source of ['log_issue', 'bug_report', 'infra_alert']) {
      expect(el(`signals-file-cards-${source}`).props.accessibilityState).toEqual({
        checked: false,
        disabled: false,
      });
      expect(el(`signals-sessions-${source}`).props.accessibilityState).toEqual({
        checked: false,
        disabled: true,
      });
      expect(el(`signals-level-${source}`).props.disabled).toBe(true);
      expect(text(`signals-level-${source}`)).toContain('Build');
      expect(text(`signals-source-${source}`)).toContain('Turn on File cards first.');
      expect(text(`signals-source-${source}`)).toContain(
        'Used only while Auto create sessions is on.',
      );
    }
    expect(el('signals-limit-cardsPerDay').props.value).toBe('20');
    expect(el('signals-limit-maxSessions').props.value).toBe('2');
    expect(text('signals-owner')).toContain('No owner');
    expect(text('signals-source-infra_alert')).toContain('must also have its own switch on');
  });

  it('ask for an owner before sessions can be turned on', async () => {
    stored = { ...withSource({ fileCards: true }), sessionOwnerUserId: null };
    await show();
    expect(el('signals-sessions-log_issue').props.disabled).toBe(true);
    expect(text('signals-source-log_issue')).toContain('Choose a session owner first.');
  });

  it('save only what changed and show what the Hub made of it', async () => {
    sessionsOn();
    await show();
    expect(el('signals-sessions-log_issue').props.accessibilityState.checked).toBe(true);
    stored = withSource({ fileCards: false });
    await press('signals-file-cards-log_issue');
    expect(patches()).toEqual([{ signals: { sources: { logIssues: { fileCards: false } } } }]);
    expect(api.updateProject.mock.calls[0]![0]).toBe('p1');
    expect(el('signals-sessions-log_issue').props.accessibilityState).toEqual({
      checked: false,
      disabled: true,
    });
    expect(app.applyProjectUpdate).toHaveBeenCalledWith('p1', { id: 'p1', signals: stored }, [
      'signals',
    ]);
  });

  it('link to where each source is set up, and to the list', async () => {
    await show();
    for (const source of ['log_issue', 'bug_report', 'infra_alert']) {
      await press(`signals-configure-${source}`);
    }
    await press('signals-open-list');
    const base = { projectId: 'p1', project: app.projects[0] };
    expect(push.mock.calls).toEqual([
      ['Logs', { ...base, initialTab: 'sources' }],
      ['CustomerSupport', base],
      ['Infrastructure', { ...base, initialTab: 'alerts' }],
      ['Signals', base],
    ]);
  });
});

describe('the build level', () => {
  it.each([
    ['push', 'Build and Push'],
    ['merge', 'Auto Merge'],
  ] as const)('asks before %s is saved, and Cancel restores the choice', async (level, label) => {
    sessionsOn();
    await show();
    await pick('signals-level-log_issue', level);
    expect(text('signals-level-log_issue')).toContain(label);
    expect(text('signals-confirm-log_issue')).toContain(
      'Work from Log issues will ship without a person starting it.',
    );
    expect(text('signals-confirm-log_issue')).not.toContain('public intake form');
    await press('signals-confirm-cancel');
    expect(el('signals-confirm-log_issue')).toBeUndefined();
    expect(text('signals-level-log_issue')).not.toContain(label);
    expect(patches()).toEqual([]);

    await pick('signals-level-log_issue', level);
    stored = withSource({ fileCards: true, autoCreateSessions: true, buildLevel: level });
    await press('signals-confirm-yes');
    expect(patches()).toEqual([{ signals: { sources: { logIssues: { buildLevel: level } } } }]);
    expect(el('signals-confirm-log_issue')).toBeUndefined();
    expect(text('signals-level-log_issue')).toContain(label);
  });

  it('saves Build and Review without asking', async () => {
    sessionsOn();
    await show();
    await pick('signals-level-log_issue', 'review');
    expect(patches()).toEqual([{ signals: { sources: { logIssues: { buildLevel: 'review' } } } }]);
  });

  it('also asks when sessions are turned on at such a level, and names the public form', async () => {
    api.getSignalOwners.mockResolvedValue(owned);
    stored = signalSettings(null);
    stored.sources.bugReports = { fileCards: true, autoCreateSessions: false, buildLevel: 'merge' };
    await show();
    await press('signals-sessions-bug_report');
    expect(text('signals-confirm-bug_report')).toContain('public intake form');
    expect(patches()).toEqual([]);
    await press('signals-confirm-yes');
    expect(patches()).toEqual([
      { signals: { sources: { bugReports: { autoCreateSessions: true } } } },
    ]);
  });
});

describe('the session owner', () => {
  it('is chosen from the users of the project', async () => {
    await show();
    await press('signals-owner');
    expect(text('signals-owner-u1')).toBe('Ana');
    expect(text('signals-owner-u2')).toBe('Ben');
    await press('signals-owner-u2');
    expect(patches()).toEqual([{ signals: { sessionOwnerUserId: 'u2' } }]);
  });

  it('is only named for someone who may not change it', async () => {
    api.getSignalOwners.mockResolvedValue({ ...owned, canChange: false });
    await show();
    expect(text('signals-owner-name')).toBe('Ana');
    expect(el('signals-owner')).toBeUndefined();
    expect(text('signals-setting-owner')).toContain('Only an Admin or Owner can change this.');
  });

  it.each([
    [true, 'Choose another owner.'],
    [false, 'An Admin or Owner can choose another one.'],
  ])('warns when they left the project (may change: %s)', async (canChange, next) => {
    stored = withSource({ fileCards: true });
    api.getSignalOwners.mockResolvedValue({
      owners: [BEN],
      current: { ...ANA, available: false },
      canChange,
    });
    await show();
    expect(text('signals-owner-gone')).toContain('Ana left this project');
    expect(text('signals-owner-gone')).toContain('no sessions start');
    expect(text('signals-owner-gone')).toContain(next);
    expect(text(canChange ? 'signals-owner' : 'signals-owner-name')).toContain('Ana');
    expect(el('signals-sessions-log_issue').props.disabled).toBe(true);
    expect(text('signals-source-log_issue')).toContain('The session owner left this project.');
  });
});

describe('limits and the epic', () => {
  it('shows the stored limit again after a refusal, also once another change is saved', async () => {
    await show();
    const limit = () => el('signals-limit-maxSessions').props;
    api.updateProject.mockRejectedValueOnce(new Error('500: Disk full'));
    await act(async () => limit().onChangeText('3'));
    await act(async () => limit().onBlur());
    expect(text('signals-error-maxSessions')).toBe('Disk full');
    expect(limit().value).toBe('2');
    await press('signals-file-cards-log_issue');
    expect(el('signals-error-maxSessions')).toBeUndefined();
    expect(limit().value).toBe('2');
  });

  it('saves a changed limit in range and refuses another', async () => {
    await show();
    const type = async (value: string) => {
      await act(async () => el('signals-limit-cardsPerDay').props.onChangeText(value));
      await act(async () => el('signals-limit-cardsPerDay').props.onBlur());
    };
    await type('201');
    expect(text('signals-error-cardsPerDay')).toBe('Enter a whole number from 1 to 200.');
    await type('20');
    expect(el('signals-error-cardsPerDay')).toBeUndefined();
    expect(patches()).toEqual([]);
    await type('5');
    expect(patches()).toEqual([{ signals: { cardsPerDay: 5 } }]);
  });

  it('offers the epics that are not done', async () => {
    await show();
    await press('signals-epic');
    expect(el('signals-epic-e2')).toBeUndefined();
    await press('signals-epic-e1');
    expect(patches()).toEqual([{ signals: { epicId: 'e1' } }]);
    expect(text('signals-setting-epicId')).toContain('cards are filed outside it');
  });
});

describe('a refused change', () => {
  const cases: Array<[string, string, () => Promise<unknown>, string]> = [
    ['signals_owner_requires_admin', 'owner', () => pick('signals-owner', 'u2'), 'Only an Admin'],
    ['signals_owner_required', 'owner', () => pick('signals-owner', 'none'), 'need an owner'],
    ['signals_owner_not_member', 'owner', () => pick('signals-owner', 'u2'), 'This person can no'],
    [
      'signals_sessions_need_cards',
      'logIssues.autoCreateSessions',
      () => press('signals-sessions-log_issue'),
      'Sessions need File cards on',
    ],
    ['signals_epic_unknown', 'epicId', () => pick('signals-epic', 'e1'), 'no longer on the board'],
    [
      'signals_invalid',
      'logIssues.fileCards',
      () => press('signals-file-cards-log_issue'),
      'Nothing was saved',
    ],
    [
      'other',
      'logIssues.buildLevel',
      () => pick('signals-level-log_issue', 'review'),
      'The Hub said no',
    ],
  ];
  it.each(cases)('says why beside the control: %s', async (code, field, change, message) => {
    sessionsOn();
    api.updateProject.mockRejectedValue(
      Object.assign(new Error('400: The Hub said no'), { code, status: 400 }),
    );
    await show();
    await change();
    expect(text(`signals-error-${field}`)).toContain(message);
    expect(text(`signals-error-${field}`)).not.toContain('400');
    expect(el('signals-file-cards-log_issue').props.accessibilityState.checked).toBe(true);
    expect(app.applyProjectUpdate).not.toHaveBeenCalled();
  });
});
