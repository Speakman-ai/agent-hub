import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  decodeGitPath,
  extractComments,
  findDeferralsInDiff,
  findDeferralsInFile,
  formatDeferralReport,
  isScannable,
  GIT_DIFF_FORMAT_ARGS,
  mergedPrNumber,
  parseAddedLines,
  parseAddedRows,
  resolveDiffBase,
  UNRESOLVED_BASE,
} from './deferral-comments.js';

// Fixture sources are string literals, so this file never trips the check.
const PHRASE = 'the real fix would be to move this into the queue';

function allLines(source: string): Set<number> {
  return new Set(source.split('\n').map((_, i) => i + 1));
}

describe('parseAddedLines', () => {
  it('records added lines only, and skips removed and unchanged ones', () => {
    const diff = [
      'diff --git a/server/a.ts b/server/a.ts',
      '--- a/server/a.ts',
      '+++ b/server/a.ts',
      '@@ -3,2 +3,3 @@',
      '-const removed = 1;',
      '-const removedToo = 2;',
      '+const added = 1;',
      '+++counter;',
      '+const third = 3;',
      '@@ -10 +11 @@',
      '-old',
      '+new',
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n');
    const added = parseAddedLines(diff);
    expect([...added.keys()]).toEqual(['server/a.ts']);
    expect([...added.get('server/a.ts')!]).toEqual([3, 4, 5, 11]);
  });

  it('treats a single-line hunk header without counts as one line', () => {
    const added = parseAddedLines('+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n');
    expect([...added.get('x.ts')!]).toEqual([1]);
  });
});

describe('git path quoting', () => {
  it('decodes C-quoted paths, octal UTF-8 bytes included', () => {
    expect(decodeGitPath('"b/caf\\303\\251.ts"')).toBe('b/café.ts');
    expect(decodeGitPath('"b/a \\"q\\" \\\\ \\t.ts"')).toBe('b/a "q" \\ \t.ts');
    expect(decodeGitPath('b/plain path.ts')).toBe('b/plain path.ts');
  });

  it('keeps literal astral characters intact next to escapes', () => {
    // core.quotePath=false leaves the emoji literal; the quote forces quoting.
    expect(decodeGitPath('"b/a\\"\u{1F600}.ts"')).toBe('b/a"\u{1F600}.ts');
    expect(decodeGitPath('"b/\u{1F600}\\303\\251\u{1F600}.ts"')).toBe(
      'b/\u{1F600}\u00e9\u{1F600}.ts',
    );
    // Default quoting writes the emoji as four octal bytes.
    expect(decodeGitPath('"b/\\360\\237\\230\\200.ts"')).toBe('b/\u{1F600}.ts');
  });

  it('reads a quoted non-ASCII header so the file is scanned', () => {
    const diff = `+++ "b/server/caf\\303\\251.ts"\n@@ -0,0 +1 @@\n+// ${PHRASE}\n`;
    expect([...parseAddedLines(diff).keys()]).toEqual(['server/café.ts']);
    const findings = findDeferralsInDiff(diff, () => `// ${PHRASE}\n`);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['server/café.ts:1']);
  });

  it('strips the trailing tab git adds after a path with a space', () => {
    const rows = parseAddedRows('+++ b/my file.ts\t\n@@ -0,0 +1 @@\n+x\n');
    expect(rows).toEqual([{ file: 'my file.ts', line: 1, text: 'x' }]);
  });
});

