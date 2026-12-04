import type * as vscode from 'vscode';
import {
  CodeLens,
  fireDocumentOpen,
  memento,
  mockEditor,
  mockState,
  MockTextDocument,
  resetVscodeMock,
  Uri,
  window,
  workspace,
  type MockTreeView,
} from '../test/vscode-mock.js';
import type {
  EditorBridgeRequest,
  TurnChangesSummary,
  TurnFileContent,
} from '../../code-mode-editor-protocol.js';
import { CHANGES_LATEST_KEY, CHANGES_VIEW_ID, registerAgentChanges } from './agent-changes.js';
import type { BridgeSend } from './bridge-client.js';
import type { FileNode } from './changes-tree.js';
import { COUNT_BATCH, HUNK_COMMANDS, HUNK_STATE_KEY, registerHunkReview } from './hunk-review.js';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const manifest = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
    'utf8',
  ),
) as { contributes: { menus: Record<string, Array<{ command: string; when?: string }>> } };

const FOLDER = '/work/session-1';
const lines = (...l: string[]) => l.join('\n');

const BASE = lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
/** Three hunks: b → B1 B2 B3, e → E, and I added at the end. */
const AGENT = lines('a', 'B1', 'B2', 'B3', 'c', 'd', 'E', 'f', 'g', 'h', 'I');

function turn(id: string, files: TurnChangesSummary['files']): TurnChangesSummary {
  return {
    turnId: id,
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: `2026-12-04T10:0${id.length}:00.000Z`,
    files,
    truncated: false,
  };
}

const T1 = turn('t1', [
  { path: 'src/a.ts', status: 'modified', additions: 5, deletions: 2 },
  { path: 'src/new.ts', status: 'added', additions: 2, deletions: 0 },
  { path: 'img/logo.png', status: 'modified', additions: null, deletions: null },
]);

