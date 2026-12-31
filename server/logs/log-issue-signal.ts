/**
 * Log issues as a source of production signals (`server/signals/signal-cards.ts`).
 *
 * An issue is handed to the signal cards when its first error arrives, when it
 * returns after it was resolved, and when its rate spikes; never for each record.
 * `recordIssueOccurrence` notices the first two in the write transaction and
 * marks the issue `signal_pending`, so a failed or held filing is tried again
 * with a later error. Ignored issues, and errors from a build the issue was
 * resolved in, are left alone.
 *
 * All of it runs behind the write queue: an ingest request never waits for a
 * card and cannot fail because of one.
 */
import { randomUUID } from 'crypto';
import { hubJobMayRun } from '../hub-jobs.js';
import { isColumnCancelled, isColumnDone } from '../kanban-blockers.js';
import {
  fileSignalCard,
  getSignalCard,
  resolveSignal,
  type SignalCardDeps,
  type SignalEvidence,
} from '../signals/signal-cards.js';
import type { KanbanCardRow, KanbanColumnRow } from '../types.js';
import {
  LOG_SPIKE_FACTOR,
  LOG_SPIKE_WINDOW_MINUTES,
  type LogIssueSignalCard,
} from '../../shared/utils/logIssueSignal.js';
import { logIssueSeenMs } from '../../shared/utils/logIssueTime.js';
import { signalSettings } from '../../shared/utils/signals.js';
import {
  subscribeLogIssueActivity,
  type LogIssueActivity,
  type LogIssueSignalKind,
} from './log-issue-activity.js';
import {
  ISSUE_RATE_KEPT_MS,
  countIssueErrors,
  getIssue,
  getIssueReleases,
  markIssueSignal,
  type LogIssueRow,
} from './log-issues-store.js';
import { getLogProjectSettings } from './log-settings-store.js';
import { queryLogRecords, type LogRecordRow } from './logs-db.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SPIKE_WINDOW_MS = LOG_SPIKE_WINDOW_MINUTES * MINUTE_MS;
/** An issue counted for less than this has no usual rate to compare with. */
const MIN_BASELINE_MS = HOUR_MS;
/** One spike is reported at most this often while it lasts. */
export const SPIKE_REPEAT_MS = HOUR_MS;
/** Least time between two tries for an issue whose card could not be filed. */
export const SIGNAL_RETRY_MS = 10 * MINUTE_MS;

/** Records looked at for samples, how many are quoted, and how much of each. */
const SAMPLE_RECORDS = 20;
const MAX_SAMPLES = 3;
const MAX_SAMPLE_CHARS = 400;
const MAX_STACK_LINES = 5;

interface Spike {
  recent: number;
  /** Errors in a window of the same length, on average. */
  usual: number;
}

interface DueIssue {
  projectId: string;
  issueId: string;
  reason: LogIssueSignalKind | Spike | null;
}

/** Whether the issue has far more errors than usual right now. */
export function issueSpike(issue: LogIssueRow, now: number): Spike | null {
  const windowStart = now - SPIKE_WINDOW_MS;
  const baselineStart = Math.max(issue.rate_since ?? now, now - ISSUE_RATE_KEPT_MS);
  const baselineMs = windowStart - baselineStart;
  if (baselineMs < MIN_BASELINE_MS) return null;
  const recent = countIssueErrors(issue.id, windowStart);
  if (recent < getLogProjectSettings(issue.project_id).spikeThreshold) return null;
  const before = countIssueErrors(issue.id, baselineStart, windowStart);
  const usual = (before * SPIKE_WINDOW_MS) / baselineMs;
  return recent >= usual * LOG_SPIKE_FACTOR ? { recent, usual } : null;
}

const canSignal = (issue: LogIssueRow | null): issue is LogIssueRow =>
  issue !== null && issue.status === 'open' && issue.resolved_in === null;

