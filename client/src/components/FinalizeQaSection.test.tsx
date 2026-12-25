import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FINALIZE_QA_SKIP_MESSAGES, type FinalizeQaGapCode } from '@shared/utils/finalizeQa';

const api = vi.hoisted(() => ({
  updateProject: vi.fn(),
  getFinalizeQaSetup: vi.fn(),
  addQaAgent: vi.fn(),
  listQaEnvironments: vi.fn(),
  createQaEnvironment: vi.fn(),
  deleteQaEnvironment: vi.fn(),
  getQaReadiness: vi.fn(),
  startQaReadiness: vi.fn(),
  cancelQaReadiness: vi.fn(),
  getQaSetup: vi.fn(),
  clearQaSetup: vi.fn(),
  startQaSetup: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import FinalizeQaSection from './FinalizeQaSection';

function setup(codes: FinalizeQaGapCode[] = [], over = {}) {
  return {
    branch: 'main',
    environment: codes.length ? null : 'dev_server',
    gaps: codes.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
    configError: null,
    ...over,
  };
}

const onProjectsChange = vi.fn();
const onOpenPage = vi.fn();
const onAgentsChange = vi.fn();
const onOpenSession = vi.fn();

async function show(settings?: object) {
  const props = { projectId: 'p1', onProjectsChange, onOpenPage, onAgentsChange, onOpenSession };
  const view = render(<FinalizeQaSection {...props} settings={settings} />);
  await act(async () => {});
  return {
    ...view,
    update: (next: object) => view.rerender(<FinalizeQaSection {...props} settings={next} />),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  api.updateProject.mockResolvedValue({ id: 'p1' });
  api.getFinalizeQaSetup.mockResolvedValue(setup());
  api.listQaEnvironments.mockResolvedValue({ environments: [] });
  api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
});

describe('FinalizeQaSection', () => {
  it('is off by default, shows only the modes, and says how it differs from Run QA Tests', async () => {
    await show();
    expect(screen.getByLabelText(/^Off/)).toBeChecked();
    expect(screen.getByText(/"Run QA Tests" on a session is separate/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Advisory \(suggested start\)/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Fix rounds')).toBeNull();
    expect(screen.queryByTestId('finalize-qa-setup')).toBeNull();
    expect(api.getFinalizeQaSetup).not.toHaveBeenCalled();
  });

  it('saves a mode, and shows the server error when that fails', async () => {
    await show();
    fireEvent.click(screen.getByLabelText(/^Advisory/));
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    expect(api.updateProject).toHaveBeenCalledWith('p1', { finalizeQa: { mode: 'advisory' } });

    api.updateProject.mockRejectedValue(new Error('not allowed'));
    fireEvent.click(screen.getByLabelText(/^Required/));
    expect(await screen.findByTestId('finalize-qa-error')).toHaveTextContent('not allowed');
  });

  describe('guided setup', () => {
    const turnOn = (over = {}) => ({
      notApplicable: null,
      turnOn: {
        status: 'waiting_for_merge',
        sessionId: 's1',
        sessionName: '[QA Setup] Shop',
        agentId: 'dev',
        message: null,
        ...over,
      },
    });

    it('starts the session and opens it, and shows why it could not', async () => {
      await show();
      api.startQaSetup.mockRejectedValueOnce(new Error('Admin role required'));
      fireEvent.click(screen.getByText('Set up QA'));
      expect(await screen.findByRole('alert')).toHaveTextContent('Admin role required');
      api.startQaSetup.mockResolvedValue({ sessionId: 's1', agentId: 'dev' });
      fireEvent.click(screen.getByText('Set up QA'));
      await waitFor(() =>
        expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' }),
      );
    });

    it('is not offered where QA does not apply, until a person says it does', async () => {
      api.getQaSetup.mockResolvedValue({
        notApplicable: { reason: 'It is a library.', at: 1 },
        turnOn: null,
      });
      api.clearQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
      await show();
      expect(screen.getByText(/does not apply to this project. It is a library/)).toBeVisible();
      expect(screen.queryByText('Set up QA')).toBeNull();
      fireEvent.click(screen.getByText('It does apply'));
      expect(await screen.findByText('Set up QA')).toBeInTheDocument();
    });

    it('says when QA will turn on, follows changes, and says why it did not', async () => {
      api.getQaSetup.mockResolvedValue(turnOn());
      await show();
      expect(screen.getByRole('status')).toHaveTextContent(/"\[QA Setup\] Shop" are merged/);
      fireEvent.click(screen.getByText('Open session'));
      expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' });

      api.getQaSetup.mockResolvedValue(turnOn({ status: 'failed', message: 'Orders is empty.' }));
      const send = (detail: object) =>
        act(async () => void window.dispatchEvent(new CustomEvent('qa_update', { detail })));
      await send({ projectId: 'other', action: 'setup_updated' });
      expect(onProjectsChange).not.toHaveBeenCalled();
      await send({ projectId: 'p1', action: 'setup_updated' });
      expect(onProjectsChange).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('was not turned on. Orders is empty.');
      expect(screen.getByText('Dismiss')).toBeInTheDocument();
    });

    it('is gone once QA is on', async () => {
      await show({ mode: 'advisory' });
      expect(screen.queryByTestId('finalize-qa-guided-setup')).toBeNull();
    });
  });

  describe('when the project is not ready', () => {
    const gap = {
      check: 'data',
      message: 'The readiness check failed at "Main screens show data".',
      nextStep: 'Orders is empty: add orders to the seed.',
    };
    const state = (over = {}) => ({
      level: 'app_runs',
      outOfDate: false,
      result: null,
      running: null,
      lastAttempt: null,
      canTurnOn: false,
      gap,
      ...over,
    });
    const running = { status: 'running', step: 'boot', waitingReason: null };
    beforeEach(() => {
      api.updateProject.mockRejectedValueOnce(
        Object.assign(new Error('409: no'), { code: 'finalize_qa_not_ready', body: { gap } }),
      );
      api.getQaReadiness.mockResolvedValue(state());
    });
    const refuse = async () => {
      const view = await show();
      fireEvent.click(screen.getByLabelText(/^Required/));
      await screen.findByTestId('finalize-qa-refusal');
      return view;
    };

    it('says what is missing, and offers the accounts and setup it may need', async () => {
      await refuse();
      const box = screen.getByTestId('finalize-qa-refusal');
      expect(box).toHaveTextContent('failed at "Main screens show data"');
      expect(box).toHaveTextContent('Orders is empty: add orders to the seed.');
      expect(screen.queryByTestId('finalize-qa-error')).toBeNull();
      expect(screen.getByTestId('finalize-qa-accounts')).toBeInTheDocument();
      expect(screen.queryByLabelText('Fix rounds')).toBeNull();
    });

    it('turns the chosen mode on anyway when asked to', async () => {
      await refuse();
      fireEvent.click(screen.getByRole('button', { name: 'Turn on anyway' }));
      await waitFor(() => expect(screen.queryByTestId('finalize-qa-refusal')).toBeNull());
      expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
        finalizeQa: { mode: 'required', overrideReadiness: true },
      });
    });

    it('runs the check, follows it, and then turns QA on without an override', async () => {
      await refuse();
      vi.useFakeTimers();
      try {
        api.startQaReadiness.mockResolvedValue({});
        api.getQaReadiness.mockResolvedValue(state({ running }));
        await act(async () =>
          fireEvent.click(screen.getByRole('button', { name: 'Run readiness check' })),
        );
        expect(screen.getByText('Starting the app.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Cancel check' })).toBeInTheDocument();
        api.getQaReadiness.mockResolvedValue(state({ gap: null, canTurnOn: true }));
        await act(async () => vi.advanceTimersByTimeAsync(3_000));
      } finally {
        vi.useRealTimers();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Turn on QA' }));
      await waitFor(() =>
        expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
          finalizeQa: { mode: 'required' },
        }),
      );
    });
  });

  it('saves changed limits only, refuses invalid ones, and keeps edits over a mode change', async () => {
    const { update } = await show({ mode: 'advisory', maxCases: 12 });
    const save = screen.getByRole('button', { name: 'Save limits' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Time limit (minutes)'), { target: { value: '500' } });
    fireEvent.click(save);
    expect(screen.getByTestId('finalize-qa-error')).toHaveTextContent('from 1 to 180');
    expect(api.updateProject).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Time limit (minutes)'), { target: { value: '45' } });
    update({ mode: 'required', maxCases: 12 });
    fireEvent.click(save);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('p1', { finalizeQa: { timeoutMinutes: 45 } }),
    );
  });

  it('mentions merge queues only in required mode', async () => {
    const { update } = await show({ mode: 'advisory' });
    expect(screen.queryByText(/merge queue/)).toBeNull();
    update({ mode: 'required' });
    expect(screen.getByText(/merge queue/)).toBeInTheDocument();
  });

  it('says what QA will start when nothing is missing', async () => {
    await show({ mode: 'advisory' });
    expect(screen.getByTestId('finalize-qa-setup')).toHaveTextContent(
      'QA can run. It starts the app with the dev server set up in Previews. Checked on main.',
    );
  });

  it.each<[FinalizeQaGapCode, Array<[string, string]>]>([
    [
      'no_environment',
      [
        ['Set up a dev server in Previews', 'previews'],
        ['Add a preview stack in Deployments', 'deployments'],
      ],
    ],
    ['browser_tools_off', [['Turn on browser tools in Agents', 'agents']]],
    ['preview_config_unreadable', [['Open Deployments', 'deployments']]],
  ])('explains %s and links to the page that fixes it', async (code, fixes) => {
    api.getFinalizeQaSetup.mockResolvedValue(setup([code], { configError: 'port is required' }));
    await show({ mode: 'required' });
    const gap = screen.getByTestId(`finalize-qa-gap-${code}`);
    expect(gap).toHaveTextContent(FINALIZE_QA_SKIP_MESSAGES[code]);
    // A run that cannot read the config is not skipped: required mode holds its push.
    expect(screen.getByTestId('finalize-qa-setup')).toHaveTextContent(
      code === 'preview_config_unreadable' ? 'ends without a QA result' : 'Finalize skips it',
    );
    expect(screen.queryByText('port is required') !== null).toBe(
      code === 'preview_config_unreadable',
    );
    for (const [label, page] of fixes) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(onOpenPage).toHaveBeenLastCalledWith(page);
    }
    expect(screen.getByLabelText(/^Off/)).toBeEnabled();
  });

  it('adds a missing QA agent in place and checks again', async () => {
    api.getFinalizeQaSetup.mockResolvedValueOnce(setup(['no_qa_agent']));
    api.addQaAgent.mockResolvedValue({ agentId: 'p1-qa' });
    await show({ mode: 'advisory' });
    fireEvent.click(screen.getByRole('button', { name: 'Add QA agent' }));
    expect(await screen.findByText(/QA can run/)).toBeInTheDocument();
    expect(api.addQaAgent).toHaveBeenCalledWith('p1');
    expect(onAgentsChange).toHaveBeenCalled();
  });

  it('reports a failed check and can repeat it', async () => {
    api.getFinalizeQaSetup.mockRejectedValueOnce(new Error('offline'));
    await show({ mode: 'advisory' });
    expect(screen.getByRole('alert')).toHaveTextContent('offline');
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/QA can run/)).toBeInTheDocument();
  });

  it('creates and deletes the Finalize test accounts, ignoring deployed environments', async () => {
    const deployed = { id: 'e0', name: 'Staging', accounts: [{}, {}], purpose: 'deployed' };
    api.listQaEnvironments.mockResolvedValue({ environments: [deployed] });
    api.createQaEnvironment.mockImplementation(async (_p: string, input: any) => ({
      environment: {
        ...input,
        id: 'e1',
        accounts: input.accounts.map((a: object) => ({ ...a, id: 'a1', hasPassword: true })),
      },
    }));
    await show({ mode: 'advisory' });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.change(screen.getByLabelText('Account 1 label'), { target: { value: 'Admin' } });
    fireEvent.change(screen.getByLabelText('Account 1 password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('Test accounts (optional): 1 saved')).toBeInTheDocument();
    expect(api.createQaEnvironment).toHaveBeenCalledWith('p1', {
      purpose: 'finalize',
      name: 'Finalize QA',
      baseUrl: '',
      notes: '',
      accounts: [{ label: 'Admin', username: '', password: 'pw', notes: '' }],
    });

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    api.deleteQaEnvironment.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('button', { name: 'Add' })).toBeInTheDocument();
    expect(api.deleteQaEnvironment).toHaveBeenCalledWith('p1', 'e1');
  });
});
