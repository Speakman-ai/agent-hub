/**
 * Rulings on disputed Finalize reviews, by a person or an epic manager.
 *
 * A worker's Finalize run stops as `disputed` when the reviewer upholds a
 * finding the worker disputed (`review-dispute.ts`). Outside an epic a person
 * decides, with the buttons on the notice. Inside a running epic the manager is
 * woken first and can rule. Either way:
 *
 *   - `reviewer`: the finding stands. The worker gets a turn telling it to make
 *     the change; its next commit re-enters Finalize as usual.
 *   - `agent`: the worker is right. The ruling is stored, Finalize starts a new
 *     attempt, and every later review of that session is told the finding is
 *     settled and must not be raised again.
 *
 * When the manager cannot decide, it asks the person in its own chat with an
 * `agenthub:ask` picker, which raises the usual needs-input notification.
 */
import type { Database } from 'better-sqlite3';
import type { MessageRow } from '../types.js';

export const DISPUTE_RULING_SIDES = ['agent', 'reviewer'] as const;
export type DisputeRulingSide = (typeof DISPUTE_RULING_SIDES)[number];

export const DISPUTE_RULING_NOTE_LIMIT = 4_000;
const SUMMARY_FIELD_LIMIT = 600;

/** One finding the worker disputed and the reviewer upheld, as the run recorded it. */
export interface DisputedFinding {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  /** The worker's rebuttal. */
  reason: string;
  /** The reviewer's upheld finding. */
  finding: string;
  /** Display name of the person who raised the dispute; absent or null when the worker did. */
  raised_by?: string | null;
}

/** A finding the manager ruled in the worker's favour. */
export interface SettledDispute extends DisputedFinding {
  note: string;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function line(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

function coerceFindings(raw: unknown): DisputedFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: DisputedFinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    const file_path = str(d.file_path);
    if (!file_path) continue;
    const raisedBy = str(d.raised_by).trim();
    out.push({
      file_path,
      line_start: line(d.line_start),
      line_end: line(d.line_end),
      reason: str(d.reason),
      finding: str(d.finding),
      ...(raisedBy ? { raised_by: raisedBy } : {}),
    });
  }
  return out;
}

/**
 * The upheld disputes of a `disputed` run, read from the timeline notice the
 * orchestrator wrote when it stopped the run. Empty when there is no notice.
 */
export function readDisputedFindings(
  db: Database,
  sessionId: string,
  runId: string,
): DisputedFinding[] {
  const rows = db
    .prepare(
      `SELECT metadata FROM messages
        WHERE session_id = ? AND role = 'system'
          AND json_extract(metadata, '$.kind') = 'finalize_review_disputed'
          AND json_extract(metadata, '$.runId') = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .all(sessionId, runId) as Array<Pick<MessageRow, 'metadata'>>;
  const raw = rows[0]?.metadata;
  if (!raw) return [];
  try {
    return coerceFindings((JSON.parse(raw) as { disputes?: unknown }).disputes);
  } catch {
    return [];
  }
}

export interface DisputeRulingRow {
  id: number;
  session_id: string;
  run_id: string;
  ruling: DisputeRulingSide;
  note: string | null;
  disputes: string;
  ruled_by_session_id: string | null;
  created_at: number;
  completed_at: number | null;
}

export function getDisputeRulingForRun(db: Database, runId: string): DisputeRulingRow | null {
  return (
    (db.prepare('SELECT * FROM finalize_dispute_rulings WHERE run_id = ?').get(runId) as
      | DisputeRulingRow
      | undefined) ?? null
  );
}

/**
 * What storing a ruling found:
 * - `new`: first ruling for the run; run its continuation.
 * - `resume`: the same ruling was saved but its continuation never finished
 *   (the worker turn or Finalize start failed); run it again.
 * - `done`: the same ruling already completed; do nothing.
 * - `conflict`: the run was ruled the other way.
 */
export type RecordRulingOutcome = 'new' | 'resume' | 'done' | 'conflict';

/** Store a ruling, or find the one already saved for the run. One per run. */
export function recordDisputeRuling(
  db: Database,
  args: {
    sessionId: string;
    runId: string;
    ruling: DisputeRulingSide;
    note: string;
    disputes: readonly DisputedFinding[];
    ruledBySessionId: string | null;
    now?: number;
  },
): RecordRulingOutcome {
  const result = db
    .prepare(
      `INSERT INTO finalize_dispute_rulings
         (session_id, run_id, ruling, note, disputes, ruled_by_session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO NOTHING`,
    )
    .run(
      args.sessionId,
      args.runId,
      args.ruling,
      args.note,
      JSON.stringify(args.disputes),
      args.ruledBySessionId,
      args.now ?? Date.now(),
    );
  if (result.changes > 0) return 'new';
  const existing = getDisputeRulingForRun(db, args.runId);
  if (!existing || existing.ruling !== args.ruling) return 'conflict';
  return existing.completed_at == null ? 'resume' : 'done';
}

/** The ruling's continuation (worker turn or Finalize start) succeeded. */
export function markDisputeRulingCompleted(db: Database, runId: string, now = Date.now()): void {
  db.prepare(
    'UPDATE finalize_dispute_rulings SET completed_at = ? WHERE run_id = ? AND completed_at IS NULL',
  ).run(now, runId);
}

/** Findings the manager settled in the worker's favour, oldest first. */
export function listSettledDisputes(db: Database, sessionId: string): SettledDispute[] {
  const rows = db
    .prepare(
      `SELECT note, disputes FROM finalize_dispute_rulings
        WHERE session_id = ? AND ruling = 'agent' ORDER BY id`,
    )
    .all(sessionId) as Array<{ note: string | null; disputes: string }>;
  const out: SettledDispute[] = [];
  for (const row of rows) {
    let findings: DisputedFinding[] = [];
    try {
      findings = coerceFindings(JSON.parse(row.disputes));
    } catch {
      continue;
    }
    for (const f of findings) out.push({ ...f, note: row.note ?? '' });
  }
  return out;
}

function location(d: Pick<DisputedFinding, 'file_path' | 'line_start' | 'line_end'>): string {
  if (d.line_start === null) return d.file_path;
  const end = d.line_end ?? d.line_start;
  return end === d.line_start
    ? `${d.file_path}:${d.line_start}`
    : `${d.file_path}:${d.line_start}-${end}`;
}

function flat(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

function quote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/** Reviewer-prompt section listing findings already ruled in the implementer's favour. */
export function renderSettledDisputesForReviewer(settled: readonly SettledDispute[]): string {
  if (settled.length === 0) return '';
  const blocks = settled.map((s) => {
    const lines = [`### \`${location(s)}\``, '', 'Earlier finding:', quote(s.finding || '(none)')];
    lines.push(
      '',
      s.raised_by ? `${flat(s.raised_by, 80)}, a person on the team:` : 'Implementer:',
      quote(s.reason || '(none)'),
    );
    if (s.note.trim()) lines.push('', 'Ruling:', quote(s.note));
    return lines.join('\n');
  });
  return `## Settled disputes

It was already decided that the findings below are dropped. They are closed: do not raise them again, in these words or others,
and do not cite them as blocking. Review the rest of the change as usual.

${blocks.join('\n\n')}
`;
}

