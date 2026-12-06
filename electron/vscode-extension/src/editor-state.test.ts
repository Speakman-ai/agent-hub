import {
  languages,
  window as editorWindow,
  workspace,
  mockState,
  mockDocument,
  mockEditor,
  resetVscodeMock,
  Uri,
} from '../test/vscode-mock.js';
import { readEditorState, watchEditorState } from './editor-state.js';
beforeEach(() => {
  resetVscodeMock();
  vi.useFakeTimers();
  mockState.workspaceFolders = [{ uri: { fsPath: '/work' } }];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it('publishes the active worktree file, dirty state, position, language and problem count', () => {
  const doc = Object.assign(mockDocument('/work/src/a.ts', 'hello'), { isDirty: false });
  doc.isDirty = true;
  mockState.activeTextEditor = mockEditor(doc, 2);
  vi.mocked(languages.getDiagnostics).mockReturnValue([
    [Uri.file('/work/src/a.ts'), [{}]],
    [Uri.file('/outside/secret'), [{}]],
  ] as never);
  expect(readEditorState()).toMatchObject({
    path: 'src/a.ts',
    dirty: true,
    line: 3,
    column: 1,
    language: 'typescript',
    problems: 1,
  });
  mockState.activeTextEditor = mockEditor(mockDocument('/outside/secret', ''));
  expect(readEditorState()).toMatchObject({ path: null, dirty: false });
});
it('coalesces editor and document changes and stops the event stream on disposal', async () => {
  const send = vi.fn(async () => ({ ok: true as const }));
  const doc = Object.assign(mockDocument('/work/a.ts', 'hello'), { isDirty: false });
  mockState.activeTextEditor = mockEditor(doc);
  const watcher = watchEditorState(send);
  await vi.advanceTimersByTimeAsync(50);
  expect(send).toHaveBeenCalledWith({
    type: 'editorState',
    state: expect.objectContaining({ path: 'a.ts', dirty: false }),
  });
  doc.isDirty = true;
  const changed = vi.mocked(workspace.onDidChangeTextDocument).mock.calls.at(-1)![0];
  changed({});
  changed({});
  await vi.advanceTimersByTimeAsync(50);
  expect(send).toHaveBeenLastCalledWith({
    type: 'editorState',
    state: expect.objectContaining({ dirty: true }),
  });
  expect(editorWindow.onDidChangeTextEditorSelection).toHaveBeenCalled();
  expect(languages.onDidChangeDiagnostics).toHaveBeenCalled();
  watcher.dispose();
  const count = send.mock.calls.length;
  await vi.advanceTimersByTimeAsync(2000);
  expect(send).toHaveBeenCalledTimes(count);
});
it('tracks a custom or binary tab even without an active text editor', () => {
  editorWindow.tabGroups.activeTabGroup.activeTab = {
    input: { uri: Uri.file('/work/logo.png') },
    isDirty: false,
  };
  expect(readEditorState()).toMatchObject({
    path: 'logo.png',
    dirty: false,
    line: 0,
    column: 0,
    language: '',
  });
});

it('reports selection size and indentation and retains the active tab when focus leaves', () => {
  const doc = mockDocument('/work/a.ts', 'hello world');
  const editor = mockEditor(doc);
  Object.assign(editor, { options: { tabSize: 4, insertSpaces: true } });
  mockState.activeTextEditor = editor;
  expect(readEditorState()).toMatchObject({
    selectionSize: 0,
    indentation: { tabSize: 4, insertSpaces: true },
    focused: true,
  });
  editorWindow.state.focused = false;
  expect(readEditorState()).toMatchObject({ path: 'a.ts', focused: false });
});
it('publishes during continuous cursor movement instead of waiting for movement to stop', async () => {
  const send = vi.fn(async () => ({ ok: true as const }));
  mockState.activeTextEditor = mockEditor(mockDocument('/work/a.ts', 'hello'));
  const watcher = watchEditorState(send);
  const changed = vi.mocked(editorWindow.onDidChangeTextEditorSelection).mock.calls.at(-1)![0];
  for (let i = 0; i < 10; i++) {
    changed({});
    await vi.advanceTimersByTimeAsync(20);
  }
  expect(send).toHaveBeenCalled();
  watcher.dispose();
});
