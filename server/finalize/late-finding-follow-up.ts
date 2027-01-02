/**
 * File the review findings a Finalize run waived.
 *
 * `review-round-scope.ts` lets a run pass over a finding raised late, on code
 * unchanged since the previous round. Once the run is ready to push nobody is
 * asked to act on it, so any such finding that is still open becomes one card
 * on the project board.
 *
 * This runs at every automation level. The waiver turns the verdict into
 * `approved` at every level, so a person pushing by hand reads "Review
 * approved" and is no more likely to see the finding than Auto Merge is.
 */
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import type {
  BroadcastFn,
  FinalizeReviewFindingRow,
  FinalizeReviewRoundRow,
  FinalizeRunRow,
  KanbanCardRow,
  KanbanColumnRow,
  SessionRow,
  Stmts,
} from '../types.js';
import { getOrCreateBoard, linkCardToEpic } from '../routes/board.js';
import { isColumnDone } from '../kanban-blockers.js';
import { parseSourceMeta, serializeSourceMeta } from '../source-provenance.js';
import {
  ACCEPTED_FINDING_NOTE_MARKER,
  isDeferredFinding,
  waivedFindingText,
} from './late-finding-note.js';
import { blockingFindings } from './review-convergence.js';
import {
  findingBodySimilarity,
  laterFindingStillRaises,
  STILL_RAISED_BODY_SIMILARITY,
} from './review-history.js';
import { collectLineEditsSince, editsFindingLines, type LineEdits } from './review-round-scope.js';
import { defaultRunGit } from './reviewer-dispatch.js';
import { formatFindingAnchor, type FinalizeFollowUpCard } from './run-summary-data.js';

export const LATE_FINDING_CARD_LABEL = 'review-follow-up';
const LATE_FINDING_CARD_SOURCE = 'finalize_review';
const COMMENT_AUTHOR = 'finalize';
const MAX_TITLE_LEN = 80;
/** Bounds the retry-chain walk against a corrupt `retry_of_run_id` cycle. */
const MAX_RUN_CHAIN = 50;

export interface FileLateFindingFollowUpsDeps {
  db: Database;
  stmts: Stmts;
  broadcast: BroadcastFn;
  runGit?: Parameters<typeof collectLineEditsSince>[0]['runGit'];
}

export interface FileLateFindingFollowUpsArgs {
  /** The run whose review vouches for the branch. */
  reviewRunId: string;
  sessionId: string | null;
  /** The card the run is anchored to. */
  cardId: string;
  projectId: string;
  worktreePath: string;
  /** The commit that passed. */
  headSha: string;
  env?: NodeJS.ProcessEnv;
  /** A round whose blocking findings a person chose to ship with; all are filed. */
  acceptedRound?: number;
}

type Finding = FinalizeReviewFindingRow;
/** With the commit its line numbers refer to. */
type LocatedFinding = Finding & { head_sha: string | null };

/** The run and the runs it retried, oldest first: a retry restarts at round 1. */
export function runChain(stmts: Pick<Stmts, 'getFinalizeRun'>, runId: string): string[] {
  const chain: string[] = [];
  let next: string | null = runId;
  while (next && !chain.includes(next) && chain.length < MAX_RUN_CHAIN) {
    chain.unshift(next);
    const row = stmts.getFinalizeRun.get(next) as FinalizeRunRow | undefined;
    next = row?.retry_of_run_id ?? null;
  }
  return chain;
}

/**
 * Dropping a finding here loses it for good, so similarity (of wording, or of
 * place) may only keep a finding or choose which card its text goes on. It
 * never drops one: findings worded alike on one line can be separate defects.
 */
function soundsAlike(a: Finding, b: Finding): boolean {
  return (
    a.file_path.trim() === b.file_path.trim() &&
    findingBodySimilarity(a.body, b.body) >= STILL_RAISED_BODY_SIMILARITY
  );
}

/** Rows that say exactly the same thing about the same lines of the same commit. */
function isDuplicate(a: LocatedFinding, b: LocatedFinding): boolean {
  if (a.id === b.id) return true;
  return (
    a.head_sha !== null &&
    a.head_sha === b.head_sha &&
    a.file_path === b.file_path &&
    a.line_start === b.line_start &&
    a.line_end === b.line_end &&
    waivedFindingText(a.body) === waivedFindingText(b.body)
  );
}

/**
 * Waived findings nothing has shown to be fixed.
 *
 * The only proof of a fix is an edit to the finding's own lines. Later rounds
 * prove nothing: silence may be the reviewer passing over the code again, and
 * a similar blocker that got fixed may have been about another place. They can
 * only keep a finding open, when the final round still raises the issue.
 */
