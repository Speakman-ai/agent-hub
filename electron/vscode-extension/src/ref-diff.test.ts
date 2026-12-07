import type * as vscode from 'vscode';
import { mockState, resetVscodeMock, Uri, window } from '../test/vscode-mock.js';
import { openRefDiff, readRefUri, refUri, REF_SCHEME, type GitRun } from './ref-diff.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const asUri = (u: unknown) => u as vscode.Uri;

/** A git that has `files` (path -> text) at every commit and fails as told. */
function fakeGit(files: Record<string, string>, fail?: { op: string; error: string }): GitRun {
  return vi.fn(async (_root: string, args: string[]) => {
    if (fail && args[0] === fail.op) return { ok: false as const, error: fail.error };
    if (args[0] === 'ls-tree') {
      const rel = args.at(-1)!.replace(/^\.\//, '');
      return { ok: true as const, stdout: rel in files ? `100644 blob x\t${rel}\n` : '' };
    }
    const rel = args[1].split(':./')[1];
    return { ok: true as const, stdout: files[rel] ?? '' };
  });
}

beforeEach(() => resetVscodeMock());

describe('openRefDiff', () => {
  it('diffs the base commit against the checked disk path main sent', async () => {
    await openRefDiff(
      {
        type: 'openDiff',
        id: '1',
        root: '/wt',
        path: 'src/a.ts',
        base: BASE,
        disk: '/real/wt/src/a.ts',
      },
      fakeGit({ 'src/a.ts': 'old' }),
    );
    const [call] = mockState.executed.filter((c) => c.id === 'vscode.diff');
    const [left, right, title] = call.args as [Uri, Uri, string];
    expect(left.scheme).toBe(REF_SCHEME);
    expect(left.path).toBe('/src/a.ts');
    expect(JSON.parse(left.query)).toEqual({ root: '/wt', ref: BASE });
    expect(right.scheme).toBe('file');
    expect(right.fsPath).toBe('/real/wt/src/a.ts');
    expect(title).toBe('a.ts (aaaaaaa ↔ working tree)');
  });

  it('shows an empty right side when main sent no disk path (a deleted file)', async () => {
    await openRefDiff(
      { type: 'openDiff', id: '1', root: '/wt', path: 'gone.ts', base: BASE },
      fakeGit({ 'gone.ts': 'x' }),
    );
    const right = mockState.executed.find((c) => c.id === 'vscode.diff')!.args[1] as Uri;
    expect(JSON.parse(right.query)).toEqual({ root: '/wt', ref: null });
  });

  it('diffs two commits, reading a rename from its old path', async () => {
    await openRefDiff(
      {
        type: 'openDiff',
        id: '1',
        root: '/wt',
        path: 'b.ts',
        oldPath: 'a.ts',
        base: BASE,
        head: HEAD,
      },
      fakeGit({ 'a.ts': '1', 'b.ts': '2' }),
    );
    const [left, right] = mockState.executed.find((c) => c.id === 'vscode.diff')!.args as Uri[];
    expect(left.path).toBe('/a.ts');
    expect(JSON.parse(right.query)).toEqual({ root: '/wt', ref: HEAD });
  });

  it('reports a git failure instead of showing a false addition', async () => {
    await openRefDiff(
      { type: 'openDiff', id: '1', root: '/wt', path: 'big.bin', base: BASE, disk: '/wt/big.bin' },
      fakeGit({ 'big.bin': 'x' }, { op: 'show', error: 'maxBuffer length exceeded' }),
    );
    expect(mockState.executed.some((c) => c.id === 'vscode.diff')).toBe(false);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('maxBuffer length exceeded'),
    );
  });
});

describe('readRefUri', () => {
  it('reads the file at the commit relative to the worktree folder', async () => {
    const run = fakeGit({ 'src/a.ts': 'content' });
    expect(await readRefUri(asUri(refUri('/wt', 'src/a.ts', BASE)), run)).toBe('content');
    expect(run).toHaveBeenCalledWith('/wt', ['ls-tree', BASE, '--', './src/a.ts']);
    expect(run).toHaveBeenCalledWith('/wt', ['show', `${BASE}:./src/a.ts`]);
  });

  it('is empty only for a path git lists as absent, and for the null side', async () => {
    const run = fakeGit({});
    expect(await readRefUri(asUri(refUri('/wt', 'a', BASE)), run)).toBe('');
    expect(run).toHaveBeenCalledTimes(1);
    expect(await readRefUri(asUri(refUri('/wt', 'a', null)), run)).toBe('');
  });

  it('throws when git cannot list or read the file, or the ref is symbolic', async () => {
    await expect(
      readRefUri(
        asUri(refUri('/wt', 'a', BASE)),
        fakeGit({}, { op: 'ls-tree', error: 'spawn git ENOENT' }),
      ),
    ).rejects.toThrow('spawn git ENOENT');
    await expect(
      readRefUri(
        asUri(refUri('/wt', 'a', BASE)),
        fakeGit({ a: 'x' }, { op: 'show', error: 'timeout' }),
      ),
    ).rejects.toThrow('timeout');
    const symbolic = Uri.from({
      scheme: REF_SCHEME,
      path: '/a',
      query: JSON.stringify({ root: '/wt', ref: 'HEAD' }),
    });
    await expect(readRefUri(asUri(symbolic), fakeGit({ a: 'x' }))).rejects.toThrow();
  });
});
