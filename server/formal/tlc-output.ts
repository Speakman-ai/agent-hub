/**
 * Parser for TLC output produced with the `-tool` flag.
 *
 * In tool mode TLC wraps every message in
 *   @!@!@STARTMSG <code>:<severity> @!@!@ ... @!@!@ENDMSG <code> @!@!@
 * markers, which is what the TLA+ Toolbox parses. Reading the codes is far
 * more stable than matching English sentences, which change between releases.
 * Codes come from tlc2.output.EC in the tlaplus repo; the recorded fixtures in
 * ./fixtures were produced by the pinned tla2tools.jar.
 *
 * Pure: no I/O. The runner feeds it stdout and the process exit code.
 */

export const TLC_MESSAGE = {
  INVARIANT_VIOLATED_INITIAL: 2107,
  ASSUMPTION_FALSE: 2104,
  ACTION_PROPERTY_VIOLATED: 2112,
  INVARIANT_VIOLATED: 2110,
  DEADLOCK: 2114,
  TEMPORAL_PROPERTY_VIOLATED: 2116,
  BACK_TO_STATE: 2122,
  STUTTERING: 2218,
  SUCCESS: 2193,
  BEHAVIOR_HEADER: 2121,
  COUNTEREXAMPLE_HEADER: 2264,
  STATE: 2217,
  PARSE_FAILED: 3002,
} as const;

/** TLC process exit codes (tlc2.output.EC.ExitStatus). */
export const TLC_EXIT = {
  SUCCESS: 0,
  VIOLATION_ASSUMPTION: 10,
  VIOLATION_DEADLOCK: 11,
  VIOLATION_SAFETY: 12,
  VIOLATION_LIVENESS: 13,
  VIOLATION_ASSERT: 14,
  ERROR_SPEC_PARSE: 150,
  ERROR_CONFIG_PARSE: 151,
  ERROR_STATESPACE_TOO_LARGE: 152,
  ERROR_SYSTEM: 153,
} as const;

/** Messages that report a property of the spec failing, by outcome kind. */
const VIOLATION_KINDS = new Map<number, Exclude<TlcOutcomeKind, 'pass' | 'error'>>([
  [TLC_MESSAGE.INVARIANT_VIOLATED, 'invariant'],
  [TLC_MESSAGE.INVARIANT_VIOLATED_INITIAL, 'invariant'],
  [TLC_MESSAGE.ACTION_PROPERTY_VIOLATED, 'action-property'],
  [TLC_MESSAGE.DEADLOCK, 'deadlock'],
  [TLC_MESSAGE.TEMPORAL_PROPERTY_VIOLATED, 'temporal-property'],
  [TLC_MESSAGE.ASSUMPTION_FALSE, 'assumption'],
]);

/** Error-severity messages that only introduce a counterexample. */
const TRACE_HEADERS = new Set<number>([
  TLC_MESSAGE.BEHAVIOR_HEADER,
  TLC_MESSAGE.COUNTEREXAMPLE_HEADER,
]);

/** tlc2.output.MP severities. */
const SEVERITY_ERROR = 1;
const SEVERITY_TLC_BUG = 2;
/** Every piece of a counterexample (states, loop-back, stuttering) uses it. */
const SEVERITY_STATE = 4;

export interface TlcMessage {
  code: number;
  severity: number;
  body: string;
}

export interface TraceVariable {
  name: string;
  value: string;
}

export interface TraceStep {
  /** 1-based position in the behavior, as TLC prints it. */
  step: number;
  /** Action name, e.g. `Increment`, or `Initial predicate` for step 1. */
  action: string;
  /** Source location TLC attached to the action, when present. */
  location?: string;
  variables: TraceVariable[];
}

/**
 * How an infinite (liveness) counterexample continues after its last printed
 * state: it either loops back to an earlier state or stutters forever.
 */
export type TraceEnding =
  | { kind: 'loop'; backToStep: number; action: string }
  | { kind: 'stuttering'; step: number };

export interface Counterexample {
  steps: TraceStep[];
  ending?: TraceEnding;
  /**
   * State-severity messages this parser does not recognise, kept verbatim so
   * a newer TLC message never silently disappears from the printed trace.
   */
  unparsed: string[];
}

/**
 * A violation is a real counterexample TLC found in the model. An error is
 * anything that stopped TLC from checking (parse failure, bad config, crash),
 * which proves nothing about the model either way.
 */
export type TlcOutcomeKind =
  | 'pass'
  | 'invariant'
  | 'action-property'
  | 'deadlock'
  | 'temporal-property'
  | 'assumption'
  | 'error';

export interface TlcResult {
  kind: TlcOutcomeKind;
  /** Invariant / property name TLC reported, when it names one. */
  violated?: string;
  /** Human-readable reason: TLC's own message for violations and errors. */
  summary: string;
  trace: TraceStep[];
  ending?: TraceEnding;
  unparsedTrace: string[];
  /**
   * For `error` results: what TLC printed about the failure (error messages
   * and untagged parser output). Empty for passes and violations.
   */
  errors: string[];
  exitCode: number | null;
}