/** The manager wake's view of a disputed run: each finding and both sides, clipped. */
export function summarizeDisputesForManager(findings: readonly DisputedFinding[]): string[] {
  return findings.map(
    (f) =>
      `\`${location(f)}\`\n    ${f.raised_by ? `${flat(f.raised_by, 80)} (a person, not the worker)` : 'Worker'}: ${flat(f.reason, SUMMARY_FIELD_LIMIT)}\n    Reviewer: ${flat(
        f.finding,
        SUMMARY_FIELD_LIMIT,
      )}`,
  );
}

export type RulingBy = 'manager' | 'person';

/** The turn sent to the session agent when the ruling sides with the reviewer. */
export function buildReviewerRulingMessage(
  findings: readonly DisputedFinding[],
  note: string,
  by: RulingBy = 'manager',
): string {
  const items = findings.map((f) => `- \`${location(f)}\`: ${flat(f.finding, 1_000)}`);
  if (by === 'person') {
    return [
      'Finalize stopped because these findings were disputed and the reviewer upheld them. I want them fixed:',
      '',
      ...items,
      ...(note.trim() ? ['', quote(note)] : []),
      '',
      'Make the changes, commit them, and end your turn. Do not dispute these findings again.',
    ].join('\n');
  }
  return [
    '## Epic manager ruling: the reviewer is right',
    '',
    'Sent by the server for the epic manager; no person wrote this turn.',
    '',
    findings.some((f) => f.raised_by)
      ? 'Finalize stopped because these findings were disputed and the reviewer upheld them. The epic manager reviewed both sides and ruled for the reviewer:'
      : 'Finalize stopped because you disputed these findings and the reviewer upheld them. The epic manager reviewed both sides and ruled for the reviewer:',
    '',
    ...items,
    ...(note.trim() ? ['', 'Manager:', quote(note)] : []),
    '',
    'Make the changes, commit them, and end your turn. Do not dispute these findings again.',
  ].join('\n');
}

/** Timeline note on the session when the ruling drops the findings. */
export function buildAgentRulingNotice(
  findings: readonly DisputedFinding[],
  note: string,
  by: RulingBy = 'manager',
): string {
  const items = findings.map((f) => `- \`${location(f)}\``);
  return [
    `${by === 'person' ? 'A person dropped' : 'The epic manager ruled for the agent on'} ${findings.length === 1 ? 'the disputed finding' : `${findings.length} disputed findings`}, so Finalize is running again and the reviewer will treat ${findings.length === 1 ? 'it' : 'them'} as settled.`,
    '',
    ...items,
    ...(note.trim() ? ['', quote(note)] : []),
  ].join('\n');
}
