/**
 * Keep later Finalize review rounds about the fixes.
 *
 * Round 1 reviews the whole change. A later round reviews the same code plus
 * the fix commits, and a reviewer that raises a fresh finding on a line it
 * already read (and passed) in an earlier round turns every round into one more
 * fix loop. From round 2 on, a finding that
 *
 *   - sits on lines the session did not touch since the previous round
 *     (commits a rebase brought in from the base branch do not count),
 *   - repeats no unresolved blocker of an earlier round (a finding that never
 *     blocked, or that a later round approved over, is not one; a finding
 *     deferred to another card is, since that card may have closed), and
 *   - scores below {@link LATE_FINDING_BLOCKING_SEVERITY},
 *
 * is "late" (unless the round was a sweep of its file, see
 * `review-convergence.ts`): it stays on the review as a note, but cannot keep the round at
 * `changes_requested` on its own. If it is still open when the run finishes,
 * `late-finding-follow-up.ts` files it as a card. Pure module apart from the
 * git read.
 */
import { isDeferredFinding, lateFindingNote, waivedFindingText } from './late-finding-note.js';
import { laterFindingStillRaises } from './review-history.js';
import { findingSeverity } from './review-dispute.js';

/** A late finding at or above this score still blocks (serious defect or worse). */
export const LATE_FINDING_BLOCKING_SEVERITY = 8;

/** Lines around an edited hunk that still count as part of it. */
export const INTER_ROUND_LINE_SLACK = 3;

/** File-level prose the reviewer could not anchor; never treated as late. */
export const UNANCHORED_FINDING_PATHS = new Set(['General review feedback']);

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

interface DiffVisitor {
  /** A file block with a new side starts. */
  file(path: string): void;
  /** The diff adds or rewrites this new-side line. */
  line(n: number): void;
  /** The diff only removes here, between new-side lines `before` and `before + 1`. */
  cut(before: number): void;
}

/**
 * Walk a unified diff's new side. Deleted files are skipped.
 *
 * Read structurally, never by line prefix alone or by assuming a hunk shape:
 * hunk content can look like a header (an added `++ x;` prints as `+++ x;`),
 * and repo config such as `diff.interHunkContext` can put context lines into
 * hunks even under `-U0`. A file block starts at `diff --git`; its `+++`
 * header is read only before the first hunk. Inside a hunk every body line is
 * walked: context advances both sides, `-` the old side, `+` the new side, and
 * the hunk ends when both sides' counts from its header are used up.
 */
