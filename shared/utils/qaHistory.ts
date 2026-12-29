/**
 * What Finalize QA tested in a project, as the QA page shows it on web and
 * mobile: `GET /api/projects/:projectId/qa/history` and the routes under it
 * (`server/routes/qa-history.ts`).
 *
 * One entry is one Finalize run with its automatic retries and fix rounds. Its
 * rounds have the shape of a `finalize_qa_round` timeline message, so the same
 * component draws both.
 */
import type { FinalizeQaMode, FinalizeQaOutcomeStatus } from './finalizeQa.js';
import {
  FINALIZE_QA_PROGRESS_EVENT,
  type FinalizeQaProgress,
  type FinalizeQaTone,
} from './finalizeQaProgress.js';
import { formatQaVideoTime, isQaRunVideoEvent } from './qaRunVideo.js';
import { QA_MISS_EVENT_ACTION, QA_REPORT_TEXT } from './qaReport.js';

/** `running`: QA is at work now. `cancelled`: the round ended before QA was through. */
export const QA_HISTORY_RESULTS = [
  'running',
  'passed',
  'failed',
  'not_verified',
  'cancelled',
  'nothing_to_test',
  'skipped',
] as const satisfies ReadonlyArray<FinalizeQaOutcomeStatus | 'running' | 'cancelled'>;
export type QaHistoryResult = (typeof QA_HISTORY_RESULTS)[number];

/** `tested`: everything but the runs that had nothing to test or skipped QA. */
export const QA_HISTORY_FILTERS = [
  'tested',
  'passed',
  'failed',
  'not_verified',
  'cancelled',
  'nothing_to_test',
  'skipped',
  'all',
] as const;
export type QaHistoryFilter = (typeof QA_HISTORY_FILTERS)[number];
export const QA_HISTORY_DEFAULT_FILTER: QaHistoryFilter = 'tested';

export const QA_HISTORY_FILTER_LABELS: Record<QaHistoryFilter, string> = {
  tested: 'All tested changes',
  passed: 'Passed',
  failed: 'Failed',
  not_verified: 'Could not be checked',
  cancelled: 'Cancelled',
  nothing_to_test: 'Nothing to test',
  skipped: 'Skipped',
  all: 'Everything',
};

export interface QaHistoryPullRequest {
  url: string;
  /** Set for a pull request on this Hub, which has a page of its own. */
  number: number | null;
}

/** A person said that a problem in the change got past QA. */
export interface QaMiss {
  note: string;
  /** Who marked it. Null when the server has no accounts, or theirs is gone. */
  by: string | null;
  /** Epoch ms. */
  at: number;
}

/** Results a miss can be marked on: the run is over, and QA had said something. */
export const QA_MISSABLE_RESULTS: readonly QaHistoryResult[] = [
  'passed',
  'failed',
  'not_verified',
  'nothing_to_test',
];

export interface QaHistoryEntry {
  /** Id of the first Finalize run of the family. */
  id: string;
  /** Name of the change: its card, else its pull request, session or branch. */
  name: string;
  /** The Finalize run is still going, whatever QA said so far. */
  open: boolean;
  result: QaHistoryResult;
  tone: FinalizeQaTone;
  /** The result in a few words, as everywhere else. */
  headline: string;
  /** Why, when the headline does not say it: "nothing to test" and skipped runs. */
  reason: string | null;
  mode: Exclude<FinalizeQaMode, 'off'>;
  casesPassed: number;
  /** 0 when no case was judged. */
  casesTotal: number;
  fixRounds: number;
  /** When the result came in; for an open run, when it started. Epoch ms. */
  at: number;
  headSha: string;
  /** Length of the videos of the newest round. Null when there is none to watch. */
  videoMs: number | null;
  pullRequest: QaHistoryPullRequest | null;
  /** Null when it was archived or deleted, or is not the reader's to open. */
  session: { id: string; agentId: string } | null;
  /** Absent from a Hub that does not store it. */
  missed?: QaMiss | null;
}

export function canMarkQaMiss(e: Pick<QaHistoryEntry, 'open' | 'result'>): boolean {
  return !e.open && QA_MISSABLE_RESULTS.includes(e.result);
}

export interface QaHistoryPage {
  /** Runs that are still going, newest first. Only on the first page. */
  open: QaHistoryEntry[];
  /** Finished runs, newest first. */
  entries: QaHistoryEntry[];
  /** Pass it back for older ones. Null: there are no more. */
  nextCursor: string | null;
}

