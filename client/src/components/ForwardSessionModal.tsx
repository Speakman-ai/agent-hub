import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Send, X, ArrowLeftRight } from 'lucide-react';
import {
  hubModelsForEngine,
  defaultHubModelForEngine,
  hubSelectableEngines,
  ENGINE_LABELS,
} from './HubModelPicker';

/**
 * Filter the flat agent list down to the subset that can be forwarded to
 * from a source agent. Rule: any active agent, across **all** projects the
 * caller can see (the agent list is already visibility-filtered server-side,
 * and the forward route re-checks target-project access). Ordering:
 *   1. the source agent itself, pinned at the top so the self-forward
 *      ("fork this conversation") option is the first thing the user sees;
 *   2. other agents in the same project (the common case);
 *   3. agents in other projects (cross-project forwarding).
 * Each candidate carries `projectName`, which the row renders so cross-project
 * targets are distinguishable. Exported for testing.
 */
export function filterForwardTargets(agents: any, sourceAgent: any) {
  if (!Array.isArray(agents)) return [];
  const active = agents.filter((a: any) => a && a.active !== false);
  // No source agent (a source-less forward): there is no
  // "self" to pin, so just list every active agent grouped by project then
  // name for a stable, scannable order.
  if (!sourceAgent) {
    return [...active].sort((a: any, b: any) => {
      const p = (a.projectName || '').localeCompare(b.projectName || '');
      return p !== 0 ? p : (a.name || '').localeCompare(b.name || '');
    });
  }
  const sourceProjectId = sourceAgent.projectId;
  const self = active.find((a: any) => a.id === sourceAgent.id);
  const rest = active.filter((a: any) => a.id !== sourceAgent.id);
  const sameProject = rest.filter((a: any) => a.projectId === sourceProjectId);
  const otherProjects = rest.filter((a: any) => a.projectId !== sourceProjectId);
  const ordered = [...sameProject, ...otherProjects];
  return self ? [self, ...ordered] : ordered;
}

/**
 * Org members the session can be handed to: everyone but the caller, sorted
 * by name. Exported for testing.
 */
export function otherForwardRecipients(list: any, currentUserId: any) {
  const raw = Array.isArray(list) ? list : Array.isArray(list?.members) ? list.members : [];
  return raw
    .filter((m: any) => m && typeof m.userId === 'string' && m.userId && m.userId !== currentUserId)
    .map((m: any) => ({ userId: m.userId, username: m.username || m.userId }))
    .sort((a: any, b: any) => a.username.localeCompare(b.username));
}