export async function selectOpenLateFindings(args: {
  /** Oldest first. */
  rounds: readonly FinalizeReviewRoundRow[];
  findings: readonly LocatedFinding[];
  /** Edits since a commit, numbered as of it; null when git cannot say. */
  editsSince: (sha: string) => Promise<ReadonlyMap<string, LineEdits> | null>;
}): Promise<LocatedFinding[]> {
  if (
    !args.findings.some((f) => waivedFindingText(f.body) !== null && !isDeferredFinding(f.body))
  ) {
    return [];
  }
  const finalRound = args.rounds[args.rounds.length - 1]?.id;
  const edited = async (finding: LocatedFinding): Promise<boolean> => {
    if (!finding.head_sha) return false;
    const edits = await args.editsSince(finding.head_sha);
    return edits !== null && editsFindingLines(finding, edits);
  };
  // A QA fix can follow the last review without another review pass. Even a
  // finding in that pass may now be fixed, so only unchanged findings uphold
  // earlier ones. Silence alone still never settles a finding.
  const stillOpenInFinalRound: LocatedFinding[] = [];
  for (const finding of args.findings) {
    if (finding.round_id === finalRound && !(await edited(finding))) {
      stillOpenInFinalRound.push(finding);
    }
  }
  const open: LocatedFinding[] = [];
  for (const finding of args.findings) {
    if (waivedFindingText(finding.body) === null || isDeferredFinding(finding.body)) continue;
    if (open.some((f) => isDuplicate(f, finding))) continue;
    const stillRaised = stillOpenInFinalRound.some((f) => soundsAlike(finding, f));
    if (!stillRaised && (await edited(finding))) continue;
    open.push(finding);
  }
  return open;
}

/** Every finding of a run and the runs it retried, oldest first. */
function loadFindings(stmts: Stmts, reviewRunId: string) {
  const chain = runChain(stmts, reviewRunId);
  const rounds = chain.flatMap(
    (id) => stmts.listFinalizeReviewRoundsForRun.all(id) as FinalizeReviewRoundRow[],
  );
  const headShas = new Map(rounds.map((r) => [r.id, r.head_sha ?? null]));
  const findings = chain
    .flatMap((id) => stmts.listFinalizeReviewFindingsForRun.all(id) as Finding[])
    .map((f): LocatedFinding => ({ ...f, head_sha: headShas.get(f.round_id) ?? null }));
  return { rounds, findings };
}

/**
 * The waived findings of a run still open at `headSha`. Both the follow-up card
 * and the fix requests read them here, so what a fix turn settled gets no card.
 */
export async function listOpenLateFindings(
  deps: Pick<FileLateFindingFollowUpsDeps, 'db' | 'stmts' | 'runGit'>,
  args: Pick<FileLateFindingFollowUpsArgs, 'reviewRunId' | 'worktreePath' | 'headSha' | 'env'>,
): Promise<LocatedFinding[]> {
  const { rounds, findings } = loadFindings(deps.stmts, args.reviewRunId);
  const diffs = new Map<string, ReturnType<typeof collectLineEditsSince>>();
  const editsSince = (sha: string): ReturnType<typeof collectLineEditsSince> => {
    let diff = diffs.get(sha);
    if (!diff) {
      diff = collectLineEditsSince({
        cwd: args.worktreePath,
        env: args.env,
        reviewedSha: sha,
        headSha: args.headSha,
        runGit: deps.runGit ?? defaultRunGit,
      });
      diffs.set(sha, diff);
    }
    return diff;
  };
  const open = await selectOpenLateFindings({ rounds, findings, editsSince });
  return open.filter((f) => !isWithdrawn(deps.db, f));
}

/** The reviewer withdrew this very finding after a reply on it. */
function isWithdrawn(db: Database, finding: Finding): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM finalize_finding_replies
          WHERE run_id = ? AND finding_id IN (?, ?) AND outcome = 'withdrawn' LIMIT 1`,
      )
      .get(finding.run_id, finding.id, finding.thread_id ?? finding.id),
  );
}

interface FiledCard {
  card: KanbanCardRow;
  runId: string | null;
  findings: LocatedFinding[];
}

/** Follow-up cards earlier runs of this session filed. */
function cardsFiledForSession(
  deps: FileLateFindingFollowUpsDeps,
  sessionId: string,
  boardId: string,
) {
  const rows = deps.db
    .prepare(
      `SELECT * FROM kanban_cards
        WHERE board_id = ? AND source_type = ? AND json_extract(source_meta, '$.sessionId') = ?`,
    )
    .all(boardId, LATE_FINDING_CARD_SOURCE, sessionId) as KanbanCardRow[];
  return rows.map((card): FiledCard => {
    const ids = parseSourceMeta(card.source_meta)?.findingIds;
    const findings = deps.db
      .prepare(
        `SELECT f.*, r.head_sha FROM finalize_review_findings f
           LEFT JOIN finalize_review_rounds r ON r.id = f.round_id
          WHERE f.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(Array.isArray(ids) ? ids : [])) as LocatedFinding[];
    return { card, runId: card.source_id ?? null, findings };
  });
}

