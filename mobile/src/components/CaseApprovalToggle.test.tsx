import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

const mocks = vi.hoisted(() => ({
  updateSession: vi.fn(),
  applySessionRow: vi.fn(),
  alert: vi.fn(),
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: mocks.alert },
  Modal: 'Modal',
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: any) => styles },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../utils/api', () => ({ api: { updateSession: mocks.updateSession } }));
vi.mock('./AppIcon', () => ({ default: () => null }));
vi.mock('./SessionSummarySheet', () => ({ default: () => null }));
vi.mock('./DiscardChangesButton', () => ({ default: () => null }));
vi.mock('./FinalizeReviewEngine', () => ({ FinalizeEngineChoice: () => null }));
vi.mock('../context/AppContext', () => ({
  useApp: () => ({
    connected: true,
    dismissChangesReady: vi.fn(),
    applySessionRow: mocks.applySessionRow,
  }),
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));

const { default: FinalizeBar } = await import('./FinalizeBar');
const { default: AcceptanceCaseBadge } = await import('./AcceptanceCaseBadge');

let view: ReactTestRenderer;
const flat = (node: any): string =>
  typeof node === 'string' ? node : (node?.children ?? []).map(flat).join('');
function show(session: Record<string, unknown> = {}, props: Record<string, unknown> = {}) {
  act(() => {
    view = TestRenderer.create(
      <FinalizeBar
        part="actions"
        projectId="p1"
        sessionId="s1"
        session={{ id: 's1', session_mode: 'chat', acceptance_case_state: 'none', ...session }}
        ownsSession
        {...props}
      />,
    );
  });
}
const toggle = () => view.root.findAllByProps({ testID: 'case-approval-toggle' })[0];

beforeEach(() => vi.resetAllMocks());

describe('the case approval toggle beside the automation level', () => {
  it('reads Approve myself without a stored value, and saves Auto approve', async () => {
    show();
    expect(flat(toggle())).toBe('Cases: Approve myself');
    expect(toggle().props.accessibilityState.checked).toBe(false);
    const row = { id: 's1', acceptance_case_approval: 'auto' };
    mocks.updateSession.mockResolvedValue(row);
    await act(async () => toggle().props.onPress());
    expect(mocks.updateSession).toHaveBeenCalledWith('s1', { acceptance_case_approval: 'auto' });
    expect(mocks.applySessionRow).toHaveBeenCalledWith(row);
  });

  it('switches back from Auto approve', async () => {
    show({ acceptance_case_approval: 'auto' });
    expect(flat(toggle())).toBe('Cases: Auto approve');
    await act(async () => toggle().props.onPress());
    expect(mocks.updateSession).toHaveBeenCalledWith('s1', { acceptance_case_approval: 'person' });
  });

  it('is settled once the cases are approved, and open again when they are stale', () => {
    show({ acceptance_case_state: 'approved' });
    expect(toggle().props.disabled).toBe(true);
    expect(flat(toggle())).toContain('already approved');
    show({ acceptance_case_state: 'stale' });
    expect(toggle().props.disabled).toBe(false);
  });

  it.each([
    ['a session that writes no code', { session_mode: 'consult' }, {}],
    ['a read-only session', { ask_mode: 1 }, {}],
    ['a workflow project', {}, { project: { id: 'p1', mode: 'workflow' } }],
    ["someone else's session", {}, { ownsSession: false }],
  ])('is not shown in %s', (_name, session, props) => {
    show(session, props);
    expect(toggle()).toBeUndefined();
  });

  it('reports a refused change', async () => {
    show();
    mocks.updateSession.mockRejectedValue(new Error('Refused'));
    await act(async () => toggle().props.onPress());
    expect(mocks.alert).toHaveBeenCalledWith('Acceptance cases', 'Refused');
    expect(toggle().props.disabled).toBe(false);
  });
});

describe('the badge of a board card', () => {
  const badge = (state: unknown) => {
    act(() => {
      view = TestRenderer.create(<AcceptanceCaseBadge state={state} />);
    });
    return view.toJSON() && flat(view.toJSON());
  };
  it('names draft, approved and stale, and nothing else', () => {
    expect(badge('draft')).toBe('Cases: draft');
    expect(badge('approved')).toBe('Cases: approved');
    expect(badge('stale')).toBe('Cases: stale');
    for (const state of ['none', 'drafting', 'not_needed', undefined]) {
      expect(badge(state)).toBeNull();
    }
  });
});
