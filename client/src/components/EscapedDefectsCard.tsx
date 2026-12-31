import { useState } from 'react';
import { Bug } from 'lucide-react';
import {
  ESCAPED_DEFECT_KIND_LABELS,
  PROPOSED_CASE_NOTE,
  escapedDefectCardName,
  escapedDefectReason,
  type EscapedDefectLink,
} from '@shared/utils/escapedDefects';
import { causeChoices, useEscapedDefects } from '@shared/hooks/useEscapedDefects';
import { api } from '../utils/api';

const ACTION =
  'text-xs text-gray-400 hover:text-gray-200 disabled:cursor-not-allowed disabled:opacity-50';

function subscribe(projectId: string, changed: () => void): () => void {
  const onBoard = (e: Event) => {
    if ((e as CustomEvent).detail?.projectId === projectId) changed();
  };
  window.addEventListener('kanban_update', onBoard);
  window.addEventListener('agenthub:ws_reconnected', changed);
  return () => {
    window.removeEventListener('kanban_update', onBoard);
    window.removeEventListener('agenthub:ws_reconnected', changed);
  };
}

/**
 * On the card of a production problem: the merged cards that may have caused it.
 * On a merged card: the problems traced to it. Nothing for any other card.
 */
export default function EscapedDefectsCard({
  projectId,
  cardId,
  onOpenCard,
}: {
  projectId: string;
  cardId: string;
  onOpenCard: (card: unknown) => void;
}) {
  const defects = useEscapedDefects({ projectId, cardId }, { api, subscribe });
  const { links, busy, choosing, cards, error } = defects;
  const [query, setQuery] = useState('');
  if (!links) return null;
  const { suspectedCauses, escapedDefects, proposedCase } = links;
  if (suspectedCauses.length + escapedDefects.length === 0) return null;

  const row = (link: EscapedDefectLink, side: 'cause' | 'defect') => {
    const card = link[side];
    const removed = link.state === 'removed';
    const open = async () => {
      const target = card.cardId && (await defects.findCard(card.cardId));
      if (target) onOpenCard(target);
    };
    return (
      <li
        key={link.id}
        data-testid="escaped-defect-link"
        className={`rounded-lg border border-gray-800 bg-gray-950/60 px-3 py-2 ${removed ? 'opacity-60' : ''}`}
      >
        {side === 'defect' && card.cardTitle === null ? (
          <p className="text-sm text-gray-200">{link.defect.title}</p>
        ) : (
          <button
            type="button"
            disabled={card.cardTitle === null}
            onClick={() => void open()}
            className={`max-w-full truncate text-left text-sm text-gray-200 enabled:hover:underline ${removed ? 'line-through' : ''}`}
          >
            {escapedDefectCardName(card)}
          </button>
        )}
        <p className="mt-0.5 text-xs text-gray-500">
          {side === 'defect' ? `${ESCAPED_DEFECT_KIND_LABELS[link.defect.kind]}. ` : ''}
          {escapedDefectReason(link)}
        </p>
        <div className="mt-1 flex gap-3">
          {link.state !== 'confirmed' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void defects.confirm(link)}
              className={ACTION}
            >
              {removed ? 'Restore' : 'Confirm'}
            </button>
          )}
          {!removed && (
            <>
              <button
                type="button"
                disabled={busy}
                aria-expanded={choosing === link.id}
                onClick={() => {
                  setQuery('');
                  if (choosing === link.id) defects.stopChoosing();
                  else defects.startChoosing(link);
                }}
                className={ACTION}
              >
                Change cause
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void defects.remove(link)}
                className={ACTION}
              >
                Remove
              </button>
            </>
          )}
        </div>
        {choosing === link.id && (
          <div className="mt-2 rounded-lg border border-gray-700 bg-gray-900 p-2">
            <input
              type="text"
              autoFocus
              aria-label="Search the card that caused it"
              placeholder="Search by title or #number"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="mb-2 w-full rounded border border-gray-700 bg-gray-800 px-2 py-1 text-xs text-white placeholder-gray-600 focus:border-gray-500 focus:outline-none"
            />
            <div className="max-h-40 space-y-1 overflow-y-auto">
              {cards === null ? (
                <p className="px-1 text-xs text-gray-500">Loading cards...</p>
              ) : (
                causeChoices(
                  cards,
                  query,
                  new Set([link.cause.cardId, link.defect.cardId ?? '']),
                ).map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void defects.chooseCause(link, choice.id)}
                    className="w-full truncate rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800"
                  >
                    {choice.short_id ? `#${choice.short_id} ` : ''}
                    {choice.title}
                  </button>
                ))
              )}
            </div>
          </div>
        )}
      </li>
    );
  };

  return (
    <section data-testid="escaped-defects" className="space-y-4">
      {(
        [
          ['Suspected cause', suspectedCauses, 'cause'],
          ['Escaped defect', escapedDefects, 'defect'],
        ] as const
      ).map(([heading, list, side]) =>
        list.length === 0 ? null : (
          <div key={side}>
            <h3 className="mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-gray-500">
              <Bug size={12} aria-hidden="true" />
              {heading}
            </h3>
            <ul className="max-h-80 space-y-2 overflow-y-auto">
              {list.map((link) => row(link, side))}
            </ul>
          </div>
        ),
      )}
      {proposedCase && (
        <div
          data-testid="proposed-defect-case"
          className="rounded-lg border border-amber-500/30 bg-gray-950/60 px-3 py-2"
        >
          <h4 className="text-xs text-amber-300">Proposed acceptance case</h4>
          <p className="mt-1 text-sm text-gray-200">{proposedCase.title}</p>
          <p className="mt-1 whitespace-pre-wrap text-xs text-gray-400">{proposedCase.steps}</p>
          <p className="mt-1 text-xs text-gray-400">Expected: {proposedCase.expected}</p>
          <p className="mt-1 text-xs text-gray-500">{PROPOSED_CASE_NOTE}</p>
          <div className="mt-1 flex gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void defects.addProposed(proposedCase.linkId)}
              className={ACTION}
            >
              Add to acceptance cases
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void defects.dismissProposed(proposedCase.linkId)}
              className={ACTION}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}
    </section>
  );
}
