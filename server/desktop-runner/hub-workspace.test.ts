import { DesktopRunnerRegistry } from './registry.js';
import { createDesktopWorkspaceHub, type DesktopWorkspaceHubDeps } from './hub-workspace.js';

type Row = ReturnType<DesktopWorkspaceHubDeps['getSession']> & object;

function setup() {
  const registry = new DesktopRunnerRegistry();
  const reg = registry.register(
    {
      userId: 'u1',
      machineId: 'm1',
      machineName: 'Laptop',
      appVersion: '1',
      folders: [{ remoteProjectId: 'p1', folderName: 'app' }],
      capabilities: ['session-worktree'],
    },
    { send: () => true, close: () => {} },
  );
  const rows: Record<string, Row> = {
    s1: {
      id: 's1',
      runner_kind: 'desktop',
      runner_machine_id: 'm1',
      runner_machine_name: 'Laptop',
      runner_branch: null,
      runner_worktree_name: null,
      deleted_at: null,
    },
    other: {
      id: 'other',
      runner_kind: 'desktop',
      runner_machine_id: 'm2',
      runner_machine_name: 'Desktop',
      deleted_at: null,
    },
    cloud: { id: 'cloud', deleted_at: null },
  };
  const setWorkspace = vi.fn((id: string, branch: string | null, folderName: string) => {
    rows[id] = { ...rows[id]!, runner_branch: branch, runner_worktree_name: folderName };
  });
  const postNote = vi.fn();
  const hub = createDesktopWorkspaceHub({
    registry,
    getSession: (id) => rows[id],
    ownerOf: (id) => (id === 'foreign' ? 'u2' : 'u1'),
    setWorkspace,
    postNote,
    logger: { warn: () => {} },
  });
  const report = (over: Record<string, unknown> = {}) =>
    reg.handleFrame({
      type: 'workspace',
      sessionId: 's1',
      branch: 'agent-hub/dev/session-s1',
      folderName: 'session-s1',
      ...over,
    } as never);
  return { rows, setWorkspace, postNote, hub, report };
}

describe('desktop workspace reports on the Hub', () => {
  it('stores the branch and folder name, and only rewrites them when they change', () => {
    const t = setup();
    t.report();
    expect(t.setWorkspace).toHaveBeenCalledWith('s1', 'agent-hub/dev/session-s1', 'session-s1');
    t.report();
    expect(t.setWorkspace).toHaveBeenCalledTimes(1);
    t.report({ branch: 'feature-x' });
    expect(t.setWorkspace).toHaveBeenLastCalledWith('s1', 'feature-x', 'session-s1');
    expect(t.postNote).not.toHaveBeenCalled();
  });

  it('posts the note in the session', () => {
    const t = setup();
    t.report({ note: 'Could not fetch origin.' });
    expect(t.postNote).toHaveBeenCalledWith('s1', 'Could not fetch origin.');
  });

  it("refuses reports for another machine's, a non-desktop or a missing session", () => {
    const t = setup();
    t.report({ sessionId: 'other' });
    t.report({ sessionId: 'cloud' });
    t.report({ sessionId: 'missing' });
    expect(t.setWorkspace).not.toHaveBeenCalled();
  });

  it('stops listening once disposed', () => {
    const t = setup();
    t.hub.dispose();
    t.report();
    expect(t.setWorkspace).not.toHaveBeenCalled();
  });
});
