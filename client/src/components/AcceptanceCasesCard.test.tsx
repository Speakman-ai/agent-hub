import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: {
    getAcceptanceCases: vi.fn(),
    putAcceptanceCases: vi.fn(),
    approveAcceptanceCases: vi.fn(),
    markAcceptanceCasesNotNeeded: vi.fn(),
    draftAcceptanceCases: vi.fn(),
  },
}));

import type { ReviewedCaseList } from '@shared/utils/acceptanceCaseReview';
import { api } from '../utils/api';
import { SESSION_UPDATED_WINDOW_EVENT } from '../utils/sessionUpdatedEvent';
import AcceptanceCasesCard from './AcceptanceCasesCard';

const mocked = vi.mocked(api);
const CARD = { projectId: 'p1', cardId: 'c1' };
const SESSION = { sessionId: 's1' };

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
  Object.assign(new Error(message), { status, code });

async function show(
  first: ReviewedCaseList,
  props: Partial<Parameters<typeof AcceptanceCasesCard>[0]> = {},
) {
  mocked.getAcceptanceCases.mockResolvedValue(first);
  const view = render(<AcceptanceCasesCard source={CARD} variant="card" {...props} />);
  await act(async () => {});
  return view;
}
const button = (name: string | RegExp) =>
  screen.queryByRole('button', { name }) as HTMLButtonElement;
const stateText = () => screen.getByTestId('acceptance-cases-state').textContent;
const titles = () =>
  screen.getAllByTestId('acceptance-case').map((el) => el.querySelector('span')!.textContent);
const press = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.click(button(name));
  });
};

beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
});
afterEach(cleanup);

