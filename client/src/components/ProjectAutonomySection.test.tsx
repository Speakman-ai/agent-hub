import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getProjectAutonomy: vi.fn(),
  getProjectAlwaysAsk: vi.fn(),
  updateProject: vi.fn(),
  pauseProject: vi.fn(),
  resumeProject: vi.fn(),
  takeOverProject: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import ProjectAutonomySection from './ProjectAutonomySection';

const project = { id: 'p1', autonomy: { enabled: true } };
let server: any;
let kinds: any[];

const limit = (window: string, capUsd: number | null, over = {}) => ({
  ...{ limit: 'model_spend', window, capUsd, spentUsd: 1, estimatedUsd: 0, estimatedRuns: 0 },
  ...{ reached: false, windowStart: '', resetsAt: '2026-12-31T00:00:00.000Z' },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  server = {
    projectId: 'p1',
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
  kinds = [
    { kind: 'purchase', label: 'Purchase', description: 'Buying.', asks: true },
    { kind: 'price_change', label: 'Price change', description: 'A later kind.', asks: true },
  ];
  api.getProjectAutonomy.mockImplementation(async () => structuredClone(server));
  api.getProjectAlwaysAsk.mockImplementation(async () => ({ alwaysAsk: structuredClone(kinds) }));
  api.updateProject.mockImplementation(async (_id: string, { autonomy }: any) => {
    Object.assign(server.autonomy, autonomy);
  });
  api.pauseProject.mockResolvedValue({});
});

const shown = async () => {
  const view = render(<ProjectAutonomySection project={project} revision={1} />);
  await screen.findByTestId('project-autonomy-section');
  return view;
};
const byId = (id: string) => screen.getByTestId(id);
const settled = () => waitFor(() => expect(byId('autonomy-enabled')).toBeEnabled());

describe('ProjectAutonomySection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProjectAutonomySection project={{ id: 'plain' }} revision={1} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProjectAutonomy).not.toHaveBeenCalled();
    expect(api.getProjectAlwaysAsk).not.toHaveBeenCalled();
  });

  it('shows the owner, the spend and every kind the server lists', async () => {
    await shown();
    expect(byId('autonomy-owner')).toHaveTextContent('ana@example.com');
    expect(byId('autonomy-spend-day')).toHaveTextContent('Today: $1.00 of $5.00 used');
    expect(byId('autonomy-spend-month')).toHaveTextContent('no cap');
    expect(byId('autonomy-ask-price_change')).toBeChecked();
  });

  it('disables every control for someone who may not change it', async () => {
    server.canChange = false;
    await shown();
    expect(byId('autonomy-read-only')).toBeInTheDocument();
    for (const role of ['button', 'switch', 'radio', 'textbox']) {
      for (const control of screen.getAllByRole(role)) expect(control).toBeDisabled();
    }
  });

  it('says work is held because of the owner, and takes over', async () => {
    Object.assign(server, {
      ...{ ownerName: null, ownerProblem: 'autonomy_owner_missing', canTakeOver: true },
      stop: { reason: 'autonomy_owner_missing', detail: null },
    });
    api.takeOverProject.mockImplementation(async () => {
      Object.assign(server, { ownerName: 'me@example.com', ownerProblem: null });
      Object.assign(server, { canTakeOver: false, stop: null });
    });
    await shown();
    expect(byId('autonomy-status')).toHaveTextContent('the account it ran as was removed');
    fireEvent.click(byId('autonomy-take-over'));
    await waitFor(() => expect(byId('autonomy-owner')).toHaveTextContent('me@example.com'));
    expect(api.takeOverProject).toHaveBeenCalledWith('p1');
    expect(screen.queryByTestId('autonomy-take-over')).toBeNull();
    expect(screen.queryByTestId('autonomy-status')).toBeNull();
    await settled();
  });

  it('offers to replace an owner who is fine, with what changes, and only to who may', async () => {
    server.canTakeOver = true;
    const { unmount } = await shown();
    expect(byId('autonomy-take-over')).toBeEnabled();
    expect(byId('project-autonomy-section')).toHaveTextContent('approvals and reports go to you');
    expect(screen.queryByTestId('autonomy-status')).toBeNull();
    unmount();

    Object.assign(server, { canChange: false, canTakeOver: false });
    server.ownerProblem = 'autonomy_owner_no_access';
    server.stop = { reason: 'autonomy_owner_no_access', detail: null };
    await shown();
    expect(byId('autonomy-status')).toHaveTextContent(
      'it runs as ana@example.com, who can no longer open this project. An Admin or Owner',
    );
    expect(screen.queryByTestId('autonomy-take-over')).toBeNull();
  });

  it('saves the monthly total cap apart from the model caps', async () => {
    server.limits.push(limit('month', null, { limit: 'total_spend', spentUsd: 9 }));
    await shown();
    expect(byId('autonomy-spend-total')).toHaveTextContent(
      'This month, model, hosting and database: $9.00 used, no cap',
    );
    const type = (value: string) =>
      fireEvent.change(byId('autonomy-cap-total'), { target: { value } });
    type('none');
    expect(byId('autonomy-total-save')).toBeDisabled();
    expect(byId('autonomy-total-error')).toBeInTheDocument();
    type('80');
    fireEvent.click(byId('autonomy-total-save'));
    await settled();
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { totalSpend: { monthlyUsd: 80 } },
    });
  });

  it('switches to Self-running only from the review, with a cap set', async () => {
    server.autonomy.modelSpend = { dailyUsd: null, monthlyUsd: null };
    server.limits = [limit('day', null), limit('month', null)];
    await shown();
    fireEvent.click(byId('autonomy-level-self_running'));
    expect(byId('autonomy-review')).toHaveTextContent('Price change');
    expect(byId('autonomy-cap-needed')).toBeInTheDocument();
    expect(byId('autonomy-review-confirm')).toBeDisabled();
    expect(api.updateProject).not.toHaveBeenCalled();

    fireEvent.change(byId('autonomy-cap-monthly'), { target: { value: '60' } });
    fireEvent.click(byId('autonomy-caps-save'));
    await waitFor(() => expect(byId('autonomy-review-confirm')).toBeEnabled());
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { modelSpend: { dailyUsd: null, monthlyUsd: 60 } },
    });
    fireEvent.click(byId('autonomy-review-confirm'));
    await waitFor(() => expect(screen.queryByTestId('autonomy-review')).toBeNull());
    expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
      autonomy: { level: 'self_running' },
    });
    await settled();
  });

  it('saves the whole list when one kind is switched off', async () => {
    await shown();
    fireEvent.click(byId('autonomy-ask-purchase'));
    await settled();
    expect(api.updateProject).toHaveBeenCalledWith('p1', {
      autonomy: { alwaysAsk: ['price_change'] },
    });
  });

  it('shows a refused change as not saved', async () => {
    api.updateProject.mockRejectedValue(new Error('must be made by a person signed in'));
    await shown();
    fireEvent.click(byId('autonomy-ask-purchase'));
    expect(await screen.findByTestId('autonomy-problem')).toHaveTextContent(
      'Not saved: must be made by a person signed in',
    );
    await settled();
    expect(byId('autonomy-ask-purchase')).toBeChecked();
  });

  it('pauses with a reason, and offers no Resume at a cap', async () => {
    await shown();
    fireEvent.change(byId('autonomy-pause-reason'), { target: { value: 'On holiday' } });
    fireEvent.click(byId('autonomy-pause'));
    await settled();
    expect(api.pauseProject).toHaveBeenCalledWith('p1', 'On holiday');

    server.stop = { reason: 'model_spend_cap', detail: null };
    server.limits = [limit('day', 5, { spentUsd: 5, reached: true }), limit('month', null)];
    fireEvent.click(byId('autonomy-pause'));
    expect(await screen.findByTestId('autonomy-status')).toHaveTextContent(
      'daily model spend cap: $5.00 of $5.00 used',
    );
    expect(screen.queryByTestId('autonomy-resume')).toBeNull();
    await settled();
  });

  it('keeps what is being typed when another client changes something else', async () => {
    const { rerender } = await shown();
    fireEvent.change(byId('autonomy-cap-daily'), { target: { value: '12' } });
    server.autonomy.paused = true;
    server.stop = { reason: 'project_paused', detail: null };
    rerender(<ProjectAutonomySection project={project} revision={2} />);
    expect(await screen.findByTestId('autonomy-resume')).toBeInTheDocument();
    expect(byId('autonomy-cap-daily')).toHaveValue('12');
  });
});
