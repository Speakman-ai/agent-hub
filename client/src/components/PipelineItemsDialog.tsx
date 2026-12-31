import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { api } from '../utils/api';
import { cardShortLabel } from '../utils/kanbanCard';
import { workbenchOverlay } from './codeview/workbenchOverlay';
import { usePipelineItems } from '@shared/hooks/usePipelineMetrics';
import { escapedDefectCardName, escapedDefectReason } from '@shared/utils/escapedDefects';
import type { PipelineItem, PipelineMetrics } from '@shared/utils/pipelineMetrics';
import {
  PIPELINE_ITEMS_EMPTY,
  PIPELINE_ITEMS_TITLES,
  pipelineAgentName,
  pipelineDefects,
  pipelineItemDetail,
  pipelinePeriodLabel,
  truncatedNote,
  type PipelineItemsTarget,
} from '@shared/utils/pipelineFigures';

export interface PipelineLinks {
  onOpenCard?: (projectId: string, cardId: string) => void;
  /** Opens the session at the run, or at its end when there is no run. */
  onOpenRun?: (agentId: string, sessionId: string, runId: string | null) => void;
}

const LINK = 'text-left text-sky-300 hover:underline';

/** The changes, cards or defects behind one pipeline figure. */
export default function PipelineItemsDialog({
  projectId,
  target,
  window: period,
  agents,
  onClose,
  onOpenCard,
  onOpenRun,
}: PipelineLinks & {
  projectId: string;
  target: PipelineItemsTarget;
  window: PipelineMetrics['window'];
  agents?: ReadonlyArray<{ id: string; name?: string }>;
  onClose: () => void;
}) {
  const { list, error } = usePipelineItems(projectId, target, period, api);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const title = PIPELINE_ITEMS_TITLES[target.figure];
  const defects = pipelineDefects(list?.defects ?? []);
  const shown = target.figure === 'escaped_defects' ? defects.length : (list?.items.length ?? 0);
  const more = list && truncatedNote(shown, list.total);

  const cardLink = (cardId: string, name: string) =>
    onOpenCard ? (
      <button type="button" className={LINK} onClick={() => onOpenCard(projectId, cardId)}>
        {name}
      </button>
    ) : (
      <span className="text-gray-200">{name}</span>
    );
  const itemRow = (item: PipelineItem) => {
    const { card, session } = item;
    const label = cardShortLabel(card.card_prefix, card.short_id);
    const detail = pipelineItemDetail(target.figure, item);
    return (
      <li
        key={`${card.id}:${item.pr_url}:${item.merged_at}`}
        data-testid="pipeline-item"
        className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2"
      >
        <div className="min-w-0">
          {cardLink(card.id, label ? `${label} ${card.title}` : card.title)}
          <div className="text-gray-500">
            {detail && <span className="text-gray-300">{detail}. </span>}
            {pipelineAgentName(item.agent_id, agents)}, merged{' '}
            {pipelinePeriodLabel(item.merged_at, 'day')}
            {item.pr_number !== null && ` as #${item.pr_number}`}
          </div>
        </div>
        {session && onOpenRun ? (
          <button
            type="button"
            className={LINK}
            onClick={() => onOpenRun(session.agent_id, session.id, item.run_id)}
          >
            {item.run_id ? 'Open Finalize run' : 'Open session'}
          </button>
        ) : (
          !session && <span className="text-gray-600">Session deleted</span>
        )}
      </li>
    );
  };

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl border border-gray-800 bg-gray-950 text-xs"
      >
        <div className="flex items-start justify-between gap-3 border-b border-gray-800 px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-gray-100">{title}</h2>
            <p className="mt-0.5 text-gray-500">
              {target.agentId !== undefined && `${pipelineAgentName(target.agentId, agents)}. `}
              Merged {pipelinePeriodLabel(period.since, 'day')} to{' '}
              {pipelinePeriodLabel(period.until, 'day')}.
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-100"
          >
            <X size={16} />
          </button>
        </div>
        <div className="overflow-y-auto px-4 py-2">
          {error && <p className="py-2 text-red-300">{error}</p>}
          {!list && !error && <p className="py-2 text-gray-500">Loading…</p>}
          {list && list.total === 0 && (
            <p className="py-2 text-gray-400">{PIPELINE_ITEMS_EMPTY[target.figure]}</p>
          )}
          <ul className="divide-y divide-gray-800">
            {list?.items.map(itemRow)}
            {defects.map((defect) => (
              <li key={defect.key} data-testid="pipeline-defect" className="py-2">
                {defect.cardId ? (
                  cardLink(defect.cardId, defect.name)
                ) : (
                  <span className="text-gray-200">{defect.name}</span>
                )}
                <div className="text-gray-500">{defect.detail}</div>
                {defect.causes.map((link) => (
                  <div key={link.id} className="mt-1 border-l border-gray-700 pl-3">
                    <span className="text-gray-500">Caused by </span>
                    {link.cause.cardTitle === null ? (
                      <span className="text-gray-400">{escapedDefectCardName(link.cause)}</span>
                    ) : (
                      cardLink(link.cause.cardId, escapedDefectCardName(link.cause))
                    )}
                    <div className="text-gray-500">{escapedDefectReason(link)}</div>
                  </div>
                ))}
              </li>
            ))}
          </ul>
          {more && <p className="py-2 text-gray-500">{more}</p>}
        </div>
      </div>
    </div>
  );
}
