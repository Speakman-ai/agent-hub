/**
 * Parse the structured tail block the reviewer
 * agent emits at the end of its in-session review turn.
 *
 * Per the in-session reviewer design (wiki:
 * `finalize-code-changes-architecture-v0`, v1 in-session reviewer card):
 * the reviewer participates in the originating session as a read-only
 * advisor. Its assistant message ends with:
 *
 *   <agenthub:review-verdict>
 *   {
 *     "verdict": "approved" | "changes_requested",
 *     "threads": [
 *       { "file_path": "server/foo.ts", "line_start": 42, "line_end": 45,
 *         "body": "**[6/10]** ..." }
 *     ]
 *   }
 *   </agenthub:review-verdict>
 *
 * The prose ABOVE the block lands in the session timeline as the
 * reviewer's chat message (so a human can read + push back on it). The
 * block itself is parsed off the tail by the orchestrator and persisted
 * to `finalize_runs.reviewer_verdict` + `reviewer_threads`.
 *
 * Mirrors the shape of `<agenthub:close-card>`: same tolerant parser
 * (`extractJsonFromTagBody`), same "first balanced JSON wins" rule,
 * same first-block-only semantics. Only the schema differs — verdict +
 * threads instead of reason + note.
 *
 * Defensive contract: malformed payloads return `{ present: true, task: null,
 * reason: '<malformed-code>' }` rather than throwing. The reviewer-dispatch
 * helper turns a `null` task into a `review_failed` outcome (defensive —
 * a reviewer that emits an unparseable block should not silently approve).
 *
 * `threads` is hard-capped via {@link REVIEWER_THREAD_HARD_CAP_DEFAULT}
 * mirroring the cap in `reviewer-dispatch.ts`; bodies above
 * {@link REVIEWER_THREAD_BODY_LIMIT_DEFAULT} are truncated with the same
 * marker `[…N chars truncated]`. Truncation is silent — production
 * reviewers stay well below both limits; the cap exists only so a
 * misbehaving model can't blow up the side-panel UI.
 */
import {
  extractJsonFromTagBody,
  normalizeControlCharsInsideStrings,
  sliceFirstBalancedJson,
} from '../action-block-parsing.js';
import type { ReviewerSelection } from './test-selection.js';

/** Mirror of `reviewer-dispatch.REVIEWER_THREAD_HARD_CAP` — see that file. */
export const REVIEWER_THREAD_HARD_CAP_DEFAULT = 200;

/** Mirror of `reviewer-dispatch.REVIEWER_THREAD_BODY_LIMIT` — see that file. */
export const REVIEWER_THREAD_BODY_LIMIT_DEFAULT = 8_000;

export type ReviewVerdict = 'approved' | 'changes_requested';

/**
 * Finding categories the reviewer may tag a thread with. Optional in the
 * verdict block; an unknown or missing value is dropped and the review history
 * derives one instead (see `categorizeReviewFinding`).
 */
export const REVIEW_FINDING_CATEGORIES = [
  'correctness',
  'security',
  'tests',
  'performance',
  'maintainability',
  'docs',
  'environment',
] as const;

export type ReviewFindingCategory = (typeof REVIEW_FINDING_CATEGORIES)[number];

export function normalizeReviewFindingCategory(v: unknown): ReviewFindingCategory | undefined {
  if (typeof v !== 'string') return undefined;
  const c = v.trim().toLowerCase();
  return (REVIEW_FINDING_CATEGORIES as readonly string[]).includes(c)
    ? (c as ReviewFindingCategory)
    : undefined;
}

export interface ReviewThreadInput {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
  category?: ReviewFindingCategory;
  /** Another card the reviewer says owns the missing work. Unchecked. */
  deferred_to?: DeferredTo;
}

export interface DeferredTo {
  /** Card id. */
  card: string;
  /** Text of that card that covers the work, quoted. */
  criterion: string;
}

/** A named card keeps its claim even without a quote, so the check can say why it fails. */
function normalizeDeferredTo(v: unknown): DeferredTo | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const { card, criterion } = v as Record<string, unknown>;
  if (typeof card !== 'string' || !card.trim()) return undefined;
  return {
    card: card.trim().slice(0, 100),
    criterion: typeof criterion === 'string' ? criterion.trim().slice(0, 4_000) : '',
  };
}

export interface ReviewVerdictTask {
  verdict: ReviewVerdict;
  threads: ReviewThreadInput[];
  /**
   * Optional test-selection fields (`tests`, `jobs`, `selection`). Only
   * dynamic-selection projects read it; a malformed field never fails the
   * verdict, it forces a full test run.
   */
  selection: ReviewerSelection;
}

/** Upper bound on reviewer-added tests or jobs before the block reads as malformed. */
export const REVIEWER_SELECTION_MAX_ENTRIES = 200;

