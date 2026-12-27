import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import SessionScopingModePane from './SessionScopingModePane';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getBoard: vi.fn(),
    updatePhase: vi.fn().mockResolvedValue({}),
    runPhase: vi.fn().mockResolvedValue({}),
    stopPhase: vi.fn().mockResolvedValue({}),
    pauseEpicForPlanning: vi.fn().mockResolvedValue({}),
    runAutonomous: vi.fn().mockResolvedValue({}),
    createCard: vi.fn(),
    updateCard: vi.fn(),
    createPhase: vi.fn(),
    createSpecItem: vi.fn(),
    updateSpecItem: vi.fn(),
    decideSpecForMe: vi.fn(),
    getModelConfig: vi.fn(),
    setEpicSessionPlanning: vi.fn(),
    getCardComments: vi.fn().mockResolvedValue([]),
    getCardReplay: vi.fn().mockResolvedValue(null),
    getEpicRunTarget: vi.fn(),
    setEpicRunTarget: vi.fn(),
    startCardInEpic: vi.fn(),
    getSession: vi.fn(),
  },
}));

const loadOrchestrate = vi.fn().mockResolvedValue(undefined);
vi.mock('../utils/orchestrateLaunchSettings', () => ({
  orchestrateLaunch: { reload: (...args: any[]) => loadOrchestrate(...args) },
}));

function boardWith(phaseOverrides: Record<string, any> = {}) {
  return {
    columns: [
      { id: 'col-todo', name: 'To Do', position: 0 },
      { id: 'col-done', name: 'Done', position: 1 },
    ],
    cards: [],
    epics: [{ id: 'e1', name: 'Platform', color: '#6366F1', autonomous: 0 }],
    phases: [
      {
        id: 'ph1',
        epic_id: 'e1',
        name: 'Build',
        position: 0,
        autonomous: 1,
        autonomous_max_concurrent: 2,
        ...phaseOverrides,
      },
    ],
    specItems: [],
  };
}

