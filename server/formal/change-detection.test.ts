import { describe, expect, it } from 'vitest';

import {
  coveredFilesChanged,
  formalScriptsDiffer,
  globToRegExp,
  isForced,
  matchesPattern,
  parseNameOnlyZ,
  parseNameStatusZ,
  resolveDriftBase,
  selectFormalModels,
} from './change-detection.js';

const models = [
  { name: '_smoke' },
  {
    name: 'autonomous-dispatch',
    covers: { files: ['server/autonomous.ts', 'server/kanban-blockers.ts'] },
  },
  { name: 'auto-merge', covers: { files: ['server/finalize/merge/**', 'server/pr-*.ts'] } },
];

const ran = (changedFiles: string[] | null, extra: Record<string, unknown> = {}) =>
  selectFormalModels({ models, changedFiles, ...extra })
    .filter((d) => d.run)
    .map((d) => d.model);

describe('selectFormalModels', () => {
  it('runs a model whose own directory changed, expect-fail configs included', () => {
    expect(ran(['formal/_smoke/Counter.unbounded.expect-fail.cfg'])).toEqual(['_smoke']);
    expect(ran(['formal/autonomous-dispatch/covers.json'])).toEqual(['autonomous-dispatch']);
  });

  it('runs a model when a covered file changed', () => {
    const d = selectFormalModels({
      models,
      changedFiles: ['client/x.tsx', 'server/autonomous.ts'],
    });
    expect(d.find((x) => x.model === 'autonomous-dispatch')).toMatchObject({
      run: true,
      reason: 'covered file changed (server/autonomous.ts)',
    });
    expect(d.filter((x) => x.run)).toHaveLength(1);
  });

  it('matches glob entries in covers.json', () => {
    expect(ran(['server/finalize/merge/deep/queue.ts'])).toEqual(['auto-merge']);
    expect(ran(['server/pr-review.ts'])).toEqual(['auto-merge']);
    expect(ran(['server/pr/review.ts'])).toEqual([]);
  });

  it('runs every model when shared tooling changed', () => {
    const all = models.map((m) => m.name);
    expect(ran(['server/formal/tlc-output.ts'])).toEqual(all);
    expect(ran(['scripts/formal/verify-formal-ci.ts'])).toEqual(all);
    expect(ran([], { formalScriptsChanged: true })).toEqual(all);
  });

  it('skips every model on an unrelated change', () => {
    const d = selectFormalModels({
      models,
      changedFiles: ['client/src/App.tsx', 'server/autonomous.test.ts', 'formal/README.md'],
    });
    expect(d.every((x) => !x.run)).toBe(true);
    expect(d[0].reason).toBe('no model, covered, or tooling file changed');
  });

  it('runs every model when the diff base is unresolved', () => {
    const d = selectFormalModels({ models, changedFiles: null, unresolvedReason: 'no base' });
    expect(d.map((x) => [x.run, x.reason])).toEqual(models.map(() => [true, 'no base']));
  });

  it('runs every model when forced, even with no changes', () => {
    expect(ran([], { force: true })).toEqual(models.map((m) => m.name));
  });

  it('does not treat a model whose name prefixes another as changed', () => {
    expect(ran(['formal/_smoke-extra/X.tla'])).toEqual([]);
  });
});

describe('isForced', () => {
  it('reads FORMAL_VERIFY_ALL and --all', () => {
    expect(isForced({}, [])).toBe(false);
    expect(isForced({ FORMAL_VERIFY_ALL: '1' }, [])).toBe(true);
    expect(isForced({ FORMAL_VERIFY_ALL: 'true' }, [])).toBe(true);
    expect(isForced({ FORMAL_VERIFY_ALL: '0' }, [])).toBe(false);
    expect(isForced({}, ['--all'])).toBe(true);
  });
});

describe('formalScriptsDiffer', () => {
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });
  it('flags a changed formal script only', () => {
    const base = pkg({ 'verify:formal': 'a', lint: 'x' });
    expect(formalScriptsDiffer(base, pkg({ 'verify:formal': 'a', lint: 'y' }))).toBe(false);
    expect(formalScriptsDiffer(base, pkg({ 'verify:formal': 'b', lint: 'x' }))).toBe(true);
    expect(formalScriptsDiffer(base, pkg({ 'verify:formal': 'a', 'formal:fetch': 'f' }))).toBe(
      true,
    );
  });
  it('treats an unreadable side as changed', () => {
    expect(formalScriptsDiffer(null, pkg({}))).toBe(true);
    expect(formalScriptsDiffer('{', pkg({}))).toBe(true);
  });
});

