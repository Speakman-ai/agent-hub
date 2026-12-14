import type * as vscode from 'vscode';
import {
  fireTextDocumentChange,
  mockState,
  resetVscodeMock,
  Uri,
  window,
  workspace,
  type MockTreeView,
} from '../test/vscode-mock.js';
import {
  MAX_DIFF_BYTES,
  type EditorBridgeRequest,
  type EditorBridgeResponse,
  type TurnChangesSummary,
} from '../../code-mode-editor-protocol.js';
import {
  CHANGES_COMMANDS,
  CHANGES_STATE_KEY,
  CHANGES_VIEW_ID,
  registerAgentChanges,
} from './agent-changes.js';
import type { BridgeSend } from './bridge-client.js';
import { buildChangeTree, CHANGE_SCHEME, TURN_SCHEME, type FileNode } from './changes-tree.js';

const FOLDER = '/work/session-1';

function turn(id: string, files: TurnChangesSummary['files'], at = '10:01'): TurnChangesSummary {
  return {
    turnId: id,
    startedAt: `2026-12-03T10:00:00.000Z`,
    finishedAt: `2026-12-03T${at}:00.000Z`,
    files,
    truncated: false,
  };
}

const LAST = turn('t2', [
  { path: 'README.md', status: 'modified', additions: 2, deletions: 1 },
  { path: 'src/new.ts', status: 'added', additions: 4, deletions: 0 },
  { path: 'src/gone.ts', status: 'deleted', additions: 0, deletions: 3 },
  {
    path: 'src/util/moved.ts',
    oldPath: 'src/old.ts',
    status: 'renamed',
    additions: 0,
    deletions: 0,
  },
  { path: 'img/logo.png', status: 'modified', additions: null, deletions: null },
]);
const EARLIER = turn(
  't1',
  [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 1 }],
  '09:00',
);