function harness(opts: { memory?: ReturnType<typeof memento>; turns?: TurnChangesSummary[] } = {}) {
  const bases = new Map<string, TurnFileContent>([
    ['src/a.ts', { kind: 'text', text: BASE }],
    ['src/new.ts', { kind: 'absent' }],
    ['img/logo.png', { kind: 'binary' }],
  ]);
  /** The files as the turn left them. */
  const ends = new Map<string, TurnFileContent>([
    ['src/a.ts', { kind: 'text', text: AGENT }],
    ['src/new.ts', { kind: 'text', text: 'one\ntwo\n' }],
  ]);
  const send = vi.fn<BridgeSend>(async (msg: EditorBridgeRequest) => {
    if (msg.type === 'turns') return { ok: true, turns: opts.turns ?? [] };
    if (msg.type === 'turnFile') {
      const from = msg.at === 'end' ? ends : bases;
      return { ok: true, file: from.get(msg.path) ?? { kind: 'absent' } };
    }
    return { ok: true };
  });
  // The files on disk as the turn left them; a test changes them as it needs.
  for (const [p, content] of ends) {
    if (content.kind !== 'text') continue;
    mockState.fileSizes.set(`${FOLDER}/${p}`, content.text.length);
    mockState.fileContents.set(`${FOLDER}/${p}`, content.text);
  }
  const memory = opts.memory ?? memento();
  const ctx = { subscriptions: [] as Array<{ dispose(): unknown }>, workspaceState: memory };
  const context = ctx as unknown as vscode.ExtensionContext;
  const changes = registerAgentChanges(context, send, FOLDER);
  const review = registerHunkReview(context, { send, folder: FOLDER, changes });
  const view = mockState.treeViews.find((v) => v.id === CHANGES_VIEW_ID) as MockTreeView;
  return { changes, review, send, memory, view, bases, ends };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Open `rel` in a visible editor holding `text`, and let the review diff it. */
async function openFile(h: ReturnType<typeof harness>, rel: string, text: string, active = true) {
  const doc = new MockTextDocument(`${FOLDER}/${rel}`, text);
  mockState.textDocuments.push(doc);
  const editor = mockEditor(doc);
  mockState.visibleEditors.push(editor);
  if (active) mockState.activeTextEditor = editor;
  fireDocumentOpen(doc.uri.fsPath);
  await h.review.settle();
  return { doc, editor };
}

function lenses(doc: MockTextDocument): Array<{ line: number; title: string; args: unknown[] }> {
  const provider = mockState.codeLensProviders[0].provider;
  return ((provider.provideCodeLenses(doc) ?? []) as CodeLens[]).map((l) => ({
    line: l.range.start.line,
    title: l.command!.title,
    args: l.command!.arguments ?? [],
  }));
}

const run = (id: string, ...args: unknown[]) => mockState.commands.get(id)!(...args);
const pendingStarts = (h: ReturnType<typeof harness>, rel = 'src/a.ts') =>
  h.review.hunks(rel)!.pending.map((x) => x.start);

function fileNode(changes: ReturnType<typeof harness>['changes'], p: string): FileNode {
  return {
    kind: 'file',
    turnId: changes.latest()!.turnId,
    change: changes.latest()!.files.find((f) => f.path === p)!,
  };
}

beforeEach(() => resetVscodeMock());

describe('hunk review in the editor', () => {
  it('puts Accept and Reject above each hunk and Accept all / Reject all at the top', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc, editor } = await openFile(h, 'src/a.ts', AGENT);
    expect(lenses(doc)).toEqual([
      { line: 0, title: 'Accept all (3 hunks pending)', args: ['src/a.ts'] },
      { line: 0, title: 'Reject all', args: ['src/a.ts'] },
      ...[1, 6, 10].flatMap((line) => [
        { line, title: 'Accept', args: ['src/a.ts', expect.any(String)] },
        { line, title: 'Reject', args: ['src/a.ts', expect.any(String)] },
      ]),
    ]);
    const decorated = [...editor.decorations.values()].map((r) => r.map((d) => d.range.start.line));
    // Added lines (B2..B3 are part of a changed hunk, I is added), changed lines, no deletions.
    expect(decorated).toEqual([[10], [1, 2, 3, 6], [], []]);
    const hover = [...editor.decorations.values()][1][0].hoverMessage!.value;
    expect(hover).toContain('\nb\n');
  });

  it('marks a deletion at the line after it, with the removed text on hover', async () => {
    const h = harness();
    h.ends.set('src/a.ts', { kind: 'text', text: lines('a', 'b', 'e', 'f', 'g', 'h') });
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc, editor } = await openFile(h, 'src/a.ts', lines('a', 'b', 'e', 'f', 'g', 'h'));
    expect(
      lenses(doc)
        .filter((l) => l.title === 'Reject')
        .map((l) => l.line),
    ).toEqual([2]);
    const [, , above] = [...editor.decorations.values()];
    expect(above.map((d) => d.range.start.line)).toEqual([2]);
    expect(above[0].hoverMessage!.value).toContain('c\nd');
  });

  it('rejects one hunk among several with a single undoable edit, shifting the others', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    const [first, second, third] = h.review.hunks('src/a.ts')!.pending;
    await run(HUNK_COMMANDS.reject, 'src/a.ts', first.key);
    expect(mockState.appliedEdits).toHaveLength(1);
    expect(mockState.appliedEdits[0].edits).toHaveLength(1);
    expect(doc.text).toBe(lines('a', 'b', 'c', 'd', 'E', 'f', 'g', 'h', 'I'));
    // Left unsaved for the user; nothing is written behind the editor.
    expect(doc.isDirty).toBe(true);
    const left = h.review.hunks('src/a.ts')!.pending;
    expect(left.map((x) => x.key)).toEqual([second.key, third.key]);
    expect(left.map((x) => x.start)).toEqual([second.start - 2, third.start - 2]);
    expect(
      lenses(doc)
        .filter((l) => l.title === 'Reject')
        .map((l) => l.line),
    ).toEqual([4, 8]);

    // Undo puts the text back, and the hunk is pending again.
    doc.setText(AGENT);
    await h.review.settle();
    expect(h.review.hunks('src/a.ts')!.pending.map((x) => x.key)).toEqual([
      first.key,
      second.key,
      third.key,
    ]);
  });

  it('keeps unsaved user edits elsewhere in the file when rejecting', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT.replace('g', 'g // mine'));
    // The user's own line is not an agent change, so it is not offered for review.
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 3, total: 3 });
    const changed = h.review.hunks('src/a.ts')!.pending.find((x) => x.lines[0] === 'E')!;
    await run(HUNK_COMMANDS.reject, 'src/a.ts', changed.key);
    expect(doc.text).toBe(lines('a', 'B1', 'B2', 'B3', 'c', 'd', 'e', 'f', 'g // mine', 'h', 'I'));
  });

  it('Reject leaves a line the user inserted right after the agent edit', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT.replace('E\n', 'E\nUSER\n'));
    const changed = h.review.hunks('src/a.ts')!.pending.find((x) => x.lines[0] === 'E')!;
    expect(changed.lines).toEqual(['E']);
    await run(HUNK_COMMANDS.reject, 'src/a.ts', changed.key);
    expect(doc.text).toBe(lines('a', 'B1', 'B2', 'B3', 'c', 'd', 'e', 'USER', 'f', 'g', 'h', 'I'));
  });

  it('Reject all leaves unsaved user edits made after the turn', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    doc.setText(`// mine\n${AGENT.replace('g', 'g // mine')}`);
    await h.review.settle();
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(doc.text).toBe(lines('// mine', 'a', 'b', 'c', 'd', 'e', 'f', 'g // mine', 'h'));
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 0, total: 0 });
  });

  it('keeps an accepted hunk accepted when lines move above it', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc, editor } = await openFile(h, 'src/a.ts', AGENT);
    const changed = h.review.hunks('src/a.ts')!.pending[1];
    await run(HUNK_COMMANDS.accept, 'src/a.ts', changed.key);
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 2, total: 3 });
    expect([...editor.decorations.values()][1].map((d) => d.range.start.line)).toEqual([1, 2, 3]);

    doc.setText(`// header\n${AGENT}`);
    await h.review.settle();
    // The header is the user's, not a hunk; the accepted one moved down and stays accepted.
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 2, total: 3 });
    expect(pendingStarts(h)).toEqual([2, 11]);
  });

  it('keeps a hunk the user edited inside pending, accept-only, and Reject all spares it', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    const mine = AGENT.replace('E', 'E edited');
    doc.setText(mine);
    await h.review.settle();
    const edited = h.review.hunks('src/a.ts')!.pending.find((x) => x.start === 6)!;
    expect(edited.lines).toEqual(['E edited']);
    expect(edited.rejectable).toBe(false);
    await run(HUNK_COMMANDS.reject, 'src/a.ts', edited.key);
    expect(doc.text).toBe(mine);
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(doc.text).toBe(lines('a', 'b', 'c', 'd', 'E edited', 'f', 'g', 'h'));
  });

  it('keeps an undo next to a user edit accept-only, and Reject all never writes over it', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    // b back to turn start by hand (B1..B3 removed), then the line above changed.
    const mine = AGENT.replace('a\nB1\nB2\nB3', 'A mine\nb');
    const { doc } = await openFile(h, 'src/a.ts', mine);
    const pending = h.review.hunks('src/a.ts')!.pending;
    expect(pending.map((x) => [x.lines, x.rejectable])).toEqual([
      [['A mine', 'b'], false],
      [['E'], true],
      [['I'], true],
    ]);
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(doc.text).toBe(lines('A mine', 'b', 'c', 'd', 'e', 'f', 'g', 'h'));
  });

  it('accepts all, and rejects all pending hunks but not the accepted ones', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    const [first] = h.review.hunks('src/a.ts')!.pending;
    await run(HUNK_COMMANDS.accept, 'src/a.ts', first.key);
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(mockState.appliedEdits).toHaveLength(1);
    expect(doc.text).toBe(lines('a', 'B1', 'B2', 'B3', 'c', 'd', 'e', 'f', 'g', 'h'));
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 0, total: 1 });
    expect(lenses(doc)).toEqual([]);

    doc.setText(AGENT);
    await h.review.settle();
    await run(HUNK_COMMANDS.acceptAll, 'src/a.ts');
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 0, total: 3 });
    expect(doc.text).toBe(AGENT);
  });

  it('acts on the hunk under the cursor and steps between pending hunks', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc, editor } = await openFile(h, 'src/a.ts', AGENT);
    await run(HUNK_COMMANDS.next);
    expect(editor.selection.active.line).toBe(1);
    await run(HUNK_COMMANDS.next);
    expect(editor.selection.active.line).toBe(6);
    await run(HUNK_COMMANDS.previous);
    expect(editor.selection.active.line).toBe(1);
    await run(HUNK_COMMANDS.previous);
    expect(editor.selection.active.line).toBe(10);
    await run(HUNK_COMMANDS.reject);
    expect(doc.text.endsWith('h')).toBe(true);
    await run(HUNK_COMMANDS.previous);
    await run(HUNK_COMMANDS.accept);
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 1, total: 2 });
    const pendingKey = mockState.executed
      .filter((c) => c.id === 'setContext' && c.args[0] === 'agentHub.hasPendingHunks')
      .at(-1)!.args[1];
    expect(pendingKey).toBe(true);
  });

  it('offers to delete a file the turn added through the discard path', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/new.ts', 'one\ntwo\n');
    expect(h.review.counts('src/new.ts')).toEqual({ pending: 1, total: 1 });
    mockState.answers.push('Discard');
    await run(HUNK_COMMANDS.rejectAll, 'src/new.ts');
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Discard the changes to new.ts?',
      expect.objectContaining({ modal: true }),
      'Discard',
    );
    expect(h.send).toHaveBeenCalledWith({ type: 'discardFile', turnId: 't1', path: 'src/new.ts' });
    // The file goes away on disk, not through an edit of the buffer.
    expect(mockState.appliedEdits).toHaveLength(0);
    expect(doc.text).toBe('one\ntwo\n');
  });

  it('never duplicates a deleted line the user already put back', async () => {
    const h = harness();
    h.bases.set('src/a.ts', { kind: 'text', text: lines('a', 'b', 'c', 'd') });
    h.ends.set('src/a.ts', { kind: 'text', text: lines('A', 'b', 'd') });
    await flush();
    h.changes.onTurnChanges(T1);
    const mine = lines('X', 'c', 'd');
    const { doc } = await openFile(h, 'src/a.ts', mine);
    for (const hunk of h.review.hunks('src/a.ts')!.pending) {
      await run(HUNK_COMMANDS.reject, 'src/a.ts', hunk.key);
    }
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(doc.text).toBe(mine);
  });

  it('reviews a file again after an unsupported edit is undone', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 3, total: 3 });
    // A NUL makes the text undiffable: no review while it is there.
    doc.setText(`${AGENT}\0`);
    await h.review.settle();
    expect(h.review.counts('src/a.ts')).toBeNull();
    expect(lenses(doc)).toEqual([]);
    // Undo brings the review back without closing the file.
    doc.setText(AGENT);
    await h.review.settle();
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 3, total: 3 });
    expect(lenses(doc).filter((l) => l.title === 'Reject')).toHaveLength(3);
  });

  it('shows no lenses for a binary file', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'img/logo.png', 'PNG\0\0');
    expect(h.review.counts('img/logo.png')).toBeNull();
    expect(lenses(doc)).toEqual([]);
  });

  it('counts the changed files on disk without opening them, skipping binary ones', async () => {
    const h = harness();
    mockState.fileSizes.set(`${FOLDER}/src/a.ts`, AGENT.length);
    mockState.fileContents.set(`${FOLDER}/src/a.ts`, AGENT);
    await flush();
    h.changes.onTurnChanges(T1);
    await h.review.settle();
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 3, total: 3 });
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ path: 'img/logo.png' }));
  });

  it('reviews a deleted file as one deletion, cleared by a restore or by Accept all', async () => {
    const h = harness();
    const gone = 'x\ny\nz\n';
    h.bases.set('src/gone.ts', { kind: 'text', text: gone });
    h.bases.set('src/old.ts', { kind: 'text', text: gone });
    await flush();
    h.changes.onTurnChanges(
      turn('t3', [
        { path: 'src/gone.ts', status: 'deleted', additions: 0, deletions: 3 },
        { path: 'src/old.ts', status: 'deleted', additions: 0, deletions: 3 },
      ]),
    );
    await h.review.settle();
    expect(h.review.counts('src/gone.ts')).toEqual({ pending: 1, total: 1 });
    expect(h.view.provider.getTreeItem(fileNode(h.changes, 'src/gone.ts')).description).toBe(
      '+0 -3  1 hunk pending',
    );
    // Discard restores the file on disk; the review follows the disk.
    mockState.answers.push('Discard');
    h.send.mockImplementationOnce(async () => {
      mockState.fileSizes.set(`${FOLDER}/src/gone.ts`, gone.length);
      mockState.fileContents.set(`${FOLDER}/src/gone.ts`, gone);
      return { ok: true };
    });
    await run(HUNK_COMMANDS.rejectAll, fileNode(h.changes, 'src/gone.ts'));
    expect(h.send).toHaveBeenLastCalledWith({
      type: 'discardFile',
      turnId: 't3',
      path: 'src/gone.ts',
    });
    await h.review.settle();
    expect(h.review.counts('src/gone.ts')).toEqual({ pending: 0, total: 0 });

    await run(HUNK_COMMANDS.acceptAll, fileNode(h.changes, 'src/old.ts'));
    expect(h.review.counts('src/old.ts')).toEqual({ pending: 0, total: 1 });
    expect(h.view.badge).toBeUndefined();
  });

  it('rejects one hunk of an added file as an edit, keeping the file and the other hunk', async () => {
    const h = harness();
    h.ends.set('src/new.ts', { kind: 'text', text: 'one\n\ntwo' });
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/new.ts', 'one\n\ntwo');
    const hunks = h.review.hunks('src/new.ts')!.pending;
    expect(hunks).toHaveLength(2);
    await run(HUNK_COMMANDS.accept, 'src/new.ts', hunks[0].key);
    await run(HUNK_COMMANDS.reject, 'src/new.ts', hunks[1].key);
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'discardFile' }));
    expect(doc.text).toBe('one\n');
    expect(h.review.counts('src/new.ts')).toEqual({ pending: 0, total: 1 });
  });

  it('drops a slow disk read that a newer turn overtook', async () => {
    const h = harness();
    await flush();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stat = workspace.fs.stat.getMockImplementation()!;
    workspace.fs.stat.mockImplementationOnce(async (uri: Uri) => {
      await gate;
      return stat(uri);
    });
    h.changes.onTurnChanges(T1);
    await flush();
    h.bases.set('src/a.ts', { kind: 'text', text: AGENT });
    h.ends.set('src/a.ts', { kind: 'text', text: `${AGENT}\nJ` });
    mockState.fileContents.set(`${FOLDER}/src/a.ts`, `${AGENT}\nJ`);
    mockState.fileSizes.set(`${FOLDER}/src/a.ts`, AGENT.length + 2);
    h.changes.onTurnChanges(
      turn('t22', [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }]),
    );
    await flush();
    await flush();
    release();
    await h.review.settle();
    // The newer turn's single hunk, not the earlier turn's three.
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 1, total: 1 });
    expect(h.review.hunks('src/a.ts')!.pending[0].lines).toEqual(['J']);
  });
  it('uses a document opened and edited while a disk read was out, not the disk', async () => {
    const h = harness();
    await flush();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stat = workspace.fs.stat.getMockImplementation()!;
    workspace.fs.stat.mockImplementation(async (uri: Uri) => {
      if (uri.fsPath.endsWith('/src/a.ts')) await gate;
      return stat(uri);
    });
    h.changes.onTurnChanges(T1);
    await flush();
    // The disk still has the agent's text; the user opens the file and edits it.
    const doc = new MockTextDocument(`${FOLDER}/src/a.ts`, AGENT);
    mockState.textDocuments.push(doc);
    const editor = mockEditor(doc);
    mockState.visibleEditors.push(editor);
    fireDocumentOpen(doc.uri.fsPath);
    doc.setText(`// mine\n${AGENT.replace('E', 'E edited')}`);
    release();
    await h.review.settle();
    workspace.fs.stat.mockImplementation(stat);
    const pending = h.review.hunks('src/a.ts')!.pending;
    expect(pending.map((x) => [x.start, x.lines])).toEqual([
      [2, ['B1', 'B2', 'B3']],
      [7, ['E edited']],
      [11, ['I']],
    ]);
    expect(editor.decorations.get('decoration-0')!.map((d) => d.range.start.line)).toEqual([11]);
  });
});