/** The issues of a batch worth a card or a comment. Marks them, so the next batch does not repeat them. */
function takeDue(batch: readonly LogIssueActivity[], now: number): DueIssue[] {
  return batch.flatMap(({ projectId, issueId, signal }) => {
    const issue = getIssue(projectId, issueId);
    if (!canSignal(issue)) return [];
    const quietFor = issue.signal_at === null ? Infinity : now - issue.signal_at;
    let reason: DueIssue['reason'] = signal;
    if (!signal) {
      if (issue.signal_pending) {
        if (quietFor < SIGNAL_RETRY_MS) return [];
      } else {
        reason = quietFor < SPIKE_REPEAT_MS ? null : issueSpike(issue, now);
        if (!reason) return [];
      }
    }
    markIssueSignal(issueId, { at: now });
    return [{ projectId, issueId, reason }];
  });
}

const cut = (text: string): string =>
  text.length > MAX_SAMPLE_CHARS ? `${text.slice(0, MAX_SAMPLE_CHARS)}...` : text;

function stackOf(record: LogRecordRow): string {
  try {
    const stack = (JSON.parse(record.attributes_json ?? '{}') as Record<string, unknown>)[
      'exception.stacktrace'
    ];
    return typeof stack === 'string' ? stack.split('\n').slice(0, MAX_STACK_LINES).join('\n') : '';
  } catch {
    return '';
  }
}

