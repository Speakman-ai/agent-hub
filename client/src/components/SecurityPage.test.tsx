import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import SecurityPage, { sortFindings, openCriticalHigh, countBySeverity } from './SecurityPage';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    listSecurityFindings: vi.fn(),
    getSecurityScanRuns: vi.fn(),
    startSecurityScan: vi.fn(),
    dismissSecurityFinding: vi.fn(),
    runSecurityScan: vi.fn(),
    fixSecurityFinding: vi.fn(),
    fixAllSecurityFindings: vi.fn(),
    getProject: vi.fn(),
    updateProject: vi.fn(),
  },
}));

function finding(overrides: any = {}) {
  return {
    id: overrides.id || 'f1',
    project_id: 'proj-1',
    ecosystem: 'npm',
    package_name: 'lodash',
    package_version: '4.17.11',
    advisory_id: 'GHSA-jf85-cpcp-j695',
    severity: 'high',
    summary: 'Prototype pollution in lodash',
    fixed_version: '4.17.12',
    advisory_url: 'https://github.com/advisories/GHSA-jf85-cpcp-j695',
    manifest_path: 'package-lock.json',
    status: 'open',
    first_seen_at: 1700000000000,
    last_seen_at: 1700000000000,
    scan_ref: 'abc123',
    ...overrides,
  };
}

const counts = (o: any = {}) => ({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0, ...o });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('sortFindings', () => {
  it('orders by severity (critical → unknown) then most-recently-seen first', () => {
    const sorted = sortFindings([
      finding({ id: 'low', severity: 'low', last_seen_at: 5 }),
      finding({ id: 'crit', severity: 'critical', last_seen_at: 1 }),
      finding({ id: 'high', severity: 'high', last_seen_at: 2 }),
      finding({ id: 'med-old', severity: 'medium', last_seen_at: 1 }),
      finding({ id: 'med-new', severity: 'medium', last_seen_at: 9 }),
      finding({ id: 'unk', severity: 'unknown', last_seen_at: 3 }),
    ]);
    expect(sorted.map((f: any) => f.id)).toEqual([
      'crit',
      'high',
      'med-new',
      'med-old',
      'low',
      'unk',
    ]);
  });
});

describe('openCriticalHigh', () => {
  it('sums open critical and high counts and tolerates null', () => {
    expect(openCriticalHigh(counts({ critical: 2, high: 3, medium: 9 }))).toBe(5);
    expect(openCriticalHigh(null)).toBe(0);
  });
});

describe('countBySeverity', () => {
  it('tallies each severity category plus an all total, bucketing unknowns', () => {
    const counts = countBySeverity([
      finding({ severity: 'critical' }),
      finding({ severity: 'high' }),
      finding({ severity: 'high' }),
      finding({ severity: 'low' }),
      finding({ severity: 'weird' }),
      finding({ severity: undefined }),
    ]);
    expect(counts).toEqual({ critical: 1, high: 2, medium: 0, low: 1, unknown: 2, all: 6 });
  });

  it('returns a zeroed map for a non-array', () => {
    expect(countBySeverity(null)).toEqual({
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
      all: 0,
    });
  });
});

