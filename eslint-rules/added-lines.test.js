import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  checkAddedLines,
  rulesForPath,
  BREADCRUMB_MESSAGE,
  COPY_DASH_MESSAGE,
} from '../scripts/lib/added-lines-rules.mjs';
import { collectViolations, resolveBase, main } from '../scripts/check-added-lines.mjs';
import { parseAddedLines } from '../server/deferral-comments.ts';
import YAML from 'yaml';

const lines = (...n) => new Set(n);
const all = (content) => lines(...content.split('\n').map((_, i) => i + 1));
const brief = (vs) => vs.map((v) => `${v.line} ${v.rule}`);

describe('rulesForPath', () => {
  it.each([
    ['server/chat.ts', ['breadcrumb']],
    ['client/src/App.tsx', ['breadcrumb', 'copy-dash']],
    ['mobile/src/utils/x.ts', ['breadcrumb', 'copy-dash']],
    ['client/src/App.test.tsx', ['breadcrumb']],
    ['client/src/__tests__/x.tsx', ['breadcrumb']],
    ['docs/api/openapi.yaml', []],
    ['client/src/x.generated.ts', []],
    ['server/provisioning/templates/node/files/index.ts', []],
    ['README.md', []],
  ])('%s', (file, rules) => {
    expect(rulesForPath(file)).toEqual(rules);
  });
});

describe('breadcrumb rule', () => {
  const src = [
    '// Fixed in PR #1064 after review.', // 1
    '/* Context: card 3d72338d, then SPEC-4. */', // 2
    '// support ticket 94a1653c showed this', // 3
    "const color = '#123456'; // hex colour, not a ticket", // 4
    "const url = 'see PR #9'; // strings are not comments", // 5
    '// Upstream bug: npm/cli#4828 drops optional deps.', // 6
    '/**', // 7
    ' * Matches `Fixes #123` in a PR body.', // 8
    ' */', // 9
  ].join('\n');

  it('flags ticket, PR and spec references in comments only', () => {
    expect(brief(checkAddedLines('server/x.ts', src, all(src)))).toEqual([
      '1 breadcrumb',
      '2 breadcrumb',
      '2 breadcrumb',
      '3 breadcrumb',
    ]);
  });

  it('ignores lines the change did not add', () => {
    expect(brief(checkAddedLines('server/x.ts', src, lines(3, 4)))).toEqual(['3 breadcrumb']);
  });

  it('names the match and says what to do', () => {
    const [v] = checkAddedLines('server/x.ts', src, lines(1));
    expect(v.message).toBe(BREADCRUMB_MESSAGE.replace('{{match}}', 'PR #1064'));
    expect(v.message).toMatch(/commit message/);
  });
});

describe('copy-dash rule, standalone glyphs', () => {
  const lines = [
    "export const a = '1–3';", // 1: numeric range, flagged
    'export const b = `${min}–${max}`;', // 2: range between values, flagged
    "export const c = '—';", // 3: placeholder glyph
    'export const d = `– `;', // 4: list glyph
    "export const e = '2024 — 2025';", // 5: flagged
    'export const f = <i>{n} – {m}</i>;', // 6: JSX text between values, flagged
  ];
  const src = lines.join('\n');

  it('exempts only literals made of dashes and whitespace', () => {
    expect(brief(checkAddedLines('client/src/R.tsx', src, all(src)))).toEqual([
      '1 copy-dash',
      '2 copy-dash',
      '5 copy-dash',
      '6 copy-dash',
    ]);
  });
});

describe('copy-dash rule', () => {
  const src = [
    'export function A({ empty }: { empty: boolean }) {', // 1
    '  // A dash in a comment is not copy — fine.', // 2
    "  const title = 'Watch live — or not';", // 3
    '  const range = `1–3 runs`;', // 4
    "  const blank = empty ? '—' : '– ';", // 5
    '  return (', // 6
    '    <div title="Agent — browser">', // 7
    '      Nothing ships — commit locally.', // 8
    '      <span>—</span>', // 9
    '    </div>', // 10
    '  );', // 11
    '}', // 12
  ].join('\n');

  it('flags dashes in strings and JSX text, not comments or lone glyphs', () => {
    expect(brief(checkAddedLines('client/src/A.tsx', src, all(src)))).toEqual([
      '3 copy-dash',
      '4 copy-dash',
      '7 copy-dash',
      '8 copy-dash',
    ]);
  });

  it('leaves test files and server code alone', () => {
    expect(checkAddedLines('client/src/A.test.tsx', src, all(src))).toEqual([]);
    expect(checkAddedLines('server/A.tsx', src, all(src))).toEqual([]);
  });

  it('says what to write instead', () => {
    const [v] = checkAddedLines('client/src/A.tsx', src, lines(3));
    expect(v.message).toBe(COPY_DASH_MESSAGE.replace('{{match}}', '—'));
  });

  it('skips a file that does not parse rather than failing on it', () => {
    expect(checkAddedLines('client/src/A.tsx', "const x = 'a — b", lines(1))).toEqual([]);
  });
});

