/** Live state for the Hub Files rail and whole-window status bar. No Hub credentials. */
import * as vscode from 'vscode';
import { worktreeRelative } from './selection.js';
import type { BridgeSend } from './bridge-client.js';
import type { CodeEditorState } from '../../../shared/codeViewFiles.js';

export function readEditorState(
  tabCompletion: CodeEditorState['tabCompletion'] = null,
): CodeEditorState {
  const editor = vscode.window.activeTextEditor;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input as { uri?: vscode.Uri; modified?: vscode.Uri } | undefined;
  const uri = input?.uri ?? input?.modified ?? editor?.document.uri;
  const file = uri?.scheme === 'file' && root ? worktreeRelative(root, uri.fsPath) : null;
  const textActive = !!editor && editor.document.uri.fsPath === uri?.fsPath;
  return {
    path: file || null,
    focused: textActive && vscode.window.state.focused,
    selectionSize: textActive
      ? (editor.selections ?? [editor.selection]).reduce(
          (n, selection) =>
            n +
            Math.abs(
              editor.document.offsetAt(selection.end) - editor.document.offsetAt(selection.start),
            ),
          0,
        )
      : 0,
    indentation:
      textActive &&
      typeof editor.options?.tabSize === 'number' &&
      typeof editor.options.insertSpaces === 'boolean'
        ? { tabSize: editor.options.tabSize, insertSpaces: editor.options.insertSpaces }
        : null,
    tabCompletion,
    dirty: !!file && (tab?.isDirty ?? !!editor?.document.isDirty),
    line: textActive ? editor.selection.active.line + 1 : 0,
    column: textActive ? editor.selection.active.character + 1 : 0,
    language: textActive ? editor.document.languageId : '',
    problems: vscode.languages
      .getDiagnostics()
      .reduce(
        (count, [uri, diagnostics]) =>
          count +
          (root && uri.scheme === 'file' && worktreeRelative(root, uri.fsPath)
            ? diagnostics.length
            : 0),
        0,
      ),
  };
}
export function watchEditorState(
  send: BridgeSend,
  completion: () => CodeEditorState['tabCompletion'] = () => null,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let last = '';
  const publish = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      const state = readEditorState(completion());
      const key = JSON.stringify(state);
      if (key === last) return;
      last = key;
      void send({ type: 'editorState', state })
        .then((reply) => {
          if (!reply.ok) last = '';
        })
        .catch(() => {
          last = '';
        });
    }, 40);
  };
  const subscriptions = [
    vscode.window.tabGroups.onDidChangeTabs(publish),
    vscode.window.tabGroups.onDidChangeTabGroups(publish),
    vscode.window.onDidChangeActiveTextEditor(publish),
    vscode.window.onDidChangeTextEditorSelection(publish),
    vscode.window.onDidChangeTextEditorOptions(publish),
    vscode.window.onDidChangeWindowState(publish),
    vscode.workspace.onDidChangeConfiguration(publish),
    vscode.workspace.onDidChangeTextDocument(publish),
    vscode.workspace.onDidSaveTextDocument(publish),
    vscode.workspace.onDidCloseTextDocument(publish),
    vscode.languages.onDidChangeDiagnostics(publish),
  ];
  // Also retries after a bridge reconnect while the editor is idle.
  const retry = setInterval(() => {
    last = '';
    publish();
  }, 1000);
  publish();
  return {
    publish,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearInterval(retry);
      for (const sub of subscriptions) sub.dispose();
    },
  };
}
