import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REPORT,
  REPORTS,
  REPORT_PARTS,
  REPORT_SETTLING,
  REPORT_SHOWN,
} from '@shared/test/operationsReport';

const api = vi.hoisted(() => ({
  getOperationsReports: vi.fn(),
  getOperationsReport: vi.fn(),
  saveOperationsReportSchedule: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import OperationsReportsPage from './OperationsReportsPage';
import { REPORT_SETTLING_REFRESH_MS } from '@shared/hooks/useOperationsReports';
import { notificationTarget } from '../utils/notificationTarget';
import { parseNavigationHash } from '../utils/navigation';
import { projectIdFromRoute } from '../utils/routeProject';

beforeEach(() => {
  api.getOperationsReports.mockReset().mockResolvedValue(REPORTS);
  api.getOperationsReport.mockReset().mockResolvedValue(REPORT);
  api.saveOperationsReportSchedule.mockReset().mockResolvedValue(REPORTS);
});
const shop = { id: 'p1', name: 'Shop', autonomy: { enabled: true } };
const page = (project: { id: string; name: string; autonomy?: unknown }, reportId?: string) =>
  render(<OperationsReportsPage project={project} reportId={reportId} revision={1} />);

describe('OperationsReportsPage', () => {
  it('lists the reports and links each to its own page', async () => {
    page(shop);
    const item = await screen.findByTestId('reports-item');
    expect(item).toHaveTextContent('Jun 8, 2026 to Jun 14, 2026');
    expect(item).toHaveTextContent('2 cards shipped · $4.75 spent');
    expect(item).toHaveTextContent('3 things waiting for you');
    expect(item).toHaveAttribute('href', '#/reports%3Ap1%3Ar1');
    expect(screen.getByTestId('reports-schedule-text')).toHaveTextContent(
      'Every Monday at 08:00 UTC. Next: Jun 22, 2026, 08:00 UTC.',
    );
  });

  it('saves a changed schedule', async () => {
    page(shop);
    const save = await screen.findByTestId('reports-save');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByTestId('reports-every'), { target: { value: 'day' } });
    expect(screen.queryByTestId('reports-weekday')).toBeNull();
    fireEvent.change(screen.getByTestId('reports-hour'), { target: { value: '6' } });
    const saved = { every: 'day', weekday: 1, hour: 6 };
    api.getOperationsReports.mockResolvedValue({ ...REPORTS, schedule: saved });
    fireEvent.click(save);
    await waitFor(() =>
      expect(screen.getByTestId('reports-schedule-text')).toHaveTextContent('Every day at 06:00'),
    );
    expect(api.saveOperationsReportSchedule).toHaveBeenCalledWith('p1', saved);
    expect(screen.getByTestId('reports-save')).toBeDisabled();
  });

  it('only shows the schedule to someone who may not change it', async () => {
    api.getOperationsReports.mockResolvedValue({ ...REPORTS, canChange: false, reports: [] });
    page(shop);
    await screen.findByTestId('reports-none');
    expect(screen.getByTestId('reports-every')).toBeDisabled();
    expect(screen.queryByTestId('reports-save')).toBeNull();
  });

  it('shows every field of a report', async () => {
    page(shop, 'r1');
    await screen.findByTestId('report-period');
    for (const [id, text] of Object.entries(REPORT_SHOWN)) {
      expect(screen.getByTestId(id).textContent).toBe(text);
    }
    for (const [id, words] of Object.entries(REPORT_PARTS)) {
      for (const text of words) expect(screen.getByTestId(id)).toHaveTextContent(text);
    }
    expect(screen.getByText('Approve the deploy to production')).toHaveAttribute(
      'href',
      '#/deployments/p1',
    );
    expect(screen.queryByTestId('report-summary-note')).toBeNull();
  });

  it('shows the summary and the email problem once they are there, then stops asking', async () => {
    vi.useFakeTimers();
    try {
      api.getOperationsReport.mockResolvedValue(REPORT_SETTLING);
      page(shop, 'r1');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPORT_SETTLING_REFRESH_MS);
      });
      expect(screen.getByTestId('report-period')).toBeInTheDocument();
      expect(screen.queryByTestId('report-summary')).toBeNull();

      api.getOperationsReport.mockResolvedValue(REPORT);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPORT_SETTLING_REFRESH_MS);
      });
      expect(screen.getByTestId('report-summary')).toHaveTextContent('2 cards were finished.');
      expect(screen.getByTestId('report-email-note')).toBeInTheDocument();
      const asked = api.getOperationsReport.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * REPORT_SETTLING_REFRESH_MS);
      });
      expect(api.getOperationsReport).toHaveBeenCalledTimes(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says why there is no summary, and when a report cannot be loaded', async () => {
    api.getOperationsReport.mockRejectedValueOnce(new Error('down')).mockResolvedValue({
      ...REPORT,
      ...{ summary: null, summaryNote: 'There is no written summary for this report.' },
    });
    page(shop, 'r1');
    fireEvent.click(await screen.findByText('Try again'));
    expect(await screen.findByTestId('report-summary-note')).toHaveTextContent('no written');
    expect(screen.queryByTestId('report-summary')).toBeNull();
  });

  it.each([
    ['created without the option', undefined],
    ['with it turned off', { enabled: false }],
  ])('shows and loads nothing for a project %s', (_, autonomy) => {
    const { container } = page({ id: 'p2', name: 'Plain', autonomy });
    expect(container).toBeEmptyDOMElement();
    expect(api.getOperationsReports).not.toHaveBeenCalled();
  });
});

it('opens the page of the report from the inbox, at the address in the email', () => {
  const target = notificationTarget({
    ...{ id: 'n', category: 'operations_report', projectId: 'p1' },
    data: { projectId: 'p1', reportId: 'r1' },
  } as never);
  expect(target).toEqual({ kind: 'route', route: { view: 'reports:p1:r1' } });
  expect(parseNavigationHash('#/reports%3Ap1%3Ar1')?.view).toBe('reports:p1:r1');
  expect(projectIdFromRoute('reports:p1:r1')).toBe('p1');
});