describe('approximate hunks', () => {
  it('does not reject an agent edit it cannot tell from many user edits around it', async () => {
    const block = (p: string) => Array.from({ length: 1001 }, (_, i) => `${p}${i}`);
    const start = [...block('a'), 'mid', ...block('b')].join('\n');
    const end = [...block('a'), 'MID', ...block('b')].join('\n');
    const mine = [...block('x'), 'MID', ...block('y')].join('\n');
    const h = harness();
    h.bases.set('src/a.ts', { kind: 'text', text: start });
    h.ends.set('src/a.ts', { kind: 'text', text: end });
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', mine);
    const [hunk] = h.review.hunks('src/a.ts')!.pending;
    expect(hunk.rejectable).toBe(false);
    expect(lenses(doc).find((l) => l.title.startsWith('Reject unavailable'))).toBeDefined();
    await run(HUNK_COMMANDS.reject, 'src/a.ts', hunk.key);
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(mockState.appliedEdits).toHaveLength(0);
    expect(doc.text).toBe(mine);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('this change was not rejected'),
    );
    await run(HUNK_COMMANDS.accept, 'src/a.ts', hunk.key);
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 0, total: 1 });
  });
});

describe('turn end unavailable', () => {
  it('shows the differences but rejects none, so a separate user edit survives', async () => {
    const h = harness();
    // The end snapshot comes back as something other than text.
    h.ends.set('src/a.ts', { kind: 'binary' });
    await flush();
    h.changes.onTurnChanges(T1);
    const mine = AGENT.replace('h', 'h // mine');
    const { doc } = await openFile(h, 'src/a.ts', mine);
    const pending = h.review.hunks('src/a.ts')!.pending;
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((x) => !x.rejectable)).toBe(true);
    expect(lenses(doc).filter((l) => l.title === 'Reject')).toEqual([]);
    await run(HUNK_COMMANDS.reject, 'src/a.ts', pending[0].key);
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(mockState.appliedEdits).toHaveLength(0);
    expect(doc.text).toBe(mine);
    await run(HUNK_COMMANDS.acceptAll, 'src/a.ts');
    expect(h.review.counts('src/a.ts')!.pending).toBe(0);
  });
});