export interface QaHistoryRound {
  /** Stable while the round is shown. */
  key: string;
  /** When it ended, or the newest time known. Epoch ms. */
  at: number;
  progress: FinalizeQaProgress;
}

export interface QaHistoryDetail {
  entry: QaHistoryEntry;
  /** Newest first. */
  rounds: QaHistoryRound[];
}

/**
 * What a `/projects/<id>/qa?plan=&run=` link points at. `removed_plan`: a plan
 * of the QA module that no longer exists. `not_found` also covers a result the
 * reader may not see.
 */
export type QaHistoryLink =
  | { kind: 'entry'; id: string }
  | { kind: 'removed_plan' }
  | { kind: 'not_found' };

/** What to say next to the headline: cases passed, unless it says so itself, and fix rounds. */
export function qaHistoryFacts(
  e: Pick<QaHistoryEntry, 'result' | 'casesPassed' | 'casesTotal' | 'fixRounds' | 'missed'>,
): string[] {
  const facts: string[] = [];
  if (e.casesTotal > 0 && e.result !== 'passed') {
    facts.push(`${e.casesPassed} of ${e.casesTotal} case${e.casesTotal === 1 ? '' : 's'} passed`);
  }
  if (e.fixRounds > 0) facts.push(`${e.fixRounds} fix round${e.fixRounds === 1 ? '' : 's'}`);
  if (e.missed) facts.push(QA_REPORT_TEXT.marked);
  return facts;
}

export function qaHistoryPullText({ number }: QaHistoryPullRequest): string {
  return number === null ? 'Pull request' : `Pull request #${number}`;
}

export function qaHistoryVideoText(videoMs: number | null): string {
  return videoMs === null ? '' : `Video ${formatQaVideoTime(videoMs)}`;
}

/**
 * The list after reading its first page again. Older entries that were loaded
 * before stay, so the place in the list is kept, but only when the new page
 * reaches one of them: otherwise there can be results in between that neither
 * has, and the list starts over from the new page.
 */
export function refreshQaHistory(before: QaHistoryPage, first: QaHistoryPage): QaHistoryPage {
  const last = first.entries.at(-1);
  if (!last || first.nextCursor === null) return first;
  // By time too: an entry that got a new result moved to the top.
  const loaded = new Map(before.entries.map((e) => [e.id, e.at]));
  if (!first.entries.some((e) => loaded.get(e.id) === e.at)) return first;
  const known = new Set([...first.open, ...first.entries].map((e) => e.id));
  const older = before.entries.filter((e) => !known.has(e.id) && e.at <= last.at);
  return older.length > 0
    ? { ...first, entries: [...first.entries, ...older], nextCursor: before.nextCursor }
    : first;
}

/** The list with the next page behind it. */
export function appendQaHistory(before: QaHistoryPage, next: QaHistoryPage): QaHistoryPage {
  const known = new Set([...before.open, ...before.entries].map((e) => e.id));
  return {
    ...before,
    entries: [...before.entries, ...next.entries.filter((e) => !known.has(e.id))],
    nextCursor: next.nextCursor,
  };
}

/** WebSocket events after which the history can read differently. */
export const QA_HISTORY_EVENTS = [
  FINALIZE_QA_PROGRESS_EVENT,
  'finalize_run_phase_changed',
  'finalize_run_completed',
  'qa_update',
] as const;

/** Whether one of those events is about this project's history. */
export function isQaHistoryEvent(event: unknown, projectId: string): boolean {
  const e = event as {
    type?: string;
    action?: string;
    projectId?: string;
    project_id?: string;
  } | null;
  if (!e) return false;
  if (e.type === 'qa_update') {
    return (isQaRunVideoEvent(e) || e.action === QA_MISS_EVENT_ACTION) && e.projectId === projectId;
  }
  const about = e.project_id ?? e.projectId;
  return !about || about === projectId;
}

export const QA_HISTORY_TEXT = {
  search: 'Search by change',
  filter: 'Result',
  open: 'In progress',
  empty: 'Nothing has been tested yet. Finalize adds a result here each time QA runs.',
  noMatch: 'No results match.',
  loadFailed: 'The QA results could not be loaded.',
  retry: 'Try again',
  back: 'All results',
  older: 'Older results',
  session: 'Session',
  sessionGone: 'Its session is no longer available.',
  noRounds: 'Nothing else was recorded for this run.',
  removedPlan:
    'This link is to a hand-written QA plan. Those were removed: QA now runs in Finalize, before the push.',
  linkNotFound: 'This QA result does not exist, or you do not have access to it.',
} as const;
