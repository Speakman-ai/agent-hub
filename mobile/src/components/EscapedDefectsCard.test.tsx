import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import type { EscapedDefectLink } from '@shared/utils/escapedDefects';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}
const mocks = vi.hoisted(() => ({
  api: {
    getCardEscapedDefects: vi.fn(),
    confirmEscapedDefect: vi.fn(),
    changeEscapedDefectCause: vi.fn(),
    removeEscapedDefect: vi.fn(),
    addProposedDefectCase: vi.fn(),
    dismissProposedDefectCase: vi.fn(),
    getBoardCards: vi.fn(),
  },
}));
vi.mock('react-native', () => ({
  ...Object.fromEntries(
    ['Text', 'TextInput', 'TouchableOpacity', 'View'].map((name) => [name, nativeHost(name)]),
  ),
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: any) => styles },
}));
vi.mock('../utils/api', () => ({ api: mocks.api }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({ connected: true }) }));

const { default: EscapedDefectsCard } = await import('./EscapedDefectsCard');
const { caseListEvents } = await import('../utils/caseListEvents');
const { api } = mocks;

const LINK: EscapedDefectLink = {
  id: 'l1',
  projectId: 'p1',
  defect: {
    ...{ kind: 'signal_card', id: 's', title: 'Log issue: Boom', firstSeenAt: '' },
    ...{ cardId: 'fix', cardTitle: 'Log issue: Boom', cardShortId: 9 },
  },
  cause: {
    ...{ cardId: 'cause', cardTitle: 'Add payments', cardShortId: 4, prUrl: null },
    ...{ finalizeRunId: null, sessionId: null, agentId: null, mergedAt: null },
  },
  ...{ matchedBy: 'release_path', confidence: 'high', state: 'unconfirmed' },
  ...{ decidedByName: null, decidedAt: null, createdAt: '' },
};
const OTHER = { id: 'other', title: 'Change prices', short_id: 5 };
const onOpenCard = vi.fn();

let view: ReactTestRenderer;
const flat = (node: any): string =>
  typeof node === 'string' ? node : (node?.children ?? []).map(flat).join('');
const text = () => flat(view.root);
const pressable = (label: string) =>
  view.root.findAll(
    (n) =>
      (n.type as unknown) === 'TouchableOpacity' &&
      (n.props.accessibilityLabel === label || flat(n) === label),
  )[0];
const press = (label: string) => act(async () => pressable(label)!.props.onPress());

async function show(links: {
  suspectedCauses?: unknown[];
  escapedDefects?: unknown[];
  proposedCase?: unknown;
}) {
  api.getCardEscapedDefects.mockResolvedValue({
    suspectedCauses: [],
    escapedDefects: [],
    ...links,
  });
  await act(async () => {
    view = TestRenderer.create(
      <EscapedDefectsCard projectId="p1" cardId="fix" onOpenCard={onOpenCard} />,
    );
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  api.getBoardCards.mockResolvedValue([{ id: 'cause', title: 'Add payments', short_id: 4 }, OTHER]);
});

it('shows nothing without links, and the new one after a board event', async () => {
  await show({});
  expect(view.toJSON()).toBeNull();
  api.getCardEscapedDefects.mockResolvedValue({ suspectedCauses: [LINK], escapedDefects: [] });
  await act(async () => caseListEvents.emit({ type: 'kanban_update', projectId: 'p1' }));
  expect(text()).toContain('Suspected cause');
  expect(text()).toContain('High confidence: it was in the release and changed the same file.');
});

it('adds or turns down a proposed case that waits', async () => {
  const proposedCase = { linkId: 'l1', title: 'Not again', steps: '1. Pay', expected: 'Paid' };
  await show({ suspectedCauses: [LINK], proposedCase });
  expect(text()).toContain('Not again');
  await press('Add to acceptance cases');
  expect(api.addProposedDefectCase).toHaveBeenCalledWith('p1', 'fix', 'l1');
  await press('Dismiss');
  expect(api.dismissProposedDefectCase).toHaveBeenCalledWith('p1', 'fix', 'l1');
});

it('opens the linked card', async () => {
  await show({ suspectedCauses: [LINK] });
  await press('#4 Add payments');
  expect(onOpenCard).toHaveBeenCalledWith(expect.objectContaining({ id: 'cause' }));
});

it('confirms, removes, restores and changes the cause', async () => {
  await show({ suspectedCauses: [LINK] });
  await press('Confirm');
  expect(api.confirmEscapedDefect).toHaveBeenCalledWith('p1', 'fix', 'l1');
  await press('Change cause');
  await press('#5 Change prices');
  expect(api.changeEscapedDefectCause).toHaveBeenCalledWith('p1', 'fix', 'l1', 'other');
  api.getCardEscapedDefects.mockResolvedValue({
    suspectedCauses: [{ ...LINK, state: 'removed' }],
    escapedDefects: [],
  });
  await press('Remove');
  expect(api.removeEscapedDefect).toHaveBeenCalledWith('p1', 'fix', 'l1');
  expect(pressable('Remove')).toBeUndefined();
  expect(pressable('Restore')).toBeTruthy();
});
