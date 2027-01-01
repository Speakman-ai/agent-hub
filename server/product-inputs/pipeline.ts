/** How well changes get through review, checks and QA, and what reached production broken. */
import { registerProductInput } from '../product-owner-input-registry.js';
import { computePipelineMetrics, loadPipelineFacts } from '../pipeline-metrics.js';
import { pipelineFactSources } from '../pipeline-metrics-sources.js';
import type { PipelineFigure, PipelineMetricsGroup } from '../../shared/utils/pipelineMetrics.js';

const DAYS = 30;

const share = ({ numerator, denominator, rate }: PipelineFigure): string =>
  rate === null
    ? `too few to tell (${numerator} of ${denominator})`
    : `${Math.round(rate * 100)}% (${numerator} of ${denominator})`;

registerProductInput<PipelineMetricsGroup>({
  key: 'pipeline',
  title: 'How changes went in the last 30 days',
  order: 70,
  read: async ({ project, org, now }) => {
    const at = new Date(now);
    const window = { since: now - DAYS * 86_400_000, until: now, bucket: 'month' as const };
    const sources = pipelineFactSources(project);
    const facts = await loadPipelineFacts(org.db, { ...sources, window, now: at });
    return computePipelineMetrics(facts, window, at).overall;
  },
  render: (m) =>
    m.merged_cards === 0
      ? 'Nothing was merged.'
      : [
          `- ${m.merged_cards} tickets merged, ${m.unmerged_runs} attempts ended without a merge`,
          `- review passed the first time: ${share(m.review_first_pass)}`,
          `- checks passed the first time: ${share(m.ci_first_pass)}`,
          `- QA passed the first time: ${share(m.qa_first_pass)}`,
          `- defects that reached production: ${m.escaped_defects.numerator}, from ${m.escaped_defects.cards_with_defects} tickets`,
        ].join('\n'),
});