function harness(
  opts: {
    turns?: TurnChangesSummary[];
    reply?: (msg: EditorBridgeRequest) => EditorBridgeResponse;
  } = {},
) {
  const send = vi.fn<BridgeSend>(async (msg) => {
    if (opts.reply) return opts.reply(msg);
    if (msg.type === 'turns') return { ok: true, turns: opts.turns ?? [] };
    if (msg.type === 'turnFile')
      return { ok: true, file: { kind: 'text', text: `start of ${msg.path}` } };
    return { ok: true };
  });
  const ctx = { subscriptions: [] as Array<{ dispose(): unknown }> };
  const changes = registerAgentChanges(ctx as unknown as vscode.ExtensionContext, send, FOLDER);
  const view = mockState.treeViews.find((v) => v.id === CHANGES_VIEW_ID) as MockTreeView;
  const statusItem = mockState.statusItems.find((i) => i.id === 'agentHub.changes')!;
  return { changes, send, view, statusItem };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function fileNode(changes: ReturnType<typeof harness>['changes'], p: string): FileNode {
  for (const root of changes.roots()) {
    if (root.kind === 'file' && root.change.path === p) return root;
    if (root.kind === 'folder') {
      const found = root.files.find((f) => f.change.path === p);
      if (found) return found;
    }
  }
  throw new Error(`no node for ${p}`);
}

function state(): unknown {
  const calls = mockState.executed.filter(
    (c) => c.id === 'setContext' && c.args[0] === CHANGES_STATE_KEY,
  );
  return calls[calls.length - 1]?.args[1];
}

beforeEach(() => resetVscodeMock());

describe('buildChangeTree', () => {
  it('puts root files first, then one row per folder, sorted', () => {
    const roots = buildChangeTree(LAST);
    expect(roots.map((r) => (r.kind === 'file' ? r.change.path : `${r.path}/`))).toEqual([
      'README.md',
      'img/',
      'src/',
      'src/util/',
    ]);
    const src = roots.find((r) => r.kind === 'folder' && r.path === 'src');
    expect(src?.kind === 'folder' && src.files.map((f) => f.change.path)).toEqual([
      'src/gone.ts',
      'src/new.ts',
    ]);
  });
});

describe('Agent changes view', () => {
  it('loads earlier turns on start and shows the latest', async () => {
    const { changes, view, statusItem } = harness({ turns: [LAST, EARLIER] });
    expect(state()).toBe('noTurns');
    await flush();
    expect(changes.current()?.turnId).toBe('t2');
    expect(view.badge).toEqual({ value: 5, tooltip: '5 files changed during the last turn' });
    expect(statusItem.visible).toBe(true);
    expect(statusItem.text).toBe('$(diff) 5');
    expect(state()).toBe('files');
  });

  it('shows the pushed turn, its status badges and line counts', async () => {
    const { changes, view } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    const item = view.provider.getTreeItem(fileNode(changes, 'src/util/moved.ts'));
    expect(item.label).toBe('moved.ts');
    expect(item.description).toBe('from src/old.ts  +0 -0');
    expect(item.resourceUri?.scheme).toBe(CHANGE_SCHEME);
    const badge = mockState.decorationProviders[0].provideFileDecoration(item.resourceUri!) as {
      badge: string;
    };
    expect(badge.badge).toBe('R');
    // Badges stay out of the explorer.
    expect(mockState.decorationProviders[0].provideFileDecoration(Uri.file('/x'))).toBeUndefined();
    expect(view.provider.getTreeItem(fileNode(changes, 'img/logo.png')).description).toBe('');
  });

  it('has an empty state when the last turn changed nothing', async () => {
    const { changes, statusItem, view } = harness();
    await flush();
    changes.onTurnChanges(turn('t3', []));
    expect(state()).toBe('empty');
    expect(statusItem.visible).toBe(false);
    expect(view.badge).toBeUndefined();
  });

  it('says a turn switched branches instead of listing the two branches as edits', async () => {
    const { changes, statusItem, view } = harness();
    await flush();
    changes.onTurnChanges({
      ...turn('t3', []),
      headMove: {
        from: { sha: 'a'.repeat(40), branch: 'ryan/desktop-local-code-mode-fixes' },
        to: { sha: 'b'.repeat(40), branch: 'main' },
      },
    });
    expect(state()).toBe('switched');
    expect(changes.roots()).toEqual([]);
    expect(view.message).toContain('switched from ryan/desktop-local-code-mode-fixes to main');
    expect(view.description).toBe('Switched ryan/desktop-local-code-mode-fixes to main');
    expect(statusItem.visible).toBe(false);
    expect(view.badge).toBeUndefined();

    changes.onTurnChanges(
      turn('t4', [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0 }], '10:02'),
    );
    expect(state()).toBe('files');
    expect(view.message).toBeUndefined();
  });

  it('names a switch at the same commit and still lists its files', async () => {
    const { changes, view } = harness();
    await flush();
    const sha = 'a'.repeat(40);
    changes.onTurnChanges({
      ...turn('t3', [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0 }]),
      headMove: { from: { sha, branch: 'main' }, to: { sha, branch: 'feature' } },
    });
    expect(state()).toBe('files');
    expect(changes.roots()).toHaveLength(1);
    expect(view.message).toContain('switched from main to feature at the same commit');
    expect(view.description).toBe('Switched main to feature, 1 file changed');
  });

  it('names a reset or rebase on the same branch by its commits', async () => {
    const { changes, view } = harness();
    await flush();
    changes.onTurnChanges({
      ...turn('t3', []),
      headMove: {
        from: { sha: 'a'.repeat(40), branch: 'main' },
        to: { sha: 'b'.repeat(40), branch: 'main' },
      },
    });
    expect(view.message).toContain('main moved from aaaaaaa to bbbbbbb (a reset or rebase)');
    expect(view.description).toBe('Moved main');
  });

  it('switches to an earlier turn from the picker, and back to the newest on the next turn', async () => {
    const { changes, view } = harness({ turns: [LAST, EARLIER] });
    await flush();
    mockState.quickPickAnswer = { turnId: 't1' };
    await mockState.commands.get(CHANGES_COMMANDS.pickTurn)!();
    expect(changes.current()?.turnId).toBe('t1');
    expect(view.title).toBe('Agent changes (earlier turn)');
    changes.onTurnChanges(
      turn('t4', [{ path: 'b.ts', status: 'added', additions: 1, deletions: 0 }], '11:00'),
    );
    expect(changes.current()?.turnId).toBe('t4');
    expect(view.title).toBe('Agent changes');
  });

  it('forgets a turn main took back, falling back to the one before', async () => {
    const { changes, view } = harness({ turns: [EARLIER] });
    await flush();
    changes.onTurnChanges(LAST);
    expect(view.badge?.value).toBe(5);
    changes.onTurnRemoved('t2');
    expect(changes.current()?.turnId).toBe('t1');
    expect(view.badge?.value).toBe(1);
  });

  it('opens a diff of turn-start content against the file on disk', async () => {
    const { changes, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    mockState.fileSizes.set(`${FOLDER}/README.md`, 10);
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'README.md'));
    expect(send).toHaveBeenCalledWith({ type: 'turnFile', turnId: 't2', path: 'README.md' });
    const diff = mockState.executed.find((c) => c.id === 'vscode.diff')!;
    const [left, right, title] = diff.args as [Uri, Uri, string];
    expect(left.scheme).toBe(TURN_SCHEME);
    expect(right.toString()).toBe(`file:${FOLDER}/README.md`);
    expect(title).toBe('README.md (turn start ↔ now)');
    const provider = mockState.contentProviders.get(TURN_SCHEME)!;
    expect(await provider.provideTextDocumentContent(left)).toBe('start of README.md');
  });

  it('diffs a renamed file against its old path, and a deleted one against nothing', async () => {
    const { changes, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    mockState.fileSizes.set(`${FOLDER}/src/util/moved.ts`, 10);
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'src/util/moved.ts'));
    expect(send).toHaveBeenCalledWith({ type: 'turnFile', turnId: 't2', path: 'src/old.ts' });

    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'src/gone.ts'));
    const diff = mockState.executed.filter((c) => c.id === 'vscode.diff').at(-1)!;
    const right = diff.args[1] as Uri;
    expect(right.scheme).toBe(TURN_SCHEME);
    expect(
      await mockState.contentProviders.get(TURN_SCHEME)!.provideTextDocumentContent(right),
    ).toBe('');
  });

  it('diffs a deleted file against the disk once a discard brings it back', async () => {
    const { changes } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    const open = async () => {
      await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'src/gone.ts'));
      return mockState.executed.filter((c) => c.id === 'vscode.diff').at(-1)!.args;
    };
    const [, deletedRight, deletedTitle] = await open();
    expect((deletedRight as Uri).scheme).toBe(TURN_SCHEME);
    expect(deletedTitle).toBe('gone.ts (deleted since the turn started)');

    mockState.answers.push('Discard');
    await mockState.commands.get(CHANGES_COMMANDS.discard)!(fileNode(changes, 'src/gone.ts'));
    mockState.fileSizes.set(`${FOLDER}/src/gone.ts`, 4);
    const [, restoredRight, restoredTitle] = await open();
    expect((restoredRight as Uri).toString()).toBe(`file:${FOLDER}/src/gone.ts`);
    expect(restoredTitle).toBe('gone.ts (turn start ↔ now)');
  });

  it('diffs an undone rename against the file back at its old path', async () => {
    const { changes } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    mockState.fileSizes.set(`${FOLDER}/src/old.ts`, 4);
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'src/util/moved.ts'));
    const [left, right, title] = mockState.executed.find((c) => c.id === 'vscode.diff')!.args as [
      Uri,
      Uri,
      string,
    ];
    expect(left.query).toContain('path=src%2Fold.ts');
    expect(right.toString()).toBe(`file:${FOLDER}/src/old.ts`);
    expect(title).toBe('old.ts (turn start ↔ now)');
  });

  it('labels an added file that a discard removed again', async () => {
    const { changes } = harness({
      reply: (msg) =>
        msg.type === 'turnFile' ? { ok: true, file: { kind: 'absent' } } : { ok: true, turns: [] },
    });
    await flush();
    changes.onTurnChanges(LAST);
    mockState.fileSizes.set(`${FOLDER}/src/new.ts`, 4);
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'src/new.ts'));
    expect(mockState.executed.at(-1)!.args[2]).toBe('new.ts (added since the turn started)');
    mockState.fileSizes.delete(`${FOLDER}/src/new.ts`);
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'src/new.ts'));
    const [, right, title] = mockState.executed.at(-1)!.args as [Uri, Uri, string];
    expect(right.scheme).toBe(TURN_SCHEME);
    expect(title).toBe('new.ts (turn start ↔ now)');
  });

  it('shows a notice for a binary file added during the turn', async () => {
    const { changes } = harness({
      reply: (msg) =>
        msg.type === 'turnFile' ? { ok: true, file: { kind: 'absent' } } : { ok: true, turns: [] },
    });
    await flush();
    changes.onTurnChanges(
      turn('t5', [{ path: 'img/new.png', status: 'added', additions: null, deletions: null }]),
    );
    mockState.fileSizes.set(`${FOLDER}/img/new.png`, 8);
    vi.mocked(workspace.fs.readFile).mockImplementationOnce(
      async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]),
    );
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'img/new.png'));
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'img/new.png is a binary file, so there is no text diff.',
      'Open file',
    );
    expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(false);
  });

  it('shows a notice for a text file the turn made binary', async () => {
    const { changes } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    mockState.fileSizes.set(`${FOLDER}/README.md`, 4);
    vi.mocked(workspace.fs.readFile).mockImplementationOnce(
      async () => new Uint8Array([0x41, 0, 0x42, 0]),
    );
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'README.md'));
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'README.md is a binary file, so there is no text diff.',
      'Open file',
    );
    expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(false);
  });

  it('shows a notice instead of a diff for a binary file', async () => {
    const { changes } = harness({
      reply: (msg) =>
        msg.type === 'turnFile' ? { ok: true, file: { kind: 'binary' } } : { ok: true, turns: [] },
    });
    await flush();
    changes.onTurnChanges(LAST);
    mockState.fileSizes.set(`${FOLDER}/img/logo.png`, 10);
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'img/logo.png'));
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'img/logo.png is a binary file, so there is no text diff.',
      'Open file',
    );
    expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(false);
  });
});