describe('SecurityPage', () => {
  it('keeps a finding expanded while a refresh loads, and shows a changed one after it', async () => {
    const secret = finding({
      ...{ category: 'secret', scanner: 'gitleaks', rule_id: 'github-pat', severity: 'critical' },
      ...{ title: 'GitHub token in src/a.ts', file_path: 'src/a.ts', line: 3, description: 'A.' },
    });
    const list = api.listSecurityFindings as any;
    list.mockResolvedValue({ findings: [secret], openCounts: counts() });
    const { rerender } = render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    fireEvent.click(await screen.findByTestId('scan-finding-toggle'));
    const detail = screen.getByTestId('scan-finding-detail');

    let answer: (data: unknown) => void = () => {};
    list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    rerender(<SecurityPage projectId="proj-1" refreshNonce={1} />);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('scan-finding-detail')).toBe(detail);

    await act(async () =>
      answer({ findings: [{ ...secret, title: 'Moved' }], openCounts: counts() }),
    );
    expect(screen.getByTestId('scan-finding-title').textContent).toBe('Moved');
    expect(screen.getByTestId('scan-finding-detail')).toBe(detail);

    // Another filter is another list, so that one does show as loading.
    list.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Dismissed' }));
    expect(screen.queryByTestId('scan-finding-card')).toBeNull();
  });

  it('shows a per-severity count on each severity filter chip', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [
        finding({ id: 'c', severity: 'critical' }),
        finding({ id: 'h1', severity: 'high' }),
        finding({ id: 'h2', severity: 'high' }),
        finding({ id: 'l', severity: 'low' }),
      ],
      openCounts: counts({ critical: 1, high: 2, low: 1 }),
    });

    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getAllByTestId('security-finding-card')).toHaveLength(4));

    expect(screen.getByTestId('severity-count-all')).toHaveTextContent('4');
    expect(screen.getByTestId('severity-count-critical')).toHaveTextContent('1');
    expect(screen.getByTestId('severity-count-high')).toHaveTextContent('2');
    expect(screen.getByTestId('severity-count-medium')).toHaveTextContent('0');
    expect(screen.getByTestId('severity-count-low')).toHaveTextContent('1');
  });

  it('renders findings severity-first with package@version, advisory link and fix', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [
        finding({
          id: 'crit',
          severity: 'critical',
          package_name: '@scope/pkg',
          package_version: '1.0.0',
          summary: 'Remote code execution',
          fixed_version: '1.0.1',
          last_seen_at: 10,
        }),
        finding({
          id: 'nofix',
          severity: 'low',
          package_name: 'left-pad',
          package_version: '1.1.0',
          fixed_version: null,
          last_seen_at: 20,
        }),
      ],
      openCounts: counts({ critical: 1, low: 1 }),
    });

    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);

    await waitFor(() => expect(screen.getAllByTestId('security-finding-card')).toHaveLength(2));

    const cards = screen.getAllByTestId('security-finding-card');
    // Critical sorts above low regardless of last_seen_at.
    expect(cards[0]).toHaveAttribute('data-severity', 'critical');
    expect(within(cards[0]).getByTestId('finding-package')).toHaveTextContent('@scope/pkg@1.0.0');
    expect(within(cards[0]).getByTestId('finding-fix')).toHaveTextContent('upgrade to 1.0.1');
    expect(within(cards[0]).getByTestId('advisory-link')).toHaveAttribute(
      'href',
      'https://github.com/advisories/GHSA-jf85-cpcp-j695',
    );
    expect(within(cards[1]).getByTestId('finding-fix')).toHaveTextContent('No fix published yet');
  });

  it('lifts openCounts to the parent and shows the critical/high header badge', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [finding({ severity: 'critical' })],
      openCounts: counts({ critical: 1, high: 2 }),
    });
    const onOpenCounts = vi.fn();

    render(<SecurityPage projectId="proj-1" refreshNonce={0} onOpenCounts={onOpenCounts} />);

    await waitFor(() => expect(onOpenCounts!).toHaveBeenCalled());
    expect(onOpenCounts!).toHaveBeenCalledWith(expect.objectContaining({ critical: 1, high: 2 }));
    expect(screen.getByTestId('security-header-badge')).toHaveTextContent('3 open critical/high');
  });

  it('does not refetch in a loop when the parent passes a fresh onOpenCounts identity each render', async () => {
    // Regression: App passes an inline onOpenCounts whose identity changes every
    // render and whose call sets parent state (→ re-render). If `load` depended
    // on that callback identity, the effect would re-fire and refetch forever.
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [],
      openCounts: counts({ high: 1 }),
    });

    function Parent() {
      const [, setLifted] = useState<any>(null);
      // New inline callback identity on every render, mirroring App.jsx.
      return (
        <SecurityPage projectId="proj-1" refreshNonce={0} onOpenCounts={(c: any) => setLifted(c)} />
      );
    }

    render(<Parent />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());
    // Give any erroneous refetch loop a chance to fire additional calls.
    await act(async () => {
      await new Promise((r: any) => setTimeout(r, 50));
    });
    expect(api.listSecurityFindings).toHaveBeenCalledTimes(1);
  });

  it('dismisses a finding: two-step confirm, calls the API, and drops the row', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [finding({ id: 'f1' })],
      openCounts: counts({ high: 1 }),
    });
    (api.dismissSecurityFinding as any).mockResolvedValue({
      ...finding({ id: 'f1' }),
      status: 'dismissed',
    });

    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-finding-card')).toBeInTheDocument());

    // Arm, then confirm.
    fireEvent.click(screen.getByText('Dismiss' as any) as any);
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    await act(async () => {
      fireEvent.click(screen.getByText('Confirm' as any) as any);
    });

    expect(api.dismissSecurityFinding).toHaveBeenCalledWith('proj-1', 'f1');
    await waitFor(() =>
      expect(screen.queryByTestId('security-finding-card')).not.toBeInTheDocument(),
    );
  });

  it('queries the server with the selected status filter', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalledWith('proj-1', 'open'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('status-filter-dismissed' as any) as any);
    });
    await waitFor(() =>
      expect(api.listSecurityFindings).toHaveBeenCalledWith('proj-1', 'dismissed'),
    );

    // "All" sends no status filter.
    await act(async () => {
      fireEvent.click(screen.getByTestId('status-filter-all' as any) as any);
    });
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalledWith('proj-1', undefined));
  });

  it('shows an empty state when there are no findings', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByText('No security findings')).toBeInTheDocument());
  });

  it('Rescan triggers a plain scan (autoPr:false) and refetches findings', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.runSecurityScan as any).mockResolvedValue({ newFindings: 0, reopened: 0, autoPr: null });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalledTimes(1));

    await act(async () => {
      fireEvent.click(screen.getByTestId('security-rescan'));
    });

    expect(api.runSecurityScan).toHaveBeenCalledWith('proj-1', { autoPr: false });
    // Refetched after the scan resolved.
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalledTimes(2));
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('Rescan complete'), 'success');
  });

  it('Autofix triggers a scan with autoPr:true and reports the dispatched session', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.runSecurityScan as any).mockResolvedValue({
      fixSession: { sessionId: 'sess-1', agentId: 'dev-1', findingCount: 2 },
    });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('security-tab-dependency'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('security-autofix'));
    });

    expect(api.runSecurityScan).toHaveBeenCalledWith('proj-1', { autoPr: true });
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('started a session to resolve 2 dependencies'),
      'success',
    );
  });

  it('Autofix surfaces fixSessionError as an error, not a false no-op', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.runSecurityScan as any).mockResolvedValue({
      fixSession: null,
      fixSessionError: 'No agent is available to resolve security findings for this project.',
    });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('security-tab-dependency'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('security-autofix'));
    });

    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('No agent is available'),
      'error',
    );
  });

  it('Autofix on a scanner tab scans and fixes only that category', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.startSecurityScan as any).mockResolvedValue({ runGroupId: 'g' });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('security-tab-code'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-autofix'));
    });
    expect(api.startSecurityScan).toHaveBeenCalledWith('proj-1', ['code'], { autoPr: true });
    expect(api.runSecurityScan).not.toHaveBeenCalled();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('scanning Code'), 'info');
  });

  it('Autofix on All covers every enabled category except cloud', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.getSecurityScanRuns as any).mockResolvedValue({
      inProgress: null,
      categories: Object.fromEntries(
        ['dependency', 'secret', 'code', 'iac', 'cloud'].map((c) => [
          c,
          { enabled: true, latest: [] },
        ]),
      ),
      tools: [],
    });
    (api.startSecurityScan as any).mockResolvedValue({ runGroupId: 'g' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-autofix')).toBeEnabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-autofix'));
    });
    expect(api.startSecurityScan).toHaveBeenCalledWith(
      'proj-1',
      ['dependency', 'secret', 'code', 'iac'],
      { autoPr: true },
    );
    (api.getSecurityScanRuns as any).mockReset();
  });

  it('Fix all sends the open tab, and Cloud has no fix actions', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.fixAllSecurityFindings as any).mockResolvedValue({ sessions: [], skipped: [] });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('security-tab-iac'));
    fireEvent.click(screen.getByTestId('security-fixall'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-fixall-all'));
    });
    expect(api.fixAllSecurityFindings).toHaveBeenCalledWith('proj-1', {
      minSeverity: null,
      categories: ['iac'],
    });
    fireEvent.click(screen.getByTestId('security-tab-cloud'));
    expect(screen.queryByTestId('security-fixall')).toBeNull();
    expect(screen.queryByTestId('security-autofix')).toBeNull();
  });

  it('surfaces a scan failure via onNotify', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.runSecurityScan as any).mockRejectedValue(new Error('not hosted'));
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());

    await act(async () => {
      fireEvent.click(screen.getByTestId('security-rescan'));
    });

    expect(onNotify).toHaveBeenCalledWith('not hosted', 'error');
  });

  it('per-finding Fix dispatches a session and reports it via onNotify', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [finding({ id: 'f1' })],
      openCounts: counts({ high: 1 }),
    });
    (api.fixSecurityFinding as any).mockResolvedValue({
      sessionId: 'sess-1',
      agentId: 'dev-1',
      findingCount: 3,
      session: { id: 'sess-1' },
    });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(screen.getByTestId('security-finding-card')).toBeInTheDocument());

    await act(async () => {
      fireEvent.click(screen.getByTestId('finding-fix-button'));
    });

    expect(api.fixSecurityFinding).toHaveBeenCalledWith('proj-1', 'f1');
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('Started a session to resolve 3 dependencies'),
      'success',
    );
  });

  it('hides the Fix button when the finding has no published fix', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [finding({ id: 'f1', fixed_version: null })],
      openCounts: counts({ high: 1 }),
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-finding-card')).toBeInTheDocument());
    expect(screen.queryByTestId('finding-fix-button')).not.toBeInTheDocument();
  });

  it('Fix all menu is collapsed until clicked, then shows the severity options', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());

    expect(screen.queryByTestId('security-fixall-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('security-fixall'));
    expect(screen.getByTestId('security-fixall-menu')).toBeInTheDocument();
    expect(screen.getByTestId('security-fixall-critical')).toBeInTheDocument();
    expect(screen.getByTestId('security-fixall-high')).toBeInTheDocument();
    expect(screen.getByTestId('security-fixall-medium')).toBeInTheDocument();
    expect(screen.getByTestId('security-fixall-all')).toBeInTheDocument();
  });

  it('Fix all → Critical & High calls fixAllSecurityFindings with minSeverity:high', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.fixAllSecurityFindings as any).mockResolvedValue({
      sessions: [{ category: 'dependency', sessionId: 'sess-1', findingCount: 2, reused: false }],
      skipped: [],
    });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('security-fixall'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-fixall-high'));
    });

    expect(api.fixAllSecurityFindings).toHaveBeenCalledWith('proj-1', {
      minSeverity: 'high',
      categories: ['dependency', 'secret', 'code', 'iac'],
    });
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('Started a session to resolve 2 high+ dependencies'),
      'success',
    );
    // The menu closes after a pick.
    expect(screen.queryByTestId('security-fixall-menu')).not.toBeInTheDocument();
  });

  it('Fix all → All severities calls fixAllSecurityFindings with no minSeverity', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.fixAllSecurityFindings as any).mockResolvedValue({
      sessions: [{ category: 'dependency', sessionId: 'sess-1', findingCount: 2, reused: false }],
      skipped: [],
    });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('security-fixall'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-fixall-all'));
    });

    expect(api.fixAllSecurityFindings).toHaveBeenCalledWith('proj-1', {
      minSeverity: null,
      categories: ['dependency', 'secret', 'code', 'iac'],
    });
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('Started a session to resolve 2 dependencies'),
      'success',
    );
  });

  it('Fix all reports "no findings" when nothing matched the threshold', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
    (api.fixAllSecurityFindings as any).mockResolvedValue({
      sessions: [],
      skipped: [],
    });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('security-fixall'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-fixall-critical'));
    });

    expect(api.fixAllSecurityFindings).toHaveBeenCalledWith('proj-1', {
      minSeverity: 'critical',
      categories: ['dependency', 'secret', 'code', 'iac'],
    });
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('No critical+ findings'), 'info');
  });
});