/**
 * Parse the optional selection fields of a verdict payload. Absent fields add
 * nothing; anything malformed is a forced full run, never a smaller one.
 */
export function parseReviewerSelectionFields(obj: Record<string, unknown>): ReviewerSelection {
  const malformed = (why: string): ReviewerSelection => ({
    kind: 'full',
    reason: `reviewer selection block is malformed: ${why}`,
  });
  if (obj.selection !== undefined && obj.selection !== null) {
    if (typeof obj.selection === 'string' && obj.selection.trim().toLowerCase() === 'full') {
      return { kind: 'full', reason: 'reviewer requested a full test run' };
    }
    return malformed('"selection" must be "full"');
  }
  const tests: Array<{ file: string; reason?: string }> = [];
  const jobs: Array<{ job: string; reason?: string }> = [];
  const readList = (
    key: 'tests' | 'jobs',
    field: 'file' | 'job',
    push: (value: string, reason: string | undefined) => void,
  ): string | null => {
    const raw = obj[key];
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw)) return `"${key}" must be an array`;
    if (raw.length > REVIEWER_SELECTION_MAX_ENTRIES) {
      return `"${key}" has more than ${REVIEWER_SELECTION_MAX_ENTRIES} entries`;
    }
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return `each "${key}" entry must be an object`;
      }
      const e = entry as Record<string, unknown>;
      const value = typeof e[field] === 'string' ? (e[field] as string).trim() : '';
      if (!value) return `each "${key}" entry needs a "${field}" string`;
      if (e.reason !== undefined && e.reason !== null && typeof e.reason !== 'string') {
        return `"${key}" reason must be a string`;
      }
      const reason = typeof e.reason === 'string' && e.reason.trim() ? e.reason.trim() : undefined;
      push(value, reason);
    }
    return null;
  };
  const testsError = readList('tests', 'file', (value, reason) => {
    const file = value.replace(/^(\.\/)+/, '');
    tests.push({ file, ...(reason ? { reason } : {}) });
  });
  if (testsError) return malformed(testsError);
  for (const t of tests) {
    if (t.file.startsWith('/') || t.file.split('/').includes('..')) {
      return malformed(`test path "${t.file}" must be repo-relative`);
    }
  }
  const jobsError = readList('jobs', 'job', (job, reason) => {
    jobs.push({ job, ...(reason ? { reason } : {}) });
  });
  if (jobsError) return malformed(jobsError);
  if (tests.length === 0 && jobs.length === 0) return { kind: 'none' };
  return { kind: 'additions', tests, jobs };
}

export type ReviewVerdictMalformedReason =
  | 'invalid-json'
  | 'not-object'
  | 'missing-verdict'
  | 'invalid-verdict'
  | 'missing-threads'
  | 'threads-not-array'
  | 'empty-thread-list-with-changes-requested-noop';

export interface ReviewVerdictDetectionResult {
  /** True iff a `<agenthub:review-verdict>` block (well-formed or not) was found. */
  present: boolean;
  /** Parsed task, or null when the block is malformed / absent. */
  task: ReviewVerdictTask | null;
  /** Why the parse failed, or null on success / absent. */
  reason: ReviewVerdictMalformedReason | null;
  /** Raw body between the tags, for error reporting. Null when absent. */
  rawBody: string | null;
}

/**
 * Extract a `<agenthub:review-verdict>...</agenthub:review-verdict>` block
 * from `text`. Returns `present: false` when no block is found.
 *
 * Tolerates fenced wrappers (```json ... ```), prose before/after the
 * JSON payload, and raw newlines inside string values — same surface as
 * the close-card / preview parsers.
 *
 * Only the FIRST block in `text` is considered. A reviewer that emits two
 * tails in one turn is a contract violation; the orchestrator gates on
 * the first one and ignores the rest.
 */
export function detectReviewVerdictBlock(text: string): ReviewVerdictDetectionResult {
  if (typeof text !== 'string') {
    return { present: false, task: null, reason: null, rawBody: null };
  }
  const match = text.match(/<agenthub:review-verdict>\s*([\s\S]*?)\s*<\/agenthub:review-verdict>/);
  if (match) {
    return parseReviewVerdictPayload(match[1] ?? '', { present: true });
  }

  const bare = findBareReviewVerdictTail(text);
  if (bare) {
    return parseReviewVerdictPayload(bare.rawBody, { present: true });
  }

  return { present: false, task: null, reason: null, rawBody: null };
}

