import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../utils/api';
import {
  formatShare,
  shareOf,
  UNMARKED_COMMITS_NOTE,
  type PipelineStatsResponse,
} from '@shared/utils/pipelineStats';

function Tile({
  label,
  value,
  detail,
  testId,
}: {
  label: string;
  value: string;
  detail: ReactNode;
  testId: string;
}) {
  return (
    <div className="rounded-lg border border-gray-800 bg-gray-900/60 p-3" data-testid={testId}>
      <div className="text-xs text-gray-500">{label}</div>
      <div className="text-xl text-gray-100 font-semibold mt-0.5">{value}</div>
      <div className="text-[11px] text-gray-400 mt-1">{detail}</div>
    </div>
  );
}

/** Agent authorship, PR outcomes, review first-pass rate and Finalize infra failures. */
export default function PipelinePanel({ projectId }: { projectId: string }) {
  const [data, setData] = useState<PipelineStatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setData(null);
    api
      .getProjectPipelineStats(projectId)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load pipeline');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const c = data?.commits;
  const prs = data?.pull_requests;
  const review = data?.review;
  const fin = data?.finalize;
  const prTotal = prs ? prs.merged + prs.closed_unmerged : 0;

  return (
    <div className="mb-6 rounded-xl border border-gray-800 bg-gray-900/40 p-4">
      <div className="text-sm text-gray-300">Pipeline</div>
      <div className="text-xs text-gray-500 mb-3">Last {data?.months ?? 12} months</div>
      {error && <div className="text-sm text-red-300">{error}</div>}
      {!data && !error && <div className="text-xs text-gray-500">Loading…</div>}
      {c && prs && review && fin && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile
              testId="pipeline-agent-share"
              label="Written by agents"
              value={c.history_available ? formatShare(shareOf(c.agent, c.total)) : 'n/a'}
              detail={
                c.history_available ? (
                  <>
                    {c.agent} agent · {c.unmarked} no agent marker · {c.automation} automation, of{' '}
                    {c.total} commits on {c.default_branch ?? 'the default branch'}
                  </>
                ) : (
                  'No git history found for this project.'
                )
              }
            />
            <Tile
              testId="pipeline-merge-rate"
              label="PRs merged"
              value={formatShare(shareOf(prs.merged, prTotal))}
              detail={
                <>
                  {prs.merged} merged · {prs.closed_unmerged} closed without merging
                </>
              }
            />
            <Tile
              testId="pipeline-first-pass"
              label="Review approved first round"
              value={formatShare(shareOf(review.first_round_approved, review.sessions))}
              detail={
                <>
                  {review.first_round_approved} of {review.sessions} sessions ·{' '}
                  {review.changes_requested_rounds} of {review.rounds} rounds asked for changes
                </>
              }
            />
            <Tile
              testId="pipeline-infra"
              label="Finalize infra failures"
              value={formatShare(shareOf(fin.infra_error, fin.runs))}
              detail={
                <>
                  {fin.infra_error} infra errors · {fin.timed_out} timed out, of {fin.runs} runs
                </>
              }
            />
          </div>
          {c.history_available && (
            <div className="text-[11px] text-gray-500 mt-2" data-testid="pipeline-unmarked-note">
              {UNMARKED_COMMITS_NOTE}
            </div>
          )}
          {fin.top_infra_reasons.length > 0 && (
            <div className="mt-3">
              <div className="text-xs text-gray-400 mb-1">Top infra failure reasons</div>
              <ul className="text-[11px] text-gray-400 space-y-0.5" data-testid="pipeline-reasons">
                {fin.top_infra_reasons.map((r) => (
                  <li key={r.reason} className="flex justify-between gap-3">
                    <span className="truncate" title={r.reason}>
                      {r.reason}
                    </span>
                    <span className="text-gray-300 tabular-nums">{r.count}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}
