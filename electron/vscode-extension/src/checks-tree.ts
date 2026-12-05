/**
 * The Agent Hub checks view: what the session's Finalize run says about the
 * code, grouped by source. The Failed checks group lists each failed job
 * with its failures: one with a file opens it at the line, one without
 * carries only the actions. The Review findings group lists every reviewer
 * finding; one with a line in a file of this folder opens its comment
 * thread, one without (or whose file is gone) carries the finding actions
 * itself.
 */
import * as vscode from 'vscode';
import {
  shipDiffOnlyLabel,
  type ShipDiffOnlyReason,
  type ShipFailure,
  type ShipFinding,
} from '../../code-mode-editor-protocol.js';
import type { FailedChecksSource } from './ci-diagnostics.js';
import { clip, locationText, type FailedJob } from './ci-failures.js';
import { findingSummary, ON_DEMAND_REVIEW_LABEL, severityText } from './review-model.js';

export const CHECKS_VIEW_ID = 'agentHub.checks';
export const CHECK_GROUPS = ['failures', 'findings'] as const;
export type CheckGroup = (typeof CHECK_GROUPS)[number];

export type ChecksNode =
  | { kind: 'group'; group: CheckGroup }
  | { kind: 'finding'; id: string }
  | { kind: 'job'; key: string }
  | { kind: 'failure'; key: string; index: number }
  | { kind: 'capped'; key: string };

/** A job with more failures than this starts collapsed. */
const EXPANDED_JOB_MAX = 20;
const STALE_DESCRIPTION = 'from the last run, before your edits';

/** Where a finding's thread is now, 1-based; null when it has none in this folder. */
export type FindingPlace = { path: string; line: number } | null;

