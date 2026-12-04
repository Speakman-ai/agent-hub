import { useMemo } from 'react';
import { AlertTriangle, CheckCircle2, ScanSearch, Wand2 } from 'lucide-react';
import {
  askToFixOnDemandPrompt,
  findingLocation,
  onDemandResultSummary,
  parseOnDemandReviewMetadata,
} from '@shared/utils/onDemandReview';

/**
 * The result note of an on-demand review in the chat: verdict, notes, and each
 * finding with Ask agent to fix, which sends the finding to the session agent.
 */
export default function OnDemandReviewBlock({
  message,
  onAskAgent,
}: {
  message: { content?: string; metadata?: unknown };
  onAskAgent?: ((text: string) => void) | null;
}) {
  const review = useMemo(() => parseOnDemandReviewMetadata(message.metadata), [message.metadata]);
  if (!review) return null;
  const notes = [
    review.status === 'failed' || review.status === 'cancelled' || review.status === 'no_changes'
      ? review.message
      : null,
    review.partial
      ? 'Part of the diff was too large to include; the reviewer covered what fit.'
      : null,
    review.changesInProgress
      ? 'The agent was working while this ran, so some changes may have been mid-edit.'
      : null,
    review.baseNote,
  ].filter((n): n is string => !!n);

  return (
    <div
      className="my-2 rounded-lg border border-gray-800 bg-gray-900/60 px-3 py-2 text-xs text-gray-300"
      data-testid="on-demand-review-block"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ScanSearch size={13} className="text-sky-300" />
        <span className="font-medium text-gray-200">On-demand review</span>
        {review.status === 'approved' && (
          <span className="inline-flex items-center gap-1 rounded bg-emerald-900/40 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
            <CheckCircle2 size={12} />
            Approved
          </span>
        )}
        {review.status === 'changes_requested' && (
          <span className="inline-flex items-center gap-1 rounded bg-amber-900/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
            <AlertTriangle size={12} />
            Changes requested
          </span>
        )}
        <span className="text-gray-400" data-testid="on-demand-review-summary">
          {onDemandResultSummary(review)}
          {review.baseBranch ? ` against ${review.baseBranch}` : ''}
        </span>
      </div>
      {notes.map((n) => (
        <p key={n} className="mt-1 text-gray-400">
          {n}
        </p>
      ))}
      {review.findings.length > 0 && (
        <ul className="mt-2 space-y-2">
          {review.findings.map((f) => (
            <li
              key={f.id}
              className="rounded border border-gray-800 bg-gray-950/50 px-2 py-1.5"
              data-testid="on-demand-review-finding"
            >
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-gray-400">
                  {findingLocation(f)}
                  {f.severity != null ? ` · ${f.severity}/10` : ''}
                </span>
                {onAskAgent && (
                  <button
                    type="button"
                    onClick={() => onAskAgent(askToFixOnDemandPrompt(f))}
                    className="inline-flex flex-shrink-0 items-center gap-1 rounded border border-gray-700 bg-gray-800 px-1.5 py-0.5 text-[11px] text-gray-300 hover:bg-gray-700 hover:text-white"
                    data-testid="on-demand-review-ask-fix"
                  >
                    <Wand2 size={11} />
                    Ask agent to fix
                  </button>
                )}
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words">{f.body}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
