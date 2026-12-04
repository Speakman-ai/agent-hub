/**
 * The Epic view in the Agent Hub activity bar container: the session's epic
 * with its phases in order and every card's column and assignee, or the
 * owner's open cards when the session has no epic. Main pushes each change
 * over the bridge; this view only reads. Clicking a card opens it on the
 * panel's Board tab, clicking the epic opens the panel's Epic tab.
 */
import * as vscode from 'vscode';
import type { EpicProgress } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import {
  buildEpicTree,
  CARD_STATE_ICON,
  cardDescription,
  cardTooltip,
  childrenOf,
  epicViewMessage,
  epicViewTitle,
  phaseDescription,
  phaseIcon,
  phaseLabel,
  type EpicNode,
} from './epic-tree.js';

export const EPIC_VIEW_ID = 'agentHub.epic';

export const EPIC_COMMANDS = {
  epicOpenCard: 'agentHub.epic.openCard',
  epicOpenEpic: 'agentHub.epic.openEpic',
  epicOpenInPanel: 'agentHub.epic.openInPanel',
  epicCopyCardId: 'agentHub.epic.copyCardId',
  epicRefresh: 'agentHub.epic.refresh',
} as const;

export interface EpicProgressView {
  /** Main pushed a new state. */
  onState(state: EpicProgress): void;
  current(): EpicProgress | null;
}

export function registerEpicProgress(
  context: vscode.ExtensionContext,
  send: BridgeSend | null,
): EpicProgressView {
  let state: EpicProgress | null = null;
  // Bumped by every push, so an older request's answer never replaces a newer push.
  let pushes = 0;
  const changed = new vscode.EventEmitter<EpicNode | undefined>();

  const provider: vscode.TreeDataProvider<EpicNode> = {
    onDidChangeTreeData: changed.event,
    getChildren: (node) => (node ? childrenOf(node) : buildEpicTree(state)),
    getTreeItem: (node) => {
      if (node.kind === 'epic') {
        const item = new vscode.TreeItem(node.epic.name, vscode.TreeItemCollapsibleState.None);
        item.id = `epic:${node.epic.id}`;
        item.description = `${node.done}/${node.total} done`;
        item.tooltip = `${node.epic.name}\nClick to open the epic in the panel.`;
        item.iconPath = new vscode.ThemeIcon('layers');
        item.contextValue = 'agentHubEpic';
        item.command = {
          command: EPIC_COMMANDS.epicOpenEpic,
          title: 'Open epic',
          arguments: [node],
        };
        return item;
      }
      if (node.kind === 'phase') {
        const collapsible = !node.cards.length
          ? vscode.TreeItemCollapsibleState.None
          : node.finished
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.Expanded;
        const item = new vscode.TreeItem(phaseLabel(node), collapsible);
        item.id = `phase:${node.phase?.id ?? 'none'}`;
        item.description = phaseDescription(node);
        item.iconPath = new vscode.ThemeIcon(phaseIcon(node));
        item.contextValue = 'agentHubPhase';
        return item;
      }
      if (node.kind === 'column') {
        const item = new vscode.TreeItem(node.column, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `column:${node.column}`;
        item.description = String(node.cards.length);
        item.contextValue = 'agentHubColumn';
        return item;
      }
      const { card } = node;
      const label: vscode.TreeItemLabel = card.current
        ? { label: card.title, highlights: [[0, card.title.length]] }
        : { label: card.title };
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      item.id = `card:${card.id}`;
      item.description = cardDescription(card);
      item.tooltip = cardTooltip(card);
      item.iconPath = new vscode.ThemeIcon(
        card.blocked && card.state !== 'done' ? 'error' : CARD_STATE_ICON[card.state],
        card.current ? new vscode.ThemeColor('charts.blue') : undefined,
      );
      item.contextValue = 'agentHubEpicCard';
      item.command = { command: EPIC_COMMANDS.epicOpenCard, title: 'Open card', arguments: [node] };
      return item;
    },
  };

  const view = vscode.window.createTreeView(EPIC_VIEW_ID, {
    treeDataProvider: provider,
    showCollapseAll: true,
  });

  function render(): void {
    view.title = epicViewTitle(state);
    view.message = epicViewMessage(state, !!send);
    view.description =
      state?.loaded && state.mode === 'epic' && state.epic ? state.epic.name : undefined;
    changed.fire(undefined);
  }

  function setState(next: EpicProgress): void {
    state = next;
    render();
  }

  async function load(refresh: boolean): Promise<void> {
    if (!send) return;
    const before = pushes;
    const reply = await send(
      refresh ? { type: 'epicProgress', refresh: true } : { type: 'epicProgress' },
    );
    if (reply.ok && reply.epicProgress && pushes === before) setState(reply.epicProgress);
  }

  async function focus(
    msg: { tab: 'board'; target: { cardId: string } } | { tab: 'epic'; target: { epicId: string } },
  ): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(
        'Agent Hub: this editor is not connected to an Agent Hub session.',
      );
      return;
    }
    const reply = await send({ type: 'focusPanel', ...msg });
    if (!reply.ok) void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
  }

  const openCard = (node: EpicNode | undefined) =>
    node?.kind === 'card' ? focus({ tab: 'board', target: { cardId: node.card.id } }) : undefined;
  const openEpic = (node: EpicNode | undefined) => {
    const epic = node?.kind === 'epic' ? node.epic : state?.epic;
    return epic ? focus({ tab: 'epic', target: { epicId: epic.id } }) : undefined;
  };

  context.subscriptions.push(
    view,
    changed,
    vscode.commands.registerCommand(EPIC_COMMANDS.epicOpenCard, openCard),
    vscode.commands.registerCommand(EPIC_COMMANDS.epicOpenEpic, openEpic),
    vscode.commands.registerCommand(EPIC_COMMANDS.epicOpenInPanel, (node: EpicNode | undefined) =>
      node?.kind === 'card' ? openCard(node) : openEpic(node),
    ),
    vscode.commands.registerCommand(
      EPIC_COMMANDS.epicCopyCardId,
      async (node: EpicNode | undefined) => {
        if (node?.kind !== 'card') return;
        await vscode.env.clipboard.writeText(node.card.id);
        void vscode.window.showInformationMessage(`Copied card id ${node.card.shortId}.`);
      },
    ),
    vscode.commands.registerCommand(EPIC_COMMANDS.epicRefresh, () => load(true)),
  );

  render();
  void load(false);

  return {
    onState(next) {
      pushes++;
      setState(next);
    },
    current: () => state,
  };
}
