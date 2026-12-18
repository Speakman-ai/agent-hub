import type * as vscode from 'vscode';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  commands,
  memento,
  mockDocument,
  mockState,
  Position,
  Range,
  resetVscodeMock,
  window,
} from '../test/vscode-mock.js';
import { activate, COMMANDS } from './extension.js';
import type { BridgeSend } from './bridge-client.js';
import type { EditorBridgeEvent, EditorBridgeResponse } from '../../code-mode-editor-protocol.js';
import type { BranchWatch } from './branch.js';

// The Processes view probes the machine while visible; never run lsof or docker here.
vi.mock('./processes-probe.js', () => ({
  probeProcesses: vi.fn(async () => ({
    groups: [],
    dockerUnavailable: null,
    error: null,
    unsupported: false,
  })),
  stopProcess: vi.fn(),
  stopContainer: vi.fn(),
}));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')) as {
  displayName: string;
  activationEvents: string[];
  capabilities?: { untrustedWorkspaces?: { supported?: unknown } };
  contributes: {
    viewsContainers: Record<string, Array<{ id: string; title: string }>>;
    views: Record<string, Array<{ id: string; name: string }>>;
    commands: Array<{ command: string; title: string; category: string }>;
    menus: Record<string, Array<{ command: string }>>;
    keybindings: Array<{ command: string; key: string; mac: string; when: string }>;
  };
};

const CARD = { id: '22890ff9-06b2', shortId: '22890ff9', title: 'Bundled extension' };

function contextReply(card: typeof CARD | null = CARD, epicId: string | null = 'e1') {
  return { ok: true, context: { sessionId: 's1', card, epicId } } as EditorBridgeResponse;
}

