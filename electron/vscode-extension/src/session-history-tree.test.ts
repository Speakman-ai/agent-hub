import { describe, expect, it } from 'vitest';
import type { SessionHistory } from '../../code-mode-editor-protocol.js';
import { EMPTY_TREE_SHA } from '../../../shared/utils/sessionChangesModel.js';
import {
  SESSION_MESSAGES,
  changeFileDiff,
  changeRows,
  changesSectionLabel,
  commitDescription,
  commitFileDiff,
  commitFileRows,
  commitRows,
  commitsSectionLabel,
  fileDescription,
  nodeId,
  relativeTime,
  sessionRoots,
  type CommitFileNode,
} from './session-history-tree.js';

const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const PARENT = 'a'.repeat(40);
const NOW = Date.parse('2026-12-12T12:00:00Z');

type Branch = Extract<SessionHistory, { kind: 'branch' }>;

function history(over: Partial<Branch> = {}): Branch {
  return {
    kind: 'branch',
    changes: {
      diffBase: 'branch',
      baseBranch: 'main',
      baseSha: BASE,
      headSha: HEAD,
      branch: 'feature',
      files: [
        { path: 'src/b.ts', status: 'modified', additions: 3, deletions: 1 },
        { path: 'README.md', status: 'added', additions: 5, deletions: 0 },
        { path: 'src/a.ts', oldPath: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0 },
        { path: 'lib/gone.ts', status: 'deleted', additions: 0, deletions: 9 },
      ],
      truncated: false,
      scope: 'committed',
    },
    commits: [
      {
        sha: HEAD,
        shortSha: 'ccccccc',
        subject: 'Add b',
        author: 'Dev',
        date: '2026-12-12T09:00:00Z',
      },
    ],
    commitsTruncated: false,
    ...over,
  };
}

describe('sessionRoots', () => {
  it('shows both sections for a worktree session', () => {
    expect(sessionRoots({ kind: 'loaded', history: history() })).toEqual([
      { kind: 'section', section: 'commits' },
      { kind: 'section', section: 'changes' },
    ]);
  });

  it.each([
    [{ kind: 'loaded', history: { kind: 'in-place' } } as const, SESSION_MESSAGES.inPlace],
    [{ kind: 'loaded', history: { kind: 'not-git' } } as const, SESSION_MESSAGES.notGit],
    [{ kind: 'loaded', history: { kind: 'no-worktree' } } as const, SESSION_MESSAGES.noWorktree],
    [{ kind: 'disconnected' } as const, SESSION_MESSAGES.disconnected],
    [{ kind: 'error', message: 'The computer is offline.' } as const, 'The computer is offline.'],
  ])('says why there is no history: %o', (state, text) => {
    expect(sessionRoots(state)).toEqual([{ kind: 'message', text, scope: 'root' }]);
  });
});

describe('section labels', () => {
  it('names the target branch and totals the committed changes', () => {
    expect(changesSectionLabel(history())).toMatchObject({
      label: 'Changes vs main',
      description: '4 files  +8 -10',
    });
    expect(changesSectionLabel(history()).tooltip).toContain('Uncommitted edits are not included');
  });

  it('falls back to the merge-base when the target is unknown', () => {
    const h = history();
    h.changes = { ...h.changes, baseBranch: null };
    expect(changesSectionLabel(h).label).toBe('Changes vs bbbbbbb');
  });

  it('marks a truncated commit list', () => {
    expect(commitsSectionLabel(history({ commitsTruncated: true }))).toEqual({
      label: 'Commits',
      description: '1+',
    });
    expect(commitRows(history({ commitsTruncated: true })).at(-1)).toMatchObject({
      kind: 'message',
      text: 'Showing the newest 1 commits.',
    });
  });
});

describe('rows', () => {
  it('lists root files first, then folders by path, files by name in each', () => {
    const rows = changeRows(history());
    expect(rows.map(nodeId)).toEqual(['change:README.md', 'folder:lib', 'folder:src']);
    const src = rows[2];
    if (src.kind !== 'folder') throw new Error('expected a folder');
    expect(src.folder.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('says when nothing is committed yet', () => {
    const h = history({ commits: [] });
    h.changes = { ...h.changes, files: [] };
    expect(commitRows(h)).toEqual([
      { kind: 'message', text: 'No commits since main yet.', scope: 'commits' },
    ]);
    expect(changeRows(h)).toEqual([
      { kind: 'message', text: 'No committed changes vs main yet.', scope: 'changes' },
    ]);
  });

  it("keeps a commit's file and message ids apart from other commits", () => {
    const a = commitFileRows(HEAD, PARENT, [], false);
    const b = commitFileRows(PARENT, null, [], false);
    expect(nodeId(a[0])).not.toBe(nodeId(b[0]));
  });

  it('describes a commit with its short sha and age', () => {
    expect(commitDescription(history().commits[0], NOW)).toBe('ccccccc  3h ago');
    expect(fileDescription(history().changes.files[2], { showFolder: true })).toBe(
      'src  from old.ts  +0 -0',
    );
  });
});

describe('relativeTime', () => {
  it.each([
    ['2026-12-12T11:59:30Z', 'just now'],
    ['2026-12-12T11:15:00Z', '45m ago'],
    ['2026-12-10T12:00:00Z', '2d ago'],
    ['2026-09-01T12:00:00Z', '3mo ago'],
    ['2024-12-01T12:00:00Z', '2y ago'],
    ['not a date', 'not a date'],
  ])('%s is %s', (iso, text) => {
    expect(relativeTime(iso, NOW)).toBe(text);
  });
});

describe('the diff a click opens', () => {
  const node = (parentSha: string | null): CommitFileNode => ({
    kind: 'commitFile',
    sha: HEAD,
    parentSha,
    file: {
      path: 'src/a.ts',
      oldPath: 'src/old.ts',
      status: 'renamed',
      additions: 0,
      deletions: 0,
    },
  });

  it("a commit's file: the commit's parent against the commit", () => {
    expect(commitFileDiff('/w', node(PARENT))).toEqual({
      root: '/w',
      path: 'src/a.ts',
      oldPath: 'src/old.ts',
      base: PARENT,
      head: HEAD,
    });
  });

  it('a root commit diffs against the empty tree', () => {
    expect(commitFileDiff('/w', node(null)).base).toBe(EMPTY_TREE_SHA);
  });

  it('a committed change: the merge-base against the latest commit, never the disk', () => {
    const h = history();
    expect(changeFileDiff('/w', h.changes, h.changes.files[0])).toEqual({
      root: '/w',
      path: 'src/b.ts',
      base: BASE,
      head: HEAD,
    });
    expect(changeFileDiff('/w', { ...h.changes, baseSha: null }, h.changes.files[0])?.base).toBe(
      EMPTY_TREE_SHA,
    );
    expect(changeFileDiff('/w', { ...h.changes, headSha: null }, h.changes.files[0])).toBeNull();
  });
});