// The shared diff reader the check uses; these pin the cases it must get right.
describe('parseAddedLines', () => {
  it('reads hunk lines that look like file headers as content', () => {
    // `++ counter;` added shows up as `+++ counter;`, and `-- n;` removed as
    // `--- n;`. Both sit inside a hunk, so neither switches the file.
    const diff = [
      'diff --git a/server/x.ts b/server/x.ts',
      '--- a/server/x.ts',
      '+++ b/server/x.ts',
      '@@ -3,2 +3,3 @@',
      '--- n;',
      '-old();',
      '+++ counter; // PR #123',
      '+// card deadbeef',
      '+done();',
      'diff --git a/server/y.ts b/server/y.ts',
      '--- a/server/y.ts',
      '+++ b/server/y.ts',
      '@@ -0,0 +1 @@',
      '++ again;',
    ].join('\n');
    const files = parseAddedLines(diff);
    expect([...files.keys()]).toEqual(['server/x.ts', 'server/y.ts']);
    expect([...files.get('server/x.ts')]).toEqual([3, 4, 5]);
    expect([...files.get('server/y.ts')]).toEqual([1]);
  });

  it('flags violations on and after an added increment line', () => {
    const content = ['let counter = 0;', '++ counter; // PR #123', '// card deadbeef'].join('\n');
    const diff = [
      'diff --git a/server/x.ts b/server/x.ts',
      '--- a/server/x.ts',
      '+++ b/server/x.ts',
      '@@ -1,0 +2,2 @@',
      '+++ counter; // PR #123',
      '+// card deadbeef',
    ].join('\n');
    const added = parseAddedLines(diff).get('server/x.ts');
    expect(brief(checkAddedLines('server/x.ts', content, added))).toEqual([
      '2 breadcrumb',
      '3 breadcrumb',
    ]);
  });

  it('decodes quoted paths and drops a trailing tab', () => {
    const diff = [
      '+++ "b/client/src/caf\\303\\251 x.ts"',
      '@@ -0,0 +1 @@',
      '+a',
      '+++ b/client/src/tab.ts\t',
      '@@ -0,0 +1 @@',
      '+b',
    ].join('\n');
    expect([...parseAddedLines(diff).keys()]).toEqual([
      'client/src/café x.ts',
      'client/src/tab.ts',
    ]);
  });

  it('maps added line numbers per file', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,0 +2,2 @@',
      '+one',
      '+two',
      '@@ -9 +11 @@',
      '-old',
      '+new',
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n');
    const files = parseAddedLines(diff);
    expect([...files.keys()]).toEqual(['a.ts']);
    expect([...files.get('a.ts')]).toEqual([2, 3, 11]);
  });
});

