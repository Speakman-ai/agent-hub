import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nothingToTestByRule, QA_DIFF_BYTE_LIMIT, readQaChange } from './qa-plan-change.js';

let repo: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
function commit(files: Record<string, string>): string {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), body);
  }
  git('add', '-A');
  git('commit', '-qm', 'c');
  return git('rev-parse', 'HEAD');
}
const read = (baseSha: string, headSha: string) =>
  readQaChange({ sourcePath: repo, baseSha, headSha });

const MAP = `version: 1
features:
  - id: board
    name: Board
    route: /board
    steps: [Open the board]
    proof: [Cards show]
    paths: [src/board/**]
  - id: chat
    name: Chat
    steps: [Open chat]
    proof: [Messages show]
    paths: [src/chat/**]
`;

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'ah-qa-change-'));
  git('init', '-q', '-b', 'main');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('readQaChange', () => {
  it('reads only what the branch changed, with matching features at the head commit', async () => {
    commit({ 'src/chat/a.ts': 'a', 'old name.ts': 'moved\n' });
    git('switch', '-qc', 'work');
    git('mv', 'old name.ts', 'new name.ts');
    const head = commit({ 'src/board/x.ts': 'x', '.agent-hub/features.yaml': MAP });
    git('switch', '-q', 'main');
    const base = commit({ 'src/chat/a.ts': 'changed on main' });

    const change = await read(base, head);
    expect(change.files).toEqual([
      { status: 'A', path: '.agent-hub/features.yaml' },
      { status: 'A', path: 'new name.ts' },
      { status: 'D', path: 'old name.ts' },
      { status: 'A', path: 'src/board/x.ts' },
    ]);
    expect(change.features.map((f) => f.id)).toEqual(['board']);
    expect(change.diff).toContain('src/board/x.ts');
    expect(change.diff).not.toContain('changed on main');
    expect(change.diffCut).toBeNull();
  });

  it('says what was cut from a large diff', async () => {
    const base = commit({ 'a.ts': 'a' });
    const big = 'line\n'.repeat(QA_DIFF_BYTE_LIMIT / 6);
    const head = commit({ 'b.ts': big, 'c.ts': big, 'd.ts': big });
    const change = await read(base, head);
    expect(change.files).toHaveLength(3);
    expect(Buffer.byteLength(change.diff)).toBeLessThanOrEqual(QA_DIFF_BYTE_LIMIT);
    expect(change.diffCut).toMatch(/patches of 2 changed file\(s\) are not shown/);
  });

  it('keeps its fingerprint across a rebase and changes it with the diff', async () => {
    const base = commit({ 'a.ts': 'a' });
    git('switch', '-qc', 'work');
    const head = commit({ 'b.ts': 'b' });
    git('switch', '-q', 'main');
    const newBase = commit({ 'z.ts': 'z' });
    git('switch', '-q', 'work');
    git('rebase', '-q', 'main');
    const rebased = git('rev-parse', 'HEAD');
    const next = commit({ 'b.ts': 'b2' });

    const first = await read(base, head);
    expect(rebased).not.toBe(head);
    expect((await read(newBase, rebased)).fingerprint).toBe(first.fingerprint);
    expect((await read(newBase, next)).fingerprint).not.toBe(first.fingerprint);
  });

  it('rejects when a commit does not exist', async () => {
    const base = commit({ 'a.ts': 'a' });
    await expect(read(base, 'f'.repeat(40))).rejects.toThrow();
  });
});

describe('nothingToTestByRule', () => {
  const rule = (paths: string[], features: unknown[] = []) =>
    nothingToTestByRule({
      files: paths.map((p) => ({ path: p, status: 'M' })),
      features: features as never,
    });

  it('skips docs-only and test-only changes with the reason', () => {
    expect(rule([])).toMatch(/no changes/);
    expect(rule(['README.md', 'docs/api/setup.md'])).toBe('Only documentation changed.');
    expect(rule(['src/a.test.ts', 'pkg/x_test.go'], ['feature'])).toBe(
      'Only automated tests changed.',
    );
    expect(rule(['README.md', 'src/a.spec.tsx'])).toMatch(/documentation and automated tests/);
  });

  it('leaves everything else to the agent', () => {
    expect(rule(['README.md', 'src/a.ts'])).toBeNull();
    expect(rule(['content/blog/post.md'])).toBeNull();
    expect(rule(['package.json'])).toBeNull();
    expect(rule(['src/latest.ts'])).toBeNull();
    expect(rule(['docs/guide.md'], ['help pages'])).toBeNull();
  });
});