function harness(opts: { send?: BridgeSend | null; branch?: string | null } = {}) {
  let pushEvent: ((event: EditorBridgeEvent) => void) | null = null;
  const eventsDispose = vi.fn();
  const extContext = {
    subscriptions: [] as Array<{ dispose(): unknown }>,
    workspaceState: memento(),
  };
  let branchChanged: ((b: string | null) => void) | null = null;
  const watch = vi.fn((_folder: string, onChange: (b: string | null) => void): BranchWatch => {
    branchChanged = onChange;
    return { current: () => (opts.branch === undefined ? 'main' : opts.branch), dispose: vi.fn() };
  });
  const send =
    opts.send !== undefined
      ? opts.send
      : vi.fn<BridgeSend>(async (msg) => (msg.type === 'context' ? contextReply() : { ok: true }));
  mockState.workspaceFolders = [{ uri: { fsPath: '/work/session-1' } }];
  activate(extContext as unknown as vscode.ExtensionContext, {
    send,
    watchBranch: watch,
    connectEvents: (onEvent) => {
      pushEvent = onEvent;
      return { dispose: eventsDispose };
    },
  });
  const item = mockState.statusItems[0];
  return {
    extContext,
    send,
    item,
    watch,
    eventsDispose,
    setBranch: (b: string | null) => branchChanged?.(b),
    push: (event: EditorBridgeEvent) => pushEvent?.(event),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => resetVscodeMock());

describe('manifest', () => {
  it('puts the existing checks tree in the Agent Hub CI panel and retains its context actions', () => {
    expect(manifest.contributes.viewsContainers.panel).toContainEqual(
      expect.objectContaining({ id: 'agentHubCI', title: 'Agent Hub CI' }),
    );
    expect(manifest.contributes.views.agentHubCI).toEqual([
      { id: 'agentHub.checks', name: 'Agent Hub CI' },
    ]);
    expect(manifest.contributes.views.agentHub.map((v) => v.id)).toEqual([
      'agentHub.session',
      'agentHub.changes',
      'agentHub.epic',
      'agentHub.processes',
    ]);
    // The Epic view only shows for a session with an epic.
    expect(manifest.contributes.views.agentHub.find((v) => v.id === 'agentHub.epic')).toEqual({
      id: 'agentHub.epic',
      name: 'Epic',
      when: 'agentHub.hasEpic',
    });
    expect(manifest.contributes.menus['view/item/context'].map((m) => m.command)).toEqual(
      expect.arrayContaining([
        'agentHub.review.askToFix',
        'agentHub.review.dispute',
        'agentHub.checks.openJobLog',
        'agentHub.checks.sendJobFailures',
        'agentHub.checks.sendFailure',
      ]),
    );
  });
  it('is named Agent Hub and contributes its palette commands', () => {
    expect(manifest.displayName).toBe('Agent Hub');
    expect(manifest.activationEvents).toEqual(['onStartupFinished']);
    expect(manifest.contributes.commands.map((c) => `${c.category}: ${c.title}`).sort()).toEqual([
      'Agent Hub: Accept agent change at cursor',
      'Agent Hub: Accept all agent changes in file',
      'Agent Hub: Accept edit',
      'Agent Hub: Ask agent to fix',
      'Agent Hub: Cancel review',
      'Agent Hub: Close browser',
      'Agent Hub: Copy card id',
      "Agent Hub: Discard this file's changes",
      'Agent Hub: Dispute',
      'Agent Hub: Edit selection',
      'Agent Hub: Finalize',
      'Agent Hub: Focus chat',
      'Agent Hub: Initialize git repository',
      'Agent Hub: Next agent change',
      'Agent Hub: Open AI providers settings',
      'Agent Hub: Open board',
      'Agent Hub: Open browser',
      'Agent Hub: Open browser without focusing it',
      'Agent Hub: Open card in panel',
      'Agent Hub: Open changes',
      'Agent Hub: Open committed changes',
      'Agent Hub: Open editor walkthrough',
      'Agent Hub: Open epic in panel',
      'Agent Hub: Open in panel',
      'Agent Hub: Open job log',
      'Agent Hub: Open linked epic',
      'Agent Hub: Open port in browser',
      'Agent Hub: Open the failure',
      'Agent Hub: Previous agent change',
      'Agent Hub: Refine edit',
      'Agent Hub: Refresh agent changes',
      'Agent Hub: Refresh epic',
      'Agent Hub: Refresh processes',
      'Agent Hub: Refresh session history',
      'Agent Hub: Reject agent change at cursor',
      'Agent Hub: Reject all agent changes in file',
      'Agent Hub: Reject edit',
      'Agent Hub: Reply',
      'Agent Hub: Review changes',
      'Agent Hub: Review changes against...',
      'Agent Hub: Send failure to chat',
      'Agent Hub: Send failures to chat',
      'Agent Hub: Send selection to Agent Hub',
      'Agent Hub: Show Tab completion errors',
      'Agent Hub: Show agent changes',
      'Agent Hub: Show changes from an earlier turn',
      'Agent Hub: Show review findings',
      'Agent Hub: Show the Agent Hub sidebar',
      'Agent Hub: Show the Agent changes view',
      'Agent Hub: Show the Session view',
      'Agent Hub: Show the finding',
      'Agent Hub: Stop all session processes',
      'Agent Hub: Stop automated turn',
      'Agent Hub: Stop process',
      'Agent Hub: Stop these processes',
      'Agent Hub: Tab completion options',
      'Agent Hub: Turn Tab completions on or off',
      'Agent Hub: Turn Tab completions on or off for this language',
    ]);
    expect(manifest.contributes.commands.map((c) => c.command).sort()).toEqual(
      Object.values(COMMANDS).sort(),
    );
  });

  it('puts Send selection in the editor context menu with a keybinding', () => {
    expect(manifest.contributes.menus['editor/context'].map((m) => m.command)).toEqual([
      COMMANDS.sendSelection,
      COMMANDS.inlineEdit,
    ]);
    expect(manifest.contributes.keybindings).toEqual([
      expect.objectContaining({ command: COMMANDS.sendSelection, when: 'editorTextFocus' }),
      { command: COMMANDS.reviewChanges, key: 'ctrl+alt+r', mac: 'cmd+alt+r' },
      ...[COMMANDS.accept, COMMANDS.reject, COMMANDS.next, COMMANDS.previous].map((command) =>
        expect.objectContaining({ command, when: 'editorTextFocus && agentHub.hasPendingHunks' }),
      ),
      expect.objectContaining({ command: COMMANDS.inlineEdit, key: 'ctrl+i', mac: 'cmd+i' }),
      // The same key accepts once a proposal is ready.
      expect.objectContaining({
        command: 'agentHub.inlineEdit.accept',
        key: 'ctrl+i',
        mac: 'cmd+i',
      }),
      expect.objectContaining({ command: 'agentHub.inlineEdit.accept', key: 'ctrl+enter' }),
      expect.objectContaining({
        command: 'agentHub.inlineEdit.reject',
        key: 'escape',
        // Esc dismisses Tab completion ghost text first, not the pending edit.
        when: expect.stringContaining('!inlineSuggestionVisible'),
      }),
    ]);
  });

  it('offers Dispute only on Finalize findings, Ask agent to fix on on-demand ones too', () => {
    const menus = manifest.contributes.menus as Record<
      string,
      Array<{ command: string; when?: string }>
    >;
    const whenOf = (menu: string, command: string) =>
      menus[menu].filter((m) => m.command === command).map((m) => m.when ?? '');
    const matches = (when: string, value: string) => {
      const re = /=~ \/(.*)\/$/.exec(when)?.[1];
      return re ? new RegExp(re).test(value) : false;
    };
    const finding = 'agentHubFinding online open';
    const onDemand = 'agentHubOnDemandFinding online open';
    for (const menu of ['view/item/context', 'comments/commentThread/title']) {
      for (const when of whenOf(menu, COMMANDS.dispute)) {
        expect(matches(when, finding)).toBe(true);
        expect(matches(when, onDemand)).toBe(false);
      }
      for (const when of whenOf(menu, COMMANDS.askToFix)) {
        expect(matches(when, finding)).toBe(true);
        expect(matches(when, onDemand)).toBe(true);
      }
    }
  });

  it('puts the finding actions on Agent Hub review threads and the checks view', () => {
    const menus = manifest.contributes.menus as Record<
      string,
      Array<{ command: string; when?: string }>
    >;
    expect(menus['comments/commentThread/context']).toEqual([
      expect.objectContaining({
        command: COMMANDS.reply,
        when: 'commentController == agentHub.review',
      }),
    ]);
    expect(
      menus['comments/commentThread/title']
        .filter((m) => m.when?.includes('agentHub.review'))
        .map((m) => m.command),
    ).toEqual([COMMANDS.askToFix, COMMANDS.dispute]);
    // Inline edit threads carry only their own actions.
    expect(
      menus['comments/commentThread/title']
        .filter((m) => m.when?.includes('agentHub.inlineEdit'))
        .map((m) => m.command),
    ).toEqual([
      'agentHub.inlineEdit.accept',
      'agentHub.inlineEdit.refine',
      'agentHub.inlineEdit.reject',
    ]);
    const hidden = menus.commandPalette.filter((m) => m.when === 'false').map((m) => m.command);
    expect(hidden).toEqual(
      expect.arrayContaining([
        COMMANDS.reply,
        COMMANDS.dispute,
        COMMANDS.askToFix,
        COMMANDS.reveal,
      ]),
    );
  });

  it('runs in Restricted Mode, which a fresh Code mode worktree opens in', () => {
    // Without this VS Code disables the extension until the user trusts the folder.
    expect(manifest.capabilities?.untrustedWorkspaces?.supported).toBe(true);
  });
});

describe('activate', () => {
  it('registers every contributed command and disposes them with the extension', () => {
    const { extContext } = harness();
    expect([...mockState.commands.keys()].sort()).toEqual(Object.values(COMMANDS).sort());
    for (const d of extContext.subscriptions) d.dispose();
    expect(mockState.commands.size).toBe(0);
  });

  it('keeps branch/card commands without duplicating the app status bar', async () => {
    const { item, watch } = harness();
    expect(watch).toHaveBeenCalledWith('/work/session-1', expect.any(Function));
    expect(item.visible).toBe(false);
    expect(item.command).toBe(COMMANDS.focusChat);
    expect(item.text).toBe('$(git-branch) main');
    await flush();
    expect(item.text).toBe('$(checklist) 22890ff9 Bundled extension  $(git-branch) main');
    expect(item.tooltip).toContain('Card 22890ff9: Bundled extension');
  });

  it('shows the branch only when the session has no linked card', async () => {
    const send = vi.fn<BridgeSend>(async () => contextReply(null, null));
    const { item } = harness({ send });
    await flush();
    expect(item.text).toBe('$(git-branch) main');
  });

  it('updates when the branch changes', async () => {
    const { item, setBranch } = harness();
    await flush();
    setBranch('feature/x');
    expect(item.text).toBe('$(checklist) 22890ff9 Bundled extension  $(git-branch) feature/x');
  });

  it('refreshes the card when the window regains focus', async () => {
    const send = vi.fn<BridgeSend>(async () => contextReply(null));
    const { item } = harness({ send });
    await flush();
    send.mockImplementation(async () => contextReply());
    for (const l of mockState.windowStateListeners) l({ focused: true });
    await flush();
    expect(item.text).toContain('22890ff9');
  });

  it('sends each command to its panel tab', async () => {
    const { send } = harness();
    await mockState.commands.get(COMMANDS.focusChat)!();
    await mockState.commands.get(COMMANDS.openBoard)!();
    await mockState.commands.get(COMMANDS.openEpic)!();
    const focusCalls = vi.mocked(send!).mock.calls.filter(([m]) => m.type === 'focusPanel');
    expect(focusCalls.map(([m]) => m)).toEqual([
      { type: 'focusPanel', tab: 'chat' },
      { type: 'focusPanel', tab: 'board' },
      { type: 'focusPanel', tab: 'epic' },
    ]);
  });

  it('shows an info message when the session has no epic', async () => {
    const send = vi.fn<BridgeSend>(async (msg) =>
      msg.type === 'context'
        ? contextReply(null, null)
        : { ok: false, error: 'no-epic', message: 'This session is not linked to an epic.' },
    );
    harness({ send });
    await mockState.commands.get(COMMANDS.openEpic)!();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'This session is not linked to an epic.',
    );
  });

  it('warns instead of failing silently when the editor has no bridge', async () => {
    const { item } = harness({ send: null, branch: null });
    expect(item.text).toBe('$(comment-discussion) Agent Hub');
    await mockState.commands.get(COMMANDS.focusChat)!();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('not connected to an Agent Hub session'),
    );
  });
});

