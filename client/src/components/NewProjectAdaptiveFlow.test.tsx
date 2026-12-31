import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import NewProjectAdaptiveFlow, {
  inferWithGithub,
  inferWithToolchain,
} from './NewProjectAdaptiveFlow';
import {
  AUTONOMY_STATE,
  LAUNCH_DRAFT_CHOICE,
  LAUNCH_OPTIONS,
  deferredLaunchOptions,
  launchAt,
} from '@shared/test/launchRun';
import { api } from '../utils/api';
import { ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY, STEP_IDS } from '@shared/utils/adaptiveQuestionnaire';

describe('inferWithGithub', () => {
  it('is false for Agent Hub-hosted projects regardless of integrations', () => {
    // The hosting answer is the single source of truth — Hub-hosted
    // projects never create a GitHub repo (connect later in Settings).
    expect(inferWithGithub({ integrations: 'idk' })).toBe(false);
    expect(inferWithGithub({ integrations: ['github', 'aws'] })).toBe(false);
    expect(inferWithGithub({ integrations: ['github'], hostOnAgentHub: true })).toBe(false);
  });

  it('honors integrations when GitHub hosting was chosen explicitly', () => {
    expect(inferWithGithub({ hostOnAgentHub: false, integrations: 'idk' })).toBe(true);
    expect(inferWithGithub({ hostOnAgentHub: false, integrations: null })).toBe(true);
    expect(inferWithGithub({ hostOnAgentHub: false, integrations: ['github', 'aws'] })).toBe(true);
    expect(inferWithGithub({ hostOnAgentHub: false, integrations: ['aws', 'db'] })).toBe(false);
    expect(inferWithGithub({ hostOnAgentHub: false, integrations: [] })).toBe(false);
  });

  it('defaults to true for a missing payload (legacy caller safety)', () => {
    expect(inferWithGithub(null)).toBe(true);
  });
});

describe('inferWithToolchain', () => {
  it('is false for description-first / blank / idk stacks', () => {
    expect(inferWithToolchain(null)).toBe(false);
    expect(inferWithToolchain({})).toBe(false);
    expect(inferWithToolchain({ stack: 'idk' })).toBe(false);
    expect(inferWithToolchain({ stack: 'blank' })).toBe(false);
  });

  it('is true only for a known language starter id', () => {
    expect(inferWithToolchain({ stack: 'python-fastapi-uv' })).toBe(true);
    expect(inferWithToolchain({ stack: 'typescript-node-tsx' })).toBe(true);
    expect(inferWithToolchain({ stack: 'go-cobra' })).toBe(true);
    expect(inferWithToolchain({ stack: 'rust-axum' })).toBe(true);
  });
});