// Base contract shared with the deferral-comment check (resolveDiffBase in
// server/deferral-comments.ts). main() runs in-process with an explicit env so
// the runner's own FINALIZE_* variables never leak in.
describe('check-added-lines against a git repo', () => {
  let cwd;
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const run = (dir, env = {}, argv = []) => {
    const out = [];
    const err = [];
    const log = { log: (m) => out.push(m), error: (m) => err.push(m) };
    const code = main(argv, dir, log, env);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  let baseSha;

  beforeAll(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'added-lines-'));
    mkdirSync(path.join(cwd, 'client/src'), { recursive: true });
    git(cwd, 'init', '-q', '-b', 'main');
    git(cwd, 'config', 'user.email', 't@example.com');
    git(cwd, 'config', 'user.name', 'T');
    git(cwd, 'config', 'core.hooksPath', '/dev/null');
    // Old violations on the base must not count.
    writeFileSync(
      path.join(cwd, 'client/src/A.tsx'),
      "export const a = 'old — copy'; // see PR #1\n",
    );
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'base');
    baseSha = git(cwd, 'rev-parse', 'HEAD').trim();
    git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    // One branch only: the session git guard refuses branch creation.
    writeFileSync(
      path.join(cwd, 'client/src/A.tsx'),
      "export const a = 'old — copy'; // see PR #1\nexport const b = 'new — copy';\n",
    );
    git(cwd, 'commit', '-qam', 'work');
    // Uncommitted and unstaged new files count too.
    writeFileSync(path.join(cwd, 'client/src/B.ts'), '// card deadbeef\nexport const c = 1;\n');
    git(cwd, 'add', 'client/src/B.ts');
    writeFileSync(path.join(cwd, 'client/src/C.tsx'), "export const d = 'untracked — copy';\n");
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  it('checks only lines added since the merge-base with origin/main', () => {
    const base = resolveBase(cwd, undefined, {});
    expect(base).toMatchObject({ kind: 'base', from: 'origin/main', sha: baseSha });
    expect(collectViolations(cwd, base.sha).map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([
      'client/src/A.tsx:2 copy-dash',
      'client/src/B.ts:1 breadcrumb',
      'client/src/C.tsx:1 copy-dash',
    ]);
  });

  it('exits 1 and lists violations with a fix message', () => {
    const r = run(cwd);
    expect(r.code).toBe(1);
    expect(r.err).toContain('client/src/A.tsx:2  [copy-dash]');
    expect(r.err).not.toContain('A.tsx:1');
  });

  it('fails on a --base or FINALIZE_BASE_SHA that does not resolve, never falling back', () => {
    // origin/main resolves here, so a fallback would have found violations (exit 1).
    expect(run(cwd, {}, ['--base', 'origin/nope']).code).toBe(2);
    expect(run(cwd, { FINALIZE_BASE_SHA: 'deadbeef'.repeat(5) }).code).toBe(2);
    expect(run(cwd, {}, ['--base']).code).toBe(2);
  });

  it('fails when the Hub reports the base as unresolved', () => {
    const r = run(cwd, { FINALIZE_HEAD_SHA: 'head', FINALIZE_BASE_SHA: 'unresolved' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('FINALIZE_BASE_SHA=unresolved');
    expect(r.err).toContain('Nothing was checked, so the check fails.');
  });

  describe('in a fleet runner checkout (clone of a bundle of HEAD)', () => {
    let clone;
    beforeAll(() => {
      const bundle = path.join(cwd, '..', `${path.basename(cwd)}.bundle`);
      git(cwd, 'stash', '-u', '-q');
      git(cwd, 'bundle', 'create', '-q', bundle, 'HEAD');
      git(cwd, 'stash', 'pop', '-q');
      clone = mkdtempSync(path.join(tmpdir(), 'added-lines-clone-'));
      rmSync(clone, { recursive: true, force: true });
      execFileSync('git', ['clone', '-q', bundle, clone]);
      rmSync(bundle, { force: true });
    });
    afterAll(() => rmSync(clone, { recursive: true, force: true }));

    it('has no branch or remote ref that could stand in for the base', () => {
      expect(git(clone, 'for-each-ref', '--format=%(refname)').trim()).toBe('');
    });

    it('checks against FINALIZE_BASE_SHA', () => {
      const r = run(clone, { FINALIZE_HEAD_SHA: 'head', FINALIZE_BASE_SHA: baseSha });
      expect(r.code).toBe(1);
      expect(r.err).toContain('client/src/A.tsx:2  [copy-dash]');
    });

    it('reports NOT CHECKED only when the Hub predates FINALIZE_BASE_SHA', () => {
      const r = run(clone, { FINALIZE_HEAD_SHA: 'head' });
      expect(r.code).toBe(0);
      expect(r.out).toContain('NOT CHECKED');
    });

    it('fails outside Finalize when there is no base', () => {
      expect(run(clone, {}).code).toBe(2);
    });
  });
});

describe('check-added-lines when the base commit is present but its parents are not', () => {
  // A runner checkout can hold FINALIZE_BASE_SHA without its parents and without
  // a shallow marker; git merge-base then fails reading the missing parent.
  let src;
  let clone;
  let baseSha;
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });

  beforeAll(() => {
    src = mkdtempSync(path.join(tmpdir(), 'added-lines-truncated-src-'));
    mkdirSync(path.join(src, 'client/src'), { recursive: true });
    git(src, 'init', '-q', '-b', 'main');
    git(src, 'config', 'user.email', 't@example.com');
    git(src, 'config', 'user.name', 'T');
    git(src, 'config', 'core.hooksPath', '/dev/null');
    writeFileSync(path.join(src, 'client/src/A.tsx'), 'export const a = 1;\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'root');
    writeFileSync(path.join(src, 'client/src/A.tsx'), 'export const a = 2;\n');
    git(src, 'commit', '-qam', 'base');
    baseSha = git(src, 'rev-parse', 'HEAD').trim();
    writeFileSync(
      path.join(src, 'client/src/A.tsx'),
      "export const a = 2;\nexport const b = 'new — copy';\n",
    );
    git(src, 'commit', '-qam', 'work');
    clone = mkdtempSync(path.join(tmpdir(), 'added-lines-truncated-'));
    rmSync(clone, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth', '2', `file://${src}`, clone]);
    rmSync(path.join(clone, '.git', 'shallow'), { force: true });
  });
  afterAll(() => {
    rmSync(src, { recursive: true, force: true });
    rmSync(clone, { recursive: true, force: true });
  });

  it('diffs against FINALIZE_BASE_SHA even though merge-base cannot run', () => {
    expect(() =>
      execFileSync('git', ['merge-base', 'HEAD', baseSha], { cwd: clone, stdio: 'pipe' }),
    ).toThrow();
    const out = [];
    const err = [];
    const code = main(
      [],
      clone,
      { log: (m) => out.push(m), error: (m) => err.push(m) },
      { FINALIZE_HEAD_SHA: 'head', FINALIZE_BASE_SHA: baseSha },
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('client/src/A.tsx:2  [copy-dash]');
  });
});

describe('check-added-lines under hostile git config', () => {
  // Every setting that changes `git diff` headers or hunk text. Each one used
  // to make violations disappear by turning the post-image path into
  // something rulesForPath rejects (w/client/..., client/... without b/,
  // a subdirectory-relative path, an escaped name) or by recolouring markers.
  const HOSTILE = [
    ['diff.mnemonicPrefix', 'true'],
    ['diff.noprefix', 'true'],
    ['diff.relative', 'true'],
    ['color.diff', 'always'],
    ['color.ui', 'always'],
    ['core.quotePath', 'true'],
    ['diff.external', 'false'],
  ];
  let cwd;
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  beforeAll(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'added-lines-config-'));
    mkdirSync(path.join(cwd, 'client/src/café'), { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    git('config', 'core.hooksPath', '/dev/null');
    writeFileSync(path.join(cwd, 'client/src/A.tsx'), 'export const a = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(path.join(cwd, 'client/src/A.tsx'), "export const a = 'x — y';\n");
    writeFileSync(path.join(cwd, 'client/src/café/B.tsx'), "export const b = 'p — q';\n");
    git('add', '.');
    git('commit', '-qm', 'work');
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  // One setting at a time: some cancel each other (diff.noprefix overrides
  // diff.mnemonicPrefix), so stacking them would hide a failure.
  const cases = [
    ...HOSTILE.map(([k, v]) => [`${k}=${v}`, [[k, v]], '']),
    ['no config, run from a subdirectory', [], 'client/src'],
    ['diff.relative=true, run from a subdirectory', [['diff.relative', 'true']], 'client/src'],
  ];
  it.each(cases)('finds committed violations with %s', (_label, config, sub) => {
    for (const [k, v] of config) git('config', k, v);
    try {
      const found = collectViolations(path.join(cwd, sub), resolveBase(cwd, undefined, {}).sha);
      expect(found.map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([
        'client/src/A.tsx:1 copy-dash',
        'client/src/café/B.tsx:1 copy-dash',
      ]);
    } finally {
      for (const [k] of config) git('config', '--unset', k);
    }
  });
});

describe('ci.yaml', () => {
  it('runs the check with no shell-level skip', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const ci = YAML.parse(readFileSync(path.join(repoRoot, '.agent-hub/ci.yaml'), 'utf8'));
    const step = ci.jobs.lint.steps.find((st) => st.name === 'Agent rules on added lines');
    expect(step.run.trim()).toBe('npm run check:added-lines');
  });
});
