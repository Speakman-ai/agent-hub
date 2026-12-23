import { useEffect, useRef, useState } from 'react';
import { GitBranch, Plus } from 'lucide-react';
import { api } from '../utils/api';

const DEFAULT = '';

/** Cards of the epic whose worker session is running (In Progress with a session). */
export function epicCardsInFlight(epicId: string, cards: any[], columns: any[]): number {
  const inProgress = new Set(
    (columns || [])
      .filter(
        (c: any) =>
          String(c?.name || '')
            .trim()
            .toLowerCase() === 'in progress',
      )
      .map((c: any) => c.id),
  );
  return (cards || []).filter(
    (c: any) => c?.epic_id === epicId && c?.session_id && inProgress.has(c.column_id),
  ).length;
}

/**
 * The epic's target branch (`pr_base_branch`): the branch new worker sessions
 * are cut from and open their PRs against, on Cloud and on a machine. Empty
 * means the project's default branch. The `epic` prop follows the board over
 * `kanban_update`, so an edit on the Epic page shows here without a reload.
 */
export default function EpicTargetBranchSection({
  projectId,
  epic,
  cards = [],
  columns = [],
  onChanged,
  compact = false,
}: any) {
  const epicId = epic?.id;
  const currentKey = `${projectId}/${epicId}`;
  const epicKey = useRef(currentKey);
  epicKey.current = currentKey;
  // Each piece of state names what it belongs to, so switching epics or
  // projects never shows the previous one's values.
  const [loaded, setLoaded] = useState<{ projectId: string; branches: any[] } | null>(null);
  const [loadError, setLoadError] = useState<{ projectId: string; message: string } | null>(null);
  const [pending, setPending] = useState<{ key: string; value: string } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // The request in flight, apart from what is shown: a save that succeeds
  // re-enables the picker even if the board refresh after it never arrives.
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [creator, setCreator] = useState<{ key: string; name: string } | null>(null);
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const loadGen = useRef(0);

  useEffect(() => {
    const gen = ++loadGen.current;
    if (!projectId || typeof api.getProjectBranches !== 'function') return;
    api
      .getProjectBranches(projectId)
      .then((res: any) => {
        if (gen !== loadGen.current) return;
        setLoaded({ projectId, branches: Array.isArray(res?.branches) ? res.branches : [] });
        setLoadError(null);
      })
      .catch((err: any) => {
        if (gen !== loadGen.current) return;
        setLoaded(null);
        setLoadError({ projectId, message: err?.message || 'Could not load branches.' });
      });
  }, [projectId]);

  const stored = String(epic?.pr_base_branch || '').trim();
  // A save shows at once and gives way when the refetched epic changes, either
  // to the saved value or to a later edit from the Epic page.
  useEffect(() => {
    setPending(null);
  }, [stored, currentKey]);

  if (!epicId) return null;
  const branches = loaded && loaded.projectId === projectId ? loaded.branches : [];
  const branchError = loadError && loadError.projectId === projectId ? loadError.message : null;
  const defaultBranch = branches.find((b: any) => b?.isDefault)?.name || null;
  const optimistic = pending?.key === currentKey ? pending.value : null;
  const value = optimistic ?? stored;
  const saving = savingKey === currentKey;
  const creating = creatingKey === currentKey;
  const busy = saving || creating;
  const draft = creator?.key === currentKey ? creator.name : null;
  const error = failure?.key === currentKey ? failure.message : null;
  const inFlight = epicCardsInFlight(epicId, cards, columns);
  const names: string[] = branches
    .map((b: any) => String(b?.name || ''))
    .filter((n: string) => n && n !== defaultBranch);
  if (value && value !== defaultBranch && !names.includes(value)) names.unshift(value);

  const choose = async (raw: string) => {
    const next = raw === defaultBranch ? DEFAULT : raw;
    if (next === value || saving) return;
    const key = currentKey;
    setPending({ key, value: next });
    setFailure(null);
    setSavingKey(key);
    try {
      const updated = await api.updateEpic(projectId, epicId, { prBaseBranch: next || null });
      if (key !== epicKey.current) return;
      // Show what the server saved until the refreshed epic arrives.
      setPending({ key, value: String(updated?.pr_base_branch ?? next ?? '').trim() });
      onChanged?.(updated);
    } catch (err: any) {
      if (key !== epicKey.current) return;
      setPending((p) => (p?.key === key ? null : p));
      setFailure({ key, message: err?.message || 'Could not change the target branch.' });
    } finally {
      setSavingKey((k) => (k === key ? null : k));
    }
  };

  const closeCreator = () => {
    setCreator(null);
    setFailure(null);
  };

  const createBranch = async () => {
    const name = draft?.trim();
    if (!name || busy) return;
    const key = currentKey;
    setFailure(null);
    setCreatingKey(key);
    try {
      await api.createProjectBranch(projectId, name);
      setLoaded((prev) =>
        prev && prev.projectId === projectId && !prev.branches.some((b: any) => b?.name === name)
          ? { projectId, branches: [...prev.branches, { name, isDefault: false }] }
          : prev,
      );
      setCreator((c) => (c?.key === key ? null : c));
      // The person may have moved to another epic while the branch was made.
      if (key === epicKey.current) await choose(name);
    } catch (err: any) {
      if (key !== epicKey.current) return;
      setFailure({ key, message: err?.message || 'Could not create the branch.' });
    } finally {
      setCreatingKey((k) => (k === key ? null : k));
    }
  };

  return (
    <section
      className={`rounded-xl border border-white/[0.08] bg-white/[0.02] ${
        compact ? 'mb-3 px-3 py-2.5' : 'px-5 py-4'
      }`}
      data-testid="epic-target-branch"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-gray-100">
            <GitBranch size={14} />
            Target branch
          </h2>
          <p className="text-xs text-gray-500 mt-0.5">
            New workers branch from it and open their pull requests against it.
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select
            aria-label="Target branch"
            data-testid="epic-target-branch-select"
            value={value || DEFAULT}
            disabled={busy}
            onChange={(e) => void choose(e.target.value)}
            className="max-w-[14rem] truncate rounded-md border border-white/10 bg-gray-900 px-2 py-1 text-xs text-gray-100"
          >
            <option value={DEFAULT}>
              {defaultBranch ? `${defaultBranch} (default)` : 'Default branch'}
            </option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          {draft === null ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setCreator({ key: currentKey, name: '' })}
              className="inline-flex items-center gap-1 rounded-md border border-white/10 px-2 py-1 text-xs text-gray-300 hover:bg-white/[0.06] disabled:opacity-50"
            >
              <Plus size={12} />
              Create branch
            </button>
          ) : null}
        </div>
      </div>
      {draft !== null ? (
        <form
          className="mt-2"
          onSubmit={(e) => {
            e.preventDefault();
            void createBranch();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              autoFocus
              type="text"
              aria-label="New branch name"
              placeholder="feature/my-epic"
              value={draft}
              disabled={creating}
              onChange={(e) => setCreator({ key: currentKey, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !creating) closeCreator();
              }}
              className="min-w-0 flex-1 rounded-md border border-white/10 bg-gray-900 px-2 py-1 font-mono text-xs text-gray-100 placeholder-gray-500"
            />
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              className="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {creating ? 'Creating…' : 'Create'}
            </button>
            <button
              type="button"
              disabled={creating}
              onClick={closeCreator}
              className="rounded-md px-2 py-1 text-xs text-gray-400 hover:text-gray-200 disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
          <p className="mt-1 text-[11px] text-gray-500">
            Created from the remote&apos;s default branch and set as this epic&apos;s target.
          </p>
        </form>
      ) : null}
      {inFlight > 0 ? (
        <p className="mt-2 text-[11px] text-amber-300" data-testid="epic-target-branch-in-flight">
          {inFlight === 1 ? '1 card is' : `${inFlight} cards are`} running. Changing the target
          branch only applies to workers started from now on; running sessions keep their current
          base.
        </p>
      ) : null}
      {branchError ? <p className="mt-2 text-[11px] text-gray-500">{branchError}</p> : null}
      {error ? <p className="mt-2 text-[11px] text-red-300">{error}</p> : null}
    </section>
  );
}