describe('turn list against main', () => {
  /** A harness whose turns requests wait until the test answers them, in any order. */
  function deferred() {
    const pending: Array<(turns: TurnChangesSummary[]) => void> = [];
    const h = harness({
      reply: () => ({ ok: true }),
    });
    h.send.mockImplementation(
      (msg) =>
        new Promise<EditorBridgeResponse>((resolve) => {
          if (msg.type === 'turns') pending.push((turns) => resolve({ ok: true, turns }));
          else resolve({ ok: true });
        }),
    );
    return { ...h, pending };
  }
  const ids = (changes: ReturnType<typeof harness>['changes']) =>
    changes.list().map((t) => t.turnId);

  it('does not bring back a turn removed while a refresh was out', async () => {
    const { changes, pending } = deferred();
    await flush();
    pending.length = 0; // the activation request was answered by the default reply
    const refreshed = changes.refresh();
    await flush();
    changes.onTurnChanges(LAST);
    changes.onTurnRemoved('t2');
    pending[0]([LAST, EARLIER]);
    await refreshed;
    expect(ids(changes)).toEqual(['t1']);
    // Later refreshes rely on main alone.
    const again = changes.refresh();
    await flush();
    pending[1]([EARLIER]);
    await again;
    expect(ids(changes)).toEqual(['t1']);
  });

  it('keeps turns pushed during a refresh and drops cached turns main no longer lists', async () => {
    const { changes, pending } = deferred();
    await flush();
    pending.length = 0;
    changes.onTurnChanges(EARLIER);
    const refreshed = changes.refresh();
    await flush();
    changes.onTurnChanges(LAST);
    pending[0]([]);
    await refreshed;
    expect(ids(changes)).toEqual(['t2']);
  });

  it('ignores a turn picked after it was removed', async () => {
    const { changes } = harness({ turns: [LAST, EARLIER] });
    await flush();
    window.showQuickPick.mockImplementationOnce(async () => {
      changes.onTurnRemoved('t1');
      return { turnId: 't1' };
    });
    await mockState.commands.get(CHANGES_COMMANDS.pickTurn)!();
    expect(changes.current()?.turnId).toBe('t2');
  });

  it('ignores an older answer that arrives after a newer one', async () => {
    const { changes, pending } = deferred();
    await flush();
    pending.length = 0;
    const older = changes.refresh();
    const newer = changes.refresh();
    await flush();
    pending[1]([EARLIER]);
    await newer;
    pending[0]([LAST, EARLIER]);
    await older;
    expect(ids(changes)).toEqual(['t1']);
  });
});

