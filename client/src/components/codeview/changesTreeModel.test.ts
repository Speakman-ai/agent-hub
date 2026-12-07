import {
  boardUpdateMovesChangesBase,
  changeCounts,
  changesBaseLabel,
  createLoadGate,
  diffRequestFor,
  EMPTY_TREE_SHA,
  groupChangesByFolder,
  reconcileSelection,
  selectionKey,
  STATUS_LETTER,
  type ChangeFile,
  type ChangesSummary,
} from './changesTreeModel';

const file = (path: string, status: ChangeFile['status'], additions = 1, deletions = 0) => ({
  path,
  status,
  additions,
  deletions,
});
const BASE = 'a'.repeat(40);
const summary = (over: Partial<ChangesSummary> = {}): ChangesSummary => ({
  diffBase: 'branch',
  baseBranch: 'main',
  baseSha: BASE,
  headSha: 'f'.repeat(40),
  branch: 'agent-hub/dev/session-1',
  files: [],
  truncated: false,
  ...over,
});

describe('groupChangesByFolder', () => {
  it('groups by folder, root first, files by name, with per-folder counts', () => {
    const groups = groupChangesByFolder([
      file('src/z.ts', 'modified', 3, 2),
      file('README.md', 'modified'),
      file('src/a.ts', 'added', 10),
      file('docs/old.md', 'deleted', 0, 4),
      file('src/b.ts', 'deleted', 0, 1),
    ]);
    expect(groups.map((g) => g.path)).toEqual(['', 'docs', 'src']);
    expect(groups[2].files.map((f) => f.name)).toEqual(['a.ts', 'b.ts', 'z.ts']);
    expect(groups[2].counts).toEqual({
      total: 3,
      added: 1,
      modified: 1,
      deleted: 1,
      additions: 13,
      deletions: 3,
    });
    expect(groups[1].counts).toMatchObject({ total: 1, deleted: 1 });
  });

  it('keeps nested folders as their own group', () => {
    const groups = groupChangesByFolder([file('a/b/c.ts', 'added'), file('a/d.ts', 'added')]);
    expect(groups.map((g) => [g.path, g.files.length])).toEqual([
      ['a', 1],
      ['a/b', 1],
    ]);
  });

  it('is empty for no changes', () => {
    expect(groupChangesByFolder([])).toEqual([]);
    expect(changeCounts([])).toMatchObject({ total: 0, added: 0, modified: 0, deleted: 0 });
  });
});

describe('status markers and counts', () => {
  it('maps every status to one letter', () => {
    expect(STATUS_LETTER).toEqual({
      added: 'A',
      modified: 'M',
      deleted: 'D',
      renamed: 'R',
      copied: 'C',
      'type-changed': 'T',
    });
  });

  it('counts renames and type changes as modified and copies as added', () => {
    expect(
      changeCounts([
        file('a', 'renamed'),
        file('b', 'type-changed'),
        file('c', 'copied'),
        file('d', 'deleted'),
      ]),
    ).toMatchObject({ total: 4, added: 1, modified: 2, deleted: 1 });
  });
});

describe('changesBaseLabel', () => {
  it('shows the base branch, the short base SHA without one, or HEAD for a folder in place', () => {
    expect(changesBaseLabel(null)).toBeNull();
    expect(changesBaseLabel(summary({ baseBranch: 'release/2.0' }))).toBe('release/2.0');
    expect(changesBaseLabel(summary({ baseBranch: null }))).toBe('aaaaaaa');
    expect(changesBaseLabel(summary({ diffBase: 'working-tree', baseBranch: null }))).toBe('HEAD');
  });
});

describe('diffRequestFor', () => {
  it('diffs a change from the base against the disk', () => {
    expect(
      diffRequestFor(
        { kind: 'change', path: 'b.ts', oldPath: 'a.ts', status: 'renamed' },
        summary(),
      ),
    ).toEqual({ op: 'diff', path: 'b.ts', oldPath: 'a.ts', base: BASE });
  });

  it('has no diff before the session has a base', () => {
    expect(
      diffRequestFor({ kind: 'change', path: 'a.ts', status: 'added' }, summary({ baseSha: null })),
    ).toBeNull();
    expect(diffRequestFor({ kind: 'change', path: 'a.ts', status: 'added' }, null)).toBeNull();
  });

  it("diffs a commit's file against its parent, a root commit against the empty tree", () => {
    const sha = 'c'.repeat(40);
    expect(
      diffRequestFor(
        { kind: 'commit', sha, parentSha: 'd'.repeat(40), path: 'a.ts', status: 'modified' },
        null,
      ),
    ).toEqual({ op: 'diff', path: 'a.ts', base: 'd'.repeat(40), head: sha });
    expect(
      diffRequestFor({ kind: 'commit', sha, parentSha: null, path: 'a.ts', status: 'added' }, null),
    ).toMatchObject({ base: EMPTY_TREE_SHA, head: sha });
  });
});

describe('reconcileSelection', () => {
  const change = { kind: 'change' as const, path: 'a.ts', status: 'modified' as const };

  it('keeps a change that is still there and drops one that is gone', () => {
    const prev = summary({ files: [file('a.ts', 'modified')] });
    expect(reconcileSelection(change, prev, prev)).toBe(change);
    expect(reconcileSelection(change, prev, summary({ files: [] }))).toBeNull();
  });

  it('drops any selection when the base changes', () => {
    const prev = summary({ files: [file('a.ts', 'modified')] });
    const moved = summary({ baseSha: 'e'.repeat(40), files: [file('a.ts', 'modified')] });
    expect(reconcileSelection(change, prev, moved)).toBeNull();
    const commit = {
      kind: 'commit' as const,
      sha: 'c'.repeat(40),
      parentSha: null,
      path: 'a.ts',
      status: 'added' as const,
    };
    expect(reconcileSelection(commit, prev, prev)).toBe(commit);
    expect(reconcileSelection(commit, prev, moved)).toBeNull();
  });

  it('gives commit and change selections distinct keys', () => {
    expect(selectionKey(change)).not.toBe(
      selectionKey({ kind: 'commit', sha: 'c', parentSha: null, path: 'a.ts', status: 'added' }),
    );
    expect(selectionKey(null)).toBe('');
  });
});

describe('createLoadGate', () => {
  it('lets only the newest load of the current scope apply', () => {
    const gate = createLoadGate();
    const first = gate.begin('["s1",null]');
    const second = gate.begin('["s1",null]');
    expect(first.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(true);
    const otherSession = gate.begin('["s2",null]');
    expect(second.isCurrent()).toBe(false);
    expect(otherSession.isCurrent()).toBe(true);
    gate.cancel();
    expect(otherSession.isCurrent()).toBe(false);
  });
});

describe('boardUpdateMovesChangesBase', () => {
  it("reloads for a board update in the Code view session's project only", () => {
    const session = { projectId: 'p1' };
    expect(boardUpdateMovesChangesBase({ projectId: 'p1' }, session)).toBe(true);
    expect(boardUpdateMovesChangesBase({ projectId: 'p2' }, session)).toBe(false);
    expect(boardUpdateMovesChangesBase({}, session)).toBe(false);
    expect(boardUpdateMovesChangesBase({ projectId: 'p1' }, null)).toBe(false);
  });
});
