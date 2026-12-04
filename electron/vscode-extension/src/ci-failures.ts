/**
 * Failed checks from the session's latest Finalize run, as the Problems
 * panel and the checks view show them: where each failure goes (0-based
 * range in a worktree file), what it is labelled with, the failed jobs it
 * belongs to, and the text Send failure to chat puts in the composer. No
 * vscode import, so it runs in plain tests.
 */
import type { ShipFailure, ShipJob, ShipState } from '../../code-mode-editor-protocol.js';
import { shiftSpanByEdits } from './review-model.js';

/** Characters of a failure message a diagnostic shows; Send failure to chat carries the rest. */
export const DIAGNOSTIC_MESSAGE_MAX = 600;
/** Characters of failure text one Send to chat puts in the composer. */
export const CHAT_TEXT_MAX = 12 * 1024;
/** A whole line: the editor clamps the end to the line's length. */
export const LINE_END = 1_000_000;

/** Source label for a failure outside any job (rebase, push). */
export const RUN_SOURCE = 'Finalize';

export interface DiagnosticSpec {
  /** Worktree-relative path with `/` separators. */
  path: string;
  /** 0-based. */
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  message: string;
  source: string;
  code: string | undefined;
  /** Index into the state's failures, for the quick fix. */
  index: number;
}

/** `name (shard)`, or the name alone for a job without a matrix. */
export function jobLabel(job: string | null, shard: string | null): string {
  if (!job) return RUN_SOURCE;
  return shard ? `${job} (${shard})` : job;
}

export function jobKey(job: string | null, shard: string | null): string {
  return `${job ?? ''}\u0000${shard ?? ''}`;
}

