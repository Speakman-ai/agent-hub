/**
 * Finds the `::formal-verify-report::` line a formal-verify step prints
 * (`verify:formal --report`, or the bundled skill's `verify-formal.mjs
 * --report`) in a Finalize step log and turns it into the view the web and
 * mobile Finalize panels render: each failed run's rule in plain words and its
 * counterexample as numbered steps with only the variables that changed.
 *
 * Detection reads the marker, never the job or step name, so it works for any
 * project that adds the job. Pure: no I/O.
 */

import { z } from 'zod';

import type {
  FormalFailureState,
  FormalTraceFailure,
  FormalTraceStepView,
  FormalTraceView,
} from '../../shared/utils/formalTrace.js';
import { FORMAL_REPORT_MARKER } from './report.js';

const TraceVariableSchema = z.object({ name: z.string(), value: z.string() });

const TraceStepSchema = z.object({
  step: z.number().int(),
  action: z.string(),
  location: z.string().optional(),
  variables: z.array(TraceVariableSchema),
});

const TraceEndingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('loop'), backToStep: z.number().int(), action: z.string() }),
  z.object({ kind: z.literal('stuttering'), step: z.number().int() }),
]);

const RunRecordSchema = z.object({
  model: z.string(),
  config: z.string(),
  spec: z.string(),
  expectFail: z.boolean(),
  expectedViolation: z.string().optional(),
  ok: z.boolean(),
  message: z.string(),
  descriptions: z.record(z.string(), z.string()).optional(),
  result: z.object({
    kind: z.string(),
    violated: z.string().optional(),
    summary: z.string(),
    trace: z.array(TraceStepSchema),
    ending: TraceEndingSchema.optional(),
    unparsedTrace: z.array(z.string()).default([]),
    errors: z.array(z.string()).default([]),
  }),
});

const ReportSchema = z.object({
  schema: z.literal(1),
  ok: z.boolean(),
  problems: z.array(z.string()).default([]),
  runs: z.array(RunRecordSchema),
});

type RunRecord = z.infer<typeof RunRecordSchema>;

/** Text of a step log line, whatever shape the log store returned it in. */
function lineText(line: unknown): string {
  if (typeof line === 'string') return line;
  if (line && typeof line === 'object' && typeof (line as { text?: unknown }).text === 'string') {
    return (line as { text: string }).text;
  }
  return '';
}

/** The JSON after the last report marker in the log, or null when there is none. */
export function findFormalReport(lines: readonly unknown[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lineText(lines[i]);
    const at = text.indexOf(FORMAL_REPORT_MARKER);
    if (at !== -1) return text.slice(at + FORMAL_REPORT_MARKER.length).trim();
  }
  return null;
}

/** Steps with only the variables whose value changed from the previous step. */
export function traceChanges(trace: RunRecord['result']['trace']): FormalTraceStepView[] {
  let prev = new Map<string, string>();
  return trace.map((step) => {
    const changes = step.variables
      .filter((v) => prev.get(v.name) !== v.value)
      .map((v) =>
        step.step === 1 || !prev.has(v.name)
          ? { name: v.name, after: v.value }
          : { name: v.name, before: prev.get(v.name)!, after: v.value },
      );
    prev = new Map(step.variables.map((v) => [v.name, v.value]));
    return { step: step.step, action: step.action, changes };
  });
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const capped = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}

function failureState(run: RunRecord): FormalFailureState {
  const { kind } = run.result;
  if (kind === 'error') return 'error';
  if (run.expectFail) return kind === 'pass' ? 'mutation-passed' : 'unexpected';
  return 'violation';
}

/** The rule in plain words: the spec's own sentence when it has one. */
function ruleText(run: RunRecord, state: FormalFailureState, rule: string | null): string {
  const described = rule ? run.descriptions?.[rule] : undefined;
  const { kind, summary } = run.result;
  if (state === 'mutation-passed') {
    const intro =
      'This config breaks the model on purpose, and TLC found no violation, so the check no longer catches the bug it was written for.';
    return described
      ? `${intro} It should break: ${sentence(described)}`
      : rule
        ? `${intro} It should break ${rule}.`
        : intro;
  }
  if (state === 'error') return sentence(summary);
  if (state === 'unexpected') return sentence(run.message);
  if (described) return sentence(described);
  switch (kind) {
    case 'deadlock':
      return 'The system must never get stuck, and TLC reached a state where no action can happen.';
    case 'temporal-property':
      return 'Something that must eventually happen never does on the behavior below.';
    case 'action-property':
      return rule
        ? `${rule} must hold on every step, and the last step below breaks it.`
        : sentence(summary);
    case 'assumption':
      return 'An ASSUME in the spec is false for this config.';
    default:
      return rule
        ? `${rule} must always hold, and the last state below breaks it.`
        : sentence(summary);
  }
}

function endingText(ending: RunRecord['result']['ending']): string | null {
  if (!ending) return null;
  return ending.kind === 'loop'
    ? `Loops back to step ${ending.backToStep} (${ending.action}) forever.`
    : `Stutters forever at step ${ending.step}: no further action is taken.`;
}

export function toFailureView(run: RunRecord): FormalTraceFailure {
  const state = failureState(run);
  const rule =
    state === 'mutation-passed' ? (run.expectedViolation ?? null) : (run.result.violated ?? null);
  return {
    model: run.model,
    config: run.config,
    spec: run.spec,
    state,
    kind: run.result.kind,
    rule,
    ruleText: ruleText(run, state, rule),
    message: run.message,
    steps: state === 'mutation-passed' ? [] : traceChanges(run.result.trace),
    ending: endingText(run.result.ending),
    notes: [...run.result.unparsedTrace, ...run.result.errors],
  };
}

/**
 * The formal trace view for a step log, or null when the log has no report
 * line (any other kind of step) or the line is not a report this version
 * reads. A null leaves the raw log as the only view, as before.
 */
export function buildFormalTraceView(lines: readonly unknown[]): FormalTraceView | null {
  const raw = findFormalReport(lines);
  if (raw === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = ReportSchema.safeParse(data);
  if (!parsed.success) return null;
  return {
    schema: parsed.data.schema,
    failures: parsed.data.runs.filter((r) => !r.ok).map(toFailureView),
    problems: parsed.data.problems,
  };
}
