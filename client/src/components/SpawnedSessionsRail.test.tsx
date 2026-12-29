import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SpawnedSessionsRail, {
  SPAWNED_SESSION_WS_EVENT,
  orchestrateStageSummary,
} from './SpawnedSessionsRail';
import { orchestrateLaunch } from '../utils/orchestrateLaunchSettings';

const getSpawnedSessions = vi.fn();
const getOrchestrateLaunch = vi.fn();
const putOrchestrateLaunch = vi.fn();
const getBoard = vi.fn();

vi.mock('../utils/api', () => ({
  api: {
    getSpawnedSessions: (...args: unknown[]) => getSpawnedSessions(...args),
    getOrchestrateLaunch: (...args: unknown[]) => getOrchestrateLaunch(...args),
    putOrchestrateLaunch: (...args: unknown[]) => putOrchestrateLaunch(...args),
    getBoard: (...args: unknown[]) => getBoard(...args),
  },
}));

const launchSnapshot = (mode: string, autoStart: boolean, revision: number) => ({
  settings: { mode, autoStart, configured: revision > 0, revision },
  launched: [],
  cancelled: [],
  pending: [],
});

const parent = { id: 'parent-1', name: 'Project chat', agent_id: 'agent-1' };

beforeEach(() => {
  getSpawnedSessions.mockReset();
  getBoard.mockReset().mockResolvedValue({ cards: [], columns: [], phases: [] });
  getOrchestrateLaunch.mockReset().mockResolvedValue(launchSnapshot('manual', false, 0));
  putOrchestrateLaunch.mockReset();
  orchestrateLaunch.resetForTests();
  localStorage.clear();
  getSpawnedSessions.mockResolvedValue({
    parent,
    sessions: [
      {
        id: 'child-1',
        name: 'Fix login',
        agent_id: 'agent-2',
        state: 'working',
        updated_at: '2026-11-12 12:00:00',
        last_turn_error: null,
      },
    ],
  });
});

describe('orchestrateStageSummary', () => {
  it('names running work and work that needs you', () => {
    expect(
      orchestrateStageSummary({
        sessions: [
          { id: 'a', attention: 'live' },
          { id: 'b', attention: 'live' },
          { id: 'c', attention: 'needs' },
        ],
        activeSessionId: 'parent',
        parentSessionId: 'parent',
      }),
    ).toBe('2 running · 1 needs you');
  });

  it('says when the open worker is the only one still going', () => {
    expect(
      orchestrateStageSummary({
        sessions: [
          { id: 'child', attention: 'live' },
          { id: 'parked', attention: 'idle' },
        ],
        activeSessionId: 'child',
        parentSessionId: 'parent',
      }),
    ).toBe('This session is running');
  });
});

