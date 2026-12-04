import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, AlertTriangle, FileText, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../../utils/api';
import {
  findingReplyBadge,
  formatReplyTime,
  normalizeFindingReplies,
  type FindingReplyTone,
  type FindingReplyView,
} from '@shared/utils/findingReplies';

/**
 * Diff-anchored sidecar that renders every cold-eye-reviewer finding tied
 * to the most-recent Finalize run for a session.
 *
 * Read-only: the panel shows file-grouped findings, the run-level verdict
 * pill, and under each finding the replies and disputes people left on it
 * from the Code mode editor, with what the review made of each (waiting for
 * the next pass, withdrawn, upheld). Findings of earlier passes that people
 * replied to are listed after the current ones so a dispute's outcome stays
 * visible once its finding is gone.
 *
 * Discovery flow:
 *
 *   1. Resolve the latest finalize run id via
 *      `GET /api/sessions/:sessionId/finalize-runs/latest` — returns
 *      `{ run: null }` for sessions that have never triggered Finalize,
 *      in which case this component renders nothing.
 *   2. Load threads for that run via
 *      `GET /api/projects/:projectId/finalize/:runId/reviewer-threads`.
 *   3. Subscribe to the `reviewer_thread_added` WebSocket event (bridged
 *      to a window `CustomEvent` in `App.jsx`) and refetch when one fires
 *      for our current run id.
 *
 * The panel returns `null` when there's no run, when the run has no
 * threads AND no verdict yet, or when the fetch fails — we never show
 * empty/error chrome that would clutter the session view for the vast
 * majority of sessions that have never been finalized.
 */
