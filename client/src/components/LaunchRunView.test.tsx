import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTONOMY_SPEND,
  AUTONOMY_STATE,
  LAUNCH_LIVE,
  PAUSED_STATE,
  PLAN_APPROVAL,
  launchAt,
} from '@shared/test/launchRun';

const api = vi.hoisted(() => ({
  getLaunchRun: vi.fn(),
  retryLaunchRun: vi.fn(),
  getApproval: vi.fn(),
  answerApproval: vi.fn(),
  getProjectAutonomy: vi.fn(),
  pauseProject: vi.fn(),
  resumeProject: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import LaunchRunView, { LAUNCH_RUN_WS_EVENT } from './LaunchRunView';

const PROJECT = { id: 'p1', autonomy: { enabled: true } };
const WAITS = { wait: 'plan_approval', approvalId: PLAN_APPROVAL.id } as const;
const onOpenLink = vi.fn();
const onOpenCosts = vi.fn();
const view = (project: { id: string; autonomy?: unknown } = PROJECT) =>
  render(
    <LaunchRunView
      project={project}
      revision={1}
      onOpenLink={onOpenLink}
      onOpenCosts={onOpenCosts}
      onOpenCapSettings={vi.fn()}
    />,
  );
const announce = (projectId = 'p1') =>
  act(async () => {
    window.dispatchEvent(
      new CustomEvent(LAUNCH_RUN_WS_EVENT, { detail: { type: 'launch_run_updated', projectId } }),
    );
  });

beforeEach(() => {
  vi.clearAllMocks();
  api.getLaunchRun.mockResolvedValue(launchAt('plan', { wait: 'planning' }));
  api.getApproval.mockResolvedValue(PLAN_APPROVAL);
  api.answerApproval.mockResolvedValue({ approval: PLAN_APPROVAL, ruleId: null });
  api.getProjectAutonomy.mockResolvedValue(AUTONOMY_STATE);
});

describe('LaunchRunView', () => {
  it('shows and loads nothing for a project created without the option', () => {
    const { container } = view({ id: 'plain' });
    expect(container).toBeEmptyDOMElement();
    expect(api.getLaunchRun).not.toHaveBeenCalled();
  });

  it('shows every step with its state, what is going on, and spend against the caps', async () => {
    api.getLaunchRun.mockResolvedValue(
      launchAt('build', { wait: 'epic_building', detail: '2 of 5 tickets are done.' }),
    );
    view();
    const build = await screen.findByTestId('launch-step-build');
    expect(build).toHaveTextContent('In progress');
    expect(build).toHaveTextContent('2 of 5 tickets are done.');
    expect(build).toHaveTextContent('Nobody has to do anything.');
    expect(screen.getByTestId('launch-step-plan')).toHaveTextContent('Done');
    expect(screen.getByTestId('launch-step-verify')).toHaveTextContent('Not started');
    expect(screen.getAllByRole('listitem')).toHaveLength(11);
    expect(screen.queryByTestId('launch-retry')).toBeNull();
    const spend = await screen.findByTestId('launch-spend');
    for (const line of AUTONOMY_SPEND) expect(spend).toHaveTextContent(line);
    expect(spend).not.toHaveTextContent('no cap');
  });

  it('follows the events of its own launch without a reload', async () => {
    view();
    expect(await screen.findByTestId('launch-step-plan')).toHaveTextContent('In progress');
    api.getLaunchRun.mockResolvedValue(launchAt('start_epic', { wait: 'other_epic_running' }));
    await announce('another-project');
    expect(screen.getByTestId('launch-step-plan')).toHaveTextContent('In progress');
    await announce();
    expect(screen.getByTestId('launch-step-plan')).toHaveTextContent('Done');
    expect(screen.getByTestId('launch-step-start_epic')).toHaveTextContent('In progress');
  });

  it('answers the approval of the plan, and says so until the launch goes on', async () => {
    api.getLaunchRun.mockResolvedValue(launchAt('approve_plan', WAITS));
    view();
    const card = await screen.findByTestId('launch-approval');
    expect(card).toHaveTextContent('start epic First version');
    api.getLaunchRun.mockResolvedValue(launchAt('approve_plan', { wait: 'plan_approval' }));
    await act(async () => void fireEvent.click(screen.getByTestId('launch-approval-allow_once')));
    expect(api.answerApproval).toHaveBeenCalledWith(PLAN_APPROVAL.id, 'allow_once');
    expect(screen.queryByTestId('launch-approval')).toBeNull();
    expect(screen.getByTestId('launch-answered')).toHaveTextContent('Allowed once.');
    api.getLaunchRun.mockResolvedValue(launchAt('first_phase', { wait: 'epic_building' }));
    await announce();
    expect(screen.queryByTestId('launch-answered')).toBeNull();
    expect(screen.getByTestId('launch-step-approve_plan')).toHaveTextContent('Done');
  });

  it('offers the approval of the first deploy the same way', async () => {
    api.getApproval.mockResolvedValue({ ...PLAN_APPROVAL, id: 'd', action: 'deploy' });
    api.getLaunchRun.mockResolvedValue(
      launchAt('deploy', { wait: 'deploy_approval', approvalId: 'd' }),
    );
    view();
    const deny = await screen.findByTestId('launch-approval-deny');
    await act(async () => void fireEvent.click(deny));
    expect(api.answerApproval).toHaveBeenCalledWith('d', 'deny');
  });

  it('names who has to answer when the request went to someone else', async () => {
    api.getApproval.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    api.getLaunchRun.mockResolvedValue(launchAt('approve_plan', WAITS));
    view();
    expect(await screen.findByText('Ada has to act.')).toBeInTheDocument();
    expect(screen.queryByTestId('launch-approval')).toBeNull();
  });

  it('shows why a step failed, and retries it', async () => {
    const question = 'Should people pay a deposit for a tool?';
    api.getLaunchRun.mockResolvedValue(launchAt('plan', { fail: 'plan_asked', detail: question }));
    view();
    const plan = await screen.findByTestId('launch-step-plan');
    expect(plan).toHaveTextContent('Failed');
    expect(plan).toHaveTextContent('asked a person something');
    expect(plan).toHaveTextContent(question);
    api.retryLaunchRun.mockImplementation(async () => {
      api.getLaunchRun.mockResolvedValue(launchAt('plan', { wait: 'planning' }));
    });
    await act(async () => void fireEvent.click(screen.getByTestId('launch-retry')));
    expect(api.retryLaunchRun).toHaveBeenCalledWith('p1');
    expect(plan).toHaveTextContent('In progress');
    expect(plan).not.toHaveTextContent(question);
    expect(screen.queryByTestId('launch-retry')).toBeNull();
  });

  it('has no Retry for someone who may not', async () => {
    api.getLaunchRun.mockResolvedValue(
      launchAt('plan', { fail: 'plan_asked' }, { canRetry: false }),
    );
    view();
    expect(await screen.findByText(/An Admin or Owner of this Hub can retry/)).toBeInTheDocument();
    expect(screen.queryByTestId('launch-retry')).toBeNull();
  });

  it('shows the address of the live app and opens the epic, the session and the deployment', async () => {
    api.getLaunchRun.mockResolvedValue(LAUNCH_LIVE);
    view();
    const live = await screen.findByRole('link', { name: /shop\.example-apps\.com/ });
    expect(live).toHaveAttribute('href', LAUNCH_LIVE.liveUrl);
    expect(screen.getByTestId('launch-state')).toHaveTextContent('Live');
    expect(screen.getByTestId('launch-step-approve_plan')).toHaveTextContent('Not needed');
    for (const [id, link] of [
      ['build-epic', { kind: 'epic', id: 'epic-1' }],
      ['plan-session', { kind: 'session', id: 'plan-session' }],
      ['deploy-deployment', { kind: 'deployment', id: 'deploy-1' }],
    ] as const) {
      fireEvent.click(screen.getByTestId(`launch-link-${id}`));
      expect(onOpenLink).toHaveBeenLastCalledWith(expect.objectContaining(link));
    }
  });

  it('pauses, and resumes a launch that is held', async () => {
    view();
    const pause = await screen.findByTestId('launch-autonomy-pause');
    api.getProjectAutonomy.mockResolvedValue(PAUSED_STATE);
    await act(async () => void fireEvent.click(pause));
    expect(api.pauseProject).toHaveBeenCalled();
    expect(screen.getByTestId('launch-autonomy-status')).toHaveTextContent('Paused by a person.');
    api.getProjectAutonomy.mockResolvedValue(AUTONOMY_STATE);
    await act(async () => void fireEvent.click(screen.getByTestId('launch-autonomy-resume')));
    expect(api.resumeProject).toHaveBeenCalledWith('p1');
    expect(screen.queryByTestId('launch-autonomy-status')).toBeNull();
  });

  it('says when it could not load, and tries again', async () => {
    api.getLaunchRun.mockRejectedValueOnce(new Error('down'));
    view();
    await screen.findByTestId('launch-load-failed');
    fireEvent.click(screen.getByText('Try again'));
    await screen.findByTestId('launch-step-plan');
  });
});