describe('approximate agent diff', () => {
  it('does not reject a user edit inside an agent region it could not diff exactly', async () => {
    const block = (p: string) => Array.from({ length: 1001 }, (_, i) => `${p}${i}`);
    const start = [...block('a'), 'mid', ...block('b')].join('\n');
    const end = [...block('x'), 'mid', ...block('y')].join('\n');
    const mine = [...block('x'), 'MINE', ...block('y')].join('\n');
    const h = harness();
    h.bases.set('src/a.ts', { kind: 'text', text: start });
    h.ends.set('src/a.ts', { kind: 'text', text: end });
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', mine);
    const [hunk] = h.review.hunks('src/a.ts')!.pending;
    expect(hunk.rejectable).toBe(false);
    await run(HUNK_COMMANDS.reject, 'src/a.ts', hunk.key);
    await run(HUNK_COMMANDS.rejectAll, 'src/a.ts');
    expect(mockState.appliedEdits).toHaveLength(0);
    expect(doc.text).toBe(mine);
  });
});

describe('Agent changes view counts', () => {
  it('shows pending hunks per file and in the badge, then reviewed', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    // Before anything is counted, the badge shows the changed files.
    expect(h.view.badge?.value).toBe(3);
    const describe = (p: string) => h.view.provider.getTreeItem(fileNode(h.changes, p)).description;
    expect(describe('src/a.ts')).toBe('+5 -2');
    await h.review.settle();
    // Counted from disk without opening either file; the binary one has no count.
    expect(describe('src/a.ts')).toBe('+5 -2  3 hunks pending');
    expect(describe('src/new.ts')).toBe('+2 -0  1 hunk pending');
    expect(describe('img/logo.png')).toBe('');
    expect(h.view.badge).toEqual({
      value: 4,
      tooltip: '4 hunks pending in 2 files; 3 files changed during the last turn',
    });
    await run(HUNK_COMMANDS.acceptAll, 'src/a.ts');
    expect(describe('src/a.ts')).toBe('+5 -2  reviewed');
    expect(h.view.badge?.value).toBe(1);
    await run(HUNK_COMMANDS.acceptAll, 'src/new.ts');
    // Everything counted is reviewed: no badge, rather than the file count.
    expect(h.view.badge).toBeUndefined();
  });
});