describe('NewProjectAdaptiveFlow', () => {
  let subscribeHandlers: any;
  let streamClose: any;
  let provision: any;
  let subscribe: any;

  beforeEach(() => {
    sessionStorage.removeItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY);
    subscribeHandlers = null;
    streamClose = vi.fn();
    provision = vi.fn().mockResolvedValue({ jobId: 'job-1', wsUrl: 'ws://x', projectId: 'proj-1' });
    subscribe = vi.fn().mockImplementation((wsUrl: any, handlers: any) => {
      subscribeHandlers = handlers;
      return { close: streamClose };
    });
  });

  afterEach(() => {
    sessionStorage.removeItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY);
    vi.restoreAllMocks();
  });

  async function runThroughQuestionnaire(opts: any = {}) {
    const onClose = vi.fn();
    const onProjectCreated = vi.fn();
    render(
      <NewProjectAdaptiveFlow
        onClose={onClose}
        onProjectCreated={onProjectCreated}
        provision={provision}
        subscribe={subscribe}
        {...(opts.extraProps || {})}
      />,
    );
    if (opts.atLaunchStep) await act(async () => {});
    // step 0 — project-type picker. Choose the code path so we drop into
    // the existing adaptive questionnaire.
    fireEvent.click(screen.getByTestId('ptp-code' as any) as any);
    // step 1 — description
    fireEvent.change(screen.getByTestId('aq-description-input' as any), {
      target: { value: 'a cool thing' },
    });
    fireEvent.click(screen.getByTestId('aq-continue' as any) as any);
    // step 2 — hosting
    if (opts.withGithub === true) {
      fireEvent.click(screen.getByTestId('aq-hosting-github' as any) as any);
    } else {
      fireEvent.click(screen.getByTestId('aq-hosting-agenthub' as any) as any);
    }
    fireEvent.click(screen.getByTestId('aq-continue' as any) as any);
    // step 3 — identity
    fireEvent.change(screen.getByTestId('aq-name-input' as any), { target: { value: 'my-proj' } });
    fireEvent.click(screen.getByTestId('aq-visibility-private' as any) as any);
    fireEvent.click(screen.getByTestId('aq-continue' as any) as any);
    // a Hub that can host apps asks how it should be built
    if (opts.atLaunchStep) {
      opts.atLaunchStep();
      fireEvent.click(screen.getByTestId('aq-continue' as any) as any);
    }
    if (opts.stopAtReview) return { onClose, onProjectCreated };
    // step 4 — review → submit
    await act(async () => {
      fireEvent.click(screen.getByTestId('aq-submit' as any) as any);
    });
    return { onClose, onProjectCreated };
  }

  it('transitions from questionnaire to provisioning view on submit', async () => {
    await runThroughQuestionnaire();
    expect(screen.getByTestId('new-project-adaptive-flow')).toBeInTheDocument();
    expect(screen.getByTestId('provisioning-status')).toBeInTheDocument();
    expect(provision!).toHaveBeenCalledTimes(1);
    expect(subscribe!).toHaveBeenCalledWith('ws://x', expect.any(Object));
  });

  it('feeds server events into the ProvisioningStatus reducer', async () => {
    await runThroughQuestionnaire();
    act(() => {
      subscribeHandlers.onEvent({
        type: 'phase',
        phase: 'validate',
        status: 'ok',
        at: '2026-04-23T00:00:01Z',
      });
    });
    expect(screen.getByTestId('ps-phase-validate')).toHaveAttribute('data-status', 'ok');
  });

  it('renders success state when a done event with repoUrl arrives', async () => {
    const { onProjectCreated } = await runThroughQuestionnaire();
    act(() => {
      subscribeHandlers.onEvent({
        type: 'done',
        repoUrl: 'https://github.com/acme/my-proj',
      });
    });
    expect(screen.getByTestId('ps-overall')).toHaveTextContent(/Project ready/);
    fireEvent.click(screen.getByTestId('ps-repo-link' as any) as any);
    expect(onProjectCreated!).toHaveBeenCalledWith({
      repoUrl: 'https://github.com/acme/my-proj',
      projectId: 'proj-1',
    });
  });

  it('surfaces provision() rejection as a failure-card synthesized event', async () => {
    (provision as any).mockRejectedValueOnce(new Error('401 unauthorized'));
    await runThroughQuestionnaire();
    expect(screen.getByTestId('ps-failure')).toBeInTheDocument();
    expect(screen.getByTestId('ps-failure')).toHaveTextContent(/401 unauthorized/);
  });

  function fireInitialBuild(detail: any = {}) {
    act(() => {
      window.dispatchEvent(
        new CustomEvent('initial-build-ws', {
          detail: {
            type: 'initial_build_started',
            projectId: 'proj-1',
            sessionId: 'sess-build-1',
            agentId: 'proj-1-dev',
            ...detail,
          },
        }),
      );
    });
  }

  it('auto-opens the first build session instead of a landing picker', async () => {
    const { onClose, onProjectCreated } = await runThroughQuestionnaire();
    act(() => {
      subscribeHandlers.onEvent({
        type: 'done',
        repoUrl: 'https://github.com/acme/my-proj',
      });
    });
    expect(screen.getByTestId('ps-opening-build')).toBeInTheDocument();
    expect(screen.queryByTestId('ps-success-close')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-landing')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pl-next-kanban')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pl-next-skills')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pl-next-open')).not.toBeInTheDocument();

    fireInitialBuild();
    expect(onProjectCreated!).toHaveBeenCalledWith({
      action: 'session',
      projectId: 'proj-1',
      sessionId: 'sess-build-1',
      agentId: 'proj-1-dev',
    });
    expect(streamClose!).toHaveBeenCalled();
    expect(onClose!).not.toHaveBeenCalled();
  });

  it('ignores first-build events for a different project', async () => {
    const { onProjectCreated } = await runThroughQuestionnaire();
    fireInitialBuild({ projectId: 'someone-else', sessionId: 'sess-other' });
    expect(onProjectCreated!).not.toHaveBeenCalled();
  });

  it('reveals a manual "Open project" escape if the first-build handoff never arrives', async () => {
    const { onClose, onProjectCreated } = await runThroughQuestionnaire({
      extraProps: { buildHandoffTimeoutMs: 20 },
    });
    act(() => {
      subscribeHandlers.onEvent({
        type: 'done',
        repoUrl: 'https://github.com/acme/my-proj',
      });
    });
    // Initially the flow waits for the broadcast — no escape yet.
    expect(screen.getByTestId('ps-opening-build')).toBeInTheDocument();
    expect(screen.queryByTestId('ps-open-project')).not.toBeInTheDocument();

    // The broadcast never arrives (creation failed / WS reconnect dropped it);
    // after the timeout the escape appears.
    const openBtn = await screen.findByTestId('ps-open-project');
    expect(screen.queryByTestId('ps-opening-build')).not.toBeInTheDocument();

    fireEvent.click(openBtn);
    expect(onProjectCreated!).toHaveBeenCalledWith({ action: 'task', projectId: 'proj-1' });
    expect(streamClose!).toHaveBeenCalled();
    expect(onClose!).not.toHaveBeenCalled();
  });

  it('does not reveal the escape when the handoff arrives before the timeout', async () => {
    const { onProjectCreated } = await runThroughQuestionnaire({
      extraProps: { buildHandoffTimeoutMs: 10000 },
    });
    act(() => {
      subscribeHandlers.onEvent({
        type: 'done',
        repoUrl: 'https://github.com/acme/my-proj',
      });
    });
    fireInitialBuild();
    expect(onProjectCreated!).toHaveBeenCalledWith({
      action: 'session',
      projectId: 'proj-1',
      sessionId: 'sess-build-1',
      agentId: 'proj-1-dev',
    });
    expect(screen.queryByTestId('ps-open-project')).not.toBeInTheDocument();
  });

  it('reveals the escape on a partial done when the handoff never arrives', async () => {
    const { onProjectCreated } = await runThroughQuestionnaire({
      withGithub: true,
      extraProps: { buildHandoffTimeoutMs: 20 },
    });
    act(() => {
      // Partial: local scaffold ready, GitHub step failed — the server still
      // dispatches the first build, so the client also waits for the handoff.
      subscribeHandlers.onEvent({
        type: 'done',
        partial: true,
        error: { code: 5, message: 'gh push failed' },
      });
    });
    expect(screen.getByTestId('ps-partial')).toBeInTheDocument();
    const openBtn = await screen.findByTestId('ps-open-project');
    fireEvent.click(openBtn);
    expect(onProjectCreated!).toHaveBeenCalledWith({ action: 'task', projectId: 'proj-1' });
  });

  // Regression: the readiness/roster step used to sit between provisioning
  // and the next view, blocking the user behind a 404 audit card and a
  // duplicate agent-roster picker. Provisioning already seeds the lead dev
  // and reviewer agents, so nothing may render that step again.
  it('never renders a readiness/roster step after provisioning', async () => {
    await runThroughQuestionnaire();
    act(() => {
      subscribeHandlers.onEvent({
        type: 'done',
        repoUrl: 'https://github.com/acme/my-proj',
      });
    });
    fireInitialBuild();
    expect(screen.queryByTestId('post-scaffold-audit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('psa-confirm')).not.toBeInTheDocument();
    expect(screen.queryByTestId('psa-skip')).not.toBeInTheDocument();
    expect(screen.queryByText(/Readiness & roster/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('pl-roster')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pl-audit-unavailable')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pl-summary-band')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-landing')).not.toBeInTheDocument();
  });

  it('still routes the close button to onClose when provisioning failed', async () => {
    const { onClose } = await runThroughQuestionnaire();
    act(() => {
      subscribeHandlers.onEvent({
        type: 'done',
        error: { code: 5, message: 'gh push failed' },
      });
    });
    fireEvent.click(screen.getByTestId('ps-failure-close' as any) as any);
    expect(streamClose!).toHaveBeenCalled();
    expect(onClose!).toHaveBeenCalledTimes(1);
  });

  it('passes withGithub=false when the user picks Agent Hub hosting', async () => {
    await runThroughQuestionnaire({ withGithub: false });
    expect(screen.queryByTestId('ps-phase-gh-create')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ps-phase-gh-push')).not.toBeInTheDocument();
  });

  it('does not list Wire tests / Wire lint for the description-first scaffold', async () => {
    await runThroughQuestionnaire();
    expect(screen.queryByTestId('ps-phase-wire-tests')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ps-phase-wire-lint')).not.toBeInTheDocument();
    expect(screen.queryByText('Wire tests')).not.toBeInTheDocument();
    expect(screen.queryByText('Wire lint')).not.toBeInTheDocument();
  });

  describe('launch it for me', () => {
    const press = (id: string) => fireEvent.click(screen.getByTestId(id));
    const offer = { loadLaunchOptions: async () => LAUNCH_OPTIONS };
    const next = () => screen.getByTestId('aq-continue');
    const onlyNow = () =>
      expect(screen.getByTestId('launch-only-now')).toHaveTextContent('cannot be made later');

    it('is not offered on a Hub that cannot host apps', async () => {
      await runThroughQuestionnaire({
        extraProps: { loadLaunchOptions: async () => ({ ...LAUNCH_OPTIONS, available: false }) },
      });
      expect(screen.queryByTestId('launch-choice')).toBeNull();
      expect(provision.mock.calls[0][0]).not.toHaveProperty('autonomy');
    });

    it('cannot go on without a model spend cap, and says that one is needed', async () => {
      await runThroughQuestionnaire({
        extraProps: offer,
        stopAtReview: true,
        atLaunchStep: () => {
          onlyNow();
          expect(next()).toBeDisabled();
          press('launch-mode-launch');
          onlyNow();
          for (const level of ['supervised', 'self_running']) {
            press(`launch-level-${level}`);
            expect(next()).toBeDisabled();
          }
          expect(screen.getByTestId('launch-caps-problem')).toHaveTextContent(/spend cap/);
          expect(screen.getByTestId('launch-asks')).toHaveTextContent('Production deploy');
          press('launch-size-large');
          fireEvent.change(screen.getByTestId('launch-cap-daily'), { target: { value: '20' } });
          expect(screen.queryByTestId('launch-caps-problem')).toBeNull();
          expect(next()).toBeEnabled();
        },
      });
      expect(screen.getByTestId('aq-review-built-by')).toHaveTextContent('Agents, Self-running');
      await act(async () => press('aq-submit'));
      expect(provision).toHaveBeenCalledWith(
        expect.objectContaining({
          autonomy: { level: 'self_running', modelSpend: { dailyUsd: 20, monthlyUsd: null } },
          appSize: 'large',
        }),
      );
    });

    it('shows the launch on the Project ready screen, and leads into the project', async () => {
      vi.spyOn(api, 'getLaunchRun').mockResolvedValue(
        launchAt('plan', { wait: 'creating_repository' }),
      );
      vi.spyOn(api, 'getProjectAutonomy').mockResolvedValue(AUTONOMY_STATE);
      const { onProjectCreated } = await runThroughQuestionnaire({
        extraProps: { ...offer, buildHandoffTimeoutMs: 5 },
        atLaunchStep: () => {
          press('launch-mode-launch');
          fireEvent.change(screen.getByTestId('launch-cap-monthly'), { target: { value: '99' } });
        },
      });
      await act(async () => subscribeHandlers.onEvent({ type: 'done' }));
      expect(screen.getByTestId('project-landing')).toHaveTextContent('Project ready');
      expect(await screen.findByTestId('launch-step-plan')).toHaveTextContent('In progress');
      expect(screen.queryByTestId('pl-next-steps')).toBeNull();
      expect(screen.queryByTestId('pl-repo-none')).toBeNull();
      expect(screen.queryByTestId('ps-opening-build')).toBeNull();
      press('launch-link-plan-session');
      expect(onProjectCreated).toHaveBeenLastCalledWith({
        ...{ projectId: 'proj-1', action: 'launch-link' },
        link: expect.objectContaining({ kind: 'session', id: 'plan-session' }),
      });
      press('pl-close');
      expect(onProjectCreated).toHaveBeenLastCalledWith({ projectId: 'proj-1', action: 'launch' });
    });

    it('shows what the server says when it refuses', async () => {
      provision.mockRejectedValueOnce(new Error('Launching a project needs a cap.'));
      await runThroughQuestionnaire({
        extraProps: offer,
        atLaunchStep: () => {
          press('launch-mode-launch');
          fireEvent.change(screen.getByTestId('launch-cap-daily'), { target: { value: '5' } });
        },
      });
      expect(screen.getByTestId('ps-failure')).toHaveTextContent('needs a cap');
    });

    it('changes nothing for a project a person builds', async () => {
      const { onProjectCreated } = await runThroughQuestionnaire({
        extraProps: offer,
        stopAtReview: true,
        atLaunchStep: () => press('launch-mode-build'),
      });
      expect(screen.getAllByTestId(/^aq-review-/)).toHaveLength(4);
      await act(async () => press('aq-submit'));
      const sent = provision.mock.calls[0][0];
      expect(sent).not.toHaveProperty('autonomy');
      expect(sent).not.toHaveProperty('appSize');
      act(() => subscribeHandlers.onEvent({ type: 'done' }));
      expect(screen.getByTestId('ps-overall')).toHaveTextContent('Project ready');
      expect(screen.queryByTestId('project-landing')).toBeNull();
      fireInitialBuild();
      expect(onProjectCreated).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'session', sessionId: 'sess-build-1' }),
      );
    });

    describe('from a restored draft', () => {
      const reopen = (step: string, launch: object = LAUNCH_DRAFT_CHOICE) => {
        sessionStorage.setItem(
          ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY,
          JSON.stringify({
            ...{ v: 2, step: STEP_IDS.indexOf(step), description: 'a shop', hosting: 'agenthub' },
            ...{ name: 'shop', visibility: 'private', launch, launchOffered: true },
          }),
        );
        const { calls, load } = deferredLaunchOptions();
        const onClose = vi.fn();
        render(
          <NewProjectAdaptiveFlow
            {...{ provision, subscribe, onClose }}
            loadLaunchOptions={load}
            initialView="questionnaire"
          />,
        );
        return {
          calls,
          answer: (over = {}) =>
            act(async () => calls.at(-1)!.resolve({ ...LAUNCH_OPTIONS, ...over })),
          fail: () => act(async () => calls.at(-1)!.reject(new Error('502'))),
        };
      };
      const launched = expect.objectContaining({
        ...{ buildMode: 'launch', appSize: 'large' },
        autonomy: { level: 'self_running', modelSpend: { dailyUsd: 7, monthlyUsd: null } },
      });
      const notice = () => screen.getByTestId('launch-notice');

      it('waits at the review for the offer, asks once more, then launches', async () => {
        const { calls, answer } = reopen('review');
        expect(screen.getByTestId('aq-submit')).toBeDisabled();
        expect(notice()).toHaveTextContent(/Checking/);
        expect(screen.getByTestId('aq-review-built-by')).toHaveTextContent('Self-running');
        press('aq-submit');
        await answer();
        expect(screen.queryByTestId('launch-notice')).toBeNull();
        press('aq-submit');
        press('aq-submit');
        expect(calls).toHaveLength(2);
        expect(provision).not.toHaveBeenCalled();
        await answer();
        expect(provision).toHaveBeenCalledTimes(1);
        expect(provision).toHaveBeenCalledWith(launched);
      });

      it('waits at the launch step for the offer, with the choices kept', async () => {
        const { answer } = reopen('launch');
        expect(screen.queryByTestId('aq-submit')).toBeNull();
        expect(next()).toBeDisabled();
        expect(screen.getByTestId('launch-mode-launch')).toBeChecked();
        await answer();
        expect(screen.getByTestId('launch-size-large')).toBeChecked();
        expect(screen.getByTestId('launch-cap-daily')).toHaveValue('7');
        expect(next()).toBeEnabled();
      });

      it('says that the lookup failed and asks again', async () => {
        const { fail, answer } = reopen('review');
        await fail();
        expect(notice()).toHaveTextContent(/Could not find out/);
        expect(screen.getByTestId('aq-submit')).toBeDisabled();
        press('launch-notice-retry');
        await answer();
        expect(screen.getByTestId('aq-submit')).toBeEnabled();
      });

      it('asks what to do when launching is gone, and does not decide it', async () => {
        const { answer } = reopen('review');
        await answer({ available: false, reason: 'Hosting is off.' });
        expect(notice()).toHaveTextContent(/Hosting is off\. .*cannot be launched later/);
        expect(screen.getByTestId('aq-submit')).toBeDisabled();
        press('launch-notice-build');
        expect(screen.queryByTestId('launch-notice')).toBeNull();
        await act(async () => press('aq-submit'));
        expect(provision.mock.calls[0][0]).not.toHaveProperty('autonomy');
      });

      it('can be cancelled then, with the draft kept', async () => {
        const { answer } = reopen('launch');
        await answer({ available: false });
        press('launch-notice-cancel');
        expect(screen.getByTestId('project-type-picker')).toBeInTheDocument();
        const kept = JSON.parse(sessionStorage.getItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY)!);
        expect(kept.launch.mode).toBe('launch');
      });

      it('creates nothing when the offer changed before Create, or the person went back', async () => {
        const { answer } = reopen('review');
        await answer();
        press('aq-submit');
        await answer({ sizes: LAUNCH_OPTIONS.sizes.slice(0, 1) });
        expect(screen.getByTestId('launch-size-problem')).toBeInTheDocument();
        press('launch-size-small');
        press('aq-continue');
        press('aq-submit');
        press('aq-back');
        await answer();
        expect(provision).not.toHaveBeenCalled();
      });

      it('does not make a person who builds it wait', async () => {
        const { calls } = reopen('review', { ...LAUNCH_DRAFT_CHOICE, mode: 'build' });
        expect(screen.queryByTestId('launch-notice')).toBeNull();
        expect(screen.getAllByTestId(/^aq-review-/)).toHaveLength(4);
        await act(async () => press('aq-submit'));
        expect(calls).toHaveLength(1);
        expect(provision).toHaveBeenCalledTimes(1);
        expect(provision.mock.calls[0][0]).not.toHaveProperty('autonomy');
        expect(provision.mock.calls[0][0]).not.toHaveProperty('buildMode');
      });
    });
  });

  it('retry re-invokes provision and wipes previous events', async () => {
    (provision as any).mockRejectedValueOnce(new Error('502'));
    await runThroughQuestionnaire();
    expect(screen.getByTestId('ps-failure')).toBeInTheDocument();
    (provision as any).mockResolvedValueOnce({ jobId: 'job-2', wsUrl: 'ws://y' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('ps-retry' as any) as any);
    });
    expect(provision!).toHaveBeenCalledTimes(2);
    expect(subscribe!).toHaveBeenCalledWith('ws://y', expect.any(Object));
  });
});

