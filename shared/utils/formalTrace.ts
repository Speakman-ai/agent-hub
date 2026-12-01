/**
 * Wire shape of `formal_trace` on the Finalize step output response, built by
 * server/formal/finalize-trace.ts from the `::formal-verify-report::` line a
 * formal-verify step prints. Shared by the web log viewer and the mobile
 * checks card so both render the same words.
 */

/**
 * - `violation`: a config that must pass produced a counterexample.
 * - `mutation-passed`: an expect-fail config found no violation, so the
 *   mutation no longer catches anything. There is no trace.
 * - `error`: TLC could not check the config (parse error, crash).
 * - `unexpected`: an expect-fail config failed some other way (wrong rule,
 *   false ASSUME).
 */
export type FormalFailureState = 'violation' | 'mutation-passed' | 'error' | 'unexpected';

export interface FormalTraceChange {
  name: string;
  /** Absent at step 1 and for a variable new at this step. */
  before?: string;
  after: string;
}

export interface FormalTraceStepView {
  step: number;
  action: string;
  changes: FormalTraceChange[];
}

export interface FormalTraceFailure {
  model: string;
  config: string;
  spec: string;
  state: FormalFailureState;
  /** TLC outcome kind: invariant, deadlock, temporal-property, pass, error, ... */
  kind: string;
  /** Rule name, when TLC or the config names one. */
  rule: string | null;
  /** The rule (or what went wrong) in plain words. */
  ruleText: string;
  /** The runner's verdict line. */
  message: string;
  steps: FormalTraceStepView[];
  /** How an infinite counterexample continues, in words. */
  ending: string | null;
  /** TLC error details and trace lines the parser did not recognise. */
  notes: string[];
}

export interface FormalTraceView {
  schema: number;
  failures: FormalTraceFailure[];
  /** Model directory problems (no .cfg, a config without its spec). */
  problems: string[];
}

export const FORMAL_STATE_HEADLINE: Record<FormalFailureState, string> = {
  violation: 'Rule broken',
  'mutation-passed': 'Mutation check passed unexpectedly',
  error: 'TLC could not check this model',
  unexpected: 'Mutation check failed unexpectedly',
};

/** Values longer than this collapse behind a "show more" toggle. */
export const FORMAL_VALUE_COLLAPSE_CHARS = 120;

export interface CollapsedValue {
  text: string;
  collapsed: boolean;
}

/** First line (or first `max` chars) of a long TLA+ value, and whether it was cut. */
export function collapseFormalValue(
  value: string,
  max: number = FORMAL_VALUE_COLLAPSE_CHARS,
): CollapsedValue {
  const firstLine = value.split('\n')[0];
  const cut = firstLine.length > max ? firstLine.slice(0, max) : firstLine;
  if (cut === value) return { text: value, collapsed: false };
  return { text: `${cut.trimEnd()} …`, collapsed: true };
}

/** `count: 0 -> 1`, or `count = 0` when there is no previous value. */
export function formatFormalChange(change: FormalTraceChange): string {
  return change.before === undefined
    ? `${change.name} = ${change.after}`
    : `${change.name}: ${change.before} -> ${change.after}`;
}

export function isFormalTraceView(value: unknown): value is FormalTraceView {
  return (
    !!value &&
    typeof value === 'object' &&
    Array.isArray((value as FormalTraceView).failures) &&
    Array.isArray((value as FormalTraceView).problems)
  );
}