describe('path helpers', () => {
  it('matches exact paths, directories, and globs', () => {
    expect(matchesPattern('server/a.ts', './server/a.ts')).toBe(true);
    expect(matchesPattern('server/a.ts', 'server/a.tsx')).toBe(false);
    expect(matchesPattern('server/finalize/', 'server/finalize/x/y.ts')).toBe(true);
    expect(globToRegExp('server/**/*.ts').test('server/a.ts')).toBe(true);
    expect(globToRegExp('server/*.ts').test('server/x/a.ts')).toBe(false);
  });

  it('lists covered files changed since the last verified commit', () => {
    expect(coveredFilesChanged(models[1].covers, ['server/autonomous.ts', 'client/a.ts'])).toEqual([
      'server/autonomous.ts',
    ]);
    expect(coveredFilesChanged(undefined, ['server/autonomous.ts'])).toEqual([]);
  });

  it('parses NUL-separated git output', () => {
    expect(parseNameOnlyZ('a b.ts\0formal/x\0')).toEqual(['a b.ts', 'formal/x']);
    expect(parseNameOnlyZ('')).toEqual([]);
  });

  // Recorded from `git diff --name-status -z` after `git mv server/autonomous.ts
  // server/dispatch/tick.ts` plus an edit to a.ts. --name-only would list only
  // the destination, and the move would skip the model.
  const renameOutput = 'M\0a.ts\0R100\0server/autonomous.ts\0server/dispatch/tick.ts\0';

  it('keeps both sides of rename and copy records', () => {
    expect(parseNameStatusZ(renameOutput)).toEqual([
      'a.ts',
      'server/autonomous.ts',
      'server/dispatch/tick.ts',
    ]);
    expect(parseNameStatusZ('C75\0x.ts\0y.ts\0D\0z.ts\0')).toEqual(['x.ts', 'y.ts', 'z.ts']);
    expect(parseNameStatusZ('')).toEqual([]);
  });

  it('re-checks a model when a covered file is renamed out of its coverage', () => {
    const changedFiles = parseNameStatusZ(renameOutput);
    expect(ran(changedFiles)).toEqual(['autonomous-dispatch']);
    expect(coveredFilesChanged(models[1].covers, changedFiles)).toEqual(['server/autonomous.ts']);
  });
});

describe('resolveDriftBase', () => {
  const lv = 'e22b06804d9d0743e3bd677b22ea24c18a18172a';
  const squash = '33924a0b710b1879f8d4d6fc363d84ea21e7c2cc';

  it('diffs from lastVerifiedCommit when it is in the branch history', () => {
    expect(
      resolveDriftBase({
        lastVerifiedCommit: lv,
        ancestorSha: lv,
        readableSha: lv,
        coversCommit: null,
      }),
    ).toEqual({ sha: lv });
  });

  it('falls back to the commit that last changed covers.json after a squash merge', () => {
    const base = resolveDriftBase({
      lastVerifiedCommit: lv,
      ancestorSha: null,
      readableSha: null,
      coversCommit: squash,
    });
    expect(base.sha).toBe(squash);
    expect(base.note).toMatch(/not in this branch's history/);
  });

  it('prefers the covers.json commit over a readable sha from another branch', () => {
    expect(
      resolveDriftBase({
        lastVerifiedCommit: lv,
        ancestorSha: null,
        readableSha: lv,
        coversCommit: squash,
      }).sha,
    ).toBe(squash);
  });

  it('uses a readable non-ancestor sha when covers.json history is missing', () => {
    const base = resolveDriftBase({
      lastVerifiedCommit: lv,
      ancestorSha: null,
      readableSha: lv,
      coversCommit: null,
    });
    expect(base.sha).toBe(lv);
    expect(base.note).toMatch(/not an ancestor/);
  });

  it('skips the drift check when nothing can be read', () => {
    const base = resolveDriftBase({
      lastVerifiedCommit: lv,
      ancestorSha: null,
      readableSha: null,
      coversCommit: null,
    });
    expect(base.sha).toBeNull();
    expect(base.note).toMatch(/drift since then not checked/);
  });
});
