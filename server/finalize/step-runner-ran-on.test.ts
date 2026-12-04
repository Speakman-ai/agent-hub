import { describe, expect, it, vi } from 'vitest';
import { emitFinalizeChecksRoundTimeline, type StepRunnerDeps } from './step-runner.js';

function deps(ranOn: StepRunnerDeps['ranOn']) {
  const addMessage = { run: vi.fn() };
  const d = {
    ranOn,
    broadcast: vi.fn(),
    stmts: {
      getFinalizeRun: { get: vi.fn(() => ({ loop_round: 2 })) },
      listFinalizeRunStepsForRun: { all: vi.fn(() => []) },
      addMessage,
      touchSession: { run: vi.fn() },
      getMessageById: { get: vi.fn(() => undefined) },
    },
  } as unknown as StepRunnerDeps;
  return { d, addMessage };
}

describe('checks-round timeline location', () => {
  it('stamps where the checks ran when the run says so', () => {
    const { d, addMessage } = deps({ hub: true });
    emitFinalizeChecksRoundTimeline(d, { runId: 'r1', sessionId: 's1' });
    expect(JSON.parse(addMessage.run.mock.calls[0][7])).toMatchObject({
      kind: 'finalize_checks_round',
      round: 2,
      ranOn: { hub: true },
    });
  });

  it('leaves it out for Hub sessions', () => {
    const { d, addMessage } = deps(undefined);
    emitFinalizeChecksRoundTimeline(d, { runId: 'r1', sessionId: 's1' });
    expect(JSON.parse(addMessage.run.mock.calls[0][7])).not.toHaveProperty('ranOn');
  });
});
