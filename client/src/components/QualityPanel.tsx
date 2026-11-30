import { useEffect, useState } from 'react';
import { api } from '../utils/api';
import {
  formatRevertRate,
  mergedSourceLabel,
  overallRevertRate,
  REVERT_RATE_UNDERCOUNT_NOTE,
  shortMonth,
  type QualityStatsResponse,
} from '@shared/utils/qualityStats';

/** Bars on a shared scale: `back` is the full bar, `front` overlays its share. */
function PairedBars({
  labels,
  back,
  front,
  backColor,
  frontColor,
  caption,
  testId,
}: {
  labels: string[];
  back: number[];
  front: number[];
  backColor: string;
  frontColor: string;
  caption: (i: number) => string;
  testId: string;
}) {
  const max = Math.max(1, ...back, ...front);
  return (
    <div>
      <div
        className="flex items-end gap-1 h-20"
        role="img"
        aria-label={testId}
        data-testid={testId}
      >
        {labels.map((label, i) => (
          <div
            key={label}
            className="flex-1 h-full bg-gray-700/40 rounded-sm relative"
            title={caption(i)}
          >
            <div
              className={`absolute bottom-0 left-0 right-0 ${backColor} rounded-sm`}
              style={{ height: `${(back[i] / max) * 100}%` }}
            />
            <div
              className={`absolute bottom-0 left-0 right-0 ${frontColor} rounded-sm`}
              style={{ height: `${(front[i] / max) * 100}%` }}
            />
          </div>
        ))}
      </div>
      <div className="flex gap-1 mt-1">
        {labels.map((label) => (
          <span key={label} className="flex-1 text-center text-[10px] text-gray-600">
            {shortMonth(label)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Revert rate and corrections turned into checks, per month. */
export default function QualityPanel({ projectId }: { projectId: string }) {
  const [data, setData] = useState<QualityStatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setData(null);
    api
      .getProjectQualityStats(projectId)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load quality');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const labels = data?.buckets.map((b) => b.label) ?? [];

  return (
    <div className="mb-6 rounded-xl border border-gray-800 bg-gray-900/40 p-4">
      <div className="text-sm text-gray-300">Agent quality</div>
      <div className="text-xs text-gray-500 mb-3">Last {labels.length || 12} months</div>
      {error && <div className="text-sm text-red-300">{error}</div>}
      {!data && !error && <div className="text-xs text-gray-500">Loading…</div>}
      {data && (
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <div className="flex items-baseline justify-between mb-2">
              <span className="text-sm text-gray-300">Revert rate</span>
              <span className="text-xs text-gray-400">
                {formatRevertRate(overallRevertRate(data))} · {data.reverts.total_reverts} reverts /{' '}
                {data.reverts.total_merged_prs} merged PRs
              </span>
            </div>
            <PairedBars
              testId="revert-rate-chart"
              labels={labels}
              back={data.reverts.merged_prs}
              front={data.reverts.reverts}
              backColor="bg-emerald-500/60"
              frontColor="bg-red-500"
              caption={(i) =>
                `${labels[i]}: ${data.reverts.reverts[i]} reverts, ${data.reverts.merged_prs[i]} merged PRs, ${formatRevertRate(data.reverts.revert_rate[i])}`
              }
            />
            <div className="flex gap-1 mt-0.5">
              {labels.map((label, i) => (
                <span key={label} className="flex-1 text-center text-[10px] text-gray-400">
                  {formatRevertRate(data.reverts.revert_rate[i])}
                </span>
              ))}
            </div>
            <div className="text-[11px] text-gray-500 mt-2">
              <span className="text-red-400">Reverts</span> over{' '}
              <span className="text-emerald-400">merged PRs</span>. {mergedSourceLabel(data)}.
            </div>
            {!data.reverts.history_available && (
              <div className="text-[11px] text-amber-400 mt-1">
                No git history found for this project, so reverts cannot be counted.
              </div>
            )}
            <div className="text-[11px] text-gray-500 mt-1" data-testid="revert-undercount-note">
              {REVERT_RATE_UNDERCOUNT_NOTE}
            </div>
          </div>
          <div>
            <div className="flex items-baseline justify-between mb-2">
              <span className="text-sm text-gray-300">Corrections turned into checks</span>
              <span className="text-xs text-gray-400">
                {data.corrections.shipped_total} shipped · {data.corrections.started_total} started
              </span>
            </div>
            <PairedBars
              testId="corrections-chart"
              labels={labels}
              back={data.corrections.started_cumulative}
              front={data.corrections.shipped_cumulative}
              backColor="bg-indigo-500/30"
              frontColor="bg-indigo-500"
              caption={(i) =>
                `${labels[i]}: ${data.corrections.shipped_cumulative[i]} shipped, ${data.corrections.started_cumulative[i]} started (running total)`
              }
            />
            <div className="text-[11px] text-gray-500 mt-2">
              Running total. <span className="text-indigo-400">Shipped</span> checks merged;{' '}
              <span className="text-indigo-300/70">started</span> includes attempts that never
              merged.
              {data.corrections.shipped_without_rule_name > 0 && (
                <> {data.corrections.shipped_without_rule_name} shipped without a rule name.</>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
