import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FinalizeChecksRoundBlock from './FinalizeChecksRoundBlock';

(vi as any).mock('../FinalizeStepLogModal.jsx', () => ({
  default: ({ open, stepName }: any) =>
    open ? <div data-testid="log-modal">{stepName}</div> : null,
}));

describe('FinalizeChecksRoundBlock', () => {
  it('says the checks ran on the Hub for a session handed off from a machine', () => {
    render(
      <FinalizeChecksRoundBlock
        projectId="proj-1"
        message={{
          metadata: JSON.stringify({
            kind: 'finalize_checks_round',
            runId: 'run-1',
            round: 1,
            steps: [{ index: 1, name: 'lint', state: 'passed', exitCode: 0 }],
            ranOn: { hub: true },
          }),
        }}
      />,
    );
    expect(screen.getByTestId('finalize-ran-on')).toHaveTextContent('On the Hub');
  });

  it('renders step rows and opens log modal', async () => {
    render(
      <FinalizeChecksRoundBlock
        projectId="proj-1"
        message={{
          metadata: JSON.stringify({
            kind: 'finalize_checks_round',
            runId: 'run-1',
            round: 1,
            steps: [
              { index: 1, name: 'lint', state: 'passed', exitCode: 0, startedAt: 1, endedAt: 2 },
              { index: 2, name: 'test', state: 'failed', exitCode: 1, startedAt: 3, endedAt: 4 },
            ],
          }),
        }}
      />,
    );

    expect(screen.getByTestId('finalize-checks-round-block')).toBeInTheDocument();
    expect(screen.getByText('lint')).toBeInTheDocument();
    fireEvent.click(screen.getByText('test' as any) as any);
    expect(await screen.findByTestId('log-modal')).toHaveTextContent('test');
  });
});