function parseReviewVerdictPayload(
  rawBody: string,
  opts: { present: boolean },
): ReviewVerdictDetectionResult {
  const normalized = extractJsonFromTagBody(rawBody);
  let parsed: unknown;
  try {
    parsed = normalized === null ? JSON.parse(rawBody) : JSON.parse(normalized);
  } catch {
    return { present: opts.present, task: null, reason: 'invalid-json', rawBody };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { present: opts.present, task: null, reason: 'not-object', rawBody };
  }
  const obj = parsed as Record<string, unknown>;

  const rawVerdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toLowerCase() : '';
  if (!rawVerdict) {
    return { present: opts.present, task: null, reason: 'missing-verdict', rawBody };
  }
  let verdict: ReviewVerdict | null = null;
  if (rawVerdict === 'approved' || rawVerdict === 'approve') verdict = 'approved';
  else if (
    rawVerdict === 'changes_requested' ||
    rawVerdict === 'changes-requested' ||
    rawVerdict === 'request_changes' ||
    rawVerdict === 'request-changes' ||
    rawVerdict === 'rejected'
  )
    verdict = 'changes_requested';
  if (!verdict) {
    return { present: opts.present, task: null, reason: 'invalid-verdict', rawBody };
  }

  // `threads` is optional; default to []. Allowing absent means "approved
  // with nothing to flag" works as `{ "verdict": "approved" }`.
  let threads: ReviewThreadInput[] = [];
  if (obj.threads !== undefined && obj.threads !== null) {
    if (!Array.isArray(obj.threads)) {
      return { present: opts.present, task: null, reason: 'threads-not-array', rawBody };
    }
    threads = sanitiseThreadInputs(obj.threads as unknown[]);
  }

  return {
    present: opts.present,
    task: { verdict, threads, selection: parseReviewerSelectionFields(obj) },
    reason: null,
    rawBody,
  };
}

/**
 * Fallback when the reviewer omits `<agenthub:review-verdict>` tags but
 * still ends the turn with a trailing JSON object `{ "verdict": ... }`.
 * Common when models follow the prose + fenced-json pattern from the skill
 * prompt without wrapping the fence in the action block.
 */
function findBareReviewVerdictTail(text: string): { rawBody: string; startIndex: number } | null {
  const trimmed = text.trimEnd();

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  if (fenceMatch && fenceMatch.index != null) {
    const inner = fenceMatch[1] ?? '';
    const normalized = extractJsonFromTagBody(inner);
    if (normalized && hasVerdictField(normalized)) {
      return { rawBody: inner, startIndex: fenceMatch.index };
    }
  }

  for (
    let brace = trimmed.lastIndexOf('{');
    brace >= 0;
    brace = trimmed.lastIndexOf('{', brace - 1)
  ) {
    const tailSlice = trimmed.slice(brace);
    const balanced = sliceFirstBalancedJson(tailSlice);
    if (!balanced) continue;
    const endPos = brace + balanced.length;
    if (trimmed.slice(endPos).trim() !== '') continue;
    const normalized = normalizeControlCharsInsideStrings(balanced);
    if (!hasVerdictField(normalized)) continue;
    return { rawBody: balanced, startIndex: brace };
  }

  return null;
}

function hasVerdictField(jsonStr: string): boolean {
  try {
    const parsed = JSON.parse(jsonStr) as unknown;
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).verdict === 'string'
    );
  } catch {
    return false;
  }
}

export function describeReviewVerdictReason(reason: ReviewVerdictMalformedReason): string {
  switch (reason) {
    case 'invalid-json':
      return 'Review-verdict block contains invalid JSON';
    case 'not-object':
      return 'Review-verdict block payload is not a JSON object';
    case 'missing-verdict':
      return 'Review-verdict block is missing the "verdict" field';
    case 'invalid-verdict':
      return 'Review-verdict block has an invalid "verdict" value';
    case 'missing-threads':
      return 'Review-verdict block is missing the "threads" field';
    case 'threads-not-array':
      return 'Review-verdict block "threads" is not an array';
    case 'empty-thread-list-with-changes-requested-noop':
      return 'Review-verdict block has changes_requested but no anchored findings';
    default:
      return 'Review-verdict block could not be parsed';
  }
}

/**
 * Drop blank-path / blank-body entries, coerce line numbers, truncate
 * over-long bodies, cap the total at {@link REVIEWER_THREAD_HARD_CAP_DEFAULT}.
 * Mirrors `reviewer-dispatch.sanitiseThreads` but lives here so the
 * parser is the single sanitisation surface for the reviewer's tail
 * block.
 *
 * Exported for tests; the production path threads through
 * {@link detectReviewVerdictBlock}.
 */
