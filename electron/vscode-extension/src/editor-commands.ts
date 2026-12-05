/**
 * Runs the editor commands the desktop app routes here: its Code mode menu
 * bar items and the shortcuts it takes before Electron's menu or window can
 * (Close Editor, New Text File). Only ids on `EDITOR_COMMANDS` run, checked
 * again here so the bridge never becomes a general command runner.
 */
import * as vscode from 'vscode';
import { CLOSE_EDITOR_OR_WINDOW, isEditorCommand } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';

export interface EditorCommandsDeps {
  executeCommand(id: string): Thenable<unknown>;
  /** Whether any editor tab is open in any group. */
  hasOpenTabs(): boolean;
  send: BridgeSend | null;
}

export function vscodeEditorCommandsDeps(send: BridgeSend | null): EditorCommandsDeps {
  return {
    executeCommand: (id) => vscode.commands.executeCommand(id),
    hasOpenTabs: () => (vscode.window.tabGroups?.all ?? []).some((g) => g.tabs.length > 0),
    send,
  };
}

/** False when the command is not allowed or failed. */
export async function runEditorCommand(
  command: unknown,
  deps: EditorCommandsDeps,
): Promise<boolean> {
  if (!isEditorCommand(command)) return false;
  try {
    if (command === CLOSE_EDITOR_OR_WINDOW) {
      // With a tab open Cmd+W closes it; with none it closes the window, as in VS Code.
      if (deps.hasOpenTabs()) {
        await deps.executeCommand('workbench.action.closeActiveEditor');
        return true;
      }
      if (!deps.send) return false;
      const reply = await deps.send({ type: 'closeWindow' });
      return reply.ok;
    }
    await deps.executeCommand(command);
    return true;
  } catch {
    return false;
  }
}