export default function ReviewerThreadsPanel({ sessionId, prefetchedRun }: any) {
  // When the parent (e.g. <ChecksPanel />) has already discovered the
  // latest finalize run for this session, it can pass it in via
  // `prefetchedRun` (a `FinalizeRunRow` for "the run" or `null` for
  // "the parent already checked and there is no run"). The panel then
  // skips the first REST call entirely and starts straight at the
  // threads-load step. Avoids the duplicate `getLatestFinalizeRunForSession`
  // round trip when the session view also mounts <ChecksPanel /> above
  // us.
  const [latestRun, setLatestRun] = useState(prefetchedRun ?? null);
  const [threadsResp, setThreadsResp] = useState<any>(null);
  const [loadError, setLoadError] = useState<any>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<any>>(() => new Set());

  // One AbortController per mount; we abort it in cleanup (unmount or
  // sessionId change) so in-flight fetches don't race React state setters
  // after teardown. Refetch paths (the WS-bridged `reviewer_thread_added`
  // event) reuse the same controller — if the user switches sessions
  // mid-refetch, the request is aborted at the next reset.
  const abortRef = useRef<any>(null);
  const isAbortError = (e: any) =>
    e?.name === 'AbortError' || (typeof e?.message === 'string' && /aborted/i.test(e.message));

  // Step 1 — resolve the latest finalize_runs row for this session.
  const loadLatestRun = useCallback(
    (signal: any) => {
      if (!sessionId) {
        setLatestRun(null);
        return Promise.resolve(null);
      }
      return api
        .getLatestFinalizeRunForSession(sessionId, { signal })
        .then((data: any) => {
          if (signal?.aborted) return null;
          setLatestRun(data?.run ?? null);
          return data?.run ?? null;
        })
        .catch((e: any) => {
          if (isAbortError(e) || signal?.aborted) return null;
          // A 4xx here just means "no finalize for this session yet" — we
          // don't surface that as an error; the panel just stays hidden.
          setLatestRun(null);
          setLoadError(e?.message || null);
          return null;
        });
    },
    [sessionId],
  );

  // Step 2 — load threads for the resolved run.
  const loadThreads = useCallback((run: any, signal: any) => {
    if (!run || !run.id || !run.project_id) {
      setThreadsResp(null);
      return Promise.resolve();
    }
    return api
      .getReviewerThreads(run.project_id, run.id, { signal })
      .then((data: any) => {
        if (signal?.aborted) return;
        setThreadsResp(data);
        setLoadError(null);
      })
      .catch((e: any) => {
        if (isAbortError(e) || signal?.aborted) return;
        setThreadsResp(null);
        setLoadError(e?.message || 'Failed to load reviewer threads');
      });
  }, []);

  useEffect(() => {
    // Abort any prior in-flight fetch before kicking off a fresh pair.
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setThreadsResp(null);
    setLoadError(null);
    setCollapsedFiles(new Set());
    if (!sessionId) {
      setLatestRun(null);
      return () => controller.abort();
    }
    // When the parent already handed us a resolved run for this session,
    // skip step 1 and go straight to the threads fetch — the parent
    // (e.g. <ChecksPanel />) called the same endpoint and was about to
    // hand the result down. `prefetchedRun === null` is a valid value:
    // it means "parent already checked, there is no run for this
    // session", in which case we render nothing without ever fetching.
    if (
      prefetchedRun !== undefined &&
      (prefetchedRun === null || prefetchedRun?.session_id === sessionId)
    ) {
      setLatestRun(prefetchedRun);
      if (prefetchedRun) {
        loadThreads(prefetchedRun, controller.signal);
      }
      return () => controller.abort();
    }
    loadLatestRun(controller.signal).then((run: any) => {
      if (controller.signal.aborted) return;
      loadThreads(run, controller.signal);
    });
    return () => controller.abort();
    // `prefetchedRun` intentionally NOT in deps — callers pass a
    // snapshot, not a stream; a remount via React's normal commit is the
    // right way to react to a changed prefetched value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, loadLatestRun, loadThreads]);

  // Step 3 — live updates. The reviewer-dispatch helper fires one
  // `reviewer_thread_added` event per row after the COMMIT, so refetching
  // on the first event picks up the rest in the same tick. Refetches
  // piggy-back on the mount-scoped AbortController so a unmount mid-refetch
  // cancels cleanly.
  useEffect(() => {
    if (!latestRun?.id) return undefined;
    const handler = (event: any) => {
      const detail = event?.detail || {};
      if (detail.run_id !== latestRun.id) return;
      const signal = abortRef.current?.signal;
      loadThreads(latestRun, signal);
    };
    window.addEventListener('reviewer_thread_added', handler);
    return () => window.removeEventListener('reviewer_thread_added', handler);
  }, [latestRun, loadThreads]);

  // Group threads by file_path. The server already returns rows sorted
  // by `file_path ASC, line_start ASC, created_at ASC`, so a single pass
  // produces a stable grouping the UI can render as collapsible sections.
  const grouped = useMemo(() => {
    const threads = threadsResp?.threads || [];
    const out = new Map();
    for (const t of threads) {
      const list = out.get(t.file_path) || [];
      list.push(t);
      out.set(t.file_path, list);
    }
    return out;
  }, [threadsResp]);

  const verdict = threadsResp?.reviewer_verdict ?? null;
  const totalThreads = threadsResp?.threads?.length ?? 0;
  const earlier: any[] = Array.isArray(threadsResp?.earlier_findings)
    ? threadsResp.earlier_findings
    : [];

  // Don't render anything if there's no finalize run for this session,
  // or if the run has neither a verdict nor any threads yet. Avoids
  // littering every session view with an empty card.
  if (!latestRun) return null;
  if (loadError && totalThreads === 0 && !verdict) return null;
  if (totalThreads === 0 && !verdict) return null;

  const toggleFile = (filePath: any) => {
    setCollapsedFiles((prev: any) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  return (
    <aside
      data-testid="reviewer-threads-panel"
      data-run-id={latestRun.id}
      className="border-t border-slate-700 bg-slate-900/60"
    >
      <header className="flex items-center justify-between px-4 py-2 text-sm">
        <div className="flex items-center gap-2">
          <span className="font-medium text-slate-200">Reviewer notes</span>
          <span className="text-slate-500">
            {totalThreads} {totalThreads === 1 ? 'finding' : 'findings'}
          </span>
        </div>
        {verdict ? <VerdictPill verdict={verdict} /> : null}
      </header>

      {totalThreads === 0 ? (
        <div className="px-4 pb-3 text-xs text-slate-500">No findings on this pass.</div>
      ) : (
        <div className="space-y-2 px-4 pb-3">
          {Array.from(grouped.entries()).map(([filePath, threads]: any) => {
            const collapsed = collapsedFiles.has(filePath);
            return (
              <section
                key={filePath}
                data-testid="reviewer-threads-file-group"
                data-file-path={filePath}
                className="rounded border border-slate-700 bg-slate-800/60"
              >
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-slate-200 hover:bg-slate-800"
                  onClick={() => toggleFile(filePath)}
                  aria-expanded={!collapsed}
                >
                  {collapsed ? (
                    <ChevronRight size={14} className="text-slate-500" />
                  ) : (
                    <ChevronDown size={14} className="text-slate-500" />
                  )}
                  <FileText size={14} className="text-slate-500" />
                  <span className="truncate">{filePath}</span>
                  <span className="ml-auto text-[10px] text-slate-500">
                    {threads.length} {threads.length === 1 ? 'note' : 'notes'}
                  </span>
                </button>
                {!collapsed ? (
                  <ol className="divide-y divide-slate-700/60 border-t border-slate-700/60">
                    {threads.map((t: any) => (
                      <li
                        key={t.id}
                        data-testid="reviewer-thread"
                        className="px-3 py-2 text-xs text-slate-300"
                      >
                        <div className="mb-0.5 font-mono text-[10px] text-slate-500">
                          {formatAnchor(t)}
                        </div>
                        <div className="whitespace-pre-wrap break-words">{t.body}</div>
                        <FindingReplies replies={t.replies} />
                      </li>
                    ))}
                  </ol>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
      {earlier.length > 0 ? (
        <section data-testid="reviewer-earlier-findings" className="px-4 pb-3">
          <div className="mb-1 text-[11px] font-medium text-slate-400">
            Replies on earlier findings
          </div>
          <ol className="divide-y divide-slate-700/60 rounded border border-slate-700 bg-slate-800/40">
            {earlier.map((f: any) => (
              <li key={f.id} data-testid="reviewer-earlier-finding" className="px-3 py-2 text-xs">
                <div className="mb-0.5 font-mono text-[10px] text-slate-500">
                  {f.file_path}
                  {formatAnchor(f) === '(file-level note)' ? '' : formatAnchor(f)} · review pass{' '}
                  {f.round}
                </div>
                <div className="whitespace-pre-wrap break-words text-slate-400">{f.body}</div>
                <FindingReplies replies={f.replies} />
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </aside>
  );
}

const TONE_CLASS: Record<FindingReplyTone, string> = {
  neutral: 'bg-slate-700/60 text-slate-300',
  waiting: 'bg-sky-900/40 text-sky-300',
  good: 'bg-emerald-900/40 text-emerald-300',
  bad: 'bg-amber-900/40 text-amber-300',
  muted: 'bg-slate-800 text-slate-500',
};

function FindingReplies({ replies }: { replies: unknown }) {
  const list: FindingReplyView[] = normalizeFindingReplies(replies);
  if (list.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1.5 border-l border-slate-700 pl-2">
      {list.map((r) => {
        const badge = findingReplyBadge(r);
        return (
          <li
            key={r.id}
            data-testid="reviewer-finding-reply"
            data-kind={r.kind}
            data-outcome={r.outcome ?? ''}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
              <span className="font-medium text-slate-300">{r.author}</span>
              <span>{formatReplyTime(r.createdAt)}</span>
              <span
                className={`rounded px-1 py-px font-medium ${
                  r.kind === 'dispute' ? 'bg-rose-900/40 text-rose-300' : TONE_CLASS.neutral
                }`}
              >
                {badge.kind}
              </span>
              {badge.outcome ? (
                <span className={`rounded px-1 py-px ${TONE_CLASS[badge.tone]}`}>
                  {badge.outcome}
                </span>
              ) : null}
            </div>
            <div className="whitespace-pre-wrap break-words text-slate-300">{r.body}</div>
          </li>
        );
      })}
    </ul>
  );
}

function VerdictPill({ verdict }: any) {
  if (verdict === 'approved') {
    return (
      <span
        data-testid="reviewer-verdict"
        data-verdict="approved"
        className="inline-flex items-center gap-1 rounded bg-emerald-900/40 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300"
      >
        <CheckCircle2 size={12} />
        Approved
      </span>
    );
  }
  return (
    <span
      data-testid="reviewer-verdict"
      data-verdict="changes_requested"
      className="inline-flex items-center gap-1 rounded bg-amber-900/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
    >
      <AlertTriangle size={12} />
      Changes requested
    </span>
  );
}

function formatAnchor(t: any) {
  if (t.line_start === null || t.line_start === undefined) return '(file-level note)';
  if (t.line_end === null || t.line_end === undefined || t.line_end === t.line_start) {
    return `:${t.line_start}`;
  }
  return `:${t.line_start}-${t.line_end}`;
}
