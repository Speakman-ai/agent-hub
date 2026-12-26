/**
 * What a person can do about a Finalize run that stopped because review kept
 * blocking on the same file after a sweep round (`review-convergence.ts`):
 *
 *   - `ship`: the open findings go on follow-up cards and Finalize runs again.
 *     Later reviews of the session treat those findings, and new ones below the
 *     serious score in the same files, as follow-up work instead of blockers.
 *     Checks and QA still have to pass.
 *   - `keep_fixing`: the session agent gets a turn with the open findings, and
 *     Finalize starts over from there with a fresh loop.
 *
 * The choice is kept on the round the run stopped on, one per stop. Storing it
 * releases automation and, for `ship`, waives the findings in later reviews, so
 * it is stored only once its first step held: the cards are on the board, or
 * the agent has the findings. Before that the run still waits for a person.
 */
import type {
  BroadcastFn,
  ChatMessage,
  FinalizeReviewFindingRow,
  KanbanCardRow,
  MessageRow,
  Project,
  SessionRow,
  Stmts,
} from '../types.js';
import type { FileLateFindingFollowUpsArgs } from './late-finding-follow-up.js';
import { kickoffSeededTurn, SeededTurnNotAcceptedError } from '../seeded-session-kickoff.js';
import { blockingFindings, formatSpot, type StuckReview } from './review-convergence.js';
import type { FinalizeFollowUpCard } from './run-summary-data.js';
import { stoppedStuckReview, type StoppedReview } from './stuck-review.js';
import type { StartFinalizeRunBackgroundResult } from './trigger-run.js';

export const CONVERGENCE_CHOICES = ['ship', 'keep_fixing'] as const;
export type ConvergenceChoice = (typeof CONVERGENCE_CHOICES)[number];

const NOTICE_FINDING_LIMIT = 600;

/** `decision` on the notice's metadata: what clients draw the two buttons from. */
export interface StuckReviewDecision {
  sessionId: string;
  files: string[];
  findingCount: number;
  /** Set once a person chose. */
  choice?: ConvergenceChoice;
}

type OpenFinding = Pick<FinalizeReviewFindingRow, 'file_path' | 'line_start' | 'line_end' | 'body'>;

function flat(text: string, max: number): string {
  const one = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max)}...`;
}

/** The needs-a-person message. */
export function buildStuckReviewNotice(
  review: StuckReview,
  findings: readonly OpenFinding[],
): string {
  const files = review.files.join(', ');
  return [
    `Finalize stopped: review blocked on ${files} ${review.rounds} rounds in a row, and still does after a round that was asked to list everything left there. Another round is unlikely to settle it.`,
    '',
    `Open findings (${findings.length}):`,
    ...findings.map((f) => `- ${formatSpot(f)}: ${flat(f.body, NOTICE_FINDING_LIMIT)}`),
    '',
    'Ship with follow-up cards: these findings go on the board and Finalize runs again without blocking on them. Checks still have to pass.',
    'Keep fixing: the agent gets the findings and works on them again.',
    '',
    'Nothing continues on its own until you choose or start Finalize yourself.',
  ].join('\n');
}

/** The turn the session agent gets for `keep_fixing`. */
export function buildKeepFixingMessage(
  files: readonly string[],
  findings: readonly OpenFinding[],
): string {
  return [
    `Finalize stopped because review kept blocking on ${files.join(', ')}. I want this fixed before it ships.`,
    '',
    'Patching one case at a time has not worked there. Find what these findings share, change the design so the whole class cannot happen, and cover it with a test. Open findings:',
    '',
    ...findings.map((f) => `- \`${formatSpot(f)}\`: ${f.body.trim()}`),
    '',
    'Commit the change and end your turn.',
  ].join('\n');
}

export interface ApplyConvergenceChoiceDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  findProjectForSession: (session: SessionRow) => Project | null;
  fileFollowUps: (args: FileLateFindingFollowUpsArgs) => Promise<FinalizeFollowUpCard[]>;
  /** Settles when the turn ends; acceptance comes through `_onUserMessagePersisted`. */
  dispatchChat: (msg: ChatMessage) => Promise<void>;
  startFinalize: (args: {
    project: Project;
    card: KanbanCardRow;
    session: SessionRow;
    triggeredByUserId: string;
  }) => Promise<StartFinalizeRunBackgroundResult>;
  now?: () => number;
}

export interface ApplyConvergenceChoiceArgs {
  sessionId: string;
  runId: string;
  choice: ConvergenceChoice;
  userId: string | null;
}

export type ApplyConvergenceChoiceResult =
  | {
      status: 200;
      body: {
        ok: true;
        choice: ConvergenceChoice;
        finalize_run_id: string | null;
        follow_up_cards: Array<{ id: string; title: string }>;
      };
    }
  | { status: 404 | 409 | 500; body: { error: string; message: string } };

function fail(
  status: 404 | 409 | 500,
  error: string,
  message: string,
): ApplyConvergenceChoiceResult {
  return { status, body: { error, message } };
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const applying = new Set<string>();

export async function applyConvergenceChoice(
  deps: ApplyConvergenceChoiceDeps,
  args: ApplyConvergenceChoiceArgs,
): Promise<ApplyConvergenceChoiceResult> {
  const { stmts } = deps;
  const session = stmts.getSession.get(args.sessionId) as SessionRow | undefined;
  if (!session || session.deleted_at) return fail(404, 'not_found', 'Session not found.');
  const stopped = stoppedStuckReview(stmts, args.sessionId);
  if (!stopped || stopped.run.id !== args.runId) {
    return fail(
      409,
      'not_waiting',
      "That run is not the session's latest one, or it did not stop for this decision.",
    );
  }
  const card = stmts.getKanbanCardBySession.get(args.sessionId) as KanbanCardRow | undefined;
  const project = deps.findProjectForSession(session);
  if (args.choice === 'ship' && (!card || !project)) {
    return fail(409, 'no_card', 'The session has no linked card or project to run Finalize for.');
  }
  // The same choice again carries on where a failed attempt stopped.
  const { round } = stopped;
  if (round.person_choice_done_at || (round.person_choice && round.person_choice !== args.choice)) {
    return fail(409, 'already_chosen', 'Someone already chose how to go on with that run.');
  }
  if (applying.has(args.runId)) {
    return fail(409, 'in_progress', 'That choice is already being applied.');
  }
  applying.add(args.runId);
  try {
    const findings = blockingFindings(
      stmts.listFinalizeReviewFindingsForRun.all(args.runId) as FinalizeReviewFindingRow[],
      round.round,
    );
    const result =
      args.choice === 'ship'
        ? await ship(deps, args, stopped, session, card!, project!)
        : await keepFixing(deps, args, stopped, session, findings);
    if (result.status === 200) {
      stmts.completeFinalizeReviewRoundChoice.run(deps.now?.() ?? Date.now(), round.id);
      markNoticeChosen(deps, args);
    }
    return result;
  } finally {
    applying.delete(args.runId);
  }
}

function storeChoice(
  deps: ApplyConvergenceChoiceDeps,
  args: ApplyConvergenceChoiceArgs,
  roundId: string,
): void {
  const at = deps.now?.() ?? Date.now();
  deps.stmts.recordFinalizeReviewRoundChoice.run(args.choice, args.userId, at, roundId);
}

async function ship(
  deps: ApplyConvergenceChoiceDeps,
  args: ApplyConvergenceChoiceArgs,
  { run, round }: StoppedReview,
  session: SessionRow,
  card: KanbanCardRow,
  project: Project,
): Promise<ApplyConvergenceChoiceResult> {
  let cards: FinalizeFollowUpCard[];
  try {
    cards = await deps.fileFollowUps({
      reviewRunId: run.id,
      sessionId: session.id,
      cardId: card.id,
      projectId: project.id,
      worktreePath: session.worktree_path ?? '',
      headSha: round.head_sha ?? 'HEAD',
      acceptedRound: round.round,
    });
  } catch (err) {
    return fail(
      500,
      'follow_up_failed',
      `The follow-up cards could not be filed, so nothing was shipped: ${errText(err)}. Choose again to retry.`,
    );
  }
  storeChoice(deps, args, round.id);
  let started: StartFinalizeRunBackgroundResult;
  try {
    started = await deps.startFinalize({
      project,
      card,
      session,
      triggeredByUserId: args.userId ?? session.owner_user_id ?? 'automation',
    });
  } catch (err) {
    started = { ok: false, error: 'finalize_start_failed', message: errText(err) };
  }
  if (!started.ok) {
    return fail(
      409,
      started.error,
      `The findings are on follow-up cards, but Finalize did not start: ${started.message ?? started.error}. Choose again to retry.`,
    );
  }
  return {
    status: 200,
    body: {
      ok: true,
      choice: 'ship',
      // Empty when the run starts on a machine and its row is not written yet.
      finalize_run_id: started.runId || null,
      follow_up_cards: cards.map((c) => ({ id: c.id, title: c.title })),
    },
  };
}

async function keepFixing(
  deps: ApplyConvergenceChoiceDeps,
  args: ApplyConvergenceChoiceArgs,
  { run, round }: StoppedReview,
  session: SessionRow,
  findings: readonly FinalizeReviewFindingRow[],
): Promise<ApplyConvergenceChoiceResult> {
  try {
    await kickoffSeededTurn({
      handleChat: (_ws, msg) =>
        deps.dispatchChat({
          ...msg,
          _desktopTurnSource: {
            kind: 'finalize-automation',
            actingForUserId: args.userId ?? session.owner_user_id ?? null,
            ref: run.id,
          },
        }),
      agentId: session.agent_id,
      sessionId: session.id,
      content: buildKeepFixingMessage(JSON.parse(round.stuck_files!) as string[], findings),
      onBackgroundError: (err) =>
        console.warn(`[finalize] keep-fixing turn failed session=${session.id}: ${errText(err)}`),
    });
  } catch (err) {
    if (err instanceof SeededTurnNotAcceptedError) {
      return fail(
        409,
        'not_accepted',
        'The session did not take the message (it is being moved, its machine is full or refuses automated turns, or its queue is full), so the agent does not have the findings. Choose again to retry.',
      );
    }
    return fail(
      500,
      'dispatch_failed',
      `The agent's turn could not start: ${errText(err)}. Choose again to retry.`,
    );
  }
  storeChoice(deps, args, round.id);
  return {
    status: 200,
    body: { ok: true, choice: 'keep_fixing', finalize_run_id: null, follow_up_cards: [] },
  };
}

/** Put the choice on the notice, so its buttons go away in every client. Best-effort. */
function markNoticeChosen(
  { stmts, broadcast }: ApplyConvergenceChoiceDeps,
  { sessionId, runId, choice }: ApplyConvergenceChoiceArgs,
): void {
  try {
    for (const row of stmts.getMessages.all(sessionId) as MessageRow[]) {
      if (row.role !== 'system' || !row.metadata?.includes(runId)) continue;
      const meta = JSON.parse(row.metadata) as {
        kind?: string;
        runId?: string;
        decision?: StuckReviewDecision;
      };
      if (meta.kind !== 'finalize_review_not_converging' || meta.runId !== runId) continue;
      if (!meta.decision) continue;
      stmts.updateMessageContentAndMetadata.run(
        row.content,
        JSON.stringify({ ...meta, decision: { ...meta.decision, choice } }),
        row.id,
      );
      const message = stmts.getMessageById.get(row.id) as MessageRow | undefined;
      if (message) broadcast({ type: 'message', sessionId, message });
    }
  } catch (err) {
    console.warn(`[finalize] could not mark run ${runId} as decided: ${errText(err)}`);
  }
}
