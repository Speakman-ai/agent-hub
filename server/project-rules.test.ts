import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROJECT_RULE_MAX_BYTES,
  loadProjectRules,
  parseRuleFrontmatter,
  splitGlobList,
} from './project-rules.js';

let dir = '';
let outside = '';

function write(rel: string, text: string): void {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'project-rules-'));
  outside = mkdtempSync(path.join(os.tmpdir(), 'project-rules-outside-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('splitGlobList', () => {
  it('splits on commas outside braces', () => {
    expect(splitGlobList('src/**/*.{ts,tsx}, docs/*.md,,')).toEqual([
      'src/**/*.{ts,tsx}',
      'docs/*.md',
    ]);
  });
});

describe('parseRuleFrontmatter', () => {
  it('reads Cursor-style unquoted globs that plain YAML rejects', () => {
    const fm = parseRuleFrontmatter('---\nglobs: **/*.ts,*.tsx\nalwaysApply: false\n---\nBody');
    expect(fm).toMatchObject({ parseError: null, globs: ['**/*.ts', '*.tsx'], body: 'Body' });
  });

  it('reads unquoted glob list items', () => {
    const fm = parseRuleFrontmatter('---\nglobs:\n  - *.ts\n  - "lib/**"\n---\nx');
    expect(fm.globs).toEqual(['*.ts', 'lib/**']);
  });

  it('keeps malformed non-glob YAML an error instead of quoting it into validity', () => {
    const fm = parseRuleFrontmatter('---\nglobs: {broken\nalwaysApply: true\n---\nx');
    expect(fm.parseError).toMatch(/Invalid frontmatter/);
    expect(fm.alwaysApply).toBe(false);
  });

  it('honors YAML comments and null on valid glob values', () => {
    expect(
      parseRuleFrontmatter('---\nglobs: src/**/*.ts # TypeScript files\n---\nx').globs,
    ).toEqual(['src/**/*.ts']);
    expect(parseRuleFrontmatter('---\nglobs: null\ndescription: d\n---\nx')).toMatchObject({
      globs: [],
      parseError: null,
    });
  });

  it('keeps a trailing comment out of a quoted Cursor-style glob', () => {
    expect(parseRuleFrontmatter('---\nglobs: **/*.ts # all TS\n---\nx').globs).toEqual(['**/*.ts']);
  });

  it('treats a file without frontmatter as body only', () => {
    expect(parseRuleFrontmatter('# Title\ntext\n')).toMatchObject({
      body: '# Title\ntext',
      parseError: null,
      globs: [],
      description: null,
      alwaysApply: false,
    });
  });

  it('reports an unterminated frontmatter block', () => {
    expect(parseRuleFrontmatter('---\ndescription: x\nbody').parseError).toMatch(/closing/);
  });
});