function walkDiff(diff: string, visit: DiffVisitor): void {
  let inFile = false;
  let inFileHeader = false;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;
  // A run of `-` lines with no `+` in its place is a pure removal, known once
  // the run ends.
  let cutPending = false;
  const flushCut = (): void => {
    if (cutPending && inFile) visit.cut(newLine - 1);
    cutPending = false;
  };
  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const tag = line[0];
      if (tag === '\\') continue; // `\ No newline at end of file`: not a body line.
      if (tag === '+') {
        cutPending = false;
        if (inFile) visit.line(newLine);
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
      inFile = false;
      inFileHeader = true;
      continue;
    }
    if (inFileHeader && line.startsWith('+++ ')) {
      const path = diffHeaderPath(line.slice(4));
      inFile = path !== null;
      if (path !== null) visit.file(path);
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
}

/**
 * New-side changed line ranges, read generously: a spot where the diff only
 * removes counts as both lines around it. For deciding what a round may block
 * on; {@link parseLineEdits} is the exact reading.
 */
export function parseChangedLines(diff: string): ChangedLines {
  const out: ChangedLines = new Map();
  let ranges: Array<[number, number]> = [];
  const mark = (a: number, b: number): void => {
    const last = ranges[ranges.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else ranges.push([a, b]);
  };
  walkDiff(diff, {
    file: (path) => {
      ranges = out.get(path) ?? [];
      out.set(path, ranges);
    },
    line: (n) => mark(n, n),
    cut: (before) => mark(Math.max(1, before), before + 1),
  });
  return out;
}

/** What a diff did to one file's new side, with nothing widened. */
export interface LineEdits {
  /** Lines added or rewritten. */
  lines: Set<number>;
  /** Removals, each as the line just before the cut. */
  cuts: Set<number>;
}

export function parseLineEdits(diff: string): Map<string, LineEdits> {
  const out = new Map<string, LineEdits>();
  let edits: LineEdits = { lines: new Set(), cuts: new Set() };
  walkDiff(diff, {
    file: (path) => {
      edits = out.get(path) ?? { lines: new Set(), cuts: new Set() };
      out.set(path, edits);
    },
    line: (n) => edits.lines.add(n),
    cut: (before) => edits.cuts.add(before),
  });
  return out;
}

/**
 * True only when the finding's own lines were edited: one of them rewritten,
 * or a cut strictly between two of them. A change beside the range is not
 * evidence, and neither is any change to the file of an unanchored finding.
 */
export function editsFindingLines(f: Spot, edits: ReadonlyMap<string, LineEdits>): boolean {
  const file = edits.get(f.file_path.trim());
  if (!file || f.line_start === null) return false;
  const start = f.line_start;
  const end = f.line_end ?? start;
  for (const n of file.lines) if (n >= start && n <= end) return true;
  for (const n of file.cuts) if (n >= start && n < end) return true;
  return false;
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

/** A finding that held its own round at `changes_requested`. */
export function blocksItsRound(f: Pick<Spot, 'body'>): boolean {
  return isBlockingScore(f.body) && waivedFindingText(f.body) === null;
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
  return !priorFindings.some(
    (p) => (blocksItsRound(p) || isDeferredFinding(p.body)) && laterFindingStillRaises(p, f),
  );
}

/** A JSON list of paths kept on a round row. */
export function parseFileList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Findings raised since the run's most recent approval. An approval settles
 * everything raised up to and including its own round, however many blocked
 * rounds follow it. A sweep settles the same for the files it swept: a finding
 * from before it that it did not list again is no longer an open blocker.
 */
export function unsettledFindings<T extends { round: number; file_path: string }>(
  findings: readonly T[],
  rounds: ReadonlyArray<{ round: number; verdict: string; sweep_files?: string | null }>,
): T[] {
  const settled = Math.max(
    0,
    ...rounds.filter((r) => r.verdict === 'approved').map((r) => r.round),
  );
  const sweptAt = new Map<string, number>();
  for (const r of rounds) {
    for (const file of parseFileList(r.sweep_files)) {
      sweptAt.set(file, Math.max(r.round, sweptAt.get(file) ?? 0));
    }
  }
  return findings.filter(
    (f) => f.round > settled && f.round >= (sweptAt.get(f.file_path.trim()) ?? 0),
  );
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
  /** Findings no later round approved over; see {@link unsettledFindings}. */
  priorFindings: readonly Spot[];
  priorRound: number;
  /** Files this round was asked to sweep: whatever it lists there is in scope. */
  sweepFiles?: readonly string[];
}): { verdict: 'approved' | 'changes_requested'; threads: T[]; lateCount: number } {
  const { verdict, changed, priorFindings, priorRound } = args;
  if (verdict !== 'changes_requested') {
    return { verdict, threads: [...args.threads], lateCount: 0 };
  }
  let lateCount = 0;
  let inScopeBlocking = 0;
  const threads = args.threads.map((t) => {
    if (!blocksItsRound(t)) return t;
    const swept = args.sweepFiles?.includes(t.file_path.trim()) === true;
    if (swept || !isLateFinding(t, changed, priorFindings)) {
      inScopeBlocking += 1;
      return t;
    }
    lateCount += 1;
    return { ...t, body: `${t.body}${lateFindingNote(priorRound)}` };
  });
  const scoped = lateCount > 0 && inScopeBlocking === 0 ? 'approved' : verdict;
  return { verdict: scoped, threads, lateCount };
}

interface InterRoundDiffArgs {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  fromSha: string;
  toSha: string;
  runGit: (
    args: string[],
    opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; maxBufferBytes?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

/**
 * Lines the session changed between the commit the previous round reviewed and
 * the one this round reviews, or null when git cannot say (missing object,
 * desktop worktree not on this host): the round is then judged unscoped.
 */
export async function collectInterRoundChangedLines(
  args: InterRoundDiffArgs & { baseSha: string },
): Promise<ChangedLines | null> {
  const replayed = await replayOntoCurrentBase(args);
  const diff = await readInterRoundDiff({ ...args, fromSha: replayed ?? args.fromSha });
  return diff === null ? null : parseChangedLines(diff);
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The tree `fromSha` would have on the base `toSha` sits on. Diffing from it
 * leaves out what a rebase brought in from the base. Where the two conflict the
 * tree holds conflict markers, so the resolution reads as a session change.
 * Null when git cannot build it (no common history, git older than 2.38); the
 * plain diff then over-reports changes, which only keeps findings blocking.
 */
async function replayOntoCurrentBase(
  args: InterRoundDiffArgs & { baseSha: string },
): Promise<string | null> {
  const opts = { cwd: args.cwd, env: args.env, timeoutMs: 60_000 };
  try {
    // The base tip may have moved past the commit this round was rebased onto.
    const fork = await args.runGit(['merge-base', args.baseSha, args.toSha], opts);
    const base = fork.stdout.trim();
    if (!OBJECT_ID.test(base)) return null;
    const merge = await args
      .runGit(['merge-tree', '--write-tree', '--no-messages', args.fromSha, base], opts)
      .catch((err: { code?: unknown; stdout?: unknown }) => {
        // Exit 1 is a conflicted merge, with the tree still printed.
        if (err?.code === 1 && typeof err.stdout === 'string') return { stdout: err.stdout };
        throw err;
      });
    const tree = merge.stdout.split('\n', 1)[0]!.trim();
    return OBJECT_ID.test(tree) ? tree : null;
  } catch {
    return null;
  }
}

/**
 * Exact edits since `reviewedSha`, numbered as of that commit (the diff is
 * read backwards), or null when git cannot say.
 */
export async function collectLineEditsSince(
  args: Omit<InterRoundDiffArgs, 'fromSha' | 'toSha'> & { reviewedSha: string; headSha: string },
): Promise<Map<string, LineEdits> | null> {
  const diff = await readInterRoundDiff({
    ...args,
    fromSha: args.headSha,
    toSha: args.reviewedSha,
  });
  return diff === null ? null : parseLineEdits(diff);
}

async function readInterRoundDiff(args: InterRoundDiffArgs): Promise<string | null> {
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
    return res.stdout;
  } catch {
    return null;
  }
}
