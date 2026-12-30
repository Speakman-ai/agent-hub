import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signalSettings, type SignalListItem } from '@shared/utils/signals';
import { api } from '../utils/api';
import SignalsPanel from './SignalsPanel';

vi.mock('../utils/api', () => ({ api: { listSignals: vi.fn(), getSession: vi.fn() } }));
const listSignals = vi.mocked(api.listSignals);
const actions = { onOpenSettings: vi.fn(), onOpenCard: vi.fn(), onOpenSession: vi.fn() };

const signal = (id: string, more: Partial<SignalListItem> = {}): SignalListItem => ({
  ...{ id, source: 'log_issue', sourceId: id, title: `Problem ${id}`, count: 1 },
  ...{ firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-01T00:00:00Z', resolvedAt: null },
  ...{ cardId: `c-${id}`, cardTitle: null, cardShortId: 7, cardColumn: 'To Do' },
  ...{ cardState: 'open', previousCardId: null, sessionId: null, heldReason: null },
  heldDetail: null,
  ...more,
});
let rows: SignalListItem[];
const show = (signals = signalSettings(null)) =>
  render(<SignalsPanel projectId="p1" project={{ signals }} {...actions} />);

beforeEach(() => {
  vi.resetAllMocks();
  rows = [];
  // Cursor: how many rows came before.
  listSignals.mockImplementation(async (_project, { limit = 50, cursor = '0' } = {}) => {
    const end = Number(cursor) + limit;
    return {
      signals: rows.slice(Number(cursor), end),
      nextCursor: end < rows.length ? String(end) : null,
      total: rows.length,
    };
  });
});
afterEach(() => vi.useRealTimers());

it('shows source, count, card, session and what held a signal back', async () => {
  rows = [
    signal('a', { count: 4, sessionId: 's1' }),
    signal('b', {
      ...{ source: 'infra_alert', cardId: null, cardState: null },
      ...{ heldReason: 'daily_limit', heldDetail: 'More text' },
    }),
  ];
  show();
  const [first, second] = await screen.findAllByTestId('signal-row');
  expect(first).toHaveTextContent('Log issueProblem aSeen 4 times');
  expect(within(first).queryByTestId('signal-held')).toBeNull();
  fireEvent.click(within(first).getByRole('button', { name: 'Card #7 · To Do' }));
  expect(actions.onOpenCard).toHaveBeenCalledWith('c-a');
  expect(second).toHaveTextContent('Infra alert');
  expect(second).toHaveTextContent('No card');
  expect(within(second).getByTestId('signal-held')).toHaveTextContent('daily card limit');
  expect(second).toHaveTextContent('More text');

  vi.mocked(api.getSession).mockResolvedValueOnce({ id: 's1', agent_id: 'dev' } as any);
  fireEvent.click(within(first).getByRole('button', { name: 'Open session' }));
  await waitFor(() => expect(actions.onOpenSession).toHaveBeenCalledWith('dev', 's1'));
  vi.mocked(api.getSession).mockRejectedValueOnce(new Error('404'));
  fireEvent.click(within(first).getByRole('button', { name: 'Open session' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('cannot be opened');
});

it('filters by source and by held', async () => {
  rows = [signal('a')];
  show();
  await screen.findByTestId('signal-row');
  expect(listSignals).toHaveBeenLastCalledWith('p1', { limit: 20 });
  fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'bug_report' } });
  fireEvent.change(screen.getByLabelText('Held back'), { target: { value: 'true' } });
  rows = [];
  await waitFor(() => expect(screen.getByTestId('signals-empty')).toHaveTextContent('filters'));
  expect(listSignals).toHaveBeenLastCalledWith('p1', {
    ...{ source: 'bug_report', held: true, limit: 20 },
  });
  fireEvent.change(screen.getByLabelText('Held back'), { target: { value: 'false' } });
  await waitFor(() =>
    expect(listSignals).toHaveBeenLastCalledWith('p1', expect.objectContaining({ held: false })),
  );
});

it('loads the next page by cursor, and keeps both pages when signals change', async () => {
  rows = Array.from({ length: 25 }, (_, n) => signal(String(n)));
  show();
  expect(await screen.findAllByTestId('signal-row')).toHaveLength(20);
  expect(screen.getByTestId('signals-total')).toHaveTextContent('20 of 25');
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(() => expect(screen.getAllByTestId('signal-row')).toHaveLength(25));
  expect(listSignals).toHaveBeenLastCalledWith('p1', { limit: 20, cursor: '20' });
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

  vi.useFakeTimers();
  rows = [signal('new'), ...rows];
  const calls = listSignals.mock.calls.length;
  const send = (name: string, projectId: string) =>
    act(async () => {
      window.dispatchEvent(new CustomEvent(name, { detail: { projectId } }));
      await vi.advanceTimersByTimeAsync(500);
    });
  await send('agenthub:signals_updated', 'p2');
  expect(listSignals).toHaveBeenCalledTimes(calls);
  await send('agenthub:signals_updated', 'p1');
  expect(screen.getAllByTestId('signal-row')).toHaveLength(25);
  expect(screen.getByText('Problem new')).toBeVisible();
  rows[0].cardColumn = 'Done';
  await send('kanban_update', 'p1');
  expect(screen.getByText('Card #7 · Done')).toBeVisible();
});

it('says that signals are off and links to the settings, or that there are none yet', async () => {
  const view = show();
  expect(await screen.findByTestId('signals-empty')).toHaveTextContent('signals are off');
  fireEvent.click(screen.getByRole('button', { name: /Turn them on/ }));
  expect(actions.onOpenSettings).toHaveBeenCalled();
  view.unmount();
  const on = signalSettings(null);
  on.sources.logIssues.fileCards = true;
  show(on);
  expect(await screen.findByTestId('signals-empty')).toHaveTextContent('No signals yet');
  expect(screen.queryByRole('button', { name: /Turn them on/ })).toBeNull();
});

it('shows a failed read and tries again', async () => {
  listSignals.mockRejectedValueOnce(new Error('No access'));
  show();
  expect(await screen.findByRole('alert')).toHaveTextContent('No access');
  rows = [signal('a')];
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByTestId('signal-row')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});