describe('SessionScopingModePane', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (api.createPhase as any).mockResolvedValue({});
    (api.getEpicRunTarget as any).mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [],
      canSetMachine: true,
    });
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: {
        'claude-code': 'claude-opus-4-8',
        'codex-cli': 'gpt-5.5',
      },
      engineValidModels: {
        'claude-code': ['claude-opus-4-8'],
        'codex-cli': ['gpt-5.5', 'gpt-5.4'],
      },
    });
  });

  it('opens the card detail modal when a phase ticket is clicked', async () => {
    const board = boardWith();
    board.cards = [
      {
        id: 'c1',
        title: 'Wire the thing',
        description: 'Ticket body text',
        column_id: 'col-todo',
        epic_id: 'e1',
        phase_id: 'ph1',
        position: 0,
      },
    ] as any;
    (api.getBoard as any).mockResolvedValue(board);

    render(
      <SessionScopingModePane
        sessionId="s1"
        session={{ id: 's1', session_mode: 'scoping', linked_epic_id: 'e1' }}
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByTestId('phase-ticket-c1'));

    const modal = await screen.findByTestId('card-detail-modal');
    expect(modal).toHaveTextContent('Ticket body text');
  });

  it('shows why turning planning off failed', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith());
    (api.setEpicSessionPlanning as any).mockRejectedValue(
      new Error('Another session is already managing this epic'),
    );

    render(
      <SessionScopingModePane
        sessionId="s1"
        session={{ id: 's1', session_mode: 'scoping', epic_planning: 1, linked_epic_id: 'e1' }}
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByTestId('epic-planning-toggle'));

    expect((await screen.findByTestId('epic-planning-error')).textContent).toBe(
      'Another session is already managing this epic',
    );
    expect(api.setEpicSessionPlanning).toHaveBeenCalledWith('p1', 'e1', {
      sessionId: 's1',
      planning: false,
    });
  });

  it('runs a specific phase via runPhase, not the board-wide runAutonomous', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith({ autonomous_running: 0 }));

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    const runButton = await screen.findByText('Run phase');
    fireEvent.click(runButton);

    await waitFor(() => expect(api.runPhase).toHaveBeenCalledWith('p1', 'ph1'));
    expect(api.updatePhase).toHaveBeenCalled();
    // The bug: side pane called the board-wide endpoint instead of the phase one.
    expect(api.runAutonomous).not.toHaveBeenCalled();
  });

  it('persists a Tickets at once change without a separate save click', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith({ autonomous_running: 1 }));

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    const input = await screen.findByTestId('phase-max-concurrent-ph1');
    fireEvent.change(input, { target: { value: '3' } });

    // A running phase reschedules on save, so persisting is what lets the
    // raised cap dispatch more tickets.
    await waitFor(() =>
      expect(api.updatePhase).toHaveBeenCalledWith(
        'p1',
        'ph1',
        expect.objectContaining({ autonomousMaxConcurrent: 3, autonomous: 1 }),
      ),
    );
    expect(screen.queryByText('Save phase settings')).toBeNull();
  });

  function deferred() {
    let resolve!: (v?: unknown) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('saves rapid phase edits one at a time, each with the full merged settings', async () => {
    (api.getBoard as any).mockResolvedValue(
      boardWith({ autonomous_running: 1, autonomous_interval: 7, autonomous_send_it: 1 }),
    );
    const first = deferred();
    const second = deferred();
    (api.updatePhase as any).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    const input = await screen.findByTestId('phase-max-concurrent-ph1');
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.change(input, { target: { value: '4' } });

    await waitFor(() => expect(api.updatePhase).toHaveBeenCalledTimes(1));
    // The second edit waits for the first save to settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(api.updatePhase).toHaveBeenCalledTimes(1);

    first.resolve({});
    await waitFor(() => expect(api.updatePhase).toHaveBeenCalledTimes(2));
    second.resolve({});

    const full = {
      name: 'Build',
      autonomous: 1,
      autonomousInterval: 7,
      autonomousSendIt: 1,
    };
    expect((api.updatePhase as any).mock.calls[0]).toEqual([
      'p1',
      'ph1',
      expect.objectContaining({ ...full, autonomousMaxConcurrent: 3 }),
    ]);
    expect((api.updatePhase as any).mock.calls[1]).toEqual([
      'p1',
      'ph1',
      expect.objectContaining({ ...full, autonomousMaxConcurrent: 4 }),
    ]);
  });

  it('keeps persisting later phase edits after a save fails', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith({ autonomous_running: 1 }));
    const first = deferred();
    (api.updatePhase as any).mockReturnValueOnce(first.promise).mockResolvedValueOnce({});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    const input = await screen.findByTestId('phase-max-concurrent-ph1');
    fireEvent.change(input, { target: { value: '3' } });
    await waitFor(() => expect(api.updatePhase).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: '5' } });

    first.reject(new Error('save blew up'));
    expect(await screen.findByText('save blew up')).toBeTruthy();
    await waitFor(() => expect(api.updatePhase).toHaveBeenCalledTimes(2));
    expect((api.updatePhase as any).mock.calls[1]).toEqual([
      'p1',
      'ph1',
      expect.objectContaining({ autonomousMaxConcurrent: 5, autonomous: 1 }),
    ]);
    consoleError.mockRestore();
  });

  it('pauses an orchestrating epic for planning from the scoping panel', async () => {
    const board = boardWith();
    board.epics[0] = { ...board.epics[0], manager_state: 'orchestrating' } as any;
    (api.getBoard as any).mockResolvedValue(board);

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByTestId('epic-pause-planning' as any));

    await waitFor(() => expect(api.pauseEpicForPlanning).toHaveBeenCalledWith('p1', 'e1'));
  });

  it('stops a running phase via stopPhase', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith({ autonomous_running: 1 }));

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    const stopButton = await screen.findByTestId('stop-phase-ph1' as any);
    fireEvent.click(stopButton);

    await waitFor(() => expect(api.stopPhase).toHaveBeenCalledWith('p1', 'ph1'));
    expect(api.runAutonomous).not.toHaveBeenCalled();
  });

  it('assigns an unphased ticket to a phase from the compact workbench', async () => {
    (api.getBoard as any).mockResolvedValue({
      ...boardWith(),
      cards: [
        {
          id: 'ticket-1',
          title: 'Unphased ticket',
          column_id: 'col-todo',
          epic_id: 'e1',
          phase_id: null,
        },
      ],
    });
    (api.updateCard as any).mockResolvedValue({});

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    expect(await screen.findByTestId('unassigned-tickets')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('assign-phase-ticket-1'), {
      target: { value: 'ph1' },
    });

    await waitFor(() =>
      expect(api.updateCard).toHaveBeenCalledWith('p1', 'ticket-1', { phaseId: 'ph1' }),
    );
  });

  it('shows an error when compact phase assignment fails', async () => {
    (api.getBoard as any).mockResolvedValue({
      ...boardWith(),
      cards: [
        {
          id: 'ticket-1',
          title: 'Unphased ticket',
          column_id: 'col-todo',
          epic_id: 'e1',
          phase_id: null,
        },
      ],
    });
    (api.updateCard as any).mockRejectedValue(new Error('Compact assignment failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    fireEvent.change(await screen.findByTestId('assign-phase-ticket-1'), {
      target: { value: 'ph1' },
    });

    await waitFor(() => expect(screen.getByText('Compact assignment failed')).toBeInTheDocument());
    consoleError.mockRestore();
  });

  it('auto-selects a newly created epic when nothing is linked yet', async () => {
    (api.getBoard as any)
      .mockResolvedValueOnce({
        columns: [{ id: 'col-todo', name: 'To Do', position: 0 }],
        cards: [],
        epics: [
          { id: 'e1', name: 'Platform', color: '#6366F1', created_at: '2026-07-01 00:00:00' },
        ],
        phases: [],
        specItems: [],
      })
      .mockResolvedValueOnce({
        columns: [{ id: 'col-todo', name: 'To Do', position: 0 }],
        cards: [],
        epics: [
          { id: 'e1', name: 'Platform', color: '#6366F1', created_at: '2026-07-01 00:00:00' },
          { id: 'e2', name: 'New Epic', color: '#22C55E', created_at: '2026-07-08 12:00:00' },
        ],
        phases: [],
        specItems: [],
      });

    const onLinkEpic = vi.fn();
    const { rerender } = render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId={null}
        onLinkEpic={onLinkEpic}
        reloadToken={0}
      />,
    );

    // First board load seeds the baseline — no auto-select over pre-existing epics.
    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(1));
    expect(onLinkEpic).not.toHaveBeenCalled();

    // A new epic appears on the next board refresh → auto-linked.
    rerender(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId={null}
        onLinkEpic={onLinkEpic}
        reloadToken={1}
      />,
    );

    await waitFor(() => expect(onLinkEpic).toHaveBeenCalledWith('e2'));
  });

  it('does not override an already-linked epic when a new epic appears', async () => {
    (api.getBoard as any).mockResolvedValueOnce(boardWith()).mockResolvedValueOnce({
      ...boardWith(),
      epics: [
        { id: 'e1', name: 'Platform', color: '#6366F1' },
        { id: 'e2', name: 'Another', color: '#22C55E', created_at: '2026-07-08 12:00:00' },
      ],
    });

    const onLinkEpic = vi.fn();
    const { rerender } = render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={onLinkEpic}
        reloadToken={0}
      />,
    );

    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(1));

    rerender(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={onLinkEpic}
        reloadToken={1}
      />,
    );

    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(2));
    expect(onLinkEpic).not.toHaveBeenCalled();
  });

  it('re-seeds on session switch instead of auto-linking a prior session baseline', async () => {
    // s1 board has only e1; s2's refetch surfaces e1 + e2. Without the
    // session-switch reset, e2 would look "new" relative to s1's baseline and
    // get auto-linked — this guards that defensive branch.
    (api.getBoard as any)
      .mockResolvedValueOnce({
        columns: [{ id: 'col-todo', name: 'To Do', position: 0 }],
        cards: [],
        epics: [
          { id: 'e1', name: 'Platform', color: '#6366F1', created_at: '2026-07-01 00:00:00' },
        ],
        phases: [],
        specItems: [],
      })
      .mockResolvedValueOnce({
        columns: [{ id: 'col-todo', name: 'To Do', position: 0 }],
        cards: [],
        epics: [
          { id: 'e1', name: 'Platform', color: '#6366F1', created_at: '2026-07-01 00:00:00' },
          { id: 'e2', name: 'Foreign', color: '#22C55E', created_at: '2026-07-08 12:00:00' },
        ],
        phases: [],
        specItems: [],
      });

    const onLinkEpic = vi.fn();
    const { rerender } = render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={onLinkEpic}
        reloadToken={0}
      />,
    );

    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(1));

    // Switch to a different session with no linked epic; its board refetch
    // brings a new epic e2. The reset effect re-seeds → no auto-link.
    rerender(
      <SessionScopingModePane
        sessionId="s2"
        projectId="p1"
        linkedEpicId={null}
        onLinkEpic={onLinkEpic}
        reloadToken={1}
      />,
    );

    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(2));
    expect(onLinkEpic).not.toHaveBeenCalled();
  });

  it('links the most recently created epic when several appear in one refresh', async () => {
    (api.getBoard as any)
      .mockResolvedValueOnce({
        columns: [{ id: 'col-todo', name: 'To Do', position: 0 }],
        cards: [],
        epics: [],
        phases: [],
        specItems: [],
      })
      .mockResolvedValueOnce({
        columns: [{ id: 'col-todo', name: 'To Do', position: 0 }],
        cards: [],
        epics: [
          // Deliberately unordered so the tie-break can't pass by array position.
          { id: 'older', name: 'Older', color: '#6366F1', created_at: '2026-07-08 09:00:00' },
          { id: 'newest', name: 'Newest', color: '#22C55E', created_at: '2026-07-08 15:30:00' },
          { id: 'middle', name: 'Middle', color: '#EAB308', created_at: '2026-07-08 12:00:00' },
        ],
        phases: [],
        specItems: [],
      });

    const onLinkEpic = vi.fn();
    const { rerender } = render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId={null}
        onLinkEpic={onLinkEpic}
        reloadToken={0}
      />,
    );

    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(1));
    expect(onLinkEpic).not.toHaveBeenCalled();

    rerender(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId={null}
        onLinkEpic={onLinkEpic}
        reloadToken={1}
      />,
    );

    await waitFor(() => expect(onLinkEpic).toHaveBeenCalledWith('newest'));
    expect(onLinkEpic).toHaveBeenCalledTimes(1);
  });

  it('links to the epic main page from the scoping header', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith());

    const onOpenEpic = vi.fn();
    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
        onOpenEpic={onOpenEpic}
      />,
    );

    const link = await screen.findByTestId('scoping-open-epic' as any);
    fireEvent.click(link);

    expect(onOpenEpic).toHaveBeenCalledWith('e1');
  });

  it("lets the person run the epic's workers on their machine from the pane", async () => {
    (api.getBoard as any).mockResolvedValue(boardWith());
    const mac = { machineId: 'mac-1', machineName: 'Ana Mac', online: true, linked: true };
    (api.getEpicRunTarget as any).mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [mac],
      canSetMachine: true,
    });
    (api.setEpicRunTarget as any).mockResolvedValue({
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
      wait: null,
      machines: [mac],
      canSetMachine: true,
    });

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onLinkEpic={vi.fn()}
      />,
    );

    const select = await screen.findByTestId('epic-run-target-select' as any);
    expect(api.getEpicRunTarget).toHaveBeenCalledWith('p1', 'e1');
    fireEvent.change(select, { target: { value: 'mac-1' } });

    await waitFor(() =>
      expect(api.setEpicRunTarget).toHaveBeenCalledWith('p1', 'e1', {
        kind: 'desktop',
        machineId: 'mac-1',
      }),
    );
    // Forward cards in this chat read the epic's target from the orchestrate snapshot.
    await waitFor(() => expect(loadOrchestrate).toHaveBeenCalledWith('s1'));
  });

  it('hides the epic link when no epic is linked', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith());

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId={null}
        onLinkEpic={vi.fn()}
        onOpenEpic={vi.fn()}
      />,
    );

    await screen.findByTestId('scoping-epic-select' as any);
    expect(screen.queryByTestId('scoping-open-epic' as any)).not.toBeInTheDocument();
  });

  it('stamps the session model, not the agent shared engine, on new phases', async () => {
    (api.getBoard as any).mockResolvedValue(boardWith({ autonomous_running: 0 }));

    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        agent={{ id: 'agent-a', engine: 'cursor-agent' }}
        sessionEngine="codex-cli"
        sessionModel="gpt-5.4"
        onLinkEpic={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add phase' }));
    fireEvent.change(screen.getByPlaceholderText('Phase name'), {
      target: { value: 'Implementation' },
    });
    const addButtons = screen.getAllByRole('button', { name: 'Add' });
    fireEvent.click(addButtons[addButtons.length - 1]);

    await waitFor(() =>
      expect(api.createPhase).toHaveBeenCalledWith('p1', {
        epicId: 'e1',
        name: 'Implementation',
        agentId: 'agent-a',
        autonomousModel: 'gpt-5.4',
      }),
    );
  });
});

