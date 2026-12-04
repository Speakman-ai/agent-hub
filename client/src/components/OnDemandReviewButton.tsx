import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, ScanSearch, X } from 'lucide-react';
import {
  formatElapsed,
  onDemandResultSummary,
  onDemandReviewAvailability,
  type OnDemandReviewSession,
} from '@shared/utils/onDemandReview';
import { useOnDemandReview } from '../hooks/useOnDemandReview';
import { clientMachineId } from '../utils/clientMachine';
import { isLocalBundledDeployment } from '../utils/auth';

/** How long a finished review's result stays beside the button. */
export const RESULT_SHOWN_MS = 30 * 60_000;

type Props = {
  session: (OnDemandReviewSession & { id?: string | null }) | null | undefined;
  currentUserId: string | null;
  showToast?: (message: string, kind?: string, ms?: number) => void;
  /** Overrides for tests. */
  machineId?: string | null;
  localServer?: boolean;
  now?: () => number;
};

const BUTTON =
  'inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-gray-700 bg-gray-800 px-2 py-0.5 text-[11px] text-gray-300 hover:border-gray-600 hover:bg-gray-700 hover:text-white disabled:opacity-50 disabled:hover:bg-gray-800';

/**
 * Review the session's current changes on this machine, outside Finalize:
 * Review, then Reviewing with elapsed time and Cancel, then the result.
 * Rendered only where the session runs on this machine.
 */
export default function OnDemandReviewButton({
  session,
  currentUserId,
  showToast,
  machineId,
  localServer,
  now = Date.now,
}: Props) {
  const availability = onDemandReviewAvailability(session, {
    surface: 'web',
    currentUserId,
    clientMachineId: machineId !== undefined ? machineId : clientMachineId(),
    localServer: localServer ?? isLocalBundledDeployment(),
  });
  const { review, running, starting, start, cancel } = useOnDemandReview(
    session?.id ?? null,
    availability.show,
  );
  const [tick, setTick] = useState(() => now());
  useEffect(() => {
    if (!running) return undefined;
    setTick(now());
    const timer = setInterval(() => setTick(now()), 1000);
    return () => clearInterval(timer);
  }, [running, now]);

  if (!availability.show) return null;

  const onStart = async () => {
    try {
      await start();
    } catch (err) {
      showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };
  const onCancel = async () => {
    try {
      await cancel();
    } catch (err) {
      showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  if (running && review) {
    return (
      <span className="inline-flex flex-shrink-0 items-center gap-1" data-testid="on-demand-review">
        <span
          className="inline-flex items-center gap-1 rounded-md border border-sky-800 bg-sky-950/40 px-2 py-0.5 text-[11px] text-sky-300"
          data-testid="on-demand-review-progress"
          title="Reviewing the current changes, uncommitted work included. Nothing is committed or pushed."
        >
          <Loader2 size={11} className="animate-spin" />
          Reviewing {formatElapsed(tick - review.startedAt)}
        </span>
        <button
          type="button"
          onClick={onCancel}
          className={BUTTON}
          title="Cancel the review"
          aria-label="Cancel review"
          data-testid="on-demand-review-cancel"
        >
          <X size={11} />
          Cancel
        </button>
      </span>
    );
  }

  const finished =
    review &&
    review.status !== 'running' &&
    review.endedAt &&
    now() - review.endedAt < RESULT_SHOWN_MS
      ? review
      : null;
  const summary = finished ? onDemandResultSummary(finished) : '';
  return (
    <span className="inline-flex flex-shrink-0 items-center gap-1" data-testid="on-demand-review">
      <button
        type="button"
        onClick={onStart}
        disabled={starting || !!availability.disabledReason}
        className={BUTTON}
        title={
          availability.disabledReason ??
          'Review the current changes, uncommitted work included, with the reviewer agent on this computer. Nothing is committed or pushed.'
        }
        data-testid="on-demand-review-start"
      >
        <ScanSearch size={11} className="flex-shrink-0" />
        Review
      </button>
      {finished && summary && (
        <span
          className={`inline-flex max-w-[12rem] items-center gap-1 truncate text-[11px] ${
            finished.status === 'approved'
              ? 'text-emerald-300'
              : finished.status === 'changes_requested' || finished.status === 'failed'
                ? 'text-amber-300'
                : 'text-gray-400'
          }`}
          title={finished.message ?? summary}
          data-testid="on-demand-review-result"
        >
          {finished.status === 'approved' && <CheckCircle2 size={11} className="flex-shrink-0" />}
          <span className="truncate">{summary}</span>
        </span>
      )}
    </span>
  );
}
