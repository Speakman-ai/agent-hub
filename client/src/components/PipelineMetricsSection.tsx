import { useCallback, useState } from 'react';
import PipelineItemsDialog, { type PipelineLinks } from './PipelineItemsDialog';
import type { PipelineFigureKey, PipelineMetrics } from '@shared/utils/pipelineMetrics';
import {
  formatPipelineFigure,
  PIPELINE_FIGURE_HINTS,
  PIPELINE_FIGURE_LABELS,
  pipelineAgentName,
  pipelineCoverage,
  pipelineTrend,
  shownPipelineFigures,
  type PipelineItemsTarget,
} from '@shared/utils/pipelineFigures';

/** Bars per period. One without enough data is a faint stub, never a zero. */
function Trend({ figure, metrics }: { figure: PipelineFigureKey; metrics: PipelineMetrics }) {
  const { bars, summary } = pipelineTrend(figure, metrics);
  return (
    <div className="mt-3">
      <div
        className="flex h-12 items-end gap-[2px]"
        role="img"
        aria-label={`${PIPELINE_FIGURE_LABELS[figure]}, trend. ${summary}`}
        data-testid={`pipeline-trend-${figure}`}
      >
        {bars.map((bar) => (
          <div
            key={bar.start}
            title={bar.caption}
            className="relative h-full min-w-[1px] flex-1 rounded-sm bg-gray-700/30"
          >
            <div
              data-enough={bar.height !== null}
              className={`absolute bottom-0 left-0 right-0 rounded-sm ${bar.height === null ? 'bg-gray-600/50' : 'bg-indigo-500'}`}
              style={{ height: bar.height === null ? '2px' : `max(3px, ${bar.height * 100}%)` }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-gray-600">
        <span>{bars[0]?.label}</span>
        {bars.length > 1 && <span>{bars.at(-1)?.label}</span>}
      </div>
      <p className="mt-1 text-[11px] text-gray-400">{summary}</p>
    </div>
  );
}

/** First-pass rates, human touches, escaped defects and cost, in total and per agent. */
export default function PipelineMetricsSection({
  projectId,
  metrics,
  agents,
  ...links
}: PipelineLinks & {
  projectId: string;
  metrics: PipelineMetrics;
  agents?: ReadonlyArray<{ id: string; name?: string }>;
}) {
  const [target, setTarget] = useState<PipelineItemsTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const { overall, by_agent: byAgent } = metrics;
  const figures = shownPipelineFigures(overall);

  return (
    <div data-testid="pipeline-metrics">
      <p className="mb-3 text-xs text-gray-400" data-testid="pipeline-coverage">
        {pipelineCoverage(overall)}
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {figures.map((figure) => {
          const { value, enough, counts, notes } = formatPipelineFigure(figure, overall);
          return (
            <div
              key={figure}
              data-testid={`pipeline-figure-${figure}`}
              className="rounded-lg border border-gray-800 bg-gray-900/60 p-3"
            >
              <div className="text-xs text-gray-300">{PIPELINE_FIGURE_LABELS[figure]}</div>
              <div
                className={`mt-0.5 font-semibold ${enough ? 'text-xl text-gray-100' : 'text-base text-gray-400'}`}
              >
                {value}
              </div>
              <button
                type="button"
                onClick={() => setTarget({ figure })}
                aria-label={`${PIPELINE_FIGURE_LABELS[figure]}: ${counts}. Show what is behind it`}
                className="text-left text-[11px] text-sky-300 hover:underline"
              >
                {counts}
              </button>
              <p className="mt-1 text-[11px] text-gray-500">{PIPELINE_FIGURE_HINTS[figure]}</p>
              {notes.map((note) => (
                <p key={note} className="mt-1 text-[11px] text-gray-400">
                  {note}
                </p>
              ))}
              <Trend figure={figure} metrics={metrics} />
            </div>
          );
        })}
      </div>

      {byAgent.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-xs" data-testid="pipeline-agents">
            <thead>
              <tr className="text-left text-gray-500">
                <th className="py-1 pr-3 font-normal">Agent</th>
                <th className="py-1 pr-3 font-normal">Merged cards</th>
                {figures.map((figure) => (
                  <th key={figure} className="py-1 pr-3 font-normal">
                    {PIPELINE_FIGURE_LABELS[figure]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {byAgent.map((group) => {
                const name = pipelineAgentName(group.agent_id, agents);
                return (
                  <tr key={group.agent_id ?? ''} className="border-t border-gray-800 align-top">
                    <td className="max-w-[12rem] truncate py-1.5 pr-3 text-gray-300" title={name}>
                      {name}
                    </td>
                    <td className="py-1.5 pr-3 text-gray-300">{group.merged_cards}</td>
                    {figures.map((figure) => {
                      const { value, enough, counts } = formatPipelineFigure(figure, group);
                      return (
                        <td key={figure} className="py-1.5 pr-3">
                          <div className={enough ? 'text-gray-200' : 'text-gray-500'}>{value}</div>
                          <button
                            type="button"
                            onClick={() => setTarget({ figure, agentId: group.agent_id })}
                            aria-label={`${name}, ${PIPELINE_FIGURE_LABELS[figure]}: ${counts}. Show what is behind it`}
                            className="text-left text-[11px] text-sky-300 hover:underline"
                          >
                            {counts}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {target && (
        <PipelineItemsDialog
          {...links}
          projectId={projectId}
          target={target}
          window={metrics.window}
          agents={agents}
          onClose={close}
        />
      )}
    </div>
  );
}