describe('unsaved edits', () => {
  function dirty(p: string) {
    mockState.textDocuments.push({ uri: Uri.file(`${FOLDER}/${p}`), isDirty: true });
    fireTextDocumentChange();
  }

  it('marks a dirty file the turn changed', async () => {
    const { changes, view } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    dirty('README.md');
    const item = view.provider.getTreeItem(fileNode(changes, 'README.md'));
    expect(item.description).toBe('+2 -1  unsaved edits');
    expect(item.contextValue).toBe('agentHubChangeDirty');
    expect(item.tooltip).toContain('unsaved edits');
  });

  it("offers a compare with the agent's version instead of a reload", async () => {
    const { changes, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    dirty('README.md');
    mockState.answers.push("Compare with the agent's version");
    await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'README.md'));
    const diff = mockState.executed.find((c) => c.id === 'vscode.diff')!;
    const [left, right, title] = diff.args as [Uri, Uri, string];
    expect(left.scheme).toBe('agent-hub-disk');
    expect(right.toString()).toBe(`file:${FOLDER}/README.md`);
    expect(title).toContain('your unsaved edits');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turnFile' }));
  });

  describe("compare with the agent's version checks the file on disk first", () => {
    const COMPARE = "Compare with the agent's version";
    beforeEach(() => {
      vi.mocked(workspace.fs.readFile).mockClear();
    });
    const untouched = () => {
      // Only the compare itself may run: nothing that reloads, reverts or saves the buffer.
      const ids = mockState.executed.map((c) => c.id).filter((id) => id !== 'setContext');
      expect(ids.every((id) => id === 'vscode.diff' || id.endsWith('.focus'))).toBe(true);
      expect(
        mockState.textDocuments.find((d) => d.uri.fsPath === `${FOLDER}/README.md`)?.isDirty,
      ).toBe(true);
    };
    const open = async () => {
      const { changes } = harness();
      await flush();
      changes.onTurnChanges(LAST);
      dirty('README.md');
      mockState.answers.push(COMPARE);
      await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'README.md'));
    };

    it('shows the binary notice instead of a compare', async () => {
      mockState.fileSizes.set(`${FOLDER}/README.md`, 4);
      vi.mocked(workspace.fs.readFile).mockImplementationOnce(
        async () => new Uint8Array([0x41, 0, 0x42, 0]),
      );
      await open();
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        'README.md is a binary file, so there is no text diff.',
        'Open file',
      );
      expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(false);
      untouched();
    });

    it('shows the too-large notice without reading the file', async () => {
      mockState.fileSizes.set(`${FOLDER}/README.md`, MAX_DIFF_BYTES + 1);
      await open();
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        'README.md is too large to diff.',
        'Open file',
      );
      expect(workspace.fs.readFile).not.toHaveBeenCalled();
      expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(false);
      untouched();
    });

    it('still compares a text file', async () => {
      mockState.fileSizes.set(`${FOLDER}/README.md`, 10);
      await open();
      expect(window.showInformationMessage).not.toHaveBeenCalled();
      expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(true);
      untouched();
    });

    it('still compares when the turn deleted the file', async () => {
      await expect(open()).resolves.toBeUndefined();
      expect(window.showInformationMessage).not.toHaveBeenCalled();
      expect(workspace.fs.readFile).not.toHaveBeenCalled();
      const diff = mockState.executed.find((c) => c.id === 'vscode.diff')!;
      expect((diff.args[0] as Uri).scheme).toBe('agent-hub-disk');
      untouched();
    });
  });

  it("shows the agent's latest version when the compare is opened again after another turn", async () => {
    const { changes } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    dirty('README.md');
    const provider = () => mockState.contentProviders.get('agent-hub-disk')!;
    const onDisk = (text: string) =>
      vi
        .mocked(workspace.fs.readFile)
        .mockImplementationOnce(async () => new TextEncoder().encode(text));
    onDisk('first turn');
    const compare = async () => {
      mockState.answers.push("Compare with the agent's version");
      await mockState.commands.get(CHANGES_COMMANDS.open)!(fileNode(changes, 'README.md'));
      return mockState.executed.filter((c) => c.id === 'vscode.diff').at(-1)!.args[0] as Uri;
    };
    const first = await compare();
    expect(await provider().provideTextDocumentContent(first)).toBe('first turn');

    onDisk('second turn');
    changes.onTurnChanges(turn('t9', LAST.files, '12:00'));
    const second = await compare();
    // A new URI, so VS Code asks the provider again instead of reusing the open document.
    expect(second.toString()).not.toBe(first.toString());
    expect(await provider().provideTextDocumentContent(second)).toBe('second turn');
  });

  it('marks a rename whose old path has unsaved edits and compares them with the new file', async () => {
    const { changes, view, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    dirty('src/old.ts');
    const node = fileNode(changes, 'src/util/moved.ts');
    expect(view.provider.getTreeItem(node).description).toContain('unsaved edits');
    mockState.answers.push("Compare with the agent's version");
    await mockState.commands.get(CHANGES_COMMANDS.open)!(node);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        'src/old.ts has unsaved edits, and the agent renamed it to src/util/moved.ts.',
      ),
      "Compare with the agent's version",
      'Show turn changes',
    );
    const diff = mockState.executed.find((c) => c.id === 'vscode.diff')!;
    const [left, right, title] = diff.args as [Uri, Uri, string];
    expect(left.scheme).toBe('agent-hub-disk');
    expect(left.path).toBe('/src/util/moved.ts');
    expect(right.toString()).toBe(`file:${FOLDER}/src/old.ts`);
    expect(title).toBe("old.ts → moved.ts (agent's version on disk ↔ your unsaved edits)");
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turnFile' }));
  });

  it('refuses to discard a file with unsaved edits', async () => {
    const { changes, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    dirty('README.md');
    await mockState.commands.get(CHANGES_COMMANDS.discard)!(fileNode(changes, 'README.md'));
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: README.md has unsaved edits. Save or revert them first; discarding would replace them.',
    );
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'discardFile' }));
  });

  it('refuses when the old path of a rename is the dirty one', async () => {
    const { changes, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    dirty('src/old.ts');
    await mockState.commands.get(CHANGES_COMMANDS.discard)!(fileNode(changes, 'src/util/moved.ts'));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'discardFile' }));
  });
});

