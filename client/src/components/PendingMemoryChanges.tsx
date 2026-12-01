import { useCallback, useEffect, useState } from 'react';
import { Brain, Check, Loader2, MessageSquare, X } from 'lucide-react';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';
import { hasRole, isLocalBundledDeployment } from '../utils/auth';
import ReflectorEvidence from './ReflectorEvidence';

const OP_LABEL: Record<string, string> = {
  add: 'add entry',
  update: 'update entry',
  retire: 'retire entry',
};

/**
 * Review queue for MEMORY.md changes the reflector proposed after a failed
 * session. Every text field is untrusted model output derived from a session
 * trace, so it renders as plain text. Nothing reaches MEMORY.md until an
 * Admin approves here, and a reflector proposal needs a signed-in person
 * (the server answers 403 to API keys). When the target entry changed since
 * the proposal, approving sends the current text the reviewer is looking at,
 * so a change is never applied against text nobody saw.
 */
export default function PendingMemoryChanges({
  projectId,
  reloadKey,
  onOpenSession,
}: {
  projectId: string | null | undefined;
  reloadKey?: unknown;
  onOpenSession?: (args: { sessionId: string; agentId?: string | null }) => void;
}) {
  const canReview = hasRole('Admin') || isLocalBundledDeployment();
  const [proposals, setProposals] = useState<any[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const load = useCallback(() => {
    if (!projectId) {
      setProposals([]);
      return;
    }
    Promise.resolve()
      .then(() => api.getMemoryProposals(projectId))
      .then((data: any) => setProposals(Array.isArray(data?.proposals) ? data.proposals : []))
      .catch((err: any) => {
        setProposals([]);
        console.error('Failed to load memory proposals:', err);
      });
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  useEffect(() => {
    const handler = (e: any) => {
      const pid = e?.detail?.projectId;
      if (!pid || pid === projectId) load();
    };
    window.addEventListener('skill_improvement_update', handler);
    return () => window.removeEventListener('skill_improvement_update', handler);
  }, [projectId, load]);

  const review = useCallback(
    async (p: any, action: 'approve' | 'reject') => {
      if (!projectId) return;
      setBusyId(p.id);
      setError(null);
      try {
        if (action === 'approve') {
          await api.approveMemoryProposal(
            projectId,
            p.id,
            p.stale && p.target ? p.target.text : undefined,
          );
        } else {
          await api.rejectMemoryProposal(projectId, p.id, rejectReason.trim() || undefined);
        }
        setRejectingId(null);
        setRejectReason('');
      } catch (err: any) {
        setError(err?.message || String(err));
      } finally {
        setBusyId(null);
        // A stale or refused approval leaves it pending with fresh target text.
        load();
      }
    },
    [projectId, rejectReason, load],
  );

  if (!proposals.length) return null;

  return (
    <div
      className="mb-4 rounded-xl border border-teal-800/40 bg-teal-950/10"
      data-testid="pending-memory-changes"
    >
      <div className="px-4 pt-3 pb-2 flex items-center gap-2">
        <Brain size={14} className="text-teal-400" />
        <h4 className="text-sm font-medium text-teal-200">
          Pending memory changes{' '}
          <span className="text-teal-400/70 font-normal">({proposals.length})</span>
        </h4>
      </div>
      <p className="px-4 pb-2 text-[11px] text-gray-500 leading-relaxed">
        The reflector proposed these changes to the project&apos;s{' '}
        <code className="bg-gray-900 px-1 rounded">MEMORY.md</code> after failed sessions. Memory
        reaches every later session, so check the source session before approving.
      </p>
      {error && (
        <p role="alert" className="px-4 pb-2 text-xs text-red-400 break-words">
          {error}
        </p>
      )}
      <div className="divide-y divide-teal-900/30">
        {proposals.map((p: any) => {
          const delta = p.delta || {};
          const targetGone = delta.op !== 'add' && (!p.target || p.target.status !== 'active');
          return (
            <div key={p.id} className="px-4 py-3" data-testid={`pending-memory-${p.id}`}>
              <div className="flex items-center gap-2 mb-1.5">
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-teal-900/50 text-teal-200">
                  memory · {OP_LABEL[delta.op] ?? delta.op}
                </span>
                {delta.id ? (
                  <span className="text-[10px] text-gray-500 font-mono">{delta.id}</span>
                ) : null}
                {p.origin === 'reflector' && (
                  <span
                    className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-violet-900/40 text-violet-300"
                    title="Proposed by the reflector after a failed session. Only a signed-in person can approve it."
                  >
                    reflector
                  </span>
                )}
              </div>

              {delta.op !== 'add' ? (
                <div className="mb-1.5 rounded-md bg-gray-900/70 border border-gray-800 px-2 py-1.5">
                  <p className="text-[10px] text-gray-500 mb-0.5">Current entry</p>
                  {p.target ? (
                    <p
                      className="text-[11px] text-gray-300 whitespace-pre-wrap break-words"
                      data-testid={`memory-current-${p.id}`}
                    >
                      {p.target.text}
                      {p.target.status !== 'active' ? ' (retired)' : ''}
                    </p>
                  ) : (
                    <p className="text-[11px] text-gray-500">This entry no longer exists.</p>
                  )}
                </div>
              ) : null}

              <div className="rounded-md bg-gray-900/70 border border-gray-800 px-2 py-1.5">
                <p className="text-[10px] text-gray-500 mb-0.5">
                  {delta.op === 'add'
                    ? `Will add${delta.section ? ` under "${delta.section}"` : ''}`
                    : delta.op === 'update'
                      ? 'Will change it to'
                      : 'Will retire it because'}
                </p>
                <p
                  className="text-[11px] text-emerald-300/90 whitespace-pre-wrap break-words"
                  data-testid={`memory-proposed-${p.id}`}
                >
                  {delta.op === 'retire' ? delta.reason : delta.text}
                </p>
              </div>

              {p.stale && !targetGone ? (
                <p
                  className="mt-1.5 text-[11px] text-amber-300"
                  data-testid={`memory-stale-${p.id}`}
                >
                  This entry changed since the proposal was made. Read the current entry above;
                  approving applies the change to that text.
                </p>
              ) : null}
              {targetGone ? (
                <p className="mt-1.5 text-[11px] text-amber-300">
                  The entry is no longer active, so this change cannot be applied. Reject it.
                </p>
              ) : null}

              {p.evidence ? (
                <ReflectorEvidence id={p.id} evidence={p.evidence} kind="memory" />
              ) : null}

              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-gray-500">
                <span>
                  {formatDateTime(p.createdAt, { dateStyle: 'short', timeStyle: 'short' })}
                </span>
                {p.sessionId && onOpenSession ? (
                  <button
                    type="button"
                    onClick={() => onOpenSession({ sessionId: p.sessionId, agentId: null })}
                    className="inline-flex items-center gap-1 text-indigo-400 hover:text-indigo-300"
                    title="Open the session this change was proposed from"
                  >
                    <MessageSquare size={10} /> view source session
                  </button>
                ) : null}
              </div>

              {canReview ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {!targetGone ? (
                    <button
                      type="button"
                      disabled={busyId === p.id}
                      onClick={() => review(p, 'approve')}
                      className="inline-flex items-center gap-1 rounded-md bg-emerald-700/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-40"
                      data-testid={`approve-memory-${p.id}`}
                    >
                      {busyId === p.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <Check size={11} />
                      )}
                      {p.stale ? 'Approve against current text' : 'Approve'}
                    </button>
                  ) : null}
                  {rejectingId === p.id ? (
                    <>
                      <input
                        type="text"
                        value={rejectReason}
                        onChange={(e: any) => setRejectReason(e.target.value)}
                        placeholder="Reason (optional, kept for audit)"
                        className="min-w-[180px] flex-1 rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-[11px] text-gray-100 placeholder:text-gray-600 focus:border-red-500/60 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={busyId === p.id}
                        onClick={() => review(p, 'reject')}
                        className="inline-flex items-center gap-1 rounded-md bg-red-800/70 px-2.5 py-1 text-[11px] font-medium text-red-100 hover:bg-red-700 disabled:opacity-40"
                        data-testid={`reject-memory-${p.id}`}
                      >
                        <X size={11} /> Confirm reject
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRejectingId(null);
                          setRejectReason('');
                        }}
                        className="text-[11px] text-gray-500 hover:text-gray-300"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setRejectingId(p.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-2.5 py-1 text-[11px] text-gray-300 hover:bg-gray-800"
                    >
                      <X size={11} /> Reject
                    </button>
                  )}
                </div>
              ) : (
                <p className="mt-2 text-[10px] text-gray-600">
                  Approving requires the Admin role. Ask an operator to review.
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
