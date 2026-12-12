import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const mocks = vi.hoisted(() => ({
  getMemoryProposals: vi.fn(),
  approveMemoryProposal: vi.fn(),
  rejectMemoryProposal: vi.fn(),
  admin: true,
}));

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../utils/api', () => ({
  api: {
    getMemoryProposals: mocks.getMemoryProposals,
    approveMemoryProposal: mocks.approveMemoryProposal,
    rejectMemoryProposal: mocks.rejectMemoryProposal,
  },
}));
vi.mock('../utils/auth', () => ({
  hasRole: () => mocks.admin,
  isAdminPlus: () => mocks.admin,
  getUserRole: () => (mocks.admin ? 'Admin' : 'User'),
}));

const { default: PendingMemoryChanges } = await import('./PendingMemoryChanges');

const proposal = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  delta: { op: 'update', id: 'mem-1a2b3c4d', text: 'The API runs on port 4000.' },
  status: 'pending',
  origin: 'reflector',
  createdAt: '2026-12-01T10:00:00Z',
  sessionId: 's1',
  evidence: {
    triggerKind: 'fix_no_progress',
    injectedMemoryIds: ['mem-1a2b3c4d'],
    enforceable: false,
  },
  target: { id: 'mem-1a2b3c4d', text: 'The API runs on port 3051.', status: 'active' },
  stale: false,
  ...over,
});

function text(r: ReactTestRenderer): string {
  return r.root
    .findAll((n) => (n.type as unknown) === 'Text')
    .map((n) => [n.props.children].flat().join(''))
    .join('\n');
}

async function mount(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(<PendingMemoryChanges projectId="proj" />);
  });
  return r;
}

describe('PendingMemoryChanges (mobile)', () => {
  beforeEach(() => {
    mocks.admin = true;
    mocks.getMemoryProposals.mockReset();
    mocks.approveMemoryProposal.mockReset().mockResolvedValue({ ok: true });
  });

  it('shows the current entry, the proposed change and the evidence', async () => {
    mocks.getMemoryProposals.mockResolvedValue({ proposals: [proposal()] });
    const r = await mount();
    const all = text(r);
    expect(all).toContain('memory · update entry');
    expect(all).toContain('The API runs on port 3051.');
    expect(all).toContain('The API runs on port 4000.');
    expect(all).toContain('memory in the session: mem-1a2b3c4d');
  });

  it('a stale item approves against the current text', async () => {
    mocks.getMemoryProposals.mockResolvedValue({
      proposals: [
        proposal({
          stale: true,
          target: { id: 'mem-1a2b3c4d', text: 'Edited.', status: 'active' },
        }),
      ],
    });
    const r = await mount();
    expect(text(r)).toContain('Approve against current text');
    await act(async () => {
      r.root.findByProps({ testID: 'approve-memory-p1' }).props.onPress();
    });
    expect(mocks.approveMemoryProposal).toHaveBeenCalledWith('proj', 'p1', 'Edited.');
  });

  it('hides approve below Admin', async () => {
    mocks.admin = false;
    mocks.getMemoryProposals.mockResolvedValue({ proposals: [proposal()] });
    const r = await mount();
    expect(r.root.findAllByProps({ testID: 'approve-memory-p1' })).toHaveLength(0);
    expect(text(r)).toContain('Approving requires the Admin role.');
  });
});
