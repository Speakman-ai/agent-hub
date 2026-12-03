import type * as vscode from 'vscode';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mockState, resetVscodeMock, window } from '../test/vscode-mock.js';
import { activate, COMMANDS } from './extension.js';
import type { BridgeSend } from './bridge-client.js';
import type { EditorBridgeResponse } from '../../code-mode-editor-protocol.js';
import type { BranchWatch } from './branch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')) as {
  displayName: string;
  activationEvents: string[];
  capabilities?: { untrustedWorkspaces?: { supported?: unknown } };
  contributes: { commands: Array<{ command: string; title: string; category: string }> };
};

const CARD = { id: '22890ff9-06b2', shortId: '22890ff9', title: 'Bundled extension' };

function contextReply(card: typeof CARD | null = CARD, epicId: string | null = 'e1') {
  return { ok: true, context: { sessionId: 's1', card, epicId } } as EditorBridgeResponse;
}

function harness(opts: { send?: BridgeSend | null; branch?: string | null } = {}) {
  const extContext = { subscriptions: [] as Array<{ dispose(): unknown }> };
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
  activate(extContext as unknown as vscode.ExtensionContext, { send, watchBranch: watch });
  const item = mockState.statusItems[0];
  return { extContext, send, item, watch, setBranch: (b: string | null) => branchChanged?.(b) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => resetVscodeMock());

describe('manifest', () => {
  it('is named Agent Hub and contributes the three palette commands', () => {
    expect(manifest.displayName).toBe('Agent Hub');
    expect(manifest.activationEvents).toEqual(['onStartupFinished']);
    expect(manifest.contributes.commands.map((c) => `${c.category}: ${c.title}`).sort()).toEqual([
      'Agent Hub: Focus chat',
      'Agent Hub: Open board',
      'Agent Hub: Open linked epic',
    ]);
    expect(manifest.contributes.commands.map((c) => c.command).sort()).toEqual(
      Object.values(COMMANDS).sort(),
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

  it('shows the card and branch once the context arrives; clicking focuses chat', async () => {
    const { item, watch } = harness();
    expect(watch).toHaveBeenCalledWith('/work/session-1', expect.any(Function));
    expect(item.visible).toBe(true);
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
