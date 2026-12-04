/**
 * Pure helpers for reviewer findings in the editor: where a finding's line
 * is in the file now, how a thread is labelled, and the messages the
 * finding actions put in the panel composer. No vscode import.
 *
 * Lines here are 0-based, as VS Code ranges are. A finding's line comes from
 * the Hub 1-based and as of the reviewed commit.
 */
import type {
  ShipFinding,
  ShipFindingReply,
  ShipFindingReplyKind,
  ShipFindingReplyOutcome,
} from '../../code-mode-editor-protocol.js';

/** A tracked range of whole lines, inclusive. */
export interface LineSpan {
  start: number;
  end: number;
}

/** One text change, as VS Code reports it: a range in the document before the change, and its new text. */
export interface LineEdit {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  text: string;
}

function newlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * Where a span is after one edit. An edit wholly above the span (ending at
 * the start of its first line counts) moves it by the lines added minus the
 * lines removed; one below leaves it; one that overlaps keeps the span on
 * the edited lines.
 */
export function shiftSpan(span: LineSpan, edit: LineEdit): LineSpan {
  const delta = newlines(edit.text) - (edit.endLine - edit.startLine);
  const above =
    edit.endLine < span.start || (edit.endLine === span.start && edit.endCharacter === 0);
  if (above) {
    const start = Math.max(0, span.start + delta);
    return { start, end: Math.max(start, span.end + delta) };
  }
  if (edit.startLine > span.end) return span;
  const start = Math.min(span.start, edit.startLine);
  const end = Math.max(start, span.end + delta);
  return { start, end };
}

/** Applies a batch of edits from one change event (all relative to the document before it). */
export function shiftSpanByEdits(span: LineSpan, edits: readonly LineEdit[]): LineSpan {
  // Bottom-up, so each edit's positions still name the same text.
  const sorted = [...edits].sort(
    (a, b) => b.startLine - a.startLine || b.startCharacter - a.startCharacter,
  );
  return sorted.reduce(shiftSpan, span);
}

export function clampLine(line: number, lineCount: number): number {
  return Math.min(Math.max(0, line), Math.max(0, lineCount - 1));
}

/** The largest middle (old lines times new lines) aligned exactly; larger ones are matched by text. */
const LCS_CELLS_MAX = 1_000_000;

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** Pairs of equal lines (old index, new index) in a longest common subsequence. */
function lcsPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const table = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] =
        a[i] === b[j]
          ? table[(i + 1) * w + j + 1] + 1
          : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) i++;
    else j++;
  }
  return pairs;
}

/**
 * Where line `line` of `oldText` is in `newText`. Lines in the unchanged
 * head and tail move by the size change; in the changed middle an equal line
 * maps to its match, and any other line sits just after the nearest matched
 * line above it.
 */
export function mapLineThroughDiff(oldText: string, newText: string, line: number): number {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (line >= a.length) return clampLine(line + (b.length - a.length), b.length);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  if (line < head) return line;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  if (line >= a.length - tail) return clampLine(line + (b.length - a.length), b.length);
  const oldMid = a.slice(head, a.length - tail);
  const newMid = b.slice(head, b.length - tail);
  const rel = line - head;
  if (newMid.length === 0) return clampLine(head, b.length);
  if (oldMid.length * newMid.length <= LCS_CELLS_MAX) {
    let mapped = rel;
    let next = newMid.length;
    for (const [oi, ni] of lcsPairs(oldMid, newMid)) {
      if (oi === rel) return head + ni;
      if (oi < rel) mapped = ni + 1 + (rel - oi - 1);
      else {
        next = ni;
        break;
      }
    }
    return clampLine(head + Math.min(mapped, Math.max(0, next - 1)), b.length);
  }
  // Too large to align: the same text nearest to where the line would be.
  const want = Math.min(rel, newMid.length - 1);
  const text = oldMid[rel];
  let best = -1;
  for (let j = 0; j < newMid.length; j++) {
    if (newMid[j] === text && (best < 0 || Math.abs(j - want) < Math.abs(best - want))) best = j;
  }
  return clampLine(head + (best >= 0 ? best : want), b.length);
}

/** The finding's span, 0-based, in a file of `lineCount` lines, as of the reviewed commit. */
export function reviewedSpan(finding: ShipFinding, lineCount: number): LineSpan | null {
  const line = finding.location?.line;
  if (!line) return null;
  const start = clampLine(line - 1, lineCount);
  const end = clampLine((finding.location?.endLine ?? line) - 1, lineCount);
  return { start, end: Math.max(start, end) };
}

