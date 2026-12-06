import { parseEditorBridgeRequest, parseEditorBridgeEvent } from './code-mode-editor-protocol.js';
import { parseFileOpenRequest } from './code-mode-worktree-path.js';
const state = {
  path: 'src/file.ts',
  dirty: true,
  line: 3,
  column: 4,
  language: 'typescript',
  problems: 5,
};
it('validates reusable editor state without accepting paths outside the worktree', () => {
  expect(parseEditorBridgeRequest({ type: 'editorState', state })).toMatchObject({
    ok: true,
    value: { type: 'editorState', state },
  });
  for (const unsafe of ['/etc/passwd', '../secret', 'a/../../secret']) {
    expect(
      parseEditorBridgeRequest({ type: 'editorState', state: { ...state, path: unsafe } }),
    ).toMatchObject({ ok: false });
  }
  expect(
    parseEditorBridgeRequest({ type: 'editorState', state: { ...state, problems: -1 } }),
  ).toMatchObject({ ok: false });
  expect(
    parseEditorBridgeRequest({ type: 'editorState', state: { ...state, path: null } }),
  ).toMatchObject({ ok: true });
});
it('preserves preview or pinned intent through each open-file parser', () => {
  for (const preview of [true, false]) {
    expect(parseFileOpenRequest({ path: 'a', preview })).toMatchObject({
      value: { path: 'a', preview },
    });
    expect(
      parseEditorBridgeEvent({
        type: 'openFile',
        id: 'event1',
        path: '/work/a',
        line: 1,
        column: 1,
        preview,
      }),
    ).toMatchObject({ preview });
  }
});

it('validates and preserves the extended status fields', () => {
  const extra = {
    ...state,
    focused: false,
    selectionSize: 8,
    indentation: { tabSize: 4, insertSpaces: true },
    tabCompletion: { enabled: true, text: 'Tab: on', tooltip: 'Ready' },
  };
  expect(parseEditorBridgeRequest({ type: 'editorState', state: extra })).toMatchObject({
    ok: true,
    value: { state: extra },
  });
  for (const invalid of [
    { selectionSize: -1 },
    { focused: 'yes' },
    { indentation: { tabSize: -4, insertSpaces: true } },
    { tabCompletion: { enabled: true, text: 'x'.repeat(201), tooltip: '' } },
  ]) {
    expect(
      parseEditorBridgeRequest({ type: 'editorState', state: { ...extra, ...invalid } }),
    ).toMatchObject({ ok: false });
  }
});
