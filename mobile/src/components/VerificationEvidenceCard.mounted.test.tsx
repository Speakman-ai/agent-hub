import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Image: 'Image',
  Modal: 'Modal',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../utils/config', () => ({
  getApiBaseUrl: () => 'https://hub.test/api',
  getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
}));
vi.mock('../utils/api', () => ({
  api: { getSessionVerification: vi.fn(), getPullVerification: vi.fn() },
}));

const { api } = await import('../utils/api');
const { VerificationEvidenceCard, SessionVerificationEvidenceCard, PullVerificationEvidenceCard } =
  await import('./VerificationEvidenceCard');

const evidence = (featureId: string, result: 'pass' | 'fail' = 'pass') => ({
  id: `ev-${featureId}`,
  featureId,
  featureName: `Feature ${featureId}`,
  proof: [`${featureId} proof recorded`],
  result,
  commitSha: 'abc',
  note: null,
  artifactId: `art-${featureId}`,
  artifactUrl: `/api/projects/p/pulls/3/verification/artifacts/art-${featureId}`,
  createdAt: '2026-11-30',
});
const feature = (featureId: string, state: string, latest: any) => ({
  featureId,
  featureName: `Feature ${featureId}`,
  route: null,
  steps: [],
  proof: [`${featureId} must render`],
  changedPaths: [],
  fingerprint: 'fp',
  state,
  latest,
});
const gate = (over: Record<string, unknown>): any => ({
  status: 'passed',
  skipReason: null,
  message: '',
  headSha: null,
  features: [],
  evidence: [],
  ...over,
});

function textOf(r: ReactTestRenderer) {
  return r.root
    .findAllByType('Text' as any)
    .map((n) => [].concat(n.props.children).join(''))
    .join('\n');
}

async function mount(el: React.ReactElement) {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(el);
  });
  return r;
}

beforeEach(() => vi.resetAllMocks());

describe('<VerificationEvidenceCard />', () => {
  it('with evidence: feature, proof, result and an authed thumbnail that opens full size', async () => {
    const ev = evidence('a');
    const r = await mount(
      <VerificationEvidenceCard
        gate={gate({ features: [feature('a', 'passed', ev)], evidence: [ev] })}
      />,
    );
    const text = textOf(r);
    expect(text).toContain('Feature a');
    expect(text).toContain('a must render');
    expect(r.root.findByProps({ testID: 'verification-evidence-state-passed' })).toBeTruthy();
    const img = r.root.findAllByType('Image' as any)[0];
    expect(img.props.source).toEqual({
      uri: 'https://hub.test/api/projects/p/pulls/3/verification/artifacts/art-a',
      headers: { Authorization: 'Bearer t' },
    });
    const modal = r.root.findByType('Modal' as any);
    expect(modal.props.visible).toBe(false);
    await act(async () => {
      r.root.findByProps({ testID: 'verification-evidence-thumbnail' }).props.onPress();
    });
    expect(r.root.findByType('Modal' as any).props.visible).toBe(true);
  });

  it('labels a changed feature without evidence as unverified', async () => {
    const r = await mount(
      <VerificationEvidenceCard
        gate={gate({ status: 'needs_verification', features: [feature('b', 'missing', null)] })}
      />,
    );
    expect(r.root.findByProps({ testID: 'verification-evidence-state-unverified' })).toBeTruthy();
    expect(textOf(r)).toContain('1 changed feature unverified');
    expect(r.root.findAllByType('Image' as any)).toHaveLength(0);
  });

  it('marks evidence stale when the files changed since capture', async () => {
    const r = await mount(
      <VerificationEvidenceCard
        gate={gate({
          status: 'needs_verification',
          features: [feature('c', 'stale', evidence('c'))],
        })}
      />,
    );
    expect(r.root.findByProps({ testID: 'verification-evidence-state-stale' })).toBeTruthy();
    expect(textOf(r)).toContain('Stale: files changed since capture');
  });

  it('no evidence: a skipped gate is one muted line', async () => {
    const r = await mount(
      <VerificationEvidenceCard
        gate={gate({
          status: 'skipped',
          skipReason: 'base_unresolved',
          message: 'Verification skipped: could not list this session’s changes.',
        })}
      />,
    );
    expect(r.root.findByProps({ testID: 'verification-evidence-skip' })).toBeTruthy();
    expect(textOf(r)).not.toMatch(/unverified/i);
  });

  it('renders nothing for a project with no dev preview and no evidence', async () => {
    const r = await mount(
      <VerificationEvidenceCard
        gate={gate({
          status: 'skipped',
          skipReason: 'no_preview',
          message: 'Verification skipped: this project has no dev preview configured.',
        })}
      />,
    );
    expect(r.toJSON()).toBeNull();
  });

  it('renders nothing without a gate', async () => {
    const r = await mount(<VerificationEvidenceCard gate={null} />);
    expect(r.toJSON()).toBeNull();
  });
});

describe('loaders', () => {
  it('session card fetches the session gate', async () => {
    vi.mocked(api.getSessionVerification).mockResolvedValue(
      gate({ status: 'needs_verification', features: [feature('b', 'missing', null)] }),
    );
    const r = await mount(<SessionVerificationEvidenceCard sessionId="s1" />);
    expect(api.getSessionVerification).toHaveBeenCalledWith('s1');
    expect(r.root.findByProps({ testID: 'verification-evidence-state-unverified' })).toBeTruthy();
  });

  it('PR card renders nothing when the PR has no session', async () => {
    vi.mocked(api.getPullVerification).mockResolvedValue({ sessionId: null, gate: null });
    const r = await mount(<PullVerificationEvidenceCard projectId="p" prNumber={3} />);
    expect(api.getPullVerification).toHaveBeenCalledWith('p', 3);
    expect(r.toJSON()).toBeNull();
  });
});
