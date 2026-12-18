/**
 * The Processes view in the Agent Hub activity bar container: what this
 * session (and the project's other session folders) has listening on a port,
 * plus their Docker Compose containers, with Stop on each row, each group and
 * the whole view. It probes only while visible.
 */
import * as vscode from 'vscode';
import {
  allRows,
  describeRows,
  processesViewMessage,
  rowDescription,
  rowLabel,
  rowPorts,
  rowTooltip,
  type ProcessGroup,
  type ProcessesRow,
  type ProcessesSnapshot,
} from './processes-model.js';
import {
  probeProcesses,
  stopContainer as stopContainerDefault,
  stopProcess as stopProcessDefault,
} from './processes-probe.js';

export const PROCESSES_VIEW_ID = 'agentHub.processes';

export const PROCESSES_COMMANDS = {
  processesStop: 'agentHub.processes.stop',
  processesStopGroup: 'agentHub.processes.stopGroup',
  processesStopAll: 'agentHub.processes.stopAll',
  processesOpenPort: 'agentHub.processes.openPort',
  processesRefresh: 'agentHub.processes.refresh',
} as const;

export const PROCESSES_POLL_MS = 5_000;

type GroupNode = { kind: 'group'; group: ProcessGroup };
type RowNode = { kind: 'row'; row: ProcessesRow };
export type ProcessesNode = GroupNode | RowNode;

export interface ProcessesDeps {
  folder: string | undefined;
  probe?: (folder: string) => Promise<ProcessesSnapshot>;
  stopProcess?: (pid: number) => Promise<unknown>;
  stopContainer?: (id: string) => Promise<unknown>;
  pollMs?: number;
}

export interface ProcessesView {
  refresh(): Promise<void>;
  current(): ProcessesSnapshot | null;
}

const STOP = 'Stop';

