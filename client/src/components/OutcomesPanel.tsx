import { useEffect, useState } from 'react';
import { api } from '../utils/api';
import {
  formatMeanFixRounds,
  formatPassRate,
  formatTopCounts,
  isOutcomesLedgerEmpty,
  OUTCOME_GROUP_BY_OPTIONS,
  OUTCOME_RANGE_OPTIONS,
  outcomeGroupLabel,
  type OutcomeGroupBy,
  type OutcomesResponse,
  unattributedToolErrorsNote,
} from '@shared/utils/outcomes';

export function Toggle<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div
      className="flex rounded-lg overflow-hidden border border-gray-700"
      role="group"
      aria-label={label}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`px-2.5 py-1 text-xs ${
            value === o.value
              ? 'bg-indigo-600 text-white'
              : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Finalize outcome ledger for the Stats page: pass rate and friction per group. */
export default function OutcomesPanel({ projectId }: { projectId: string }) {
  const [groupBy, setGroupBy] = useState<OutcomeGroupBy>('agent');
  const [range, setRange] = useState('30d');
  const [data, setData] = useState<OutcomesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setData(null);
    api
      .getProjectOutcomes(projectId, { groupBy, range })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load outcomes');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, groupBy, range]);

  return (
    <div className="mb-6 rounded-xl border border-gray-800 bg-gray-900/40 p-4">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
        <div>
          <div className="text-sm text-gray-300">Outcomes</div>
          {data && data.totals.runs > 0 && (
            <div className="text-xs text-gray-500 mt-0.5">
              {data.totals.runs} Finalize runs · {formatPassRate(data.totals.pass_rate)} passed ·{' '}
              {formatMeanFixRounds(data.totals.mean_fix_rounds)} fix rounds on average
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Toggle
            label="Group outcomes by"
            options={OUTCOME_GROUP_BY_OPTIONS}
            value={groupBy}
            onChange={setGroupBy}
          />
          <Toggle
            label="Outcome range"
            options={OUTCOME_RANGE_OPTIONS}
            value={range}
            onChange={setRange}
          />
        </div>
      </div>

      {error && <div className="text-xs text-red-300">{error}</div>}
      {!data && !error && <div className="text-xs text-gray-500">Loading outcomes…</div>}
      {data && isOutcomesLedgerEmpty(data) && (
        <div className="text-xs text-gray-500">No Finalize runs or tool errors in this range.</div>
      )}
      {data && unattributedToolErrorsNote(data) && (
        <div className="text-xs text-gray-500 mb-2">{unattributedToolErrorsNote(data)}</div>
      )}
      {data && data.groups.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500">
                <th className="py-1 pr-3 font-normal">
                  {OUTCOME_GROUP_BY_OPTIONS.find((o) => o.value === data.group_by)?.label}
                </th>
                <th className="py-1 pr-3 font-normal text-right">Runs</th>
                <th className="py-1 pr-3 font-normal text-right">Pass rate</th>
                <th className="py-1 pr-3 font-normal text-right">Fix rounds</th>
                <th className="py-1 pr-3 font-normal">Top review findings</th>
                <th className="py-1 font-normal">Top tool errors</th>
              </tr>
            </thead>
            <tbody>
              {data.groups.map((g) => (
                <tr key={g.key ?? ''} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1.5 pr-3 max-w-[12rem] truncate" title={g.key ?? ''}>
                    {outcomeGroupLabel(g.key, data.group_by)}
                  </td>
                  <td className="py-1.5 pr-3 text-right">{g.runs}</td>
                  <td className="py-1.5 pr-3 text-right">{formatPassRate(g.pass_rate)}</td>
                  <td className="py-1.5 pr-3 text-right">
                    {formatMeanFixRounds(g.mean_fix_rounds)}
                  </td>
                  <td className="py-1.5 pr-3 text-gray-400">
                    {formatTopCounts(g.top_review_categories)}
                  </td>
                  <td className="py-1.5 text-gray-400">{formatTopCounts(g.top_tool_errors)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
