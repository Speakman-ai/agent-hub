import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewedCaseList } from '@shared/utils/acceptanceCaseReview';
import { qaScreenSizeLabel } from '@shared/utils/qaScreenSize';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}
const mocks = vi.hoisted(() => ({
  api: {
    getAcceptanceCases: vi.fn(),
    putAcceptanceCases: vi.fn(),
    approveAcceptanceCases: vi.fn(),
    markAcceptanceCasesNotNeeded: vi.fn(),
    draftAcceptanceCases: vi.fn(),
  },
  alert: vi.fn(),
  app: { connected: true },
}));
vi.mock('react-native', () => ({
  ...Object.fromEntries(
    [
      'ActivityIndicator',
      'KeyboardAvoidingView',
      'Modal',
      'SafeAreaView',
      'ScrollView',
      'Text',
      'TextInput',
      'TouchableOpacity',
      'View',
    ].map((name) => [name, nativeHost(name)]),
  ),
  Alert: { alert: mocks.alert },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: any) => styles },
}));
vi.mock('lucide-react-native', () => ({
  ...Object.fromEntries(
    [
      'ArrowDown',
      'ArrowUp',
      'ChevronDown',
      'ChevronRight',
      'ClipboardCheck',
      'Pencil',
      'Trash2',
    ].map((name) => [name, () => null]),
  ),
}));
vi.mock('../utils/api', () => ({ api: mocks.api }));
vi.mock('../context/AppContext', () => ({ useApp: () => mocks.app }));

const { default: AcceptanceCasesCard } = await import('./AcceptanceCasesCard');
const { caseListEvents } = await import('../utils/caseListEvents');

const { api } = mocks;
const CARD = { projectId: 'p1', cardId: 'c1' };
let sessions = 0;
/** Each its own session: the fold is remembered per session. */
const newSession = () => ({ sessionId: `s${++sessions}` });

const item = (id: string, title: string) => ({
  id,
  title,
  steps: `Steps of ${title}`,
  expected: `Result of ${title}`,
  screenSize: 'desktop' as const,
  featureId: null,
  covers: null,
});
const list = (over: Partial<ReviewedCaseList> = {}): ReviewedCaseList => ({
  state: 'draft',
  planId: 'plan',
  projectId: 'p1',
  cardId: 'c1',
  sessionId: null,
  revision: 3,
  cases: [item('a', 'First'), item('b', 'Second')],
  decision: null,
  noCasesReason: null,
  staleReason: null,
  staleAt: null,
  updatedAt: null,
  ...over,
});
const NONE = list({ state: 'none', planId: null, revision: 0, cases: [] });
const by = (who: 'user' | 'auto', userName: string | null = null) => ({
  by: who,
  userId: null,
  userName,
  at: '2026-01-02T03:04:05Z',
});
const fail = (status: number, code?: string, message = 'refused') =>
  Object.assign(new Error(`${status}: ${message}`), { status, code });

let view: ReactTestRenderer;
type Props = Parameters<typeof AcceptanceCasesCard>[0];
const element = (props: Partial<Props>) => (
  <AcceptanceCasesCard source={CARD} variant="card" {...props} />
);
async function show(first: ReviewedCaseList, props: Partial<Props> = {}) {
  api.getAcceptanceCases.mockResolvedValue(first);
  await act(async () => {
    view = TestRenderer.create(element(props));
  });
}
const flat = (node: any): string =>
  typeof node === 'string' ? node : (node?.children ?? []).map(flat).join('');
const all = (id: string) =>
  view.root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
const text = (id: string) => {
  const found = all(id);
  return found.length ? flat(found[0]) : null;
};
const titles = () => all('acceptance-case-title').map(flat);
const button = (label: string) =>
  view.root.findAll(
    (n) => (n.type as unknown) === 'TouchableOpacity' && n.props.accessibilityLabel === label,
  )[0]?.props;
const press = (label: string) => act(async () => button(label).onPress());
const input = (label: string) =>
  view.root.findAll(
    (n) => (n.type as unknown) === 'TextInput' && n.props.accessibilityLabel === label,
  )[0]?.props;
const type = (label: string, value: string) => act(async () => input(label).onChangeText(value));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.app.connected = true;
});

