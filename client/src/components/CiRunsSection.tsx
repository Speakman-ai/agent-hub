/**
 * CiRunsSection — GHA-style run history + "CI on push" config, rendered
 * inside the Finalize CI page (FinalizeSettingsSection).
 *
 * Shows every past CI execution for the project (Finalize runs and
 * report-only push-CI runs share the same tables) with per-job results,
 * expandable step lists, and step logs via the existing finalize
 * step-output endpoint. The "CI on push" toggle (Agent Hub-hosted
 * projects only) makes pushes/merges to the default branch run the
 * repo's `.agent-hub/ci.yaml` jobs automatically.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  XCircle,
  CircleDashed,
  CircleAlert,
  Loader2,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  History,
  Zap,
  Square,
  BarChart3,
  Cloud,
} from 'lucide-react';
import { isFormalTraceView, type FormalTraceView as FormalTrace } from '@shared/utils/formalTrace';
import { api } from '../utils/api';
import FormalTraceView from './finalize/FormalTraceView';
import { relativePrTime } from '../utils/prFormatting';
import { resourceBadgeText, jobResourceKey } from '../utils/formatResources';
import { describeFinalizeFailureReason } from '../utils/finalizeFailureReason';
import {
  DEFAULT_FULL_RUN_PATHS,
  alwaysRunJobChoices,
  dynamicSelectionWarning,
  testSelectionFormFromSettings,
  testSelectionListsDirty,
  testSelectionListsKey,
  testSelectionListsPatch,
  testSelectionSaveError,
  toggleAlwaysRunJob,
} from '@shared/utils/testSelection';
import {
  AUTO_UPDATE_HINT,
  BASE_DRIFT_OPTIONS,
  MERGE_CHECK_HINT,
  baseDriftFormDirty,
  baseDriftFormFromSettings,
  baseDriftListsPatch,
  baseDriftMode,
  type BaseDriftForm,
} from '@shared/utils/baseDrift';
import {
  NOT_SELECTED_REASON,
  defaultBranchHealthRefreshKey,
  findSelectionInstance,
  forcedFullLabel,
  readTestSelection,
  selectionChipLabel,
  selectionInstanceReason,
} from '@shared/utils/testSelectionDisplay';
import { DefaultBranchHealthBanner, TestSelectionManifest } from './finalize/TestSelectionManifest';
import {
  DEFAULT_BRANCH_AUTOFIX_HINT,
  DEFAULT_BRANCH_AUTOFIX_LABEL,
  defaultBranchFixAgentOptions,
} from '@shared/utils/defaultBranchAutoFix';

const TERMINAL_STATUSES = new Set([
  'ready_to_push',
  'pushed',
  'succeeded',
  'failed',
  'timed_out',
  'infra_error',
  'cancelled',
  'disputed',
]);

// Job states that mean the job hasn't finished yet. The runner writes states
// as `queued | running | passed | failed | skipped` (job-runner.ts); anything
// not yet settled keeps the run "alive" for stop/poll purposes.
const IN_FLIGHT_JOB_STATES = new Set(['queued', 'running']);

// A run is still doing work if its own status is non-terminal OR any of its
// jobs/shards is still queued/running. The run-level status can flip to a
// terminal `failed` the moment one shard goes red while the rest keep running
// (the runner picks the genuine failure early — see the multi-shard failure
// selection), so we cannot rely on run.status alone to know nothing is live.
export function runHasWorkInFlight(run: any) {
  if (!TERMINAL_STATUSES.has(run?.status)) return true;
  return (run?.jobs || []).some((j: any) => IN_FLIGHT_JOB_STATES.has(j?.state));
}

function triggerBadge(trigger: any) {
  if (trigger === 'git_push')
    return { label: 'push', cls: 'border-sky-500/25 bg-sky-500/10 text-sky-300' };
  if (trigger === 'pr_push')
    return { label: 'pr ci', cls: 'border-amber-500/25 bg-amber-500/10 text-amber-300' };
  if (trigger === 'merge_check')
    return { label: 'merge check', cls: 'border-teal-500/25 bg-teal-500/10 text-teal-300' };
  if (trigger === 'agent_block')
    return { label: 'auto', cls: 'border-purple-500/25 bg-purple-500/10 text-purple-300' };
  return { label: 'finalize', cls: 'border-gray-600/40 bg-gray-700/30 text-gray-300' };
}

function statusVisual(status: any) {
  if (status === 'succeeded' || status === 'ready_to_push' || status === 'pushed') {
    return {
      Icon: CheckCircle2,
      cls: 'text-emerald-400',
      label: status === 'succeeded' ? 'passed' : status,
    };
  }
  if (status === 'failed' || status === 'timed_out' || status === 'infra_error') {
    return { Icon: XCircle, cls: 'text-red-400', label: status };
  }
  if (status === 'disputed') {
    return { Icon: CircleAlert, cls: 'text-rose-400', label: 'disputed' };
  }
  if (status === 'cancelled') {
    return { Icon: CircleDashed, cls: 'text-gray-500', label: 'cancelled' };
  }
  return { Icon: Loader2, cls: 'text-amber-400 animate-spin', label: status };
}

function durationFromTimes(started: any, ended: any) {
  if (!started || !ended) return '';
  const sec = Math.max(0, Math.round((ended - started) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function durationLabel(run: any) {
  return durationFromTimes(run.started_at, run.ended_at);
}

function formatStatsDuration(seconds: any) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '-';
  const sec = Math.max(0, Math.round(seconds));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${remMin}m`;
}

function formatRate(rate: any) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '-';
  return `${Math.round(rate * 100)}%`;
}

function rateDetail(numerator: any, denominator: any, empty = '-') {
  if (!denominator) return empty;
  return `${numerator || 0} / ${denominator}`;
}

function StatsCell({ label, value, detail }: any) {
  return (
    <div className="min-w-0 rounded-lg border border-gray-700/60 bg-gray-900/40 px-3 py-2">
      <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className="text-base font-semibold text-gray-100 tabular-nums">{value}</div>
      {detail && <div className="text-[11px] text-gray-600 tabular-nums">{detail}</div>}
    </div>
  );
}

function StatsRangeControl({ range, onRangeChange }: any) {
  const ranges = [
    { value: 'all', label: 'All time' },
    { value: '24h', label: 'Last 24 hours' },
  ];
  return (
    <div className="inline-flex rounded-lg border border-gray-700 bg-gray-900/50 p-0.5">
      {ranges.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={range === option.value}
          onClick={() => onRangeChange(option.value)}
          className={`px-2.5 py-1 text-[11px] rounded-md transition-colors ${
            range === option.value
              ? 'bg-gray-700 text-gray-100 shadow-sm'
              : 'text-gray-500 hover:text-gray-300'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function RunnerStats({ stats, range, onRangeChange }: any) {
  if (stats === undefined) {
    return (
      <div className="border-t border-gray-700/70 pt-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-gray-500 flex items-center gap-1.5">
            <Loader2 size={12} className="animate-spin" /> Loading CI stats...
          </p>
          <StatsRangeControl range={range} onRangeChange={onRangeChange} />
        </div>
      </div>
    );
  }
  if (stats === null) {
    return (
      <div className="border-t border-gray-700/70 pt-4" data-testid="ci-run-stats-unavailable">
        <div className="flex items-center justify-between gap-3">
          <h4 className="text-sm font-medium text-gray-300 flex items-center gap-1.5">
            <BarChart3 size={14} className="text-gray-500" />
            Stats
          </h4>
          <StatsRangeControl range={range} onRangeChange={onRangeChange} />
        </div>
        <span className="mt-1 block text-[11px] text-amber-300">unavailable</span>
      </div>
    );
  }
  const overall = stats.overall || {};
  const tests = Array.isArray(stats.tests) ? stats.tests : [];
  return (
    <div className="border-t border-gray-700/70 pt-4 space-y-3" data-testid="ci-run-stats">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h4 className="text-sm font-medium text-gray-300 flex items-center gap-1.5">
            <BarChart3 size={14} className="text-gray-500" />
            Stats
          </h4>
          {stats.ci_config?.error && (
            <span className="text-[11px] text-amber-300 truncate" title={stats.ci_config.error}>
              ci.yaml unavailable
            </span>
          )}
        </div>
        <StatsRangeControl range={range} onRangeChange={onRangeChange} />
      </div>

      <div>
        <div className="text-xs font-medium text-gray-400 mb-2">Overall</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <StatsCell
            label="Avg duration"
            value={formatStatsDuration(overall.average_seconds)}
            detail={rateDetail(overall.total_runs, overall.total_runs, 'no completed runs')}
          />
          <StatsCell
            label="Failure rate"
            value={formatRate(overall.failure_rate)}
            detail={rateDetail(overall.failed_runs, overall.total_runs, '0 / 0 runs')}
          />
          <StatsCell
            label="Infra errors"
            value={formatRate(overall.infra_error_rate)}
            detail={rateDetail(overall.infra_errors, overall.total_errors, '0 / 0 errors')}
          />
        </div>
      </div>

      <div>
        <div className="text-xs font-medium text-gray-400 mb-2">Jobs</div>
        {tests.length === 0 ? (
          <p className="text-xs text-gray-600 italic">No jobs in ci.yaml yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-gray-700/60">
            <table className="w-full text-left text-xs">
              <thead className="bg-gray-900/70 text-[10px] uppercase tracking-wide text-gray-500">
                <tr>
                  <th className="font-medium py-2 pl-3 pr-4">Job</th>
                  <th className="font-medium py-2 px-3 text-right whitespace-nowrap">Runs</th>
                  <th className="font-medium py-2 px-3 text-right whitespace-nowrap">Avg</th>
                  <th className="font-medium py-2 px-3 text-right whitespace-nowrap">Failures</th>
                  <th className="font-medium py-2 pl-3 pr-3 text-right whitespace-nowrap">Infra</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800/80 bg-gray-950/20">
                {tests.map((test: any) => (
                  <tr key={`${test.job_id}-${test.matrix_key}`} className="hover:bg-gray-900/50">
                    <td className="py-2.5 pl-3 pr-4 min-w-48">
                      <div className="font-mono text-gray-200 truncate">{test.name}</div>
                      {test.matrix_key && test.matrix_key !== 'default' && (
                        <div className="mt-0.5 text-[10px] text-gray-600 font-mono truncate">
                          {test.matrix_key}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 tabular-nums text-gray-400 text-right whitespace-nowrap">
                      {test.total_runs || 0}
                    </td>
                    <td className="py-2.5 px-3 tabular-nums text-gray-300 text-right whitespace-nowrap">
                      {formatStatsDuration(test.average_seconds)}
                    </td>
                    <td className="py-2.5 px-3 tabular-nums text-gray-400 text-right whitespace-nowrap">
                      <span className={test.failed_runs > 0 ? 'text-red-300' : 'text-gray-400'}>
                        {formatRate(test.failure_rate)}
                      </span>
                      <span className="text-gray-600 ml-1.5">
                        ({rateDetail(test.failed_runs, test.total_runs, '0 / 0')})
                      </span>
                    </td>
                    <td className="py-2.5 pl-3 pr-3 tabular-nums text-gray-400 text-right whitespace-nowrap">
                      <span className={test.infra_errors > 0 ? 'text-amber-300' : 'text-gray-400'}>
                        {formatRate(test.infra_error_rate)}
                      </span>
                      <span className="text-gray-600 ml-1.5">
                        ({rateDetail(test.infra_errors, test.total_errors, '0 / 0')})
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// Step names are often emitted fully-qualified ("unit / default / test").
// Inside a job's block the job + shard are already the header, so strip that
// leading context to leave just the step ("test").
function shortStepName(name: any, job: any) {
  if (!name || !job) return name || '';
  // Try the most-specific prefix first so "job / matrix / step" collapses to
  // "step" (names embed the matrix key even when it's "default").
  const prefixes = [];
  if (job.matrix_key) prefixes.push(`${job.job_id} / ${job.matrix_key} / `);
  prefixes.push(`${job.job_id} / `);
  for (const p of prefixes) {
    if (name.startsWith(p)) return name.slice(p.length);
  }
  return name;
}

// Reassemble the real Run -> Job -> Steps hierarchy. Steps carry job_id +
// matrix_key; we bucket them under their parent job so a matrix run reads as
// "job (shard) -> its steps" instead of one flat repeated step pile. Steps
// whose job_id matches no job row (legacy / null job_id) come back as
// `orphan`; when there's exactly one job we fold them into it.
export function groupStepsByJob(jobs: any, steps: any) {
  const key = (jid: any, mk: any) => `${jid ?? ''}::${mk ?? ''}`;
  const byKey = new Map<string, any[]>();
  for (const s of steps || []) {
    const k = key(s.job_id, s.matrix_key);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)!.push(s);
  }
  const used = new Set<string>();
  const groups = (jobs || []).map((job: any) => {
    const k = key(job.job_id, job.matrix_key);
    used.add(k);
    return { job, steps: byKey.get(k) || [] };
  });
  const orphan: any[] = [];
  for (const [k, list] of byKey) {
    if (!used.has(k)) orphan.push(...list);
  }
  // Single-job run with unkeyed steps: attach them to the one job.
  if (orphan.length > 0 && groups.length === 1 && groups[0].steps.length === 0) {
    groups[0].steps = orphan.splice(0, orphan.length);
  }
  return { groups, orphan };
}

// Map a job/step `state` to its status glyph. The runner writes states as
// `queued | running | passed | failed | skipped` (see job-runner.ts /
// step-runner.ts); `success`/`failure`/`timeout` are accepted as legacy
// aliases so older rows still render correctly. A passed step shows a green
// check and a failed one a red X — without this mapping both fell through to
// the gray dashed circle, making finished jobs look like they never ran.
function jobStateIcon(state: any) {
  if (state === 'passed' || state === 'success')
    return <CheckCircle2 size={12} className="text-emerald-400" aria-label="passed" />;
  if (state === 'failed' || state === 'failure' || state === 'timeout')
    return <XCircle size={12} className="text-red-400" aria-label="failed" />;
  if (state === 'running')
    return <Loader2 size={12} className="text-amber-400 animate-spin" aria-label="running" />;
  if (state === 'skipped')
    return <CircleDashed size={12} className="text-gray-500" aria-label="skipped" />;
  if (state === 'not_selected')
    return <CircleDashed size={12} className="text-gray-600" aria-label="not selected" />;
  return <CircleDashed size={12} className="text-gray-500" aria-label="pending" />;
}

export function formatCiStepLogLine(line: any) {
  if (line == null) return '';
  if (typeof line === 'string') return line;
  if (typeof line.text === 'string') return line.text;
  if (typeof line.data === 'string') return line.data;
  if (typeof line.line === 'string') return line.line;
  if (typeof line.message === 'string') return line.message;
  try {
    return JSON.stringify(line);
  } catch {
    return String(line);
  }
}

function StepLog({ projectId, runId, step }: any) {
  const [lines, setLines] = useState<any>(null);
  const [formalTrace, setFormalTrace] = useState<FormalTrace | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  useEffect(() => {
    api
      .getFinalizeStepOutput(projectId, runId, step.step_index)
      .then((d: any) => {
        setLines(Array.isArray(d?.lines) ? d.lines : []);
        setFormalTrace(isFormalTraceView(d?.formal_trace) ? d.formal_trace : null);
      })
      .catch(() => setLines([]));
  }, [projectId, runId, step.step_index]);
  if (lines === null) {
    return <p className="text-[11px] text-gray-500 py-1 pl-6">Loading log…</p>;
  }
  if (formalTrace && !showRaw) {
    return (
      <div className="ml-6 py-1">
        <FormalTraceView trace={formalTrace} onShowRawLog={() => setShowRaw(true)} />
      </div>
    );
  }
  if (lines.length === 0) {
    return <p className="text-[11px] text-gray-600 italic py-1 pl-6">No output captured.</p>;
  }
  return (
    <pre className="text-[11px] font-mono text-gray-400 bg-gray-950/60 rounded-lg p-2 ml-6 max-h-72 overflow-auto">
      {lines.map(formatCiStepLogLine).join('\n')}
    </pre>
  );
}

export function RunRow({ projectId, run, onRerun = null, onStop = null }: any) {
  const [expanded, setExpanded] = useState(false);
  const [steps, setSteps] = useState<any>(null);
  const [openStep, setOpenStep] = useState<any>(null);
  const [stopping, setStopping] = useState(false);
  // Per-job resource high-water marks (peak mem / CPU), keyed by job+matrix.
  const [resources, setResources] = useState<any>(null);
  const { Icon, cls, label } = statusVisual(run.status);
  const trig = triggerBadge(run.trigger_source);
  // A run is re-runnable only once it has fully settled. Gating on
  // !runHasWorkInFlight(run) (not just run.status) closes the same
  // partial-failure window the stop button addresses: a shard failure flips a
  // push run's status to `failed` while other shards are still queued/running,
  // and exposing rerun then would let a duplicate CI run start before the
  // current one actually stops or settles.
  const rerunnable =
    typeof onRerun === 'function' &&
    (run.trigger_source === 'git_push' || run.trigger_source === 'pr_push') &&
    !runHasWorkInFlight(run);
  // A run is stoppable while it is still doing work — either its own status is
  // non-terminal, or the run-level status already flipped to a terminal value
  // (e.g. `failed` from one red shard) but other jobs are still running. As
  // long as tests are running there must be a way to terminate them.
  const stoppable = typeof onStop === 'function' && runHasWorkInFlight(run);
  const selection = readTestSelection(run);
  const selectionChip = selectionChipLabel(selection);

  useEffect(() => {
    if (!expanded || steps) return;
    api
      .getCiRunDetail(projectId, run.id)
      .then((d: any) => setSteps(Array.isArray(d?.steps) ? d.steps : []))
      .catch(() => setSteps([]));
  }, [expanded, steps, projectId, run.id]);

  // Nest steps under their parent job (Run -> Job -> Steps). Until steps load
  // we still show the job headers from run.jobs so the run isn't blank.
  const { groups, orphan } = groupStepsByJob(run.jobs, steps || []);

  useEffect(() => {
    if (!expanded || resources) return;
    api
      .getFinalizeRunResources(projectId, run.id)
      .then((d: any) => {
        const map: Record<string, any> = {};
        for (const j of d?.jobs || []) map[jobResourceKey(j.job_name, j.matrix_key)] = j;
        setResources(map);
      })
      .catch(() => setResources({}));
  }, [expanded, resources, projectId, run.id]);

  return (
    <div className="border border-gray-700/60 rounded-lg bg-gray-900/40">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-gray-900/70 transition-colors rounded-lg"
        data-testid={`ci-run-${run.id}`}
      >
        {expanded ? (
          <ChevronDown size={13} className="text-gray-500 flex-shrink-0" />
        ) : (
          <ChevronRight size={13} className="text-gray-500 flex-shrink-0" />
        )}
        <Icon size={15} className={`${cls} flex-shrink-0`} />
        <span className={`text-[10px] px-1.5 py-0.5 rounded border flex-shrink-0 ${trig.cls}`}>
          {trig.label}
        </span>
        <span className="text-sm text-gray-200 truncate">
          {run.session_title ? (
            <>
              <span title={run.branch}>{run.session_title}</span>
              <code className="text-[11px] text-gray-500 font-mono ml-2">
                {(run.head_sha || '').slice(0, 8)}
              </code>
            </>
          ) : (
            <>
              {run.branch}
              <code className="text-[11px] text-gray-500 font-mono ml-2">
                {(run.head_sha || '').slice(0, 8)}
              </code>
            </>
          )}
        </span>
        {selectionChip && (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded border border-sky-800/60 bg-sky-950/40 text-sky-300 flex-shrink-0"
            title={forcedFullLabel(selection) ?? 'Dynamic test selection'}
            data-testid={`ci-run-selection-${run.id}`}
          >
            {selectionChip}
          </span>
        )}
        {run.failure_reason && (
          <span
            className="text-[11px] text-red-400/80 truncate"
            title={describeFinalizeFailureReason(run.failure_reason) || undefined}
          >
            {run.failure_reason}
          </span>
        )}
        <span className="ml-auto flex items-center gap-3 flex-shrink-0 text-xs text-gray-600 tabular-nums">
          <span className={cls.replace(' animate-spin', '')}>{label}</span>
          <span>{durationLabel(run)}</span>
          <span>{relativePrTime(new Date(run.started_at).toISOString())}</span>
          {stoppable && (
            <span
              role="button"
              tabIndex={stopping ? -1 : 0}
              aria-disabled={stopping}
              onClick={(e: any) => {
                e.stopPropagation();
                if (stopping) return;
                setStopping(true);
                Promise.resolve(onStop(run)).finally(() => setStopping(false));
              }}
              onKeyDown={(e: any) => {
                if ((e.key === 'Enter' || e.key === ' ') && !stopping) {
                  e.stopPropagation();
                  setStopping(true);
                  Promise.resolve(onStop(run)).finally(() => setStopping(false));
                }
              }}
              title="Stop all — terminate every job in this run"
              data-testid={`ci-run-stop-${run.id}`}
              className={`p-1 rounded text-gray-500 transition-colors ${
                stopping ? 'opacity-50 cursor-default' : 'hover:text-red-400 cursor-pointer'
              }`}
            >
              {stopping ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Square size={12} className="fill-current" />
              )}
            </span>
          )}
          {rerunnable && (
            <span
              role="button"
              tabIndex={0}
              onClick={(e: any) => {
                e.stopPropagation();
                onRerun(run);
              }}
              onKeyDown={(e: any) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  onRerun(run);
                }
              }}
              title="Re-run all jobs against this commit"
              data-testid={`ci-run-rerun-${run.id}`}
              className="p-1 rounded text-gray-500 hover:text-gray-200 transition-colors cursor-pointer"
            >
              <RefreshCw size={12} />
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-gray-700/60 px-3 py-2 space-y-2">
          <TestSelectionManifest selection={selection} testIdPrefix={`ci-run-${run.id}`} />
          {groups.length === 0 && steps === null && (
            <p className="text-[11px] text-gray-500 flex items-center gap-1.5">
              <Loader2 size={11} className="animate-spin" /> Loading jobs…
            </p>
          )}
          {groups.map(({ job, steps: jobSteps }: any) => {
            const resBadge = resourceBadgeText(
              resources?.[jobResourceKey(job.job_id, job.matrix_key)],
            );
            const jobDur = durationFromTimes(job.started_at, job.ended_at);
            const selectionEntry =
              job.state === 'not_selected'
                ? findSelectionInstance(selection, job.job_id, job.matrix_key)
                : null;
            const notSelected = job.state === 'not_selected';
            return (
              <div
                key={`${job.job_id}-${job.matrix_key}`}
                className={`rounded-lg border border-gray-800/70 bg-gray-900/30 ${
                  notSelected ? 'opacity-60' : ''
                }`}
                data-testid={`ci-run-job-${job.job_id}-${job.matrix_key || 'default'}`}
                data-state={job.state}
              >
                <div className="flex items-center gap-2 px-2.5 py-1.5 text-xs text-gray-200">
                  {jobStateIcon(job.state)}
                  <code className="font-mono">{job.job_id}</code>
                  {job.matrix_key && job.matrix_key !== 'default' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded border border-gray-700 bg-gray-800/60 text-gray-400">
                      {job.matrix_key}
                    </span>
                  )}
                  <span className="ml-auto flex items-center gap-2.5 tabular-nums text-gray-500">
                    {resBadge && <span title="Peak host memory · CPU">{resBadge}</span>}
                    {job.exit_code !== null && job.exit_code !== 0 && (
                      <span className="text-red-400/80">exit {job.exit_code}</span>
                    )}
                    {jobDur && <span>{jobDur}</span>}
                  </span>
                </div>
                {notSelected && (
                  <p
                    className="px-2.5 pb-1.5 text-[11px] text-gray-500"
                    data-testid="ci-run-job-not-selected-reason"
                  >
                    not selected ·{' '}
                    {selectionEntry ? selectionInstanceReason(selectionEntry) : NOT_SELECTED_REASON}
                  </p>
                )}
                {jobSteps.length > 0 && (
                  <div className="border-t border-gray-800/70 px-2.5 py-1 space-y-0.5">
                    {jobSteps.map((s: any) => {
                      const stepDur = durationFromTimes(s.started_at, s.ended_at);
                      return (
                        <div key={s.step_index}>
                          <button
                            type="button"
                            onClick={() =>
                              setOpenStep(openStep === s.step_index ? null : s.step_index)
                            }
                            className="w-full flex items-center gap-2 py-0.5 text-[11px] text-gray-400 hover:text-gray-200 transition-colors text-left"
                            data-testid={`ci-run-step-${run.id}-${s.step_index}`}
                          >
                            {jobStateIcon(s.state)}
                            <span className="truncate">{shortStepName(s.name, job)}</span>
                            {stepDur && (
                              <span className="ml-auto tabular-nums text-gray-600">{stepDur}</span>
                            )}
                          </button>
                          {openStep === s.step_index && (
                            <StepLog projectId={projectId} runId={run.id} step={s} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          {steps !== null && orphan.length > 0 && (
            <div className="rounded-lg border border-gray-800/70 bg-gray-900/30">
              <div className="px-2.5 py-1.5 text-[11px] text-gray-500">Other steps</div>
              <div className="border-t border-gray-800/70 px-2.5 py-1 space-y-0.5">
                {orphan.map((s: any) => {
                  const stepDur = durationFromTimes(s.started_at, s.ended_at);
                  return (
                    <div key={s.step_index}>
                      <button
                        type="button"
                        onClick={() => setOpenStep(openStep === s.step_index ? null : s.step_index)}
                        className="w-full flex items-center gap-2 py-0.5 text-[11px] text-gray-400 hover:text-gray-200 transition-colors text-left"
                        data-testid={`ci-run-step-${run.id}-${s.step_index}`}
                      >
                        {jobStateIcon(s.state)}
                        <span className="truncate">{s.name}</span>
                        {stepDur && (
                          <span className="ml-auto tabular-nums text-gray-600">{stepDur}</span>
                        )}
                      </button>
                      {openStep === s.step_index && (
                        <StepLog projectId={projectId} runId={run.id} step={s} />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {steps !== null && groups.length === 0 && orphan.length === 0 && (
            <p className="text-[11px] text-gray-600 italic">No jobs recorded for this run.</p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * What Finalize does when main moves onto files this branch also touches
 * while review and checks run, and how a PR that waited while main moved
 * clears the merge-time check. Mirrors `server/finalize/base-drift-policy.ts`.
 */