describe('epic view', () => {
  it('redraws the Epic view when main pushes epic progress, and acks it', async () => {
    const { push, send } = harness();
    const view = mockState.treeViews.find((v) => v.id === 'agentHub.epic')!;
    push({
      type: 'epicProgress',
      id: 'e9',
      state: {
        version: 2,
        sessionId: 's1',
        hubReachable: true,
        loaded: true,
        epic: null,
        phases: [],
        cards: [],
        truncated: false,
      },
    });
    await flush();
    expect(view.message).toBe('This session has no epic.');
    expect(send).toHaveBeenCalledWith({ type: 'ack', id: 'e9' });
  });
});

describe('open file from the panel', () => {
  it('opens preview tabs for a single click and pins them for a double click', async () => {
    const { push } = harness();
    for (const preview of [true, false]) {
      push({
        type: 'openFile',
        id: preview ? 'e1' : 'e2',
        path: '/work/session-1/src/a.ts',
        line: 1,
        column: 1,
        preview,
      });
      await flush();
      expect(commands.executeCommand).toHaveBeenCalledWith(
        'vscode.open',
        expect.objectContaining({ fsPath: '/work/session-1/src/a.ts' }),
        expect.objectContaining({ preview }),
      );
    }
  });
  it('acks the event, then opens the path at the line and column and reveals it', async () => {
    const { push, send } = harness();
    push({ type: 'openFile', id: 'e1', path: '/work/session-1/src/a.ts', line: 2, column: 3 });
    await flush();
    expect(mockState.shown).toEqual([
      {
        path: '/work/session-1/src/a.ts',
        selection: new Range(new Position(1, 2), new Position(1, 2)),
        revealed: new Range(new Position(1, 2), new Position(1, 2)),
      },
    ]);
    expect(send).toHaveBeenCalledWith({ type: 'ack', id: 'e1' });
  });

  it('clamps a line past the end of the file', async () => {
    const { push } = harness();
    push({ type: 'openFile', id: 'e1', path: '/work/session-1/src/a.ts', line: 99, column: 1 });
    await flush();
    expect(mockState.shown[0].selection.start).toEqual(new Position(2, 0));
  });

  it('warns when the file cannot be opened', async () => {
    const { push } = harness();
    mockState.missingFiles.add('/work/session-1/gone.ts');
    push({ type: 'openFile', id: 'e1', path: '/work/session-1/gone.ts', line: 1, column: 1 });
    await flush();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('could not open the file'),
    );
  });

  it('closes the events stream with the extension', () => {
    const { extContext, eventsDispose } = harness();
    for (const d of extContext.subscriptions) d.dispose();
    expect(eventsDispose).toHaveBeenCalled();
  });
});