describe('SpawnedSessionsRail', () => {
  it('renders spawned sessions and opens the one that is clicked', async () => {
    const onOpenSession = vi.fn();
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        agents={[{ id: 'agent-2', name: 'Docs' }]}
        onOpenSession={onOpenSession}
      />,
    );
    expect(await screen.findByText('Fix login')).toBeTruthy();
    expect(screen.getByTestId('spawned-session-status-child-1')).toHaveTextContent('Working');
    expect(screen.getByTestId('spawned-session-state-child-1')).toHaveAttribute(
      'data-session-state',
      'working',
    );
    expect(screen.getByText('· Docs')).toBeTruthy();
    fireEvent.click(screen.getByTestId('spawned-session-child-1'));
    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'child-1',
        agent_id: 'agent-2',
        spawned_from_session_id: 'parent-1',
      }),
    );
  });

  it('shows a passed run in the landing line as waiting to land, then its real phase', async () => {
    getSpawnedSessions.mockResolvedValue({
      parent,
      sessions: [
        {
          id: 'child-1',
          name: 'Fix login',
          agent_id: 'agent-2',
          state: 'waiting_to_land',
          finalize_status: 'running',
          finalize_phase: 'waiting_to_land',
          updated_at: '2026-11-12 12:00:00',
          last_turn_error: null,
        },
      ],
    });
    const rail = (live: Record<string, string>) => (
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        finalizeStatusBySession={live}
        onOpenSession={vi.fn()}
      />
    );
    const view = render(rail({}));
    const status = await screen.findByTestId('spawned-session-status-child-1');
    expect(status).toHaveTextContent('Waiting to land');
    view.rerender(rail({ 'child-1': 'running_qa' }));
    expect(status).toHaveTextContent('Running QA');
    view.rerender(rail({ 'child-1': 'waiting_to_land' }));
    expect(status).toHaveTextContent('Waiting to land');
  });

  it('prefers a live working signal over a waiting seed, like the session list', async () => {
    getSpawnedSessions.mockResolvedValue({
      parent,
      sessions: [
        {
          id: 'child-1',
          name: 'Fix login',
          agent_id: 'agent-2',
          state: 'waiting_for_user_input',
          updated_at: '2026-11-12 12:00:00',
          last_turn_error: null,
        },
      ],
    });
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        activeTaskSessionIds={{ 'child-1': true }}
        onOpenSession={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('spawned-session-status-child-1')).toHaveTextContent(
      'Working',
    );
    expect(screen.getByTestId('spawned-session-state-child-1')).toHaveAttribute(
      'data-session-state',
      'working',
    );
  });

  it('shows the empty copy and a way back to the parent chat', async () => {
    getSpawnedSessions.mockResolvedValue({ parent, sessions: [] });
    const onOpenSession = vi.fn();
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="child-9"
        agents={[]}
        onOpenSession={onOpenSession}
      />,
    );
    expect(await screen.findByText('Spawned sessions will show up here.')).toBeTruthy();
    fireEvent.click(screen.getByTestId('spawned-sessions-back'));
    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'parent-1', agent_id: 'agent-1' }),
    );
  });

  it('shows a Server Agent channel only its work in progress, as chips worded by activity', async () => {
    getSpawnedSessions.mockResolvedValue({
      parent,
      sessions: [{ id: 'old-1', name: 'Finished consult', agent_id: 'agent-2', state: 'idle' }],
      archived: [{ id: 'gone-1', name: 'Closed run', agent_id: 'agent-1', deleted_at: 'x' }],
    });
    const onOpenSession = vi.fn();
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        channelMode
        onOpenSession={onOpenSession}
      />,
    );
    await waitFor(() => expect(getSpawnedSessions).toHaveBeenCalled());
    // Finished and closed work is not listed, so the strip is absent.
    expect(screen.queryByTestId('spawned-sessions-rail')).toBeNull();
    expect(getOrchestrateLaunch).not.toHaveBeenCalled();

    const send = (detail: unknown) =>
      act(() => {
        window.dispatchEvent(new CustomEvent(SPAWNED_SESSION_WS_EVENT, { detail }));
      });
    send({
      type: 'session_created',
      session: {
        id: 'worker-1',
        name: 'Send the invoice',
        agent_id: 'agent-1',
        state: 'working',
        spawned_from_session_id: 'parent-1',
      },
    });
    expect(await screen.findByText('Send the invoice')).toBeTruthy();
    expect(screen.getByTestId('spawned-session-status-worker-1')).toHaveTextContent('Working');
    expect(screen.queryByText('Finished consult')).toBeNull();
    expect(screen.queryByText('Closed run')).toBeNull();
    expect(screen.queryByTestId('orchestrate-default-build')).toBeNull();
    expect(screen.queryByTestId('spawned-sessions-live-summary')).toBeNull();

    send({
      type: 'session-event',
      sessionId: 'worker-1',
      event: { type: 'tool_use', id: 't1', tool: 'WebFetch', input: {} },
    });
    expect(screen.getByTestId('spawned-session-status-worker-1')).toHaveTextContent(
      'Reading a page',
    );
    // A result says nothing new: the label stays.
    send({
      type: 'session-event',
      sessionId: 'worker-1',
      event: { type: 'tool_result', id: 't1' },
    });
    expect(screen.getByTestId('spawned-session-status-worker-1')).toHaveTextContent(
      'Reading a page',
    );

    fireEvent.click(screen.getByTestId('spawned-session-worker-1'));
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'worker-1' }));

    // A real project session that reports to the channel gets a chip too.
    send({
      type: 'hub_relay_session',
      sessionId: 'build-1',
      session: {
        id: 'build-1',
        name: 'Add dark mode',
        agent_id: 'agent-2',
        state: 'working',
        relay_parent_session_id: 'parent-1',
      },
    });
    expect(await screen.findByText('Add dark mode')).toBeTruthy();
    send({ type: 'session_state', sessionId: 'build-1', state: 'waiting_for_user_input' });
    await waitFor(() => expect(screen.queryByText('Add dark mode')).toBeNull());

    // The run closes itself when it is done, and its chip goes with it.
    send({ type: 'session_deleted', sessionId: 'worker-1' });
    await waitFor(() => expect(screen.queryByTestId('spawned-sessions-rail')).toBeNull());
  });

  it('prepends a worker announced over the session websocket', async () => {
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    await screen.findByText('Fix login');
    window.dispatchEvent(
      new CustomEvent(SPAWNED_SESSION_WS_EVENT, {
        detail: {
          type: 'session_created',
          session: {
            id: 'child-2',
            name: 'Add rail',
            agent_id: 'agent-1',
            state: 'waiting_for_user_input',
            spawned_from_session_id: 'parent-1',
          },
        },
      }),
    );
    await waitFor(() => expect(screen.getByText('Add rail')).toBeTruthy());
    expect(screen.getByTestId('spawned-session-status-child-2')).toHaveTextContent(
      'Waiting for user input',
    );
    expect(screen.getByTestId('spawned-session-state-child-2')).toHaveAttribute(
      'data-session-state',
      'waiting_for_user_input',
    );
  });

  it('deletes a worker and returns to the parent when that chat was open', async () => {
    const onDeleteSession = vi.fn().mockResolvedValue(true);
    const onOpenSession = vi.fn();
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="child-1"
        onOpenSession={onOpenSession}
        onDeleteSession={onDeleteSession}
      />,
    );
    fireEvent.click(await screen.findByTestId('spawned-session-delete-child-1'));
    await waitFor(() =>
      expect(screen.getByText('Spawned sessions will show up here.')).toBeTruthy(),
    );
    expect(screen.getByTestId('spawned-archived-section')).toBeTruthy();
    fireEvent.click(screen.getByTestId('spawned-archived-toggle'));
    expect(screen.getByTestId('spawned-archived-child-1')).toBeTruthy();
    expect(onDeleteSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'child-1' }));
    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'parent-1', agent_id: 'agent-1' }),
    );
  });

  it('keeps the row when delete fails', async () => {
    const onDeleteSession = vi.fn().mockResolvedValue(false);
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
        onDeleteSession={onDeleteSession}
      />,
    );
    fireEvent.click(await screen.findByTestId('spawned-session-delete-child-1'));
    await waitFor(() => expect(onDeleteSession).toHaveBeenCalled());
    expect(screen.getByText('Fix login')).toBeTruthy();
  });

  it('bounds a long archived list while keeping every worker available to restore', async () => {
    const archived = Array.from({ length: 20 }, (_, index) => ({
      id: `archived-${index}`,
      name: `Archived worker ${index}`,
      agent_id: 'agent-1',
      deleted_at: new Date().toISOString(),
    }));
    getSpawnedSessions.mockResolvedValue({ parent, sessions: [], archived });
    const onRestoreSession = vi.fn().mockResolvedValue(true);
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
        onRestoreSession={onRestoreSession}
      />,
    );
    const toggle = await screen.findByTestId('spawned-archived-toggle');
    expect(screen.queryByTestId('spawned-archived-list')).toBeNull();
    fireEvent.click(toggle);
    const list = screen.getByTestId('spawned-archived-list');
    expect(list).toHaveClass('max-h-32', 'overflow-y-auto');
    for (const session of archived) {
      expect(list).toContainElement(screen.getByTestId(`spawned-archived-${session.id}`));
    }
    fireEvent.click(screen.getByTestId('spawned-session-restore-archived-19'));
    await waitFor(() => expect(screen.queryByTestId('spawned-archived-archived-19')).toBeNull());
    expect(onRestoreSession).toHaveBeenCalledWith(archived[19]);
    fireEvent.click(toggle);
    expect(screen.queryByTestId('spawned-archived-list')).toBeNull();
    expect(screen.getByTestId('spawned-archived-toggle')).toHaveTextContent('Archived (19)');
  });

  it('restores an archived worker onto the rail', async () => {
    getSpawnedSessions.mockResolvedValue({
      parent,
      sessions: [],
      archived: [
        {
          id: 'child-old',
          name: 'Old attempt',
          agent_id: 'agent-1',
          deleted_at: new Date().toISOString(),
        },
      ],
    });
    const onRestoreSession = vi.fn().mockResolvedValue(true);
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
        onRestoreSession={onRestoreSession}
      />,
    );
    fireEvent.click(await screen.findByTestId('spawned-archived-toggle'));
    fireEvent.click(screen.getByTestId('spawned-session-restore-child-old'));
    await waitFor(() => expect(screen.getByTestId('spawned-session-child-old')).toBeTruthy());
    expect(onRestoreSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'child-old' }));
    expect(screen.queryByTestId('spawned-archived-section')).toBeNull();
  });

  it('loads and saves the default build mode and auto start on the server', async () => {
    putOrchestrateLaunch
      .mockResolvedValueOnce({ settings: { mode: 'merge', autoStart: false, revision: 1 } })
      .mockResolvedValueOnce({ settings: { mode: 'merge', autoStart: true, revision: 2 } });
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    const select = (await screen.findByTestId('orchestrate-default-build')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('manual');
    fireEvent.change(select, { target: { value: 'merge' } });
    await waitFor(() => expect(select.value).toBe('merge'));
    const autoStart = screen.getByTestId('orchestrate-auto-start') as HTMLInputElement;
    await waitFor(() => expect(autoStart.disabled).toBe(false));
    fireEvent.click(autoStart);
    await waitFor(() => expect(autoStart.checked).toBe(true));
    expect(putOrchestrateLaunch.mock.calls).toEqual([
      ['parent-1', { mode: 'merge' }],
      ['parent-1', { autoStart: true }],
    ]);
    expect(screen.getByRole('option', { name: 'Build' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Build and Review' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Build and Push' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Auto Merge' })).toBeTruthy();
  });

  it('hides Default build and Auto start when the parent chat is in Epic mode', async () => {
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
        epicMode
      />,
    );
    await screen.findByTestId('spawned-sessions-live-summary');
    await waitFor(() => expect(getOrchestrateLaunch).toHaveBeenCalled());
    expect(screen.queryByTestId('orchestrate-default-build')).toBeNull();
    expect(screen.queryByTestId('orchestrate-auto-start')).toBeNull();
    expect(screen.queryByTestId('orchestrate-launch-loading')).toBeNull();
  });

  it('keeps the old value and says so when the server does not take a save', async () => {
    putOrchestrateLaunch.mockRejectedValueOnce(new Error('offline'));
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    const autoStart = (await screen.findByTestId('orchestrate-auto-start')) as HTMLInputElement;
    await waitFor(() => expect(autoStart.disabled).toBe(false));
    fireEvent.click(autoStart);
    await waitFor(() =>
      expect(screen.getByTestId('orchestrate-launch-error').textContent).toMatch(/Couldn't save/),
    );
    expect(autoStart.checked).toBe(false);
  });

  it("loads the parent chat's settings when a worker is opened directly", async () => {
    getOrchestrateLaunch.mockResolvedValue(launchSnapshot('push', true, 4));
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="child-1"
        onOpenSession={vi.fn()}
      />,
    );
    const autoStart = (await screen.findByTestId('orchestrate-auto-start')) as HTMLInputElement;
    await waitFor(() => expect(autoStart.checked).toBe(true));
    expect(getOrchestrateLaunch).toHaveBeenCalledWith('parent-1');
    expect(autoStart.disabled).toBe(false);
    expect((screen.getByTestId('orchestrate-default-build') as HTMLSelectElement).value).toBe(
      'push',
    );
  });

  it('offers a retry when the settings do not load', async () => {
    getOrchestrateLaunch.mockRejectedValueOnce(new Error('offline'));
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    const error = await screen.findByTestId('orchestrate-launch-error');
    expect((screen.getByTestId('orchestrate-auto-start') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(error.querySelector('button')!);
    await waitFor(() =>
      expect((screen.getByTestId('orchestrate-auto-start') as HTMLInputElement).disabled).toBe(
        false,
      ),
    );
  });

  it('keeps a running session in view and says so', async () => {
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    const board = await screen.findByTestId('spawned-sessions-rail');
    expect(board.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(screen.getByTestId('spawned-sessions-live-summary')).toHaveTextContent('1 running');
    expect(
      screen.getByTestId('spawned-session-child-1').closest('[data-attention]'),
    ).toHaveAttribute('data-attention', 'live');
    expect(screen.queryByTestId('spawned-sessions-drawer-toggle')).toBeNull();
  });

  it('counts the other sessions that are still running while a worker is open', async () => {
    getSpawnedSessions.mockResolvedValue({
      parent,
      sessions: [
        {
          id: 'child-1',
          name: 'Fix login',
          agent_id: 'agent-2',
          state: 'working',
          updated_at: '2026-11-12 12:00:00',
          last_turn_error: null,
        },
        {
          id: 'child-2',
          name: 'Write docs',
          agent_id: 'agent-2',
          state: 'working',
          updated_at: '2026-11-12 12:01:00',
          last_turn_error: null,
        },
        {
          id: 'child-3',
          name: 'Parked',
          agent_id: 'agent-2',
          state: 'waiting_for_user_input',
          updated_at: '2026-11-12 12:02:00',
          last_turn_error: null,
        },
      ],
    });
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="child-1"
        onOpenSession={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('spawned-sessions-live-summary')).toHaveTextContent(
      '1 other session still running',
    );
    expect(screen.getByText('Not running')).toBeTruthy();
    const list = screen.getByTestId('spawned-sessions-list');
    expect(list.className).toContain('flex-col');
    expect(list.className).toContain('overflow-y-auto');
    expect(list.className).toContain('max-h-');
    expect(screen.getByTestId('spawned-session-child-1').closest('ul')).toBe(list);
    expect(screen.getByTestId('spawned-session-child-3').closest('ul')).toBe(list);
    expect(
      screen.getByTestId('spawned-session-child-3').closest('[data-attention]'),
    ).toHaveAttribute('data-attention', 'idle');
  });

  it('keeps a worker created while the first load was in flight', async () => {
    let resolve!: (value: unknown) => void;
    getSpawnedSessions.mockReturnValue(new Promise((r) => (resolve = r)));
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent(SPAWNED_SESSION_WS_EVENT, {
          detail: {
            type: 'session_forwarded',
            session: {
              id: 'child-new',
              name: 'New worker',
              agent_id: 'agent-2',
              spawned_from_session_id: 'parent-1',
            },
          },
        }),
      );
    });
    await act(async () => {
      resolve({
        parent,
        sessions: [
          {
            id: 'child-1',
            name: 'Fix login',
            agent_id: 'agent-2',
            state: 'working',
            updated_at: '2026-11-12 12:00:00',
            last_turn_error: null,
          },
        ],
        archived: [],
      });
    });
    expect(screen.getByTestId('spawned-session-child-new')).toBeTruthy();
    expect(screen.getByTestId('spawned-session-child-1')).toBeTruthy();
  });

  it("never shows the previous parent's workers while the next parent loads", async () => {
    const view = render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('spawned-session-child-1')).toBeTruthy();

    let resolveFirst!: (value: unknown) => void;
    getSpawnedSessions.mockReturnValueOnce(new Promise((r) => (resolveFirst = r)));
    view.rerender(
      <SpawnedSessionsRail
        parentSessionId="parent-2"
        activeSessionId="parent-2"
        onOpenSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('spawned-session-child-1')).toBeNull();
    expect(screen.queryByTestId('spawned-session-delete-child-1')).toBeNull();
    expect(screen.getByText('Spawned sessions will show up here.')).toBeTruthy();

    await act(async () => {
      resolveFirst({
        parent: { id: 'parent-2', name: 'Other chat', agent_id: 'agent-1' },
        sessions: [
          {
            id: 'child-2',
            name: 'Other worker',
            agent_id: 'agent-2',
            state: 'working',
            updated_at: '2026-11-12 12:00:00',
            last_turn_error: null,
          },
        ],
        archived: [],
      });
    });
    expect(screen.getByTestId('spawned-session-child-2')).toBeTruthy();
    expect(screen.queryByTestId('spawned-session-child-1')).toBeNull();
  });

  it('does not jump back to the parent when an archive finishes after the user moved on', async () => {
    let finishDelete!: (value: boolean) => void;
    const onDeleteSession = vi.fn(() => new Promise<boolean>((r) => (finishDelete = r)));
    const onOpenSession = vi.fn();
    const props = { parentSessionId: 'parent-1', onOpenSession, onDeleteSession };
    const view = render(<SpawnedSessionsRail {...props} activeSessionId="child-1" />);
    fireEvent.click(await screen.findByTestId('spawned-session-delete-child-1'));
    view.rerender(<SpawnedSessionsRail {...props} activeSessionId="somewhere-else" />);
    await act(async () => {
      finishDelete(true);
    });
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId('spawned-session-child-1')).toBeNull();
  });

  it('links a nested Orchestrate chat up to the chat that started it', async () => {
    getSpawnedSessions.mockResolvedValue({
      parent: {
        id: 'worker-1',
        name: 'Worker chat',
        agent_id: 'agent-1',
        up: { id: 'parent-1', name: 'Project chat', agent_id: 'agent-1' },
      },
      sessions: [],
      archived: [],
    });
    const onOpenSession = vi.fn();
    render(
      <SpawnedSessionsRail
        parentSessionId="worker-1"
        activeSessionId="worker-1"
        onOpenSession={onOpenSession}
      />,
    );
    const back = await screen.findByTestId('spawned-sessions-back');
    expect(back).toHaveTextContent('Project chat');
    fireEvent.click(back);
    expect(onOpenSession).toHaveBeenCalledWith({
      id: 'parent-1',
      name: 'Project chat',
      agent_id: 'agent-1',
    });
  });

  it('starts open and collapses the tickets, leaving the summary', async () => {
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        onOpenSession={vi.fn()}
      />,
    );
    const toggle = await screen.findByTestId('spawned-sessions-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('spawned-sessions-list')).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('spawned-sessions-list')).toBeNull();
    expect(screen.getByTestId('spawned-sessions-live-summary')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByTestId('spawned-sessions-list')).toBeTruthy();
  });

  it('shows the epic as three columns with To Do in work order', async () => {
    getBoard.mockResolvedValue({
      columns: [
        { id: 'todo', name: 'To Do' },
        { id: 'progress', name: 'In Progress' },
        { id: 'done', name: 'Done' },
      ],
      phases: [
        { id: 'store', epic_id: 'epic-1', name: 'Store', position: 0 },
        { id: 'cli', epic_id: 'epic-1', name: 'Command line', position: 1 },
      ],
      cards: [
        {
          id: 'cli',
          title: 'Remove a note from the command line',
          column_id: 'todo',
          epic_id: 'epic-1',
          phase_id: 'cli',
          position: 0,
          priority: 'high',
          session_id: 'child-1',
          blockers: [{ id: 'store', done: false }],
        },
        {
          id: 'store',
          title: 'Remove a note from the store',
          column_id: 'todo',
          epic_id: 'epic-1',
          phase_id: 'store',
          position: 0,
          priority: 'low',
        },
        {
          id: 'shipped',
          title: 'Shipped already',
          column_id: 'done',
          epic_id: 'epic-1',
          updated_at: '2026-02-01',
        },
      ],
    });
    const onOpenSession = vi.fn();
    render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        projectId="proj"
        epicId="epic-1"
        onOpenSession={onOpenSession}
      />,
    );
    const todo = await screen.findByTestId('epic-pane-todo');
    const titles = [...todo.querySelectorAll('button')].map((button) => button.textContent);
    expect(titles[0]).toContain('Remove a note from the store');
    expect(titles[0]).toContain('Store');
    expect(titles[1]).toContain('Remove a note from the command line');
    expect(screen.getByTestId('epic-pane-status-cli')).toHaveTextContent('Working');
    expect(screen.getByTestId('epic-pane-progress')).toHaveTextContent('None');
    expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Shipped already');
    expect(todo.className).not.toContain('overflow-y-auto');
    expect(todo.querySelector('ul')?.className).toContain('overflow-y-auto');
    expect(todo.querySelector('ul')?.className).toContain('max-h-');
    fireEvent.click(screen.getByTestId('epic-pane-card-cli'));
    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'child-1', agent_id: 'agent-2' }),
    );
  });
});

