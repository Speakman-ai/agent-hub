import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import OutcomesPanel from './OutcomesPanel';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({ api: { getProjectOutcomes: vi.fn() } }));

const getProjectOutcomes = api.getProjectOutcomes as unknown as ReturnType<typeof vi.fn>;

const stats = {
  passed: 1,
  failed: 1,
  cancelled: 0,
  review_findings: 2,
  tool_errors: 1,
};

function payload(
  groupBy: string,
  groups: unknown[],
  over: { runs?: number; tool_errors?: number; unattributed?: number } = {},
) {
  return {
    project_id: 'p1',
    group_by: groupBy,
    range: { from_ms: 0, to_ms: 1, from_iso: '', to_iso: '' },
    totals: {
      ...stats,
      runs: over.runs ?? 2,
      tool_errors: over.tool_errors ?? stats.tool_errors,
      pass_rate: 0.5,
      mean_fix_rounds: 1.5,
      top_review_categories: [],
      top_tool_errors: [],
    },
    groups,
    unattributed_tool_errors: over.unattributed ?? 0,
  };
}

describe('OutcomesPanel', () => {
  beforeEach(() => getProjectOutcomes.mockReset());

  it('renders a row per group and refetches when the grouping changes', async () => {
    getProjectOutcomes.mockResolvedValueOnce(
      payload('agent', [
        {
          ...stats,
          key: 'dev',
          runs: 2,
          pass_rate: 0.5,
          mean_fix_rounds: 1.5,
          top_review_categories: [{ category: 'correctness', count: 2 }],
          top_tool_errors: [{ tool: 'Bash', count: 1 }],
        },
        {
          ...stats,
          key: null,
          runs: 0,
          pass_rate: null,
          mean_fix_rounds: null,
          top_review_categories: [],
          top_tool_errors: [],
        },
      ]),
    );
    render(<OutcomesPanel projectId="p1" />);
    expect(await screen.findByText('dev')).toBeTruthy();
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText('correctness 2')).toBeTruthy();
    expect(screen.getByText('Unknown agent')).toBeTruthy();
    expect(getProjectOutcomes).toHaveBeenCalledWith('p1', { groupBy: 'agent', range: '30d' });

    getProjectOutcomes.mockResolvedValueOnce(payload('label', [], { runs: 0, tool_errors: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'Card label' }));
    await waitFor(() =>
      expect(getProjectOutcomes).toHaveBeenLastCalledWith('p1', {
        groupBy: 'label',
        range: '30d',
      }),
    );
    expect(await screen.findByText('No Finalize runs or tool errors in this range.')).toBeTruthy();
  });

  it('does not call a window with only unattributed tool errors empty', async () => {
    getProjectOutcomes.mockResolvedValueOnce(
      payload('model', [], { runs: 0, tool_errors: 3, unattributed: 3 }),
    );
    render(<OutcomesPanel projectId="p1" />);
    expect(
      await screen.findByText('3 tool errors from sessions without a Finalize run in this range'),
    ).toBeTruthy();
    expect(screen.queryByText('No Finalize runs or tool errors in this range.')).toBeNull();
  });

  it('shows the error when the request fails', async () => {
    getProjectOutcomes.mockRejectedValueOnce(new Error('boom'));
    render(<OutcomesPanel projectId="p1" />);
    expect(await screen.findByText('boom')).toBeTruthy();
  });
});
