import { describe, expect, it } from 'vitest';
import {
  canEdit,
  diffPathFor,
  diffRenderFor,
  diffStamp,
  editorText,
  restoreLineEndings,
  saveOutcome,
} from './webDiffModel';
import type { ChangeSelection, ChangesSummary } from './changesTreeModel';

const change: ChangeSelection = { kind: 'change', path: 'src/a.ts', status: 'modified' };
const rename: ChangeSelection = {
  kind: 'change',
  path: 'src/b.ts',
  oldPath: 'src/a.ts',
  status: 'renamed',
};
const commit: ChangeSelection = {
  kind: 'commit',
  sha: 'c'.repeat(40),
  parentSha: 'd'.repeat(40),
  path: 'src/a.ts',
  status: 'modified',
};
const body = (over: Record<string, unknown> = {}) => ({
  path: 'src/a.ts',
  binary: false,
  tooLarge: false,
  unifiedDiff: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
  ...over,
});

describe('diff rendering model', () => {
  it('renders a text diff with the rename source as the old file', () => {
    expect(diffRenderFor(rename, body())).toEqual({
      kind: 'diff',
      data: {
        oldFile: { fileName: 'src/a.ts', fileLang: 'typescript' },
        newFile: { fileName: 'src/b.ts', fileLang: 'typescript' },
        hunks: [body().unifiedDiff],
      },
    });
  });

  it('passes each side its language, so a rename across languages colors both', () => {
    const moved: ChangeSelection = { ...rename, path: 'lib/run.py', oldPath: 'bin/run' };
    const render = diffRenderFor(moved, body());
    expect(render.kind === 'diff' && render.data.oldFile.fileLang).toBe('plaintext');
    expect(render.kind === 'diff' && render.data.newFile.fileLang).toBe('python');
  });

  it('shows placeholders for binary, oversized and empty diffs instead of rendering', () => {
    expect(diffRenderFor(change, body({ binary: true, unifiedDiff: '' })).kind).toBe('binary');
    expect(diffRenderFor(change, body({ tooLarge: true, unifiedDiff: '' })).kind).toBe('tooLarge');
    expect(diffRenderFor(change, body({ unifiedDiff: '  \n' })).kind).toBe('empty');
  });

  it('reads a change diff from the session and a commit diff from the commit', () => {
    expect(diffPathFor('s 1', change)).toBe('/sessions/s%201/changes/diff?file=src%2Fa.ts');
    expect(diffPathFor('s1', commit)).toBe(
      `/sessions/s1/changes/commits/${'c'.repeat(40)}/diff?file=src%2Fa.ts`,
    );
  });

  it("re-reads a change's diff on every change-list reload, never a commit's", () => {
    const summary = { baseSha: 'b' } as ChangesSummary;
    // Same head and counts, but the list reloaded: an edit that kept the counts.
    expect(diffStamp(change, summary, 1)).not.toBe(diffStamp(change, summary, 2));
    expect(diffStamp(change, summary, 1)).toBe(diffStamp(change, summary, 1));
    expect(diffStamp(commit, summary, 1)).toBe(diffStamp(commit, summary, 2));
  });

  it('edits only working copies that still exist', () => {
    expect(canEdit(change)).toBe(true);
    expect(canEdit({ ...change, status: 'deleted' })).toBe(false);
    expect(canEdit(commit)).toBe(false);
    expect(canEdit(null)).toBe(false);
  });
});

describe('saving', () => {
  it('reads a saved answer, a stale refusal and other failures', () => {
    expect(saveOutcome(200, { version: 'sha256:2' })).toEqual({
      kind: 'saved',
      version: 'sha256:2',
    });
    expect(
      saveOutcome(409, {
        error: 'stale_version',
        message: 'The file changed since you opened it.',
        currentVersion: 'sha256:3',
      }),
    ).toEqual({
      kind: 'stale',
      message: 'The file changed since you opened it.',
      currentVersion: 'sha256:3',
    });
    expect(saveOutcome(503, { error: 'machine_offline', message: 'offline' })).toEqual({
      kind: 'error',
      message: 'offline',
    });
  });

  it("keeps a file's CRLF line endings through the textarea", () => {
    const original = 'a\r\nb\r\n';
    expect(editorText(original)).toBe('a\nb\n');
    expect(restoreLineEndings('a\nb\nc\n', original)).toBe('a\r\nb\r\nc\r\n');
    expect(restoreLineEndings('a\nb\n', 'a\nb\n')).toBe('a\nb\n');
  });
});