describe('ScheduleControl (auto-scan schedule)', () => {
  beforeEach(() => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
  });

  it('renders the schedule select + on-push toggle for a Hub-hosted project', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { schedule: 'daily', onPush: false },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);

    const select = (await screen.findByTestId('security-schedule-select')) as HTMLSelectElement;
    expect(select.value).toBe('daily');
    // Unset placeholder is absent once an explicit value is set.
    expect(select.querySelector('option[value=""]')).toBeNull();
    expect((screen.getByTestId('security-onpush-toggle') as HTMLInputElement).checked).toBe(false);
  });

  it('hides the control for a non-hosted (GitHub) project', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'github',
      securityScan: {},
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(api.getProject).toHaveBeenCalled());
    expect(screen.queryByTestId('security-schedule')).toBeNull();
  });

  it('shows the "Default" placeholder when schedule is unset', async () => {
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const select = (await screen.findByTestId('security-schedule-select')) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.querySelector('option[value=""]')).not.toBeNull();
  });

  it('PATCHes the full securityScan state when the cadence changes', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { schedule: 'weekly', onPush: true },
    });
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { schedule: 'daily', onPush: true },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const select = (await screen.findByTestId('security-schedule-select')) as HTMLSelectElement;

    await act(async () => {
      fireEvent.change(select, { target: { value: 'daily' } });
    });

    // Full object (schedule + onPush), not just the changed key — so a
    // wholesale-replace server can't drop the untouched onPush.
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityScan: { schedule: 'daily', onPush: true },
    });
  });

  it('omits the placeholder schedule from the patch when it is unset', async () => {
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { onPush: true },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const toggle = (await screen.findByTestId('security-onpush-toggle')) as HTMLInputElement;

    await act(async () => {
      fireEvent.click(toggle);
    });

    // schedule '' would be rejected by the server (off|daily|weekly only).
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', { securityScan: { onPush: true } });
  });

  it('PATCHes securityScan.onPush when the toggle flips', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { schedule: 'daily', onPush: false },
    });
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { schedule: 'daily', onPush: true },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const toggle = (await screen.findByTestId('security-onpush-toggle')) as HTMLInputElement;

    await act(async () => {
      fireEvent.click(toggle);
    });

    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityScan: { schedule: 'daily', onPush: true },
    });
  });

  it('reverts and notifies when the PATCH fails', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { schedule: 'weekly', onPush: false },
    });
    (api.updateProject as any).mockRejectedValue(new Error('Forbidden'));
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    const select = (await screen.findByTestId('security-schedule-select')) as HTMLSelectElement;

    await act(async () => {
      fireEvent.change(select, { target: { value: 'off' } });
    });

    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('Forbidden'), 'error');
    // Reverted to the persisted value after the failure.
    await waitFor(() => expect(select.value).toBe('weekly'));
  });
});