describe('discarding a file', () => {
  it('asks first and does nothing when cancelled', async () => {
    const { changes, send } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    await mockState.commands.get(CHANGES_COMMANDS.discard)!(fileNode(changes, 'src/new.ts'));
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Discard the changes to new.ts?',
      expect.objectContaining({
        modal: true,
        detail: expect.stringContaining(
          'src/new.ts was added during the turn and will be deleted.',
        ),
      }),
      'Discard',
    );
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'discardFile' }));
  });

  it('discards through main once confirmed and marks the row', async () => {
    const { changes, send, view } = harness();
    await flush();
    changes.onTurnChanges(LAST);
    mockState.answers.push('Discard');
    await mockState.commands.get(CHANGES_COMMANDS.discard)!(fileNode(changes, 'README.md'));
    expect(send).toHaveBeenCalledWith({ type: 'discardFile', turnId: 't2', path: 'README.md' });
    const item = view.provider.getTreeItem(fileNode(changes, 'README.md'));
    expect(item.description).toBe('discarded');
    expect(item.contextValue).toBe('agentHubChangeDiscarded');
  });

  it("shows main's refusal", async () => {
    const { changes } = harness({
      reply: (msg) =>
        msg.type === 'discardFile'
          ? {
              ok: false,
              error: 'bad-request',
              message: 'README.md is now a folder; restore it by hand.',
            }
          : { ok: true, turns: [] },
    });
    await flush();
    changes.onTurnChanges(LAST);
    mockState.answers.push('Discard');
    await mockState.commands.get(CHANGES_COMMANDS.discard)!(fileNode(changes, 'README.md'));
    expect(window.showWarningMessage).toHaveBeenLastCalledWith(
      'Agent Hub: README.md is now a folder; restore it by hand.',
    );
  });
});

