import { AlertTriangle, CircleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { parseFinalizeTimelineKind } from '../../../utils/finalizeTimeline';
import {
  DISK_WAIT_TITLE,
  parseReviewDecision,
  STUCK_REVIEW_TITLE,
  type ReviewDecision,
} from '@shared/utils/finalizeTimeline';
import { api } from '../../../utils/api';
import { relativeTime } from '../../../utils/time';

/** The ways on from a review that waits for a person, as buttons. */
function ReviewDecisionActions({ decision }: { decision: ReviewDecision }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { kind, sessionId, runId } = decision;
  const options =
    decision.kind === 'stuck-review'
      ? decision.options.map((o) => ({
          ...o,
          send: () => api.chooseStuckReview(sessionId, runId, o.choice),
        }))
      : decision.options.map((o) => ({
          ...o,
          send: () => api.ruleOnDispute(sessionId, runId, o.choice),
        }));
  const done = options.find((o) => o.choice === (decision.choice ?? chosen));
  if (done) {
    return <p className="text-[12px] text-amber-200/80 mt-2">{done.doneText}</p>;
  }
  const choose = async (option: (typeof options)[number]) => {
    setBusy(true);
    setError(null);
    try {
      await option.send();
      setChosen(option.choice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2">
      <div className="flex flex-wrap gap-2">
        {options.map((c) => (
          <button
            key={c.choice}
            type="button"
            disabled={busy}
            onClick={() => void choose(c)}
            className="rounded-lg border border-amber-700/60 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-900/40 disabled:opacity-50"
            data-testid={`${kind}-${c.choice}`}
          >
            {c.label}
          </button>
        ))}
      </div>
      {error ? (
        <p role="alert" className="text-[12px] text-red-300 mt-1">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Renders the notices that Finalize is held up: `finalize_disk_wait` (the Hub's
 * disk is full; the run goes on by itself), and the review notices that stop it for a human:
 * `finalize_review_stalled` (reviewer engine timed out / quota-dead, an infra
 * stall), `finalize_review_not_converging` (the reviewer kept requesting
 * changes; with a `decision`, the person picks how to go on) and `finalize_review_disputed` (the reviewer upheld findings the
 * agent disputed; the person drops them or has them fixed) — as a styled Finalize row instead of the generic italic
 * system fallback.
 *
 * The server already writes the full plain-English explanation into
 * `message.content`, so this block just frames it. Amber = paused / needs the
 * user, distinct from the red terminal-failure block.
 */
export default function FinalizeReviewNoticeBlock({ message }: any) {
  const content = typeof message?.content === 'string' ? message.content : '';
  const kind = parseFinalizeTimelineKind(message?.metadata);
  const disputed = kind === 'finalize_review_disputed';
  const decision = useMemo(() => parseReviewDecision(message?.metadata), [message?.metadata]);
  const Icon = disputed ? CircleAlert : AlertTriangle;
  return (
    <div className="flex justify-center mb-4" data-testid="finalize-review-notice-block">
      <div className="max-w-[95%] sm:max-w-[80%] w-full border rounded-xl px-4 py-3 border-amber-700/40 bg-amber-950/20">
        <div className="flex items-center gap-2">
          <Icon className="w-4 h-4 shrink-0 text-amber-300" />
          <p className="text-sm font-medium text-amber-300">
            {disputed
              ? 'Review disputed: needs your decision'
              : decision
                ? STUCK_REVIEW_TITLE
                : kind === 'finalize_disk_wait'
                  ? DISK_WAIT_TITLE
                  : 'Finalize paused'}
          </p>
        </div>
        {content ? (
          <p className="text-[12px] text-amber-200/80 mt-1 whitespace-pre-wrap">{content}</p>
        ) : null}
        {decision ? <ReviewDecisionActions decision={decision} /> : null}
        {message?.created_at ? (
          <div className="text-[11px] text-gray-600 mt-1.5">{relativeTime(message.created_at)}</div>
        ) : null}
      </div>
    </div>
  );
}
