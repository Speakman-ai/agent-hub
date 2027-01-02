/**
 * The card for a dispute or refund rate that is above its level. It is a production signal,
 * so the product owner has to plan it before features (`product-inputs/signals.ts`). It says
 * what a planner can work with and nothing that names a buyer.
 */
import { randomUUID } from 'crypto';
import { getDb, getStmts } from '../db.js';
import { listDeploymentsForReport } from '../deploy/deployment-store.js';
import { isColumnCancelled, isColumnDone, isColumnNotStarted } from '../kanban-blockers.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { getOrCreateBoard } from '../routes/board.js';
import { todoColumn } from '../signals/signal-cards.js';
import { serializeSourceMeta, type CardSourceType } from '../source-provenance.js';
import type { KanbanCardRow, KanbanColumnRow, Project } from '../types.js';
import {
  RATE_LABELS,
  RATE_WINDOW_DAYS,
  billingEventLines,
  billingEventTitle,
  percentText,
  rateCountText,
  type BillingEvent,
  type BillingRate,
  type BillingRateKind,
} from '../../shared/utils/billingEvents.js';
import { billingEvents, countedIn, rateWindow } from './billing-events.js';
import { changeText } from './plan-catalog.js';
import { listAppliedPlanChanges } from './plan-catalog-store.js';
import type { RevenueKey } from './revenue-store.js';

export const PAYMENT_RATE_SOURCE: CardSourceType = 'payment_rate';
const AUTHOR = 'Agent Hub payments';
const LISTED = 20;

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const sqlMs = (sql: string): number => Date.parse(`${sql.slice(0, 19).replace(' ', 'T')}Z`);

/** The newest ones, oldest first, and a line that says how many are left out. */
function newest(lines: string[]): string[] {
  const more = lines.length - LISTED;
  return [
    ...(more > 0 ? [`- ${more} earlier ones are not listed`] : []),
    ...lines.slice(-LISTED).map((line) => `- ${line}`),
  ];
}

/** "4 fraudulent, 1 duplicate", the most frequent first. */
function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([value, n]) => `${n} ${value}`)
    .join(', ');
}

/** What a planner can know of the plans, and that it is not what the buyers paid for. */
function planLines(events: BillingEvent[]): string[] {
  const line = (label: string, of: (e: BillingEvent) => string[]) => {
    const plans = events.map(of).filter((names) => names.length > 0);
    return plans.length ? [`- ${label}: ${tally(plans.map((names) => names.join(' and ')))}`] : [];
  };
  return [
    ...line('Current plans, when this card was filed', (e) => e.currentPlans),
    ...line('Plans of subscriptions that ended', (e) => e.endedPlans),
    '- The plans the buyers had when they paid are not known',
  ];
}

function cardText(key: RevenueKey, rate: BillingRate, shared: boolean, now: number): string {
  const { from, to } = rateWindow(key, now);
  const ids = new Set(countedIn(rate.kind, key, now).map((r) => r.id));
  const counted: BillingEvent[] = billingEvents(key, { from, to }).events.filter((e) =>
    ids.has(e.id),
  );
  const deploys = listDeploymentsForReport(key.projectId, from, now)
    .ended.filter((d) => d.environment === 'production' && d.status === 'success')
    .map((d) => `${day(sqlMs(d.completed_at!))}: ${d.ref.slice(0, 12)}`);
  const prices = listAppliedPlanChanges(key, from, now).map(
    (c) => `${day(c.endedAt!)}: ${changeText(c)}`,
  );
  const section = (title: string, lines: string[]): string[] =>
    lines.length === 0 ? [] : ['', `### ${title}`, '', ...lines];
  return [
    `${RATE_LABELS[rate.kind]} ${percentText(rate.percent!)} in the last ${RATE_WINDOW_DAYS} days: ${rateCountText(rate)}. The level is ${percentText(rate.level)}.`,
    '',
    rate.kind === 'dispute_rate'
      ? 'A high dispute rate can end the use of Stripe Managed Payments and bring fines from the card networks.'
      : 'Many buyers want their money back, and disputes often follow.',
    'It usually means that the app misleads or disappoints buyers: an unclear price or renewal, a cancel path that is hard to find, a paid feature that does not work, or a name on the statement nobody recognizes.',
    ...(shared
      ? [
          '',
          'Another project uses the same Stripe account, and some of this can be about that one.',
        ]
      : []),
    ...section('What is known', [
      `- Reasons: ${tally(counted.map((e) => e.reason?.replace(/_/g, ' ') ?? 'without a reason'))}`,
      ...planLines(counted),
    ]),
    ...section(
      'One by one',
      newest(
        counted.map((e) => `${billingEventTitle(e)}. ${billingEventLines(e).join(' ')}`).reverse(),
      ),
    ),
    ...section('Production deploys in that time', newest(deploys)),
    ...section('Price and plan changes in that time', newest(prices)),
    '',
    'Repair the app. Refunds, disputes and messages to buyers are not part of this: Stripe and the owner do those, and Agent Hub cannot. This card is closed by itself once the rate is no longer above its level, unless work on it has begun.',
    '',
    '### Acceptance criteria',
    '',
    '- [ ] The likely cause in the app is named, from the reasons and dates above',
    '- [ ] It is repaired, and a test fails without the change',
  ].join('\n');
}

