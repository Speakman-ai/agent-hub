import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import CiRunsSection, {
  DefaultBranchAutoFixSetting,
  TestSelectionSettings,
  formatCiStepLogLine,
  groupStepsByJob,
  runHasWorkInFlight,
} from './CiRunsSection';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getCiRuns: vi.fn(),
    getCiRunStats: vi.fn(),
    getCiRunnerOptions: vi.fn(),
    getCiRunDetail: vi.fn(),
    getDefaultBranchHealth: vi.fn(),
    getFinalizeStepOutput: vi.fn(),
    getFinalizeRunResources: vi.fn(),
    updateProject: vi.fn(),
    cancelFinalizeRun: vi.fn(),
    rerunCiRun: vi.fn(),
  },
}));

const hostedProject = {
  id: 'proj-1',
  name: 'Proj One',
  gitHost: 'agenthub',
  ciOnPush: { enabled: false },
};

const runs = [
  {
    id: 'run-1',
    branch: 'main',
    head_sha: 'a'.repeat(40),
    status: 'succeeded',
    mode: 'checks',
    trigger_source: 'git_push',
    failure_reason: null,
    started_at: Date.now() - 60_000,
    ended_at: Date.now() - 30_000,
    jobs: [
      {
        job_id: 'unit',
        matrix_key: 'default',
        state: 'passed',
        exit_code: 0,
        started_at: 1,
        ended_at: 2,
      },
    ],
  },
  {
    id: 'run-2',
    branch: 'agent-hub/dev/session-x',
    head_sha: 'b'.repeat(40),
    status: 'failed',
    mode: 'full',
    trigger_source: 'ui_button',
    failure_reason: 'checks_failed',
    started_at: Date.now() - 120_000,
    ended_at: Date.now() - 100_000,
    jobs: [],
  },
  {
    id: 'run-3',
    branch: 'agent-hub/dev/session-live',
    head_sha: 'c'.repeat(40),
    status: 'running',
    mode: 'full',
    trigger_source: 'ui_button',
    failure_reason: null,
    started_at: Date.now() - 5_000,
    ended_at: null,
    jobs: [],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  (api.getCiRuns as any).mockResolvedValue({ runs });
  (api.getCiRunnerOptions as any).mockResolvedValue({ spotChoiceAvailable: false, spot: true });
  (api.getCiRunStats as any).mockResolvedValue({
    overall: {
      average_seconds: 90,
      total_runs: 4,
      failed_runs: 1,
      failure_rate: 0.25,
      total_errors: 1,
      infra_errors: 0,
      infra_error_rate: 0,
    },
    tests: [
      {
        job_id: 'test',
        matrix_key: 'server',
        name: 'test / server',
        configured: true,
        average_seconds: 120,
        total_runs: 3,
        failed_runs: 1,
        failure_rate: 1 / 3,
        total_errors: 1,
        infra_errors: 0,
        infra_error_rate: 0,
      },
    ],
    ci_config: { found: true, version: 2, error: null },
  });
  (api.getDefaultBranchHealth as any).mockResolvedValue({
    state: 'green',
    branch: 'main',
    breakage: null,
    failures: [],
  });
  (api.getCiRunDetail as any).mockResolvedValue({
    run: runs[0],
    steps: [
      {
        step_index: 1,
        name: 'unit / default / test',
        state: 'passed',
        exit_code: 0,
        started_at: 1,
        ended_at: 2,
        job_id: 'unit',
        matrix_key: 'default',
      },
    ],
  });
  (api.getFinalizeStepOutput as any).mockResolvedValue({ lines: ['[stdout] all green'] });
  (api.getFinalizeRunResources as any).mockResolvedValue({ jobs: [] });
});