describe('send selection', () => {
  const TEXT = 'line one\nline two\nline three';

  function withEditor(
    selection: { start: [number, number]; end: [number, number]; active?: [number, number] },
    fsPath = '/work/session-1/src/a.ts',
  ) {
    const start = new Position(...selection.start);
    const end = new Position(...selection.end);
    mockState.activeTextEditor = {
      document: mockDocument(fsPath, TEXT),
      selection: Object.assign(new Range(start, end), {
        isEmpty: start.line === end.line && start.character === end.character,
        active: new Position(...(selection.active ?? selection.end)),
      }),
    };
  }

  const selectionCalls = (send: BridgeSend | null | undefined) =>
    vi
      .mocked(send!)
      .mock.calls.map(([m]) => m)
      .filter((m) => m.type === 'sendSelection');

  it('sends the selected text with its worktree-relative path and line range', async () => {
    const { send } = harness();
    withEditor({ start: [0, 5], end: [1, 4] });
    await mockState.commands.get(COMMANDS.sendSelection)!();
    expect(selectionCalls(send)).toEqual([
      {
        type: 'sendSelection',
        selection: {
          path: 'src/a.ts',
          startLine: 1,
          endLine: 2,
          languageId: 'typescript',
          text: 'one\nline',
        },
      },
    ]);
  });

  it('sends the current line when nothing is selected', async () => {
    const { send } = harness();
    withEditor({ start: [2, 3], end: [2, 3] });
    await mockState.commands.get(COMMANDS.sendSelection)!();
    expect(selectionCalls(send)[0]).toMatchObject({
      selection: { startLine: 3, endLine: 3, text: 'line three' },
    });
  });

  it('refuses a file outside the worktree', async () => {
    const { send } = harness();
    withEditor({ start: [0, 0], end: [0, 4] }, '/elsewhere/b.ts');
    await mockState.commands.get(COMMANDS.sendSelection)!();
    expect(selectionCalls(send)).toEqual([]);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('inside the session worktree'),
    );
  });

  it("shows main's error when the panel cannot take it", async () => {
    const send = vi.fn<BridgeSend>(async (msg) =>
      msg.type === 'context'
        ? contextReply()
        : { ok: false, error: 'no-panel', message: 'The Agent Hub panel is offline.' },
    );
    harness({ send });
    withEditor({ start: [0, 0], end: [0, 4] });
    await mockState.commands.get(COMMANDS.sendSelection)!();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: The Agent Hub panel is offline.',
    );
  });
});

describe('automated turn status item', () => {
  it('keeps Stop automation available without duplicating the app indicator', async () => {
    const h = harness();
    const automated = mockState.statusItems.find((i) => i.id === 'agentHub.automatedTurn')!;
    expect(automated.visible).toBe(false);
    expect(automated.command).toBe(COMMANDS.stopAutomatedTurn);

    h.push({
      type: 'automatedTurn',
      id: 'ev1',
      state: { source: 'Poller', startedAt: Date.now(), stopping: false },
    });
    expect(automated.visible).toBe(false);
    expect(automated.text).toBe('$(robot) Poller running');

    await mockState.commands.get(COMMANDS.stopAutomatedTurn)!();
    expect(h.send).toHaveBeenCalledWith({ type: 'stopAutomatedTurn' });

    h.push({ type: 'automatedTurn', id: 'ev2', state: null });
    expect(automated.visible).toBe(false);
  });
});
