/**
 * Runs parked at `ready_to_push` under an automation level that pushes.
 *
 * Auto-push fires once, when a run parks. If that push is refused or deferred
 * nothing else used to look at the run again, so an approved, green run could
 * sit for hours with no push and no word to anyone. This module holds the
 * limits, the timeline messages and their once-only bookkeeping; the sweep
 * and the restart itself live in `automation-runner.ts`.
 */
import { randomUUID } from 'crypto';
import { CLEAN_MERGE_UNCHECKED_ERROR } from './clean-merge.js';
import type { BroadcastFn, MessageRow, Stmts } from '../types.js';

/** Timeline `kind` for "the push was refused, starting a new run". */
export const PARKED_RESTART_KIND = 'finalize_parked_restart';
/** Timeline `kind` for "this run has waited too long; here is why". */
export const PARKED_NOTICE_KIND = 'finalize_parked_notice';

/** Push refusals that mean the validated result is stale and a new run is due. */
export const RESTART_ON_REFUSALS: ReadonlySet<string> = new Set([
  'base_branch_moved',
  'head_sha_moved',
  CLEAN_MERGE_UNCHECKED_ERROR,
]);

const DEFAULT_MAX_PARKED_RESTARTS = 3;
const DEFAULT_PARKED_NOTICE_MS = 5 * 60_000;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Automated restarts of a parked run allowed per session. Two sessions that
 * keep landing on each other's files would otherwise restart each other
 * forever; once the cap is hit the run stays parked with a visible reason.
 * `FINALIZE_MAX_PARKED_RESTARTS` overrides.
 */
export function resolveMaxParkedRestarts(): number {
  return positiveIntFromEnv('FINALIZE_MAX_PARKED_RESTARTS', DEFAULT_MAX_PARKED_RESTARTS);
}

/**
 * How long a run may sit at `ready_to_push` under a pushing level before the
 * session (and its epic manager) is told why. `FINALIZE_PARKED_NOTICE_MS`
 * overrides.
 */
export function resolveParkedNoticeMs(): number {
  return positiveIntFromEnv('FINALIZE_PARKED_NOTICE_MS', DEFAULT_PARKED_NOTICE_MS);
}

type TimelineStmts = Pick<
  Stmts,
  'addMessage' | 'touchSession' | 'getMessageById' | 'countSessionSystemMessagesByKind'
>;

export function countSystemMessages(
  stmts: Pick<Stmts, 'countSessionSystemMessagesByKind'>,
  sessionId: string,
  kind: string,
  runId: string | null,
): number {
  const row = stmts.countSessionSystemMessagesByKind.get(sessionId, kind, runId, runId) as
    | { n?: number }
    | undefined;
  return row?.n ?? 0;
}

/** Automated restarts already made for this session (each posts one message). */
export function countParkedRestarts(
  stmts: Pick<Stmts, 'countSessionSystemMessagesByKind'>,
  sessionId: string,
): number {
  return countSystemMessages(stmts, sessionId, PARKED_RESTART_KIND, null);
}

/** Whether this run already posted its parked notice. */
export function parkedNoticePosted(
  stmts: Pick<Stmts, 'countSessionSystemMessagesByKind'>,
  sessionId: string,
  runId: string,
): boolean {
  return countSystemMessages(stmts, sessionId, PARKED_NOTICE_KIND, runId) > 0;
}

function refusalLabel(reason: string): string {
  if (reason === CLEAN_MERGE_UNCHECKED_ERROR) {
    return 'the base branch gained changes that were not checked together with this branch';
  }
  return reason === 'head_sha_moved'
    ? 'the session committed after the run was validated'
    : 'the base branch gained changes that collide with this branch';
}

export function writeSystemMessage(
  deps: { stmts: TimelineStmts; broadcast: BroadcastFn },
  sessionId: string,
  content: string,
  metadata: Record<string, unknown>,
): void {
  const id = randomUUID();
  deps.stmts.addMessage.run(
    id,
    sessionId,
    'system',
    content,
    null,
    null,
    null,
    JSON.stringify(metadata),
    null,
    null,
    null,
  );
  deps.stmts.touchSession.run(sessionId);
  const row = deps.stmts.getMessageById.get(id) as MessageRow | undefined;
  if (row) deps.broadcast({ type: 'message', sessionId, message: row });
}

/** "Push refused, starting a new run" note. Also the restart counter's record. */
export function writeParkedRestartTimeline(
  deps: { stmts: TimelineStmts; broadcast: BroadcastFn },
  args: {
    sessionId: string;
    runId: string;
    newRunId: string;
    refusal: string;
    restart: number;
    limit: number;
  },
): void {
  writeSystemMessage(
    deps,
    args.sessionId,
    `Finalize: the automatic push was refused because ${refusalLabel(args.refusal)}. ` +
      (args.refusal === CLEAN_MERGE_UNCHECKED_ERROR
        ? 'Started a new Finalize run that runs only the checks for that '
        : 'Started a new Finalize run to rebase, review and check again ') +
      `(automatic restart ${args.restart} of ${args.limit}).`,
    {
      kind: PARKED_RESTART_KIND,
      runId: args.runId,
      newRunId: args.newRunId,
      refusal: args.refusal,
      restart: args.restart,
      limit: args.limit,
    },
  );
}

/** One notice per parked run: why automation has not pushed it. */
export function writeParkedNoticeTimeline(
  deps: { stmts: TimelineStmts; broadcast: BroadcastFn },
  args: {
    sessionId: string;
    runId: string;
    reason: string;
    parkedMinutes: number;
    /** The failure is expected to pass and automation is still trying. */
    retrying?: boolean;
  },
): void {
  writeSystemMessage(
    deps,
    args.sessionId,
    `Finalize: this run has been ready to push for ${args.parkedMinutes} min and automation ` +
      `has not pushed it: ${args.reason}. ` +
      (args.retrying
        ? 'Automation keeps retrying. You can also push it yourself.'
        : 'Push it, or start Finalize again.'),
    { kind: PARKED_NOTICE_KIND, runId: args.runId, reason: args.reason },
  );
}

/** Text for a refusal that ends automated restarts. */
export function restartLimitReason(refusal: string, limit: number): string {
  return (
    `${refusalLabel(refusal)}, and automation already restarted Finalize ${limit} ` +
    `time${limit === 1 ? '' : 's'} for this session`
  );
}