describe('CiRunsSection', () => {
  it('hides the Spot toggle when the fleet has no on-demand pool', async () => {
    render(<CiRunsSection project={hostedProject} />);
    await screen.findByTestId('ci-run-run-1');
    expect(api.getCiRunnerOptions).toHaveBeenCalledWith('proj-1');
    expect(screen.queryByTestId('ci-spot-toggle')).toBeNull();
  });

  it('keeps the panel rendering when the runner-options probe throws', async () => {
    (api.getCiRunnerOptions as any).mockImplementation(() => {
      throw new TypeError('not a function');
    });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-run-1')).toBeInTheDocument();
    expect(screen.queryByTestId('ci-spot-toggle')).toBeNull();
  });

  it('shows the Spot toggle on AWS fleets, on by default, and turns it off', async () => {
    (api.getCiRunnerOptions as any).mockResolvedValue({ spotChoiceAvailable: true, spot: true });
    (api.updateProject as any).mockResolvedValue({});
    const onProjectsChange = vi.fn();
    render(<CiRunsSection project={hostedProject} onProjectsChange={onProjectsChange} />);
    const toggle = await screen.findByTestId('ci-spot-toggle');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', { finalizeRunner: { spot: false } }),
    );
    expect(onProjectsChange).toHaveBeenCalled();
  });

  it('reflects a project already on on-demand', async () => {
    (api.getCiRunnerOptions as any).mockResolvedValue({ spotChoiceAvailable: true, spot: false });
    render(<CiRunsSection project={{ ...hostedProject, finalizeRunner: { spot: false } }} />);
    const toggle = await screen.findByTestId('ci-spot-toggle');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/on-demand instances/)).toBeInTheDocument();
  });

  it('lists runs with trigger badges, status, and failure reason', async () => {
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-run-1')).toHaveTextContent('push');
    expect(screen.getByTestId('ci-run-run-1')).toHaveTextContent('passed');
    expect(screen.getByTestId('ci-run-run-2')).toHaveTextContent('finalize');
    expect(screen.getByTestId('ci-run-run-2')).toHaveTextContent('checks_failed');
    expect(api.getCiRuns).toHaveBeenCalledWith('proj-1', { limit: 30 });
  });

  it('marks the run of a scheduled check', async () => {
    (api.getCiRuns as any).mockResolvedValue({
      runs: [{ ...runs[0], trigger_source: 'scheduled', branch: 'scheduled/future-clock' }],
    });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-run-1')).toHaveTextContent(/^scheduled/);
  });

  it('renders runner stats above recent runs', async () => {
    render(<CiRunsSection project={hostedProject} />);
    const stats = await screen.findByTestId('ci-run-stats');

    expect(stats).toHaveTextContent('Overall');
    expect(stats).toHaveTextContent('1m 30s');
    expect(stats).toHaveTextContent('25%');
    expect(stats).toHaveTextContent('Jobs');
    expect(stats).toHaveTextContent('test / server');
    expect(stats).toHaveTextContent('2m 0s');
    expect(stats).toHaveTextContent('33%');
    expect(stats).toHaveTextContent('Runs');
    expect(api.getCiRunStats).toHaveBeenCalledWith('proj-1', { range: 'all' });
  });

  it('reloads runner stats for the selected time range', async () => {
    render(<CiRunsSection project={hostedProject} />);
    await screen.findByTestId('ci-run-stats');
    expect(api.getCiRunStats).toHaveBeenCalledWith('proj-1', { range: 'all' });

    fireEvent.click(screen.getByRole('button', { name: 'Last 24 hours' }));

    await waitFor(() =>
      expect(api.getCiRunStats).toHaveBeenLastCalledWith('proj-1', { range: '24h' }),
    );
  });

  it('renders stats as unavailable instead of spinning forever when stats fail', async () => {
    (api.getCiRunStats as any).mockRejectedValue(new Error('stats unavailable'));
    render(<CiRunsSection project={hostedProject} />);

    expect(await screen.findByTestId('ci-run-stats-unavailable')).toHaveTextContent('unavailable');
    expect(screen.queryByText(/Loading runner stats/i)).toBeNull();
  });

  it('keeps successful stats visible when recent runs fail', async () => {
    (api.getCiRuns as any).mockRejectedValue(new Error('runs unavailable'));
    render(<CiRunsSection project={hostedProject} />);

    const stats = await screen.findByTestId('ci-run-stats');
    expect(stats).toHaveTextContent('Overall');
    expect(stats).toHaveTextContent('test / server');
    expect(await screen.findByText(/No runs yet/)).toBeInTheDocument();
  });

  it('shows the session title when present, falling back to the branch otherwise', async () => {
    const titled = {
      ...runs[1],
      id: 'run-titled',
      branch: 'agent-hub/dev/session-abc123',
      session_id: 'sess-1',
      session_title: 'Fix login redirect',
    };
    const untitled = {
      ...runs[0],
      id: 'run-untitled',
      branch: 'main',
      session_id: null,
      session_title: null,
    };
    (api.getCiRuns as any).mockResolvedValue({ runs: [titled, untitled] });
    render(<CiRunsSection project={hostedProject} />);

    // Titled run shows the human-readable session title, not its branch.
    const titledRow = await screen.findByTestId('ci-run-run-titled');
    expect(titledRow).toHaveTextContent('Fix login redirect');
    expect(titledRow).not.toHaveTextContent('agent-hub/dev/session-abc123');
    // Sessionless push run keeps showing the branch.
    expect(screen.getByTestId('ci-run-run-untitled')).toHaveTextContent('main');
  });

  it('expands a run to jobs + steps and opens a step log', async () => {
    render(<CiRunsSection project={hostedProject} />);
    fireEvent.click(await screen.findByTestId('ci-run-run-1' as any));

    await waitFor(() => expect(api.getCiRunDetail).toHaveBeenCalledWith('proj-1', 'run-1'));
    // The step name renders with its job/matrix prefix stripped ("unit /
    // default / test" -> "test") because the job header already shows that
    // context.
    const step = await screen.findByTestId('ci-run-step-run-1-1');
    expect(within(step).getByText('test')).toBeInTheDocument();
    expect(screen.queryByText('unit / default / test')).toBeNull();
    // Job header still shows the job id once.
    expect(screen.getByText('unit')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ci-run-step-run-1-1' as any) as any);
    await waitFor(() =>
      expect(api.getFinalizeStepOutput).toHaveBeenCalledWith('proj-1', 'run-1', 1),
    );
    expect(await screen.findByText('[stdout] all green')).toBeInTheDocument();
  });

  it('renders object-shaped step output as log text', async () => {
    (api.getFinalizeStepOutput as any).mockResolvedValue({
      lines: [
        { stream: 'stdout', text: 'backend migration check' },
        { stream: 'stderr', text: 'relation missing' },
      ],
    });
    render(<CiRunsSection project={hostedProject} />);
    fireEvent.click(await screen.findByTestId('ci-run-run-1' as any));
    fireEvent.click((await screen.findByTestId('ci-run-step-run-1-1' as any)) as any);

    expect(await screen.findByText(/backend migration check/)).toBeInTheDocument();
    expect(screen.getByText(/relation missing/)).toBeInTheDocument();
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  });

  it('formats legacy CI step log line shapes without object coercion', () => {
    expect(formatCiStepLogLine({ text: 'from text' })).toBe('from text');
    expect(formatCiStepLogLine({ data: 'from data' })).toBe('from data');
    expect(formatCiStepLogLine({ line: 'from line' })).toBe('from line');
    expect(formatCiStepLogLine({ message: 'from message' })).toBe('from message');
    expect(formatCiStepLogLine({ nested: true })).toBe('{"nested":true}');
  });

  it('nests each step under its parent job for a matrix run', async () => {
    const matrixRun = {
      ...runs[0],
      id: 'run-3',
      jobs: [
        {
          job_id: 'e2e',
          matrix_key: 'shard-1',
          state: 'passed',
          exit_code: 0,
          started_at: 1,
          ended_at: 2,
        },
        {
          job_id: 'e2e',
          matrix_key: 'shard-2',
          state: 'failed',
          exit_code: 1,
          started_at: 1,
          ended_at: 2,
        },
      ],
    };
    (api.getCiRuns as any).mockResolvedValue({ runs: [matrixRun] });
    (api.getCiRunDetail as any).mockResolvedValue({
      run: matrixRun,
      steps: [
        {
          step_index: 1,
          name: 'e2e / shard-1 / cypress',
          state: 'passed',
          exit_code: 0,
          started_at: 1,
          ended_at: 2,
          job_id: 'e2e',
          matrix_key: 'shard-1',
        },
        {
          step_index: 2,
          name: 'e2e / shard-2 / cypress',
          state: 'failed',
          exit_code: 1,
          started_at: 1,
          ended_at: 2,
          job_id: 'e2e',
          matrix_key: 'shard-2',
        },
      ],
    });
    render(<CiRunsSection project={hostedProject} />);
    fireEvent.click(await screen.findByTestId('ci-run-run-3' as any));

    // Both shards render as separate job blocks, each with its own step row.
    expect(await screen.findByTestId('ci-run-step-run-3-1')).toBeInTheDocument();
    expect(await screen.findByTestId('ci-run-step-run-3-2')).toBeInTheDocument();
    // Shard labels are shown so the otherwise-identical 'cypress' steps are
    // distinguishable.
    expect(screen.getByText('shard-1')).toBeInTheDocument();
    expect(screen.getByText('shard-2')).toBeInTheDocument();
  });

  it('shows a green check for passed jobs/steps and a red X for failed (not the gray "never ran" circle)', async () => {
    // Regression: the runner writes job/step state as passed|failed|skipped,
    // but the icon map only knew success/failure, so finished jobs fell
    // through to the dashed "pending" circle and looked like they never ran.
    const mixedRun = {
      ...runs[0],
      id: 'run-mixed',
      jobs: [
        { job_id: 'backend', matrix_key: 'default', state: 'passed', exit_code: 0 },
        { job_id: 'frontend', matrix_key: 'default', state: 'failed', exit_code: 1 },
        { job_id: 'e2e', matrix_key: 'default', state: 'running', exit_code: null },
      ],
    };
    (api.getCiRuns as any).mockResolvedValue({ runs: [mixedRun] });
    (api.getCiRunDetail as any).mockResolvedValue({
      run: mixedRun,
      steps: [
        {
          step_index: 1,
          name: 'backend / default / test',
          state: 'passed',
          exit_code: 0,
          job_id: 'backend',
          matrix_key: 'default',
        },
        {
          step_index: 2,
          name: 'frontend / default / build',
          state: 'failed',
          exit_code: 1,
          job_id: 'frontend',
          matrix_key: 'default',
        },
      ],
    });
    render(<CiRunsSection project={hostedProject} />);
    fireEvent.click(await screen.findByTestId('ci-run-run-mixed' as any));
    await waitFor(() => expect(api.getCiRunDetail).toHaveBeenCalledWith('proj-1', 'run-mixed'));

    // Passed job header + its passed step both render the check glyph; failed
    // both render the X. None render as "pending" (the regression symptom).
    const passed = await screen.findAllByLabelText('passed');
    const failed = await screen.findAllByLabelText('failed');
    expect(passed.length).toBeGreaterThanOrEqual(2); // backend job + its step
    expect(failed.length).toBeGreaterThanOrEqual(2); // frontend job + its step
    expect(screen.getByLabelText('running')).toBeInTheDocument(); // e2e job
    expect(screen.queryByLabelText('pending')).toBeNull();
  });

  describe('groupStepsByJob', () => {
    const job = (id: string, mk: string) => ({ job_id: id, matrix_key: mk });
    const step = (i: number, jid: string | null, mk: string | null) => ({
      step_index: i,
      job_id: jid,
      matrix_key: mk,
    });

    it('buckets steps under the matching job by id + matrix_key', () => {
      const { groups, orphan } = groupStepsByJob(
        [job('e2e', 'shard-1'), job('e2e', 'shard-2')],
        [step(1, 'e2e', 'shard-1'), step(2, 'e2e', 'shard-2'), step(3, 'e2e', 'shard-1')],
      );
      expect(orphan).toEqual([]);
      expect(groups[0].steps.map((s: any) => s.step_index)).toEqual([1, 3]);
      expect(groups[1].steps.map((s: any) => s.step_index)).toEqual([2]);
    });

    it('folds unkeyed steps into the sole job (legacy single-job runs)', () => {
      const { groups, orphan } = groupStepsByJob(
        [job('checks', 'default')],
        [step(1, null, null), step(2, null, null)],
      );
      expect(orphan).toEqual([]);
      expect(groups[0].steps.map((s: any) => s.step_index)).toEqual([1, 2]);
    });

    it('returns unmatched steps as orphan when there are multiple jobs', () => {
      const { groups, orphan } = groupStepsByJob(
        [job('a', 'default'), job('b', 'default')],
        [step(1, 'a', 'default'), step(2, 'ghost', 'default')],
      );
      expect(groups[0].steps.map((s: any) => s.step_index)).toEqual([1]);
      expect(groups[1].steps).toEqual([]);
      expect(orphan.map((s: any) => s.step_index)).toEqual([2]);
    });
  });

  it('renders the per-job resource badge keyed by job id + matrix', async () => {
    // Resources endpoint keys jobs by `job_name`; the run jobs use `job_id` —
    // the same logical identifier. The render must resolve the lookup so the
    // badge shows. A key-format mismatch (the bug this guards) yields no badge.
    (api.getFinalizeRunResources as any).mockResolvedValue({
      jobs: [
        {
          job_name: 'unit',
          matrix_key: 'default',
          peak_mem_bytes: 1.7 * 1024 * 1024 * 1024,
          mem_total_bytes: 32 * 1024 * 1024 * 1024,
          peak_cpu_percent: 72,
        },
      ],
    });
    render(<CiRunsSection project={hostedProject} />);
    fireEvent.click(await screen.findByTestId('ci-run-run-1' as any));

    await waitFor(() =>
      expect(api.getFinalizeRunResources).toHaveBeenCalledWith('proj-1', 'run-1'),
    );
    expect(await screen.findByText('1.7 / 32.0 GB · 72%')).toBeInTheDocument();
  });

  it('CI-on-push toggle PATCHes the project (hosted projects only)', async () => {
    (api.updateProject as any).mockResolvedValue({});
    const onProjectsChange = vi.fn();
    render(<CiRunsSection project={hostedProject} onProjectsChange={onProjectsChange} />);

    expect(await screen.findByText(/does not block the merge/i)).toBeInTheDocument();
    expect(screen.queryByText(/GitHub Actions on master/i)).toBeNull();

    fireEvent.click(await screen.findByTestId('ci-on-push-toggle' as any));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', { ciOnPush: { enabled: true } }),
    );
    await waitFor(() => expect(onProjectsChange!).toHaveBeenCalled());
  });

  it('push concurrency selects PATCH pushConcurrency per kind', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={{ ...hostedProject, pushConcurrency: { review: 'cancel' } }} />);
    const ci = (await screen.findByTestId('push-concurrency-ci')) as HTMLSelectElement;
    const review = screen.getByTestId('push-concurrency-review') as HTMLSelectElement;
    expect(ci.value).toBe('queue');
    expect(review.value).toBe('cancel');
    fireEvent.change(ci, { target: { value: 'cancel' } });
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        pushConcurrency: { ci: 'cancel' },
      }),
    );
  });

  it('base drift mode select PATCHes baseDrift.mode', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={{ id: 'proj-2', name: 'P2', gitHost: 'github' }} />);
    const mode = (await screen.findByTestId('base-drift-mode')) as HTMLSelectElement;
    expect(mode.value).toBe('full');
    fireEvent.change(mode, { target: { value: 'off' } });
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-2', { baseDrift: { mode: 'off' } }),
    );
  });

  it('saves hazard globs as a list in every re-running mode', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={hostedProject} />);
    const hazard = (await screen.findByTestId('base-drift-hazard-paths')) as HTMLInputElement;
    expect(hazard.value).toBe('**/migrations/**, **/db/migrate/**');
    fireEvent.change(hazard, { target: { value: '**/migrations/**, db/seq/**' } });
    fireEvent.click(screen.getByTestId('base-drift-save'));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        baseDrift: {
          hazardPaths: ['**/migrations/**', 'db/seq/**'],
          mergeCheckJobs: [],
        },
      }),
    );
  });

  it('saves merge-check jobs and toggles auto-update of open PRs', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={hostedProject} />);
    const jobs = await screen.findByTestId('base-drift-merge-check-jobs');
    fireEvent.change(jobs, { target: { value: 'backend-checks, frontend-build' } });
    fireEvent.click(screen.getByTestId('base-drift-save'));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        baseDrift: expect.objectContaining({
          mergeCheckJobs: ['backend-checks', 'frontend-build'],
        }),
      }),
    );
    const toggle = screen.getByTestId('base-drift-auto-update');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        baseDrift: { autoUpdatePrs: true },
      }),
    );
  });

  it('off mode hides merge checks and auto-update', async () => {
    render(<CiRunsSection project={{ ...hostedProject, baseDrift: { mode: 'off' } }} />);
    await screen.findByTestId('base-drift-mode');
    expect(screen.queryByTestId('base-drift-merge-check-jobs')).toBeNull();
    expect(screen.queryByTestId('base-drift-auto-update')).toBeNull();
  });

  it('turns on dynamic selection while CI on push is off', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={hostedProject} />);
    const toggle = await screen.findByTestId('test-selection-mode-toggle');
    expect(toggle).not.toBeDisabled();
    expect(screen.queryByTestId('test-selection-warning')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        testSelection: { mode: 'dynamic' },
      }),
    );
  });

  it('warns without blocking when dynamic selection runs with CI on push off', async () => {
    render(<CiRunsSection project={{ ...hostedProject, testSelection: { mode: 'dynamic' } }} />);
    const toggle = await screen.findByTestId('test-selection-mode-toggle');
    expect(toggle).not.toBeDisabled();
    expect(screen.getByTestId('test-selection-warning')).toHaveTextContent(/CI on push is off/);
  });

  it('turns on dynamic selection when CI on push is on', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={{ ...hostedProject, ciOnPush: { enabled: true } }} />);
    const toggle = await screen.findByTestId('test-selection-mode-toggle');
    expect(toggle).not.toBeDisabled();
    expect(screen.queryByTestId('test-selection-warning')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        testSelection: { mode: 'dynamic' },
      }),
    );
  });

  it('saves picked always-run jobs and project full-run globs', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(<CiRunsSection project={hostedProject} />);
    fireEvent.click(await screen.findByTestId('test-selection-job-test'));
    fireEvent.change(screen.getByTestId('test-selection-full-run-paths'), {
      target: { value: 'proto/**\n' },
    });
    fireEvent.click(screen.getByTestId('test-selection-defaults-toggle'));
    expect(screen.getByTestId('test-selection-defaults')).toHaveTextContent('**/package.json');
    fireEvent.click(screen.getByTestId('test-selection-save'));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('proj-1', {
        testSelection: { alwaysRun: ['test'], fullRunPaths: ['proto/**'] },
      }),
    );
  });

  it('keeps unsaved list edits when only the mode is saved', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const jobs = [{ job_id: 'lint', configured: true }];
    const { rerender } = render(
      <TestSelectionSettings value={{}} ciOnPush tests={jobs} onSave={onSave} />,
    );
    fireEvent.click(screen.getByTestId('test-selection-job-lint'));
    fireEvent.change(screen.getByTestId('test-selection-full-run-paths'), {
      target: { value: 'fixtures/a,b/**' },
    });
    fireEvent.click(screen.getByTestId('test-selection-mode-toggle'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ mode: 'dynamic' }));
    // The parent refetches the project; only the mode changed on the server.
    rerender(
      <TestSelectionSettings value={{ mode: 'dynamic' }} ciOnPush tests={jobs} onSave={onSave} />,
    );
    expect(screen.getByTestId('test-selection-job-lint')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('test-selection-full-run-paths')).toHaveValue('fixtures/a,b/**');
    fireEvent.click(screen.getByTestId('test-selection-save'));
    await waitFor(() =>
      expect(onSave).toHaveBeenLastCalledWith({
        alwaysRun: ['lint'],
        fullRunPaths: ['fixtures/a,b/**'],
      }),
    );
  });

  it('shows a server 400 for test selection inline', async () => {
    (api.updateProject as any).mockRejectedValue(
      new Error('400: testSelection.mode must be one of full, dynamic'),
    );
    render(<CiRunsSection project={{ ...hostedProject, ciOnPush: { enabled: true } }} />);
    fireEvent.click(await screen.findByTestId('test-selection-mode-toggle'));
    expect(await screen.findByTestId('test-selection-error')).toHaveTextContent(
      /^testSelection.mode must be one of/,
    );
  });

  it('turns CI on push off while dynamic selection is on', async () => {
    (api.updateProject as any).mockResolvedValue({});
    render(
      <CiRunsSection
        project={{
          ...hostedProject,
          ciOnPush: { enabled: true },
          testSelection: { mode: 'dynamic' },
        }}
      />,
    );
    fireEvent.click(await screen.findByTestId('ci-on-push-toggle'));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith(
        'proj-1',
        expect.objectContaining({ ciOnPush: expect.objectContaining({ enabled: false }) }),
      ),
    );
  });

  it('shows the polling toggle for GitHub-hosted projects alongside history', async () => {
    render(<CiRunsSection project={{ id: 'proj-2', name: 'P2', gitHost: 'github' }} />);
    expect(await screen.findByTestId('ci-run-run-1')).toBeInTheDocument();
    expect(screen.getByTestId('ci-on-push-toggle')).toBeInTheDocument();
    expect(screen.getByText(/checks GitHub about once a minute/i)).toBeInTheDocument();
    expect(screen.queryByTestId('push-concurrency-settings')).toBeNull();
  });

  it('renders the empty state when there are no runs', async () => {
    (api.getCiRuns as any).mockResolvedValue({ runs: [] });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByText(/No runs yet/)).toBeInTheDocument();
  });

  it('shows a Stop-all control only on live (non-terminal) runs', async () => {
    render(<CiRunsSection project={hostedProject} />);
    // run-3 is `running` → stoppable; run-1 (succeeded) and run-2 (failed) are terminal.
    expect(await screen.findByTestId('ci-run-stop-run-3')).toBeInTheDocument();
    expect(screen.queryByTestId('ci-run-stop-run-1')).toBeNull();
    expect(screen.queryByTestId('ci-run-stop-run-2')).toBeNull();
  });

  it('keeps the Stop-all control on a terminal run while a job is still running', async () => {
    // Regression: the run-level status flips to `failed` the moment one shard
    // goes red, but other shards keep running. The Stop button must stay so the
    // still-running jobs can be terminated. Previously `stoppable` keyed only on
    // run.status, so the button vanished while tests were still executing.
    const partiallyFailedRun = {
      id: 'run-partial',
      branch: 'agent-hub/dev/session-partial',
      head_sha: 'd'.repeat(40),
      status: 'failed',
      mode: 'full',
      trigger_source: 'ui_button',
      failure_reason: 'checks_failed',
      started_at: Date.now() - 30_000,
      ended_at: null,
      jobs: [
        { job_id: 'unit', matrix_key: 'default', state: 'failed', exit_code: 1 },
        { job_id: 'e2e', matrix_key: 'shard-1', state: 'running', exit_code: null },
      ],
    };
    (api.getCiRuns as any).mockResolvedValue({ runs: [partiallyFailedRun] });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-stop-run-partial')).toBeInTheDocument();
  });

  it('hides Re-run (but keeps Stop) on a push run that is failed-but-still-running', async () => {
    // Regression: `rerunnable` keyed only on run.status, so a push/pr run whose
    // status flipped to `failed` from one red shard — while other shards were
    // still queued/running — exposed Re-run. Clicking it would start a
    // duplicate CI run before the current one settled. Rerun must wait until
    // the run has no work in flight; Stop stays available meanwhile.
    const pushPartial = {
      id: 'run-push-partial',
      branch: 'main',
      head_sha: 'e'.repeat(40),
      status: 'failed',
      mode: 'checks',
      trigger_source: 'git_push',
      failure_reason: 'checks_failed',
      started_at: Date.now() - 30_000,
      ended_at: null,
      jobs: [
        { job_id: 'unit', matrix_key: 'default', state: 'failed', exit_code: 1 },
        { job_id: 'e2e', matrix_key: 'shard-1', state: 'running', exit_code: null },
      ],
    };
    (api.getCiRuns as any).mockResolvedValue({ runs: [pushPartial] });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-stop-run-push-partial')).toBeInTheDocument();
    expect(screen.queryByTestId('ci-run-rerun-run-push-partial')).toBeNull();
  });

  it('shows Re-run on a fully-settled push run', async () => {
    const pushSettled = {
      id: 'run-push-done',
      branch: 'main',
      head_sha: 'f'.repeat(40),
      status: 'failed',
      mode: 'checks',
      trigger_source: 'git_push',
      failure_reason: 'checks_failed',
      started_at: Date.now() - 60_000,
      ended_at: Date.now() - 30_000,
      jobs: [
        { job_id: 'unit', matrix_key: 'default', state: 'failed', exit_code: 1 },
        { job_id: 'e2e', matrix_key: 'shard-1', state: 'passed', exit_code: 0 },
      ],
    };
    (api.getCiRuns as any).mockResolvedValue({ runs: [pushSettled] });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-rerun-run-push-done')).toBeInTheDocument();
    expect(screen.queryByTestId('ci-run-stop-run-push-done')).toBeNull();
  });

  it('runHasWorkInFlight: terminal status with an in-flight job is still live', () => {
    expect(
      runHasWorkInFlight({ status: 'failed', jobs: [{ state: 'running' }, { state: 'failed' }] }),
    ).toBe(true);
    expect(runHasWorkInFlight({ status: 'failed', jobs: [{ state: 'queued' }] })).toBe(true);
    // Fully terminal: status terminal and every job settled.
    expect(
      runHasWorkInFlight({ status: 'failed', jobs: [{ state: 'failed' }, { state: 'passed' }] }),
    ).toBe(false);
    expect(runHasWorkInFlight({ status: 'succeeded', jobs: [] })).toBe(false);
    // Non-terminal run status is always live, jobs notwithstanding.
    expect(runHasWorkInFlight({ status: 'running', jobs: [] })).toBe(true);
  });

  it('Stop-all cancels the run without expanding the row', async () => {
    (api.cancelFinalizeRun as any).mockResolvedValue({ ok: true, status: 'cancelled' });
    render(<CiRunsSection project={hostedProject} />);

    fireEvent.click(await screen.findByTestId('ci-run-stop-run-3' as any));
    await waitFor(() => expect(api.cancelFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-3'));
    // The click must not bubble to the row toggle (which would fetch detail).
    expect(api.getCiRunDetail).not.toHaveBeenCalled();
  });
});