export function isViolation(kind: TlcOutcomeKind): boolean {
  return kind !== 'pass' && kind !== 'error';
}

/**
 * Outcomes where TLC explored behaviors of the spec and found a bad one. A
 * false ASSUME is a violation, but TLC stops before computing any state, so
 * it says nothing about the spec's behavior. Mutation checks need this.
 */
export function hasCounterexample(kind: TlcOutcomeKind): boolean {
  return (
    kind === 'invariant' ||
    kind === 'action-property' ||
    kind === 'deadlock' ||
    kind === 'temporal-property'
  );
}

const MSG_RE = /@!@!@STARTMSG (\d+):(\d+) @!@!@\r?\n([\s\S]*?)@!@!@ENDMSG \1 @!@!@/g;

const MARKER_LINE_RE = /^@!@!@(?:STARTMSG \d+:\d+|ENDMSG \d+) @!@!@\r?$/gm;

/**
 * TLC nests messages: an evaluation failure (2113) wraps the reason (2179)
 * inside its own markers. Nested messages are returned after their parent,
 * and the parent's body keeps their text without the markers.
 */
export function parseTlcMessages(output: string): TlcMessage[] {
  const messages: TlcMessage[] = [];
  for (const m of output.matchAll(MSG_RE)) {
    const raw = m[3];
    messages.push({
      code: Number(m[1]),
      severity: Number(m[2]),
      body: raw
        .replace(MARKER_LINE_RE, '')
        .replace(/\n{2,}/g, '\n')
        .trimEnd(),
    });
    if (raw.includes('@!@!@STARTMSG')) messages.push(...parseTlcMessages(raw));
  }
  return messages;
}

/** Text TLC printed outside any message marker (SANY parse errors land here). */
export function untaggedOutput(output: string): string {
  return output
    .replace(MSG_RE, '')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .join('\n');
}

const STEP_HEADER_RE = /^(\d+): <(.+?)>\s*$/;
const ACTION_RE = /^(\S+) (line \d+, col \d+ to line \d+, col \d+ of module \S+)$/;

function splitAction(raw: string): { action: string; location?: string } {
  const m = ACTION_RE.exec(raw);
  return m ? { action: m[1], location: m[2] } : { action: raw };
}

function parseAssignment(text: string): TraceVariable {
  const idx = text.indexOf(' = ');
  if (idx === -1) return { name: text.trim(), value: '' };
  return { name: text.slice(0, idx).trim(), value: text.slice(idx + 3).trim() };
}

/**
 * Parse the body of a state message:
 *   2: <Increment line 8, col 14 to line 8, col 65 of module Counter>
 *   /\ phase = "busy"
 *   /\ count = 1
 * A single-variable spec prints `x = 1` without the conjunction bullet, and
 * large values (records, functions) continue over several indented lines.
 */
export function parseStateMessage(body: string): TraceStep | null {
  const lines = body.split(/\r?\n/);
  const header = STEP_HEADER_RE.exec(lines[0] ?? '');
  if (!header) return null;
  const { action, location } = splitAction(header[2]);
  return {
    step: Number(header[1]),
    action,
    location,
    variables: parseVariableBlock(lines.slice(1)),
  };
}

/** Parse `/\ name = value` lines (or one bare `name = value`) into variables. */
export function parseVariableBlock(lines: string[]): TraceVariable[] {
  const chunks: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    if (line.startsWith('/\\ ')) chunks.push(line.slice(3));
    else if (chunks.length === 0) chunks.push(line.trim());
    else chunks[chunks.length - 1] += `\n${line}`;
  }
  return chunks.map(parseAssignment);
}

/**
 * Some violation messages carry the offending state in their own body instead
 * of as separate trace messages, e.g. an invariant broken by an initial state:
 *   Invariant Small is violated by the initial state:
 *   /\ phase = "idle"
 *   /\ count = 5
 * Returns that state as step 1 so it prints like any other counterexample.
 */
export function embeddedInitialState(body: string): TraceStep | null {
  const lines = body.split(/\r?\n/);
  const variables = parseVariableBlock(lines.slice(1)).filter((v) => v.value !== '');
  if (variables.length === 0) return null;
  return { step: 1, action: 'Initial predicate', variables };
}

/**
 *   1: Back to state: <Next line 5, col 9 to line 5, col 18 of module Live>
 *   4: Stuttering
 */
export function parseTraceEnding(body: string): TraceEnding | null {
  const text = body.trim();
  const loop = /^(\d+): Back to state: <(.+?)>/.exec(text);
  if (loop)
    return { kind: 'loop', backToStep: Number(loop[1]), action: splitAction(loop[2]).action };
  const stutter = /^(\d+): Stuttering\b/.exec(text);
  if (stutter) return { kind: 'stuttering', step: Number(stutter[1]) };
  return null;
}

