import type * as vscode from 'vscode';
import {
  mockState,
  resetVscodeMock,
  TreeItemCollapsibleState,
  window,
  type MockTreeView,
} from '../test/vscode-mock.js';
import type {
  EditorBridgeRequest,
  EditorBridgeResponse,
  EpicProgress,
  EpicProgressCard,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { EPIC_COMMANDS, EPIC_VIEW_ID, registerEpicProgress } from './epic-progress.js';
import { buildEpicTree, epicViewMessage, type EpicNode, type PhaseNode } from './epic-tree.js';

function card(id: string, over: Partial<EpicProgressCard> = {}): EpicProgressCard {
  return {
    id,
    shortId: id.slice(0, 8),
    title: `Card ${id}`,
    column: 'To Do',
    state: 'not_started',
    assignee: null,
    phaseId: null,
    blocked: false,
    current: false,
    ...over,
  };
}

function epicState(over: Partial<EpicProgress> = {}): EpicProgress {
  return {
    version: 1,
    sessionId: 's1',
    hubReachable: true,
    loaded: true,
    mode: 'epic',
    epic: { id: 'epic-1', name: 'Code mode', state: 'in_progress', done: 1, total: 5 },
    phases: [
      { id: 'ph-1', name: 'Phase 1', current: false, done: 1, total: 1 },
      { id: 'ph-2', name: 'Phase 2', current: true, done: 0, total: 2 },
      { id: 'ph-3', name: 'Phase 3', current: false, done: 0, total: 1 },
    ],
    cards: [
      card('a', { phaseId: 'ph-1', column: 'Done', state: 'done' }),
      card('b', { phaseId: 'ph-1', column: 'Cancelled', state: 'cancelled' }),
      card('c', {
        phaseId: 'ph-2',
        column: 'In Progress',
        state: 'in_progress',
        assignee: 'Dev',
        current: true,
      }),
      card('d', { phaseId: 'ph-2', blocked: true }),
      card('e', { phaseId: 'ph-3' }),
      card('f'),
    ],
    truncated: false,
    ...over,
  };
}

function mineState(): EpicProgress {
  return {
    ...epicState(),
    mode: 'mine',
    epic: null,
    phases: [],
    cards: [
      card('m1', { column: 'To Do' }),
      card('m2', { column: 'In Progress', state: 'in_progress' }),
      card('m3', { column: 'To Do' }),
    ],
  };
}

describe('buildEpicTree', () => {
  it('puts the epic first, then phases in saved order with their cards and counts', () => {
    const rows = buildEpicTree(epicState());
    expect(rows.map((r) => r.kind)).toEqual(['epic', 'phase', 'phase', 'phase', 'phase']);
    // Cancelled cards count neither as done nor as left.
    expect(rows[0]).toMatchObject({ kind: 'epic', done: 1, total: 5 });
    const phases = rows.slice(1) as PhaseNode[];
    expect(phases.map((p) => [p.phase?.name ?? null, p.done, p.total, p.finished])).toEqual([
      ['Phase 1', 1, 1, true],
      ['Phase 2', 0, 2, false],
      ['Phase 3', 0, 1, false],
      [null, 0, 1, false],
    ]);
    expect(phases[1].cards.map((c) => c.card.id)).toEqual(['c', 'd']);
  });

  it("shows the Hub's counts, not the listed cards, when the list is trimmed", () => {
    const state = epicState({
      epic: { id: 'epic-1', name: 'Code mode', state: 'in_progress', done: 300, total: 301 },
      phases: [
        { id: 'ph-1', name: 'Phase 1', current: false, done: 300, total: 300 },
        { id: 'ph-2', name: 'Phase 2', current: true, done: 0, total: 1 },
      ],
      cards: [card('c', { phaseId: 'ph-2', state: 'in_progress', current: true })],
      truncated: true,
    });
    const rows = buildEpicTree(state);
    expect(rows[0]).toMatchObject({ done: 300, total: 301 });
    expect(rows[1]).toMatchObject({ done: 300, total: 300, finished: true, cards: [] });
    expect(rows[2]).toMatchObject({ done: 0, total: 1, finished: false });
    expect(epicViewMessage(state, true)).toMatch(/counts include them/);
  });

  it('groups the owner cards by column when the session has no epic', () => {
    const rows = buildEpicTree(mineState());
    expect(rows.map((r) => (r.kind === 'column' ? [r.column, r.cards.length] : null))).toEqual([
      ['To Do', 2],
      ['In Progress', 1],
    ]);
  });

  it('is empty until the Hub has answered', () => {
    expect(buildEpicTree(null)).toEqual([]);
    expect(buildEpicTree({ ...epicState(), loaded: false })).toEqual([]);
  });

  it('says why the tree is empty', () => {
    expect(epicViewMessage(null, false)).toMatch(/not connected/);
    expect(epicViewMessage(null, true)).toMatch(/Loading/);
    expect(epicViewMessage({ ...epicState(), hubReachable: false }, true)).toMatch(
      /unreachable\. Showing the last board/,
    );
    expect(epicViewMessage({ ...epicState(), cards: [] }, true)).toMatch(/no cards yet/);
    expect(epicViewMessage({ ...mineState(), cards: [] }, true)).toMatch(/no epic/);
    expect(epicViewMessage(epicState(), true)).toBeUndefined();
  });
});

describe('Epic view', () => {
  beforeEach(() => resetVscodeMock());

  function harness(reply?: (msg: EditorBridgeRequest) => EditorBridgeResponse) {
    const send = vi.fn<BridgeSend>(async (msg) =>
      reply
        ? reply(msg)
        : msg.type === 'epicProgress'
          ? { ok: true, epicProgress: epicState() }
          : { ok: true },
    );
    const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
    const epic = registerEpicProgress(context as unknown as vscode.ExtensionContext, send);
    const view = mockState.treeViews.find((v) => v.id === EPIC_VIEW_ID) as MockTreeView;
    const top = () => view.provider.getChildren() as EpicNode[];
    const item = (node: EpicNode) => view.provider.getTreeItem(node);
    return { send, epic, view, top, item, context };
  }

  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('loads the epic on start: phases in order, current phase marked, done phases collapsed', async () => {
    const h = harness();
    await flush();
    expect(h.send).toHaveBeenCalledWith({ type: 'epicProgress' });
    expect(h.view.title).toBe('Epic');
    expect(h.view.message).toBeUndefined();
    const [epicRow, p1, p2, p3, loose] = h.top();
    expect(h.item(epicRow)).toMatchObject({ label: 'Code mode', description: '1/5 done' });
    expect(h.item(p1)).toMatchObject({
      label: 'Phase 1',
      collapsibleState: TreeItemCollapsibleState.Collapsed,
    });
    expect(h.item(p2)).toMatchObject({
      label: 'Phase 2',
      description: '0/2 · running now',
      collapsibleState: TreeItemCollapsibleState.Expanded,
    });
    expect((h.item(p2).iconPath as { id: string }).id).toBe('play-circle');
    expect(h.item(p3).description).toBe('0/1');
    expect(h.item(loose).label).toBe('Not in a phase');
  });

  it('highlights the session card and marks a blocked one', async () => {
    const h = harness();
    await flush();
    const [own, blocked] = h.view.provider.getChildren(h.top()[2]) as EpicNode[];
    const ownItem = h.item(own);
    expect(ownItem.label).toEqual({ label: 'Card c', highlights: [[0, 6]] });
    expect(ownItem.description).toBe('In Progress · Dev · this session');
    expect((ownItem.iconPath as { color?: { id: string } }).color?.id).toBe('charts.blue');
    const blockedItem = h.item(blocked);
    expect(blockedItem.label).toEqual({ label: 'Card d' });
    expect(blockedItem.description).toBe('To Do · blocked');
    expect((blockedItem.iconPath as { id: string }).id).toBe('error');
  });

  it('shows My cards by column when the session has no epic', async () => {
    const h = harness((msg) =>
      msg.type === 'epicProgress' ? { ok: true, epicProgress: mineState() } : { ok: true },
    );
    await flush();
    expect(h.view.title).toBe('My cards');
    expect(h.top().map((n) => h.item(n).label)).toEqual(['To Do', 'In Progress']);
  });

  it('redraws on a pushed update, and an older request answer does not undo it', async () => {
    let answer: (r: EditorBridgeResponse) => void = () => {};
    const send = vi.fn<BridgeSend>(() => new Promise((r) => (answer = r)));
    const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
    const epic = registerEpicProgress(context as unknown as vscode.ExtensionContext, send);
    const view = mockState.treeViews.find((v) => v.id === EPIC_VIEW_ID)!;
    expect(view.message).toMatch(/Loading/);
    // The first answer is still out when main pushes a newer board.
    epic.onState(mineState());
    expect(view.title).toBe('My cards');
    answer({ ok: true, epicProgress: epicState() });
    await flush();
    expect(view.title).toBe('My cards');
    epic.onState({ ...epicState(), hubReachable: false });
    expect(view.title).toBe('Epic');
    expect(view.message).toMatch(/unreachable/);
  });

  it('opens a clicked card on the panel Board tab and the epic on the Epic tab', async () => {
    const h = harness();
    await flush();
    const [epicRow, , p2] = h.top();
    const [own] = h.view.provider.getChildren(p2) as EpicNode[];
    const cardCommand = h.item(own).command!;
    await mockState.commands.get(cardCommand.command)!(...(cardCommand.arguments ?? []));
    const epicCommand = h.item(epicRow).command!;
    await mockState.commands.get(epicCommand.command)!(...(epicCommand.arguments ?? []));
    await mockState.commands.get(EPIC_COMMANDS.epicOpenInPanel)!(own);
    expect(h.send.mock.calls.slice(1).map(([m]) => m)).toEqual([
      { type: 'focusPanel', tab: 'board', target: { cardId: 'c' } },
      { type: 'focusPanel', tab: 'epic', target: { epicId: 'epic-1' } },
      { type: 'focusPanel', tab: 'board', target: { cardId: 'c' } },
    ]);
  });

  it('copies a card id and refreshes on request', async () => {
    const h = harness();
    await flush();
    const [own] = h.view.provider.getChildren(h.top()[2]) as EpicNode[];
    await mockState.commands.get(EPIC_COMMANDS.epicCopyCardId)!(own);
    expect(mockState.clipboard).toBe('c');
    await mockState.commands.get(EPIC_COMMANDS.epicRefresh)!();
    expect(h.send).toHaveBeenLastCalledWith({ type: 'epicProgress', refresh: true });
  });

  it('warns when the panel cannot open the card', async () => {
    const h = harness((msg) =>
      msg.type === 'focusPanel'
        ? { ok: false, error: 'no-window', message: 'The Code mode window is closed.' }
        : { ok: true, epicProgress: epicState() },
    );
    await flush();
    const [own] = h.view.provider.getChildren(h.top()[2]) as EpicNode[];
    await mockState.commands.get(EPIC_COMMANDS.epicOpenCard)!(own);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: The Code mode window is closed.',
    );
  });

  it('says it is not connected without a bridge', () => {
    const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
    registerEpicProgress(context as unknown as vscode.ExtensionContext, null);
    const view = mockState.treeViews.find((v) => v.id === EPIC_VIEW_ID)!;
    expect(view.message).toMatch(/not connected/);
  });
});
