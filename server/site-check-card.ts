/**
 * The one card for what a check of an app's site found wrong. Looks that find the same add
 * nothing to it, and it is closed once later ones saw that nothing is wrong. What a check
 * could not decide opens no card and closes none.
 *
 * It is not a production signal. It names the setup rows it repairs (`setup:<id>`), so the
 * product owner plans it with setup that is missing, after problems in production and
 * security findings and before features.
 */
import { randomUUID } from 'crypto';
import { getDb, getStmts } from './db.js';
import { isColumnCancelled, isColumnDone, isColumnNotStarted } from './kanban-blockers.js';
import { automaticWorkOwner } from './project-autonomy.js';
import { getOrCreateBoard } from './routes/board.js';
import { todoColumn } from './signals/signal-cards.js';
import type { SiteCheckRecord, SiteFault } from './site-check-results.js';
import { serializeSourceMeta, type CardSourceType } from './source-provenance.js';
import type { KanbanCardRow, KanbanColumnRow, Project } from './types.js';

/** What is special about the card of one kind of check. */
export interface CheckCardKind {
  source: CardSourceType;
  title: string;
  labels: string;
  /** Who its comments are by. */
  author: string;
  /** Where and how it looked, as a sentence that ends before the list of faults. */
  intro: (origin: string) => string;
  titleOf: (item: string) => string;
  /** What looked, such as "check of the live site". */
  what: string;
  /** After what it looks, such as "deploy". */
  after: string;
}

/** A card is done a moment before or after the deploy of its own merge is recorded. */
const MERGE_SLACK_MS = 60_000;

export type CardOfCheck = Pick<SiteCheckRecord, 'cardId' | 'cardFaults' | 'cardBody'>;
/** `cardFaults` of an open card whose faults are gone. */
const NOTHING_WRONG = '';
const NO_CARD: CardOfCheck = { cardId: null, cardFaults: null, cardBody: null };

/** What the site itself does wrong. An app that never claimed an item only lacks it. */
export const faultsForCard = (faults: readonly SiteFault[]): SiteFault[] =>
  faults.filter((f) => !f.notClaimed);

function cardText(
  kind: CheckCardKind,
  faults: SiteFault[],
  origin: string,
  earlier: KanbanCardRow | null,
): string {
  const items = [...new Set(faults.map((f) => f.item))];
  return [
    `${kind.intro(origin)} This is missing or wrong:`,
    '',
    ...faults.map((f) => `- ${f.text}`),
    '',
    `The app stays live. The card is closed once a later check finds none of this.${earlier ? ` An earlier card for this check was #${earlier.short_id}.` : ''}`,
    '',
    '### Acceptance criteria',
    '',
    ...items.map((id) => `- [ ] ${kind.titleOf(id)} works as Agent Hub asks for it (setup:${id})`),
    '- [ ] A test in the repository fails without the change',
  ].join('\n');
}

function fileCard(
  kind: CheckCardKind,
  project: Project,
  description: string,
  meta: { deploymentId: string; codes: string },
): string {
  const stmts = getStmts();
  const { board, columns } = getOrCreateBoard(stmts, project.id, { includeCards: false });
  const column = todoColumn(columns);
  const siblings = stmts.getKanbanCardsByColumn.all(column.id) as KanbanCardRow[];
  const id = randomUUID();
  stmts.createKanbanCard.run(
    ...[id, column.id, board.id, kind.title, description, 'medium'],
    null, // assignee
    kind.labels,
    null, // session_id
    null, // github_issue_url
    automaticWorkOwner(project),
    null, // assign_model
    siblings.length > 0 ? Math.max(...siblings.map((c) => c.position)) + 1 : 0,
  );
  stmts.setKanbanCardProvenance.run(
    ...[kind.source, meta.deploymentId, serializeSourceMeta(meta), id],
  );
  return id;
}

/** Bring the card in line with what was found. Call it in a transaction. */
export function syncCheckCard(
  kind: CheckCardKind,
  project: Project,
  before: CardOfCheck | null,
  found: {
    /** All that is wrong as far as is known. */
    faults: readonly SiteFault[];
    /** Codes of those the last check saw. It could not decide the others. */
    decided: ReadonlySet<string>;
    origin: string;
    deploymentId: string;
    deployedAt: number;
  },
): CardOfCheck {
  const stmts = getStmts();
  const card = before?.cardId
    ? ((stmts.getKanbanCard.get(before.cardId) as KanbanCardRow | undefined) ?? null)
    : null;
  const column = card
    ? (stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined)?.name
    : undefined;
  const isDone = isColumnDone(column);
  const isOpen = !!card && !isDone && !isColumnCancelled(column);
  // A card is opened for what was seen now, and an open one goes on naming what it names.
  const known = faultsForCard(found.faults);
  const named = new Set(isOpen ? before!.cardFaults?.split(',') : []);
  const faults = known.filter((f) => found.decided.has(f.code) || named.has(f.code));
  const codes = faults
    .map((f) => f.code)
    .sort()
    .join(',');
  const comment = (text: string) =>
    stmts.createKanbanCardComment.run(randomUUID(), card!.id, kind.author, text);

  if (faults.length === 0) {
    // What is left is undecided, which files nothing and forgets no card.
    if (!isOpen) return known.length > 0 && before ? before : NO_CARD;
    if (before!.cardFaults !== NOTHING_WRONG) {
      comment(`A later ${kind.what} found none of this.`);
    }
    // Work that is under way ends by its own merge. Until then the card stands for the site,
    // so that what comes back meanwhile files no second one.
    if (!isColumnNotStarted(column) || card.session_id) {
      return { ...before!, cardFaults: NOTHING_WRONG };
    }
    const columns = stmts.getKanbanColumns.all(card.board_id) as KanbanColumnRow[];
    const done = columns.find((c) => isColumnDone(c.name));
    if (done) stmts.moveKanbanCard.run(done.id, 0, card.id);
    return NO_CARD;
  }
  if (isOpen) {
    if (codes === before!.cardFaults) return before!;
    const body = cardText(kind, faults, found.origin, null);
    const untouched = card.description === before!.cardBody && !card.session_id;
    if (untouched) {
      getDb()
        .prepare(
          `UPDATE kanban_cards SET description = ?, updated_at = datetime('now') WHERE id = ?`,
        )
        .run(body, card.id);
    }
    const textOf = (seen: boolean) =>
      faults
        .filter((f) => found.decided.has(f.code) === seen)
        .map((f) => f.text)
        .join(' ');
    comment(
      [
        textOf(true) && `The check after a later ${kind.after} found this: ${textOf(true)}`,
        textOf(false) && `It could not tell whether this is repaired: ${textOf(false)}`,
      ]
        .filter(Boolean)
        .join(' '),
    );
    return { ...before!, cardFaults: codes, ...(untouched && { cardBody: body }) };
  }
  const refused = new Set(before?.cardFaults?.split(','));
  // A person cancelled or deleted it, and nothing else is wrong since.
  if (before?.cardId && !isDone && faults.every((f) => refused.has(f.code))) return before;
  // Its change was merged after this version was chosen, so the next deploy decides.
  const doneAt = card?.completed_at ? Date.parse(`${card.completed_at.replace(' ', 'T')}Z`) : 0;
  if (isDone && doneAt > found.deployedAt + MERGE_SLACK_MS) return before!;
  const body = cardText(kind, faults, found.origin, isDone ? card : null);
  const meta = { deploymentId: found.deploymentId, codes };
  return { cardId: fileCard(kind, project, body, meta), cardFaults: codes, cardBody: body };
}
