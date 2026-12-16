import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import PipelinePanel from './PipelinePanel';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({ api: { getProjectPipelineStats: vi.fn() } }));

const getPipeline = api.getProjectPipelineStats as unknown as ReturnType<typeof vi.fn>;

const base = {
  months: 12,
  since: '2026-01-01',
  commits: {
    default_branch: 'main',
    history_available: true,
    total: 200,
    agent: 180,
    unmarked: 15,
    automation: 5,
  },
  pull_requests: { merged: 97, closed_unmerged: 3 },
  review: { sessions: 448, first_round_approved: 163, rounds: 900, changes_requested_rounds: 500 },
  finalize: {
    runs: 3732,
    infra_error: 435,
    timed_out: 2,
    top_infra_reasons: [
      { reason: 'Finalize run interrupted (server restart or crash)', count: 300 },
      { reason: 'container_unavailable', count: 40 },
    ],
  },
};

describe('PipelinePanel', () => {
  beforeEach(() => getPipeline.mockReset());

  it('shows agent share, merge rate, first-round approval and infra failures', async () => {
    getPipeline.mockResolvedValueOnce(base);
    render(<PipelinePanel projectId="p1" />);
    await waitFor(() => expect(screen.getByTestId('pipeline-agent-share')).toBeTruthy());
    expect(getPipeline).toHaveBeenCalledWith('p1');
    expect(screen.getByTestId('pipeline-agent-share').textContent).toMatch(/90%/);
    expect(screen.getByTestId('pipeline-agent-share').textContent).toMatch(
      /180 agent · 15 no agent marker · 5 automation, of 200 commits on main/,
    );
    expect(screen.getByTestId('pipeline-merge-rate').textContent).toMatch(/97%/);
    expect(screen.getByTestId('pipeline-first-pass').textContent).toMatch(
      /36%.*163 of 448 sessions/,
    );
    expect(screen.getByTestId('pipeline-infra').textContent).toMatch(/12%.*435 infra errors/);
    expect(screen.getByTestId('pipeline-reasons').textContent).toMatch(/server restart or crash/);
    expect(screen.getByTestId('pipeline-unmarked-note').textContent).toMatch(/upper bound/);
  });

  it('says so when there is no git history', async () => {
    getPipeline.mockResolvedValueOnce({
      ...base,
      commits: { ...base.commits, history_available: false, total: 0, agent: 0, unmarked: 0 },
    });
    render(<PipelinePanel projectId="p1" />);
    await waitFor(() =>
      expect(screen.getByText('No git history found for this project.')).toBeTruthy(),
    );
    expect(screen.queryByTestId('pipeline-unmarked-note')).toBeNull();
  });

  it('shows the error when the request fails', async () => {
    getPipeline.mockRejectedValueOnce(new Error('boom'));
    render(<PipelinePanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());
  });
});
