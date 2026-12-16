import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const getSessionVerification = vi.fn();
const getPullVerification = vi.fn();
const fetchApiImageObjectUrl = vi.fn();
vi.mock('../../utils/api', () => ({
  api: {
    getSessionVerification: (...a: unknown[]) => getSessionVerification(...a),
    getPullVerification: (...a: unknown[]) => getPullVerification(...a),
    fetchApiImageObjectUrl: (...a: unknown[]) => fetchApiImageObjectUrl(...a),
  },
}));

import {
  VerificationEvidencePanel,
  SessionVerificationEvidence,
  PullVerificationEvidence,
} from './VerificationEvidencePanel';

const evidence = (featureId: string, result: 'pass' | 'fail' = 'pass') => ({
  id: `ev-${featureId}`,
  featureId,
  featureName: `Feature ${featureId}`,
  proof: [`${featureId} proof recorded`],
  result,
  commitSha: 'abc1234',
  note: 'Checked in the preview',
  artifactId: `art-${featureId}`,
  artifactUrl: `/api/sessions/s1/artifacts/art-${featureId}/content`,
  createdAt: '2026-11-30 10:00:00',
});

const feature = (
  featureId: string,
  state: 'missing' | 'stale' | 'failed' | 'passed',
  latest: ReturnType<typeof evidence> | null,
) => ({
  featureId,
  featureName: `Feature ${featureId}`,
  route: '/x',
  steps: [],
  proof: [`${featureId} must render`],
  changedPaths: [`src/${featureId}.ts`],
  fingerprint: 'fp',
  state,
  latest,
});

const gate = (over: Record<string, unknown>) => ({
  status: 'passed',
  skipReason: null,
  message: '',
  headSha: 'abc',
  features: [],
  evidence: [],
  ...over,
});

beforeEach(() => {
  getSessionVerification.mockReset();
  getPullVerification.mockReset();
  fetchApiImageObjectUrl.mockReset();
  fetchApiImageObjectUrl.mockResolvedValue('blob:shot');
});

describe('<VerificationEvidencePanel />', () => {
  it('renders nothing without a gate', () => {
    const { container } = render(<VerificationEvidencePanel gate={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('with evidence: shows feature, proof, result and a thumbnail that opens the full image', async () => {
    const ev = evidence('a');
    render(
      <VerificationEvidencePanel
        gate={gate({ features: [feature('a', 'passed', ev)], evidence: [ev] }) as any}
      />,
    );
    const item = screen.getByTestId('verification-evidence-item');
    expect(item).toHaveAttribute('data-state', 'passed');
    expect(item).toHaveTextContent('Feature a');
    expect(item).toHaveTextContent('a must render');
    expect(item).toHaveTextContent('Passed');
    expect(screen.getByTestId('verification-evidence-headline')).toHaveTextContent('1 passed');

    const thumb = await screen.findByTestId('verification-evidence-thumbnail');
    expect(fetchApiImageObjectUrl).toHaveBeenCalledWith(ev.artifactUrl);
    fireEvent.click(thumb);
    expect(screen.getByTestId('verification-evidence-full-image')).toBeInTheDocument();
  });

  it('labels a changed feature without evidence as unverified', () => {
    render(
      <VerificationEvidencePanel
        gate={
          gate({ status: 'needs_verification', features: [feature('b', 'missing', null)] }) as any
        }
      />,
    );
    const item = screen.getByTestId('verification-evidence-item');
    expect(item).toHaveAttribute('data-state', 'unverified');
    expect(screen.getByTestId('verification-evidence-state')).toHaveTextContent('Unverified');
    expect(screen.getByTestId('verification-evidence-headline')).toHaveTextContent(
      '1 changed feature unverified',
    );
    expect(screen.queryByTestId('verification-evidence-thumbnail')).toBeNull();
  });

  it('marks evidence stale when the feature files changed since capture', () => {
    const ev = evidence('c');
    render(
      <VerificationEvidencePanel
        gate={gate({ status: 'needs_verification', features: [feature('c', 'stale', ev)] }) as any}
      />,
    );
    expect(screen.getByTestId('verification-evidence-item')).toHaveAttribute('data-state', 'stale');
    expect(screen.getByTestId('verification-evidence-state')).toHaveTextContent(
      'Stale: files changed since capture',
    );
  });

  it('shows a failed result', () => {
    const ev = evidence('d', 'fail');
    render(
      <VerificationEvidencePanel
        gate={gate({ status: 'failed', features: [feature('d', 'failed', ev)] }) as any}
      />,
    );
    expect(screen.getByTestId('verification-evidence-state')).toHaveTextContent('Failed');
    expect(screen.getByTestId('verification-evidence-headline')).toHaveTextContent('1 failed');
  });

  it('no evidence: a skipped gate is one muted line, not unverified', () => {
    render(
      <VerificationEvidencePanel
        gate={
          gate({
            status: 'skipped',
            skipReason: 'feature_map_invalid',
            message: 'Verification skipped: .agent-hub/features.yaml does not parse.',
          }) as any
        }
      />,
    );
    expect(screen.queryByTestId('verification-evidence-item')).toBeNull();
    expect(screen.getByTestId('verification-evidence-skip')).toHaveTextContent('does not parse');
    expect(screen.queryByText(/unverified/i)).toBeNull();
  });

  it('renders nothing for a project with no dev preview and no evidence', () => {
    const { container } = render(
      <VerificationEvidencePanel
        gate={
          gate({
            status: 'skipped',
            skipReason: 'no_preview',
            message: 'Verification skipped: this project has no dev preview configured.',
          }) as any
        }
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('loaders', () => {
  it('SessionVerificationEvidence fetches the session gate', async () => {
    getSessionVerification.mockResolvedValue(
      gate({ status: 'needs_verification', features: [feature('b', 'missing', null)] }),
    );
    render(<SessionVerificationEvidence sessionId="s1" />);
    expect(await screen.findByTestId('verification-evidence-item')).toHaveAttribute(
      'data-state',
      'unverified',
    );
    expect(getSessionVerification).toHaveBeenCalledWith('s1');
  });

  it('PullVerificationEvidence renders nothing for a PR with no session', async () => {
    getPullVerification.mockResolvedValue({ sessionId: null, gate: null });
    const { container } = render(<PullVerificationEvidence projectId="p" prNumber={3} />);
    await waitFor(() => expect(getPullVerification).toHaveBeenCalledWith('p', 3));
    expect(container).toBeEmptyDOMElement();
  });

  it('PullVerificationEvidence renders the PR session gate', async () => {
    const ev = evidence('a');
    getPullVerification.mockResolvedValue({
      sessionId: 's1',
      gate: gate({ features: [feature('a', 'passed', ev)], evidence: [ev] }),
    });
    render(<PullVerificationEvidence projectId="p" prNumber={3} />);
    expect(await screen.findByTestId('verification-evidence-panel')).toBeInTheDocument();
  });
});
