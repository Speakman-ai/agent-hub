import type { CodeEditorState } from '../../../shared/codeViewFiles.js';
import { watchEditorState } from './editor-state.js';
/**
 * Agent Hub extension for the Code mode editor. Shows the session's linked
 * card and branch in the status bar, sends panel commands and selections to
 * the Code mode window over the editor bridge, opens files the panel asks
 * for over the bridge's events stream, lists the session's commits and
 * committed changes in the Session view (shown first on a workspace's first
 * open), lists what each agent turn
 * changed in the Agent changes view (with each changed hunk to accept or
 * reject in the editor), and keeps the session's Finalize ship
 * state (logged to the Agent Hub output channel). `Agent Hub: Finalize`
 * starts or cancels a run; a second status bar item follows it. The Epic
 * view lists the session's epic (or the owner's cards) as main pushes it.
 * Reviewer findings show as comment threads and in the checks view; failed
 * checks show in the Problems panel and the checks view. `Agent Hub: Review
 * changes` runs an on-demand review of the current changes on this machine.
 * Tab completions come from the user's own model through the desktop app.
 * `Agent Hub: Edit selection` rewrites the selected lines with the user's own
 * AI provider key, previewed in place until accepted.
 * A setting from the user's settings.json that Code mode overrides is
 * explained once. `Agent Hub: Open browser` opens the app's debug browser as
 * an editor tab.
 */
import * as vscode from 'vscode';
import type {
  AutomatedTurnState,
  EditorBridgeEvent,
  EditorPanelTab,
} from '../../code-mode-editor-protocol.js';
import { CHANGES_COMMANDS, registerAgentChanges } from './agent-changes.js';
import { registerSessionHistory, SESSION_COMMANDS } from './session-history.js';
import { registerBrowserTab } from './browser-tab.js';
import { BROWSER_TAB_COMMANDS } from '../../code-mode-editor-protocol.js';
import { automatedTurnStatus, STOP_AUTOMATED_TURN_COMMAND } from './automated-turn.js';
import { CI_COMMANDS, registerCiFailures, type FailedChecks } from './ci-diagnostics.js';
import { revealEditorSidebar } from './editor-sidebar.js';
import { bridgeConfigFromSettings, createBridgeClient, type BridgeSend } from './bridge-client.js';
import { watchBranch, type BranchWatch } from './branch.js';
import { EPIC_COMMANDS, registerEpicProgress } from './epic-progress.js';
import { PROCESSES_COMMANDS, registerProcesses } from './processes-view.js';
import { noticeEnforcedSettings } from './enforced-settings.js';
import { connectEvents, type EventsConnection } from './events-client.js';
import { FINALIZE_COMMAND, registerFinalize } from './finalize.js';
import { HUNK_COMMANDS, registerHunkReview } from './hunk-review.js';
import { INLINE_EDIT_COMMANDS, registerInlineEdit } from './inline-edit.js';
import { openRefDiff, registerRefDiff } from './ref-diff.js';
import { registerReviewChanges, REVIEW_CHANGES_COMMANDS } from './review-changes.js';
import { registerReviewFindings, REVIEW_COMMANDS, type ReviewFindings } from './review-threads.js';
import { registerRefSearch } from './ref-search.js';
import { registerUnsavedFiles } from './unsaved-files.js';
import { runEditorCommand, vscodeEditorCommandsDeps } from './editor-commands.js';
import { registerWalkthrough, WALKTHROUGH_COMMANDS } from './walkthrough.js';
import { streamAi } from './ai-client.js';
import { registerAiGuard, type AiGuard } from './ai-guard.js';
import type { GitApiLike } from './git-ignore.js';
import type { StreamFn } from './completions/engine.js';
import { COMPLETION_COMMANDS, registerCompletions } from './completions/register.js';
import { buildSelection } from './selection.js';
import {
  createShipStateStore,
  describeShipStateChange,
  type ShipStateStore,
} from './ship-state.js';
import { statusText, statusTooltip, type StatusCard } from './status.js';

export const COMMANDS = {
  focusChat: 'agentHub.focusChat',
  openEpic: 'agentHub.openEpic',
  openBoard: 'agentHub.openBoard',
  sendSelection: 'agentHub.sendSelection',
  finalize: FINALIZE_COMMAND,
  stopAutomatedTurn: STOP_AUTOMATED_TURN_COMMAND,
  ...CHANGES_COMMANDS,
  ...SESSION_COMMANDS,
  ...HUNK_COMMANDS,
  ...INLINE_EDIT_COMMANDS,
  ...EPIC_COMMANDS,
  ...PROCESSES_COMMANDS,
  ...REVIEW_COMMANDS,
  ...REVIEW_CHANGES_COMMANDS,
  ...CI_COMMANDS,
  ...COMPLETION_COMMANDS,
  ...WALKTHROUGH_COMMANDS,
  browserShow: BROWSER_TAB_COMMANDS.show,
  browserShowInBackground: BROWSER_TAB_COMMANDS.showInBackground,
  browserClose: BROWSER_TAB_COMMANDS.close,
} as const;

