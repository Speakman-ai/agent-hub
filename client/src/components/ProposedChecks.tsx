import { useCallback, useEffect, useState } from 'react';
import { Check, Loader2, MessageSquare, ShieldCheck, X } from 'lucide-react';
import {
  CHECK_PROPOSAL_TRIGGER_LABELS,
  HIDDEN_EVIDENCE,
  HIDDEN_PROPOSAL,
  PROPOSED_CHECK_KIND_LABELS,
  checkEvidenceCardName,
  type CheckProposal,
} from '@shared/utils/checkProposals';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';
import { hasRole, isLocalBundledDeployment } from '../utils/auth';

const SHOWN_EVIDENCE = 3;
const LINK = 'text-indigo-400 hover:text-indigo-300 text-left';

/**
 * Checks the Hub proposes because a mistake keeps coming back, waiting for a person.
 * All text comes from a model, findings and chat, so it renders as plain text.
 */
export default function ProposedChecks({
  projectId,
  reloadKey,
  onOpenSession,
  onOpenCard,
}: {
  projectId: string | null | undefined;
  reloadKey?: unknown;
  onOpenSession?: (args: { sessionId: string; agentId?: string | null }) => void;
  onOpenCard?: (projectId: string, cardId: string) => void;
}) {
  const canDecide = hasRole('Admin') || isLocalBundledDeployment();
  const [loaded, setLoaded] = useState<{ projectId: string; proposals: CheckProposal[] } | null>(
    null,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!projectId) return;
    let current = true;
    api
      .getCheckProposals(projectId)
      .then(({ proposals }) => {
        if (current) setLoaded({ projectId, proposals });
      })
      .catch((err: unknown) => console.error('Failed to load proposed checks:', err));
    return () => {
      current = false;
    };
  }, [projectId, reloadKey, reload]);

  useEffect(() => {
    const handler = (e: Event) => {
      const changed = (e as CustomEvent<{ projectId?: string }>).detail?.projectId;
      if (!changed || changed === projectId) setReload((n) => n + 1);
    };
    window.addEventListener('skill_improvement_update', handler);
    return () => window.removeEventListener('skill_improvement_update', handler);
  }, [projectId]);

  const decide = useCallback(
    async (id: string, action: 'approve' | 'dismiss') => {
      if (!projectId) return;
      setBusyId(id);
      setError(null);
      try {
        await api.decideCheckProposal(projectId, id, action);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
        setReload((n) => n + 1);
      }
    },
    [projectId],
  );

  const proposals = loaded?.projectId === projectId ? (loaded?.proposals ?? []) : [];
  if (!projectId || (proposals.length === 0 && !error)) return null;

  return (
    <div
      className="mb-4 rounded-xl border border-sky-800/40 bg-sky-950/10"
      data-testid="proposed-checks"
    >
      <div className="px-4 pt-3 pb-2 flex items-center gap-2">
        <ShieldCheck size={14} className="text-sky-400" />
        <h4 className="text-sm font-medium text-sky-200">
          Proposed checks <span className="text-sky-400/70 font-normal">({proposals.length})</span>
        </h4>
      </div>
      <p className="px-4 pb-2 text-[11px] text-gray-500 leading-relaxed">
        The same mistake keeps coming back, and a check could catch it. Approving puts this text on
        the card, where the whole project reads it, and releases the card to be built. Dismissing
        cancels the card, and the same cause is not proposed again for 90 days.
      </p>
      {error && (
        <p role="alert" className="px-4 pb-2 text-xs text-red-400 break-words">
          {error}
        </p>
      )}
      <div className="divide-y divide-sky-900/30">
        {proposals.map((p) => {
          const newest = [...p.evidence].reverse();
          const all = expanded.has(p.id);
          return (
            <div key={p.id} className="px-4 py-3" data-testid={`proposed-check-${p.id}`}>
              <div className="flex flex-wrap items-center gap-2 mb-1.5">
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-sky-900/50 text-sky-200">
                  {PROPOSED_CHECK_KIND_LABELS[p.checkKind]}
                </span>
                <span className="text-[10px] text-gray-500">
                  {CHECK_PROPOSAL_TRIGGER_LABELS[p.trigger]}
                </span>
              </div>
              {p.draft ? (
                <>
                  <p className="text-xs font-medium text-gray-200 break-words">{p.draft.title}</p>
                  <p className="mt-1 text-[11px] text-gray-400 break-words">{p.draft.mistake}</p>
                  <div className="mt-1.5 rounded-md bg-gray-900/70 border border-gray-800 px-2 py-1.5">
                    <p className="text-[10px] text-gray-500 mb-0.5">Check to build</p>
                    <p className="text-[11px] text-emerald-300/90 break-words">{p.draft.check}</p>
                  </div>
                </>
              ) : (
                <p className="text-[11px] text-gray-500">{HIDDEN_PROPOSAL}</p>
              )}

              <p className="mt-2 text-[10px] text-gray-500">Evidence ({p.evidence.length})</p>
              <ul className="space-y-1" data-testid={`check-evidence-${p.id}`}>
                {(all ? newest : newest.slice(0, SHOWN_EVIDENCE)).map((e) => {
                  const cardName = checkEvidenceCardName(e);
                  const { cardId, sessionId, agentId } = e;
                  return (
                    <li key={e.ref} className="text-[11px] text-gray-300 break-words">
                      {e.text ?? <span className="text-gray-500">{HIDDEN_EVIDENCE}</span>}
                      <span className="flex flex-wrap gap-x-3 text-[10px] text-gray-500">
                        <span>
                          {formatDateTime(new Date(e.at).toISOString(), {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })}
                        </span>
                        {cardId && e.cardTitle !== null && onOpenCard ? (
                          <button
                            type="button"
                            className={LINK}
                            onClick={() => onOpenCard(projectId, cardId)}
                          >
                            {cardName}
                          </button>
                        ) : cardName ? (
                          <span>{cardName}</span>
                        ) : null}
                        {sessionId && onOpenSession ? (
                          <button
                            type="button"
                            className={`inline-flex items-center gap-1 ${LINK}`}
                            onClick={() => onOpenSession({ sessionId, agentId })}
                          >
                            <MessageSquare size={10} /> Open session
                          </button>
                        ) : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {!all && newest.length > SHOWN_EVIDENCE ? (
                <button
                  type="button"
                  className={`mt-1 text-[11px] ${LINK}`}
                  onClick={() => setExpanded(new Set([...expanded, p.id]))}
                >
                  Show all {newest.length}
                </button>
              ) : null}

              {canDecide ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busyId !== null || !p.draft}
                    onClick={() => decide(p.id, 'approve')}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-700/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-40"
                    data-testid={`approve-check-${p.id}`}
                  >
                    {busyId === p.id ? (
                      <Loader2 size={11} className="animate-spin" />
                    ) : (
                      <Check size={11} />
                    )}
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => decide(p.id, 'dismiss')}
                    className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-2.5 py-1 text-[11px] text-gray-300 hover:bg-gray-800 disabled:opacity-40"
                    data-testid={`dismiss-check-${p.id}`}
                  >
                    <X size={11} /> Dismiss
                  </button>
                  {p.card && onOpenCard ? (
                    <button
                      type="button"
                      className={`text-[11px] ${LINK}`}
                      onClick={() => onOpenCard(projectId, p.card!.id)}
                    >
                      Open its card
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="mt-2 text-[10px] text-gray-600">Deciding requires the Admin role.</p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
