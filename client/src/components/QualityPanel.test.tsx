import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import QualityPanel from './QualityPanel';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({ api: { getProjectQualityStats: vi.fn() } }));

const getQuality = api.getProjectQualityStats as unknown as ReturnType<typeof vi.fn>;

describe('QualityPanel', () => {
  beforeEach(() => getQuality.mockReset());

  it('shows revert rate next to merged PRs, cumulative checks, and the undercount note', async () => {
    getQuality.mockResolvedValueOnce({
      buckets: [
        { start: '2026-07-01', label: '2026-07' },
        { start: '2026-08-01', label: '2026-08' },
      ],
      reverts: {
        default_branch: 'main',
        history_available: true,
        merged_source: 'merge_commits',
        reverts: [0, 1],
        merged_prs: [0, 8],
        revert_rate: [null, 0.125],
        total_reverts: 1,
        total_merged_prs: 8,
      },
      corrections: {
        shipped_cumulative: [7, 9],
        started_cumulative: [8, 12],
        shipped_total: 9,
        started_total: 12,
        shipped_without_rule_name: 2,
      },
    });
    render(<QualityPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Revert rate')).toBeTruthy());
    expect(getQuality).toHaveBeenCalledWith('p1');
    expect(screen.getAllByText('12.5%').length).toBeGreaterThan(0);
    expect(screen.getByText(/1 reverts \/ 8 merged PRs/)).toBeTruthy();
    expect(screen.getByText(/merge commits on main/)).toBeTruthy();
    expect(screen.getByText('9 shipped · 12 started')).toBeTruthy();
    expect(screen.getByText(/2 shipped without a rule name/)).toBeTruthy();
    expect(screen.getByTestId('revert-undercount-note').textContent).toMatch(/undercounts bugs/);
  });

  it('shows the error when the request fails', async () => {
    getQuality.mockRejectedValueOnce(new Error('boom'));
    render(<QualityPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());
  });
});