// ═══════════════════════════════════════════════════════════════════
// Auto-fix mode — collapses the persisted securityAutoPr booleans
// (`enabled` + `autoMerge`) into one Off / Open PR / Auto-merge choice.
// ═══════════════════════════════════════════════════════════════════
describe('ScheduleControl (auto-fix mode)', () => {
  beforeEach(() => {
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: counts() });
  });

  it('reflects the persisted securityAutoPr state', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityAutoPr: { enabled: true, autoMerge: true, actorUserId: 'u1' },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const select = (await screen.findByTestId('security-autofix-select')) as HTMLSelectElement;
    expect(select.value).toBe('merge');
  });

  it('defaults to off when the project never opted in', async () => {
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const select = (await screen.findByTestId('security-autofix-select')) as HTMLSelectElement;
    expect(select.value).toBe('off');
  });

  it('PATCHes both booleans when auto-merge is chosen', async () => {
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityAutoPr: { enabled: true, autoMerge: true },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const select = (await screen.findByTestId('security-autofix-select')) as HTMLSelectElement;

    await act(async () => {
      fireEvent.change(select, { target: { value: 'merge' } });
    });

    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityAutoPr: { enabled: true, autoMerge: true },
    });
  });

  it('clears autoMerge when stepping back down to Open PR', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityAutoPr: { enabled: true, autoMerge: true, actorUserId: 'u1' },
    });
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityAutoPr: { enabled: true, autoMerge: false },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    const select = (await screen.findByTestId('security-autofix-select')) as HTMLSelectElement;

    await act(async () => {
      fireEvent.change(select, { target: { value: 'pr' } });
    });

    // autoMerge:false must be sent explicitly — the server deep-merges, so an
    // omitted key would leave unattended merging on.
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityAutoPr: { enabled: true, autoMerge: false },
    });
  });

  it('reverts and notifies when the PATCH fails', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityAutoPr: { enabled: true },
    });
    (api.updateProject as any).mockRejectedValue(new Error('Forbidden'));
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    const select = (await screen.findByTestId('security-autofix-select')) as HTMLSelectElement;

    await act(async () => {
      fireEvent.change(select, { target: { value: 'merge' } });
    });

    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('Forbidden'), 'error');
    await waitFor(() => expect(select.value).toBe('pr'));
  });

  it('is hidden for a non-hosted project', async () => {
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'github' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(api.getProject).toHaveBeenCalled());
    expect(screen.queryByTestId('security-autofix-select')).toBeNull();
  });
});