describe('row actions and large turns', () => {
  it('refuses Accept all on a row of an earlier turn, and hides it there', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    const earlier: FileNode = {
      kind: 'file',
      turnId: 't0',
      change: { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 },
    };
    await run(HUNK_COMMANDS.acceptAll, earlier);
    await run(HUNK_COMMANDS.rejectAll, earlier);
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 3, total: 3 });
    expect(doc.text).toBe(AGENT);
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: only the changes of the last turn can be accepted or rejected.',
    );
    const menu = manifest.contributes.menus['view/item/context'].find(
      (m) => m.command === HUNK_COMMANDS.acceptAll,
    )!;
    expect(menu.when).toContain(CHANGES_LATEST_KEY);
  });

  it('counts every file of a turn with more than 100, a batch at a time', async () => {
    const h = harness();
    await flush();
    const paths = Array.from({ length: 120 }, (_, i) => `src/f${i}.ts`);
    for (const p of paths) {
      h.bases.set(p, { kind: 'text', text: BASE });
      h.ends.set(p, { kind: 'text', text: AGENT });
      mockState.fileSizes.set(`${FOLDER}/${p}`, AGENT.length);
      mockState.fileContents.set(`${FOLDER}/${p}`, AGENT);
    }
    let inFlight = 0;
    let most = 0;
    const answer = h.send.getMockImplementation()!;
    h.send.mockImplementation(async (msg) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await flush();
      inFlight--;
      return answer(msg);
    });
    h.changes.onTurnChanges(
      turn(
        't9',
        paths.map((p) => ({ path: p, status: 'modified' as const, additions: 5, deletions: 2 })),
      ),
    );
    await h.review.settle();
    expect(paths.every((p) => h.review.counts(p)?.pending === 3)).toBe(true);
    // Two reads per file, at most a batch of files at once.
    expect(most).toBeLessThanOrEqual(2 * COUNT_BATCH);
    expect(h.view.badge?.value).toBe(360);
  });
});

