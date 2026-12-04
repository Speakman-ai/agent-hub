import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEpicProgressFollowers,
  createHubBoardProgressFetcher,
  EPIC_PROGRESS_POLL,
  mapHubBoardProgress,
} from './code-mode-epic-progress.js';
import { createEditorBridge, type EditorBridgeTarget } from './code-mode-editor-bridge.js';
import {
  EPIC_PROGRESS_VERSION,
  parseEditorBridgeEvent,
  parseEditorBridgeRequest,
  parseEpicProgress,
  type EditorBridgeEventBody,
  type EpicProgress,
} from './code-mode-editor-protocol.js';

const TARGET: EditorBridgeTarget = {
  sessionId: 's1',
  hubUrl: 'https://hub.example.com/',
  projectId: 'proj',
};

function hubEpic(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'proj',
    sessionCardId: 'card-b',
    epic: { id: 'epic-1', name: 'Code mode', state: 'in_progress', done: 1, total: 3 },
    phases: [
      { id: 'ph-1', name: 'Phase 1', current: false, done: 1, total: 1 },
      { id: 'ph-2', name: 'Phase 2', current: true, done: 0, total: 2 },
    ],
    cards: [
      {
        id: 'card-a',
        title: 'Bridge',
        column: 'Done',
        columnState: 'done',
        assignee: 'Dev',
        phaseId: 'ph-1',
        blocked: false,
      },
      {
        id: 'card-b',
        title: 'Epic view',
        column: 'In Progress',
        columnState: 'in_progress',
        assignee: 'Dev',
        phaseId: 'ph-2',
        blocked: false,
      },
      {
        id: 'card-c',
        title: 'Badge',
        column: 'To Do',
        columnState: 'not_started',
        assignee: null,
        phaseId: 'ph-2',
        blocked: true,
      },
    ],
    truncated: false,
    ...overrides,
  };
}

function hubMine() {
  return {
    projectId: 'proj',
    sessionCardId: null,
    epic: null,
    phases: [],
    cards: [
      {
        id: 'card-x',
        title: 'Mine',
        column: 'To Do',
        columnState: 'not_started',
        assignee: null,
        phaseId: null,
        blocked: false,
      },
    ],
    truncated: false,
  };
}

