import type { ReactNode } from 'react';
import {
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  Loader2,
  MinusCircle,
  RotateCcw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  decisionResultLabel,
  describeApproval,
  formatApprovalExpiry,
} from '@shared/utils/approvals';
import type { LaunchStepState, LaunchStepWire } from '@shared/utils/launchRun';
import {
  LAUNCH_STATE_LABELS,
  LAUNCH_STEP_STATE_LABELS,
  LAUNCH_VIEW_COPY,
  launchActorText,
  launchAnsweredText,
  launchAttemptsText,
  launchLimits,
  launchProgressText,
  launchStepLinks,
  type LaunchStepLink,
} from '@shared/utils/launchRunView';
import { limitLabel, limitUseText } from '@shared/utils/projectAutonomySettings';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useLaunchRun, type LaunchRunSource } from '@shared/hooks/useLaunchRun';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import ApprovalActions, { APPROVAL_WS_EVENT } from './ApprovalActions';
import {
  AutonomyPauseButton,
  AutonomyStatusStrip,
  useAutonomyStatus,
} from './ProjectAutonomyStatus';

/** App re-dispatches `launch_run_updated` WS frames on this event. */
export const LAUNCH_RUN_WS_EVENT = 'agenthub:launch-run';

const source: LaunchRunSource = {
  get: (projectId) => api.getLaunchRun(projectId),
  retry: (projectId) => api.retryLaunchRun(projectId),
  approval: (approvalId) => api.getApproval(approvalId),
  subscribe: (listener) => {
    const onEvent = (e: Event) => {
      const { detail } = e as CustomEvent<Record<string, unknown> | null>;
      if (detail) listener(detail);
    };
    for (const name of [LAUNCH_RUN_WS_EVENT, APPROVAL_WS_EVENT]) {
      window.addEventListener(name, onEvent);
    }
    return () => {
      for (const name of [LAUNCH_RUN_WS_EVENT, APPROVAL_WS_EVENT]) {
        window.removeEventListener(name, onEvent);
      }
    };
  },
};

const STEP_ICONS: Record<LaunchStepState, ReactNode> = {
  pending: <Circle size={18} className="text-gray-600" />,
  running: <Loader2 size={18} className="animate-spin text-sky-400" />,
  waiting: <Clock size={18} className="text-amber-400" />,
  done: <CheckCircle2 size={18} className="text-emerald-400" />,
  skipped: <MinusCircle size={18} className="text-gray-500" />,
  failed: <XCircle size={18} className="text-red-400" />,
};

const STATE_TONE = {
  running: 'border-sky-700 text-sky-200',
  waiting: 'border-amber-600 text-amber-200',
  failed: 'border-red-700 text-red-200',
  done: 'border-emerald-700 text-emerald-200',
} as const;

const LINK = 'text-xs text-sky-300 underline-offset-2 hover:text-sky-200 hover:underline';
const CARD = 'rounded-xl border border-gray-800 bg-gray-900/40 p-4';

/**
 * The launch of a project created with the self-running option: its steps, what it waits
 * for, spend and Pause. Renders nothing for any other project.
 */
