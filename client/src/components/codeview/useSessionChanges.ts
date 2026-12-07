import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiBase, getAuthHeaders } from '../../utils/connection';
import { gatewayProjectHeaders } from '../../utils/gatewayProject';
import {
  createLoadGate,
  reconcileSelection,
  type ChangeSelection,
  type ChangesSummary,
  type CommitFiles,
  type SessionCommit,
} from './changesTreeModel';

async function getJson<T>(path: string): Promise<T> {
  const url = `${getApiBase()}${path}`;
  const res = await fetch(url, { headers: { ...getAuthHeaders(), ...gatewayProjectHeaders(url) } });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      detail = body.message || body.error || detail;
    } catch {
      /* not JSON */
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export interface SessionChangesState {
  summary: ChangesSummary | null;
  commits: SessionCommit[];
  commitsTruncated: boolean;
  loading: boolean;
  error: string | null;
  commitsError: string | null;
  selection: ChangeSelection | null;
  select(selection: ChangeSelection | null): void;
  /** Reload the change list and commits now. */
  refresh(): void;
  /** One commit's files; cached per session since a commit never changes. */
  loadCommit(sha: string): Promise<CommitFiles>;
}

/**
 * A session's changes vs its base, and its commits, kept current. Reloads when
 * `reloadToken` or `baseHint` (the session's target branch) changes and on
 * `refresh()`. Answers for an earlier session, base or load never apply.
 * Shared by the desktop Changes sidebar and the browser Code view.
 */
export function useSessionChanges({
  sessionId,
  reloadToken = 0,
  baseHint = null,
}: {
  sessionId: string;
  reloadToken?: number;
  baseHint?: string | null;
}): SessionChangesState {
  const [summary, setSummary] = useState<ChangesSummary | null>(null);
  const [commits, setCommits] = useState<SessionCommit[]>([]);
  const [commitsTruncated, setCommitsTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [commitsError, setCommitsError] = useState<string | null>(null);
  const [selection, setSelection] = useState<ChangeSelection | null>(null);
  const [manual, setManual] = useState(0);
  const gate = useRef(createLoadGate());
  const summaryRef = useRef<ChangesSummary | null>(null);
  const commitCache = useRef(new Map<string, Promise<CommitFiles>>());
  /** Head and base the commit list was read at; commits only change when one of them moves. */
  const commitsAt = useRef<string | null>(null);
  const scope = JSON.stringify([sessionId, baseHint ?? null]);

  // A different session or base starts from nothing rather than showing the old list.
  useEffect(() => {
    const loads = gate.current;
    summaryRef.current = null;
    commitsAt.current = null;
    commitCache.current = new Map();
    setSummary(null);
    setCommits([]);
    setSelection(null);
    setError(null);
    setCommitsError(null);
    return () => loads.cancel();
  }, [scope]);

  useEffect(() => {
    const load = gate.current.begin(scope);
    const id = encodeURIComponent(sessionId);
    setLoading(true);
    void getJson<ChangesSummary>(`/sessions/${id}/changes`)
      .then((raw) => {
        // Every reader indexes `files`; a body without it reads as no changes.
        const next: ChangesSummary = { ...raw, files: Array.isArray(raw?.files) ? raw.files : [] };
        if (!load.isCurrent()) return;
        setSelection((old) => reconcileSelection(old, summaryRef.current, next));
        summaryRef.current = next;
        setSummary(next);
        setError(null);
        if (next.diffBase === 'working-tree') {
          commitsAt.current = null;
          setCommits([]);
          setCommitsTruncated(false);
          setCommitsError(null);
          return;
        }
        const at = JSON.stringify([next.headSha, next.baseSha]);
        if (commitsAt.current === at) return;
        return getJson<{ commits: SessionCommit[]; truncated: boolean }>(
          `/sessions/${id}/changes/commits`,
        ).then(
          (body) => {
            if (!load.isCurrent()) return;
            commitsAt.current = at;
            setCommits(body.commits ?? []);
            setCommitsTruncated(!!body.truncated);
            setCommitsError(null);
          },
          (err: unknown) => {
            if (load.isCurrent()) setCommitsError(err instanceof Error ? err.message : String(err));
          },
        );
      })
      .catch((err: unknown) => {
        if (load.isCurrent()) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (load.isCurrent()) setLoading(false);
      });
  }, [scope, sessionId, reloadToken, manual]);

  const refresh = useCallback(() => setManual((n) => n + 1), []);
  const loadCommit = useCallback(
    (sha: string) => {
      let pending = commitCache.current.get(sha);
      if (!pending) {
        pending = getJson<CommitFiles>(
          `/sessions/${encodeURIComponent(sessionId)}/changes/commits/${encodeURIComponent(sha)}`,
        );
        const cache = commitCache.current;
        cache.set(sha, pending);
        pending.catch(() => cache.delete(sha));
      }
      return pending;
    },
    [sessionId],
  );

  return {
    summary,
    commits,
    commitsTruncated,
    loading,
    error,
    commitsError,
    selection,
    select: setSelection,
    refresh,
    loadCommit,
  };
}