describe('NewProjectAdaptiveFlow — project-type picker (step 0)', () => {
  beforeEach(() => {
    sessionStorage.removeItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY);
  });
  afterEach(() => {
    sessionStorage.removeItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY);
    vi.restoreAllMocks();
  });

  it('renders the type picker as the initial view', () => {
    render(<NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={vi.fn()} />);
    expect(screen.getByTestId('project-type-picker')).toBeInTheDocument();
    expect(screen.getByTestId('ptp-code')).toBeInTheDocument();
    expect(screen.getByTestId('ptp-import')).toBeInTheDocument();
    expect(screen.getByTestId('ptp-workflow')).toBeInTheDocument();
    // Neither downstream view is mounted yet.
    expect(screen.queryByTestId('adaptive-questionnaire')).not.toBeInTheDocument();
    expect(screen.queryByTestId('workflow-project-form')).not.toBeInTheDocument();
  });

  it('offers Open Folder only when the host passes onOpenFolder', () => {
    const { unmount } = render(
      <NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={vi.fn()} />,
    );
    expect(screen.queryByTestId('ptp-open-folder')).not.toBeInTheDocument();
    unmount();
    const onOpenFolder = vi.fn();
    render(
      <NewProjectAdaptiveFlow
        onClose={vi.fn()}
        onProjectCreated={vi.fn()}
        onOpenFolder={onOpenFolder}
      />,
    );
    fireEvent.click(screen.getByTestId('ptp-open-folder'));
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it('signals import via onProjectCreated when the user picks import', () => {
    const onProjectCreated = vi.fn();
    render(<NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={onProjectCreated} />);
    fireEvent.click(screen.getByTestId('ptp-import' as any) as any);
    expect(onProjectCreated!).toHaveBeenCalledWith({ action: 'import' });
    expect(screen.queryByTestId('adaptive-questionnaire')).not.toBeInTheDocument();
    expect(screen.queryByTestId('workflow-project-form')).not.toBeInTheDocument();
  });

  it('routes to the adaptive questionnaire when the user picks "code"', () => {
    render(<NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ptp-code' as any) as any);
    expect(screen.getByTestId('adaptive-questionnaire')).toBeInTheDocument();
    expect(screen.getByTestId('aq-description-input')).toBeInTheDocument();
  });

  it('routes to the workflow form when the user picks "workflow"', () => {
    render(<NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    expect(screen.getByTestId('workflow-project-form')).toBeInTheDocument();
    expect(screen.getByTestId('wpf-name-input')).toBeInTheDocument();
  });

  it('hitting Back from step 1 of the questionnaire returns to the type picker', () => {
    render(<NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ptp-code' as any) as any);
    expect(screen.getByTestId('adaptive-questionnaire')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('aq-back' as any) as any);
    expect(screen.getByTestId('project-type-picker')).toBeInTheDocument();
  });

  it('clicking Close on the type picker fires onClose', () => {
    const onClose = vi.fn();
    render(<NewProjectAdaptiveFlow onClose={onClose} onProjectCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ptp-close' as any) as any);
    expect(onClose!).toHaveBeenCalledTimes(1);
  });
});

describe('NewProjectAdaptiveFlow — workflow (non-code) submit path', () => {
  beforeEach(() => {
    sessionStorage.removeItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY);
  });
  afterEach(() => {
    sessionStorage.removeItem(ADAPTIVE_QUESTIONNAIRE_DRAFT_KEY);
    vi.restoreAllMocks();
  });

  it('disables the submit button until a name is entered', () => {
    const createWorkflowProject = vi.fn();
    render(
      <NewProjectAdaptiveFlow
        onClose={vi.fn()}
        onProjectCreated={vi.fn()}
        createWorkflowProject={createWorkflowProject}
      />,
    );
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    expect(screen.getByTestId('wpf-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('wpf-name-input' as any), {
      target: { value: 'Q3 Research' },
    });
    expect(screen.getByTestId('wpf-submit')).not.toBeDisabled();
  });

  it('shows a live slug preview derived from the project name', () => {
    render(<NewProjectAdaptiveFlow onClose={vi.fn()} onProjectCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    fireEvent.change(screen.getByTestId('wpf-name-input' as any), {
      target: { value: 'My Research Project!!' },
    });
    expect(screen.getByTestId('wpf-slug-preview')).toHaveTextContent('my-research-project');
  });

  it('submits with mode:"workflow" and routes the host to the kanban view', async () => {
    const createWorkflowProject = vi
      .fn()
      .mockResolvedValue({ id: 'q3-research', mode: 'workflow' });
    const onProjectCreated = vi.fn();
    render(
      <NewProjectAdaptiveFlow
        onClose={vi.fn()}
        onProjectCreated={onProjectCreated}
        createWorkflowProject={createWorkflowProject}
      />,
    );
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    fireEvent.change(screen.getByTestId('wpf-name-input' as any), {
      target: { value: 'Q3 Research' },
    });
    fireEvent.change(screen.getByTestId('wpf-description-input' as any), {
      target: { value: 'Quarterly findings' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('wpf-submit' as any) as any);
    });
    expect(createWorkflowProject!).toHaveBeenCalledWith({
      name: 'Q3 Research',
      description: 'Quarterly findings',
      color: expect.any(String),
      icon: 'Folder',
      visibility: 'shared',
    });
    await waitFor(() =>
      expect(onProjectCreated!).toHaveBeenCalledWith({
        projectId: 'q3-research',
        action: 'task',
        mode: 'workflow',
      }),
    );
  });

  it('surfaces server-side errors inline without unmounting the form', async () => {
    const err = Object.assign(new Error('409: Project id already exists'), { status: 409 });
    const createWorkflowProject = vi.fn().mockRejectedValue(err);
    const onProjectCreated = vi.fn();
    render(
      <NewProjectAdaptiveFlow
        onClose={vi.fn()}
        onProjectCreated={onProjectCreated}
        createWorkflowProject={createWorkflowProject}
      />,
    );
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    fireEvent.change(screen.getByTestId('wpf-name-input' as any), {
      target: { value: 'Existing' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('wpf-submit' as any) as any);
    });
    await waitFor(() => {
      expect(screen.getByTestId('wpf-error')).toHaveTextContent(/Project id already exists/);
    });
    expect(screen.getByTestId('workflow-project-form')).toBeInTheDocument();
    expect(onProjectCreated!).not.toHaveBeenCalled();
    // Submit button is re-enabled so the user can rename and retry.
    expect(screen.getByTestId('wpf-submit')).not.toBeDisabled();
  });

  it('forwards visibility=private when the user picks the Private option', async () => {
    const createWorkflowProject = vi
      .fn()
      .mockResolvedValue({ id: 'secret-plans', mode: 'workflow' });
    render(
      <NewProjectAdaptiveFlow
        onClose={vi.fn()}
        onProjectCreated={vi.fn()}
        createWorkflowProject={createWorkflowProject}
      />,
    );
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    fireEvent.change(screen.getByTestId('wpf-name-input' as any), {
      target: { value: 'Secret Plans' },
    });
    fireEvent.click(screen.getByTestId('wpf-visibility-private' as any) as any);
    await act(async () => {
      fireEvent.click(screen.getByTestId('wpf-submit' as any) as any);
    });
    expect(createWorkflowProject!).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Secret Plans', visibility: 'private' }),
    );
  });

  it('Back button returns to the type picker without invoking onClose', () => {
    const onClose = vi.fn();
    render(<NewProjectAdaptiveFlow onClose={onClose} onProjectCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ptp-workflow' as any) as any);
    fireEvent.click(screen.getByTestId('wpf-back' as any) as any);
    expect(screen.getByTestId('project-type-picker')).toBeInTheDocument();
    expect(onClose!).not.toHaveBeenCalled();
  });
});