export function BaseDriftSettings({ value, onSave, saving }: any) {
  const mode = baseDriftMode(value);
  const stored = baseDriftFormFromSettings(value);
  const [form, setForm] = useState<BaseDriftForm>(stored);
  const storedKey = JSON.stringify(stored);

  useEffect(() => setForm(JSON.parse(storedKey)), [storedKey]);

  const dirty = baseDriftFormDirty(form, value);
  const autoUpdate = value?.autoUpdatePrs === true;

  return (
    <div className="space-y-2" data-testid="base-drift-settings">
      <div>
        <span className="text-sm text-gray-200">
          When main changes the same files during checks
        </span>
        <p className="text-xs text-gray-500">
          Finalize normally rebases and re-runs review and every job, because the earlier results
          were checked against older code. The same check runs again when a PR merges.
        </p>
      </div>
      <select
        value={mode}
        disabled={saving}
        onChange={(e) => onSave({ mode: e.target.value })}
        data-testid="base-drift-mode"
        className="w-full bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-xs text-gray-200 disabled:opacity-50"
      >
        {BASE_DRIFT_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      {mode === 'off' && (
        <p className="text-xs text-amber-400/80">
          Changes that only break in combination with main can merge. The next Finalize that rebases
          will see the failure.
        </p>
      )}
      {mode !== 'off' && (
        <div className="space-y-2">
          {mode === 'fast' && (
            <label className="block text-xs">
              <span className="text-gray-300">Jobs that keep their earlier result</span>
              <input
                type="text"
                value={form.reuseText}
                disabled={saving}
                onChange={(e) => setForm((f) => ({ ...f, reuseText: e.target.value }))}
                placeholder="e2e"
                data-testid="base-drift-reuse-jobs"
                className="mt-1 w-full bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-gray-200 disabled:opacity-50"
              />
              <span className="text-gray-500">
                Job ids from ci.yaml, comma separated. Jobs that .agent-hub/base-drift.yaml shows
                main cannot affect are kept too.
              </span>
            </label>
          )}
          {mode === 'fast' && (
            <label className="block text-xs">
              <span className="text-gray-300">
                Always re-run everything when these paths overlap
              </span>
              <input
                type="text"
                value={form.hazardText}
                disabled={saving}
                onChange={(e) => setForm((f) => ({ ...f, hazardText: e.target.value }))}
                data-testid="base-drift-hazard-paths"
                className="mt-1 w-full bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-gray-200 disabled:opacity-50"
              />
              <span className="text-gray-500">
                Globs, comma separated. A file changed on both main and this branch also triggers a
                full re-run.
              </span>
            </label>
          )}
          <label className="block text-xs">
            <span className="text-gray-300">Merge checks</span>
            <input
              type="text"
              value={form.mergeCheckText}
              disabled={saving}
              onChange={(e) => setForm((f) => ({ ...f, mergeCheckText: e.target.value }))}
              placeholder="backend-checks"
              data-testid="base-drift-merge-check-jobs"
              className="mt-1 w-full bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-gray-200 disabled:opacity-50"
            />
            <span className="text-gray-500">{MERGE_CHECK_HINT}</span>
          </label>
          <button
            type="button"
            disabled={saving || !dirty}
            onClick={() => onSave(baseDriftListsPatch(form))}
            data-testid="base-drift-save"
            className="px-3 py-1 rounded-lg text-xs bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-40"
          >
            Save
          </button>
          <div className="flex items-center justify-between gap-3 pt-1">
            <div className="flex-1 min-w-0">
              <span className="text-xs text-gray-300">
                Update open PRs when main changes their files
              </span>
              <p className="text-xs text-gray-500">{AUTO_UPDATE_HINT}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoUpdate}
              aria-label="Update open PRs when main changes their files"
              onClick={() => onSave({ autoUpdatePrs: !autoUpdate })}
              disabled={saving}
              data-testid="base-drift-auto-update"
              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
                autoUpdate ? 'bg-emerald-600' : 'bg-gray-600'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                  autoUpdate ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Finalize dynamic test selection. `dynamic` runs only the CI job instances a
 * change needs; the full run on every default-branch merge (CI on push) is the
 * recommended backstop, and the panel warns when it's off. Server 400s render
 * inline under the controls.
 */
export function TestSelectionSettings({ value, ciOnPush, tests, onSave }: any) {
  const stored = testSelectionFormFromSettings(value);
  const listsKey = testSelectionListsKey(value);
  const [form, setForm] = useState(stored);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDefaults, setShowDefaults] = useState(false);

  useEffect(() => setForm((f) => ({ ...f, ...JSON.parse(listsKey) })), [listsKey]);

  const dynamic = stored.mode === 'dynamic';
  const warning = dynamicSelectionWarning(stored.mode, ciOnPush === true);
  const dirty = testSelectionListsDirty(form, value);
  const jobs = alwaysRunJobChoices(tests, form.alwaysRun);

  const save = async (patch: Record<string, unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
    } catch (err) {
      setError(testSelectionSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2" data-testid="test-selection-settings">
      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <span className="text-sm text-gray-200">Dynamic test selection</span>
          <p className="text-xs text-gray-500">
            {dynamic
              ? "Finalize runs only the CI jobs and shards that cover the tests this change needs. Anything it can't map runs in full."
              : 'Finalize runs every CI job. Turn on to run only the jobs and shards a change needs.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={dynamic}
          onClick={() => save({ mode: dynamic ? 'full' : 'dynamic' })}
          disabled={saving}
          data-testid="test-selection-mode-toggle"
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
            dynamic ? 'bg-emerald-600' : 'bg-gray-600'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              dynamic ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>
      {warning && (
        <p className="text-xs text-amber-400/80" data-testid="test-selection-warning">
          {warning}
        </p>
      )}
      <div className="space-y-1 text-xs">
        <span className="text-gray-300">Jobs that always run</span>
        {jobs.length === 0 ? (
          <p className="text-gray-500">No jobs found in .agent-hub/ci.yaml yet.</p>
        ) : (
          <div className="flex flex-wrap gap-1.5" data-testid="test-selection-always-run">
            {jobs.map((job) => {
              const on = form.alwaysRun.includes(job.id);
              return (
                <button
                  key={job.id}
                  type="button"
                  aria-pressed={on}
                  disabled={saving}
                  onClick={() =>
                    setForm((f) => ({ ...f, alwaysRun: toggleAlwaysRunJob(f.alwaysRun, job.id) }))
                  }
                  title={job.configured ? undefined : 'Not in ci.yaml anymore'}
                  data-testid={`test-selection-job-${job.id}`}
                  className={`px-2 py-0.5 rounded-full border font-mono disabled:opacity-50 ${
                    on
                      ? 'bg-emerald-700/40 border-emerald-600 text-emerald-200'
                      : 'bg-gray-900 border-gray-700 text-gray-400'
                  } ${job.configured ? '' : 'line-through'}`}
                >
                  {job.id}
                </button>
              );
            })}
          </div>
        )}
        <p className="text-gray-500">
          Build, lint and typecheck jobs usually belong here. Jobs that don&apos;t write JUnit
          results always run anyway.
        </p>
      </div>
      <label className="block text-xs">
        <span className="text-gray-300">Run everything when these paths change</span>
        <textarea
          value={form.fullRunPathsText}
          disabled={saving}
          onChange={(e) => setForm((f) => ({ ...f, fullRunPathsText: e.target.value }))}
          rows={3}
          placeholder="proto/**"
          data-testid="test-selection-full-run-paths"
          className="mt-1 w-full bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 font-mono text-gray-200 disabled:opacity-50"
        />
        <span className="text-gray-500">
          Globs, one per line. These add to the {DEFAULT_FULL_RUN_PATHS.length} built-in paths.{' '}
        </span>
        <button
          type="button"
          onClick={() => setShowDefaults((v) => !v)}
          data-testid="test-selection-defaults-toggle"
          className="text-blue-400 hover:text-blue-300"
        >
          {showDefaults ? 'Hide built-in paths' : 'Show built-in paths'}
        </button>
      </label>
      {showDefaults && (
        <ul
          className="text-[11px] font-mono text-gray-400 bg-gray-900 rounded-lg px-2 py-1 max-h-40 overflow-y-auto"
          data-testid="test-selection-defaults"
        >
          {DEFAULT_FULL_RUN_PATHS.map((glob) => (
            <li key={glob}>{glob}</li>
          ))}
        </ul>
      )}
      <button
        type="button"
        disabled={saving || !dirty}
        onClick={() => save(testSelectionListsPatch(form))}
        data-testid="test-selection-save"
        className="px-3 py-1 rounded-lg text-xs bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-40"
      >
        Save
      </button>
      {error && (
        <p className="text-xs text-red-400" role="alert" data-testid="test-selection-error">
          {error}
        </p>
      )}
    </div>
  );
}

const PUSH_CONCURRENCY_OPTIONS = [
  { value: 'queue', label: 'Queue after the running one' },
  { value: 'cancel', label: 'Cancel the running one' },
];

/**
 * GitHub-Actions-style `cancel-in-progress` for work a branch push retriggers.
 * Queue keeps only the newest waiting push; cancel stops the running job.
 */
function PushConcurrencySettings({ value, onChange, saving }: any) {
  const rows = [
    { kind: 'ci', label: 'CI' },
    { kind: 'review', label: 'Review' },
  ];
  return (
    <div className="space-y-2" data-testid="push-concurrency-settings">
      <div>
        <span className="text-sm text-gray-200">When a branch gets a new push</span>
        <p className="text-xs text-gray-500">
          A push retriggers CI and the Reviewer agent. Choose what happens to a run still in
          progress for the older commit. Queued pushes collapse to the newest one.
        </p>
      </div>
      {rows.map(({ kind, label }) => (
        <label key={kind} className="flex items-center justify-between gap-3 text-xs">
          <span className="text-gray-300">{label}</span>
          <select
            value={value?.[kind] === 'cancel' ? 'cancel' : 'queue'}
            disabled={saving}
            onChange={(e) => onChange(kind, e.target.value)}
            data-testid={`push-concurrency-${kind}`}
            className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-gray-200 disabled:opacity-50"
          >
            {PUSH_CONCURRENCY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      ))}
    </div>
  );
}

/** Auto-fix toggle + agent picker under "CI on push". Shown only while CI on push is on. */
export function DefaultBranchAutoFixSetting({ project, disabled, onSave }: any) {
  const autoFix = project?.ciOnPush?.autoFix === true;
  const agentId = project?.ciOnPush?.autoFixAgentId || '';
  const agents = defaultBranchFixAgentOptions(project);
  return (
    <div className="space-y-1.5 pl-5" data-testid="default-branch-autofix">
      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <span className="text-sm text-gray-200">{DEFAULT_BRANCH_AUTOFIX_LABEL}</span>
          <p className="text-xs text-gray-500">{DEFAULT_BRANCH_AUTOFIX_HINT}</p>
        </div>
        <button
          onClick={() => onSave({ autoFix: !autoFix })}
          disabled={disabled}
          data-testid="default-branch-autofix-toggle"
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
            autoFix ? 'bg-emerald-600' : 'bg-gray-600'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              autoFix ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>
      {autoFix && (
        <label className="flex items-center gap-2 text-xs text-gray-400">
          Agent
          <select
            value={agentId}
            onChange={(e) => onSave({ autoFixAgentId: e.target.value || null })}
            disabled={disabled}
            data-testid="default-branch-autofix-agent"
            className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-xs text-gray-200"
          >
            <option value="">Default (first dev agent)</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

export default function CiRunsSection({ project, onProjectsChange, showToast }: any) {
  const [runs, setRuns] = useState<any>(null);
  const [stats, setStats] = useState<any>(undefined);
  const [statsRange, setStatsRange] = useState('all');
  const [loading, setLoading] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);
  const pollRef = useRef<any>(null);

  const projectId = project?.id;
  const hosted = project?.gitHost === 'agenthub';
  const ciOnPush = project?.ciOnPush?.enabled === true;
  const ciSpot = project?.finalizeRunner?.spot !== false;
  const [spotChoiceAvailable, setSpotChoiceAvailable] = useState(false);
  const [ciOnPushError, setCiOnPushError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    try {
      const [runsResult, statsResult] = await Promise.allSettled([
        api.getCiRuns(projectId, { limit: 30 }),
        api.getCiRunStats(projectId, { range: statsRange }),
      ]);
      if (runsResult.status === 'fulfilled') {
        setRuns(Array.isArray(runsResult.value?.runs) ? runsResult.value.runs : []);
      } else {
        setRuns([]);
      }
      setStats(statsResult.status === 'fulfilled' ? statsResult.value : null);
    } catch {
      setRuns([]);
      setStats(null);
    } finally {
      setLoading(false);
    }
  }, [projectId, statsRange]);

  useEffect(() => {
    setRuns(null);
    setStats(undefined);
    refresh();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [refresh]);

  // Poll while any run is still in flight so live runs settle without a
  // manual refresh; stop as soon as everything is terminal.
  useEffect(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    const hasLive = (runs || []).some((r: any) => runHasWorkInFlight(r));
    if (hasLive) {
      pollRef.current = setInterval(refresh, 10_000);
    }
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [runs, refresh]);

  useEffect(() => {
    let cancelled = false;
    setSpotChoiceAvailable(false);
    if (!projectId) return undefined;
    // Optional capability probe: any failure just leaves the toggle hidden.
    Promise.resolve()
      .then(() => api.getCiRunnerOptions(projectId))
      .then((res: any) => {
        if (!cancelled) setSpotChoiceAvailable(res?.spotChoiceAvailable === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const allowDiffOnly = project?.finalizeReview?.allowDiffOnly === true;
  const toggleAllowDiffOnly = async () => {
    if (!projectId) return;
    setSavingToggle(true);
    try {
      await api.updateProject(projectId, { finalizeReview: { allowDiffOnly: !allowDiffOnly } });
      if (onProjectsChange) onProjectsChange();
    } catch (err: any) {
      if (showToast) showToast(String(err?.message || err || 'Failed to update'), 'error');
    } finally {
      setSavingToggle(false);
    }
  };

  const toggleCiSpot = async () => {
    if (!projectId) return;
    setSavingToggle(true);
    try {
      await api.updateProject(projectId, { finalizeRunner: { spot: !ciSpot } });
      if (onProjectsChange) onProjectsChange();
    } catch (err: any) {
      if (showToast) showToast(String(err?.message || err || 'Failed to update'), 'error');
    } finally {
      setSavingToggle(false);
    }
  };

  const toggleCiOnPush = async () => {
    if (!projectId) return;
    setSavingToggle(true);
    setCiOnPushError(null);
    try {
      await api.updateProject(projectId, { ciOnPush: { enabled: !ciOnPush } });
      if (onProjectsChange) onProjectsChange();
    } catch (err: any) {
      setCiOnPushError(testSelectionSaveError(err));
    } finally {
      setSavingToggle(false);
    }
  };

  const updateAutoFix = async (patch: Record<string, unknown>) => {
    if (!projectId) return;
    setSavingToggle(true);
    setCiOnPushError(null);
    try {
      await api.updateProject(projectId, { ciOnPush: patch });
      if (onProjectsChange) onProjectsChange();
    } catch (err: any) {
      setCiOnPushError(testSelectionSaveError(err));
    } finally {
      setSavingToggle(false);
    }
  };

  const updatePushConcurrency = async (kind: string, mode: string) => {
    if (!projectId) return;
    setSavingToggle(true);
    try {
      await api.updateProject(projectId, { pushConcurrency: { [kind]: mode } });
      if (onProjectsChange) onProjectsChange();
    } catch (err: any) {
      if (showToast) showToast(String(err?.message || err || 'Failed to update'), 'error');
    } finally {
      setSavingToggle(false);
    }
  };

  // Throws so TestSelectionSettings can show the server's 400 inline.
  const updateTestSelection = async (patch: Record<string, unknown>) => {
    if (!projectId) return;
    await api.updateProject(projectId, { testSelection: patch });
    if (onProjectsChange) onProjectsChange();
  };

  const updateBaseDrift = async (patch: Record<string, unknown>) => {
    if (!projectId) return;
    setSavingToggle(true);
    try {
      await api.updateProject(projectId, { baseDrift: patch });
      if (onProjectsChange) onProjectsChange();
    } catch (err: any) {
      if (showToast) showToast(String(err?.message || err || 'Failed to update'), 'error');
    } finally {
      setSavingToggle(false);
    }
  };

  if (!projectId) return null;

  return (
    <div className="bg-gray-800 rounded-xl p-4 space-y-4" data-testid="ci-runs-section">
      <DefaultBranchHealthBanner
        projectId={projectId}
        refreshKey={defaultBranchHealthRefreshKey(runs)}
      />
      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <span className="text-sm text-gray-200 flex items-center gap-1.5">
            <Zap size={14} className="text-gray-400" />
            CI on push
          </span>
          <p className="text-xs text-gray-500">
            {hosted
              ? 'Run the same jobs when the default branch updates.'
              : 'Run the same jobs on every new default-branch commit. Agent Hub checks GitHub about once a minute, and right away after merges it makes.'}{' '}
            Results appear below. This does not block the merge.
          </p>
          {ciOnPushError && (
            <p className="text-xs text-red-400" role="alert" data-testid="ci-on-push-error">
              {ciOnPushError}
            </p>
          )}
        </div>
        <button
          onClick={toggleCiOnPush}
          disabled={savingToggle}
          data-testid="ci-on-push-toggle"
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
            ciOnPush ? 'bg-emerald-600' : 'bg-gray-600'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              ciOnPush ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      {ciOnPush && (
        <DefaultBranchAutoFixSetting
          project={project}
          disabled={savingToggle}
          onSave={updateAutoFix}
        />
      )}

      {spotChoiceAvailable && (
        <div className="flex items-center justify-between gap-3">
          <div className="flex-1 min-w-0">
            <span className="text-sm text-gray-200 flex items-center gap-1.5">
              <Cloud size={14} className="text-gray-400" />
              Spot runners
            </span>
            <p className="text-xs text-gray-500">
              {ciSpot
                ? 'CI jobs run on Spot instances. Cheaper, but AWS can reclaim one mid-run.'
                : 'CI jobs run on on-demand instances. Costs more, never reclaimed mid-run.'}
            </p>
          </div>
          <button
            onClick={toggleCiSpot}
            disabled={savingToggle}
            data-testid="ci-spot-toggle"
            aria-pressed={ciSpot}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
              ciSpot ? 'bg-emerald-600' : 'bg-gray-600'
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                ciSpot ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <span className="text-sm text-gray-200">Allow diff-only reviews</span>
          <p className="text-xs text-gray-500">
            {allowDiffOnly
              ? 'When the reviewer cannot read the worktree, it reviews the diff alone and the verdict is marked diff-only.'
              : 'When the reviewer cannot read the worktree, the review step fails as an infrastructure problem.'}
          </p>
        </div>
        <button
          onClick={toggleAllowDiffOnly}
          disabled={savingToggle}
          data-testid="finalize-allow-diff-only-toggle"
          aria-pressed={allowDiffOnly}
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
            allowDiffOnly ? 'bg-amber-600' : 'bg-gray-600'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              allowDiffOnly ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      {hosted && (
        <PushConcurrencySettings
          value={project?.pushConcurrency}
          onChange={updatePushConcurrency}
          saving={savingToggle}
        />
      )}

      <BaseDriftSettings
        value={project?.baseDrift}
        onSave={updateBaseDrift}
        saving={savingToggle}
      />

      <TestSelectionSettings
        value={project?.testSelection}
        ciOnPush={ciOnPush}
        tests={stats?.tests}
        onSave={updateTestSelection}
      />

      <RunnerStats
        stats={stats}
        range={statsRange}
        onRangeChange={(nextRange: any) => {
          if (nextRange === statsRange) return;
          setStats(undefined);
          setStatsRange(nextRange);
        }}
      />

      <div className="flex items-center gap-2">
        <h4 className="text-sm font-medium text-gray-300 flex items-center gap-1.5">
          <History size={14} className="text-gray-500" />
          Recent runs
        </h4>
        <button
          type="button"
          onClick={refresh}
          className="ml-auto p-1.5 rounded-lg border border-gray-700 text-gray-400 hover:text-gray-200 hover:border-gray-600 transition-colors"
          title="Refresh"
          data-testid="ci-runs-refresh"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      {loading && runs === null && (
        <p className="text-xs text-gray-500 flex items-center gap-1.5 py-2">
          <Loader2 size={12} className="animate-spin" /> Loading runs…
        </p>
      )}
      {runs && runs.length === 0 && (
        <p className="text-xs text-gray-600 italic py-2">
          No runs yet. Finalize a session{hosted ? ' or enable CI on push' : ''} to see history
          here.
        </p>
      )}
      <div className="space-y-1.5">
        {(runs || []).map((run: any) => (
          <RunRow
            key={run.id}
            projectId={projectId}
            run={run}
            onRerun={async (r: any) => {
              try {
                await api.rerunCiRun(projectId, r.id);
                if (showToast) showToast('Re-run queued.', 'success', 4000);
                setTimeout(() => refresh(), 1500);
              } catch (err: any) {
                if (showToast) showToast(String(err?.message || err), 'error', 6000);
              }
            }}
            onStop={async (r: any) => {
              try {
                await api.cancelFinalizeRun(projectId, r.id);
                if (showToast) showToast('Stopping all jobs…', 'success', 4000);
                setTimeout(() => refresh(), 1500);
              } catch (err: any) {
                if (showToast) showToast(String(err?.message || err), 'error', 6000);
              }
            }}
          />
        ))}
      </div>
    </div>
  );
}