const CONTEXT_REFRESH_MS = 60_000;
const NOT_CONNECTED = 'Agent Hub: this editor is not connected to an Agent Hub session.';

/** Seams for tests; VS Code calls `activate(context)` alone. */
export interface ActivateOptions {
  /** Reads a workspace setting; defaults to the window's workspace configuration. */
  setting?: (key: string) => unknown;
  send?: BridgeSend | null;
  watchBranch?: typeof watchBranch;
  /** Editor AI requests for Tab completions; null turns them off. */
  stream?: StreamFn | null;
  /** The git extension's API; defaults to the built-in one. */
  getGitApi?: () => Promise<GitApiLike | null>;
  /** Watches the worktree's HEAD for the Session view; null skips it. */
  watchHead?: Parameters<typeof registerSessionHistory>[1]['watchHead'];
  /** Opens the push stream; null skips it. */
  connectEvents?: ((onEvent: (event: EditorBridgeEvent) => void) => EventsConnection) | null;
}

/** Open `path` at a 1-based line and column and focus the editor. */
export async function openFileAt(event: Extract<EditorBridgeEvent, { type: 'openFile' }>) {
  try {
    // The Files rail opens resources (including images and custom editors), preserving
    // their saved cursor. Chat references still select a specific text location below.
    if (typeof event.preview === 'boolean') {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(event.path), {
        preview: event.preview,
        preserveFocus: false,
      });
      return;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(event.path));
    const pos = doc.validatePosition(
      new vscode.Position(Math.max(0, event.line - 1), Math.max(0, event.column - 1)),
    );
    const range = new vscode.Range(pos, pos);
    const editor = await vscode.window.showTextDocument(doc, {
      selection: range,
      preview: event.preview ?? false,
      preserveFocus: event.preserveFocus ?? false,
    });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  } catch (err) {
    void vscode.window.showWarningMessage(
      `Agent Hub: could not open the file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function activate(
  context: vscode.ExtensionContext,
  options: ActivateOptions = {},
): { shipState: ShipStateStore; review: ReviewFindings; failures: FailedChecks } {
  const config = bridgeConfigFromSettings(
    options.setting ?? ((key) => vscode.workspace.getConfiguration().get(key)),
  );
  const send =
    options.send !== undefined ? options.send : config ? createBridgeClient(config) : null;

  if (context.globalStorageUri) {
    const marker = vscode.Uri.joinPath(context.globalStorageUri, 'enforced-settings-notice');
    void noticeEnforcedSettings(
      process.env,
      {
        read: async () => new TextDecoder().decode(await vscode.workspace.fs.readFile(marker)),
        write: async (value) => {
          await vscode.workspace.fs.createDirectory(context.globalStorageUri);
          await vscode.workspace.fs.writeFile(marker, new TextEncoder().encode(value));
        },
      },
      (message) => void vscode.window.showInformationMessage(message),
    ).catch(() => {});
  }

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

  // An automated turn running on this session on this computer.
  let automated: AutomatedTurnState | null = null;
  const automatedItem = vscode.window.createStatusBarItem(
    'agentHub.automatedTurn',
    vscode.StatusBarAlignment.Left,
    99,
  );
  automatedItem.name = 'Agent Hub automated turn';
  automatedItem.command = COMMANDS.stopAutomatedTurn;
  automatedItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  const renderAutomated = () => {
    const status = automatedTurnStatus(automated, Date.now());
    if (!status) {
      automatedItem.hide();
      return;
    }
    automatedItem.text = status.text;
    automatedItem.tooltip = status.tooltip;
    // Displayed by the app status bar; keep the Stop command available.
  };

  async function stopAutomatedTurn(): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    const reply = await send({ type: 'stopAutomatedTurn' });
    if (!reply.ok) void vscode.window.showInformationMessage(`Agent Hub: ${reply.message}`);
  }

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

  async function sendSelection(): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file' || !folder) {
      void vscode.window.showWarningMessage('Agent Hub: open a file from the worktree first.');
      return;
    }
    const sel = editor.selection;
    // No selection sends the line the cursor is on.
    const range = sel.isEmpty ? editor.document.lineAt(sel.active.line).range : sel;
    const built = buildSelection({
      folder,
      filePath: editor.document.uri.fsPath,
      languageId: editor.document.languageId,
      text: editor.document.getText(range),
      start: range.start,
      end: range.end,
    });
    if (!built.ok) {
      void vscode.window.showWarningMessage(`Agent Hub: ${built.message}`);
      return;
    }
    const reply = await send({ type: 'sendSelection', selection: built.value });
    if (!reply.ok) void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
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
  // Branch/card are displayed by the app status bar.

  const sessionView = registerSessionHistory(context, {
    send,
    folder,
    ...(options.watchHead !== undefined ? { watchHead: options.watchHead } : {}),
  });
  // A local session's window shows the editor's own sidebar; ah3 starts with
  // it hidden, so the first open of the workspace shows the Session view.
  void revealEditorSidebar({
    setting: options.setting ?? ((key) => vscode.workspace.getConfiguration().get(key)),
    seen: context.workspaceState,
    revealSessionView: () => sessionView.revealWithoutFocus(),
  }).catch(() => {});
  const changes = registerAgentChanges(context, send, folder);
  registerRefDiff(context);
  registerHunkReview(context, { send, folder, changes });
  // Editor AI (completions and inline edit) goes through main's model gateway.
  const aiStream: StreamFn | null =
    options.stream !== undefined
      ? options.stream
      : config
        ? (request, o) => streamAi(config, request, o)
        : null;
  // Shared by completions and inline edit: the git-ignore rule and provider readiness.
  const aiGuard: AiGuard = registerAiGuard(context, { send, getGitApi: options.getGitApi });
  registerInlineEdit(context, { stream: aiStream, send, folder, guard: aiGuard });
  const epic = registerEpicProgress(context, send);
  registerProcesses(context, { folder });
  const refSearch = registerRefSearch(context, { send, folder });
  const unsaved = registerUnsavedFiles({ send, folder });

  const output = vscode.window.createOutputChannel('Agent Hub');
  const shipState = createShipStateStore();
  const shipStateLog = shipState.onDidChange((next, previous) => {
    for (const line of describeShipStateChange(previous, next)) output.appendLine(line);
  });
  registerBrowserTab(context);
  registerWalkthrough(context);
  registerFinalize(context, { send, shipState, focusChat: () => focus('chat') });
  const failures = registerCiFailures(context, { send, folder, store: shipState });
  const review = registerReviewFindings(context, { send, folder, store: shipState, failures });
  registerReviewChanges(context, { send, shipState });
  let completionStatus: CodeEditorState['tabCompletion'] = null;
  let editorState: ReturnType<typeof watchEditorState> | null = null;
  registerCompletions(context, {
    send,
    stream: aiStream,
    guard: aiGuard,
    onStatus: (state) => {
      completionStatus = state;
      editorState?.publish();
    },
  });
  async function refreshShipState(): Promise<void> {
    if (!send) return;
    const reply = await send({ type: 'shipState' });
    if (reply.ok && reply.shipState) shipState.set(reply.shipState);
  }

  const connect =
    options.connectEvents !== undefined
      ? options.connectEvents
      : config
        ? (onEvent: (event: EditorBridgeEvent) => void) => connectEvents(config, onEvent)
        : null;
  editorState = send ? watchEditorState(send, () => completionStatus) : null;
  context.subscriptions.push({ dispose: () => editorState?.dispose() });
  const events = connect?.((event) => {
    // Ack on receipt so main stops resending; an open that then fails says so here.
    void send?.({ type: 'ack', id: event.id });
    if (event.type === 'openFile') void openFileAt(event);
    else if (event.type === 'openDiff') void openRefDiff(event);
    else if (event.type === 'turnChanges') {
      changes.onTurnChanges(event.turn);
      sessionView.onTurnEnded();
    } else if (event.type === 'turnRemoved') changes.onTurnRemoved(event.turnId);
    else if (event.type === 'shipState') shipState.set(event.state);
    else if (event.type === 'epicProgress') epic.onState(event.state);
    else if (event.type === 'refQuery') void refSearch.onQuery(event.query);
    else if (event.type === 'unsavedQuery') void unsaved.onQuery(event.query);
    else if (event.type === 'runCommand') {
      void runEditorCommand(event.command, vscodeEditorCommandsDeps(send));
    } else if (event.type === 'aiProviders') aiGuard.setProviders(event.state);
    else if (event.type === 'automatedTurn') {
      automated = event.state;
      renderAutomated();
    }
  });

  // Elapsed time on the automated turn item.
  const automatedTimer = setInterval(() => {
    if (automated) renderAutomated();
  }, 30_000);
  const timer = setInterval(() => void refreshContext(), CONTEXT_REFRESH_MS);
  context.subscriptions.push(
    item,
    automatedItem,
    { dispose: () => clearInterval(automatedTimer) },
    vscode.commands.registerCommand(COMMANDS.stopAutomatedTurn, () => stopAutomatedTurn()),
    vscode.commands.registerCommand(COMMANDS.focusChat, () => focus('chat')),
    vscode.commands.registerCommand(COMMANDS.openEpic, () => focus('epic')),
    vscode.commands.registerCommand(COMMANDS.openBoard, () => focus('board')),
    vscode.commands.registerCommand(COMMANDS.sendSelection, () => sendSelection()),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) void refreshContext();
    }),
    { dispose: () => clearInterval(timer) },
    { dispose: () => watch?.dispose() },
    { dispose: () => events?.dispose() },
    shipStateLog,
    output,
  );
  void refreshContext();
  void refreshShipState();
  void aiGuard.refreshProviders();
  return { shipState, review, failures };
}

export function deactivate(): void {}
