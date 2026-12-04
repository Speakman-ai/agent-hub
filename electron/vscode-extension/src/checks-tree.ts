/**
 * The Agent Hub checks view: what the session's Finalize run says about the
 * code, grouped by source. The Review findings group lists every reviewer
 * finding; one with a line in a file of this folder opens its comment
 * thread, one without (or whose file is gone) carries the finding actions
 * itself. Groups are top-level rows so other sources sit beside it.
 */
import * as vscode from 'vscode';
import type { ShipFinding } from '../../code-mode-editor-protocol.js';
import { findingSummary, severityText } from './review-model.js';

export const CHECKS_VIEW_ID = 'agentHub.checks';
export const CHECK_GROUPS = ['findings'] as const;
export type CheckGroup = (typeof CHECK_GROUPS)[number];

export type ChecksNode = { kind: 'group'; group: CheckGroup } | { kind: 'finding'; id: string };

/** Where a finding's thread is now, 1-based; null when it has none in this folder. */
export type FindingPlace = { path: string; line: number } | null;

export interface ChecksTreeDeps {
  findings(): readonly ShipFinding[];
  place(id: string): FindingPlace;
  /** Context value suffix for the actions: `online` or `offline`. */
  online(): boolean;
  revealCommand: string;
}

const STATUS_ORDER: Record<ShipFinding['status'], number> = { open: 0, disputed: 1, settled: 2 };
const STATUS_ICON: Record<ShipFinding['status'], string> = {
  open: 'comment-unresolved',
  disputed: 'comment-discussion',
  settled: 'pass',
};

export function openFindingCount(findings: readonly ShipFinding[]): number {
  return findings.filter((f) => f.status === 'open').length;
}

/** Open first, then disputed, then settled; higher severity first within each. */
export function sortFindings(findings: readonly ShipFinding[]): ShipFinding[] {
  return [...findings].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (b.severity ?? -1) - (a.severity ?? -1),
  );
}

export function findingContextValue(finding: ShipFinding, online: boolean): string {
  return `agentHubFinding ${online ? 'online' : 'offline'} ${finding.status}`;
}

export function createChecksTree(deps: ChecksTreeDeps) {
  const changed = new vscode.EventEmitter<ChecksNode | undefined>();
  const provider: vscode.TreeDataProvider<ChecksNode> = {
    onDidChangeTreeData: changed.event,
    getChildren(node?: ChecksNode): ChecksNode[] {
      if (!node) return deps.findings().length ? [{ kind: 'group', group: 'findings' }] : [];
      if (node.kind !== 'group') return [];
      return sortFindings(deps.findings()).map((f) => ({ kind: 'finding', id: f.id }));
    },
    getTreeItem(node: ChecksNode): vscode.TreeItem {
      if (node.kind === 'group') {
        const open = openFindingCount(deps.findings());
        const item = new vscode.TreeItem(
          'Review findings',
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = 'group:findings';
        item.description = `${open} open`;
        item.iconPath = new vscode.ThemeIcon('comment-discussion');
        return item;
      }
      const finding = deps.findings().find((f) => f.id === node.id);
      const item = new vscode.TreeItem(
        finding ? findingSummary(finding) || 'Review finding' : 'Review finding',
        vscode.TreeItemCollapsibleState.None,
      );
      item.id = `finding:${node.id}`;
      if (!finding) return item;
      const place = deps.place(finding.id);
      const at = place
        ? `${place.path}:${place.line}`
        : finding.location
          ? `${finding.location.path} (not in this folder)`
          : 'no location';
      item.description = `${at} · ${severityText(finding)} · ${finding.status}`;
      item.tooltip = new vscode.MarkdownString(finding.body);
      item.iconPath = new vscode.ThemeIcon(STATUS_ICON[finding.status]);
      item.contextValue = findingContextValue(finding, deps.online());
      if (place) {
        item.command = {
          command: deps.revealCommand,
          title: 'Show the finding',
          arguments: [finding.id],
        };
      }
      return item;
    },
  };
  const view = vscode.window.createTreeView(CHECKS_VIEW_ID, { treeDataProvider: provider });
  return {
    view,
    refresh(): void {
      const open = openFindingCount(deps.findings());
      view.badge = open
        ? { value: open, tooltip: `${open} open review ${open === 1 ? 'finding' : 'findings'}` }
        : undefined;
      changed.fire(undefined);
    },
    dispose(): void {
      changed.dispose();
      view.dispose();
    },
  };
}