describe('CiRunsSection test selection', () => {
  const selectedRun = {
    ...runs[0],
    id: 'run-sel',
    trigger_source: 'ui_button',
    status: 'ready_to_push',
    jobs: [
      { job_id: 'server', matrix_key: 'shard=1', state: 'passed', exit_code: 0 },
      { job_id: 'client', matrix_key: 'default', state: 'not_selected', exit_code: null },
    ],
    test_selection: {
      mode: 'dynamic',
      forcedFullReason: null,
      inventorySha: 'abc',
      instances: [
        {
          jobId: 'server',
          matrixKey: 'shard=1',
          selected: true,
          sources: ['reviewer'],
          files: [],
          reasons: ['route contract changed'],
        },
        {
          jobId: 'client',
          matrixKey: 'default',
          selected: false,
          sources: [],
          files: [],
          reasons: [],
        },
      ],
    },
  };

  it('labels a selected run, greys skipped jobs with the reason and shows the manifest', async () => {
    (api.getCiRuns as any).mockResolvedValue({ runs: [selectedRun] });
    (api.getCiRunDetail as any).mockResolvedValue({ run: selectedRun, steps: [] });
    render(<CiRunsSection project={hostedProject} />);
    expect(await screen.findByTestId('ci-run-selection-run-sel')).toHaveTextContent(
      'selected 1 of 2 jobs',
    );
    fireEvent.click(screen.getByTestId('ci-run-run-sel'));
    const skipped = await screen.findByTestId('ci-run-job-client-default');
    expect(skipped.className).toContain('opacity-60');
    expect(within(skipped).getByTestId('ci-run-job-not-selected-reason')).toHaveTextContent(
      'not selected · No test in this instance',
    );
    expect(screen.getByTestId('ci-run-job-server-shard=1').className).not.toContain('opacity-60');
    fireEvent.click(screen.getByTestId('ci-run-run-sel-manifest-toggle'));
    expect(screen.getAllByTestId('ci-run-run-sel-manifest-row')[0]).toHaveTextContent(
      'route contract changed',
    );
  });

  it('shows the default-branch red banner with failing instances and the breakage card', async () => {
    (api.getCiRuns as any).mockResolvedValue({ runs: [] });
    (api.getDefaultBranchHealth as any).mockResolvedValue({
      state: 'red',
      branch: 'main',
      breakage: { id: 'b1', card_id: 'card-9', first_failing_sha: 'c'.repeat(40) },
      failures: [
        {
          job_id: 'server',
          matrix_key: 'shard=2',
          first_failing_sha: 'c'.repeat(40),
          last_failing_sha: 'd'.repeat(40),
        },
      ],
    });
    render(<CiRunsSection project={hostedProject} />);
    const banner = await screen.findByTestId('default-branch-red-banner');
    expect(banner).toHaveTextContent('main is red: 1 failing instance');
    expect(banner).toHaveTextContent('server · shard=2');
    expect(within(banner).getByTestId('default-branch-breakage-card')).toHaveAttribute(
      'href',
      '/projects/proj-1/board?card=card-9',
    );
  });

  it('hides the banner when the default branch is green', async () => {
    (api.getCiRuns as any).mockResolvedValue({ runs: [] });
    render(<CiRunsSection project={hostedProject} />);
    await waitFor(() => expect(api.getDefaultBranchHealth).toHaveBeenCalledWith('proj-1'));
    expect(screen.queryByTestId('default-branch-red-banner')).not.toBeInTheDocument();
  });
});