describe('states', () => {
  it('none: the card section offers to draft or add, the chat shows nothing', async () => {
    await show(NONE);
    expect(button('Draft cases')).toBeTruthy();
    expect(button('Add case')).toBeTruthy();
    expect(button('Approve')).toBeUndefined();
    await show(NONE, { variant: 'chat', source: newSession() });
    expect(view.toJSON()).toBeNull();
  });

  it('drafting: shows progress, no approval, and not the failure of the last draft', async () => {
    await show(list({ state: 'drafting', cases: [], draftError: 'The agent did not answer' }));
    expect(text('acceptance-cases-drafting')).toContain('writing the cases');
    expect(text('acceptance-cases-draft-error')).toBeNull();
    expect(button('Approve')).toBeUndefined();
    expect(button('Draft cases again')).toBeUndefined();
  });

  it('drafting over an approved list: keeps showing the cases and the decision', async () => {
    await show(list({ state: 'drafting', decision: by('user', 'Ann') }));
    expect(titles()).toEqual(['First', 'Second']);
    expect(text('acceptance-cases-decision')).toContain('Approved by Ann');
  });

  it('draft: lists the cases and approves the revision shown', async () => {
    await show(list());
    expect(text('acceptance-cases-state')).toBe('Waiting for approval');
    expect(titles()).toEqual(['First', 'Second']);
    api.approveAcceptanceCases.mockResolvedValue(
      list({ state: 'approved', revision: 4, decision: by('user', 'Ann') }),
    );
    await press('Approve');
    expect(api.approveAcceptanceCases).toHaveBeenCalledWith(CARD, { expectedRevision: 3 });
    expect(text('acceptance-cases-state')).toBe('Approved');
    expect(text('acceptance-cases-decision')).toContain('Approved by Ann');
    expect(button('Approve')).toBeUndefined();
  });

  it('draft without cases: proposes that nothing needs testing', async () => {
    await show(list({ cases: [], noCasesReason: 'Only a README.' }));
    expect(text('acceptance-cases-reason')).toBe('Nothing to test: Only a README.');
    expect(button('Approve')).toBeUndefined();
    api.markAcceptanceCasesNotNeeded.mockResolvedValue(
      list({ state: 'not_needed', revision: 4, cases: [], decision: by('user', 'Ann') }),
    );
    await press('Mark as not needed');
    expect(input('Why no cases are needed (optional)').value).toBe('Only a README.');
    const submit = view.root
      .findByProps({ testID: 'acceptance-case-form' })
      .findAllByProps({ accessibilityLabel: 'Mark as not needed' })[0];
    await act(async () => submit.props.onPress());
    expect(api.markAcceptanceCasesNotNeeded).toHaveBeenCalledWith(CARD, {
      reason: 'Only a README.',
      expectedRevision: 3,
    });
    expect(text('acceptance-cases-state')).toBe('Not needed');
    expect(all('acceptance-case-form')).toEqual([]);
  });

  it('approved by the Hub: open in the chat, labelled auto-approved and editable', async () => {
    await show(list({ state: 'approved', decision: by('auto') }), {
      variant: 'chat',
      source: newSession(),
    });
    expect(text('acceptance-cases-state')).toBe('Auto-approved');
    expect(text('acceptance-cases-decision')).toContain('Approved automatically');
    expect(titles()).toEqual(['First', 'Second']);
    expect(button('Edit: First').disabled).toBe(false);
  });

  it.each([
    ['cases_edited', 'edited after they were approved'],
    ['description_changed', "card's description changed"],
  ] as const)('stale because of %s', async (staleReason, reason) => {
    await show(list({ state: 'stale', staleReason }));
    expect(text('acceptance-cases-stale')).toContain(reason);
    expect(button('Approve')).toBeTruthy();
  });

  it('not needed: who decided and why', async () => {
    await show(
      list({ state: 'not_needed', cases: [], noCasesReason: 'Docs only', decision: by('auto') }),
    );
    expect(text('acceptance-cases-reason')).toBe('Reason: Docs only');
    expect(text('acceptance-cases-decision')).toContain('Marked as not needed automatically');
    expect(button('Mark as not needed')).toBeUndefined();
  });

  it('shows why the last draft failed', async () => {
    await show({ ...NONE, draftError: 'The agent did not answer' });
    expect(text('acceptance-cases-draft-error')).toBe('Drafting failed: The agent did not answer');
  });

  it('hides every action from someone who may not change the list', async () => {
    await show(list(), { canEdit: false });
    expect(titles()).toEqual(['First', 'Second']);
    expect(view.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity')).toEqual([]);
  });

  it('says when the list cannot be loaded, and tries again', async () => {
    api.getAcceptanceCases.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      view = TestRenderer.create(element({}));
    });
    expect(text('acceptance-cases-error')).toContain('offline');
    api.getAcceptanceCases.mockResolvedValue(list());
    await press('Try again');
    expect(titles()).toEqual(['First', 'Second']);
  });
});