describe('loadProjectRules', () => {
  it('derives each mode and names rules per source', async () => {
    write('.agent-hub/rules/always.md', '---\nalwaysApply: true\nglobs: "*.ts"\n---\nAlways');
    write('.agent-hub/rules/style/react.md', '---\nglobs: ["client/**/*.tsx"]\n---\nReact');
    write('.agent-hub/rules/agent.md', '---\ndescription: Use when touching auth\n---\nAuth');
    write('.agent-hub/rules/manual.md', 'Manual only');
    write('.agent-hub/rules/notes.txt', 'ignored');
    write('.cursor/rules/git.mdc', '---\ndescription: Git\nalwaysApply: true\n---\nGit body');
    write('.cursor/rules/skip.md', 'wrong extension for cursor');
    write('.claude/rules/testing.md', '---\npaths:\n  - "server/**/*.{ts,tsx}"\n---\nTests');
    write('CLAUDE.md', '# Claude\nroot');
    write('AGENTS.md', '---\ndescription: ignored\n---\nAgents');

    const { rules, errors } = await loadProjectRules(dir);
    expect(errors).toEqual([]);
    const byName = Object.fromEntries(rules.map((r) => [r.name, r]));
    expect(rules.map((r) => r.name)).toEqual([
      'agent',
      'always',
      'manual',
      'style/react',
      'cursor:git',
      'claude:testing',
      'CLAUDE.md',
      'AGENTS.md',
    ]);
    expect(byName.always).toMatchObject({ mode: 'always', alwaysApply: true, source: 'agent-hub' });
    expect(byName['style/react']).toMatchObject({
      mode: 'auto',
      globs: ['client/**/*.tsx'],
      path: '.agent-hub/rules/style/react.md',
    });
    expect(byName.agent).toMatchObject({ mode: 'agent', description: 'Use when touching auth' });
    expect(byName.manual).toMatchObject({ mode: 'manual', body: 'Manual only', bytes: 11 });
    expect(byName['cursor:git']).toMatchObject({
      source: 'cursor',
      mode: 'always',
      body: 'Git body',
    });
    expect(byName['claude:testing']).toMatchObject({
      source: 'claude',
      mode: 'auto',
      globs: ['server/**/*.{ts,tsx}'],
    });
    expect(byName['CLAUDE.md']).toMatchObject({ source: 'claude-md', mode: 'always' });
    // Root files carry no frontmatter semantics: the whole file is the body.
    expect(byName['AGENTS.md']).toMatchObject({ source: 'agents-md', mode: 'always' });
    expect(byName['AGENTS.md'].body).toContain('description: ignored');
  });

  it('accepts paths as a comma string with brace sets', async () => {
    write('.agent-hub/rules/p.md', '---\npaths: src/**/*.{ts,tsx}, test/**\n---\nx');
    const { rules } = await loadProjectRules(dir);
    expect(rules[0]).toMatchObject({ mode: 'auto', globs: ['src/**/*.{ts,tsx}', 'test/**'] });
  });

  it('loads a rule with bad frontmatter as manual with a parseError, never always', async () => {
    write('.agent-hub/rules/bad.md', '---\nalwaysApply: true\ndescription: [unclosed\n---\nBody');
    write('.agent-hub/rules/badtype.md', '---\nalwaysApply: "yes"\n---\nBody');
    const { rules } = await loadProjectRules(dir);
    for (const rule of rules) {
      expect(rule.mode).toBe('manual');
      expect(rule.alwaysApply).toBe(false);
      expect(rule.parseError).toMatch(/Invalid frontmatter/);
      expect(rule.body).toBe('Body');
    }
    expect(rules).toHaveLength(2);
  });

  it('skips symlinks that escape the checkout and reports them', async () => {
    writeFileSync(path.join(outside, 'secret.md'), 'secret');
    mkdirSync(path.join(outside, 'dir'));
    writeFileSync(path.join(outside, 'dir', 'x.md'), 'x');
    write('.agent-hub/rules/inside.md', 'inside');
    symlinkSync(path.join(outside, 'secret.md'), path.join(dir, '.agent-hub/rules/leak.md'));
    symlinkSync(path.join(outside, 'dir'), path.join(dir, '.agent-hub/rules/linked'));
    symlinkSync(
      path.join(dir, '.agent-hub/rules/inside.md'),
      path.join(dir, '.agent-hub/rules/ok.md'),
    );
    symlinkSync(path.join(outside, 'secret.md'), path.join(dir, 'CLAUDE.md'));

    const { rules, errors } = await loadProjectRules(dir);
    expect(rules.map((r) => r.name)).toEqual(['inside', 'ok']);
    expect(errors.map((e) => e.path).sort()).toEqual([
      '.agent-hub/rules/leak.md',
      '.agent-hub/rules/linked',
      'CLAUDE.md',
    ]);
    expect(errors[0]?.message).toMatch(/outside the checkout/);
  });

  it('skips a whole rules dir that is a symlink out of the checkout', async () => {
    writeFileSync(path.join(outside, 'x.mdc'), 'x');
    mkdirSync(path.join(dir, '.cursor'));
    symlinkSync(outside, path.join(dir, '.cursor/rules'));
    const { rules, errors } = await loadProjectRules(dir);
    expect(rules).toEqual([]);
    expect(errors).toEqual([
      { path: '.cursor/rules', message: 'Skipped: symlink points outside the checkout' },
    ]);
  });

  it('skips files over the size limit with an error', async () => {
    write('.agent-hub/rules/big.md', 'x'.repeat(PROJECT_RULE_MAX_BYTES + 1));
    write('.agent-hub/rules/small.md', 'ok');
    const { rules, errors } = await loadProjectRules(dir);
    expect(rules.map((r) => r.name)).toEqual(['small']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ path: '.agent-hub/rules/big.md' });
    expect(errors[0]?.message).toMatch(/limit/);
  });

  it('reports a name clash instead of returning two rules with one name', async () => {
    write('.agent-hub/rules/CLAUDE.md.md', 'clash');
    write('CLAUDE.md', 'root');
    const { rules, errors } = await loadProjectRules(dir);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.path).toBe('.agent-hub/rules/CLAUDE.md.md');
    expect(errors[0]?.message).toMatch(/already used/);
  });

  it('returns an error for a missing checkout', async () => {
    const res = await loadProjectRules(path.join(dir, 'nope'));
    expect(res.rules).toEqual([]);
    expect(res.errors[0]?.message).toMatch(/Checkout not readable/);
  });
});