export default function ForwardSessionModal({
  sourceAgent,
  agents,
  sessionId,
  onClose,
  onForwarded,
  onForward,
  onError,
  // Engine → valid/default model maps (from GET /api/config/models). Optional:
  // when absent the model picker is hidden and the fork inherits the target
  // agent's own model, preserving the original behavior for callers (e.g. the
  // design forward) that don't wire it up.
  modelConfig = null,
  // Generic-forward overrides. Defaults keep the session-forward behavior so
  // existing callers are unaffected; a source-less forward passes its own
  // copy and a `ready` gate (no source session to key off).
  title = 'Forward session',
  sourceLabel,
  ready,
  // Optional: resolves the org's members ({ userId, username }[]) so the
  // session can be handed to someone else. Without it, or with nobody else in
  // the org, the Send to picker stays hidden and the forward stays with you.
  loadMembers,
  currentUserId,
}: any) {
  const [selectedAgentId, setSelectedAgentId] = useState<any>(null);
  const [prompt, setPrompt] = useState('');
  const [autoStart, setAutoStart] = useState(false);
  // A model override tagged with the agent id it was picked for. Storing the
  // identity lets us derive the effective model synchronously and ignore a
  // choice that belongs to a previously-selected target — so switching agents
  // can never leave a stale/foreign model in flight (no re-seed effect race).
  const [modelChoice, setModelChoice] = useState<any>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<any>(null);
  const [query, setQuery] = useState('');
  const [members, setMembers] = useState<any[]>([]);
  // '' means "me": the forward keeps the source session's owner.
  const [recipientId, setRecipientId] = useState('');
  const inputRef = useRef<any>(null);

  useEffect(() => {
    if (typeof loadMembers !== 'function') return;
    let cancelled = false;
    Promise.resolve(loadMembers())
      .then((list: any) => {
        if (!cancelled) setMembers(otherForwardRecipients(list, currentUserId));
      })
      .catch(() => {
        if (!cancelled) setMembers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [loadMembers, currentUserId]);
  const toOtherUser = !!recipientId;

  const candidates = useMemo(
    () => filterForwardTargets(agents, sourceAgent),
    [agents, sourceAgent],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((a: any) => a.name.toLowerCase().includes(q));
  }, [candidates, query]);

  const selectedAgent = useMemo(
    () => candidates.find((a: any) => a.id === selectedAgentId) || null,
    [candidates, selectedAgentId],
  );
  // The fork defaults to the target agent's engine, but the picker lists every
  // authenticated engine's models so a user can fork onto a different engine
  // (e.g. a claude-code agent onto a Codex model). The target engine's group is
  // listed first so the common case stays at the top.
  const selectedEngine = selectedAgent?.engine || 'claude-code';
  const orderedEngines = useMemo(() => {
    const engines = hubSelectableEngines(modelConfig).filter(
      (e) => hubModelsForEngine(modelConfig, e).length > 0,
    );
    if (!engines.includes(selectedEngine)) return engines;
    return [selectedEngine, ...engines.filter((e) => e !== selectedEngine)];
  }, [modelConfig, selectedEngine]);

  const hasAnyModels = orderedEngines.length > 0;

  // Resolve which engine a model id belongs to. Ids are unique across engines
  // in practice; if one ever collides, the target agent's engine (listed first)
  // wins, matching the default-selection intent.
  const engineForModel = (mdl: string): string => {
    for (const e of orderedEngines) {
      if (hubModelsForEngine(modelConfig, e).includes(mdl)) return e;
    }
    return selectedEngine;
  };

  // Default model for the currently-selected target: its own configured model
  // when valid for its engine, else that engine's default. Derived, not stored.
  const defaultModel = useMemo(() => {
    if (!selectedAgent || !hasAnyModels) return '';
    const engineModels = hubModelsForEngine(modelConfig, selectedEngine);
    const agentModel = selectedAgent.model;
    return agentModel && engineModels.includes(agentModel)
      ? agentModel
      : defaultHubModelForEngine(modelConfig, selectedEngine);
  }, [selectedAgent, selectedEngine, hasAnyModels, modelConfig]);

  // The effective engine/model, computed synchronously each render. An override
  // only counts when it was picked for the *current* target and is still valid
  // for its engine; otherwise we fall back to the target agent's engine and
  // default model. This is what both the select value and the submitted payload
  // read, so there is no window where a prior target's choice can be forwarded.
  const choiceValid =
    modelChoice &&
    modelChoice.agentId === selectedAgentId &&
    hubModelsForEngine(modelConfig, modelChoice.engine).includes(modelChoice.model);
  const engine = choiceValid ? modelChoice.engine : selectedEngine;
  const model = choiceValid ? modelChoice.model : defaultModel;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const handler = (e: any) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose, submitting]);

  const handleSubmit = async (e: any) => {
    e?.preventDefault?.();
    if (!selectedAgentId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await onForward({
        targetAgentId: selectedAgentId,
        prompt: prompt.trim() || undefined,
        autoStart: toOtherUser ? false : autoStart,
        targetUserId: recipientId || undefined,
        model: model || undefined,
        // Only send an engine override when the pick moves off the target
        // agent's own engine; otherwise the server keeps inheriting it.
        engine: engine && engine !== selectedEngine ? engine : undefined,
      });
      if (typeof onForwarded === 'function') onForwarded(result);
      onClose();
    } catch (err: any) {
      const message = err?.message || 'Forward failed';
      setError(message);
      if (typeof onError === 'function') onError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const hasCandidates = candidates.length > 0;
  // Default readiness mirrors the original "must have a source session" gate;
  // callers without a session pass `ready` explicitly.
  const submitReady = ready !== undefined ? !!ready : !!sessionId;
  const headerSourceLabel =
    sourceLabel !== undefined ? sourceLabel : sourceAgent?.name ? `from ${sourceAgent.name}` : null;

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh] bg-black/60"
      onClick={() => (submitting ? null : onClose())}
      data-testid="forward-modal-backdrop"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-lg bg-gray-900 border border-gray-700 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[80vh]"
        onClick={(e: any) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-800">
          <div className="flex items-center gap-2">
            <ArrowLeftRight size={16} className="text-gray-400" />
            <h3 className="text-sm font-semibold text-gray-100">{title}</h3>
            {headerSourceLabel && (
              <span className="text-xs text-gray-500 truncate max-w-[180px]">
                {headerSourceLabel}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-gray-500 hover:text-gray-200 disabled:opacity-50"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {!hasCandidates ? (
          <div className="p-6 text-sm text-gray-400">
            No agents available to forward to. Add an agent in Settings to use this feature.
          </div>
        ) : (
          <>
            <div className="px-4 pt-3">
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e: any) => setQuery(e.target.value)}
                placeholder="Filter agents..."
                className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:border-gray-600"
              />
            </div>
            <div className="flex-1 overflow-y-auto px-2 py-2 min-h-[80px]">
              {filtered.length === 0 && (
                <p className="text-sm text-gray-500 px-4 py-3">No agents match.</p>
              )}
              {filtered.map((agent: any) => {
                const isSelf = agent.id === sourceAgent?.id;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    onClick={() => setSelectedAgentId(agent.id)}
                    className={`w-full text-left px-3 py-2 flex items-center gap-3 rounded-lg transition-colors ${
                      selectedAgentId === agent.id
                        ? 'bg-gray-800 border border-gray-600'
                        : 'border border-transparent hover:bg-gray-800/60'
                    }`}
                  >
                    <span
                      className="w-3 h-3 rounded-full flex-shrink-0"
                      style={{ backgroundColor: agent.color }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm text-gray-200 truncate flex items-center gap-2">
                        <span className="truncate">{agent.name}</span>
                        {isSelf && (
                          <span className="text-[10px] uppercase tracking-wide text-gray-500 border border-gray-700 rounded px-1 py-0.5 flex-shrink-0">
                            this agent
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-500 truncate">
                        {isSelf
                          ? 'Fork this conversation into a new session'
                          : `${agent.engine}${agent.projectName ? ` · ${agent.projectName}` : ''}`}
                      </div>
                    </div>
                    {selectedAgentId === agent.id && (
                      <span className="text-xs text-emerald-400">✓</span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="px-4 py-3 border-t border-gray-800 space-y-3">
              {members.length > 0 && (
                <div>
                  <label
                    htmlFor="forward-recipient"
                    className="block text-xs font-medium text-gray-400 mb-1"
                  >
                    Send to
                  </label>
                  <select
                    id="forward-recipient"
                    data-testid="forward-recipient-select"
                    value={recipientId}
                    onChange={(e: any) => setRecipientId(e.target.value)}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-100 focus:outline-none focus:border-gray-600"
                  >
                    <option value="">Me</option>
                    {members.map((m: any) => (
                      <option key={m.userId} value={m.userId}>
                        {m.username}
                      </option>
                    ))}
                  </select>
                  {toOtherUser && (
                    <p className="mt-1 text-[11px] text-gray-500">
                      The new session will belong to them and run on their AI account. They get a
                      notification and start it themselves.
                    </p>
                  )}
                </div>
              )}
              {selectedAgent && hasAnyModels && (
                <div>
                  <label
                    htmlFor="forward-model"
                    className="block text-xs font-medium text-gray-400 mb-1"
                  >
                    Model
                  </label>
                  <select
                    id="forward-model"
                    data-testid="forward-model-select"
                    value={model}
                    onChange={(e: any) =>
                      setModelChoice({
                        agentId: selectedAgentId,
                        engine: engineForModel(e.target.value),
                        model: e.target.value,
                      })
                    }
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-100 focus:outline-none focus:border-gray-600"
                  >
                    {orderedEngines.map((eng: string) => (
                      <optgroup key={eng} label={ENGINE_LABELS[eng] || eng}>
                        {hubModelsForEngine(modelConfig, eng).map((id: string) => (
                          <option key={`${eng}:${id}`} value={id}>
                            {id}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  {engine !== selectedEngine && (
                    <p className="mt-1 text-[11px] text-amber-400">
                      Forks onto {ENGINE_LABELS[engine] || engine} instead of the{' '}
                      {ENGINE_LABELS[selectedEngine] || selectedEngine} the agent normally runs.
                    </p>
                  )}
                </div>
              )}
              <div>
                <label
                  htmlFor="forward-prompt"
                  className="block text-xs font-medium text-gray-400 mb-1"
                >
                  Extra instructions (optional)
                </label>
                <textarea
                  id="forward-prompt"
                  value={prompt}
                  onChange={(e: any) => setPrompt(e.target.value)}
                  rows={2}
                  placeholder="What should the target agent do with this context?"
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:border-gray-600 resize-y"
                />
              </div>
              {!toOtherUser && (
                <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoStart}
                    onChange={(e: any) => setAutoStart(e.target.checked)}
                    className="rounded border-gray-600 bg-gray-800"
                  />
                  Auto-start target agent
                </label>
              )}
              {error && (
                <p className="text-xs text-red-400" role="alert">
                  {error}
                </p>
              )}
            </div>
          </>
        )}

        <div className="px-4 py-3 border-t border-gray-800 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-xs px-3 py-2 rounded-lg text-gray-400 hover:text-gray-200 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!selectedAgentId || submitting || !hasCandidates || !submitReady}
            className="text-xs px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            {submitting ? 'Forwarding...' : 'Forward'}
          </button>
        </div>
      </form>
    </div>
  );
}