describe('turns and reloads', () => {
  it('drops the earlier turn when a new one arrives, saying how many were pending', async () => {
    const h = harness();
    await flush();
    h.changes.onTurnChanges(T1);
    const { doc } = await openFile(h, 'src/a.ts', AGENT);
    await run(HUNK_COMMANDS.accept, 'src/a.ts', h.review.hunks('src/a.ts')!.pending[0].key);
    h.bases.set('src/a.ts', { kind: 'text', text: AGENT });
    h.ends.set('src/a.ts', { kind: 'text', text: `${AGENT}\nJ` });
    h.changes.onTurnChanges(
      turn('t22', [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }]),
    );
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: the changes to review now come from a newer turn. 3 hunks pending from the earlier turn are no longer highlighted.',
    );
    doc.setText(`${AGENT}\nJ`, false);
    await h.review.settle();
    expect(h.send).toHaveBeenCalledWith({ type: 'turnFile', turnId: 't22', path: 'src/a.ts' });
    expect(h.review.counts('src/a.ts')).toEqual({ pending: 1, total: 1 });
    expect(h.memory.get(HUNK_STATE_KEY)).toEqual({ turnId: 't22', accepted: {} });
  });

  it('keeps decisions across a window reload', async () => {
    const memory = memento();
    const first = harness({ memory, turns: [T1] });
    await flush();
    await first.review.settle();
    await openFile(first, 'src/a.ts', AGENT);
    const keep = first.review.hunks('src/a.ts')!.pending[2].key;
    await run(HUNK_COMMANDS.accept, 'src/a.ts', keep);

    resetVscodeMock();
    const second = harness({ memory, turns: [T1] });
    await flush();
    await openFile(second, 'src/a.ts', AGENT);
    expect(second.review.counts('src/a.ts')).toEqual({ pending: 2, total: 3 });
    expect(second.review.hunks('src/a.ts')!.pending.map((x) => x.key)).not.toContain(keep);
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('starts fresh after a reload when another turn has finished since', async () => {
    const memory = memento({
      [HUNK_STATE_KEY]: { turnId: 'old', accepted: { 'src/a.ts': ['x'] } },
    });
    harness({ memory, turns: [T1] });
    await flush();
    expect(memory.get(HUNK_STATE_KEY)).toEqual({ turnId: 't1', accepted: {} });
  });
});
