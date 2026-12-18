import type * as vscode from 'vscode';
import { mockState, resetVscodeMock, window, type MockTreeView } from '../test/vscode-mock.js';
import type { ProcessesSnapshot, ProcessRow, ContainerRow } from './processes-model.js';
import {
  PROCESSES_COMMANDS,
  PROCESSES_VIEW_ID,
  registerProcesses,
  type ProcessesNode,
} from './processes-view.js';

const proc: ProcessRow = {
  kind: 'process',
  pid: 4410,
  name: 'node',
  commandLine: 'node ng serve',
  cwd: '/w/session-a/frontend',
  ports: [4200],
  scope: 'session',
  folderName: 'session-a',
};
const other: ProcessRow = {
  ...proc,
  pid: 92125,
  name: 'python3',
  commandLine: 'python3 manage.py runserver',
  cwd: '/w/session-b',
  ports: [8000, 5678],
  scope: 'sibling',
  folderName: 'session-b',
};
const redis: ContainerRow = {
  kind: 'container',
  container: {
    id: 'abc123',
    name: 'acme-redis-1',
    image: 'redis:7',
    status: 'Up',
    ports: [6379],
    project: 'acme',
    workingDir: '/w/session-a',
  },
  scope: 'session',
  folderName: 'session-a',
};

function snapshot(): ProcessesSnapshot {
  return {
    groups: [
      { scope: 'session', label: 'This session', rows: [proc, redis] },
      { scope: 'sibling', label: 'Other sessions of this project', rows: [other] },
    ],
    dockerUnavailable: null,
    error: null,
    unsupported: false,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(over: { visible?: boolean } = {}) {
  const probe = vi.fn(async () => snapshot());
  const stopProcess = vi.fn(async () => 'stopped');
  const stopContainer = vi.fn(async () => undefined);
  const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
  window.createTreeView.mockImplementationOnce(((id: string, opts: never) => {
    const impl = window.createTreeView.getMockImplementation()!;
    const v = impl(id, opts) as MockTreeView;
    if (over.visible === false) v.visible = false;
    return v;
  }) as never);
  const handle = registerProcesses(context as unknown as vscode.ExtensionContext, {
    folder: '/w/session-a',
    probe,
    stopProcess,
    stopContainer,
    pollMs: 1_000,
  });
  const view = mockState.treeViews.find((v) => v.id === PROCESSES_VIEW_ID)!;
  const run = (id: string, ...args: unknown[]) => mockState.commands.get(id)!(...args);
  const dispose = () => context.subscriptions.forEach((d) => d.dispose());
  return { probe, stopProcess, stopContainer, view, handle, run, dispose };
}

const rowNode = (row: ProcessRow | ContainerRow): ProcessesNode => ({ kind: 'row', row });

beforeEach(() => resetVscodeMock());
afterEach(() => vi.useRealTimers());

describe('Processes view', () => {
  it('renders groups and rows with ports, command lines and stop actions', async () => {
    const { view, dispose } = setup();
    await flush();
    const groups = view.provider.getChildren() as ProcessesNode[];
    expect(groups.map((g) => view.provider.getTreeItem(g).label)).toEqual([
      'This session',
      'Other sessions of this project',
    ]);
    const rows = view.provider.getChildren(groups[0]) as ProcessesNode[];
    const items = rows.map((r) => view.provider.getTreeItem(r));
    expect(items.map((i) => i.label)).toEqual([':4200 node', ':6379 acme-redis-1']);
    expect(items[0].description).toBe('node ng serve');
    expect(items[0].tooltip).toContain('PID 4410');
    expect(items.map((i) => i.contextValue)).toEqual([
      'agentHubProcess port',
      'agentHubContainer port',
    ]);
    const sibling = view.provider.getTreeItem(
      (view.provider.getChildren(groups[1]) as ProcessesNode[])[0],
    );
    expect(sibling.description).toBe('session-b · python3 manage.py runserver');
    expect(view.description).toBe('2 running');
    expect(view.message).toBeUndefined();
    dispose();
  });

  it('Stop stops the pid, then refreshes', async () => {
    const { probe, stopProcess, stopContainer, run, dispose } = setup();
    await flush();
    probe.mockClear();
    await run(PROCESSES_COMMANDS.processesStop, rowNode(proc));
    expect(stopProcess).toHaveBeenCalledWith(4410);
    expect(probe).toHaveBeenCalledTimes(1);
    await run(PROCESSES_COMMANDS.processesStop, rowNode(redis));
    expect(stopContainer).toHaveBeenCalledWith('abc123');
    dispose();
  });

  it('Stop all asks first and stops nothing when declined', async () => {
    const { stopProcess, stopContainer, run, dispose } = setup();
    await flush();
    mockState.answers.push(undefined);
    await run(PROCESSES_COMMANDS.processesStopAll);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Stop 3 processes?',
      expect.objectContaining({ modal: true, detail: expect.stringContaining('PID 92125') }),
      'Stop',
    );
    expect(stopProcess).not.toHaveBeenCalled();
    expect(stopContainer).not.toHaveBeenCalled();

    mockState.answers.push('Stop');
    await run(PROCESSES_COMMANDS.processesStopAll);
    expect(stopProcess.mock.calls.map((c) => (c as unknown[])[0])).toEqual([4410, 92125]);
    expect(stopContainer).toHaveBeenCalledWith('abc123');
    dispose();
  });

  it('Stop on a group stops only that group after confirming', async () => {
    const { view, stopProcess, run, dispose } = setup();
    await flush();
    const groups = view.provider.getChildren() as ProcessesNode[];
    mockState.answers.push('Stop');
    await run(PROCESSES_COMMANDS.processesStopGroup, groups[1]);
    expect(stopProcess.mock.calls.map((c) => (c as unknown[])[0])).toEqual([92125]);
    dispose();
  });

  it('opens the port in the browser', async () => {
    const { run, dispose } = setup();
    await flush();
    await run(PROCESSES_COMMANDS.processesOpenPort, rowNode(proc));
    expect(mockState.opened).toEqual(['http://localhost:4200']);
    dispose();
  });

  it('polls only while the view is visible', async () => {
    vi.useFakeTimers();
    const { probe, view, dispose } = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probe).toHaveBeenCalledTimes(3);
    view.setVisible(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probe).toHaveBeenCalledTimes(3);
    view.setVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(4);
    dispose();
  });

  it('does not probe while hidden at start', async () => {
    const { probe, view, dispose } = setup({ visible: false });
    await flush();
    expect(probe).not.toHaveBeenCalled();
    expect(view.message).toBe('Looking for running processes...');
    dispose();
  });

  it('never runs two probes at once', async () => {
    const { probe, handle, dispose } = setup();
    let release!: () => void;
    probe.mockImplementationOnce(
      () =>
        new Promise<ProcessesSnapshot>((r) => {
          release = () => r(snapshot());
        }),
    );
    await flush();
    probe.mockClear();
    const first = handle.refresh();
    const second = handle.refresh();
    const third = handle.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second, third]);
    expect(probe).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('says when listing is not supported', async () => {
    const { probe, view, handle, dispose } = setup();
    probe.mockResolvedValue({
      groups: [],
      dockerUnavailable: null,
      error: null,
      unsupported: true,
    });
    await flush();
    await handle.refresh();
    expect(view.message).toBe('Listing processes is not available on Windows yet.');
    dispose();
  });
});
