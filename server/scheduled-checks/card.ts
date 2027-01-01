/**
 * The card of a scheduled check. A check has at most one open card: a repeated
 * failure comments on it, and only once that card is done or cancelled does the
 * next failure file another.
 */
import { randomUUID } from 'crypto';
import { getDb, getStmts } from '../db.js';
import { isColumnCancelled, isColumnDone } from '../kanban-blockers.js';
import { getOrCreateBoard } from '../routes/board.js';
import { todoColumn } from '../signals/signal-cards.js';
import { serializeSourceMeta } from '../source-provenance.js';
import type { BroadcastFn, FinalizeRunRow, FinalizeRunStepRow, Stmts } from '../types.js';
import type { FinalizeStepLogStore } from '../finalize/finalize-log-store.js';
import { STEP_LOG_UPLOAD_TIMEOUT_MS } from '../finalize/step-runner.js';
import type { ScheduledCheck } from './config.js';

const AUTHOR = 'Agent Hub scheduled checks';
/** Outcome of {@link recordCheckResult}. */
interface Recorded {
  outcome: 'filed' | 'commented' | 'nothing';
  cardId: string | null;
}

export interface CheckCardDeps {
  broadcast: BroadcastFn;
  logStore: FinalizeStepLogStore;
}

const SOURCE_TYPE = 'scheduled_check';
/** A step prints one such line per failed test: `::failed-test::{"file","test","detail"}`. */
const FAILED_TEST_MARK = '::failed-test::';
const MAX_TESTS_LISTED = 100;
const MAX_LOGS = 5;
const LOG_TAIL_LINES = 40;
const MAX_BODY_CHARS = 30_000;

interface CheckCard {
  id: string;
  column_name: string | null;
  text: string;
  last_comment: string | null;
}

function cardsOf(projectId: string, checkId: string): CheckCard[] {
  return getDb()
    .prepare(
      `SELECT c.id, col.name AS column_name,
              COALESCE(c.description, '') || COALESCE((SELECT group_concat(content)
                FROM kanban_card_comments WHERE card_id = c.id AND author = @author), '') AS text,
              (SELECT content FROM kanban_card_comments WHERE card_id = c.id AND author = @author
                ORDER BY rowid DESC LIMIT 1) AS last_comment
         FROM kanban_cards c
         JOIN kanban_boards b ON b.id = c.board_id
         LEFT JOIN kanban_columns col ON col.id = c.column_id
        WHERE b.project_id = @projectId AND c.source_type = @type AND c.source_id = @checkId
        ORDER BY c.rowid DESC`,
    )
    .all({ projectId, checkId, type: SOURCE_TYPE, author: AUTHOR }) as CheckCard[];
}

/** Everything in a code span, so text from a test cannot add markup or mentions. */
const code = (text: string): string => `\`${text.replace(/[`\r\n]+/g, ' ').trim()}\``;

function failedTestLine(line: string): string | null {
  const at = line.indexOf(FAILED_TEST_MARK);
  if (at < 0) return null;
  try {
    const t = JSON.parse(line.slice(at + FAILED_TEST_MARK.length)) as Record<string, unknown>;
    if (typeof t.file !== 'string') return null;
    const test = typeof t.test === 'string' && t.test ? ` > ${code(t.test)}` : '';
    const detail = typeof t.detail === 'string' && t.detail ? `: ${code(t.detail)}` : '';
    return `- ${code(t.file)}${test}${detail}`;
  } catch {
    return null;
  }
}

/**
 * The stored output of a step: everything it printed, in full lines. The runner's
 * frames are no substitute, they are cut anywhere and only partly kept. The run can
 * end before the output is attached to the step, so this waits for it.
 */