describe('editing', () => {
  const sent = () => {
    const { cases, expectedRevision } = api.putAcceptanceCases.mock.lastCall![1];
    expect(expectedRevision).toBe(3);
    return cases.map((c: any) => [c.id, c.title]);
  };

  it('sends the whole list for an edit, a new case, a move and a removal', async () => {
    await show(list());
    api.putAcceptanceCases.mockImplementation(async () => list());

    await press('Edit: First');
    await type('Title', 'Changed');
    await press('Save case');
    expect(sent()).toEqual([
      ['a', 'Changed'],
      ['b', 'Second'],
    ]);
    expect(all('acceptance-case-form')).toEqual([]);

    await press('Add case');
    expect(button('Save case').disabled).toBe(true);
    await type('Title', 'Third');
    await type('Steps', 'Tap');
    await type('Expected result', 'Works');
    await press(qaScreenSizeLabel('phone'));
    await press('Save case');
    expect(sent()).toEqual([
      ['a', 'First'],
      ['b', 'Second'],
      [undefined, 'Third'],
    ]);
    expect(api.putAcceptanceCases.mock.lastCall![1].cases[2].screenSize).toBe('phone');

    await press('Move down: First');
    expect(sent().map(([id]: string[]) => id)).toEqual(['b', 'a']);
    await press('Remove: First');
    expect(sent().map(([id]: string[]) => id)).toEqual(['b']);
  });

  it('does not remove the only case, and says what to do instead', async () => {
    await show(list({ cases: [item('a', 'First')] }));
    await press('Remove: First');
    expect(api.putAcceptanceCases).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith(
      'This is the only case',
      'A list needs at least one case. Mark it as not needed instead.',
    );
  });

  it('on a revision conflict shows the latest list, keeps the text, and saves on top of it', async () => {
    await show(list());
    await press('Edit: First');
    await type('Title', 'Mine');
    const theirs = list({ revision: 7, cases: [item('a', 'First'), item('c', 'Theirs')] });
    api.getAcceptanceCases.mockResolvedValue(theirs);
    api.putAcceptanceCases.mockRejectedValueOnce(fail(409, 'revision_conflict'));
    await press('Save case');
    // Said in the sheet, which covers the list.
    expect(all('acceptance-cases-notice')).toHaveLength(1);
    expect(text('acceptance-case-form')).toContain('Someone changed this list');
    expect(titles()).toEqual(['First', 'Theirs']);
    expect(input('Title').value).toBe('Mine');

    api.putAcceptanceCases.mockResolvedValue({ ...theirs, revision: 8 });
    await press('Save case');
    const body = api.putAcceptanceCases.mock.lastCall![1];
    expect(body.expectedRevision).toBe(7);
    expect(body.cases.map((c: any) => c.title)).toEqual(['Mine', 'Theirs']);
    expect(text('acceptance-cases-notice')).toBeNull();
  });

  it("does not overwrite someone's change that arrived while a case was open", async () => {
    await show(list());
    await press('Edit: First');
    api.getAcceptanceCases.mockResolvedValue(list({ revision: 5 }));
    await act(async () => caseListEvents.emit({ type: 'kanban_update', projectId: 'p1' }));
    api.putAcceptanceCases.mockRejectedValue(fail(409, 'revision_conflict'));
    await press('Save case');
    expect(api.putAcceptanceCases.mock.lastCall![1].expectedRevision).toBe(3);
  });
});

describe('drafting', () => {
  it('asks before it replaces an approved list', async () => {
    await show(list({ state: 'approved', decision: by('user', 'Ann') }));
    api.draftAcceptanceCases.mockRejectedValue(fail(409, 'approved_needs_confirmation'));
    await press('Draft cases again');
    await press('Keep this list');
    expect(all('acceptance-cases-confirm-redraft')).toEqual([]);
    expect(api.draftAcceptanceCases).toHaveBeenCalledTimes(1);

    await press('Draft cases again');
    api.draftAcceptanceCases.mockResolvedValue(list({ state: 'drafting', revision: 4 }));
    await press('Draft again');
    expect(api.draftAcceptanceCases).toHaveBeenLastCalledWith(CARD, {
      replaceApproved: true,
      expectedRevision: 3,
    });
    expect(text('acceptance-cases-state')).toBe('Drafting');
  });

  it('says so when the Hub cannot draft', async () => {
    await show(NONE);
    api.draftAcceptanceCases.mockRejectedValue(fail(404));
    await press('Draft cases');
    expect(text('acceptance-cases-actions')).toContain('Drafting is not available yet.');
    expect(button('Draft cases').disabled).toBe(true);
    expect(text('acceptance-cases-notice')).toBeNull();
  });
});

it('folds in the chat, and stays folded until the state changes', async () => {
  const props = { variant: 'chat', source: newSession() } as const;
  await show(list(), props);
  await press('Acceptance cases, Waiting for approval');
  expect(titles()).toEqual([]);
  act(() => view.unmount());
  await show(list(), props);
  expect(titles()).toEqual([]);
  act(() => view.unmount());
  await show(list({ state: 'stale', staleReason: 'cases_edited' }), props);
  expect(titles()).toEqual(['First', 'Second']);
});
