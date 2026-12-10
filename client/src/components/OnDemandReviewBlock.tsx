import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ScanSearch, Wand2 } from 'lucide-react';
import {
  askToFixAllOnDemandPrompt,
  askToFixOnDemandPrompt,
  findingLocation,
  onDemandBaseLabel,
  onDemandEngineChoices,
  onDemandResultSummary,
  onDemandReviewNotes,
  onDemandReviewRan,
  parseOnDemandReviewMetadata,
} from '@shared/utils/onDemandReview';
import { engineLabel } from '@shared/utils/engineStartFailure';
import { api } from '../utils/api';

/**
 * Review with another engine, for a review whose engine could not start.
 * The person picks each time, or keeps the pick for the machine; the review
 * never switches engine on its own.
 */
export function OtherEngineChoice({
  sessionId,
  choices,
  machine,
  onPick,
  idPrefix = 'on-demand-review',
  emptyText,
  canRemember = true,
}: {
  sessionId: string;
  choices: string[];
  /** The machine it runs on (a desktop-run session); null: this computer. */
  machine: string | null;
  /** Run with the picked engine; defaults to starting an on-demand review. */
  onPick?: (engine: string, remember: boolean) => Promise<unknown>;
  /** Prefix of the test ids, so each place that shows the picker is addressable. */
  idPrefix?: string;
  /** What to say when no engine can start there. */
  emptyText?: string;
  /** Offer to keep the pick as the machine's reviewer engine (only when the review runs there). */
  canRemember?: boolean;
}) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!choices.length) {
    return (
      <p className="mt-2 text-gray-500" data-testid={`${idPrefix}-no-engines`}>
        {emptyText ?? `No other engine can start on ${machine ?? 'this computer'} either.`}
      </p>
    );
  }
  async function run(engine: string) {
    setBusy(true);
    setError(null);
    try {
      if (onPick) await onPick(engine, remember);
      else await api.startOnDemandReview(sessionId, { engine, rememberEngine: remember });
    } catch (err) {
      setError((err as Error)?.message || 'Could not start the review.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-2" data-testid={`${idPrefix}-other-engine`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-gray-400">Review with another engine:</span>
        {choices.map((engine) => (
          <button
            key={engine}
            type="button"
            disabled={busy}
            onClick={() => void run(engine)}
            className="rounded border border-gray-700 bg-gray-800 px-1.5 py-0.5 text-[11px] text-gray-200 hover:bg-gray-700 disabled:opacity-50"
            data-testid={`${idPrefix}-engine-${engine}`}
          >
            {engineLabel(engine)}
          </button>
        ))}
      </div>
      {machine && canRemember && (
        <label className="mt-1 flex items-center gap-1.5 text-[11px] text-gray-400">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            data-testid={`${idPrefix}-remember-engine`}
          />
          Use it for every review on {machine}
        </label>
      )}
      {error && <p className="mt-1 text-[11px] text-red-300">{error}</p>}
    </div>
  );
}

/**
 * The result note of an on-demand review in the chat: verdict, notes, and each
 * finding with Ask agent to fix, which sends the finding to the session agent.
 * With two or more findings, Fix all sends them all in one message.
 */
export default function OnDemandReviewBlock({
  message,
  onAskAgent,
}: {
  message: { content?: string; metadata?: unknown };
  /** Resolves false (or rejects) when the message was not sent. */
  onAskAgent?: ((text: string) => unknown) | null;
}) {
  const review = useMemo(() => parseOnDemandReviewMetadata(message.metadata), [message.metadata]);
  const [fixAll, setFixAll] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  if (!review) return null;
  const notes = onDemandReviewNotes(review);
  const ran = onDemandReviewRan(review);
  const choices = onDemandEngineChoices(review);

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
          {ran && review.baseBranch ? ` ${onDemandBaseLabel(review)}` : ''}
        </span>
        {onAskAgent && review.findings.length > 1 && (
          <button
            type="button"
            disabled={fixAll === 'sending' || fixAll === 'sent'}
            onClick={async () => {
              setFixAll('sending');
              let ok = false;
              try {
                ok = (await onAskAgent(askToFixAllOnDemandPrompt(review.findings))) !== false;
              } catch {
                ok = false;
              }
              setFixAll(ok ? 'sent' : 'failed');
            }}
            className="ml-auto inline-flex flex-shrink-0 items-center gap-1 rounded border border-sky-800 bg-sky-900/40 px-1.5 py-0.5 text-[11px] text-sky-200 hover:bg-sky-800/60 hover:text-white disabled:opacity-50"
            data-testid="on-demand-review-fix-all"
          >
            <Wand2 size={11} />
            {fixAll === 'sent'
              ? 'Sent'
              : fixAll === 'sending'
                ? 'Sending'
                : `Fix all (${review.findings.length})`}
          </button>
        )}
      </div>
      {fixAll === 'failed' && (
        <p className="mt-1 text-[11px] text-red-300" data-testid="on-demand-review-fix-all-error">
          Not sent: the connection is down. Try again once it is back.
        </p>
      )}
      {notes.map((n) => (
        <p key={n} className="mt-1 text-gray-400">
          {n}
        </p>
      ))}
      {choices && (
        <OtherEngineChoice sessionId={review.sessionId} choices={choices} machine={review.ranOn} />
      )}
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
