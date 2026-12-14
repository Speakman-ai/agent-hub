import type * as vscode from 'vscode';
import { commands, mockState, resetVscodeMock, type MockTreeView } from '../test/vscode-mock.js';
import type {
  EditorBridgeRequest,
  EditorBridgeResponse,
  SessionHistory,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { SESSION_COMMANDS, SESSION_VIEW_ID, registerSessionHistory } from './session-history.js';
import type { SessionDiff, SessionNode } from './session-history-tree.js';

const FOLDER = '/work/session-1';
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const PARENT = 'a'.repeat(40);

const HISTORY: SessionHistory = {
  kind: 'branch',
  changes: {
    diffBase: 'branch',
    baseBranch: 'main',
    baseSha: BASE,
    headSha: HEAD,
    branch: 'feature',
    files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }],
    truncated: false,
    scope: 'committed',
  },
  commits: [{ sha: HEAD, shortSha: 'ccccccc', subject: 'Edit a', author: 'Dev', date: '' }],
  commitsTruncated: false,
};

function harness(reply?: (msg: EditorBridgeRequest) => EditorBridgeResponse) {
  const send = vi.fn<BridgeSend>(async (msg) => {
    if (reply) return reply(msg);
    if (msg.type === 'sessionHistory') return { ok: true, history: HISTORY };
    if (msg.type === 'sessionCommitFiles') {
      return {
        ok: true,
        commitFiles: {
          sha: msg.sha,
          parentSha: PARENT,
          files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }],
          truncated: false,
        },
      };
    }
    return { ok: true };
  });
  const opened: SessionDiff[] = [];
  const ctx = { subscriptions: [] as Array<{ dispose(): unknown }> };
  let onHeadMove: () => void = () => {};
  const session = registerSessionHistory(ctx as unknown as vscode.ExtensionContext, {
    send,
    folder: FOLDER,
    openDiff: async (diff) => {
      opened.push(diff);
    },
    watchHead: (_folder, onMove) => {
      onHeadMove = onMove;
      return { dispose: () => {} };
    },
  });
  const view = mockState.treeViews.find((v) => v.id === SESSION_VIEW_ID) as MockTreeView;
  const children = async (node?: SessionNode) =>
    (await view.provider.getChildren(node)) as SessionNode[];
  return { session, send, view, opened, children, headMoved: () => onHeadMove() };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const historyCalls = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.filter(([m]) => (m as EditorBridgeRequest).type === 'sessionHistory').length;

beforeEach(() => resetVscodeMock());

describe('Session view', () => {
  it('lists commits and committed changes, and opens the diff each click asks for', async () => {
    const { children, view, opened } = harness();
    await flush();
    const [commitsSection, changesSection] = await children();
    expect(view.provider.getTreeItem(changesSection).label).toBe('Changes vs main');

    const [commit] = await children(commitsSection);
    expect(view.provider.getTreeItem(commit).label).toBe('Edit a');
    const [commitFile] = await children(commit);
    await commands.executeCommand(SESSION_COMMANDS.openSessionDiff, commitFile);

    const [folder] = await children(changesSection);
    const [changeFile] = await children(folder);
    const item = view.provider.getTreeItem(changeFile);
    expect(item.command?.command).toBe(SESSION_COMMANDS.openSessionDiff);
    await commands.executeCommand(SESSION_COMMANDS.openSessionDiff, changeFile);

    expect(opened).toEqual([
      { root: FOLDER, path: 'src/a.ts', base: PARENT, head: HEAD },
      { root: FOLDER, path: 'src/a.ts', base: BASE, head: HEAD },
    ]);
  });

  it("shows the Hub's reason when a desktop-run session's computer cannot answer", async () => {
    const { children, view } = harness(() => ({
      ok: false,
      error: 'unavailable',
      message: 'The computer this session runs on is offline.',
    }));
    await flush();
    const [row] = await children();
    expect(view.provider.getTreeItem(row).label).toBe(
      'The computer this session runs on is offline.',
    );
  });

  it('explains a work-in-place session instead of listing a branch', async () => {
    const { children, view } = harness(() => ({ ok: true, history: { kind: 'in-place' } }));
    await flush();
    const [row] = await children();
    expect(view.provider.getTreeItem(row).label).toContain('no branch of its own');
  });

  it('reloads on turn end, on HEAD moves and on the refresh command', async () => {
    const { session, send, headMoved } = harness();
    await flush();
    expect(historyCalls(send)).toBe(1);
    session.onTurnEnded();
    await flush();
    headMoved();
    await flush();
    await commands.executeCommand(SESSION_COMMANDS.refreshSession);
    expect(historyCalls(send)).toBe(4);
  });

  it('waits until a hidden view is shown again before reading the Hub', async () => {
    const { session, send, view } = harness();
    await flush();
    view.setVisible(false);
    session.onTurnEnded();
    await flush();
    expect(historyCalls(send)).toBe(1);
    view.setVisible(true);
    await flush();
    expect(historyCalls(send)).toBe(2);
  });

  it('reveals the view without taking keyboard focus', async () => {
    const { session, view, children } = harness();
    await session.revealWithoutFocus();
    const [first] = await children();
    expect(view.reveal).toHaveBeenCalledWith(first, { focus: false, select: false });
  });

  it('opens the container when the reveal fails', async () => {
    const { session, view } = harness();
    view.reveal.mockRejectedValueOnce(new Error('no view'));
    mockState.commands.set('workbench.view.extension.agentHub', () => undefined);
    const run = vi.spyOn(commands, 'executeCommand');
    await session.revealWithoutFocus();
    expect(run).toHaveBeenCalledWith('workbench.view.extension.agentHub');
  });
});
