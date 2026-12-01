import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { FormalTraceView as FormalTrace } from '@shared/utils/formalTrace';
import FormalTraceView from './FormalTraceView';
import FinalizeStepLogModal from './FinalizeStepLogModal';
import { api } from '../../utils/api';

vi.mock('../../utils/api', () => ({ api: { getFinalizeStepOutput: vi.fn() } }));

const longValue = `[${Array.from({ length: 40 }, (_, i) => `job${i} |-> "queued"`).join(', ')}]`;

const trace: FormalTrace = {
  schema: 1,
  problems: [],
  failures: [
    {
      model: 'counter',
      config: 'Counter.cfg',
      spec: 'Counter.tla',
      state: 'violation',
      kind: 'invariant',
      rule: 'Small',
      ruleText: 'The counter stays below 2, so at most one job is ever in flight.',
      message: 'violation (invariant Small): Invariant Small is violated.',
      steps: [
        {
          step: 1,
          action: 'Initial predicate',
          changes: [
            { name: 'count', after: '0' },
            { name: 'jobs', after: longValue },
          ],
        },
        { step: 2, action: 'Tick', changes: [] },
        { step: 3, action: 'Increment', changes: [{ name: 'count', before: '1', after: '2' }] },
      ],
      ending: null,
      notes: [],
    },
    {
      model: 'counter',
      config: 'Counter.unbounded.expect-fail.cfg',
      spec: 'Counter.tla',
      state: 'mutation-passed',
      kind: 'pass',
      rule: 'Small',
      ruleText: 'This config breaks the model on purpose, and TLC found no violation.',
      message: 'expected a violation but TLC found none',
      steps: [],
      ending: null,
      notes: [],
    },
  ],
};

describe('FormalTraceView', () => {
  it('names the rule in words above numbered steps with only the changed variables', () => {
    render(<FormalTraceView trace={trace} />);
    const [violation, mutation] = screen.getAllByTestId('formal-trace-failure');
    expect(violation).toHaveAttribute('data-state', 'violation');
    expect(violation).toHaveTextContent('Rule broken');
    expect(violation).toHaveTextContent(
      'The counter stays below 2, so at most one job is ever in flight.',
    );
    expect(violation).toHaveTextContent('Step 3 · Increment');
    expect(violation).toHaveTextContent('count: 1 -> 2');
    expect(violation).toHaveTextContent('No variables changed');
    expect(mutation).toHaveTextContent('Mutation check passed unexpectedly');
    expect(mutation.querySelector('[data-testid="formal-trace-steps"]')).toBeNull();
  });

  it('collapses a long value until expanded', () => {
    render(<FormalTraceView trace={trace} />);
    const jobs = screen
      .getAllByTestId('formal-trace-change')
      .find((el) => el.textContent?.startsWith('jobs'))!;
    expect(jobs.textContent).not.toContain('job39');
    fireEvent.click(screen.getByText('Show more'));
    expect(jobs.textContent).toContain('job39');
  });

  it('the log modal shows the trace first and keeps the raw log one click away', async () => {
    vi.mocked(api.getFinalizeStepOutput).mockResolvedValue({
      lines: [{ stream: 'stdout', text: 'FAIL counter/Counter.cfg', created_at: 'x' }],
      formal_trace: trace,
    });
    render(
      <FinalizeStepLogModal
        open
        projectId="p"
        runId="r"
        stepIndex={3}
        stepName="formal-verify"
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId('formal-trace-view')).toBeInTheDocument();
    expect(screen.queryByText('FAIL counter/Counter.cfg')).toBeNull();
    fireEvent.click(screen.getByText('View raw log'));
    await waitFor(() => expect(screen.getByText('FAIL counter/Counter.cfg')).toBeInTheDocument());
    fireEvent.click(screen.getByText('View trace'));
    expect(screen.getByTestId('formal-trace-view')).toBeInTheDocument();
  });

  it('the log modal shows only the raw log when the step has no trace', async () => {
    vi.mocked(api.getFinalizeStepOutput).mockResolvedValue({
      lines: [{ stream: 'stdout', text: '3 tests failed', created_at: 'x' }],
    });
    render(<FinalizeStepLogModal open projectId="p" runId="r" stepIndex={1} onClose={() => {}} />);
    expect(await screen.findByText('3 tests failed')).toBeInTheDocument();
    expect(screen.queryByTestId('formal-trace-view')).toBeNull();
  });
});
