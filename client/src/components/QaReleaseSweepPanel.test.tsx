import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { QaReleaseSweepWire } from '@shared/utils/qaReleaseSweep';

const listQaReleaseSweeps = vi.fn();
vi.mock('../utils/api', () => ({
  api: { listQaReleaseSweeps: (...a: unknown[]) => listQaReleaseSweeps(...a) },
}));

import QaReleaseSweepPanel from './QaReleaseSweepPanel';

function sweep(overrides: Partial<QaReleaseSweepWire> = {}): QaReleaseSweepWire {
  return {
    id: 'sw1',
    projectId: 'proj',
    environment: 'staging',
    deploymentId: 'd1',
    deploymentRef: 'abcdef0123456789abcdef0123456789abcdef01',
    targetUrl: 'https://staging.example.com',
    status: 'finished',
    planId: 'plan-1',
    runId: 'run-1',
    sessionId: 's1',
    featureTotal: 4,
    featureCap: 3,
    tokenBudget: 1_000_000,
    tokensUsed: 1_200_000,
    budgetExhausted: true,
    error: null,
    createdAt: '2026-11-30 12:00:00',
    finishedAt: '2026-11-30 12:10:00',
    counts: { checked: 2, passed: 1, failed: 1, skipped: 2 },
    features: [
      {
        featureId: 'board',
        name: 'Kanban board',
        caseId: 'c1',
        verdict: 'pass',
        actual: 'ok',
        screenshotArtifactIds: ['a1'],
        findingCardId: null,
      },
      {
        featureId: 'settings',
        name: 'Settings',
        caseId: 'c2',
        verdict: 'fail',
        actual: 'Blank page',
        screenshotArtifactIds: ['a2'],
        findingCardId: 'card-9',
      },
    ],
    skipped: [
      { featureId: 'wiki', name: 'Wiki', reason: 'token_budget' },
      { featureId: 'notes', name: 'Notes', reason: 'feature_cap' },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  listQaReleaseSweeps.mockReset();
});

describe('QaReleaseSweepPanel', () => {
  it('shows the sweep summary, failures with their cards, and skipped features with reasons', async () => {
    listQaReleaseSweeps.mockResolvedValue({ sweeps: [sweep()] });
    const onOpenCard = vi.fn();
    const onOpenPlan = vi.fn();
    render(
      <QaReleaseSweepPanel projectId="proj" onOpenPlan={onOpenPlan} onOpenCard={onOpenCard} />,
    );
    expect(await screen.findByText('staging · abcdef0')).toBeInTheDocument();
    expect(screen.getByTestId('qa-sweep-counts-sw1')).toHaveTextContent(
      '2 checked · 1 passed · 1 failed · 2 skipped',
    );
    expect(screen.getByText(/Stopped at the token budget/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('qa-sweep-toggle-sw1'));
    expect(screen.getByText('Blank page')).toBeInTheDocument();
    expect(screen.getByText('Wiki: token budget ran out')).toBeInTheDocument();
    expect(screen.getByText('Notes: over the feature cap')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Card'));
    expect(onOpenCard).toHaveBeenCalledWith('card-9');
    fireEvent.click(screen.getByText('Results'));
    expect(onOpenPlan).toHaveBeenCalledWith('plan-1');
  });

  it('explains how to turn sweeps on when there are none, and reloads on qa_update', async () => {
    listQaReleaseSweeps.mockResolvedValue({ sweeps: [] });
    render(<QaReleaseSweepPanel projectId="proj" onOpenPlan={vi.fn()} />);
    expect(await screen.findByTestId('qa-release-sweeps-empty')).toBeInTheDocument();
    listQaReleaseSweeps.mockResolvedValue({ sweeps: [sweep({ status: 'running' })] });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('qa_update', { detail: { projectId: 'proj' } }));
    });
    expect(await screen.findByText('Running')).toBeInTheDocument();
  });

  it('shows why a sweep could not run', async () => {
    listQaReleaseSweeps.mockResolvedValue({
      sweeps: [
        sweep({
          status: 'failed',
          error: 'The project has no feature map.',
          budgetExhausted: false,
        }),
      ],
    });
    render(<QaReleaseSweepPanel projectId="proj" onOpenPlan={vi.fn()} />);
    expect(await screen.findByText('The project has no feature map.')).toBeInTheDocument();
    expect(screen.getByText('Could not run')).toBeInTheDocument();
  });
});