/** Maps a span from the reviewed file onto the current file. */
export function mapSpanThroughDiff(oldText: string, newText: string, span: LineSpan): LineSpan {
  const start = mapLineThroughDiff(oldText, newText, span.start);
  const end = mapLineThroughDiff(oldText, newText, span.end);
  return { start, end: Math.max(start, end) };
}

export function severityText(finding: ShipFinding): string {
  return finding.severity !== null ? `severity ${finding.severity}/10` : 'unscored';
}

const STATUS_TEXT: Record<ShipFinding['status'], string> = {
  open: 'open',
  disputed: 'disputed, waiting for a ruling',
  settled: 'settled',
};

/** Label of an on-demand review, kept apart from any Finalize round. */
export const ON_DEMAND_REVIEW_LABEL = 'On-demand review';

/** Thread label: `Review round 2 · severity 7/10 · open`, or `On-demand review · ...`. */
export function threadLabel(finding: ShipFinding): string {
  const round = finding.onDemand
    ? ON_DEMAND_REVIEW_LABEL
    : finding.round !== null
      ? `Review round ${finding.round}`
      : 'Review';
  return `${round} · ${severityText(finding)} · ${STATUS_TEXT[finding.status]}`;
}

/** The first line of the reviewer's text, without the `**[7/10]**` score prefix. */
export function findingSummary(finding: ShipFinding, max = 120): string {
  const first =
    finding.body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l) ?? '';
  const plain = first.replace(/^\*\*\[\d+\/10\]\*\*\s*/, '');
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

function quote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');
}

function where(finding: ShipFinding, line: number | null): string {
  const path = finding.location?.path;
  if (!path) return '';
  return line !== null ? ` in \`${path}\` at line ${line}` : ` in \`${path}\``;
}

function header(finding: ShipFinding): string {
  const round = !finding.onDemand && finding.round !== null ? `round ${finding.round}, ` : '';
  return `(${round}${severityText(finding)})`;
}

/** Composer text for Ask agent to fix. `line` is where the finding is now, 1-based. */
export function askToFixPrompt(finding: ShipFinding, line: number | null): string {
  const kind = finding.onDemand ? 'on-demand review' : 'Finalize review';
  return `Fix this ${kind} finding ${header(finding)}${where(finding, line)}:\n\n${quote(
    finding.body,
  )}\n`;
}

/**
 * Composer text for Dispute on a Hub that does not weigh recorded disputes
 * itself (its reply carries no outcome). The reviewer then sees a dispute only
 * when the session agent raises it in its answer to a review fix request, so
 * the message asks the agent to do that.
 */
export function disputePrompt(finding: ShipFinding, line: number | null, reason: string): string {
  return (
    `I dispute this Finalize review finding ${header(finding)}${where(finding, line)}:\n\n` +
    `${quote(finding.body)}\n\nReason: ${reason.trim()}\n\n` +
    'Do not change the code for it. When Finalize next asks you to address the review, ' +
    'dispute this finding with that reason in an `<agenthub:review-dispute>` block so the reviewer weighs it.\n'
  );
}

const REPLY_OUTCOME_TEXT: Record<ShipFindingReplyOutcome, Record<ShipFindingReplyKind, string>> = {
  pending: {
    dispute: 'waiting for the next review pass',
    reply: 'waiting for the next review pass',
  },
  sent: { dispute: 'sent to the reviewer', reply: 'shown to the reviewer' },
  withdrawn: { dispute: 'reviewer withdrew the finding', reply: 'shown to the reviewer' },
  upheld: { dispute: 'reviewer upheld the finding', reply: 'shown to the reviewer' },
  not_sent: { dispute: 'not sent, the finding was settled', reply: 'not sent' },
};

/**
 * Comment label for a reply: `Dispute · reviewer upheld the finding`. Hubs
 * that do not report outcomes get the kind alone for a dispute and no label
 * for a reply.
 */
export function replyLabel(reply: ShipFindingReply): string | undefined {
  const kind = reply.kind === 'dispute' ? 'Dispute' : 'Reply';
  if (!reply.outcome) return reply.kind === 'dispute' ? kind : undefined;
  return `${kind} · ${REPLY_OUTCOME_TEXT[reply.outcome][reply.kind]}`;
}

/** Why the finding actions are off, or null when they work. */
export function actionsDisabledReason(connected: boolean, hubReachable: boolean): string | null {
  if (!connected) return 'this editor is not connected to an Agent Hub session.';
  if (!hubReachable) return 'the Hub cannot be reached right now. Try again once it is back.';
  return null;
}