/** Put a related finding on a card that is already open, and record that it holds it. */
function addFindingToCard(stmts: Stmts, holder: FiledCard, f: LocatedFinding): void {
  holder.findings.push(f);
  stmts.createKanbanCardComment.run(
    randomUUID(),
    holder.card.id,
    COMMENT_AUTHOR,
    [
      `Another review finding at or near this one is still open (run ${f.run_id}):`,
      '',
      `\`${f.file_path}\` ${formatFindingAnchor({ lineStart: f.line_start, lineEnd: f.line_end })}`,
      '',
      waivedFindingText(f.body) ?? f.body,
    ].join('\n'),
  );
  stmts.setKanbanCardProvenance.run(
    LATE_FINDING_CARD_SOURCE,
    holder.runId,
    serializeSourceMeta({
      ...parseSourceMeta(holder.card.source_meta),
      findingIds: holder.findings.map((held) => held.id),
    }),
    holder.card.id,
  );
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`;
}

/** Card title and description for a run's open late findings. Pure. */
export function buildLateFindingCard(args: {
  findings: readonly Finding[];
  runId: string;
  session: Pick<SessionRow, 'id' | 'agent_id' | 'name'> | null;
  sourceCard: Pick<KanbanCardRow, 'title'> | null;
  /** A person chose to ship with these findings. */
  accepted?: boolean;
}): { title: string; description: string } {
  const { findings, runId, session, sourceCard } = args;
  const from = sourceCard?.title ?? session?.name ?? 'a Finalize run';
  const first = (waivedFindingText(findings[0]!.body) ?? findings[0]!.body)
    .replace(/\*\*\[\d+\s*\/\s*10\]\*\*/, '')
    .replace(/[*_`]/g, (c) => (c === '_' ? c : ''))
    .replace(/\s+/g, ' ')
    .trim();
  const title = clip(
    findings.length === 1
      ? `Review follow-up: ${first}`
      : `Review follow-up: ${findings.length} findings from ${from}`,
    MAX_TITLE_LEN,
  );
  const sessionLine = session
    ? `- Session: [${(session.name || 'open session').replace(/([\\[\]])/g, '\\$1')}](/#/chat?${new URLSearchParams(
        { session: session.id, agent: session.agent_id, run: runId },
      ).toString()}) (\`${session.id}\`)`
    : null;
  const description = [
    args.accepted
      ? 'Finalize review kept finding problems in the same file, and a person chose to ship with these findings open and follow up here.'
      : 'Finalize review raised this late, on code that had not changed since the previous round, so it did not block the run. It was still open when the run passed.',
    '',
    ...findings.flatMap((f) => [
      `### \`${f.file_path}\` ${formatFindingAnchor({ lineStart: f.line_start, lineEnd: f.line_end })}`,
      '',
      waivedFindingText(f.body) ?? f.body,
      '',
      `_Raised in review round ${f.round}._`,
      '',
    ]),
    '### Source',
    '',
    ...(sessionLine ? [sessionLine] : []),
    `- Finalize run: \`${runId}\``,
    ...(sourceCard ? [`- Card: ${sourceCard.title}`] : []),
    '',
    '### Acceptance criteria',
    '',
    '- [ ] Each finding above is fixed, or closed with a comment saying why it does not apply',
    '- [ ] A regression test covers each fix',
  ].join('\n');
  return { title, description };
}

/**
 * File one card for the run's open late findings and return the cards that
 * track them. Findings an open card from an earlier run of the session already
 * holds are not filed again; that card is returned instead.
 */
