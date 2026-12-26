import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FINALIZE_QA_SKIP_MESSAGES, type FinalizeQaGapCode } from '@shared/utils/finalizeQa';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('../QaRunVideo', () => ({
  useQaRunVideos: () => ({ controls: null, caseLinks: () => null, dialog: null }),
  QaRunVideoButton: () => null,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));

const api = vi.hoisted(() => ({
  getFinalizeQaSetup: vi.fn(),
  addQaAgent: vi.fn(),
  listQaEnvironments: vi.fn(),
  createQaEnvironment: vi.fn(),
  getQaReadiness: vi.fn(),
  startQaReadiness: vi.fn(),
  cancelQaReadiness: vi.fn(),
  getQaSetup: vi.fn(),
  clearQaSetup: vi.fn(),
  startQaSetup: vi.fn(),
  getQaSetupLink: vi.fn(),
  setQaSetupLinkHidden: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));
const events = vi.hoisted(() => ({ listeners: new Set<(e: object) => void>() }));
vi.mock('../../context/AppContext', () => {
  const subscribeQaUpdates = (fn: (e: object) => void) => {
    events.listeners.add(fn);
    return () => events.listeners.delete(fn);
  };
  return { useApp: () => ({ subscribeQaUpdates }) };
});
vi.mock('../AppIcon', () => ({ default: 'AppIcon' }));
vi.mock('../QaRunResults', () => ({ QaScreenshotGallery: 'QaScreenshotGallery' }));

const { default: FinalizeQaSection } = await import('./FinalizeQaSection');

function setup(codes: FinalizeQaGapCode[] = []) {
  return {
    branch: 'main',
    environment: codes.length ? null : 'preview',
    gaps: codes.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
    configError: null,
  };
}

const failedData = {
  id: 'data',
  status: 'failed',
  detail: 'Without data: Orders.',
  nextStep: 'Add orders to the seed.',
};
const check = (over = {}) => ({
  id: 'c1',
  projectId: 'p1',
  sessionId: null,
  branch: 'main',
  headSha: 'abcdef1234',
  status: 'finished',
  step: 'test',
  waitingReason: null,
  level: 'app_runs',
  checks: [failedData],
  screens: [],
  error: null,
  finishedAt: 2,
  ...over,
});
/** The state after a finished check, or of a project that never had one. */
const readiness = (result: any = null, over = {}) => ({
  level: result?.level ?? null,
  outOfDate: false,
  result,
  running: null,
  lastAttempt: result,
  canTurnOn: result?.level === 'testable',
  gap: null,
  ...over,
});

const onSave = vi.fn();
const onOpenPage = vi.fn();
const onOpenSession = vi.fn();

function element(settings: object | undefined, refreshKey = 0) {
  return (
    <FinalizeQaSection
      projectId="p1"
      settings={settings}
      onSave={onSave}
      onOpenPage={onOpenPage}
      onOpenSession={onOpenSession}
      refreshKey={refreshKey}
    />
  );
}

async function show(settings?: object) {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(element(settings));
  });
  return r;
}

const labelled = (r: ReactTestRenderer, label: string) =>
  r.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());
const press = (r: ReactTestRenderer, label: string) =>
  act(async () => labelled(r, label)[0]!.props.onPress());

beforeEach(() => {
  vi.resetAllMocks();
  onSave.mockResolvedValue(undefined);
  api.getFinalizeQaSetup.mockResolvedValue(setup());
  api.listQaEnvironments.mockResolvedValue({ environments: [] });
  api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
  api.getQaReadiness.mockResolvedValue(readiness());
  api.getQaSetupLink.mockResolvedValue({ mayStart: true, hidden: false, offered: false });
});