describe('GIT_DIFF_FORMAT_ARGS against a real repository', () => {
  it('finds deferrals in unusual paths whatever the diff config says', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deferral-git-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir } });
    try {
      git('init', '-q');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      git('commit', '-q', '--allow-empty', '-m', 'base');
      // Each of these rewrites the header format a naive parser expects.
      git('config', 'diff.mnemonicPrefix', 'true');
      git('config', 'diff.relative', 'true');
      git('config', 'core.quotePath', 'true');
      const files = ['caf\u00e9.ts', 'say "hi".ts', 'with space.ts', 'a"\u{1F600}.ts'];
      mkdirSync(join(dir, 'sub'));
      for (const f of files) writeFileSync(join(dir, 'sub', f), `\n// ${PHRASE}\n`);
      git('add', '-A');
      const diff = git(...GIT_DIFF_FORMAT_ARGS, 'HEAD', '--');
      const read = (f: string) => readFileSync(join(dir, f), 'utf8');
      const hits = findDeferralsInDiff(diff, read).map((f) => `${f.file}:${f.line}`);
      expect(hits.sort()).toEqual(files.map((f) => `sub/${f}:2`).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('findDeferralsInFile', () => {
  it('flags a deferral comment on an added line', () => {
    const src = `const x = 1;\n// ${PHRASE}\nexport { x };\n`;
    const findings = findDeferralsInFile('server/q.ts', src, new Set([2]));
    expect(findings).toEqual([
      { file: 'server/q.ts', line: 2, phrase: 'real fix would', comment: PHRASE },
    ]);
  });

  it('ignores the same comment when its line is unchanged', () => {
    const src = `const x = 1;\n// ${PHRASE}\nexport { x };\n`;
    expect(findDeferralsInFile('server/q.ts', src, new Set([1, 3]))).toEqual([]);
  });

  it('ignores a removed comment: it is not in the post-image at all', () => {
    const diff = `+++ b/server/q.ts\n@@ -1,2 +1 @@\n-// ${PHRASE}\n const x = 1;\n`;
    const added = parseAddedLines(diff);
    const src = 'const x = 1;\n';
    expect(added.size).toBe(0);
    expect(findDeferralsInFile('server/q.ts', src, new Set())).toEqual([]);
  });

  it('never matches string literals, template literals, regex literals or JSX text', () => {
    const src = [
      `const a = '${PHRASE}';`,
      `const b = "proper fix requires a migration";`,
      'const c = `larger change needed ${a}`;',
      'const r = /real fix would/;',
      `const el = <p>// ${PHRASE}</p>;`,
      `it('${PHRASE}', () => {});`,
    ].join('\n');
    expect(findDeferralsInFile('client/src/x.tsx', src, allLines(src))).toEqual([]);
  });

  it('matches a comment inside a template expression and a JSX expression', () => {
    const src = [
      'const c = `${/* proper fix requires a lock */ a}`;',
      'const el = <p>{/* larger change needed here */}</p>;',
    ].join('\n');
    const phrases = findDeferralsInFile('x.tsx', src, allLines(src)).map((f) => f.phrase);
    expect(phrases).toEqual(['proper fix requires', 'larger change needed']);
  });

  it('matches a phrase wrapped across lines of one comment', () => {
    const line = ['// keep the old path; the real fix', '// would rewrite the scheduler', 'go();'];
    const block = ['/**', ' * The proper fix', ' * requires a schema change.', ' */', 'go();'];
    expect(findDeferralsInFile('a.ts', line.join('\n'), new Set([2]))[0]).toMatchObject({
      line: 2,
      phrase: 'real fix would',
    });
    expect(findDeferralsInFile('b.js', block.join('\n'), new Set([3]))[0]).toMatchObject({
      line: 3,
      phrase: 'proper fix requires',
    });
  });

  it('does not flag an added line in a comment when the phrase sits on an unchanged line', () => {
    const src = `// ${PHRASE}\n// see the card for details\ngo();`;
    expect(findDeferralsInFile('a.ts', src, new Set([2]))).toEqual([]);
  });

  it('does not join a trailing comment with the comment block below it', () => {
    const src = 'go(); // the real fix\n// would be elsewhere\n';
    expect(findDeferralsInFile('a.ts', src, allLines(src))).toEqual([]);
  });

  it('does not scan # languages, where a # line can be inside a string', () => {
    const py = `text = """\n# ${PHRASE}\n"""\n`;
    const sh = `cat <<EOF\n# ${PHRASE}\nEOF\n`;
    const yaml = `run: |\n  # larger change needed for caching\n`;
    expect(findDeferralsInFile('a.py', py, allLines(py))).toEqual([]);
    expect(findDeferralsInFile('a.sh', sh, allLines(sh))).toEqual([]);
    expect(findDeferralsInFile('ci.yaml', yaml, allLines(yaml))).toEqual([]);
    for (const f of ['a.py', 'a.sh', 'ci.yaml', 'ci.yml']) expect(isScannable(f)).toBe(false);
  });

  it('leaves ambiguous phrases and unsupported file types alone', () => {
    const src = '// temporary: for now we poll\ngo();';
    expect(findDeferralsInFile('a.ts', src, allLines(src))).toEqual([]);
    expect(isScannable('README.md')).toBe(false);
    expect(extractComments('README.md', `<!-- ${PHRASE} -->`)).toBeNull();
  });
});

describe('findDeferralsInDiff', () => {
  it('keeps diff line numbers aligned with a source that starts with blank lines', () => {
    const source = `\n\nconst x = 1;\n// ${PHRASE}\n`;
    const diff = `+++ b/server/q.ts\n@@ -3,0 +4 @@\n+// ${PHRASE}\n`;
    expect(findDeferralsInDiff(diff, () => source)).toEqual([
      { file: 'server/q.ts', line: 4, phrase: 'real fix would', comment: PHRASE },
    ]);
    // Trimming the content shifts every line up by two and loses the hit.
    expect(findDeferralsInDiff(diff, () => source.trim())).toEqual([]);
  });

  it('skips unscannable files and files the reader cannot supply', () => {
    const diff = `+++ b/README.md\n@@ -0,0 +1 @@\n+// ${PHRASE}\n+++ b/gone.ts\n@@ -0,0 +1 @@\n+// ${PHRASE}\n`;
    const read = (f: string) => (f === 'README.md' ? `// ${PHRASE}\n` : null);
    expect(findDeferralsInDiff(diff, read)).toEqual([]);
  });
});

describe('resolveDiffBase', () => {
  const bases = (known: Record<string, string>) => (ref: string) => known[ref] ?? null;

  it('uses FINALIZE_BASE_SHA when set, ahead of origin/main', () => {
    const r = resolveDiffBase({
      envBase: 'abc',
      inFinalize: true,
      mergeBase: bases({ abc: 'mb-abc', 'origin/main': 'mb-origin' }),
    });
    expect(r).toEqual({ kind: 'base', sha: 'mb-abc', from: 'FINALIZE_BASE_SHA' });
  });

  it('fails instead of falling back when FINALIZE_BASE_SHA does not resolve', () => {
    const r = resolveDiffBase({
      envBase: 'gone',
      inFinalize: true,
      mergeBase: bases({ 'origin/main': 'x' }),
    });
    expect(r).toMatchObject({ kind: 'error' });
    if (r.kind === 'error') expect(r.error).toContain('FINALIZE_BASE_SHA=gone');
  });

  it('diffs against FINALIZE_BASE_SHA when merge-base cannot walk past a missing parent', () => {
    const r = resolveDiffBase({
      envBase: 'c09363a6',
      inFinalize: true,
      mergeBase: () => null,
      commitSha: (ref) => (ref === 'c09363a6' ? 'c09363a6-full' : null),
    });
    expect(r).toEqual({ kind: 'base', sha: 'c09363a6-full', from: 'FINALIZE_BASE_SHA' });
  });

  it('still fails when FINALIZE_BASE_SHA is not in the checkout at all', () => {
    const r = resolveDiffBase({
      envBase: 'gone',
      inFinalize: true,
      mergeBase: () => null,
      commitSha: () => null,
    });
    expect(r.kind).toBe('error');
  });

  it('does not use the commit fallback for an explicit --base', () => {
    const r = resolveDiffBase({
      explicit: 'origin/main',
      mergeBase: () => null,
      commitSha: () => 'abc',
    });
    expect(r.kind).toBe('error');
  });

  it('fails when Finalize reports the base as unresolved, even with origin/main present', () => {
    const r = resolveDiffBase({
      envBase: UNRESOLVED_BASE,
      inFinalize: true,
      mergeBase: bases({ 'origin/main': 'x' }),
    });
    expect(r.kind).toBe('error');
  });

  it('fails when an explicit --base does not resolve', () => {
    expect(resolveDiffBase({ explicit: 'nope', mergeBase: bases({ main: 'x' }) }).kind).toBe(
      'error',
    );
  });

  it('falls back to origin/main then main when nothing is pinned', () => {
    expect(resolveDiffBase({ mergeBase: bases({ 'origin/main': 'o', main: 'm' }) })).toMatchObject({
      sha: 'o',
    });
    expect(resolveDiffBase({ mergeBase: bases({ main: 'm' }) })).toMatchObject({ sha: 'm' });
  });

  it('still diffs against origin/main on an older Hub when the checkout has it', () => {
    const r = resolveDiffBase({ inFinalize: true, mergeBase: bases({ 'origin/main': 'o' }) });
    expect(r).toEqual({ kind: 'base', sha: 'o', from: 'origin/main' });
  });

  it('reports NOT CHECKED only for a Finalize step from a Hub that never sets the base', () => {
    const r = resolveDiffBase({ inFinalize: true, mergeBase: bases({}) });
    expect(r.kind).toBe('hub-predates-base');
  });

  it('is an error outside Finalize when there is no base at all', () => {
    expect(resolveDiffBase({ mergeBase: bases({}) }).kind).toBe('error');
    expect(resolveDiffBase({ envBase: '', inFinalize: true, mergeBase: bases({}) }).kind).toBe(
      'error',
    );
  });
});

describe('mergedPrNumber', () => {
  it('reads squash-merge subjects and rejects everything else', () => {
    expect(mergedPrNumber('Per-project feature map (#1606)')).toBe(1606);
    expect(mergedPrNumber('chore(release): v2.31.283')).toBeNull();
    expect(mergedPrNumber('Fix (#12) in the middle of a subject')).toBeNull();
  });
});

describe('formatDeferralReport', () => {
  it('names both acceptable outcomes', () => {
    const report = formatDeferralReport([
      { file: 'a.ts', line: 4, phrase: 'real fix would', comment: PHRASE },
    ]);
    expect(report).toContain('a.ts:4');
    expect(report).toContain('Do the real fix in this change, then delete the comment.');
    expect(report).toContain('Open a kanban card for the remaining work and delete the comment.');
  });
});
