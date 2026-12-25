import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FINALIZE_QA_SKIP_MESSAGES, type FinalizeQaGapCode } from '@shared/utils/finalizeQa';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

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
}));
vi.mock('../../utils/api', () => ({ api }));

const { default: FinalizeQaSection } = await import('./FinalizeQaSection');

function setup(codes: FinalizeQaGapCode[] = []) {
  return {
    branch: 'main',
    environment: codes.length ? null : 'preview',
    gaps: codes.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
    configError: null,
  };
}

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
});

describe('mobile FinalizeQaSection', () => {
  it('is off by default with only the modes, and saves a choice', async () => {
    const r = await show();
    expect(labelled(r, 'Off')[0]!.props.accessibilityState).toEqual({ selected: true });
    expect(text(r)).toContain('it tests the deployed app after the change has merged');
    expect(labelled(r, 'Fix rounds')).toHaveLength(0);
    expect(api.getFinalizeQaSetup).not.toHaveBeenCalled();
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
    api.clearQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
    await press(r, 'It does apply');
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
    api.clearQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
    await press(r, 'Cancel');
    expect(labelled(r, 'Open session')).toHaveLength(0);
  });

  it('explains a refusal, runs the check, and lets a person turn QA on anyway', async () => {
    const gap = { check: null, message: 'Not checked yet.', nextStep: 'Run the readiness check.' };
    const state = { gap, running: null, lastAttempt: null };
    onSave.mockRejectedValueOnce(
      Object.assign(new Error('409: no'), { code: 'finalize_qa_not_ready', body: { gap } }),
    );
    api.getQaReadiness.mockResolvedValue(state);
    const r = await show();
    await press(r, 'Advisory');
    expect(text(r)).toContain('QA is still off. Not checked yet.');
    expect(text(r)).toContain('Test accounts (optional)');
    expect(labelled(r, 'Fix rounds')).toHaveLength(0);

    api.getQaReadiness.mockResolvedValue({
      ...state,
      running: { status: 'running', step: 'test', waitingReason: null },
    });
    await press(r, 'Run readiness check');
    expect(api.startQaReadiness).toHaveBeenCalledWith('p1');
    expect(text(r)).toContain('The QA agent is looking at the app.');
    api.getQaReadiness.mockResolvedValue(state);
    await press(r, 'Cancel check');
    expect(api.cancelQaReadiness).toHaveBeenCalledWith('p1');

    await press(r, 'Turn on anyway');
    expect(onSave).toHaveBeenLastCalledWith({ mode: 'advisory', overrideReadiness: true });
    expect(text(r)).not.toContain('QA is still off');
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
    expect(text(r)).toContain('QA can run. It starts the app with the preview stack');
  });

  it('checks again when the screen comes back into focus', async () => {
    api.getFinalizeQaSetup.mockResolvedValueOnce(setup(['no_environment']));
    const r = await show({ mode: 'advisory' });
    expect(text(r)).toContain('QA cannot run yet');
    await act(async () => r.update(element({ mode: 'advisory' }, 1)));
    expect(text(r)).toContain('QA can run.');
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