describe('a folder that is not a git repository', () => {
  const notGit = (msg: EditorBridgeRequest): EditorBridgeResponse =>
    msg.type === 'turns'
      ? { ok: false, error: 'not-git', message: 'This folder is not a git repository.' }
      : { ok: true };

  it('shows the not-a-repository state instead of an error', async () => {
    harness({ reply: notGit });
    await flush();
    expect(state()).toBe('notGit');
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('initializes a repository only after the user confirms, then reloads the turns', async () => {
    let initialized = false;
    const { send } = harness({
      reply: (msg) => {
        if (msg.type === 'initRepo') {
          initialized = true;
          return { ok: true };
        }
        return initialized ? { ok: true, turns: [] } : notGit(msg);
      },
    });
    await flush();
    mockState.answers.push(undefined);
    await mockState.commands.get(CHANGES_COMMANDS.initRepo)!();
    expect(send).not.toHaveBeenCalledWith({ type: 'initRepo' });
    expect(state()).toBe('notGit');

    mockState.answers.push('Initialize');
    await mockState.commands.get(CHANGES_COMMANDS.initRepo)!();
    expect(window.showWarningMessage).toHaveBeenLastCalledWith(
      'Initialize a git repository in session-1?',
      expect.objectContaining({ modal: true }),
      'Initialize',
    );
    expect(send).toHaveBeenCalledWith({ type: 'initRepo' });
    expect(state()).toBe('noTurns');
  });
});