describe('DefaultBranchAutoFixSetting', () => {
  const agents = [
    { id: 'rev', name: 'Reviewer', role: 'reviewer' },
    { id: 'qa', name: 'QA', role: 'qa' },
    { id: 'dev', name: 'Dev', role: 'dev' },
  ];

  it('toggles autoFix and hides the agent picker while off', () => {
    const onSave = vi.fn();
    render(
      <DefaultBranchAutoFixSetting
        project={{ id: 'p', agents, ciOnPush: { enabled: true } }}
        onSave={onSave}
      />,
    );
    expect(screen.queryByTestId('default-branch-autofix-agent')).toBeNull();
    fireEvent.click(screen.getByTestId('default-branch-autofix-toggle'));
    expect(onSave).toHaveBeenCalledWith({ autoFix: true });
  });

  it('offers only agents that commit code and saves the choice', () => {
    const onSave = vi.fn();
    render(
      <DefaultBranchAutoFixSetting
        project={{ id: 'p', agents, ciOnPush: { enabled: true, autoFix: true } }}
        onSave={onSave}
      />,
    );
    const select = screen.getByTestId('default-branch-autofix-agent') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['', 'dev']);
    fireEvent.change(select, { target: { value: 'dev' } });
    expect(onSave).toHaveBeenCalledWith({ autoFixAgentId: 'dev' });
    fireEvent.change(select, { target: { value: '' } });
    expect(onSave).toHaveBeenCalledWith({ autoFixAgentId: null });
  });

  it('CiRunsSection shows it only while CI on push is on', async () => {
    const { unmount } = render(<CiRunsSection project={hostedProject} />);
    await screen.findByTestId('ci-on-push-toggle');
    expect(screen.queryByTestId('default-branch-autofix')).toBeNull();
    unmount();
    render(<CiRunsSection project={{ ...hostedProject, ciOnPush: { enabled: true } }} />);
    expect(await screen.findByTestId('default-branch-autofix')).toBeInTheDocument();
  });
});
