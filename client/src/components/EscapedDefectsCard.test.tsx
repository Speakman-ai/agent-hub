import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../utils/api', () => ({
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

import type { CardEscapedDefects, EscapedDefectLink } from '@shared/utils/escapedDefects';
import { api } from '../utils/api';
import EscapedDefectsCard from './EscapedDefectsCard';

const mocked = vi.mocked(api);
const link = (over: Partial<EscapedDefectLink> = {}): EscapedDefectLink => ({
  id: 'l1',
  projectId: 'p1',
  defect: {
    ...{ kind: 'signal_card', id: 's', title: 'Log issue: Boom', firstSeenAt: '2026-01-02T00:00Z' },
    ...{ cardId: 'fix', cardTitle: 'Log issue: Boom', cardShortId: 9 },
  },
  cause: {
    ...{ cardId: 'cause', cardTitle: 'Add payments', cardShortId: 4, prUrl: null },
    ...{ finalizeRunId: null, sessionId: null, agentId: null, mergedAt: null },
  },
  ...{ matchedBy: 'release_path', confidence: 'high', state: 'unconfirmed' },
  ...{ decidedByName: null, decidedAt: null, createdAt: '2026-01-02T00:00Z' },
  ...over,
});
const CARDS = [
  { id: 'cause', title: 'Add payments', short_id: 4 },
  { id: 'fix', title: 'Log issue: Boom', short_id: 9 },
  { id: 'other', title: 'Change prices', short_id: 5 },
  { id: 'last', title: 'Show hours', short_id: 6 },
];
const onOpenCard = vi.fn();

async function show(sides: {
  suspectedCauses?: EscapedDefectLink[];
  escapedDefects?: EscapedDefectLink[];
  proposedCase?: CardEscapedDefects['proposedCase'];
}) {
  mocked.getCardEscapedDefects.mockResolvedValue({
    suspectedCauses: [],
    escapedDefects: [],
    proposedCase: null,
    ...sides,
  });
  render(<EscapedDefectsCard projectId="p1" cardId="fix" onOpenCard={onOpenCard} />);
  await act(async () => {});
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.getBoardCards.mockResolvedValue(CARDS);
});
afterEach(cleanup);

it('shows nothing on a card without links, or on a Hub that does not know them', async () => {
  await show({});
  expect(screen.queryByTestId('escaped-defects')).toBeNull();
  cleanup();
  mocked.getCardEscapedDefects.mockRejectedValue(new Error('Not found'));
  render(<EscapedDefectsCard projectId="p1" cardId="fix" onOpenCard={onOpenCard} />);
  await act(async () => {});
  expect(screen.queryByTestId('escaped-defects')).toBeNull();
});

it('names the suspected cause, how it was matched and how sure that is, and opens it', async () => {
  await show({ suspectedCauses: [link()] });
  expect(screen.getByText('Suspected cause')).toBeTruthy();
  expect(
    screen.getByText('High confidence: it was in the release and changed the same file.'),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '#4 Add payments' }));
  await waitFor(() => expect(onOpenCard).toHaveBeenCalledWith(CARDS[0]));
});

it('names the escaped defect on the merged card, also one without a card', async () => {
  const rollback = link({
    ...{ id: 'l2', matchedBy: 'rollback', confidence: 'medium' },
    defect: {
      ...{ kind: 'rollback', id: 'd', title: 'Rollback of production', firstSeenAt: '' },
      ...{ cardId: null, cardTitle: null, cardShortId: null },
    },
  });
  await show({ escapedDefects: [link(), rollback] });
  expect(screen.getByText('Escaped defect')).toBeTruthy();
  expect(screen.getByRole('button', { name: '#9 Log issue: Boom' })).toBeTruthy();
  expect(screen.getByText('Rollback of production')).toBeTruthy();
  expect(
    screen.getByText('Rollback. Medium confidence: the release it was in was rolled back.'),
  ).toBeTruthy();
});

it('confirms, removes and brings back a link', async () => {
  await show({ suspectedCauses: [link()] });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(mocked.confirmEscapedDefect).toHaveBeenCalledWith('p1', 'fix', 'l1'));
  const removed = link({ state: 'removed', decidedByName: 'ana' });
  mocked.getCardEscapedDefects.mockResolvedValue({
    suspectedCauses: [removed],
    escapedDefects: [],
    proposedCase: null,
  });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove' }).hasAttribute('disabled')).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(mocked.removeEscapedDefect).toHaveBeenCalledWith('p1', 'fix', 'l1'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy());
  expect(screen.getByText(/Removed by ana\./)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Change cause' })).toBeNull();
});

it('changes the cause to a card found by its number, and says when that fails', async () => {
  mocked.changeEscapedDefectCause.mockRejectedValueOnce(new Error('Not allowed'));
  await show({ suspectedCauses: [link()] });
  fireEvent.click(screen.getByRole('button', { name: 'Change cause' }));
  const search = screen.getByLabelText('Search the card that caused it');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '#5 Change prices' })).toBeTruthy(),
  );
  // Neither the card itself nor the cause it has.
  expect(screen.getAllByRole('button', { name: /^#\d/ })).toHaveLength(3);
  fireEvent.change(search, { target: { value: '#6' } });
  expect(screen.queryByRole('button', { name: '#5 Change prices' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '#6 Show hours' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not allowed'));
  fireEvent.click(screen.getByRole('button', { name: '#6 Show hours' }));
  await waitFor(() => expect(screen.queryByLabelText('Search the card that caused it')).toBeNull());
  expect(mocked.changeEscapedDefectCause).toHaveBeenLastCalledWith('p1', 'fix', 'l1', 'last');
});

it('offers a proposed case that waits for a person', async () => {
  const proposedCase = { linkId: 'l1', title: 'Not again', steps: '1. Pay', expected: 'Paid' };
  await show({ suspectedCauses: [link()], proposedCase });
  expect(screen.getByTestId('proposed-defect-case').textContent).toContain('Not again');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() =>
    expect(mocked.dismissProposedDefectCase).toHaveBeenCalledWith('p1', 'fix', 'l1'),
  );
  const add = screen.getByRole('button', { name: 'Add to acceptance cases' });
  await waitFor(() => expect(add.hasAttribute('disabled')).toBe(false));
  mocked.getCardEscapedDefects.mockResolvedValue({
    ...{ suspectedCauses: [link()], escapedDefects: [], proposedCase: null },
  });
  fireEvent.click(add);
  await waitFor(() => expect(screen.queryByTestId('proposed-defect-case')).toBeNull());
  expect(mocked.addProposedDefectCase).toHaveBeenCalledWith('p1', 'fix', 'l1');
});

it('reads again when the board changes', async () => {
  await show({});
  mocked.getCardEscapedDefects.mockResolvedValue({
    suspectedCauses: [link()],
    escapedDefects: [],
    proposedCase: null,
  });
  act(() => {
    window.dispatchEvent(new CustomEvent('kanban_update', { detail: { projectId: 'p2' } }));
  });
  expect(mocked.getCardEscapedDefects).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(new CustomEvent('kanban_update', { detail: { projectId: 'p1' } }));
  });
  await waitFor(() => expect(screen.getByText('Suspected cause')).toBeTruthy());
});
