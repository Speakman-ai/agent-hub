/**
 * Keep later Finalize review rounds about the fixes.
 *
 * Round 1 reviews the whole change. A later round reviews the same code plus
 * the fix commits, and a reviewer that raises a fresh finding on a line it
 * already read (and passed) in an earlier round turns every round into one more
 * fix loop. From round 2 on, a finding that
 *
 *   - sits on lines the commits since the previous round did not touch,
 *   - matches no finding of an earlier round of the run (a repeat means the
 *     earlier finding is unresolved, which stays blocking), and
 *   - scores below {@link LATE_FINDING_BLOCKING_SEVERITY},
 *
 * is "late": it stays on the review as a note, but cannot keep the round at
 * `changes_requested` on its own. Pure module apart from the git read.
 */
import { laterFindingStillRaises } from './review-history.js';
import { findingSeverity } from './review-dispute.js';

/** A late finding at or above this score still blocks (serious defect or worse). */
export const LATE_FINDING_BLOCKING_SEVERITY = 8;

/** Lines around an edited hunk that still count as part of it. */
export const INTER_ROUND_LINE_SLACK = 3;

/** File-level prose the reviewer could not anchor; never treated as late. */
const UNANCHORED_FINDING_PATHS = new Set(['General review feedback']);

export const LATE_FINDING_NOTE_MARKER = 'Not blocking: raised late';

/** New-side changed line ranges per file path, inclusive. */
export type ChangedLines = Map<string, Array<[number, number]>>;

type Spot = {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
};

const GIT_SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
};

