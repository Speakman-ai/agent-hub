import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { expect, it } from 'vitest';
import { describeQaFix, isProductFile, qaFilesChangedBetween } from './qa-fix-files.js';

it('tells product code from test data, tests and documentation by name', () => {
  const product = [
    ...['src/board.ts', 'src/proceed.ts', 'app/widget_factory.py', 'src/latest.ts', 'package.json'],
  ];
  const other = [
    ...['scripts/seed.ts', 'db/seeds/users.sql', 'manage/commands/seed_quotes.py'],
    ...['server/preview-fixture/qa-rows.ts', 'tests/factories/user.py', 'data/test-data.json'],
    ...['src/board.test.ts', 'docs/setup.md', 'README.md', '.agent-hub/deploy.yaml'],
  ];
  expect(product.filter((p) => !isProductFile(p))).toEqual([]);
  expect(other.filter(isProductFile)).toEqual([]);
  expect(describeQaFix(['scripts/seed.ts', 'src/a.ts'])).toEqual({
    ...{ changed: 'product', productFiles: 1, otherFiles: 1 },
  });
  expect(describeQaFix(['scripts/seed.ts']).changed).toBe('test_data');
  expect(describeQaFix([]).changed).toBe('none');
});

it('compares what the branch itself changes, so a rebase alone is no change', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-qa-fix-'));
  const run = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      ...{ cwd, encoding: 'utf8' },
    });
  const commit = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), text);
    }
    run('add', '-A');
    run('commit', '-q', '-m', 'x');
    return run('rev-parse', 'HEAD').trim();
  };
  const git = async (args: string[]) => run(...args);

  run('init', '-q', '-b', 'main');
  const base = commit({ 'src/other.ts': '1' });
  run('switch', '-q', '-c', 'work');
  const failed = commit({ 'src/a.ts': '1' });
  run('switch', '-q', 'main');
  const newBase = commit({ 'src/other.ts': '2' });
  run('switch', '-q', 'work');
  run('rebase', '-q', 'main');
  const rebased = run('rev-parse', 'HEAD').trim();
  const fixed = commit({ 'src/a.ts': '2', 'seed/b.sql': '1' });

  const before = { baseSha: base, headSha: failed };
  const now = (headSha: string) => ({ baseSha: newBase, headSha });
  expect(await qaFilesChangedBetween(git, before, now(rebased))).toEqual([]);
  expect((await qaFilesChangedBetween(git, before, now(fixed))).sort()).toEqual([
    ...['seed/b.sql', 'src/a.ts'],
  ]);
});
