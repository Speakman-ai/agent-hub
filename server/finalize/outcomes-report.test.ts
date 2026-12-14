import { describe, expect, it } from 'vitest';
import {
  aggregateOutcomes,
  classifyRunOutcome,
  splitCardLabels,
  type OutcomeLedger,
  type OutcomeRunInput,
} from './outcomes-report.js';

function run(over: Partial<OutcomeRunInput> & { run_id: string }): OutcomeRunInput {
  return {
    session_id: null,
    agent_id: 'dev',
    model: 'opus',
    card_labels: '',
    final_status: 'pushed',
    fix_round_count: 0,
    ...over,
  };
}

const ledger: OutcomeLedger = {
  runs: [
    run({ run_id: 'r1', session_id: 's1', card_labels: 'ui, bug', fix_round_count: 2 }),
    run({ run_id: 'r2', session_id: 's2', final_status: 'failed', card_labels: 'bug' }),
    run({
      run_id: 'r3',
      agent_id: 'qa',
      model: null,
      final_status: 'cancelled',
      card_labels: null,
    }),
  ],
  findings: [
    { run_id: 'r1', category: 'correctness' },
    { run_id: 'r2', category: 'correctness' },
    { run_id: 'r2', category: 'tests' },
    { run_id: 'outside-window', category: 'style' },
  ],
  toolErrors: [
    { tool: 'Bash', agent_id: 'dev', session_id: 's1' },
    { tool: 'Bash', agent_id: 'dev', session_id: 's2' },
    { tool: 'Read', agent_id: 'reviewer', session_id: 'no-run' },
  ],
};

describe('aggregateOutcomes', () => {
  it('groups by agent and keeps a zero-run group from tool errors without dividing by zero', () => {
    const report = aggregateOutcomes(ledger, 'agent');
    expect(report.groups.map((g) => g.key)).toEqual(['dev', 'qa', 'reviewer']);
    const dev = report.groups[0];
    expect(dev).toMatchObject({ runs: 2, passed: 1, failed: 1, pass_rate: 0.5, tool_errors: 2 });
    expect(dev.mean_fix_rounds).toBe(1);
    expect(dev.top_review_categories).toEqual([
      { category: 'correctness', count: 2 },
      { category: 'tests', count: 1 },
    ]);
    const qa = report.groups[1];
    expect(qa).toMatchObject({ runs: 1, cancelled: 1, pass_rate: null });
    const reviewer = report.groups[2];
    expect(reviewer).toMatchObject({ runs: 0, pass_rate: null, mean_fix_rounds: null });
    expect(reviewer.top_tool_errors).toEqual([{ tool: 'Read', count: 1 }]);
  });

  it('counts a run once per card label and puts unlabeled runs under null', () => {
    const report = aggregateOutcomes(ledger, 'label');
    const byKey = new Map(report.groups.map((g) => [g.key, g]));
    expect(byKey.get('bug')?.runs).toBe(2);
    expect(byKey.get('ui')?.runs).toBe(1);
    expect(byKey.get(null)?.runs).toBe(1);
    expect(byKey.get('bug')?.tool_errors).toBe(2);
    // Totals count each run, finding and tool error once.
    expect(report.totals).toMatchObject({ runs: 3, review_findings: 3, tool_errors: 3 });
    expect(report.totals.pass_rate).toBe(0.5);
  });

  it('groups by model and skips tool errors from sessions without a run', () => {
    const report = aggregateOutcomes(ledger, 'model');
    expect(report.groups.map((g) => [g.key, g.runs, g.tool_errors])).toEqual([
      ['opus', 2, 2],
      [null, 1, 0],
    ]);
    expect(report.totals.tool_errors).toBe(3);
    expect(report.unattributed_tool_errors).toBe(1);
    expect(aggregateOutcomes(ledger, 'agent').unattributed_tool_errors).toBe(0);
  });

  it('returns no groups and null rates for an empty ledger', () => {
    const report = aggregateOutcomes({ runs: [], findings: [], toolErrors: [] }, 'agent');
    expect(report.groups).toEqual([]);
    expect(report.totals).toMatchObject({ runs: 0, pass_rate: null, mean_fix_rounds: null });
  });

  it('ignores a duplicate outcome row for the same run', () => {
    const report = aggregateOutcomes(
      { runs: [run({ run_id: 'x' }), run({ run_id: 'x' })], findings: [], toolErrors: [] },
      'agent',
    );
    expect(report.totals.runs).toBe(1);
  });
});

describe('splitCardLabels', () => {
  it('trims, drops blanks and dedupes', () => {
    expect(splitCardLabels(' a, b,,a ')).toEqual(['a', 'b']);
    expect(splitCardLabels(null)).toEqual([]);
  });
});

describe('classifyRunOutcome', () => {
  it('splits passed, cancelled, review rejections and failures', () => {
    expect(classifyRunOutcome('pushed', null)).toBe('passed');
    expect(classifyRunOutcome('ready_to_push', 'changes_requested')).toBe('passed');
    expect(classifyRunOutcome('cancelled', 'changes_requested')).toBe('cancelled');
    expect(classifyRunOutcome('failed', 'changes_requested')).toBe('changes_requested');
    expect(classifyRunOutcome('failed', 'approved')).toBe('failed');
  });
});
