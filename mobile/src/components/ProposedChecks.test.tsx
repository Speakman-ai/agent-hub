import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckProposal } from '@shared/utils/checkProposals';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const mocks = vi.hoisted(() => ({
  admin: true,
  getCheckProposals: vi.fn(),
  decideCheckProposal: vi.fn(),
}));
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../utils/api', () => ({
  api: {
    getCheckProposals: mocks.getCheckProposals,
    decideCheckProposal: mocks.decideCheckProposal,
  },
}));
vi.mock('../utils/auth', () => ({ isAdminPlus: () => mocks.admin }));

const { default: ProposedChecks } = await import('./ProposedChecks');

const proposal = (over: Partial<CheckProposal> = {}): CheckProposal => ({
  ...{ id: 'c1', projectId: 'proj', trigger: 'qa_failure', status: 'proposed' },
  ...{ checkKind: 'lint_rule' },
  draft: {
    title: 'No moment imports',
    mistake: 'Again <b>moment</b>.',
    check: 'A lint rule against moment.',
  },
  evidence: [1, 2, 3, 4].map((n) => ({
    ...{ ref: `r${n}`, at: 1_700_000_000_000 + n, text: n === 2 ? null : `Occurrence ${n}` },
    ...{ cardId: `card-${n}`, cardTitle: n === 3 ? null : `Card ${n}`, cardShortId: n },
    ...{ runId: null, sessionId: n === 4 ? 's4' : null, agentId: n === 4 ? 'dev' : null },
  })),
  card: { id: 'build', title: 'Add a check', shortId: 9 },
  ...{ decidedByName: null, createdAt: '2026-12-01T10:00:00Z' },
  ...{ approvedAt: null, dismissedAt: null, shippedAt: null },
  ...over,
});

const text = (r: ReactTestRenderer): string =>
  r.root
    .findAll((n) => (n.type as unknown) === 'Text')
    .map((n) => [n.props.children].flat().join(''))
    .join('\n');

const onOpenCard = vi.fn();
async function mount(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(<ProposedChecks projectId="proj" onOpenCard={onOpenCard} />);
  });
  return r;
}

describe('ProposedChecks (mobile)', () => {
  beforeEach(() => {
    mocks.admin = true;
    mocks.getCheckProposals.mockReset().mockResolvedValue({ proposals: [proposal()] });
    mocks.decideCheckProposal.mockReset().mockResolvedValue({});
  });

  it('shows the check with its newest evidence', async () => {
    const shown = text(await mount());
    for (const part of ['Lint rule', 'A lint rule against moment.', 'Occurrence 4', '#4 Card 4']) {
      expect(shown).toContain(part);
    }
    expect(shown).toContain('From a session you cannot open.');
    expect(shown).not.toContain('Occurrence 1');
    expect(shown).toContain('Show all 4');
  });

  it.each(['approve', 'dismiss'])('can %s one, which then leaves the list', async (action) => {
    const r = await mount();
    mocks.getCheckProposals.mockResolvedValue({ proposals: [] });
    await act(async () => {
      r.root.findByProps({ testID: `${action}-check-c1` }).props.onPress();
    });
    expect(mocks.decideCheckProposal).toHaveBeenCalledWith('proj', 'c1', action);
    expect(r.toJSON()).toBeNull();
  });

  it('says so when the reader may not see what is proposed, and offers no approval', async () => {
    mocks.getCheckProposals.mockResolvedValue({ proposals: [proposal({ draft: null })] });
    const r = await mount();
    expect(text(r)).toContain('comes from sessions you cannot open');
    expect(r.root.findByProps({ testID: 'approve-check-c1' }).props.disabled).toBe(true);
  });

  it('has no buttons below Admin', async () => {
    mocks.admin = false;
    const r = await mount();
    expect(r.root.findAllByProps({ testID: 'approve-check-c1' })).toHaveLength(0);
    expect(text(r)).toContain('Deciding requires the Admin role.');
  });
});