/** Collect the counterexample from every state-severity message, in order. */
export function parseCounterexample(messages: TlcMessage[]): Counterexample {
  const cx: Counterexample = { steps: [], unparsed: [] };
  for (const msg of messages) {
    if (msg.severity !== SEVERITY_STATE) continue;
    const step = parseStateMessage(msg.body);
    if (step) {
      cx.steps.push(step);
      continue;
    }
    const ending = parseTraceEnding(msg.body);
    if (ending) cx.ending = ending;
    else cx.unparsed.push(msg.body.trim());
  }
  return cx;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? '';
}

/**
 * Classify a TLC run. The rule is evidence-based, never inferred:
 *  - a violation needs TLC's own violation message, a non-zero exit, and no
 *    other error message (an evaluation failure such as 2111/2113 prints its
 *    own error next to a partial trace, and that proves nothing about the spec);
 *  - a pass needs TLC's success message, exit 0, and no error message;
 *  - everything else, including an exit code with no matching message, is an
 *    error. Errors never satisfy a check, expect-fail or otherwise.
 */
export function parseTlcOutput(output: string, exitCode: number | null): TlcResult {
  const messages = parseTlcMessages(output);
  const cx = parseCounterexample(messages);
  const byCode = (code: number) => messages.find((m) => m.code === code);
  const base = {
    trace: cx.steps,
    ...(cx.ending ? { ending: cx.ending } : {}),
    unparsedTrace: cx.unparsed,
    errors: [] as string[],
    exitCode,
  };

  const isError = (m: TlcMessage) =>
    m.severity === SEVERITY_ERROR || m.severity === SEVERITY_TLC_BUG;
  const violations = messages.filter((m) => VIOLATION_KINDS.has(m.code));
  const otherErrors = messages.filter(
    (m) => isError(m) && !VIOLATION_KINDS.has(m.code) && !TRACE_HEADERS.has(m.code),
  );
  const untagged = untaggedOutput(output)
    .split('\n')
    .filter((l) => !/^(Parsing file|Semantic processing of module)/.test(l))
    .join('\n');
  const error = (summary: string, extra: TlcMessage[] = otherErrors): TlcResult => {
    const details = extra.map((m) => m.body.trim()).filter((b) => b !== summary);
    return { ...base, kind: 'error', summary, errors: untagged ? [...details, untagged] : details };
  };

  if (otherErrors.length > 0) {
    // The first error's full body stays in the details when it says more
    // than its first line (for example the reason nested under 2113).
    return error(firstLine(otherErrors[0].body), [...otherErrors, ...violations]);
  }

  const found = violations[0];
  if (found) {
    if (exitCode === TLC_EXIT.SUCCESS || exitCode === null) {
      return error(`TLC reported "${firstLine(found.body)}" but exited with code ${exitCode}.`);
    }
    const kind = VIOLATION_KINDS.get(found.code)!;
    const violated =
      /Invariant (\S+) is violated/.exec(found.body)?.[1] ??
      /Action property (\S+) is violated/.exec(found.body)?.[1];
    const embedded = cx.steps.length === 0 ? embeddedInitialState(found.body) : null;
    return {
      ...base,
      ...(embedded ? { trace: [embedded] } : {}),
      kind,
      ...(violated ? { violated } : {}),
      summary: firstLine(found.body),
    };
  }

  const success = byCode(TLC_MESSAGE.SUCCESS);
  if (success && exitCode === TLC_EXIT.SUCCESS) {
    return { ...base, kind: 'pass', summary: firstLine(success.body) };
  }
  if (exitCode === TLC_EXIT.ERROR_SPEC_PARSE || exitCode === TLC_EXIT.ERROR_CONFIG_PARSE) {
    return error('TLC could not parse the spec or config.');
  }
  return error(
    success
      ? `TLC reported success but exited with code ${exitCode}.`
      : `TLC exited with code ${exitCode} without reporting a result.`,
  );
}

/**
 * Render a counterexample: one block per step with the action and only the
 * variables whose value changed from the previous step (all of them at step 1).
 */
export function formatTrace(
  trace: TraceStep[],
  ending?: TraceEnding,
  unparsed: string[] = [],
): string {
  const out: string[] = [];
  let prev = new Map<string, string>();
  for (const step of trace) {
    out.push(`  Step ${step.step}: ${step.action}`);
    const changed = step.variables.filter((v) => prev.get(v.name) !== v.value);
    if (changed.length === 0) out.push('    (no variables changed)');
    for (const v of changed) {
      const value = v.value.replace(/\n/g, '\n      ');
      out.push(
        step.step === 1 || !prev.has(v.name)
          ? `    ${v.name} = ${value}`
          : `    ${v.name}: ${prev.get(v.name)} -> ${value}`,
      );
    }
    prev = new Map(step.variables.map((v) => [v.name, v.value]));
  }
  if (ending?.kind === 'loop') {
    out.push(`  Loops back to step ${ending.backToStep} (${ending.action}) forever`);
  } else if (ending?.kind === 'stuttering') {
    out.push(`  Step ${ending.step}: stutters forever (no further action is taken)`);
  }
  for (const text of unparsed) out.push(text.replace(/^/gm, '  '));
  return out.join('\n');
}
