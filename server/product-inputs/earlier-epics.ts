/** The epics it planned before, and whether their measures moved. The results are the Hub's. */
import { getStmts } from '../db.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import { listProductRuns } from '../product-owner-store.js';
import type { ProductRunRow } from '../product-owner-schema.js';
import type { KanbanEpicRow } from '../types.js';
import {
  epicReviewText,
  type EpicReview,
  type LeftOutItem,
  type ProductCase,
} from '../../shared/utils/productOwner.js';
import { oneLineTitle } from './one-line.js';

const SHOWN = 10;

function line(run: ProductRunRow): string[] {
  const day = new Date(run.created_at).toISOString().slice(0, 10);
  if (run.state === 'nothing_to_do') {
    const left = (JSON.parse(run.left_out_json) as LeftOutItem[]).map(
      (item) => `  - left as it is: \`${item.id}\`, ${oneLineTitle(item.reason, 200)}`,
    );
    return [
      `- ${day}: nothing was worth building. ${oneLineTitle(run.nothing_reason ?? '', 300)}`,
      ...left,
    ];
  }
  if (run.state !== 'started' && run.state !== 'denied') return [];
  const epic = getStmts().getKanbanEpic.get(run.epic_id) as KanbanEpicRow | undefined;
  const name = `"${oneLineTitle(epic?.name ?? 'a deleted epic')}"`;
  if (run.state === 'denied') {
    return [`- ${day}: ${name} was planned, and a person denied its start. Do not plan it again.`];
  }
  if (run.result_json) {
    return [`- ${day}: ${epicReviewText(JSON.parse(run.result_json) as EpicReview)}`];
  }
  const measure = run.case_json ? (JSON.parse(run.case_json) as ProductCase).measureName : null;
  const state = run.epic_shipped_at
    ? `shipped, and it is too early to say whether ${measure ?? 'anything'} moved`
    : 'has not shipped';
  return [`- ${day}: ${name} ${state}.`];
}

registerProductInput<ProductRunRow[]>({
  key: 'earlier_epics',
  title: 'What you planned before',
  order: 40,
  read: ({ project }) => listProductRuns(project.id, SHOWN),
  render: (runs) => runs.flatMap(line).join('\n') || 'Nothing yet: this is your first plan.',
});
