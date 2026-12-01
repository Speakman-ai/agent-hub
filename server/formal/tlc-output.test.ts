import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  formatTrace,
  isViolation,
  parseStateMessage,
  parseTlcMessages,
  parseTlcOutput,
} from './tlc-output.js';

// Fixtures are real stdout from the pinned tla2tools.jar (v1.7.4) run with
// `-tool`, with the host path and pid scrubbed.
const fixture = (name: string) =>
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'fixtures', `tlc-${name}.txt`),
    'utf8',
  );

describe('parseTlcOutput', () => {
  it('recognises a clean run', () => {
    const r = parseTlcOutput(fixture('pass'), 0);
    expect(r.kind).toBe('pass');
    expect(r.summary).toBe('Model checking completed. No error has been found.');
    expect(r.trace).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it('extracts the violated invariant and its trace', () => {
    const r = parseTlcOutput(fixture('invariant-violation'), 12);
    expect(r.kind).toBe('invariant');
    expect(r.violated).toBe('Small');
    expect(r.trace.map((s) => [s.step, s.action])).toEqual([
      [1, 'Initial predicate'],
      [2, 'Increment'],
      [3, 'Increment'],
    ]);
    expect(r.trace[1].location).toBe('line 8, col 14 to line 8, col 65 of module Counter');
    expect(r.trace[2].variables).toEqual([
      { name: 'phase', value: '"busy"' },
      { name: 'count', value: '2' },
    ]);
    expect(r.errors).toEqual([]);
  });

  it('reports a deadlock with the path that reached it', () => {
    const r = parseTlcOutput(fixture('deadlock'), 11);
    expect(r.kind).toBe('deadlock');
    expect(r.summary).toBe('Deadlock reached.');
    expect(r.trace).toHaveLength(4);
    expect(r.trace[3].variables).toContainEqual({ name: 'count', value: '3' });
  });

  it('reports a temporal property violation with its loop', () => {
    const r = parseTlcOutput(fixture('temporal-violation'), 13);
    expect(r.kind).toBe('temporal-property');
    // Single-variable specs print `x = 0` without the conjunction bullet.
    expect(r.trace[0].variables).toEqual([{ name: 'x', value: '0' }]);
    expect(r.ending).toEqual({ kind: 'loop', backToStep: 1, action: 'Next' });
  });

  it('keeps the stuttering ending of a liveness counterexample', () => {
    const r = parseTlcOutput(fixture('temporal-stuttering'), 13);
    expect(r.kind).toBe('temporal-property');
    expect(r.trace.map((s) => s.variables)).toEqual([
      [{ name: 'x', value: '0' }],
      [{ name: 'x', value: '1' }],
      [{ name: 'x', value: '2' }],
    ]);
    expect(r.ending).toEqual({ kind: 'stuttering', step: 4 });
    expect(r.unparsedTrace).toEqual([]);
    expect(formatTrace(r.trace, r.ending)).toMatch(
      /Step 3: Next\n {4}x: 1 -> 2\n {2}Step 4: stutters forever/,
    );
  });

  it('uses the state embedded in an initial-state invariant violation', () => {
    const r = parseTlcOutput(fixture('initial-state-violation'), 12);
    expect(r.kind).toBe('invariant');
    expect(r.violated).toBe('Small');
    expect(r.summary).toBe('Invariant Small is violated by the initial state:');
    expect(r.trace).toEqual([
      {
        step: 1,
        action: 'Initial predicate',
        variables: [
          { name: 'phase', value: '"idle"' },
          { name: 'count', value: '5' },
        ],
      },
    ]);
  });

  it('keeps state-severity messages it does not recognise instead of dropping them', () => {
    const output = [
      '@!@!@STARTMSG 2110:1 @!@!@',
      'Invariant Inv is violated.',
      '@!@!@ENDMSG 2110 @!@!@',
      '@!@!@STARTMSG 2299:4 @!@!@',
      'A future TLC trace message',
      '@!@!@ENDMSG 2299 @!@!@',
    ].join('\n');
    const r = parseTlcOutput(output, 12);
    expect(r.unparsedTrace).toEqual(['A future TLC trace message']);
    expect(formatTrace(r.trace, r.ending, r.unparsedTrace)).toBe('  A future TLC trace message');
  });

  it('names a violated action property', () => {
    const r = parseTlcOutput(fixture('action-property'), 13);
    expect(r.kind).toBe('action-property');
    expect(r.violated).toBe('StepUp');
    expect(r.trace.length).toBeGreaterThan(0);
  });

  it('treats a false ASSUME as a violation', () => {
    const r = parseTlcOutput(fixture('assumption'), 10);
    expect(r.kind).toBe('assumption');
    expect(isViolation(r.kind)).toBe(true);
  });

  it('surfaces SANY parse errors printed outside the message markers', () => {
    const r = parseTlcOutput(fixture('parse-error'), 150);
    expect(r.kind).toBe('error');
    expect(isViolation(r.kind)).toBe(false);
    expect(r.summary).toBe('Parsing or semantic analysis failed.');
    const detail = r.errors.join('\n');
    expect(detail).toContain('***Parse Error***');
    expect(detail).toContain('line 3, column 9');
    expect(detail).not.toContain('Parsing file');
  });

  it('never infers a violation from the exit code alone', () => {
    for (const code of [10, 11, 12, 13]) {
      const r = parseTlcOutput('', code);
      expect(r.kind).toBe('error');
      expect(r.summary).toBe(`TLC exited with code ${code} without reporting a result.`);
    }
  });

  it('treats a failed action-property evaluation as an error, not a violation', () => {
    const r = parseTlcOutput(fixture('action-property-eval-error'), 255);
    expect(r.kind).toBe('error');
    expect(r.summary).toBe('Evaluating action property StepOk failed.');
    const detail = r.errors.join('\n');
    expect(detail).toContain('The second argument of \\div is 0.');
    expect(detail).toContain('nested\nexpressions at the following positions');
    expect(detail).not.toContain('@!@!@');
    // The partial trace is still available for printing.
    expect(r.trace).toHaveLength(3);
  });

  it('treats an evaluation error as an error even when the exit code looks like a violation', () => {
    const output = fixture('action-property-eval-error');
    expect(parseTlcOutput(output, 13).kind).toBe('error');
    const withViolation = [
      '@!@!@STARTMSG 2116:1 @!@!@',
      'Temporal properties were violated.',
      '@!@!@ENDMSG 2116 @!@!@',
      '@!@!@STARTMSG 2113:1 @!@!@',
      'Evaluating action property StepOk failed.',
      '@!@!@ENDMSG 2113 @!@!@',
    ].join('\n');
    const r = parseTlcOutput(withViolation, 13);
    expect(r.kind).toBe('error');
    expect(r.summary).toBe('Evaluating action property StepOk failed.');
    expect(r.errors).toContain('Temporal properties were violated.');
  });

  it('treats a failed invariant evaluation as an error', () => {
    const r = parseTlcOutput(fixture('invariant-eval-error'), 76);
    expect(r.kind).toBe('error');
    expect(r.summary).toMatch(/^Evaluating invariant InvOk failed/);
  });

  it('rejects a violation message paired with a zero exit code', () => {
    const r = parseTlcOutput(fixture('invariant-violation'), 0);
    expect(r.kind).toBe('error');
    expect(r.summary).toContain('exited with code 0');
  });

  it('never calls a run a pass when TLC exited non-zero', () => {
    const output = fixture('pass');
    const r = parseTlcOutput(output, 75);
    expect(r.kind).toBe('error');
    expect(r.summary).toContain('exited with code 75');
  });

  it('reports a JVM crash with its raw output', () => {
    const r = parseTlcOutput('Error: Could not find or load main class tlc2.TLC\n', 1);
    expect(r.kind).toBe('error');
    expect(r.errors).toEqual(['Error: Could not find or load main class tlc2.TLC']);
  });
});

describe('parseTlcMessages', () => {
  it('returns nested messages and strips their markers from the parent', () => {
    const msgs = parseTlcMessages(fixture('action-property-eval-error'));
    const parent = msgs.find((m) => m.code === 2113);
    expect(parent?.body).toBe(
      'Evaluating action property StepOk failed.\nThe second argument of \\div is 0.',
    );
    expect(msgs.find((m) => m.code === 2179)?.body).toBe('The second argument of \\div is 0.');
  });

  it('reads code, severity and body of each tagged message', () => {
    const msgs = parseTlcMessages(fixture('deadlock'));
    expect(msgs.find((m) => m.code === 2114)).toEqual({
      code: 2114,
      severity: 1,
      body: 'Deadlock reached.',
    });
  });
});

describe('parseStateMessage', () => {
  it('keeps multi-line values with their variable', () => {
    const step = parseStateMessage(
      [
        '3: <Dispatch line 1, col 1 to line 2, col 2 of module M>',
        '/\\ workers = [ c1 |-> "live",',
        '    c2 |-> "idle" ]',
        '/\\ inFlight = 1',
        '',
      ].join('\n'),
    );
    expect(step?.variables).toEqual([
      { name: 'workers', value: '[ c1 |-> "live",\n    c2 |-> "idle" ]' },
      { name: 'inFlight', value: '1' },
    ]);
  });

  it('returns null for a body that is not a state', () => {
    expect(parseStateMessage('The behavior up to this point is:')).toBeNull();
  });
});

describe('formatTrace', () => {
  it('prints every variable at step 1 and only changes afterwards', () => {
    const r = parseTlcOutput(fixture('invariant-violation'), 12);
    expect(formatTrace(r.trace)).toBe(
      [
        '  Step 1: Initial predicate',
        '    phase = "idle"',
        '    count = 0',
        '  Step 2: Increment',
        '    phase: "idle" -> "busy"',
        '    count: 0 -> 1',
        '  Step 3: Increment',
        '    count: 1 -> 2',
      ].join('\n'),
    );
  });

  it('shows stuttering steps and liveness loops', () => {
    const out = formatTrace(
      [
        { step: 1, action: 'Initial predicate', variables: [{ name: 'x', value: '0' }] },
        { step: 2, action: 'Noop', variables: [{ name: 'x', value: '0' }] },
      ],
      { kind: 'loop', backToStep: 1, action: 'Noop' },
    );
    expect(out).toContain('  Step 2: Noop\n    (no variables changed)');
    expect(out).toContain('Loops back to step 1 (Noop) forever');
  });
});
