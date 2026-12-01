import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Rocket } from 'lucide-react';
import {
  QA_RELEASE_SWEEP_STATUS_LABELS,
  formatTokens,
  releaseSweepCountsText,
  releaseSweepFailures,
  releaseSweepHeading,
  releaseSweepSkipText,
  type QaReleaseSweepWire,
} from '@shared/utils/qaReleaseSweep';
import { api } from '../utils/api';

const STATUS_CLASS: Record<QaReleaseSweepWire['status'], string> = {
  running: 'text-blue-300',
  finished: 'text-gray-300',
  cancelled: 'text-gray-500',
  failed: 'text-red-400',
};

function SweepRow({
  sweep,
  onOpenPlan,
  onOpenCard,
}: {
  sweep: QaReleaseSweepWire;
  onOpenPlan: (planId: string) => void;
  onOpenCard?: (cardId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const failures = releaseSweepFailures(sweep);
  const hasDetail = failures.length > 0 || sweep.skipped.length > 0;
  return (
    <li
      data-testid={`qa-sweep-${sweep.id}`}
      className="border-b border-gray-800 px-3 py-2 last:border-b-0"
    >
      <div className="flex flex-col gap-1 md:flex-row md:items-center md:gap-3">
        <button
          type="button"
          disabled={!hasDetail}
          aria-expanded={open}
          data-testid={`qa-sweep-toggle-${sweep.id}`}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex min-w-0 items-center gap-1 text-left text-sm text-gray-100 disabled:cursor-default"
        >
          {hasDetail ? (
            open ? (
              <ChevronDown size={14} className="shrink-0 text-gray-500" />
            ) : (
              <ChevronRight size={14} className="shrink-0 text-gray-500" />
            )
          ) : (
            <span className="w-3.5 shrink-0" />
          )}
          <span className="truncate">{releaseSweepHeading(sweep)}</span>
        </button>
        <span className={`text-xs ${STATUS_CLASS[sweep.status]}`}>
          {QA_RELEASE_SWEEP_STATUS_LABELS[sweep.status]}
        </span>
        <span className="text-xs text-gray-400" data-testid={`qa-sweep-counts-${sweep.id}`}>
          {releaseSweepCountsText(sweep)}
        </span>
        <span className="text-xs text-gray-500 md:ml-auto">{sweep.createdAt}</span>
        {sweep.planId && (
          <button
            type="button"
            onClick={() => onOpenPlan(sweep.planId!)}
            className="text-xs text-blue-300 hover:text-blue-200"
          >
            Results
          </button>
        )}
      </div>
      {sweep.error && <div className="mt-1 text-xs text-red-400">{sweep.error}</div>}
      {sweep.budgetExhausted && (
        <div className="mt-1 text-xs text-amber-300">
          Stopped at the token budget ({formatTokens(sweep.tokensUsed)} of{' '}
          {formatTokens(sweep.tokenBudget)}).
        </div>
      )}
      {open && (
        <div className="mt-2 flex flex-col gap-2 pl-5 text-xs">
          {failures.length > 0 && (
            <div>
              <div className="mb-1 text-gray-400">Failed</div>
              <ul className="flex flex-col gap-1">
                {failures.map((f) => (
                  <li key={f.caseId} className="flex flex-wrap items-baseline gap-2">
                    <span className="text-red-300">{f.name}</span>
                    {f.actual && <span className="text-gray-400">{f.actual}</span>}
                    {f.findingCardId && onOpenCard && (
                      <button
                        type="button"
                        onClick={() => onOpenCard(f.findingCardId!)}
                        className="text-blue-300 hover:text-blue-200"
                      >
                        Card
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {sweep.skipped.length > 0 && (
            <div>
              <div className="mb-1 text-gray-400">Skipped</div>
              <ul className="flex flex-col gap-0.5 text-gray-400">
                {sweep.skipped.map((s) => (
                  <li key={`${s.featureId}-${s.reason}`}>{releaseSweepSkipText(s)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Release sweeps on the QA page: the latest sweeps with checked / passed /
 * failed / skipped counts, the failed features with their finding cards, and
 * every skipped feature with its reason.
 */
export default function QaReleaseSweepPanel({
  projectId,
  onOpenPlan,
  onOpenCard,
}: {
  projectId: string;
  onOpenPlan: (planId: string) => void;
  onOpenCard?: (cardId: string) => void;
}) {
  const [sweeps, setSweeps] = useState<QaReleaseSweepWire[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const data = await api.listQaReleaseSweeps(projectId, 5);
      if (mine !== seq.current) return;
      setSweeps(data.sweeps);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e instanceof Error ? e.message : 'Failed to load release sweeps');
    }
  }, [projectId]);

  useEffect(() => {
    setSweeps(null);
    void load();
    return () => {
      seq.current += 1;
    };
  }, [load]);

  useEffect(() => {
    const onUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId?: string; action?: string }>).detail;
      if (detail?.projectId && detail.projectId !== projectId) return;
      void load();
    };
    window.addEventListener('qa_update', onUpdate);
    return () => window.removeEventListener('qa_update', onUpdate);
  }, [load, projectId]);

  return (
    <section
      data-testid="qa-release-sweeps"
      className="rounded-lg border border-gray-800 bg-gray-900/40"
    >
      <header className="flex items-center gap-2 border-b border-gray-800 px-3 py-2 text-sm text-gray-300">
        <Rocket size={14} className="text-gray-500" />
        Release sweeps
      </header>
      {error ? (
        <div className="px-3 py-2 text-xs text-red-400">{error}</div>
      ) : sweeps === null ? (
        <div className="px-3 py-2 text-xs text-gray-500">Loading…</div>
      ) : sweeps.length === 0 ? (
        <div className="px-3 py-2 text-xs text-gray-500" data-testid="qa-release-sweeps-empty">
          No release sweeps yet. Turn them on per deploy environment in Settings, and the QA agent
          walks the feature map after each successful deploy.
        </div>
      ) : (
        <ul>
          {sweeps.map((s) => (
            <SweepRow key={s.id} sweep={s} onOpenPlan={onOpenPlan} onOpenCard={onOpenCard} />
          ))}
        </ul>
      )}
    </section>
  );
}