export function registerProcesses(
  context: vscode.ExtensionContext,
  deps: ProcessesDeps,
): ProcessesView {
  const { folder } = deps;
  const probe = deps.probe ?? ((f: string) => probeProcesses({ folder: f }));
  const stopProcess = deps.stopProcess ?? ((pid: number) => stopProcessDefault(pid));
  const stopContainer = deps.stopContainer ?? ((id: string) => stopContainerDefault(id));
  const pollMs = deps.pollMs ?? PROCESSES_POLL_MS;

  let snapshot: ProcessesSnapshot | null = null;
  const changed = new vscode.EventEmitter<ProcessesNode | undefined>();

  const provider: vscode.TreeDataProvider<ProcessesNode> = {
    onDidChangeTreeData: changed.event,
    getChildren: (node) => {
      if (!node) return (snapshot?.groups ?? []).map((group) => ({ kind: 'group', group }));
      if (node.kind === 'group') return node.group.rows.map((row) => ({ kind: 'row', row }));
      return [];
    },
    getTreeItem: (node) => {
      if (node.kind === 'group') {
        const item = new vscode.TreeItem(
          node.group.label,
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = `group:${node.group.scope}`;
        item.description = `${node.group.rows.length} running`;
        item.iconPath = new vscode.ThemeIcon(
          node.group.scope === 'session' ? 'folder-active' : 'folder',
        );
        item.contextValue = 'agentHubProcessGroup';
        return item;
      }
      const { row } = node;
      const item = new vscode.TreeItem(rowLabel(row), vscode.TreeItemCollapsibleState.None);
      item.id = row.kind === 'process' ? `proc:${row.pid}` : `ctr:${row.container.id}`;
      item.description = rowDescription(row);
      item.tooltip = rowTooltip(row);
      item.iconPath = new vscode.ThemeIcon(row.kind === 'process' ? 'server-process' : 'package');
      const base = row.kind === 'process' ? 'agentHubProcess' : 'agentHubContainer';
      item.contextValue = rowPorts(row).length ? `${base} port` : base;
      return item;
    },
  };

  const view = vscode.window.createTreeView(PROCESSES_VIEW_ID, { treeDataProvider: provider });

  function render(): void {
    view.message = processesViewMessage(snapshot);
    const session = snapshot?.groups.find((g) => g.scope === 'session')?.rows.length ?? 0;
    view.description = session ? `${session} running` : undefined;
    changed.fire(undefined);
  }

  // One probe at a time; a refresh asked for during one runs once it ends.
  let inflight: Promise<void> | null = null;
  let queued = false;
  async function runProbe(): Promise<void> {
    if (!folder) {
      snapshot = {
        groups: [],
        dockerUnavailable: null,
        error: 'This editor has no session folder open.',
        unsupported: false,
      };
      render();
      return;
    }
    try {
      snapshot = await probe(folder);
    } catch (err) {
      snapshot = {
        groups: [],
        dockerUnavailable: null,
        error: `Could not list processes: ${err instanceof Error ? err.message : String(err)}`,
        unsupported: false,
      };
    }
    render();
  }
  function refresh(): Promise<void> {
    if (inflight) {
      queued = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        do {
          queued = false;
          await runProbe();
        } while (queued);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  function setPolling(visible: boolean): void {
    if (visible && !timer) {
      void refresh();
      timer = setInterval(() => {
        // A slow probe skips a tick instead of queueing behind itself.
        if (!inflight) void refresh();
      }, pollMs);
      // Polling alone never keeps the extension host alive.
      (timer as { unref?: () => void }).unref?.();
    } else if (!visible && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function stopRows(rows: ProcessesRow[]): Promise<void> {
    const failures: string[] = [];
    await Promise.all(
      rows.map(async (row) => {
        try {
          if (row.kind === 'process') await stopProcess(row.pid);
          else await stopContainer(row.container.id);
        } catch (err) {
          failures.push(`${rowLabel(row)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );
    if (failures.length) {
      void vscode.window.showWarningMessage(`Agent Hub: could not stop ${failures.join('; ')}`);
    }
    await refresh();
  }

  async function confirmAndStop(rows: ProcessesRow[], title: string): Promise<void> {
    if (!rows.length) {
      void vscode.window.showInformationMessage('Agent Hub: nothing to stop.');
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      title,
      { modal: true, detail: describeRows(rows) },
      STOP,
    );
    if (answer === STOP) await stopRows(rows);
  }

  const count = (n: number) => (n === 1 ? '1 process' : `${n} processes`);

  context.subscriptions.push(
    view,
    changed,
    view.onDidChangeVisibility((e) => setPolling(e.visible)),
    { dispose: () => setPolling(false) },
    vscode.commands.registerCommand(PROCESSES_COMMANDS.processesStop, (node?: ProcessesNode) =>
      node?.kind === 'row' ? stopRows([node.row]) : undefined,
    ),
    vscode.commands.registerCommand(
      PROCESSES_COMMANDS.processesStopGroup,
      (node?: ProcessesNode) =>
        node?.kind === 'group'
          ? confirmAndStop(
              node.group.rows,
              `Stop ${count(node.group.rows.length)} in ${node.group.label}?`,
            )
          : undefined,
    ),
    vscode.commands.registerCommand(PROCESSES_COMMANDS.processesStopAll, () => {
      const rows = allRows(snapshot);
      return confirmAndStop(rows, `Stop ${count(rows.length)}?`);
    }),
    vscode.commands.registerCommand(
      PROCESSES_COMMANDS.processesOpenPort,
      async (node?: ProcessesNode) => {
        if (node?.kind !== 'row') return;
        const ports = rowPorts(node.row);
        let port: number | undefined = ports[0];
        if (ports.length > 1) {
          const picked = await vscode.window.showQuickPick(
            ports.map((p) => `${p}`),
            { placeHolder: 'Port to open' },
          );
          port = picked ? Number(picked) : undefined;
        }
        if (port) await vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${port}`));
      },
    ),
    vscode.commands.registerCommand(PROCESSES_COMMANDS.processesRefresh, () => refresh()),
  );

  render();
  setPolling(view.visible);

  return { refresh, current: () => snapshot };
}