describe('SecurityPage category tabs and scanner findings', () => {
  const sev = (o: any = {}) => counts(o);

  function scanFinding(overrides: any = {}) {
    return {
      id: overrides.id || 's1',
      project_id: 'proj-1',
      category: 'code',
      scanner: 'opengrep',
      rule_id: 'agent-hub.sql-injection',
      severity: 'high',
      title: 'SQL injection in server/db.ts',
      description: 'User input reaches a query (CWE-89: SQL Injection) Fix: use bound parameters.',
      file_path: 'server/db.ts',
      line: 42,
      resource: null,
      fingerprint: 'fp',
      controls: ['SOC2-CC6.1'],
      snippet: 'db.exec(`SELECT ${q}`)',
      status: 'open',
      dismiss_reason: null,
      dismissed_by: null,
      dismissed_at: null,
      triage: null,
      first_seen_at: 1,
      last_seen_at: 1,
      ...overrides,
    };
  }

  const tools = (awsAvailable = true, opengrepAvailable = true) => [
    { engine: 'osv', categories: ['dependency'], available: true, version: null, reason: null },
    {
      engine: 'gitleaks',
      categories: ['secret'],
      available: true,
      version: '8.21.2',
      reason: null,
    },
    {
      engine: 'opengrep',
      categories: ['code'],
      available: opengrepAvailable,
      version: opengrepAvailable ? '1.6.0' : null,
      reason: opengrepAvailable ? null : 'opengrep not installed',
    },
    { engine: 'trivy', categories: ['iac'], available: true, version: '0.76.2', reason: null },
    {
      engine: 'aws',
      categories: ['cloud'],
      available: awsAvailable,
      version: null,
      reason: awsAvailable ? null : 'no AWS profile; connect AWS in Infrastructure',
    },
  ];

  function runs(o: any = {}) {
    const empty = { enabled: true, latest: [] };
    return {
      inProgress: null,
      categories: {
        dependency: empty,
        secret: empty,
        code: empty,
        iac: empty,
        cloud: { enabled: false, latest: [] },
        ...(o.categories || {}),
      },
      tools: o.tools || tools(),
      ...(o.inProgress ? { inProgress: o.inProgress } : {}),
    };
  }

  beforeEach(() => {
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [
        finding({ id: 'dep', severity: 'critical', category: 'dependency' }),
        scanFinding({ id: 'code1' }),
        scanFinding({
          id: 'sec1',
          category: 'secret',
          scanner: 'gitleaks',
          rule_id: 'aws-access-token',
          severity: 'critical',
          title: 'AWS access key in .env',
          file_path: '.env',
          line: 3,
          snippet: 'AKIA****',
          description: 'AWS access key',
          controls: [],
        }),
      ],
      openCounts: sev({ critical: 1 }),
      countsByCategory: {
        dependency: sev({ critical: 1 }),
        secret: sev({ critical: 1 }),
        code: sev({ high: 1 }),
        iac: sev(),
        cloud: sev(),
      },
    });
    (api.getSecurityScanRuns as any).mockResolvedValue(runs());
  });

  it('shows open counts by severity on each tab and filters the list by tab', async () => {
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getAllByTestId('scan-finding-card')).toHaveLength(2));
    expect(screen.getAllByTestId('security-finding-card')).toHaveLength(1);
    expect(screen.getByTestId('security-tab-count-all-critical')).toHaveTextContent('2');
    expect(screen.getByTestId('security-tab-count-all-high')).toHaveTextContent('1');
    expect(screen.getByTestId('security-tab-count-code-high')).toHaveTextContent('1');
    expect(screen.getByTestId('security-tab-counts-iac')).toHaveTextContent('0');
    expect(screen.getByTestId('security-header-badge')).toHaveTextContent('3 open critical/high');

    fireEvent.click(screen.getByTestId('security-tab-secret'));
    expect(screen.getAllByTestId('scan-finding-card')).toHaveLength(1);
    expect(screen.getByTestId('scan-finding-title')).toHaveTextContent('AWS access key in .env');
    expect(screen.queryByTestId('security-finding-card')).toBeNull();
    // Dependency-only controls leave the Secrets tab.
    expect(screen.queryByTestId('security-rescan')).toBeNull();

    fireEvent.click(screen.getByTestId('security-tab-dependency'));
    expect(screen.getAllByTestId('security-finding-card')).toHaveLength(1);
    expect(screen.queryByTestId('scan-finding-card')).toBeNull();
    expect(screen.getByTestId('security-rescan')).toBeInTheDocument();
  });

  it('loads every category, not just dependencies', async () => {
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalledWith('proj-1', 'open'));
  });

  it('says which IaC engine is missing when the others ran', async () => {
    const iacRun = (scanner: string, status: string) => ({
      id: `r-${scanner}`,
      category: 'iac',
      scanner,
      status,
      started_at: 1,
      finished_at: Date.now() - 60_000,
      finding_count: 0,
      tool_version: status === 'succeeded' ? `${scanner} 1` : null,
      error: null,
      unavailable_reason: status === 'unavailable' ? `${scanner} not installed` : null,
      not_evaluated: [],
    });
    (api.getSecurityScanRuns as any).mockResolvedValue(
      runs({
        tools: [
          ...tools(),
          {
            engine: 'zizmor',
            categories: ['iac'],
            available: false,
            version: null,
            reason: 'zizmor not installed',
          },
        ],
        categories: {
          iac: {
            enabled: true,
            latest: [iacRun('trivy', 'succeeded'), iacRun('zizmor', 'unavailable')],
          },
        },
      }),
    );
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary-iac')).toBeInTheDocument());
    expect(screen.getByTestId('security-run-summary-iac')).toHaveAttribute(
      'data-status',
      'partial',
    );
    fireEvent.click(screen.getByTestId('security-tab-iac'));
    expect(screen.getByTestId('security-run-status')).toHaveTextContent(
      'Some scanners not installed on this Hub',
    );
    expect(screen.getByTestId('security-run-missing-engines')).toHaveTextContent(
      'zizmor not installed',
    );
    expect(screen.queryByTestId('security-run-errors')).toBeNull();
  });

  it('shows the plain unavailable state when a scanner is not installed', async () => {
    (api.getSecurityScanRuns as any).mockResolvedValue(
      runs({
        tools: tools(true, false),
        categories: {
          code: {
            enabled: true,
            latest: [
              {
                id: 'r',
                category: 'code',
                scanner: 'opengrep',
                status: 'unavailable',
                started_at: 1,
                finished_at: Date.now() - 60_000,
                finding_count: 0,
                tool_version: null,
                error: null,
                unavailable_reason: 'opengrep not installed',
                not_evaluated: [],
              },
            ],
          },
        },
      }),
    );
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() =>
      expect(screen.getByTestId('security-run-summary-code')).toBeInTheDocument(),
    );
    expect(screen.getByTestId('security-run-summary-code')).toHaveAttribute(
      'data-status',
      'unavailable',
    );

    fireEvent.click(screen.getByTestId('security-tab-code'));
    expect(screen.getByTestId('security-run-status')).toHaveTextContent(
      'Scanner not installed on this Hub',
    );
    expect(screen.getByTestId('security-run-unavailable')).toHaveTextContent(
      'opengrep not installed',
    );
  });

  it('shows failures, tool version and not-evaluated checks on a category tab', async () => {
    const base = {
      id: 'r',
      category: 'cloud',
      scanner: 'aws',
      started_at: 1,
      finished_at: Date.now() - 3_600_000,
      finding_count: 0,
      error: null,
      unavailable_reason: null,
    };
    (api.getSecurityScanRuns as any).mockResolvedValue(
      runs({
        categories: {
          iac: {
            enabled: true,
            latest: [
              {
                ...base,
                category: 'iac',
                scanner: 'trivy',
                status: 'failed',
                tool_version: '0.76.2',
                error: 'trivy timed out',
                not_evaluated: [],
              },
            ],
          },
          cloud: {
            enabled: true,
            latest: [
              {
                ...base,
                status: 'succeeded',
                tool_version: null,
                not_evaluated: [
                  { ruleId: 'aws.s3.public-bucket', reason: 'missing s3:GetBucketPolicy' },
                ],
              },
            ],
          },
        },
      }),
    );
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('security-tab-iac'));
    expect(screen.getByTestId('security-run-status')).toHaveTextContent(
      'Scan failed: trivy timed out',
    );
    expect(screen.getByTestId('security-run-tool')).toHaveTextContent('0.76.2');
    expect(screen.getByTestId('security-run-last')).toHaveTextContent('Last run 1h ago');

    fireEvent.click(screen.getByTestId('security-tab-cloud'));
    fireEvent.click(screen.getByTestId('security-not-evaluated-toggle'));
    expect(screen.getByTestId('security-not-evaluated')).toHaveTextContent(
      'aws.s3.public-bucket: missing s3:GetBucketPolicy',
    );
  });

  it('Cloud tab shows Connect AWS in Infrastructure when the project has no profile', async () => {
    (api.getSecurityScanRuns as any).mockResolvedValue(runs({ tools: tools(false) }));
    const onOpenInfrastructure = vi.fn();
    render(
      <SecurityPage
        projectId="proj-1"
        refreshNonce={0}
        onOpenInfrastructure={onOpenInfrastructure}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('security-tab-cloud'));

    expect(screen.getByTestId('security-cloud-connect')).toHaveTextContent(
      'Connect AWS in Infrastructure',
    );
    expect(screen.getByTestId('security-scan-now')).toBeDisabled();
    fireEvent.click(screen.getByTestId('security-cloud-connect-link'));
    expect(onOpenInfrastructure).toHaveBeenCalled();
  });

  it('Scan now scans every enabled category on All and only the tab category elsewhere', async () => {
    (api.startSecurityScan as any).mockResolvedValue({ runGroupId: 'g', categories: ['secret'] });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());

    // The in-progress state comes back from /runs after the request.
    (api.getSecurityScanRuns as any).mockResolvedValue(
      runs({
        inProgress: { runGroupId: 'g', startedAt: 1, trigger: 'manual', categories: ['secret'] },
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-scan-now'));
    });
    expect(api.startSecurityScan).toHaveBeenCalledWith('proj-1', [
      'dependency',
      'secret',
      'code',
      'iac',
    ]);
    await waitFor(() =>
      expect(screen.getByTestId('security-scan-now')).toHaveTextContent('Scanning'),
    );
    expect(screen.getByTestId('security-scan-now')).toBeDisabled();
    expect(screen.getByTestId('security-run-summary-secret')).toHaveAttribute(
      'data-status',
      'running',
    );

    (api.getSecurityScanRuns as any).mockResolvedValue(runs());
    fireEvent.click(screen.getByTestId('security-tab-code'));
    expect(screen.getByTestId('security-scan-now')).toHaveTextContent('Scanning');
  });

  it('Scan now on a category tab sends just that category', async () => {
    (api.startSecurityScan as any).mockResolvedValue({ runGroupId: 'g' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('security-tab-secret'));
    expect(screen.getByTestId('security-scan-now')).toHaveTextContent('Scan Secrets');
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-scan-now'));
    });
    expect(api.startSecurityScan).toHaveBeenCalledWith('proj-1', ['secret']);
  });

  it('surfaces a 409 when a scan is already running', async () => {
    (api.startSecurityScan as any).mockRejectedValue(
      new Error('A security scan is already running for this project.'),
    );
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-scan-now'));
    });
    expect(onNotify).toHaveBeenCalledWith(
      'A security scan is already running for this project.',
      'error',
    );
  });

  it('saves a category toggle to securityScan.categories', async () => {
    (api.updateProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('security-tab-code'));
    const toggle = (await screen.findByTestId(
      'security-category-enabled-code',
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityScan: { categories: { code: false } },
    });
  });

  it('saves a tab Auto-fix switch to securityAutoPr.categories', async () => {
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityAutoPr: { categories: { code: true } },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('security-tab-code'));
    const toggle = (await screen.findByTestId('security-autofix-tab-toggle')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityAutoPr: { categories: { code: true } },
    });
    expect((screen.getByTestId('security-autofix-tab-toggle') as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it('AI triage is off by default and saves to securityScan.aiTriage', async () => {
    (api.updateProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { aiTriage: true },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    const toggle = (await screen.findByTestId('security-ai-triage-toggle')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByTestId('security-ai-triage')).toHaveTextContent(
      "findings that have no verdict yet, with the nearby code, to this project's agent",
    );
    expect(screen.queryByTestId('security-ai-triage-status')).toBeNull();
    expect(screen.getByTestId('security-ai-triage')).not.toHaveTextContent('Scans do not use');
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', { securityScan: { aiTriage: true } });
    expect(toggle.checked).toBe(true);
  });

  it('keeps Scan now on All disabled until /runs answers for the project', async () => {
    let resolveRuns: (v: any) => void = () => {};
    (api.getSecurityScanRuns as any).mockReturnValue(
      new Promise((r) => {
        resolveRuns = r;
      }),
    );
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByTestId('scan-finding-card')).toHaveLength(2));
    const button = screen.getByTestId('security-scan-now');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringContaining('have not loaded'));
    fireEvent.click(button);
    expect(api.startSecurityScan).not.toHaveBeenCalled();

    await act(async () => {
      resolveRuns(runs());
    });
    await waitFor(() => expect(screen.getByTestId('security-scan-now')).not.toBeDisabled());
  });

  it('keeps Scan now on All disabled when /runs fails', async () => {
    (api.getSecurityScanRuns as any).mockRejectedValue(new Error('boom'));
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(api.getSecurityScanRuns).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByTestId('scan-finding-card')).toHaveLength(2));
    expect(screen.getByTestId('security-scan-now')).toBeDisabled();
    fireEvent.click(screen.getByTestId('security-scan-now'));
    expect(api.startSecurityScan).not.toHaveBeenCalled();
  });

  it('does not use the previous project run settings after a project switch', async () => {
    const off = { enabled: false, latest: [] };
    (api.getSecurityScanRuns as any).mockResolvedValueOnce(
      runs({ categories: { cloud: { enabled: true, latest: [] } } }),
    );
    const { rerender } = render(
      <SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('security-scan-now')).not.toBeDisabled());
    let resolveRuns: (v: any) => void = () => {};
    (api.getSecurityScanRuns as any).mockReturnValueOnce(
      new Promise((r) => {
        resolveRuns = r;
      }),
    );
    rerender(<SecurityPage projectId="proj-2" refreshNonce={0} onNotify={vi.fn()} />);
    expect(screen.getByTestId('security-scan-now')).toBeDisabled();
    await act(async () => {
      resolveRuns(
        runs({ categories: { dependency: off, secret: off, code: off, iac: off, cloud: off } }),
      );
    });
    expect(screen.getByTestId('security-scan-now')).toBeDisabled();
    expect(api.startSecurityScan).not.toHaveBeenCalled();
  });

  it('keeps the Cloud toggle next to Connect AWS and saves it without a profile', async () => {
    (api.getSecurityScanRuns as any).mockResolvedValue(
      runs({ tools: tools(false), categories: { cloud: { enabled: true, latest: [] } } }),
    );
    (api.updateProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('security-tab-cloud'));
    expect(screen.getByTestId('security-cloud-connect')).toBeInTheDocument();
    const toggle = (await screen.findByTestId(
      'security-category-enabled-cloud',
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityScan: { categories: { cloud: false } },
    });
  });

  it('ignores an older /runs response that resolves after a newer one', async () => {
    const inProgress = {
      runGroupId: 'g',
      startedAt: 1,
      trigger: 'manual',
      categories: ['secret'],
    };
    (api.startSecurityScan as any).mockResolvedValue({ runGroupId: 'g' });
    const { rerender } = render(
      <SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('security-scan-now')).not.toBeDisabled());

    // Scan now's follow-up /runs request hangs and will answer "in progress".
    let resolveStale: (v: any) => void = () => {};
    (api.getSecurityScanRuns as any).mockReturnValueOnce(
      new Promise((r) => {
        resolveStale = r;
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('security-scan-now'));
    });
    // The finished event's refresh asks again and answers "done" first.
    (api.getSecurityScanRuns as any).mockResolvedValueOnce(runs());
    rerender(<SecurityPage projectId="proj-1" refreshNonce={1} onNotify={vi.fn()} />);
    await waitFor(() => expect(api.getSecurityScanRuns).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.getByTestId('security-run-summary-secret')).toHaveAttribute(
        'data-status',
        'never',
      ),
    );

    await act(async () => {
      resolveStale(runs({ inProgress }));
    });
    expect(screen.getByTestId('security-run-summary-secret')).toHaveAttribute(
      'data-status',
      'never',
    );
    expect(screen.getByTestId('security-scan-now')).not.toBeDisabled();
    expect(screen.getByTestId('security-scan-now')).toHaveTextContent('Scan now');
  });

  it('ignores an older findings response that resolves after a newer one', async () => {
    let resolveStale: (v: any) => void = () => {};
    (api.listSecurityFindings as any).mockReturnValueOnce(
      new Promise((r) => {
        resolveStale = r;
      }),
    );
    (api.listSecurityFindings as any).mockResolvedValueOnce({
      findings: [scanFinding({ id: 'fresh', title: 'Fresh finding' })],
      openCounts: sev(),
    });
    const { rerender } = render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    rerender(<SecurityPage projectId="proj-1" refreshNonce={1} />);
    await waitFor(() =>
      expect(screen.getByTestId('scan-finding-title')).toHaveTextContent('Fresh finding'),
    );
    await act(async () => {
      resolveStale({
        findings: [scanFinding({ id: 'old', title: 'Stale finding' })],
        openCounts: sev(),
      });
    });
    expect(screen.getByTestId('scan-finding-title')).toHaveTextContent('Fresh finding');
  });

  it('a save that finishes after a project switch leaves the new project alone', async () => {
    let rejectSave: (e: any) => void = () => {};
    (api.updateProject as any).mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectSave = reject;
      }),
    );
    (api.getProject as any).mockImplementation(async (id: string) => ({
      id,
      gitHost: 'agenthub',
      securityScan: { aiTriage: id === 'proj-2' },
    }));
    const { rerender } = render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    fireEvent.click(await screen.findByTestId('security-ai-triage-toggle'));

    (api.getSecurityScanRuns as any).mockResolvedValue(runs());
    rerender(<SecurityPage projectId="proj-2" refreshNonce={0} />);
    await waitFor(() =>
      expect((screen.getByTestId('security-ai-triage-toggle') as HTMLInputElement).checked).toBe(
        true,
      ),
    );
    await waitFor(() => expect(screen.getByTestId('security-scan-now')).not.toBeDisabled());
    const runsCalls = (api.getSecurityScanRuns as any).mock.calls.length;

    await act(async () => {
      rejectSave(new Error('Admin role required'));
    });
    // proj-1's rollback and follow-up loads do not touch proj-2.
    expect((screen.getByTestId('security-ai-triage-toggle') as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByTestId('security-scan-now')).not.toBeDisabled();
    expect(screen.getByTestId('security-run-summary')).toBeInTheDocument();
    expect((api.getSecurityScanRuns as any).mock.calls.length).toBe(runsCalls);
  });

  it('a category save that finishes after a project switch does not reload the old project runs', async () => {
    let resolveSave: (v: any) => void = () => {};
    (api.updateProject as any).mockReturnValueOnce(
      new Promise((r) => {
        resolveSave = r;
      }),
    );
    const { rerender } = render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('security-tab-code'));
    fireEvent.click(await screen.findByTestId('security-category-enabled-code'));

    rerender(<SecurityPage projectId="proj-2" refreshNonce={0} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    await act(async () => {
      resolveSave({ id: 'proj-1', gitHost: 'agenthub' });
    });
    const proj1RunLoads = (api.getSecurityScanRuns as any).mock.calls.filter(
      (c: any[]) => c[0] === 'proj-1',
    ).length;
    expect(proj1RunLoads).toBe(1);
    expect(screen.getByTestId('security-scan-now')).not.toBeDisabled();
  });

  it('a dismiss that finishes after a filter change refreshes the filter shown now', async () => {
    let resolveDismiss: (v: any) => void = () => {};
    (api.dismissSecurityFinding as any).mockReturnValueOnce(
      new Promise((r) => {
        resolveDismiss = r;
      }),
    );
    const dismissedList = {
      findings: [scanFinding({ id: 'gone', status: 'dismissed', title: 'Dismissed one' })],
      openCounts: sev(),
    };
    (api.listSecurityFindings as any).mockImplementation(async (_p: string, status: string) =>
      status === 'dismissed'
        ? dismissedList
        : { findings: [scanFinding({ id: 'code1', title: 'Open one' })], openCounts: sev() },
    );
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    fireEvent.click(await screen.findByTestId('scan-finding-toggle'));
    fireEvent.click(screen.getByTestId('scan-finding-dismiss'));
    fireEvent.click(screen.getByTestId('scan-finding-dismiss-confirm'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('status-filter-dismissed'));
    });
    await waitFor(() =>
      expect(screen.getByTestId('scan-finding-title')).toHaveTextContent('Dismissed one'),
    );
    (api.listSecurityFindings as any).mockClear();

    await act(async () => {
      resolveDismiss({});
    });
    await waitFor(() => expect(api.listSecurityFindings).toHaveBeenCalled());
    for (const call of (api.listSecurityFindings as any).mock.calls) {
      expect(call).toEqual(['proj-1', 'dismissed']);
    }
    await waitFor(() =>
      expect(screen.getByTestId('scan-finding-title')).toHaveTextContent('Dismissed one'),
    );
  });

  it('puts AI triage back to the saved value when the save is rejected', async () => {
    (api.getProject as any).mockResolvedValue({
      id: 'proj-1',
      gitHost: 'agenthub',
      securityScan: { aiTriage: true },
    });
    (api.updateProject as any).mockRejectedValue(new Error('Admin role required'));
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    const toggle = (await screen.findByTestId('security-ai-triage-toggle')) as HTMLInputElement;
    await waitFor(() => expect(toggle.checked).toBe(true));
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
      securityScan: { aiTriage: false },
    });
    expect(onNotify).toHaveBeenCalledWith('Admin role required', 'error');
    await waitFor(() => expect(toggle.checked).toBe(true));
  });

  it('disables Scan now on All when every category is off', async () => {
    const off = { enabled: false, latest: [] };
    (api.getSecurityScanRuns as any).mockResolvedValue(
      runs({ categories: { dependency: off, secret: off, code: off, iac: off, cloud: off } }),
    );
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('security-run-summary')).toBeInTheDocument());
    expect(screen.getByTestId('security-scan-now')).toBeDisabled();
    expect(screen.getByTestId('security-scan-now')).toHaveAttribute(
      'title',
      expect.stringContaining('No categories are enabled'),
    );
    // A single category can still be scanned from its own tab.
    fireEvent.click(screen.getByTestId('security-tab-code'));
    expect(screen.getByTestId('security-scan-now')).not.toBeDisabled();
    expect(api.startSecurityScan).not.toHaveBeenCalled();
  });

  it('expands a code finding into rule, CWE, controls, file link, fix hint and triage', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [
        scanFinding({
          triage: {
            verdict: 'likely_false_positive',
            explanation: 'The query is built from a constant.',
            suggestedFix: 'None needed.',
            triagedAt: 1,
          },
        }),
      ],
      openCounts: sev(),
    });
    const onOpenFile = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onOpenFile={onOpenFile} />);
    fireEvent.click(await screen.findByTestId('scan-finding-toggle'));

    const detail = screen.getByTestId('scan-finding-detail');
    expect(within(detail).getByTestId('scan-finding-rule')).toHaveTextContent(
      'agent-hub.sql-injection',
    );
    expect(within(detail).getByTestId('scan-finding-cwe')).toHaveTextContent('CWE-89');
    expect(within(detail).getByTestId('scan-finding-control')).toHaveTextContent('SOC 2 CC6.1');
    expect(within(detail).getByTestId('scan-finding-fix-hint')).toHaveTextContent(
      'use bound parameters.',
    );
    expect(within(detail).getByTestId('scan-finding-triage')).toHaveTextContent(
      'Likely false positive',
    );
    expect(within(detail).getByTestId('scan-finding-triage')).toHaveTextContent(
      'The query is built from a constant.',
    );
    expect(within(detail).getByTestId('scan-finding-fix')).toBeInTheDocument();

    fireEvent.click(within(detail).getByTestId('scan-finding-file-link'));
    expect(onOpenFile).toHaveBeenCalledWith('server/db.ts', 42);
  });

  it('cloud finding shows resource and region, and has no Fix with agent', async () => {
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [
        scanFinding({
          id: 'cl',
          category: 'cloud',
          scanner: 'aws',
          rule_id: 'aws.rds.instance-public',
          file_path: null,
          line: null,
          resource: 'arn:aws:rds:us-east-1:123456789012:db:prod',
          controls: ['CIS-AWS-2.3.3', 'SOC2-CC6.6'],
          description:
            'Instance prod is public. Fix: `aws rds modify-db-instance --no-publicly-accessible`.',
        }),
      ],
      openCounts: sev(),
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    fireEvent.click(await screen.findByTestId('scan-finding-toggle'));
    const detail = screen.getByTestId('scan-finding-detail');
    expect(within(detail).getByTestId('scan-finding-resource')).toHaveTextContent(
      'arn:aws:rds:us-east-1:123456789012:db:prod',
    );
    expect(within(detail).getByTestId('scan-finding-resource')).toHaveTextContent('in us-east-1');
    expect(within(detail).getByTestId('scan-finding-fix-hint')).toHaveTextContent('Fix in AWS:');
    expect(within(detail).getAllByTestId('scan-finding-control')).toHaveLength(2);
    expect(within(detail).queryByTestId('scan-finding-fix')).toBeNull();
    expect(within(detail).getByTestId('scan-finding-dismiss')).toBeInTheDocument();
  });

  it('dismisses a scanner finding with a reason', async () => {
    (api.dismissSecurityFinding as any).mockResolvedValue({});
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    fireEvent.click(screen.getByTestId('security-tab-code'));
    fireEvent.click(await screen.findByTestId('scan-finding-toggle'));
    fireEvent.click(screen.getByTestId('scan-finding-dismiss'));
    fireEvent.change(screen.getByTestId('scan-finding-dismiss-reason'), {
      target: { value: 'test fixture' },
    });
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [], openCounts: sev() });
    await act(async () => {
      fireEvent.click(screen.getByTestId('scan-finding-dismiss-confirm'));
    });
    expect(api.dismissSecurityFinding).toHaveBeenCalledWith('proj-1', 'code1', {
      reason: 'test fixture',
    });
    await waitFor(() => expect(screen.queryByTestId('scan-finding-card')).toBeNull());
  });

  it('Fix with agent starts a session for a code finding', async () => {
    (api.fixSecurityFinding as any).mockResolvedValue({ sessionId: 's', reused: false });
    const onNotify = vi.fn();
    render(<SecurityPage projectId="proj-1" refreshNonce={0} onNotify={onNotify} />);
    fireEvent.click(screen.getByTestId('security-tab-code'));
    fireEvent.click(await screen.findByTestId('scan-finding-toggle'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('scan-finding-fix'));
    });
    expect(api.fixSecurityFinding).toHaveBeenCalledWith('proj-1', 'code1');
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('Started a session to fix this finding'),
      'success',
    );
  });

  it('refetches findings and runs when the refresh nonce changes', async () => {
    const { rerender } = render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await waitFor(() => expect(api.getSecurityScanRuns).toHaveBeenCalledTimes(1));
    rerender(<SecurityPage projectId="proj-1" refreshNonce={1} />);
    await waitFor(() => expect(api.getSecurityScanRuns).toHaveBeenCalledTimes(2));
    expect(api.listSecurityFindings).toHaveBeenCalledTimes(2);
  });
});