export async function fileLateFindingFollowUps(
  deps: FileLateFindingFollowUpsDeps,
  args: FileLateFindingFollowUpsArgs,
): Promise<FinalizeFollowUpCard[]> {
  const { db, stmts } = deps;
  const accepted =
    args.acceptedRound === undefined
      ? []
      : blockingFindings(loadFindings(stmts, args.reviewRunId).findings, args.acceptedRound).filter(
          (f) => f.run_id === args.reviewRunId && !isWithdrawn(db, f),
        );
  const open = [...accepted, ...(await listOpenLateFindings(deps, args))];
  if (open.length === 0) return [];

  const result = db.transaction((): { cards: FinalizeFollowUpCard[]; changed: boolean } => {
    const { board, columns } = getOrCreateBoard(stmts, args.projectId, { includeCards: false });
    const isDone = (card: KanbanCardRow): boolean =>
      isColumnDone(
        (stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined)?.name,
      );
    const existing = args.sessionId ? cardsFiledForSession(deps, args.sessionId, board.id) : [];
    const cards = new Map<string, FinalizeFollowUpCard>();
    const track = (card: KanbanCardRow, count: number): void => {
      const seen = cards.get(card.id)?.findingCount ?? 0;
      cards.set(card.id, {
        id: card.id,
        projectId: args.projectId,
        title: card.title,
        findingCount: seen + count,
      });
    };

    const unfiled: LocatedFinding[] = [];
    let noted = false;
    for (const f of open) {
      const holder = existing.find(
        (e) =>
          (e.runId === args.reviewRunId && e.findings.some((held) => held.id === f.id)) ||
          (!isDone(e.card) && e.findings.some((held) => laterFindingStillRaises(held, f))),
      );
      if (!holder) {
        unfiled.push(f);
        continue;
      }
      // Close enough to keep on the same card, but not provably what the card
      // already says, so its text goes there too.
      if (!holder.findings.some((held) => isDuplicate(held, f))) {
        addFindingToCard(stmts, holder, f);
        noted = true;
      }
      track(holder.card, 1);
    }
    if (unfiled.length === 0) return { cards: [...cards.values()], changed: noted };

    const column =
      columns.find((c) => c.name.toLowerCase() === 'to do') ??
      [...columns].sort((a, b) => a.position - b.position)[0];
    if (!column) throw new Error(`board for ${args.projectId} has no columns`);
    const siblings = stmts.getKanbanCardsByColumn.all(column.id) as KanbanCardRow[];
    const session = args.sessionId
      ? ((stmts.getSession.get(args.sessionId) as SessionRow | undefined) ?? null)
      : null;
    const sourceCard = (stmts.getKanbanCard.get(args.cardId) as KanbanCardRow | undefined) ?? null;
    const { title, description } = buildLateFindingCard({
      findings: unfiled,
      runId: args.reviewRunId,
      session,
      sourceCard,
      accepted:
        accepted.length > 0 || unfiled.some((f) => f.body.includes(ACCEPTED_FINDING_NOTE_MARKER)),
    });
    const id = randomUUID();
    stmts.createKanbanCard.run(
      id,
      column.id,
      board.id,
      title,
      description,
      'medium',
      null, // assignee
      LATE_FINDING_CARD_LABEL,
      // Not the source session: a card linked to it moves to Done when it ships.
      null,
      null, // github_issue_url
      session?.owner_user_id ?? null,
      null, // assign_model
      siblings.length > 0 ? Math.max(...siblings.map((c) => c.position)) + 1 : 0,
    );
    stmts.setKanbanCardProvenance.run(
      LATE_FINDING_CARD_SOURCE,
      args.reviewRunId,
      serializeSourceMeta({
        sessionId: args.sessionId,
        cardId: sourceCard?.id ?? null,
        findingIds: unfiled.map((f) => f.id),
      }),
      id,
    );
    if (sourceCard && sourceCard.board_id === board.id) {
      // The code this card is about lands with the source card, so an
      // autonomous epic must not start on it before then.
      if (!isDone(sourceCard)) stmts.createBlocker.run(randomUUID(), id, sourceCard.id);
      if (sourceCard.epic_id) {
        linkCardToEpic(stmts, { cardId: id, boardId: board.id, epicId: sourceCard.epic_id });
      }
      stmts.createKanbanCardComment.run(
        randomUUID(),
        sourceCard.id,
        COMMENT_AUTHOR,
        `Filed follow-up card "${title}" (\`${id}\`) for ${unfiled.length} review finding(s) that did not block the run (run ${args.reviewRunId})`,
      );
    }
    track(stmts.getKanbanCard.get(id) as KanbanCardRow, unfiled.length);
    return { cards: [...cards.values()], changed: true };
  })();

  if (result.changed) deps.broadcast({ type: 'kanban_update', projectId: args.projectId });
  return result.cards;
}