describe('SessionScopingModePane ticket menu', () => {
  const ticket = (id: string, over: Record<string, any> = {}) => ({
    id,
    title: `Ticket ${id}`,
    epic_id: 'e1',
    phase_id: 'ph1',
    column_id: 'col-todo',
    blockers: [],
    ...over,
  });
  const renderPane = async (cards: any[], onNavigateToSession = vi.fn()) => {
    const board = boardWith({ autonomous: 0 });
    (api.getBoard as any).mockResolvedValue({
      ...board,
      columns: [...board.columns, { id: 'col-prog', name: 'In Progress', position: 2 }],
      cards,
    });
    (api.getModelConfig as any).mockResolvedValue({});
    (api.getEpicRunTarget as any).mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [],
      canSetMachine: true,
    });
    render(
      <SessionScopingModePane
        sessionId="s1"
        projectId="p1"
        linkedEpicId="e1"
        onNavigateToSession={onNavigateToSession}
      />,
    );
    await screen.findByText(cards[0].title);
  };

  beforeEach(() => vi.clearAllMocks());

  it('starts one ticket on right-click without running the phase', async () => {
    (api.startCardInEpic as any).mockResolvedValue({ sessionId: 's-9', agentId: 'a1' });
    await renderPane([ticket('t1')]);
    fireEvent.contextMenu(screen.getByTestId('phase-ticket-t1'));
    fireEvent.click(screen.getByTestId('epic-ticket-start'));
    await waitFor(() => expect(api.startCardInEpic).toHaveBeenCalledWith('p1', 't1', 's1'));
    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(2));
    expect(api.runPhase).not.toHaveBeenCalled();
    expect(screen.queryByTestId('epic-ticket-menu')).toBeNull();
  });

  it('shows why a start was refused', async () => {
    (api.startCardInEpic as any).mockRejectedValue(new Error('No login for Claude'));
    await renderPane([ticket('t1', { phase_id: null })]);
    fireEvent.contextMenu(screen.getByText('Ticket t1'));
    fireEvent.click(screen.getByTestId('epic-ticket-start'));
    expect(await screen.findByText('No login for Claude')).toBeInTheDocument();
  });

  it('disables a blocked ticket and opens the session of a started one', async () => {
    (api.getSession as any).mockResolvedValue({ agent_id: 'a1' });
    const onNavigate = vi.fn();
    await renderPane(
      [
        ticket('t1', { blockers: [{ id: 'x', done: false }] }),
        ticket('t2', { column_id: 'col-prog', session_id: 's-2' }),
      ],
      onNavigate,
    );
    fireEvent.contextMenu(screen.getByTestId('phase-ticket-t1'));
    expect(screen.getByTestId('epic-ticket-start')).toBeDisabled();
    expect(screen.getByText('Blocked by another ticket')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('epic-ticket-menu'), { key: 'Escape' });

    fireEvent.contextMenu(screen.getByTestId('phase-ticket-t2'));
    expect(screen.getByTestId('epic-ticket-start')).toBeDisabled();
    fireEvent.click(screen.getByTestId('epic-ticket-open-session'));
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('a1', 's-2'));
  });
});
