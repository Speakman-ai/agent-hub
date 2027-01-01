import { useState } from 'react';
import { Clock, Loader2 } from 'lucide-react';
import { useFinalizeRun, isFinalizeInFlight } from '../../hooks/useFinalizeRun';
import FinalizeStepLogModal from './FinalizeStepLogModal';
import { FinalizeChecksStepList } from './blocks/FinalizeChecksStepList';
import {
  describeFinalizePhaseDetail,
  isWaitingForDiskSpace,
  isWaitingToLand,
} from '@shared/utils/finalizePhaseDetail';
import { readTestSelection } from '@shared/utils/testSelectionDisplay';

/**
 * Live CI progress while a finalize run is in the tasks phase.
 * Shown in the chat scroll between review completion and the persisted
 * finalize_checks_round timeline message (written when the phase ends).
 */
export default function FinalizeChecksLiveBlock({ sessionId, projectId }: any) {
  const { run, steps, phase, status, awaitingChecksFix } = useFinalizeRun({
    sessionId,
    enabled: Boolean(sessionId),
  });
  const [logStep, setLogStep] = useState<any>(null);

  const inFlight = isFinalizeInFlight(status);
  // Active checks phase: status is `running` and we're in (or have rows for)
  // the tasks phase.
  const inChecksPhase =
    status === 'running' && phase !== 'qa' && (phase === 'tasks' || steps.length > 0);
  // First jobs run next to the review, and the others are queued behind them.
  // Without first jobs every row is a settled one of an earlier round.
  const besideReview =
    status === 'reviewing' && steps.some((s: any) => s.state === 'running' || s.state === 'queued');
  // A passed run waiting for others to land keeps the row, also after QA, so
  // the number of runs ahead stays in view.
  const waitingToLand = isWaitingToLand(run?.phase_detail, status);
  // Its checks are next. Any steps are those of an earlier round.
  const waitingForDisk = isWaitingForDiskSpace(run?.phase_detail, status);
  // `awaitingChecksFix` (from the hook) is true only while a fix is being
  // dispatched for a *failed checks round* — i.e. the run entered
  // `dispatching` from the `tasks` phase. Without this the box would vanish
  // for the entire awaiting-fix window even though the round is still in
  // flight. The hook derives this from the pre-dispatch phase rather than the
  // historical step list, so a stale `failed` row from an earlier checks round
  // can't resurrect the box during a later review-phase dispatch.
  const showLiveChecks =
    inFlight &&
    (inChecksPhase || besideReview || awaitingChecksFix || waitingToLand || waitingForDisk);

  if (!showLiveChecks || !run?.id) return null;

  const runningStep = steps.find((s: any) => s.state === 'running');
  // What the run waits on, when it is not the checks themselves.
  const waiting = describeFinalizePhaseDetail(run.phase_detail, status);
  const subtitle = waiting
    ? waiting
    : awaitingChecksFix
      ? 'Fixing failed checks…'
      : runningStep
        ? `${runningStep.name} running…`
        : besideReview
          ? 'The other jobs start after the review'
          : steps.length > 0
            ? 'Running checks…'
            : 'Starting checks…';

  return (
    <>
      <div className="flex justify-center mb-4" data-testid="finalize-checks-live-block">
        <div className="max-w-[95%] sm:max-w-[90%] w-full bg-slate-900/50 border border-indigo-700/40 rounded-xl px-4 py-3">
          <header className="flex items-center gap-2 mb-2">
            {waiting ? (
              <Clock size={14} className="text-slate-400 shrink-0" />
            ) : (
              <Loader2 size={14} className="text-indigo-300 animate-spin shrink-0" />
            )}
            <span className="text-sm font-medium text-slate-200">Checks</span>
            <span className="text-xs text-slate-500">{subtitle}</span>
          </header>
          {!waitingForDisk && (
            <FinalizeChecksStepList
              steps={steps}
              runId={run.id}
              projectId={projectId}
              onOpenLog={setLogStep}
              testIdPrefix="finalize-checks-live"
              selection={readTestSelection(run)}
            />
          )}
        </div>
      </div>

      <FinalizeStepLogModal
        open={Boolean(logStep)}
        projectId={projectId}
        runId={run.id}
        stepIndex={logStep?.index}
        stepName={logStep?.name}
        stepState={logStep?.state}
        onClose={() => setLogStep(null)}
      />
    </>
  );
}