describe('states', () => {
  it('none: the card section offers to draft or add, the chat shows nothing', async () => {
    await show(NONE);
    expect(button('Draft cases')).toBeTruthy();
    expect(button('Add case')).toBeTruthy();
    expect(button('Approve')).toBeNull();
    cleanup();
    const { container } = await show(NONE, { variant: 'chat', source: SESSION });
    expect(container.textContent).toBe('');
  });

  it('drafting: shows progress, and no approval', async () => {
    await show(list({ state: 'drafting', cases: [] }));
    expect(screen.getByRole('status').textContent).toContain('writing the cases');
    expect(button('Approve')).toBeNull();
    expect(button(/^Draft/)).toBeNull();
  });

  it('draft: lists the cases and approves the revision shown', async () => {
    await show(list());
    expect(titles()).toEqual(['First', 'Second']);
    mocked.approveAcceptanceCases.mockResolvedValue(
      list({ state: 'approved', revision: 4, decision: by('user', 'Ann') }),
    );
    await press('Approve');
    expect(mocked.approveAcceptanceCases).toHaveBeenCalledWith(CARD, { expectedRevision: 3 });
    expect(stateText()).toBe('Approved');
    expect(screen.getByTestId('acceptance-cases-decision').textContent).toContain(
      'Approved by Ann',
    );
    expect(button('Approve')).toBeNull();
  });

  it('draft without cases: proposes that nothing needs testing', async () => {
    await show(list({ cases: [], noCasesReason: 'Only a README.' }));
    expect(screen.getByText('Nothing to test: Only a README.')).toBeTruthy();
    expect(button('Approve')).toBeNull();
    mocked.markAcceptanceCasesNotNeeded.mockResolvedValue(
      list({ state: 'not_needed', revision: 4, cases: [], decision: by('user', 'Ann') }),
    );
    await press('Mark as not needed');
    await press('Mark as not needed');
    expect(mocked.markAcceptanceCasesNotNeeded).toHaveBeenCalledWith(CARD, {
      reason: 'Only a README.',
      expectedRevision: 3,
    });
    expect(stateText()).toBe('Not needed');
  });

  it('approved by the Hub: open in the chat, labelled auto-approved and editable', async () => {
    await show(list({ state: 'approved', decision: by('auto') }), {
      variant: 'chat',
      source: SESSION,
    });
    expect(stateText()).toBe('Auto-approved');
    expect(titles()).toEqual(['First', 'Second']);
    expect(button('Edit: First').disabled).toBe(false);
  });

  it.each([
    ['cases_edited', 'edited after they were approved'],
    ['description_changed', "card's description changed"],
  ] as const)('stale because of %s', async (staleReason, text) => {
    await show(list({ state: 'stale', staleReason }));
    expect(screen.getByTestId('acceptance-cases-stale').textContent).toContain(text);
    expect(button('Approve')).toBeTruthy();
  });

  it('not needed: who decided and why', async () => {
    await show(
      list({ state: 'not_needed', cases: [], noCasesReason: 'Docs only', decision: by('auto') }),
    );
    expect(screen.getByText('Reason: Docs only')).toBeTruthy();
    expect(screen.getByTestId('acceptance-cases-decision').textContent).toContain(
      'Marked as not needed automatically',
    );
    expect(button('Mark as not needed')).toBeNull();
  });

  it('draftError is shown', async () => {
    await show({ ...NONE, draftError: 'The agent did not answer' });
    expect(screen.getByTestId('acceptance-cases-draft-error').textContent).toBe(
      'Drafting failed: The agent did not answer',
    );
  });

  it('draftError of an earlier attempt is not shown while the next one runs', async () => {
    await show({ ...NONE, state: 'drafting', draftError: 'The agent did not answer' });
    expect(screen.queryByTestId('acceptance-cases-draft-error')).toBeNull();
  });

  it('hides every action from someone who may not change the list', async () => {
    await show(list(), { canEdit: false });
    expect(titles()).toEqual(['First', 'Second']);
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('says when the list cannot be loaded, and tries again', async () => {
    mocked.getAcceptanceCases.mockRejectedValueOnce(new Error('offline'));
    render(<AcceptanceCasesCard source={CARD} variant="card" />);
    await screen.findByText(/offline/);
    mocked.getAcceptanceCases.mockResolvedValue(list());
    await press('Try again');
    expect(titles()).toEqual(['First', 'Second']);
  });
});

describe('editing', () => {
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it('sends the whole list for an edit, a new case, a move and a removal', async () => {
    await show(list());
    mocked.putAcceptanceCases.mockImplementation(async () => list());
    const sent = () => {
      const { cases, expectedRevision } = mocked.putAcceptanceCases.mock.lastCall![1];
      expect(expectedRevision).toBe(3);
      return cases.map((c) => [c.id, c.title]);
    };

    await press('Edit: First');
    expect(button('Approve').disabled).toBe(true);
    type('Title', 'Changed');
    await press('Save case');
    expect(sent()).toEqual([
      ['a', 'Changed'],
      ['b', 'Second'],
    ]);
    expect(screen.queryByTestId('acceptance-case-form')).toBeNull();

    await press('Add case');
    expect(button('Save case').disabled).toBe(true);
    type('Title', 'Third');
    type('Steps', 'Click');
    type('Expected result', 'Works');
    type('Screen size', 'phone');
    await press('Save case');
    expect(sent()).toEqual([
      ['a', 'First'],
      ['b', 'Second'],
      [undefined, 'Third'],
    ]);
    expect(mocked.putAcceptanceCases.mock.lastCall![1].cases[2].screenSize).toBe('phone');

    await press('Move down: First');
    expect(sent().map(([id]) => id)).toEqual(['b', 'a']);
    await press('Remove: First');
    expect(sent().map(([id]) => id)).toEqual(['b']);
  });

  it('does not remove the only case', async () => {
    await show(list({ cases: [item('a', 'First')] }));
    expect(button('Remove: First').disabled).toBe(true);
  });

  it('on a revision conflict shows the latest list, keeps the text, and saves on top of it', async () => {
    await show(list());
    await press('Edit: First');
    type('Title', 'Mine');
    const theirs = list({ revision: 7, cases: [item('a', 'First'), item('c', 'Theirs')] });
    mocked.getAcceptanceCases.mockResolvedValue(theirs);
    mocked.putAcceptanceCases.mockRejectedValueOnce(fail(409, 'revision_conflict'));
    await press('Save case');
    expect(screen.getByTestId('acceptance-cases-notice').textContent).toContain(
      'Someone changed this list',
    );
    expect(titles()).toEqual(['Theirs']);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Mine');

    mocked.putAcceptanceCases.mockResolvedValue({ ...theirs, revision: 8 });
    await press('Save case');
    const body = mocked.putAcceptanceCases.mock.lastCall![1];
    expect(body.expectedRevision).toBe(7);
    expect(body.cases.map((c) => c.title)).toEqual(['Mine', 'Theirs']);
    expect(screen.queryByTestId('acceptance-cases-notice')).toBeNull();
  });

  it("does not overwrite someone's change that arrived while a case was open", async () => {
    await show(list());
    await press('Edit: First');
    mocked.getAcceptanceCases.mockResolvedValue(list({ revision: 5 }));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('kanban_update', { detail: { projectId: 'p1' } }));
    });
    mocked.putAcceptanceCases.mockRejectedValue(fail(409, 'revision_conflict'));
    await press('Save case');
    expect(mocked.putAcceptanceCases.mock.lastCall![1].expectedRevision).toBe(3);
  });

  it("shows the server's reason when a change is refused", async () => {
    await show(list());
    mocked.approveAcceptanceCases.mockRejectedValue(
      fail(409, 'illegal_state', 'There is no draft to approve (state: drafting).'),
    );
    mocked.getAcceptanceCases.mockResolvedValue(list({ state: 'drafting', revision: 4 }));
    await press('Approve');
    expect(screen.getByTestId('acceptance-cases-notice').textContent).toContain(
      'There is no draft to approve',
    );
    expect(stateText()).toBe('Drafting');
  });
});