async function stepLines(
  deps: CheckCardDeps,
  stmts: Stmts,
  runId: string,
  stepIndex: number,
): Promise<string[]> {
  const deadline = Date.now() + STEP_LOG_UPLOAD_TIMEOUT_MS;
  for (;;) {
    const step = stmts.getFinalizeRunStep.get(runId, stepIndex) as FinalizeRunStepRow | undefined;
    if (step?.log_key) {
      const lines = await deps.logStore.read({
        storage_kind: step.log_storage_kind,
        storage_bucket: step.log_storage_bucket,
        storage_region: step.log_storage_region,
        key: step.log_key,
      });
      return (lines ?? []).map((line) => line.text);
    }
    if (Date.now() >= deadline) return [];
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The failed tests by name, and the end of the log of each failed step that named none. */
async function whatFailed(deps: CheckCardDeps, stmts: Stmts, run: FinalizeRunRow): Promise<string> {
  const steps = (stmts.listFinalizeRunStepsForRun.all(run.id) as FinalizeRunStepRow[]).filter(
    (s) => s.state === 'failed',
  );
  const tests: string[] = [];
  const logs: string[] = [];
  for (const step of steps) {
    const lines = await stepLines(deps, stmts, run.id, step.step_index);
    const named = lines.map(failedTestLine).filter((l): l is string => l !== null);
    tests.push(...named);
    if (named.length > 0) continue;
    const tail =
      lines.slice(-LOG_TAIL_LINES).join('\n').replace(/`{3,}/g, "'''") || '(no output was kept)';
    logs.push(`**${step.name}** (exit ${step.exit_code ?? '?'})\n\`\`\`\n${tail}\n\`\`\``);
  }
  const parts: string[] = [];
  if (tests.length > 0) {
    const more = tests.length - MAX_TESTS_LISTED;
    parts.push(`Failed tests (${tests.length}):`, tests.slice(0, MAX_TESTS_LISTED).join('\n'));
    if (more > 0) parts.push(`${more} more are in the run's log.`);
  }
  if (logs.length > 0) parts.push(...logs.slice(0, MAX_LOGS));
  if (logs.length > MAX_LOGS) parts.push(`${logs.length - MAX_LOGS} more steps failed.`);
  if (parts.length === 0) parts.push(`The run ended with: ${run.failure_reason ?? run.status}`);
  return parts.join('\n\n');
}

/**
 * Puts a finished run on the board. Calling it again for the same run changes
 * nothing, because the card names the run.
 */
export async function recordCheckResult(
  deps: CheckCardDeps,
  check: Pick<ScheduledCheck, 'id' | 'title' | 'help'>,
  run: FinalizeRunRow,
): Promise<Recorded> {
  const failure = run.status === 'succeeded' ? null : await whatFailed(deps, getStmts(), run);
  const result = putOnBoard(check, run, failure);
  if (result.outcome !== 'nothing') {
    deps.broadcast({ type: 'kanban_update', projectId: run.project_id });
  }
  return result;
}

/** `failure` is null for a run that passed. */
function putOnBoard(
  check: Pick<ScheduledCheck, 'id' | 'title' | 'help'>,
  run: FinalizeRunRow,
  failure: string | null,
): Recorded {
  // Of the same database as the lookup, so one transaction covers both.
  const stmts = getStmts();
  const where = `commit \`${run.head_sha.slice(0, 8)}\`, run ${run.id}`;

  return getDb()
    .transaction((): Recorded => {
      const cards = cardsOf(run.project_id, check.id);
      const open = cards.find(
        (c) => !isColumnDone(c.column_name) && !isColumnCancelled(c.column_name),
      );
      const nothing = { outcome: 'nothing' as const, cardId: open?.id ?? null };
      if (cards.some((c) => c.text.includes(run.id))) return nothing;
      const comment = (text: string): Recorded => {
        stmts.createKanbanCardComment.run(
          randomUUID(),
          open!.id,
          AUTHOR,
          text.slice(0, MAX_BODY_CHARS),
        );
        return { outcome: 'commented', cardId: open!.id };
      };
      if (failure === null) {
        if (!open || open.last_comment?.startsWith('Passes now')) return nothing;
        return comment(`Passes now: ${where}.`);
      }
      if (open) return comment(`Failed again: ${where}.\n\n${failure}`);

      const { board, columns } = getOrCreateBoard(stmts, run.project_id, { includeCards: false });
      const column = todoColumn(columns);
      const positions = (
        stmts.getKanbanCardsByColumn.all(column.id) as Array<{ position: number }>
      ).map((c) => c.position);
      const id = randomUUID();
      const body = [
        `The scheduled check ${code(check.id)} failed: ${where}.`,
        ...(check.help ? [check.help] : []),
        failure,
      ];
      stmts.createKanbanCard.run(
        id,
        column.id,
        board.id,
        `Scheduled check failed: ${check.title}`,
        body.join('\n\n').slice(0, MAX_BODY_CHARS),
        'high',
        null, // assignee
        'ci,scheduled-check',
        null, // session_id
        null, // github_issue_url
        null, // created_by
        null, // assign_model
        positions.length > 0 ? Math.max(...positions) + 1 : 0,
      );
      stmts.setKanbanCardProvenance.run(
        SOURCE_TYPE,
        check.id,
        serializeSourceMeta({ runId: run.id }),
        id,
      );
      return { outcome: 'filed', cardId: id };
    })
    .immediate();
}
