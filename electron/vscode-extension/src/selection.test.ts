import { buildSelection, worktreeRelative } from './selection.js';

const BASE = {
  folder: '/work/s1',
  filePath: '/work/s1/src/a.ts',
  languageId: 'typescript',
  text: 'x',
  start: { line: 0, character: 0 },
  end: { line: 0, character: 1 },
};

describe('worktreeRelative', () => {
  it('gives a posix path inside the worktree', () => {
    expect(worktreeRelative('/work/s1', '/work/s1/src/deep/a.ts')).toBe('src/deep/a.ts');
  });

  it('keeps children whose names start with two dots', () => {
    expect(worktreeRelative('/work/s1', '/work/s1/..config/a.json')).toBe('..config/a.json');
  });

  it('is null for the worktree itself and anything outside it', () => {
    expect(worktreeRelative('/work/s1', '/work/s1')).toBeNull();
    expect(worktreeRelative('/work/s1', '/work/s10/a.ts')).toBeNull();
    expect(worktreeRelative('/work/s1', '/etc/passwd')).toBeNull();
  });
});

describe('buildSelection', () => {
  it('uses 1-based inclusive lines', () => {
    const r = buildSelection({
      ...BASE,
      start: { line: 4, character: 2 },
      end: { line: 6, character: 3 },
    });
    expect(r).toMatchObject({ ok: true, value: { path: 'src/a.ts', startLine: 5, endLine: 7 } });
  });

  it('drops a trailing line the selection only touches at column 0', () => {
    const r = buildSelection({
      ...BASE,
      start: { line: 4, character: 0 },
      end: { line: 7, character: 0 },
    });
    expect(r).toMatchObject({ ok: true, value: { startLine: 5, endLine: 7 } });
  });

  it('refuses a selection over the 64 KB bridge limit with the size', () => {
    const r = buildSelection({ ...BASE, text: 'a'.repeat(70 * 1024) });
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/too large.*71 KB.*64 KB/) });
  });
});