describe('the Live site of a self-running project', () => {
  const ordinary = ['dependency', 'secret', 'code', 'iac', 'cloud'];
  const answer = (categories: string[]) => ({
    ...{ inProgress: null, tools: [] },
    categories: Object.fromEntries(categories.map((c) => [c, { enabled: true, latest: [] }])),
  });
  const live = {
    ...{ id: 'f1', category: 'live_site', scanner: 'live-site', rule_id: 'data-without-sign-in' },
    ...{ severity: 'critical', title: 'A route gives its data to anyone', status: 'open' },
    description: 'It answered without a sign-in. Fix: Check the session on the server.',
    ...{ resource: 'https://shop.example.com/api/orders', controls: [], last_seen_at: 1 },
    automaticFix: {
      ...{ state: 'waiting', sessionId: null, cardId: 'c1' },
      text: 'No fix was started, because the project is paused and no automatic work starts.',
    },
  };

  it('has its tab, and says where a finding is and why no fix was started', async () => {
    (api.getSecurityScanRuns as any).mockResolvedValue(answer([...ordinary, 'live_site']));
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [live],
      countsByCategory: { live_site: counts({ critical: 1 }) },
    });
    (api.getProject as any).mockResolvedValue({
      ...{ id: 'proj-1', gitHost: 'agenthub', autonomy: { enabled: true } },
    });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    fireEvent.click(await screen.findByTestId('security-tab-live_site'));
    expect(await screen.findByTestId('security-category-enabled-live_site')).toBeChecked();
    fireEvent.click(screen.getByTestId('scan-finding-toggle'));
    expect(screen.getByTestId('scan-finding-page')).toHaveTextContent('/api/orders');
    expect(screen.getByTestId('scan-finding-fix-hint')).toHaveTextContent('Check the session');
    expect(screen.getByTestId('finding-automatic-fix')).toHaveTextContent('the project is paused');
    expect(screen.getByTestId('security-schedule-select')).toHaveValue('weekly');
  });

  it('shows a fix no scan confirmed under Open, with what each scan saw', async () => {
    (api.getSecurityScanRuns as any).mockResolvedValue(answer([...ordinary, 'live_site']));
    const scan = { at: 1, commit: 'abcdef0123', deploymentId: null };
    const tracking = {
      ...{ state: 'fix_unverified', scanStatus: 'fixed', fixLive: true, text: 'A fix is live.' },
      scans: [
        { ...scan, at: 2, result: 'rule_skipped', hasFix: true },
        { ...scan, result: 'not_found', hasFix: false },
      ],
    };
    (api.listSecurityFindings as any).mockResolvedValue({
      findings: [{ ...live, automaticFix: undefined, tracking }],
      countsByCategory: { live_site: counts({ critical: 1 }) },
    });
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', autonomy: { enabled: true } });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    expect(await screen.findByTestId('scan-finding-status')).toHaveTextContent(
      'Fix live, not confirmed by a scan',
    );
    fireEvent.click(screen.getByTestId('scan-finding-toggle'));
    expect(screen.getByTestId('finding-state-note')).toHaveTextContent('A fix is live.');
    const scans = screen.getByTestId('finding-fix-scans');
    expect(scans).toHaveTextContent('with the fix: could not run this check');
    expect(scans).toHaveTextContent('without the fix: did not find it');
    expect(screen.queryByTestId('scan-finding-fix')).toBeNull();
  });

  it('is nowhere on an ordinary project', async () => {
    (api.getSecurityScanRuns as any).mockResolvedValue(answer(ordinary));
    (api.listSecurityFindings as any).mockResolvedValue({ findings: [] });
    (api.getProject as any).mockResolvedValue({ id: 'proj-1', gitHost: 'agenthub' });
    render(<SecurityPage projectId="proj-1" refreshNonce={0} />);
    await screen.findByTestId('security-run-summary');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      ...['All0', 'Dependencies0', 'Secrets0', 'Code0', 'IaC0', 'Cloud0'],
    ]);
    expect(screen.queryByTestId('security-self-running-note')).toBeNull();
    expect(await screen.findByTestId('security-schedule-select')).toHaveValue('');
  });
});