function deferredBoard() {
  let resolve!: (value: ReturnType<typeof boardSnapshot>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ReturnType<typeof boardSnapshot>>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function boardSnapshot(column = 'progress', title = 'Ticket') {
  return {
    columns: [
      { id: 'todo', name: 'To Do' },
      { id: 'progress', name: 'In Progress' },
      { id: 'done', name: 'Done' },
    ],
    cards: [{ id: 'ticket', title, column_id: column, epic_id: 'epic-1' }],
    phases: [],
  };
}

const epicProps = {
  parentSessionId: 'parent-1',
  activeSessionId: 'parent-1',
  projectId: 'proj',
  epicId: 'epic-1',
  onOpenSession: vi.fn(),
};

function boardUpdates(count = 1, projectId = 'proj') {
  act(() => {
    for (let i = 0; i < count; i++) {
      window.dispatchEvent(new CustomEvent('kanban_update', { detail: { projectId } }));
    }
  });
}

describe('epic board refreshes', () => {
  it('coalesces event bursts and discards a snapshot invalidated during its download', async () => {
    const older = deferredBoard();
    const newer = deferredBoard();
    getBoard.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    render(<SpawnedSessionsRail {...epicProps} />);
    await waitFor(() => expect(getBoard).toHaveBeenCalledTimes(1));
    boardUpdates(20);
    expect(getBoard).toHaveBeenCalledTimes(1);
    await act(async () => older.resolve(boardSnapshot('progress', 'Obsolete ticket')));
    expect(getBoard).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Obsolete ticket')).toBeNull();
    await act(async () => newer.resolve(boardSnapshot('done')));
    expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Ticket');
    expect(screen.getByTestId('epic-pane-progress')).toHaveTextContent('None');
    expect(getBoard).toHaveBeenCalledTimes(2);
    boardUpdates(5, 'unrelated-project');
    expect(getBoard).toHaveBeenCalledTimes(2);
  });

  it('ignores an old project response arriving after the new project loaded', async () => {
    const older = deferredBoard();
    getBoard.mockReturnValueOnce(older.promise).mockResolvedValueOnce(boardSnapshot('done'));
    const view = render(<SpawnedSessionsRail {...epicProps} />);
    await waitFor(() => expect(getBoard).toHaveBeenCalledTimes(1));
    view.rerender(<SpawnedSessionsRail {...epicProps} projectId="new-project" />);
    await waitFor(() => expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Ticket'));
    await act(async () => older.resolve(boardSnapshot('progress')));
    expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Ticket');
    expect(screen.getByTestId('epic-pane-progress')).toHaveTextContent('None');
    expect(getBoard).toHaveBeenCalledTimes(2);
  });

  it('does not display the previous project snapshot while loading another project', async () => {
    getBoard.mockResolvedValueOnce(boardSnapshot('progress', 'Old project ticket'));
    const view = render(<SpawnedSessionsRail {...epicProps} />);
    await screen.findByText('Old project ticket');
    const next = deferredBoard();
    getBoard.mockReturnValueOnce(next.promise);
    view.rerender(<SpawnedSessionsRail {...epicProps} projectId="new-project" />);
    expect(screen.queryByText('Old project ticket')).toBeNull();
    await act(async () => next.resolve(boardSnapshot('done', 'New project ticket')));
    expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('New project ticket');
  });

  it('pauses downloads while collapsed and refreshes once when reopened', async () => {
    getBoard.mockResolvedValueOnce(boardSnapshot());
    render(<SpawnedSessionsRail {...epicProps} />);
    await screen.findByText('Ticket');
    const toggle = screen.getByTestId('spawned-sessions-toggle');
    fireEvent.click(toggle);
    boardUpdates(20);
    expect(getBoard).toHaveBeenCalledTimes(1);
    getBoard.mockResolvedValueOnce(boardSnapshot('done'));
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Ticket'));
    expect(getBoard).toHaveBeenCalledTimes(2);
  });

  it('waits for an existing download when collapsed and reopened before it finishes', async () => {
    const older = deferredBoard();
    const newer = deferredBoard();
    getBoard.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    render(<SpawnedSessionsRail {...epicProps} />);
    await waitFor(() => expect(getBoard).toHaveBeenCalledTimes(1));
    boardUpdates(5);
    const toggle = screen.getByTestId('spawned-sessions-toggle');
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(getBoard).toHaveBeenCalledTimes(1);
    await act(async () => older.resolve(boardSnapshot('progress', 'Obsolete ticket')));
    expect(getBoard).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Obsolete ticket')).toBeNull();
    await act(async () => newer.resolve(boardSnapshot('done')));
    expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Ticket');
  });

  it('retains the last board on a failed refresh and still runs the queued refresh', async () => {
    getBoard.mockResolvedValueOnce(boardSnapshot());
    render(<SpawnedSessionsRail {...epicProps} />);
    await screen.findByText('Ticket');
    const failed = deferredBoard();
    const trailing = deferredBoard();
    getBoard.mockReturnValueOnce(failed.promise).mockReturnValueOnce(trailing.promise);
    boardUpdates();
    await waitFor(() => expect(getBoard).toHaveBeenCalledTimes(2));
    boardUpdates(10);
    await act(async () => failed.reject(new Error('offline')));
    expect(screen.getByTestId('epic-pane-progress')).toHaveTextContent('Ticket');
    expect(getBoard).toHaveBeenCalledTimes(3);
    await act(async () => trailing.resolve(boardSnapshot('done')));
    expect(screen.getByTestId('epic-pane-done')).toHaveTextContent('Ticket');
  });

  it('drops a queued refresh when unmounted', async () => {
    const older = deferredBoard();
    getBoard.mockReturnValueOnce(older.promise);
    const view = render(<SpawnedSessionsRail {...epicProps} />);
    await waitFor(() => expect(getBoard).toHaveBeenCalledTimes(1));
    boardUpdates(5);
    view.unmount();
    await act(async () => older.resolve(boardSnapshot()));
    expect(getBoard).toHaveBeenCalledTimes(1);
  });
});

describe('hideWhenEmpty', () => {
  it('shows nothing until a session starts, then lists it', async () => {
    getSpawnedSessions.mockResolvedValue({ parent, sessions: [], archived: [] });
    const { container } = render(
      <SpawnedSessionsRail
        parentSessionId="parent-1"
        activeSessionId="parent-1"
        epicMode
        hideWhenEmpty
        onOpenSession={vi.fn()}
      />,
    );
    await waitFor(() => expect(getSpawnedSessions).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(SPAWNED_SESSION_WS_EVENT, {
          detail: {
            type: 'session_created',
            session: {
              id: 'w-1',
              name: 'One ticket',
              agent_id: 'agent-1',
              spawned_from_session_id: 'parent-1',
            },
          },
        }),
      );
    });
    expect(await screen.findByTestId('spawned-session-w-1')).toBeInTheDocument();
  });
});