/** The first file of the app in the newest stack, for tracing the error to a change. */
function fileOf(records: readonly LogRecordRow[]): string | null {
  for (const record of records) {
    for (const frame of stackOf(record).split('\n')) {
      const file =
        /(?:^|[\s(@"'])(?:file:\/\/)?((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[a-z]{1,5})"?(?::\d+|, line \d+)/i.exec(
          frame,
        )?.[1];
      if (file && !file.includes('node_modules/')) return file.replace(/^\.\//, '');
    }
  }
  return null;
}

/** The latest records with different text: time, level and message, and the top of the stack. */
function samplesOf(records: readonly LogRecordRow[]): string[] {
  const byText = new Map<string, LogRecordRow>();
  for (const record of records) {
    const text = record.body ?? '';
    if (!byText.has(text)) byText.set(text, record);
  }
  return [...byText].slice(0, MAX_SAMPLES).map(([body, record]) => {
    const at = logIssueSeenMs(record.time_unix_nano);
    const head = [at === null ? null : new Date(at).toISOString(), record.severity_text ?? 'ERROR'];
    const stack = stackOf(record);
    return `${head.filter(Boolean).join(' ')} ${cut(body)}${stack ? `\n${cut(stack)}` : ''}`;
  });
}

const spikeText = ({ recent, usual }: Spike): string =>
  `${recent} errors in the last ${LOG_SPIKE_WINDOW_MINUTES} minutes, usually ${usual < 1 ? 'less than 1' : `about ${Math.round(usual)}`}.`;

function evidenceOf(issue: LogIssueRow, reason: DueIssue['reason']): SignalEvidence {
  const message = issue.message_template || issue.title;
  const latest = getIssueReleases(issue.id)[0];
  const { records } = queryLogRecords({
    projectId: issue.project_id,
    fingerprint: issue.fingerprint,
    limit: SAMPLE_RECORDS,
  });
  return {
    whatHappened: [
      ...(reason === 'returned' ? ['It came back after the issue was resolved.'] : []),
      ...(reason && typeof reason === 'object' ? [spikeText(reason)] : []),
      issue.exception_type && !message.startsWith(issue.exception_type)
        ? `${issue.exception_type}: ${message}`
        : message,
      ...(issue.service ? [`Service: ${issue.service}`] : []),
    ].join('\n'),
    firstSeen: logIssueSeenMs(issue.first_seen),
    lastSeen: logIssueSeenMs(issue.last_seen),
    count: issue.event_count,
    environment: issue.environment,
    release: latest?.release || latest?.commit_sha || null,
    samples: samplesOf(records),
    path: fileOf(records),
  };
}

/** The open card a person started with Fix before the issue had a signal card. */
function openFixCard(deps: SignalCardDeps, issue: LogIssueRow): KanbanCardRow | null {
  const card = issue.fix_card_id
    ? (deps.stmts.getKanbanCard.get(issue.fix_card_id) as KanbanCardRow | undefined)
    : undefined;
  if (!card) return null;
  const column = deps.stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined;
  return isColumnDone(column?.name) || isColumnCancelled(column?.name) ? null : card;
}

/** Someone already works on the issue, so its news goes on their card, not on a second one. */
function commentOnFixCard(
  deps: SignalCardDeps,
  issue: LogIssueRow,
  card: KanbanCardRow,
  reason: DueIssue['reason'],
): void {
  const files = signalSettings(deps.findProject(issue.project_id)).sources.logIssues.fileCards;
  if (!files || !(deps.mayRun ? deps.mayRun() : hubJobMayRun('signal-cards'))) return;
  deps.stmts.createKanbanCardComment.run(
    randomUUID(),
    card.id,
    'Agent Hub signals',
    [
      reason && typeof reason === 'object'
        ? `The log issue of this card spiked: ${spikeText(reason)}`
        : 'The log issue of this card happened again.',
      `Seen ${issue.event_count} times in total.`,
    ].join(' '),
  );
  deps.broadcast({ type: 'kanban_update', projectId: issue.project_id });
}

async function signalIssue(
  deps: SignalCardDeps,
  { projectId, issueId, reason }: DueIssue,
): Promise<void> {
  const issue = getIssue(projectId, issueId);
  if (!canSignal(issue)) return;
  const fixCard = openFixCard(deps, issue);
  if (fixCard) {
    commentOnFixCard(deps, issue, fixCard, reason);
    markIssueSignal(issueId, { pending: false });
    return;
  }
  // Until the call returns, so that an error or a restart leaves the issue to a later try.
  markIssueSignal(issueId, { pending: true });
  const { heldReason, outcome } = await fileSignalCard(deps, {
    projectId,
    source: 'log_issue',
    sourceId: issueId,
    title: issue.title,
    evidence: evidenceOf(issue, reason),
  });
  // A project of another organization cannot be found until that one is active.
  const unknownProject = outcome === 'off' && !deps.findProject(projectId);
  if (unknownProject || (outcome === 'held' && heldReason === 'daily_limit')) return;
  markIssueSignal(issueId, { pending: false });
}

/**
 * Starts listening to the log writer. `settled` resolves once the issues handed
 * over so far have been dealt with, one after the other.
 */
export function startLogIssueSignals(deps: SignalCardDeps): {
  stop: () => void;
  settled: () => Promise<void>;
} {
  let work = Promise.resolve();
  const stop = subscribeLogIssueActivity((batch) => {
    for (const due of takeDue(batch, (deps.now ?? Date.now)())) {
      work = work
        .then(() => signalIssue(deps, due))
        .catch((err: unknown) => {
          console.error(`[signals] log issue ${due.issueId} was not filed:`, err);
        });
    }
  });
  return { stop, settled: () => work };
}

/** Says on the cards of these issues that they were resolved. Never throws. */
export function resolveLogIssueSignals(
  deps: Pick<SignalCardDeps, 'stmts' | 'broadcast' | 'mayRun'>,
  issues: readonly LogIssueRow[],
): void {
  for (const issue of issues) {
    try {
      resolveSignal(deps, {
        projectId: issue.project_id,
        source: 'log_issue',
        sourceId: issue.id,
      });
    } catch (err) {
      console.error(`[signals] resolving log issue ${issue.id} was not noted:`, err);
    }
  }
}

/** The signal of an issue with its card, for the Logs page. */
export function signalCardOfIssue(projectId: string, issueId: string): LogIssueSignalCard | null {
  const signal = getSignalCard({ projectId, source: 'log_issue', sourceId: issueId });
  if (!signal) return null;
  const { cardId, cardTitle, cardShortId, cardColumn, cardState } = signal;
  const { sessionId, heldReason, heldDetail } = signal;
  return {
    ...{ cardId, cardTitle, cardShortId, cardColumn, cardState },
    ...{ sessionId, heldReason, heldDetail },
  };
}
