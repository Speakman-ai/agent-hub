/**
 * A rule over the files of the repo can fail on a file another branch adds, so its
 * test belongs in the `consistency` job of .agent-hub/ci.yaml: the only one that
 * runs again when main moved after a run was validated.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checkoutListings, holdsRepoRule, repoRuleTests } from './test/repo-rule-tests.js';

const REPO = path.resolve(import.meta.dirname, '..');

/** Tests that list files of the checkout and stay out of the job, with the reason. */
const NOT_IN_JOB: Record<string, string> = {
  'mobile/src/utils/expoFileSystemImports.test.ts':
    'reads the installed expo-file-system, and the job does not install the mobile packages',
  'server/default-skills-formal-verification.test.ts': 'lists the scripts of the skill it tests',
  'server/default-skills-qa-test-data.test.ts': 'lists the examples of the skill it tests',
  'server/provisioning/template-executor.test.ts': 'lists the project templates it tests',
  'server/routes/support-ticket-attachments.test.ts': 'lists uploads it made, not source',
  'server/routes/support-tickets.test.ts': 'lists uploads it made, not source',
  'server/security-audit/scanners/sast-rules.test.ts': 'lists the scanner rules it tests',
};

function testsOfJob(): string[] {
  const ci = parse(readFileSync(path.join(REPO, '.agent-hub/ci.yaml'), 'utf8'));
  const steps = ci.jobs.consistency.steps as Array<{ run: string }>;
  return steps
    .filter((s) => s.run.startsWith('cd server && npx vitest run'))
    .flatMap((s) => s.run.match(/\S+\.test\.(tsx?|mjs)/g) ?? [])
    .map((f) => path.posix.join('server', f));
}

describe('rules over the files of the repo', () => {
  const found = repoRuleTests(REPO);

  it('are checked in the consistency job', () => {
    expect(found).toContain('server/git-exec-callers.test.ts');
    const job = new Set(testsOfJob());
    expect(
      found.filter((f) => !job.has(f) && !(f in NOT_IN_JOB)),
      'These list files of the repo, so a file from another branch can fail them after both merged. ' +
        'Add them to the `consistency` job in .agent-hub/ci.yaml. If a rule sits in a slow test, ' +
        'move it to a file of its own. Only if no other change can fail it, add it to NOT_IN_JOB.',
    ).toEqual([]);
  });

  it('are left out only while they exist and are not in the job', () => {
    const job = testsOfJob();
    expect(Object.keys(NOT_IN_JOB).filter((f) => !found.includes(f) || job.includes(f))).toEqual(
      [],
    );
  });
});

describe('what counts as listing the repo', () => {
  const file = path.join(REPO, 'server/probe.test.ts');
  const lists = (...lines: string[]) => checkoutListings(file, lines.join('\n')).length > 0;

  it.each([
    ['its own folder', ['readdirSync(import.meta.dirname);']],
    [
      'a folder reached through constants',
      [
        "const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');",
        "const SRC = path.join(ROOT, 'client');",
        'fs.readdirSync(SRC, { recursive: true });',
      ],
    ],
    [
      'a folder passed to a walker',
      [
        'function walk(dir) { return readdirSync(dir).flatMap((n) => walk(path.join(dir, n))); }',
        "for (const top of ['server', 'shared']) walk(path.resolve(__dirname, '..', top));",
      ],
    ],
    ['git', ["execFileSync('git', ['ls-files', '*.ts'], { cwd: import.meta.dirname });"]],
    ['git in the working directory', ["spawnSync('git', ['grep', '-l', 'x']);"]],
    [
      'git through a helper',
      [
        "const git = (args) => execFileSync('git', args, { cwd: __dirname });",
        "git(['ls-files', '-z']);",
      ],
    ],
    ['a Vite glob', ["import.meta.glob('../**/*.ts');"]],
    [
      'a folder another module names',
      [
        "import { SAST_RULES_DIR } from './security-audit/scanners/sast.js';",
        'readdirSync(SAST_RULES_DIR);',
      ],
    ],
  ])('%s', (_what, lines) => {
    expect(lists(...lines)).toBe(true);
  });

  it.each([
    [
      'a temporary folder',
      ["const dir = mkdtempSync(path.join(tmpdir(), 'x'));", 'readdirSync(dir);'],
    ],
    [
      'git in a temporary folder',
      ["const dir = mkdtempSync('x');", "execFileSync('git', ['ls-files'], { cwd: dir });"],
    ],
    ['one file', ["readFileSync(path.join(import.meta.dirname, 'index.ts'));"]],
    ['a mention', ["expect(args).toEqual(['ls-files', '-z']);"]],
  ])('not %s', (_what, lines) => {
    expect(lists(...lines)).toBe(false);
  });

  it('a helper in a test folder that does it', () => {
    const text = "import { repoRuleTests } from './test/repo-rule-tests.js';";
    expect(holdsRepoRule(REPO, file, text)).toBe(false);
    const walker = "import { findSchemaTests } from './test/released-schema-readers.js';";
    expect(holdsRepoRule(REPO, file, walker)).toBe(true);
  });
});