describe('mobile FinalizeQaSection', () => {
  it('is off by default without limits, and saves a choice', async () => {
    const r = await show();
    expect(labelled(r, 'Off')[0]!.props.accessibilityState).toEqual({ selected: true });
    expect(text(r)).toContain('it tests the deployed app after the change has merged');
    expect(labelled(r, 'Fix rounds')).toHaveLength(0);
    await press(r, 'Advisory');
    expect(onSave).toHaveBeenCalledWith({ mode: 'advisory' });
  });

  it('starts guided setup, and offers it only where QA applies', async () => {
    api.startQaSetup.mockResolvedValue({ sessionId: 's1', agentId: 'dev' });
    const r = await show();
    await press(r, 'Set up QA');
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' });

    api.getQaSetup.mockResolvedValue({
      notApplicable: { reason: 'It is a library.', at: 1 },
      turnOn: null,
    });
    await act(async () => r.update(element(undefined, 1)));
    expect(text(r)).toContain('QA does not apply to this project. It is a library.');
    expect(labelled(r, 'Set up QA')).toHaveLength(0);
    api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
    await press(r, 'It does apply');
    expect(api.clearQaSetup).toHaveBeenCalledWith('p1');
    expect(labelled(r, 'Set up QA')).toHaveLength(1);
  });

  it('says when QA will turn on, and can cancel that', async () => {
    const turnOn = {
      status: 'waiting_for_merge',
      sessionId: 's1',
      sessionName: 'Setup',
      agentId: 'dev',
      message: null,
    };
    api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn });
    const r = await show();
    expect(text(r)).toContain('turns on in advisory mode when the changes of');
    await press(r, 'Open session');
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' });
    api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
    await press(r, 'Do not turn it on');
    expect(labelled(r, 'Open session')).toHaveLength(0);
  });

  it('shows a failed check, runs it again, and lets a person turn QA on anyway', async () => {
    onSave.mockRejectedValueOnce(
      Object.assign(new Error('409: no'), {
        code: 'finalize_qa_not_ready',
        body: { gap: { check: 'data', message: 'm', nextStep: 'n' } },
      }),
    );
    api.getQaReadiness.mockResolvedValue(readiness(check()));
    const r = await show();
    await press(r, 'Required');
    expect(text(r)).toContain('QA is still off');
    expect(text(r)).toContain('Without data: Orders.');
    expect(text(r)).toContain('Add orders to the seed.');
    expect(text(r)).toContain('Test accounts (optional)');
    expect(labelled(r, 'Fix rounds')).toHaveLength(0);

    const running = check({ status: 'running', level: null, checks: [] });
    api.getQaReadiness.mockResolvedValue(readiness(check(), { running }));
    await press(r, 'Check again');
    expect(api.startQaReadiness).toHaveBeenCalledWith('p1');
    expect(text(r)).toContain('step 3 of 3. The QA agent is looking at the app.');
    api.getQaReadiness.mockResolvedValue(readiness(check()));
    await press(r, 'Cancel check');
    expect(api.cancelQaReadiness).toHaveBeenCalledWith('p1');

    await press(r, 'Turn on anyway');
    expect(onSave).toHaveBeenLastCalledWith({ mode: 'required', overrideReadiness: true });
  });

  it('keeps an out-of-date level, follows events, and offers to turn QA on', async () => {
    const result = check({ level: 'testable', checks: [] });
    api.getQaReadiness.mockResolvedValue(readiness(result, { outOfDate: true }));
    const r = await show();
    expect(text(r)).toContain('This result is out of date');
    expect(labelled(r, 'Check again')).toHaveLength(1);
    api.getQaReadiness.mockResolvedValue(readiness(result));
    await act(async () => {
      for (const fn of events.listeners) fn({ projectId: 'p1', action: 'readiness_updated' });
    });
    expect(text(r)).not.toContain('This result is out of date');
    await press(r, 'Turn on advisory mode');
    expect(onSave).toHaveBeenCalledWith({ mode: 'advisory' });
  });

  it('records production-like data, and calls it recommended and optional', async () => {
    api.getQaReadiness.mockResolvedValue(readiness(check({ level: 'testable', checks: [] })));
    const r = await show({ mode: 'advisory' });
    expect(text(r)).toContain('Recommended, optional');
    const [toggle] = labelled(r, 'This environment uses production-like data');
    await act(async () => toggle!.props.onValueChange(true));
    expect(onSave).toHaveBeenCalledWith({ productionLikeData: true });
  });

  it('opens a screenshot of the last check only when asked', async () => {
    const screen = {
      name: 'Orders',
      route: '/orders',
      loaded: true,
      hasData: false,
      emptyByDesign: false,
      missing: 'orders',
      screenshotArtifactId: 'a1',
    };
    api.getQaReadiness.mockResolvedValue(readiness(check({ screens: [screen] })));
    const r = await show();
    const gallery = () => r.root.findAll((n) => (n.type as unknown) === 'QaScreenshotGallery');
    await press(r, 'What the last check saw');
    expect(text(r)).toContain('No data: orders');
    expect(gallery()).toHaveLength(0);
    await press(r, 'Show the screenshot of Orders');
    expect(gallery()[0]!.props.screenshots[0].contentPath).toBe(
      '/projects/p1/qa/readiness/c1/screenshots/a1',
    );
  });

  it('brings the hidden timeline link back', async () => {
    api.getQaSetupLink.mockResolvedValueOnce({ mayStart: true, hidden: true, offered: false });
    const r = await show();
    await press(r, 'Show it again');
    expect(api.setQaSetupLinkHidden).toHaveBeenCalledWith('p1', false);
    expect(labelled(r, 'Show it again')).toHaveLength(0);
  });

  it('saves changed limits, refuses invalid ones and shows a server error', async () => {
    const r = await show({ mode: 'required' });
    expect(text(r)).toContain('merge queue');
    await act(async () => labelled(r, 'Test cases per run')[0]!.props.onChangeText('0'));
    await press(r, 'Save limits');
    expect(text(r)).toContain('Test cases per run must be a whole number from 1 to 50.');
    expect(onSave).not.toHaveBeenCalled();
    onSave.mockRejectedValue(new Error('not allowed'));
    await act(async () => labelled(r, 'Test cases per run')[0]!.props.onChangeText('5'));
    await press(r, 'Save limits');
    expect(onSave).toHaveBeenCalledWith({ maxCases: 5 });
    expect(text(r)).toContain('not allowed');
  });

  it.each<[FinalizeQaGapCode, string, string]>([
    ['no_environment', 'Set up a dev server in Previews', 'previews'],
    ['no_environment', 'Add a preview stack in Deployments', 'deployments'],
    ['browser_tools_off', 'Turn on browser tools in Agents', 'agents'],
    ['preview_config_unreadable', 'Open Deployments', 'deployments'],
  ])('explains %s and opens the page that fixes it: %s', async (code, label, page) => {
    api.getFinalizeQaSetup.mockResolvedValue(setup([code]));
    const r = await show({ mode: 'advisory' });
    expect(text(r)).toContain(FINALIZE_QA_SKIP_MESSAGES[code]);
    await press(r, label);
    expect(onOpenPage).toHaveBeenCalledWith(page);
  });

  it('adds a missing QA agent in place', async () => {
    api.getFinalizeQaSetup.mockResolvedValueOnce(setup(['no_qa_agent']));
    api.addQaAgent.mockResolvedValue({ agentId: 'p1-qa' });
    const r = await show({ mode: 'advisory' });
    await press(r, 'Add QA agent');
    expect(api.addQaAgent).toHaveBeenCalledWith('p1');
    expect(text(r)).toContain('QA starts the app with the preview stack');
  });

  it('checks again when the screen comes back into focus', async () => {
    api.getFinalizeQaSetup.mockResolvedValueOnce(setup(['no_environment']));
    const r = await show({ mode: 'advisory' });
    expect(text(r)).toContain('QA cannot run yet');
    await act(async () => r.update(element({ mode: 'advisory' }, 1)));
    expect(text(r)).toContain('QA starts the app');
  });

  it('creates the test accounts for the app Finalize starts', async () => {
    api.createQaEnvironment.mockResolvedValue({
      environment: { id: 'e1', name: 'Finalize QA', baseUrl: '', notes: '', accounts: [] },
    });
    const r = await show({ mode: 'advisory' });
    await press(r, 'Add test accounts');
    await act(async () => labelled(r, 'Account 1 label')[0]!.props.onChangeText('Admin'));
    await act(async () =>
      r.root
        .findAll((n) => typeof n.type === 'string' && n.props.testID === 'qa-env-save')[0]!
        .props.onPress(),
    );
    expect(api.createQaEnvironment).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        purpose: 'finalize',
        accounts: [expect.objectContaining({ label: 'Admin' })],
      }),
    );
  });
});