/** The rule id, TypeScript code or test name a failure names, if any. */
export function failureCode(failure: ShipFailure): string | undefined {
  if (failure.kind === 'test') return failure.test || undefined;
  if (failure.kind === 'typecheck') {
    return /^(TS\d+):/.exec(failure.message)?.[1];
  }
  if (failure.kind === 'lint') {
    // ESLint rows are stored as `message (rule-id)`.
    return /\(([@A-Za-z0-9_./-]+)\)\s*$/.exec(failure.message)?.[1];
  }
  return undefined;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function diagnosticMessage(failure: ShipFailure): string {
  const head = failure.kind === 'test' && failure.test ? `${failure.test}: ` : '';
  return clip(`${head}${failure.message}`.trim(), DIAGNOSTIC_MESSAGE_MAX);
}

/** Where a located failure goes in the editor; null when it has no file. */
export function diagnosticSpec(failure: ShipFailure, index: number): DiagnosticSpec | null {
  const loc = failure.location;
  if (!loc) return null;
  const line = loc.line ? loc.line - 1 : 0;
  const column = loc.line && loc.column ? loc.column - 1 : null;
  return {
    path: loc.path,
    startLine: line,
    // With a column, a zero-width range: the editor widens it to the word there.
    startCharacter: column ?? 0,
    endLine: line,
    endCharacter: column ?? LINE_END,
    message: diagnosticMessage(failure),
    source: jobLabel(failure.job, failure.shard),
    code: failureCode(failure),
    index,
  };
}

/** One text change, positions as in the document before it (0-based). */
export interface TextEdit {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  text: string;
}

/**
 * Whether an edit changes the text a diagnostic's range covers or anything
 * before it on its first line, so its columns no longer name the same text.
 * Whole lines added or removed above, and text after the range on its last
 * line, leave the columns valid.
 */
export function editTouchesRange(
  edit: TextEdit,
  range: { startLine: number; startCharacter: number; endLine: number; endCharacter: number },
): boolean {
  if (edit.endLine < range.startLine || edit.startLine > range.endLine) return false;
  const linesAbove =
    edit.endLine === range.startLine &&
    edit.endCharacter === 0 &&
    (edit.text === '' || edit.text.endsWith('\n'));
  if (linesAbove) return false;
  if (edit.startLine === range.endLine && edit.startCharacter > range.endCharacter) return false;
  return true;
}

export interface RangeSpec {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

/**
 * Where a range is after one change event (its edits all relative to the
 * document before it). Lines follow edits above; the columns are kept only
 * when no edit touches the range or the text before it on its first line,
 * otherwise the range widens to its whole lines.
 */
export function placeAfterEdits<T extends RangeSpec>(range: T, batch: readonly TextEdit[]): T {
  const span = shiftSpanByEdits({ start: range.startLine, end: range.endLine }, batch);
  const keep = !batch.some((e) => editTouchesRange(e, range));
  return {
    ...range,
    startLine: span.start,
    startCharacter: keep ? range.startCharacter : 0,
    endLine: span.end,
    endCharacter: keep ? range.endCharacter : LINE_END,
  };
}

/** A range as reported by the run, carried through every change event since, in order. */
export function placeThroughLog<T extends RangeSpec>(range: T, log: readonly TextEdit[][]): T {
  return log.reduce((r, batch) => placeAfterEdits(r, batch), range);
}

/** Diagnostic specs grouped by file, in failure order. */
export function diagnosticsByFile(failures: readonly ShipFailure[]): Map<string, DiagnosticSpec[]> {
  const out = new Map<string, DiagnosticSpec[]>();
  failures.forEach((failure, index) => {
    const spec = diagnosticSpec(failure, index);
    if (!spec) return;
    const list = out.get(spec.path);
    if (list) list.push(spec);
    else out.set(spec.path, [spec]);
  });
  return out;
}

/** What a file's diagnostics are, for telling which files changed between two states. */
export function fileSignature(specs: readonly DiagnosticSpec[]): string {
  return JSON.stringify(specs.map(({ index: _index, ...rest }) => rest));
}

/**
 * The failures to show: none when the run passed or there is no run. The
 * Hub reports failures for the latest run only, so a run in progress shows
 * what its finished jobs found so far.
 */
export function shownFailures(state: ShipState | null): ShipFailure[] {
  if (!state?.run || state.run.outcome === 'passed') return [];
  return state.failures;
}

export interface FailedJob {
  key: string;
  /** Null for failures outside any job. */
  name: string | null;
  shard: string | null;
  label: string;
  /** The Finalize step whose log explains the job; null when there is none. */
  logStepIndex: number | null;
  /** Some lint or typecheck failures were left out by the Hub. */
  capped: boolean;
  /** Indexes into the state's failures. */
  failures: number[];
}

/**
 * Failed jobs in the order the run lists them, each with its failures. A
 * failure whose job is not in the job list still gets a row, and failures
 * outside any job are grouped under the run.
 */
export function failedJobs(state: ShipState | null): FailedJob[] {
  const failures = shownFailures(state);
  if (!state || !state.run) return [];
  const byKey = new Map<string, FailedJob>();
  const jobFor = (name: string | null, shard: string | null, info?: ShipJob): FailedJob => {
    const key = jobKey(name, shard);
    let job = byKey.get(key);
    if (!job) {
      job = {
        key,
        name,
        shard,
        label: jobLabel(name, shard),
        logStepIndex: info?.logStepIndex ?? null,
        capped: !!info?.failuresCapped,
        failures: [],
      };
      byKey.set(key, job);
    }
    return job;
  };
  if (state.run.outcome !== 'passed') {
    for (const j of state.jobs) {
      if (j.status === 'failed') jobFor(j.name, j.shard || null, j);
    }
  }
  const infoFor = (name: string | null, shard: string | null) =>
    state.jobs.find((j) => j.name === name && (j.shard || null) === (shard || null));
  failures.forEach((f, index) => {
    jobFor(f.job, f.shard || null, infoFor(f.job, f.shard)).failures.push(index);
  });
  return [...byKey.values()];
}

/** `path:line:column`, or as much of it as the failure has. */
export function locationText(failure: ShipFailure): string | null {
  const loc = failure.location;
  if (!loc) return null;
  if (!loc.line) return loc.path;
  return loc.column ? `${loc.path}:${loc.line}:${loc.column}` : `${loc.path}:${loc.line}`;
}

function failureBlock(failure: ShipFailure): string {
  const lines = [`- ${failure.kind}${failure.test ? ` \`${failure.test}\`` : ''}`];
  const at = locationText(failure);
  if (at) lines[0] += ` at ${at}`;
  lines.push(
    ...failure.message
      .trim()
      .split('\n')
      .map((l) => `  ${l}`),
  );
  return lines.join('\n');
}

/** The composer text for one failure. */
export function failurePrompt(failure: ShipFailure): string {
  const job = jobLabel(failure.job, failure.shard);
  return clip(
    `The Finalize check ${job} failed:\n\n${failureBlock(failure)}\n\nFix this failure.`,
    CHAT_TEXT_MAX,
  );
}

/** The composer text for every failure of a job, capped in size. */
export function jobPrompt(job: FailedJob, failures: readonly ShipFailure[]): string {
  const head = `The Finalize check ${job.label} failed`;
  if (!job.failures.length) return `${head}. Read its log and fix it.`;
  const blocks: string[] = [];
  let used = head.length + 64;
  let left = job.failures.length;
  for (const i of job.failures) {
    const block = failureBlock(failures[i]);
    if (used + block.length + 2 > CHAT_TEXT_MAX) break;
    blocks.push(block);
    used += block.length + 2;
    left--;
  }
  const count = job.failures.length;
  const lines = [`${head} with ${count} ${count === 1 ? 'failure' : 'failures'}:`, '', ...blocks];
  if (left > 0) lines.push('', `(${left} more not included here.)`);
  if (job.capped)
    lines.push('', 'The Hub stored only some of this job’s errors; its log has the rest.');
  lines.push('', count === 1 ? 'Fix this failure.' : 'Fix these failures.');
  return lines.join('\n');
}
