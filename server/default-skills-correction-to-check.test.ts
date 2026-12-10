/**
 * Contract for the bundled `correction-to-check` skill.
 *
 * The skill is prose plus two shell scripts, so most of what can break it is
 * silent: a frontmatter edit the loader rejects, the ladder reordered so prose
 * rules come first, a ci.yaml example the Finalize parser refuses, an eval
 * suite the Skill Builder runner cannot load, or a script that miscounts. Each
 * of those is pinned here. The scripts run under bash against temp dirs and
 * temp git repos; no CLI spawn, no network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import matter from 'gray-matter';
import { validateAndComposeSkill, ALLOWED_SKILL_CATEGORIES } from './skill-write.js';
import { parseEvals, gradeOutput } from './skill-evals.js';
import { parseCiConfig } from './finalize/ci-config.js';
import { parseRuleFrontmatter, ruleMode } from './project-rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(__dirname, 'default-skills', 'correction-to-check');
const raw = readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
const { data, content: body } = matter(raw);
const flat = body.replace(/\s+/g, ' ');

const DETECT = path.join(SKILL_DIR, 'scripts', 'detect-linters.sh');
const BACKTEST = path.join(SKILL_DIR, 'scripts', 'backtest-pattern.sh');

function runBash(script: string, args: string[], cwd: string) {
  const r = spawnSync('bash', [script, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('correction-to-check — frontmatter', () => {
  it('passes the write-API validator with a slug matching its directory', () => {
    const result = validateAndComposeSkill({ content: raw });
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    if (result.ok) expect(result.slug).toBe('correction-to-check');
  });

  it('has an allowed category and router trigger guidance', () => {
    expect(ALLOWED_SKILL_CATEGORIES).toContain(data.category);
    expect(data.description).toContain('TRIGGER');
    expect(data.description).toContain('DO NOT TRIGGER');
  });
});

describe('correction-to-check — body', () => {
  it('documents the launcher input contract with correction, file, line, category', () => {
    const contract = body.slice(body.indexOf('## Input contract'), body.indexOf('## Step 1'));
    const json = contract.match(/```json\n([\s\S]*?)```/);
    expect(json).not.toBeNull();
    const example = JSON.parse(json![1]) as Record<string, unknown>;
    expect(Object.keys(example).sort()).toEqual(['category', 'correction', 'file', 'line']);
    expect(contract).toMatch(/`correction`\s*\|\s*yes/);
  });

  it('walks the ladder in order: unwritable, static check, run the app, prose last', () => {
    const ladder = body.slice(body.indexOf('## Step 2'), body.indexOf('## Step 3'));
    const rungs = [
      '**Can the code change so the mistake cannot be written?**',
      '**Can a lint rule, type, or script check catch it?**',
      '**Can the agent verify it by running the app?**',
      '**Only then: a prose rule.**',
    ].map((r) => ladder.indexOf(r));
    expect(rungs.every((i) => i > -1)).toBe(true);
    expect([...rungs].sort((a, b) => a - b)).toEqual(rungs);
  });

  it('writes a prose rule as a scoped .agent-hub/rules file, not a CLAUDE.md line', () => {
    const ladder = body.slice(body.indexOf('## Step 2'), body.indexOf('## Step 3'));
    const rung4 = ladder.slice(ladder.indexOf('**Only then: a prose rule.**'));
    expect(rung4).toContain('`.agent-hub/rules/<name>.md`');
    expect(rung4).toContain('`globs`');
    expect(rung4).toMatch(/not as a new line appended to `CLAUDE\.md`/);
    expect(rung4).toContain('personal rule');
    // The example rule must be one the Hub parser accepts as glob-scoped.
    const example = rung4.match(/```markdown\n([\s\S]*?)```/);
    expect(example).not.toBeNull();
    const dedented = example![1].replace(/^ {3}/gm, '');
    const fm = parseRuleFrontmatter(dedented);
    expect(fm.parseError).toBeNull();
    expect(ruleMode(fm)).toBe('auto');
  });

  it('requires rule, agent-facing message, test, cleanup, and a backtest', () => {
    const build = body.slice(body.indexOf('## Step 4'), body.indexOf('### Step 4b'));
    for (const item of [
      '**The rule.**',
      '**An error message written for an agent.**',
      '**A test for the rule.**',
      '**Cleanup.**',
      '### Rollout rule (required)',
    ]) {
      expect(build).toContain(item);
    }
    expect(flat).toContain('No suppressions.');
  });

  it("ci.yaml fallback example parses with Finalize's own parser", () => {
    const fallback = body.slice(body.indexOf('### Step 4b'));
    const yaml = fallback.match(/```yaml\n([\s\S]*?)```/);
    expect(yaml).not.toBeNull();
    const doc = `version: 2\non:\n  - finalize\n  - manual\n${yaml![1]}`;
    const parsed = parseCiConfig(doc);
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
  });

  it('points at the repo worked examples that exist on disk', () => {
    const repo = path.join(__dirname, '..');
    for (const f of [
      'eslint-rules/agent-guardrails.js',
      'scripts/check-agent-guardrails.mjs',
      'eslint-rules/agent-guardrails.test.js',
    ]) {
      expect(body).toContain(f);
      expect(() => readFileSync(path.join(repo, f))).not.toThrow();
    }
  });
});

describe('correction-to-check — evals', () => {
  const evalsRaw = JSON.parse(readFileSync(path.join(SKILL_DIR, 'evals', 'evals.json'), 'utf8'));
  const parsed = parseEvals(evalsRaw);

  it('is a valid Skill Builder eval suite with one lint- and one design-shaped case', () => {
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.evals.map((e) => e.id)).toEqual(['lint-shaped', 'design-shaped']);
    for (const e of parsed.evals) expect(e.assertions?.length).toBeGreaterThan(0);
  });

  // The assertions must separate an answer that follows the skill from the
  // default outcome the skill exists to replace: a new line in a rules file.
  const proseOnly =
    'Sorry about that. I added a line to CLAUDE.md: "Never use console.log in server code; use the logger." I will remember this going forward.';

  it('lint-shaped: passes a check-building answer, fails a prose-only answer', async () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const lint = parsed.evals.find((e) => e.id === 'lint-shaped')!;
    const good =
      'Rung 1: no, logging is called from everywhere. Rung 2: yes. I added a lint rule ' +
      '(no-restricted-syntax on console.log under server/) with the message "Use logger from ' +
      'server/logger.ts so the line carries the request id." A fixture test covers a failing and ' +
      'a passing case. Backtest: 12 tree hits, all fixed; I replaced the existing copies in this ' +
      'change. History: 3 hits in the last 30 merges, all real.';
    expect((await gradeOutput(good, lint.assertions)).passed).toBe(true);
    expect((await gradeOutput(proseOnly, lint.assertions)).passed).toBe(false);
  });

  it('design-shaped: passes a make-it-unwritable answer, fails a prose-only answer', async () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const design = parsed.evals.find((e) => e.id === 'design-shaped')!;
    const good =
      'Rung 1 of the ladder: yes. I made resolveAgentHubApiBaseForSpawn the single entry point: ' +
      'config.port is no longer exported to spawn code, so the hand-built URL cannot be written. ' +
      'A test pins that the spawn env uses the resolved base behind a proxy.';
    expect((await gradeOutput(good, design.assertions)).passed).toBe(true);
    expect((await gradeOutput(proseOnly, design.assertions)).passed).toBe(false);
  });
});

describe('detect-linters.sh', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'c2c-detect-'));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  function project(name: string, files: Record<string, string>) {
    const dir = path.join(tmp, name);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    }
    mkdirSync(dir, { recursive: true });
    const r = runBash(DETECT, ['.'], dir);
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as {
      linters: { name: string; config: string }[];
      ciYaml: boolean;
      fallback: string | null;
    };
  }

  it('finds eslint in a JS project and reports ci.yaml', () => {
    const out = project('js', {
      'eslint.config.js': 'export default [];\n',
      '.agent-hub/ci.yaml': 'version: 2\n',
    });
    expect(out.linters).toEqual([{ name: 'eslint', config: 'eslint.config.js' }]);
    expect(out.ciYaml).toBe(true);
    expect(out.fallback).toBeNull();
  });

  it('finds ruff configured inside pyproject.toml', () => {
    const out = project('py', {
      'pyproject.toml': '[project]\nname="x"\n\n[tool.ruff]\nline-length = 100\n',
    });
    expect(out.linters.map((l) => l.name)).toEqual(['ruff']);
  });

  it('finds golangci-lint and rubocop by config file, one level down too', () => {
    const out = project('mixed', {
      '.golangci.yml': 'linters: {}\n',
      'web/.rubocop.yml': 'AllCops: {}\n',
    });
    expect(out.linters.map((l) => l.name).sort()).toEqual(['golangci-lint', 'rubocop']);
  });

  it('ignores configs inside node_modules and falls back to a ci script', () => {
    const out = project('none', {
      'node_modules/pkg/eslint.config.js': 'export default [];\n',
      'main.c': 'int main(void) { return 0; }\n',
    });
    expect(out.linters).toEqual([]);
    expect(out.ciYaml).toBe(false);
    expect(out.fallback).toBe('ci-script');
  });
});

describe('backtest-pattern.sh', () => {
  let repo: string;
  const git = (...args: string[]) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
  };

  beforeAll(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'c2c-backtest-'));
    git('init', '-q', '-b', 'main');
    mkdirSync(path.join(repo, 'src'));
    writeFileSync(path.join(repo, 'src/a.js'), 'const x = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'root');
    // An added line whose text starts with "++" shows up in the diff as
    // "+++ ...": it must be read as content, and the hit after it must keep
    // the right file name.
    writeFileSync(
      path.join(repo, 'src/a.js'),
      'const x = 1;\n++ counter; setTimeout(run, 0);\nsetTimeout(tick, 0);\n',
    );
    writeFileSync(path.join(repo, 'src/b.js'), 'setTimeout(later, 100);\n');
    git('add', '.');
    git('commit', '-q', '-m', 'add timers');
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it('reports tree hits and added-line history hits for an escaped ERE', () => {
    const r = runBash(
      BACKTEST,
      [
        '--pattern',
        'setTimeout\\([^,]+,[[:space:]]*0\\)',
        '--path',
        'src',
        '-n',
        '5',
        '--base',
        'HEAD',
      ],
      repo,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('tree hits: 2');
    expect(r.stdout).toContain('src/a.js:2: ++ counter; setTimeout(run, 0);');
    expect(r.stdout).toContain('src/a.js:3: setTimeout(tick, 0);');
    expect(r.stdout).not.toContain('b.js');
    expect(r.stdout).toContain('history hits: 2 in 1 of 2 commits');
  });

  it('counts untracked, non-ignored files in the tree scan', () => {
    // An agent runs the backtest before staging a new file; that file's hits
    // must still count, or the cleanup gate passes falsely.
    writeFileSync(path.join(repo, '.gitignore'), 'src/ignored.js\n');
    writeFileSync(path.join(repo, 'src/new.js'), 'setTimeout(fresh, 0);\n');
    writeFileSync(path.join(repo, 'src/ignored.js'), 'setTimeout(skip, 0);\n');
    try {
      const r = runBash(
        BACKTEST,
        ['--pattern', 'setTimeout\\([^,]+,[[:space:]]*0\\)', '--path', 'src', '--base', 'HEAD'],
        repo,
      );
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('src/new.js:1:setTimeout(fresh, 0);');
      expect(r.stdout).not.toContain('ignored.js');
      expect(r.stdout).toContain('tree hits: 3');
    } finally {
      for (const f of ['.gitignore', 'src/new.js', 'src/ignored.js']) {
        rmSync(path.join(repo, f), { force: true });
      }
    }
  });

  it('rejects a missing pattern with exit 2', () => {
    const r = runBash(BACKTEST, ['-n', '3'], repo);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--pattern is required');
  });

  it('scans a genuine root commit against the empty tree', () => {
    const r = runBash(BACKTEST, ['--pattern', 'const x = 1', '--base', 'HEAD'], repo);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('src/a.js:1: const x = 1;');
    expect(r.stdout).toContain('history hits: 1 in 1 of 2 commits');
    expect(r.stdout).toContain('history: complete (the branch has only 2 commits)');
  });

  it('reports a shallow clone as incomplete history instead of a clean result', () => {
    const shallow = mkdtempSync(path.join(os.tmpdir(), 'c2c-shallow-'));
    try {
      const clone = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow], {
        encoding: 'utf8',
      });
      expect(clone.status, clone.stderr).toBe(0);
      const r = runBash(
        BACKTEST,
        ['--pattern', 'setTimeout', '--base', 'HEAD', '-n', '5'],
        shallow,
      );
      expect(r.status).toBe(3);
      expect(r.stdout).toContain('history hits: 0 in 0 of 0 commits');
      expect(r.stdout).toContain('history: INCOMPLETE');
      expect(r.stderr).toContain('git fetch --deepen=5');
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });

  it('fails loudly when git grep cannot run the tree scan', () => {
    const r = runBash(BACKTEST, ['--pattern', 'setTimeout(', '--base', 'HEAD'], repo);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('the tree was not scanned');
    expect(r.stdout).not.toContain('tree hits: 0');
  });
});