describe('mapHubBoardProgress', () => {
  it('rebuilds the epic, phases and cards, marking the session card', () => {
    const state = mapHubBoardProgress(hubEpic(), 's1');
    expect(state).toMatchObject({
      version: EPIC_PROGRESS_VERSION,
      sessionId: 's1',
      hubReachable: true,
      loaded: true,
      mode: 'epic',
      epic: { id: 'epic-1', name: 'Code mode', state: 'in_progress', done: 1, total: 3 },
      truncated: false,
    });
    expect(state.phases.map((p) => [p.name, p.current])).toEqual([
      ['Phase 1', false],
      ['Phase 2', true],
    ]);
    expect(state.cards.map((c) => [c.id, c.shortId, c.current, c.blocked])).toEqual([
      ['card-a', 'card-a', false, false],
      ['card-b', 'card-b', true, false],
      ['card-c', 'card-c', false, true],
    ]);
    // What main pushes is what the extension accepts.
    expect(parseEpicProgress(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it('reads no epic as the owner card list', () => {
    const state = mapHubBoardProgress(hubMine(), 's1');
    expect(state.mode).toBe('mine');
    expect(state.epic).toBeNull();
    expect(state.cards.map((c) => c.title)).toEqual(['Mine']);
  });

  it('drops cards with bad ids, unknown phases and extra fields, and marks the loss', () => {
    const hub = hubEpic({
      cards: [
        ...hubEpic().cards,
        { id: '../etc', title: 'bad id', column: 'x', columnState: 'done' },
        { id: 'card-d', title: 'Stray', columnState: 'weird', phaseId: 'nope', hubUrl: 'x' },
      ],
    });
    const state = mapHubBoardProgress(hub, 's1');
    expect(state.cards.map((c) => c.id)).toEqual(['card-a', 'card-b', 'card-c', 'card-d']);
    const stray = state.cards[3];
    expect(stray).toMatchObject({ phaseId: null, state: 'in_progress', column: '' });
    expect(stray).not.toHaveProperty('hubUrl');
    expect(state.truncated).toBe(true);
  });
});

describe('epic progress protocol', () => {
  const valid = (): EpicProgress => mapHubBoardProgress(hubEpic(), 's1');

  it('refuses another version and an epic state without an epic', () => {
    expect(parseEpicProgress({ ...valid(), version: 2 })).toBeNull();
    expect(parseEpicProgress({ ...valid(), epic: null })).toBeNull();
    expect(parseEpicProgress({ ...valid(), mode: 'board' })).toBeNull();
  });

  it('refuses counts that are missing or impossible', () => {
    const raw = valid();
    expect(parseEpicProgress({ ...raw, epic: { ...raw.epic, done: 4, total: 3 } })).toBeNull();
    const phases = raw.phases.map(({ done: _d, ...p }) => p);
    expect(parseEpicProgress({ ...raw, phases })?.phases).toEqual([]);
  });

  it('drops a card that does not parse and marks the state truncated', () => {
    const raw = valid();
    const parsed = parseEpicProgress({ ...raw, cards: [...raw.cards, { id: 'x y' }] });
    expect(parsed?.cards).toHaveLength(3);
    expect(parsed?.truncated).toBe(true);
  });

  it('parses the pushed event and the request', () => {
    expect(parseEditorBridgeEvent({ id: 'e1', type: 'epicProgress', state: valid() })).toEqual({
      id: 'e1',
      type: 'epicProgress',
      state: valid(),
    });
    expect(parseEditorBridgeEvent({ id: 'e1', type: 'epicProgress', state: {} })).toBeNull();
    expect(parseEditorBridgeRequest({ type: 'epicProgress' })).toEqual({
      ok: true,
      value: { type: 'epicProgress' },
    });
    expect(parseEditorBridgeRequest({ type: 'epicProgress', refresh: true })).toEqual({
      ok: true,
      value: { type: 'epicProgress', refresh: true },
    });
  });

  it('accepts a card target on the board tab and an epic target on the epic tab only', () => {
    expect(
      parseEditorBridgeRequest({ type: 'focusPanel', tab: 'board', target: { cardId: 'c-1' } }),
    ).toEqual({ ok: true, value: { type: 'focusPanel', tab: 'board', target: { cardId: 'c-1' } } });
    expect(
      parseEditorBridgeRequest({ type: 'focusPanel', tab: 'epic', target: { epicId: 'e-1' } }),
    ).toMatchObject({ ok: true });
    for (const bad of [
      { tab: 'chat', target: { cardId: 'c-1' } },
      { tab: 'board', target: { epicId: 'e-1' } },
      { tab: 'board', target: { cardId: 'c/../1' } },
      { tab: 'epic', target: { epicId: 'e-1', cardId: 'c-1' } },
    ]) {
      expect(parseEditorBridgeRequest({ type: 'focusPanel', ...bad })).toMatchObject({ ok: false });
    }
  });
});

describe('createHubBoardProgressFetcher', () => {
  it('reads the session board progress with the Hub key and no redirects', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(hubEpic())));
    const fetchProgress = createHubBoardProgressFetcher({
      getKey: () => 'ahub_key',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await fetchProgress(TARGET)).toEqual(hubEpic());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://hub.example.com/api/sessions/s1/board-progress');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('ahub_key');
  });

  it('throws on an HTTP error, naming only the host', async () => {
    const fetchProgress = createHubBoardProgressFetcher({
      getKey: () => 'k',
      fetch: (async () => new Response('no', { status: 503 })) as unknown as typeof fetch,
    });
    await expect(fetchProgress(TARGET)).rejects.toThrow('HTTP 503 from hub.example.com');
  });
});

describe('epic progress followers', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function harness(answers: Array<unknown | Error>, focused = true) {
    const pushes: EditorBridgeEventBody[] = [];
    const logs: string[] = [];
    let call = 0;
    const fetchProgress = vi.fn(async () => {
      const answer = answers[Math.min(call++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const focus = { value: focused };
    const followers = createEpicProgressFollowers({
      fetchProgress,
      isFocused: () => focus.value,
      push: vi.fn(async (_id: string, body: EditorBridgeEventBody) => {
        pushes.push(body);
        return { ok: true as const };
      }),
      log: (m) => logs.push(m),
    });
    const states = () =>
      pushes
        .map((p) => (p.type === 'epicProgress' ? p.state : null))
        .filter(Boolean) as EpicProgress[];
    return { followers, fetchProgress, states, logs, focus };
  }

  it('pushes the epic on start, polls while focused, and pushes again only on a board change', async () => {
    const moved = hubEpic();
    moved.cards[2] = { ...moved.cards[2], column: 'In Progress', columnState: 'in_progress' };
    const h = harness([hubEpic(), hubEpic(), moved]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()).toHaveLength(1);
    expect(h.states()[0].mode).toBe('epic');
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.focusedMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(2);
    expect(h.states()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.focusedMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(3);
    expect(h.states()).toHaveLength(2);
    expect(h.states()[1].cards[2]).toMatchObject({ column: 'In Progress', state: 'in_progress' });
    h.followers.stop('s1');
  });

  it('pushes the owner cards for a session with no epic', async () => {
    const h = harness([hubMine()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()[0]).toMatchObject({ mode: 'mine', epic: null });
    h.followers.stop('s1');
  });

  it('picks up a new linked epic on the next poll', async () => {
    const h = harness([hubMine(), hubEpic()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.focusedMs);
    expect(h.states().map((s) => s.mode)).toEqual(['mine', 'epic']);
    h.followers.stop('s1');
  });

  it('polls slower while the window does not have focus', async () => {
    const h = harness([hubEpic()], false);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.focusedMs * 2);
    expect(h.fetchProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.unfocusedMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(2);
    h.followers.stop('s1');
  });

  it('coalesces a burst of refreshes into one read', async () => {
    const h = harness([hubEpic()], false);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchProgress).toHaveBeenCalledTimes(1);
    const done = Promise.all([
      h.followers.refresh('s1'),
      h.followers.refresh('s1'),
      h.followers.refresh('s1'),
    ]);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.coalesceMs);
    await done;
    expect(h.fetchProgress).toHaveBeenCalledTimes(2);
    h.followers.stop('s1');
  });

  it('reads once more when a refresh lands during a read, not once per refresh', async () => {
    let release: (v: unknown) => void = () => {};
    const h = harness([hubEpic()]);
    h.fetchProgress.mockImplementationOnce(() => new Promise((r) => (release = r)));
    h.followers.start(TARGET);
    void h.followers.refresh('s1');
    void h.followers.refresh('s1');
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.coalesceMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(1);
    release(hubEpic());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchProgress).toHaveBeenCalledTimes(2);
    h.followers.stop('s1');
  });

  it('stops polling and drops the state when the window closes', async () => {
    const h = harness([hubEpic()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    h.followers.stop('s1');
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.unfocusedMs * 4);
    expect(h.fetchProgress).toHaveBeenCalledTimes(1);
    expect(await h.followers.current('s1')).toBeNull();
    expect(h.followers.sessions()).toEqual([]);
  });

  it('marks the Hub offline once, keeps the last board, backs off, then recovers', async () => {
    const down = new Error('connect ECONNREFUSED');
    const h = harness([hubEpic(), down, down, down, hubEpic()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.focusedMs);
    expect(h.states().map((s) => s.hubReachable)).toEqual([true, false]);
    expect(h.states()[1].cards).toHaveLength(3);
    // Backoff: 5s, then 10s.
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.offlineMinMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.offlineMinMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.offlineMinMs);
    expect(h.fetchProgress).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(EPIC_PROGRESS_POLL.offlineMinMs * 4);
    expect(h.states().map((s) => s.hubReachable)).toEqual([true, false, true]);
    expect(h.logs.filter((l) => l.includes('unreachable'))).toHaveLength(1);
    expect(h.logs.filter((l) => l.includes('reachable again'))).toHaveLength(1);
    h.followers.stop('s1');
  });

  it('shows an offline state when the Hub is down from the start', async () => {
    const h = harness([new Error('offline'), hubMine()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()[0]).toMatchObject({ hubReachable: false, loaded: false });
    expect(parseEpicProgress(h.states()[0])).not.toBeNull();
    h.followers.stop('s1');
  });

  it('replays the current state when the extension reconnects', async () => {
    const h = harness([hubEpic()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    h.followers.replay('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()).toHaveLength(2);
    h.followers.stop('s1');
  });
});

describe('bridge epic progress requests', () => {
  function setup() {
    const state = mapHubBoardProgress(hubEpic(), 's1');
    const epicProgress = {
      current: vi.fn(async () => state),
      refresh: vi.fn(async () => {}),
      replay: vi.fn(),
    };
    const focusPanelTab = vi.fn(() => true);
    const loadContext = vi.fn(async () => ({ sessionId: 's1', card: null, epicId: null }));
    const bridge = createEditorBridge({
      focusPanelTab,
      loadContext,
      epicProgress,
      newToken: () => 'token-1',
    });
    bridge.register(TARGET);
    return { bridge, epicProgress, focusPanelTab, loadContext, state };
  }

  it('answers with the current state, reading the Hub first on refresh', async () => {
    const h = setup();
    expect((await h.bridge.handle('token-1', { type: 'epicProgress' })).body).toEqual({
      ok: true,
      epicProgress: h.state,
    });
    expect(h.epicProgress.refresh).not.toHaveBeenCalled();
    await h.bridge.handle('token-1', { type: 'epicProgress', refresh: true });
    expect(h.epicProgress.refresh).toHaveBeenCalledWith('s1');
    await h.bridge.close();
  });

  it('opens a card on the board tab and an epic on the epic tab without a context lookup', async () => {
    const h = setup();
    const card = await h.bridge.handle('token-1', {
      type: 'focusPanel',
      tab: 'board',
      target: { cardId: 'card-b' },
    });
    expect(card.status).toBe(200);
    // The session itself has no linked epic; the view names the one it shows.
    const epic = await h.bridge.handle('token-1', {
      type: 'focusPanel',
      tab: 'epic',
      target: { epicId: 'epic-1' },
    });
    expect(epic.status).toBe(200);
    expect(h.loadContext).not.toHaveBeenCalled();
    expect(h.focusPanelTab.mock.calls).toEqual([
      ['s1', 'board', { cardId: 'card-b' }],
      ['s1', 'epic', { epicId: 'epic-1' }],
    ]);
    await h.bridge.close();
  });
});