describe('drafting', () => {
  it('starts a draft', async () => {
    await show(NONE);
    mocked.draftAcceptanceCases.mockResolvedValue(
      list({ state: 'drafting', revision: 1, cases: [] }),
    );
    await press('Draft cases');
    expect(mocked.draftAcceptanceCases).toHaveBeenCalledWith(CARD, { expectedRevision: 0 });
    expect(stateText()).toBe('Drafting');
  });

  it('asks before it replaces an approved list', async () => {
    await show(list({ state: 'approved', decision: by('user', 'Ann') }));
    mocked.draftAcceptanceCases.mockRejectedValue(fail(409, 'approved_needs_confirmation'));
    await press('Draft cases again');
    const ask = within(screen.getByTestId('acceptance-cases-confirm-redraft'));
    fireEvent.click(ask.getByText('Keep this list'));
    expect(screen.queryByTestId('acceptance-cases-confirm-redraft')).toBeNull();
    expect(mocked.draftAcceptanceCases).toHaveBeenCalledTimes(1);

    await press('Draft cases again');
    mocked.draftAcceptanceCases.mockResolvedValue(list({ state: 'drafting', revision: 4 }));
    await press('Draft again');
    expect(mocked.draftAcceptanceCases).toHaveBeenLastCalledWith(CARD, {
      replaceApproved: true,
      expectedRevision: 3,
    });
    expect(stateText()).toBe('Drafting');
  });

  it('says so when the Hub cannot draft', async () => {
    await show(NONE);
    mocked.draftAcceptanceCases.mockRejectedValue(fail(404));
    await press('Draft cases');
    expect(screen.getByText('Drafting is not available yet.')).toBeTruthy();
    expect(button('Draft cases').disabled).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('live updates', () => {
  it('reads the list again on events of its own session only', async () => {
    await show(list(), { variant: 'chat', source: SESSION });
    const emit = (id: string) =>
      act(async () => {
        window.dispatchEvent(
          new CustomEvent(SESSION_UPDATED_WINDOW_EVENT, { detail: { session: { id } } }),
        );
      });
    mocked.getAcceptanceCases.mockResolvedValue(
      list({ state: 'approved', revision: 4, decision: by('user', 'Ann') }),
    );
    await emit('other');
    expect(stateText()).toBe('Waiting for approval');
    await emit('s1');
    expect(stateText()).toBe('Approved');
  });

  it('ignores an answer older than the list shown', async () => {
    await show(list({ revision: 5 }));
    mocked.getAcceptanceCases.mockResolvedValue(list({ revision: 4, cases: [item('z', 'Old')] }));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('agenthub:ws_reconnected'));
    });
    expect(titles()).toEqual(['First', 'Second']);
  });
});

it('folds in the chat, and stays folded until the state changes', async () => {
  const props = { variant: 'chat', source: SESSION } as const;
  await show(list(), props);
  await press(/^Acceptance cases/);
  expect(screen.queryAllByTestId('acceptance-case')).toEqual([]);
  cleanup();
  await show(list(), props);
  expect(screen.queryAllByTestId('acceptance-case')).toEqual([]);
  cleanup();
  await show(list({ state: 'stale', staleReason: 'cases_edited' }), props);
  await waitFor(() => expect(titles()).toEqual(['First', 'Second']));
});