export function sanitiseThreadInputs(rawThreads: unknown[]): ReviewThreadInput[] {
  const out: ReviewThreadInput[] = [];
  for (const raw of rawThreads.slice(0, REVIEWER_THREAD_HARD_CAP_DEFAULT)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const t = raw as Record<string, unknown>;
    const filePath = typeof t.file_path === 'string' ? t.file_path.trim() : '';
    if (!filePath) continue;
    const bodyRaw = typeof t.body === 'string' ? t.body : '';
    if (!bodyRaw.trim()) continue;
    const category = normalizeReviewFindingCategory(t.category);
    const deferredTo = normalizeDeferredTo(t.deferred_to);
    out.push({
      file_path: filePath,
      line_start: coerceLine(t.line_start),
      line_end: coerceLine(t.line_end),
      body: truncateBody(bodyRaw),
      ...(category ? { category } : {}),
      ...(deferredTo ? { deferred_to: deferredTo } : {}),
    });
  }
  return out;
}

function coerceLine(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

function truncateBody(body: string): string {
  if (body.length <= REVIEWER_THREAD_BODY_LIMIT_DEFAULT) return body;
  const head = body.slice(0, REVIEWER_THREAD_BODY_LIMIT_DEFAULT);
  const removed = body.length - REVIEWER_THREAD_BODY_LIMIT_DEFAULT;
  return `${head}\n\n[…${removed} chars truncated]`;
}

/**
 * Phrases that mean the reviewer could not read the corpus / omitted files,
 * not that the change is missing an implementation. A `changes_requested`
 * verdict that only contains these loops Finalize forever: the diff never
 * shrinks, sandbox `cat` keeps failing, and no fixer can "address" a
 * missing file the model was told not to fetch.
 */
const REVIEW_ENVIRONMENT_NEEDLES = [
  'bwrap',
  'could not create a namespace',
  'sandbox could not',
  'host terminal returned no',
  'review incomplete',
  'cannot certify this as mergeable',
  'cannot establish whether the branch is mergeable',
  'could not inspect the',
  'omitted files',
  'omitted file patch',
  'omitted patches',
  'file read tool',
  'tool-read failure',
  'tool read failed',
  'review-environment',
  'inaccessible files',
  'local reads failed',
  'no file contents',
  'approval pending completion of the review',
  'no code defect is asserted',
  'no concrete code defect',
  'no scored code findings',
  'acceptance criteria remain unverified',
  'could not read omitted',
  'access failure',
  'read-only file channel',
  'shell failed before reading',
  'shell failed before executing',
  'sandbox could not start',
  'verification limitation',
  'verification limits',
  'cannot establish that this change is mergeable',
  'no confirmed defect',
  'no alternate file reader',
  'does not request speculative',
  'withholds approval pending',
] as const;

export function isReviewEnvironmentFinding(body: string): boolean {
  // A scored finding is implementer work even if the prose also mentions
  // omitted files or a sandbox miss.
  if (/\*\*\[\d+\s*\/\s*10\]\*\*/.test(body)) return false;
  const text = body.toLowerCase();
  return REVIEW_ENVIRONMENT_NEEDLES.some((needle) => text.includes(needle));
}

export function allFindingsAreReviewEnvironmentOnly(
  threads: ReadonlyArray<{ body: string }>,
): boolean {
  return threads.length > 0 && threads.every((t) => isReviewEnvironmentFinding(t.body));
}

/**
 * Access-failure-only `changes_requested` is not implementer work. Dispatching
 * a fixer loops forever: the diff does not shrink, sandbox reads keep failing,
 * and no patch can "address" a missing namespace. Coerce to `approved` so CI
 * can run; mixed real defects still block.
 */
export function coerceEnvironmentOnlyReviewVerdict(
  verdict: ReviewVerdict,
  threads: ReadonlyArray<{ body: string }>,
): ReviewVerdict {
  if (verdict === 'changes_requested' && allFindingsAreReviewEnvironmentOnly(threads)) {
    return 'approved';
  }
  return verdict;
}

/**
 * Strip the trailing `<agenthub:review-verdict>` block (and any
 * surrounding whitespace) from `text`. Used when persisting the
 * reviewer's prose into the session — the structured block is
 * machine-only and would clutter the side-panel chat view if surfaced
 * verbatim.
 *
 * Idempotent: a text with no block returns unchanged. Strips only the
 * FIRST block to match `detectReviewVerdictBlock`'s semantics; if a
 * reviewer emits two we keep that as evidence of the contract violation
 * in the persisted chat message.
 */
export function stripReviewVerdictBlock(text: string): string {
  if (typeof text !== 'string') return text;
  const tagStripped = text.replace(
    /\s*<agenthub:review-verdict>\s*[\s\S]*?\s*<\/agenthub:review-verdict>\s*$/,
    '',
  );
  if (tagStripped !== text) return tagStripped.trim();

  const bare = findBareReviewVerdictTail(text);
  if (bare && bare.startIndex >= 0) {
    return text.trimEnd().slice(0, bare.startIndex).trimEnd();
  }
  return text;
}