export default function LaunchRunView({
  project,
  revision,
  onProjectsChange,
  onOpenLink,
  onOpenCosts,
  onOpenCapSettings,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onProjectsChange?: () => void;
  onOpenLink: (link: LaunchStepLink) => void;
  onOpenCosts: () => void;
  onOpenCapSettings: () => void;
}) {
  const launch = useLaunchRun(source, project, revision);
  const autonomy = useAutonomyStatus(project, revision, onProjectsChange);
  useVisibleIntervalRefresh(launch.reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;

  const { run, approval, answered } = launch;
  const failed = launch.failed && (
    <p className="text-sm text-red-400" role="alert" data-testid="launch-load-failed">
      {LAUNCH_VIEW_COPY.failed}{' '}
      <button type="button" className="underline" onClick={() => void launch.reload()}>
        Try again
      </button>
    </p>
  );
  if (!run) return failed || <p className="text-sm text-gray-500">Loading…</p>;

  const waiting = run.waitingOn;
  const limits = launchLimits(autonomy.state);

  const stepRow = (step: LaunchStepWire) => {
    const current = waiting?.step === step.id;
    const attempts = launchAttemptsText(step);
    const links = launchStepLinks(step);
    return (
      <li
        key={step.id}
        className="flex gap-3 px-4 py-3"
        data-testid={`launch-step-${step.id}`}
        data-state={step.state}
      >
        <span className="mt-0.5 shrink-0" aria-hidden="true">
          {STEP_ICONS[step.state]}
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className={step.state === 'pending' ? 'text-gray-500' : 'text-gray-100'}>
              {step.label}
            </span>
            <span className="text-xs text-gray-400">{LAUNCH_STEP_STATE_LABELS[step.state]}</span>
          </div>
          {step.reason && (
            <div className="space-y-0.5 break-words text-xs text-gray-400">
              <p className={step.state === 'failed' ? 'text-red-300' : undefined}>
                {step.reason.text}
              </p>
              {step.reason.detail && <p className="whitespace-pre-wrap">{step.reason.detail}</p>}
            </div>
          )}
          {current && !approval && !answered && (
            <p className="text-xs text-gray-500" data-testid="launch-waiting-for">
              {launchActorText(waiting, autonomy.state)}
            </p>
          )}
          {current && answered && (
            <p className="text-xs text-emerald-300" role="status" data-testid="launch-answered">
              {launchAnsweredText(decisionResultLabel(answered))}
            </p>
          )}
          {attempts && <p className="text-xs text-gray-500">{attempts}</p>}
          {current && approval && (
            <div
              className="space-y-2 rounded-md border border-amber-600/50 bg-amber-950/40 p-3 text-xs"
              data-testid="launch-approval"
            >
              <p className="flex items-start gap-2 text-sm text-amber-50">
                <ShieldAlert size={16} className="mt-0.5 shrink-0 text-amber-400" />
                <span className="min-w-0 break-words">
                  {LAUNCH_VIEW_COPY.approve}: {describeApproval(approval)}{' '}
                  <span className="text-amber-300/70">
                    ({formatApprovalExpiry(approval.expiresAt)})
                  </span>
                </span>
              </p>
              {approval.details && (
                <p className="whitespace-pre-wrap break-words text-amber-100/80">
                  {approval.details}
                </p>
              )}
              <ApprovalActions
                key={approval.id}
                approval={approval}
                onSettled={launch.onSettled}
                testIdPrefix="launch-approval"
              />
            </div>
          )}
          {step.state === 'failed' &&
            (run.canRetry ? (
              <button
                type="button"
                onClick={() => void launch.retry()}
                disabled={launch.busy}
                data-testid="launch-retry"
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RotateCcw size={13} /> {LAUNCH_VIEW_COPY.retry}
              </button>
            ) : (
              <p className="text-xs text-gray-500">{LAUNCH_VIEW_COPY.retryAsk}</p>
            ))}
          {step.state === 'failed' && launch.problem && (
            <p className="text-xs text-red-400" role="alert">
              {launch.problem}
            </p>
          )}
          {links.length > 0 && (
            <div className="flex flex-wrap gap-3">
              {links.map((link) => (
                <button
                  key={link.kind}
                  type="button"
                  className={LINK}
                  onClick={() => onOpenLink(link)}
                  data-testid={`launch-link-${step.id}-${link.kind}`}
                >
                  {link.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="space-y-4" data-testid="launch-run">
      {failed}
      <div className="flex flex-wrap items-center gap-3">
        <span
          className={`rounded-full border px-2.5 py-1 text-xs font-medium ${STATE_TONE[run.state]}`}
          data-testid="launch-state"
        >
          {LAUNCH_STATE_LABELS[run.state]}
        </span>
        <span className="flex-1 text-xs text-gray-400">{launchProgressText(run)}</span>
        <AutonomyPauseButton {...autonomy} showLabel testIdPrefix="launch-autonomy" />
      </div>
      <div className="overflow-hidden rounded-lg empty:hidden">
        <AutonomyStatusStrip
          {...autonomy}
          onOpenSettings={onOpenCapSettings}
          testIdPrefix="launch-autonomy"
        />
      </div>

      {run.liveUrl && (
        <p className={`${CARD} break-words text-sm text-gray-200`} data-testid="launch-live">
          {LAUNCH_VIEW_COPY.live}{' '}
          <a
            href={run.liveUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-emerald-300 underline underline-offset-2"
          >
            {run.liveUrl}
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        </p>
      )}

      <ol
        aria-label={LAUNCH_VIEW_COPY.steps}
        className="divide-y divide-gray-800 rounded-xl border border-gray-800 bg-gray-900/40 text-sm"
      >
        {run.steps.map(stepRow)}
      </ol>

      {limits.length > 0 && (
        <section className={`${CARD} space-y-2 text-sm`} data-testid="launch-spend">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-medium text-gray-200">{LAUNCH_VIEW_COPY.spend}</h3>
            <button type="button" className={LINK} onClick={onOpenCosts}>
              {LAUNCH_VIEW_COPY.costs}
            </button>
          </div>
          {limits.map((limit) => (
            <p key={`${limit.limit}:${limit.window}`} className="text-xs text-gray-400">
              <span className="text-gray-200">{limitLabel(limit)}:</span> {limitUseText(limit)}
            </p>
          ))}
        </section>
      )}
    </div>
  );
}