export interface ChecksTreeDeps {
  findings(): readonly ShipFinding[];
  place(id: string): FindingPlace;
  /** Context value suffix for the actions: `online` or `offline`. */
  online(): boolean;
  revealCommand: string;
  /** Failed checks of the latest run; absent shows review findings alone. */
  failures?: FailedChecksSource;
  openFailureCommand?: string;
  /** Why the latest Finalize review read only the diff; undefined when it read the worktree. */
  diffOnly?(): ShipDiffOnlyReason | undefined;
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

const FAILURE_ICON: Record<ShipFailure['kind'], string> = {
  test: 'beaker',
  lint: 'checklist',
  typecheck: 'symbol-type-parameter',
  other: 'error',
};

/** The view's badge: failed jobs plus open findings. */
export function checksBadge(
  failedJobCount: number,
  openFindings: number,
): { value: number; tooltip: string } | undefined {
  const parts: string[] = [];
  if (failedJobCount) {
    parts.push(`${failedJobCount} failed ${failedJobCount === 1 ? 'check' : 'checks'}`);
  }
  if (openFindings) {
    parts.push(`${openFindings} open review ${openFindings === 1 ? 'finding' : 'findings'}`);
  }
  const value = failedJobCount + openFindings;
  return value ? { value, tooltip: parts.join(', ') } : undefined;
}

export function failedJobContextValue(job: FailedJob): string {
  return `agentHubFailedJob${job.logStepIndex !== null && job.logStepIndex > 0 ? ' log' : ''}`;
}

function failureLabel(failure: ShipFailure): string {
  const first = failure.message.trim().split('\n')[0] ?? '';
  return clip(failure.test ? `${failure.test}: ${first}` : first, 160) || 'Failure';
}

/**
 * `agentHubFinding <online|offline> <status>`; an on-demand finding is
 * `agentHubOnDemandFinding ...`, which the Dispute menus do not match.
 */
export function findingContextValue(finding: ShipFinding, online: boolean): string {
  const kind = finding.onDemand ? 'agentHubOnDemandFinding' : 'agentHubFinding';
  return `${kind} ${online ? 'online' : 'offline'} ${finding.status}`;
}

export function createChecksTree(deps: ChecksTreeDeps) {
  const changed = new vscode.EventEmitter<ChecksNode | undefined>();
  const jobs = (): readonly FailedJob[] => deps.failures?.jobs() ?? [];

  function jobItem(key: string): vscode.TreeItem {
    const job = jobs().find((j) => j.key === key);
    const count = job?.failures.length ?? 0;
    const item = new vscode.TreeItem(
      job?.label ?? 'Failed check',
      !count && !job?.capped
        ? vscode.TreeItemCollapsibleState.None
        : count > EXPANDED_JOB_MAX
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded,
    );
    item.id = `job:${key}`;
    if (!job) return item;
    item.description = count ? `${count} ${count === 1 ? 'failure' : 'failures'}` : 'failed';
    item.iconPath = new vscode.ThemeIcon('error');
    item.contextValue = failedJobContextValue(job);
    item.tooltip = `${job.label} failed in the latest Finalize run.`;
    return item;
  }

  function failureItem(key: string, index: number): vscode.TreeItem {
    const failure = deps.failures?.failure(index);
    const item = new vscode.TreeItem(
      failure ? failureLabel(failure) : 'Failure',
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = `failure:${key}:${index}`;
    if (!failure) return item;
    const place = deps.failures?.place(index) ?? null;
    item.description = place
      ? `${place.path}:${place.line}`
      : failure.location
        ? (locationText(failure) ?? undefined)
        : `${failure.kind}, no location`;
    item.tooltip = failure.message;
    item.iconPath = new vscode.ThemeIcon(FAILURE_ICON[failure.kind]);
    item.contextValue = 'agentHubFailure';
    if (place && deps.openFailureCommand) {
      item.command = {
        command: deps.openFailureCommand,
        title: 'Open the failure',
        arguments: [{ index }],
      };
    }
    return item;
  }

  const provider: vscode.TreeDataProvider<ChecksNode> = {
    onDidChangeTreeData: changed.event,
    getChildren(node?: ChecksNode): ChecksNode[] {
      if (!node) {
        const groups: ChecksNode[] = [];
        if (jobs().length) groups.push({ kind: 'group', group: 'failures' });
        if (deps.findings().length) groups.push({ kind: 'group', group: 'findings' });
        return groups;
      }
      if (node.kind === 'group' && node.group === 'failures') {
        return jobs().map((j) => ({ kind: 'job', key: j.key }));
      }
      if (node.kind === 'job') {
        const job = jobs().find((j) => j.key === node.key);
        if (!job) return [];
        const rows: ChecksNode[] = job.failures.map((index) => ({
          kind: 'failure',
          key: job.key,
          index,
        }));
        if (job.capped) rows.push({ kind: 'capped', key: job.key });
        return rows;
      }
      if (node.kind !== 'group') return [];
      return sortFindings(deps.findings()).map((f) => ({ kind: 'finding', id: f.id }));
    },
    getTreeItem(node: ChecksNode): vscode.TreeItem {
      if (node.kind === 'group' && node.group === 'failures') {
        const count = jobs().length;
        const item = new vscode.TreeItem('Failed checks', vscode.TreeItemCollapsibleState.Expanded);
        item.id = 'group:failures';
        item.description = deps.failures?.stale()
          ? `${count} failed, ${STALE_DESCRIPTION}`
          : `${count} failed`;
        item.iconPath = new vscode.ThemeIcon('error');
        return item;
      }
      if (node.kind === 'job') return jobItem(node.key);
      if (node.kind === 'failure') return failureItem(node.key, node.index);
      if (node.kind === 'capped') {
        const job = jobs().find((j) => j.key === node.key);
        const shown = job?.failures.length ?? 0;
        const item = new vscode.TreeItem(
          `Showing ${shown} ${shown === 1 ? 'failure' : 'failures'}; the Hub stored only some. Open the job log for all.`,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = `capped:${node.key}`;
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
      if (node.kind === 'group') {
        const open = openFindingCount(deps.findings());
        const item = new vscode.TreeItem(
          'Review findings',
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = 'group:findings';
        const diffOnly = shipDiffOnlyLabel(deps.diffOnly?.());
        item.description = diffOnly ? `${open} open, diff only` : `${open} open`;
        if (diffOnly) item.tooltip = diffOnly;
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
      item.description = `${finding.onDemand ? `${ON_DEMAND_REVIEW_LABEL} · ` : ''}${at} · ${severityText(finding)} · ${finding.status}`;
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
      view.badge = checksBadge(jobs().length, openFindingCount(deps.findings()));
      view.description = deps.failures?.stale() && jobs().length ? STALE_DESCRIPTION : undefined;
      changed.fire(undefined);
    },
    dispose(): void {
      changed.dispose();
      view.dispose();
    },
  };
}