/**
 * Undo git's C-style path quoting (`"b/caf\303\251.ts"`), used for paths with
 * non-ASCII or special characters. Octal escapes are UTF-8 bytes.
 */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  // Code points, so an unescaped astral character is never split.
  const inner = Array.from(raw.slice(1, -1));
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\' || i + 1 >= inner.length) {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = inner[i + 1]!;
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1, i + 4).join(''));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else if (next in GIT_SIMPLE_ESCAPES) {
      bytes.push(GIT_SIMPLE_ESCAPES[next]!);
      i += 1;
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parse a unified diff into new-side changed line ranges: the lines the diff
 * adds, plus the two lines around each spot where it only removes. Deleted
 * files are skipped.
 *
 * Read structurally, never by line prefix alone or by assuming a hunk shape:
 * hunk content can look like a header (an added `++ x;` prints as `+++ x;`),
 * and repo config such as `diff.interHunkContext` can put context lines into
 * hunks even under `-U0`. A file block starts at `diff --git`; its `+++`
 * header is read only before the first hunk. Inside a hunk every body line is
 * walked: context advances both sides, `-` the old side, `+` the new side, and
 * the hunk ends when both sides' counts from its header are used up.
 */
export function parseChangedLines(diff: string): ChangedLines {
  const out: ChangedLines = new Map();
  let file: string | null = null;
  let inFileHeader = false;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;
  const mark = (a: number, b: number): void => {
    if (!file) return;
    const ranges = out.get(file)!;
    const last = ranges[ranges.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else ranges.push([a, b]);
  };
  // A run of `-` lines with no `+` in its place is a pure removal; it marks the
  // two lines around the cut once the run ends.
  let cutPending = false;
  const flushCut = (): void => {
    if (cutPending) mark(Math.max(1, newLine - 1), newLine);
    cutPending = false;
  };
  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const tag = line[0];
      if (tag === '\\') continue; // `\ No newline at end of file`: not a body line.
      if (tag === '+') {
        cutPending = false;
        mark(newLine, newLine);
        newLine += 1;
        newLeft -= 1;
      } else if (tag === '-') {
        cutPending = true;
        oldLeft -= 1;
      } else {
        // Context (`diff.suppressBlankEmpty` prints a blank one as an empty line).
        flushCut();
        newLine += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      if (oldLeft <= 0 && newLeft <= 0) flushCut();
      continue;
    }
    if (line.startsWith('diff --git ')) {
      file = null;
      inFileHeader = true;
      continue;
    }
    if (inFileHeader && line.startsWith('+++ ')) {
      file = diffHeaderPath(line.slice(4));
      if (file && !out.has(file)) out.set(file, []);
      continue;
    }
    if (!line.startsWith('@@')) continue;
    const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    inFileHeader = false;
    oldLeft = m[1] === undefined ? 1 : Number(m[1]);
    newLeft = m[3] === undefined ? 1 : Number(m[3]);
    // With no new-side lines git names the line before the cut, so the next
    // line is one past it.
    newLine = newLeft === 0 ? Number(m[2]) + 1 : Number(m[2]);
  }
  return out;
}

/** Path from a `+++` header: tab terminator dropped, quoting undone, `b/` stripped. */
function diffHeaderPath(raw: string): string | null {
  // Git ends the header with a tab when the path holds a space; any other
  // whitespace belongs to the name.
  const target = unquoteGitPath(raw.endsWith('\t') ? raw.slice(0, -1) : raw);
  if (target === '/dev/null') return null;
  return target.startsWith('b/') ? target.slice(2) : target;
}

function isBlockingScore(body: string): boolean {
  const score = findingSeverity(body);
  return score === null || score > 3;
}

function touchesChangedLines(f: Spot, changed: ChangedLines): boolean {
  const ranges = changed.get(f.file_path.trim());
  if (!ranges || ranges.length === 0) return false;
  if (f.line_start === null) return true;
  const start = f.line_start - INTER_ROUND_LINE_SLACK;
  const end = (f.line_end ?? f.line_start) + INTER_ROUND_LINE_SLACK;
  return ranges.some(([a, b]) => a <= end && start <= b);
}

/** True when `f` is a new finding on code unchanged since the previous round. */
export function isLateFinding(
  f: Spot,
  changed: ChangedLines,
  priorFindings: readonly Spot[],
): boolean {
  if (UNANCHORED_FINDING_PATHS.has(f.file_path.trim())) return false;
  // An unscored finding has no severity to weigh, so it keeps blocking.
  const score = findingSeverity(f.body);
  if (score === null || score >= LATE_FINDING_BLOCKING_SEVERITY) return false;
  if (touchesChangedLines(f, changed)) return false;
  return !priorFindings.some((p) => laterFindingStillRaises(p, f));
}

export function lateFindingNote(priorRound: number): string {
  return `\n\n_${LATE_FINDING_NOTE_MARKER}: this code is unchanged since review round ${priorRound}, so it does not block this round. Fix it here or in a follow-up._`;
}

/**
 * Apply the late-finding rule to one round's reviewer output. Late findings
 * that would have blocked get a note appended. The verdict drops to
 * `approved` only when late findings were the only blocking ones.
 */
export function scopeRoundFindings<T extends Spot>(args: {
  verdict: 'approved' | 'changes_requested';
  threads: readonly T[];
  changed: ChangedLines;
  priorFindings: readonly Spot[];
  priorRound: number;
}): { verdict: 'approved' | 'changes_requested'; threads: T[]; lateCount: number } {
  const { verdict, changed, priorFindings, priorRound } = args;
  if (verdict !== 'changes_requested') {
    return { verdict, threads: [...args.threads], lateCount: 0 };
  }
  let lateCount = 0;
  let inScopeBlocking = 0;
  const threads = args.threads.map((t) => {
    if (!isBlockingScore(t.body)) return t;
    if (!isLateFinding(t, changed, priorFindings)) {
      inScopeBlocking += 1;
      return t;
    }
    lateCount += 1;
    return { ...t, body: `${t.body}${lateFindingNote(priorRound)}` };
  });
  const scoped = lateCount > 0 && inScopeBlocking === 0 ? 'approved' : verdict;
  return { verdict: scoped, threads, lateCount };
}

/**
 * Changed lines between the commit the previous round reviewed and the one
 * this round reviews, or null when git cannot say (missing object, desktop
 * worktree not on this host): the round is then judged unscoped.
 */
export async function collectInterRoundChangedLines(args: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  fromSha: string;
  toSha: string;
  runGit: (
    args: string[],
    opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; maxBufferBytes?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}): Promise<ChangedLines | null> {
  try {
    const res = await args.runGit(
      [
        'diff',
        '-U0',
        '--no-color',
        '--no-ext-diff',
        // Pin the shape the parser reads, whatever the repo's diff config says.
        '--no-relative',
        '--inter-hunk-context=0',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        `${args.fromSha}..${args.toSha}`,
      ],
      { cwd: args.cwd, env: args.env, timeoutMs: 60_000, maxBufferBytes: 64 * 1024 * 1024 },
    );
    return parseChangedLines(res.stdout);
  } catch {
    return null;
  }
}