/** The open card for this rate, whichever crossing it was filed for. */
function openCard(projectId: string, kind: BillingRateKind) {
  const cards = getDb()
    .prepare(
      `SELECT c.*, col.name AS column_name FROM kanban_cards c
         JOIN kanban_boards b ON b.id = c.board_id
         JOIN kanban_columns col ON col.id = c.column_id
        WHERE b.project_id = ? AND c.source_type = ? AND c.source_id = ? ORDER BY c.rowid DESC`,
    )
    .all(projectId, PAYMENT_RATE_SOURCE, kind) as Array<KanbanCardRow & { column_name: string }>;
  return cards.find((c) => !isColumnDone(c.column_name) && !isColumnCancelled(c.column_name));
}

const comment = (cardId: string, text: string): void =>
  void getStmts().createKanbanCardComment.run(randomUUID(), cardId, AUTHOR, text);

/** Files the card, or takes the one that is still open. Returns its id. */
export function fileRateCard(
  project: Project,
  key: RevenueKey,
  rate: BillingRate,
  { shared, now }: { shared: boolean; now: number },
): string {
  const open = openCard(project.id, rate.kind);
  if (open) {
    comment(
      open.id,
      `The rate of the Stripe account that is connected now went above its level: ${rateCountText(rate)}.`,
    );
    return open.id;
  }
  const stmts = getStmts();
  const { board, columns } = getOrCreateBoard(stmts, project.id, { includeCards: false });
  const column = todoColumn(columns);
  const siblings = stmts.getKanbanCardsByColumn.all(column.id) as KanbanCardRow[];
  const id = randomUUID();
  stmts.createKanbanCard.run(
    ...[id, column.id, board.id],
    `${RATE_LABELS[rate.kind]} too high: ${percentText(rate.percent!)}, ${rateCountText(rate)}`,
    cardText(key, rate, shared, now),
    'high',
    null, // assignee
    'signal,payments',
    null, // session_id
    null, // github_issue_url
    automaticWorkOwner(project),
    null, // assign_model
    siblings.length > 0 ? Math.max(...siblings.map((c) => c.position)) + 1 : 0,
  );
  stmts.setKanbanCardProvenance.run(
    ...[PAYMENT_RATE_SOURCE, rate.kind, serializeSourceMeta({ source: PAYMENT_RATE_SOURCE }), id],
  );
  return id;
}

/** The rate was read and is not above its level. Returns whether a card was touched. */
export function settleRateCard(projectId: string, rate: BillingRate): boolean {
  const card = openCard(projectId, rate.kind);
  if (!card) return false;
  comment(card.id, `The rate is no longer above its level: ${rateCountText(rate)}.`);
  // Work that is under way ends by its own merge.
  if (!isColumnNotStarted(card.column_name) || card.session_id) return true;
  const columns = getStmts().getKanbanColumns.all(card.board_id) as KanbanColumnRow[];
  const done = columns.find((c) => isColumnDone(c.name));
  if (done) getStmts().moveKanbanCard.run(done.id, 0, card.id);
  return true;
}
