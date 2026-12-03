/**
 * Agent Hub extension for the Code mode editor. Shows the session's linked
 * card and branch in the status bar and sends panel commands to the Code
 * mode window over the editor bridge.
 */
import * as vscode from 'vscode';
import type { EditorPanelTab } from '../../code-mode-editor-protocol.js';
import { bridgeConfigFromEnv, createBridgeClient, type BridgeSend } from './bridge-client.js';
import { watchBranch, type BranchWatch } from './branch.js';
import { statusText, statusTooltip, type StatusCard } from './status.js';

export const COMMANDS = {
  focusChat: 'agentHub.focusChat',
  openEpic: 'agentHub.openEpic',
  openBoard: 'agentHub.openBoard',
} as const;

const CONTEXT_REFRESH_MS = 60_000;
const NOT_CONNECTED = 'Agent Hub: this editor is not connected to an Agent Hub session.';

/** Seams for tests; VS Code calls `activate(context)` alone. */
export interface ActivateOptions {
  env?: NodeJS.ProcessEnv;
  send?: BridgeSend | null;
  watchBranch?: typeof watchBranch;
}

export function activate(context: vscode.ExtensionContext, options: ActivateOptions = {}): void {
  const config = bridgeConfigFromEnv(options.env ?? process.env);
  const send =
    options.send !== undefined ? options.send : config ? createBridgeClient(config) : null;

  let card: StatusCard = null;
  let branch: string | null = null;

  const item = vscode.window.createStatusBarItem(
    'agentHub.session',
    vscode.StatusBarAlignment.Left,
    100,
  );
  item.name = 'Agent Hub';
  item.command = COMMANDS.focusChat;
  const render = () => {
    item.text = statusText(card, branch);
    item.tooltip = statusTooltip(card, branch);
  };

  async function focus(tab: EditorPanelTab): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    const reply = await send({ type: 'focusPanel', tab });
    if (reply.ok) return;
    if (reply.error === 'no-epic') void vscode.window.showInformationMessage(reply.message);
    else void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
  }

  async function refreshContext(): Promise<void> {
    if (!send) return;
    const reply = await send({ type: 'context' });
    // Keep the last card on a failed read; the Hub may be briefly unreachable.
    if (!reply.ok || !reply.context) return;
    card = reply.context.card;
    render();
  }

  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let watch: BranchWatch | null = null;
  if (folder) {
    watch = (options.watchBranch ?? watchBranch)(folder, (next) => {
      branch = next;
      render();
    });
    branch = watch.current();
  }

  render();
  item.show();

  const timer = setInterval(() => void refreshContext(), CONTEXT_REFRESH_MS);
  context.subscriptions.push(
    item,
    vscode.commands.registerCommand(COMMANDS.focusChat, () => focus('chat')),
    vscode.commands.registerCommand(COMMANDS.openEpic, () => focus('epic')),
    vscode.commands.registerCommand(COMMANDS.openBoard, () => focus('board')),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) void refreshContext();
    }),
    { dispose: () => clearInterval(timer) },
    { dispose: () => watch?.dispose() },
  );
  void refreshContext();
}

export function deactivate(): void {}
