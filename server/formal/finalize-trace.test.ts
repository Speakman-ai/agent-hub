/**
 * Formal-verify step logs → the trace view Finalize renders. The
 * finalize-step-*.log fixtures are real `verify:formal --report` output: the
 * runner driven over the recorded TLC fixtures with a spec whose `Small`
 * invariant carries a `\* Small: ...` description.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { buildFormalTraceView, findFormalReport, traceChanges } from './finalize-trace.js';
import { formatReportLine, parseRuleDescription, ruleDescriptions } from './report.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
/** A stored step log: one `{ stream, text, created_at }` row per line. */
const stepLog = (name: string) =>
  readFileSync(join(FIXTURES, `finalize-step-${name}.log`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((text) => ({ stream: 'stdout', text, created_at: '2026-12-01T00:00:00.000Z' }));

describe('buildFormalTraceView', () => {
  it('renders an invariant violation with its rule in words and only the changed variables', () => {
    const view = buildFormalTraceView(stepLog('violation'));
    expect(view?.problems).toEqual([]);
    expect(view?.failures).toHaveLength(1);
    const [f] = view!.failures;
    expect(f).toMatchObject({
      model: 'counter',
      config: 'Counter.cfg',
      spec: 'Counter.tla',
      state: 'violation',
      kind: 'invariant',
      rule: 'Small',
      ruleText: 'The counter stays below 2, so at most one job is ever in flight.',
      ending: null,
    });
    expect(f.steps).toEqual([
      {
        step: 1,
        action: 'Initial predicate',
        changes: [
          { name: 'phase', after: '"idle"' },
          { name: 'count', after: '0' },
        ],
      },
      {
        step: 2,
        action: 'Increment',
        changes: [
          { name: 'phase', before: '"idle"', after: '"busy"' },
          { name: 'count', before: '0', after: '1' },
        ],
      },
      { step: 3, action: 'Increment', changes: [{ name: 'count', before: '1', after: '2' }] },
    ]);
  });

  it('names a deadlock in words even though TLC names no rule', () => {
    const [f] = buildFormalTraceView(stepLog('deadlock'))!.failures;
    expect(f).toMatchObject({ state: 'violation', kind: 'deadlock', rule: null });
    expect(f.ruleText).toMatch(/must never get stuck/);
    expect(f.steps.length).toBeGreaterThan(0);
  });

  it('says how an infinite counterexample continues', () => {
    const [f] = buildFormalTraceView(stepLog('temporal'))!.failures;
    expect(f.kind).toBe('temporal-property');
    expect(f.ending).toMatch(/^(Loops back to step \d+ \(\w+\) forever|Stutters forever)/);
  });

  it('reports an expect-fail config that passed as a mutation check with no trace', () => {
    const view = buildFormalTraceView(stepLog('mutation-passed'))!;
    expect(view.failures).toHaveLength(1);
    const [f] = view.failures;
    expect(f).toMatchObject({
      config: 'Counter.unbounded.expect-fail.cfg',
      state: 'mutation-passed',
      kind: 'pass',
      rule: 'Small',
      steps: [],
    });
    expect(f.ruleText).toContain('TLC found no violation');
    expect(f.ruleText).toContain('It should break: The counter stays below 2');
  });

  it('returns null for a step log with no report line', () => {
    expect(buildFormalTraceView(stepLog('no-trace'))).toBeNull();
    expect(buildFormalTraceView([])).toBeNull();
  });

  it('returns null for a cut-off or foreign report line, leaving the raw log', () => {
    expect(buildFormalTraceView(stepLog('malformed'))).toBeNull();
    expect(buildFormalTraceView(['::formal-verify-report::{"schema":2,"runs":[]}'])).toBeNull();
    expect(buildFormalTraceView(['::formal-verify-report::{"schema":1}'])).toBeNull();
  });

  it('finds the marker inside a prefixed line and takes the last one', () => {
    const first = formatReportLine({
      schema: 1,
      tlcVersion: '1.7.4',
      ok: true,
      problems: [],
      runs: [],
    });
    const last = formatReportLine({
      schema: 1,
      tlcVersion: '1.7.4',
      ok: false,
      problems: ['formal/x: no .cfg files, so nothing would be checked'],
      runs: [],
    });
    const view = buildFormalTraceView([first, `[formal-verify] ${last}`]);
    expect(view?.problems).toEqual(['formal/x: no .cfg files, so nothing would be checked']);
    expect(findFormalReport(['plain text'])).toBeNull();
  });

  it('reads TLC errors as their own state with the details as notes', () => {
    const line = formatReportLine({
      schema: 1,
      tlcVersion: '1.7.4',
      ok: false,
      problems: [],
      runs: [
        {
          model: 'm',
          config: 'M.cfg',
          spec: 'M.tla',
          expectFail: false,
          ok: false,
          message: 'TLC error: TLC could not parse the spec or config.',
          seconds: 1,
          result: {
            kind: 'error',
            summary: 'TLC could not parse the spec or config.',
            exitCode: 150,
            trace: [],
            unparsedTrace: [],
            errors: ['Lexical error at line 3'],
          },
        },
      ],
    });
    const [f] = buildFormalTraceView([line])!.failures;
    expect(f).toMatchObject({
      state: 'error',
      ruleText: 'TLC could not parse the spec or config.',
    });
    expect(f.notes).toEqual(['Lexical error at line 3']);
  });
});

describe('traceChanges', () => {
  it('marks a variable that first appears mid-trace as new, and an unchanged step as empty', () => {
    expect(
      traceChanges([
        { step: 1, action: 'Init', variables: [{ name: 'a', value: '1' }] },
        { step: 2, action: 'Noop', variables: [{ name: 'a', value: '1' }] },
        {
          step: 3,
          action: 'Grow',
          variables: [
            { name: 'a', value: '1' },
            { name: 'b', value: '2' },
          ],
        },
      ]),
    ).toEqual([
      { step: 1, action: 'Init', changes: [{ name: 'a', after: '1' }] },
      { step: 2, action: 'Noop', changes: [] },
      { step: 3, action: 'Grow', changes: [{ name: 'b', after: '2' }] },
    ]);
  });
});

describe('rule descriptions', () => {
  const spec = [
    '\\* Small: the counter stays below 2,',
    '\\* so at most one job is in flight.',
    'Small == count < 2',
    '',
    '\\* Note: TypeOK has no sentence.',
    '\\* Live: every job eventually finishes.',
    '\\*',
    '\\* Longer rationale that is not part of the sentence.',
    'Live == <>done',
  ].join('\n');

  it('joins continuation lines and stops at a blank comment line', () => {
    expect(parseRuleDescription(spec, 'Small')).toBe(
      'the counter stays below 2, so at most one job is in flight.',
    );
    expect(parseRuleDescription(spec, 'Live')).toBe('every job eventually finishes.');
  });

  it('returns nothing for an undescribed or unsafe name', () => {
    expect(parseRuleDescription(spec, 'TypeOK')).toBeUndefined();
    expect(parseRuleDescription(spec, 'a.*')).toBeUndefined();
    expect(ruleDescriptions(spec, [undefined, 'TypeOK'])).toBeUndefined();
    expect(ruleDescriptions(spec, ['Small', 'Small', 'Live'])).toEqual({
      Small: 'the counter stays below 2, so at most one job is in flight.',
      Live: 'every job eventually finishes.',
    });
  });

  it("describes every invariant agent-hub's models check", async () => {
    const { discoverModels } = await import('./verify-formal.js');
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const { models } = discoverModels(join(repoRoot, 'formal'));
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      for (const run of m.runs.filter((r) => !r.expectFail)) {
        const cfg = readFileSync(join(m.dir, run.configFile), 'utf8');
        const spec = readFileSync(join(m.dir, run.specFile), 'utf8');
        const names = [...cfg.matchAll(/^\s*INVARIANTS?\s+(\w+)/gm)].map((x) => x[1]);
        for (const name of names) {
          expect(
            parseRuleDescription(spec, name),
            `${m.name}/${run.configFile}: ${name}`,
          ).toBeTruthy();
        }
      }
    }
  });
});
