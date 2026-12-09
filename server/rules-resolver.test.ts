import { describe, it, expect } from 'vitest';
import type { ProjectRule, ProjectRuleSource } from '../shared/utils/projectRules.js';
import { ruleMode } from './project-rules.js';
import {
  ALWAYS_RULES_WARN_BYTES,
  ENGINE_NATIVE_RULE_SOURCES,
  formatSessionRules,
  resolveSessionRules,
  ruleGlobMatches,
  type ResolveSessionRulesInput,
} from './rules-resolver.js';

function rule(
  name: string,
  opts: {
    source?: ProjectRuleSource;
    globs?: string[];
    description?: string | null;
    alwaysApply?: boolean;
    body?: string;
  } = {},
): ProjectRule {
  const globs = opts.globs ?? [];
  const description = opts.description ?? null;
  const alwaysApply = opts.alwaysApply ?? false;
  const body = opts.body ?? `${name} body`;
  const source = opts.source ?? 'agent-hub';
  return {
    name,
    source,
    path: source === 'personal' ? '' : `.agent-hub/rules/${name}.md`,
    description,
    globs,
    alwaysApply,
    mode: ruleMode({ alwaysApply, globs, description }),
    bytes: Buffer.byteLength(body, 'utf8'),
    parseError: null,
    body,
  };
}

function resolve(partial: Partial<ResolveSessionRulesInput>) {
  return resolveSessionRules({
    projectRules: [],
    personalRules: [],
    engine: 'gemini-cli',
    ...partial,
  });
}

const reasons = (r: ReturnType<typeof resolve>) =>
  Object.fromEntries(r.inline.map((i) => [i.rule.name, i.reason]));

describe('resolveSessionRules modes', () => {
  const always = rule('always-on', { alwaysApply: true });
  const server = rule('server', { globs: ['server/**/*.ts'] });
  const agent = rule('testing', { description: 'How to write tests' });
  const manual = rule('release-notes');

  it('inlines always rules, indexes agent and unmatched glob rules, hides manual rules', () => {
    const r = resolve({ projectRules: [always, server, agent, manual] });
    expect(reasons(r)).toEqual({ 'always-on': 'always' });
    expect(r.index.map((e) => e.name)).toEqual(['server', 'testing']);
    expect(r.index[0].globs).toEqual(['server/**/*.ts']);
    expect(r.index[1].description).toBe('How to write tests');
  });

  it('inlines a glob rule when a changed file matches', () => {
    const r = resolve({ projectRules: [server], changedFiles: ['server/chat.ts'] });
    expect(reasons(r)).toEqual({ server: 'glob:server/chat.ts' });
    expect(r.index).toEqual([]);
  });

  it('matches paths from the user message and the card description', () => {
    expect(reasons(resolve({ projectRules: [server], messagePaths: ['server/a.ts'] }))).toEqual({
      server: 'glob:server/a.ts',
    });
    expect(reasons(resolve({ projectRules: [server], cardPaths: ['./server/b.ts'] }))).toEqual({
      server: 'glob:server/b.ts',
    });
    expect(reasons(resolve({ projectRules: [server], cardPaths: ['client/x.ts'] }))).toEqual({});
  });

  it('inlines manual rules, and any other rule, named with @', () => {
    const r = resolve({ projectRules: [manual, agent], manualNames: ['release-notes', 'testing'] });
    expect(reasons(r)).toEqual({ 'release-notes': 'manual', testing: 'manual' });
    expect(r.index).toEqual([]);
  });

  it('ignores manual names that match no rule', () => {
    expect(resolve({ projectRules: [manual], manualNames: ['nope'] }).inline).toEqual([]);
  });
});

describe('ruleGlobMatches', () => {
  it('matches full paths, brace sets and bare file-name globs', () => {
    expect(ruleGlobMatches('server/**/*.ts', 'server/routes/x.ts')).toBe(true);
    expect(ruleGlobMatches('server/**/*.ts', 'client/x.ts')).toBe(false);
    expect(ruleGlobMatches('src/**/*.{ts,tsx}', 'src/a/b.tsx')).toBe(true);
    expect(ruleGlobMatches('*.md', 'docs/guide.md')).toBe(true);
    expect(ruleGlobMatches('', 'a.ts')).toBe(false);
  });
});

describe('engine dedup', () => {
  const all = [
    rule('CLAUDE.md', { source: 'claude-md', alwaysApply: true }),
    rule('AGENTS.md', { source: 'agents-md', alwaysApply: true }),
    rule('claude:testing', { source: 'claude', alwaysApply: true }),
    rule('cursor:git', { source: 'cursor', alwaysApply: true }),
    rule('hub', { alwaysApply: true }),
  ];
  const inlined = (engine: string) =>
    resolve({ engine, projectRules: all }).inline.map((i) => i.rule.name);

  it('claude-code skips CLAUDE.md and .claude/rules', () => {
    expect(inlined('claude-code')).toEqual(['AGENTS.md', 'cursor:git', 'hub']);
    expect(resolve({ engine: 'claude-code', projectRules: all }).nativeSkipped).toEqual([
      'CLAUDE.md',
      'claude:testing',
    ]);
  });

  it('cursor-agent skips .cursor/rules and AGENTS.md', () => {
    expect(inlined('cursor-agent')).toEqual(['CLAUDE.md', 'claude:testing', 'hub']);
  });

  it('codex-cli skips AGENTS.md', () => {
    expect(inlined('codex-cli')).toEqual(['CLAUDE.md', 'claude:testing', 'cursor:git', 'hub']);
  });

  it('gemini-cli and unknown engines get everything', () => {
    expect(inlined('gemini-cli')).toHaveLength(5);
    expect(inlined('muse-code')).toHaveLength(5);
    expect(ENGINE_NATIVE_RULE_SOURCES['gemini-cli']).toBeUndefined();
  });

  it('never skips personal rules', () => {
    const r = resolve({
      engine: 'claude-code',
      personalRules: [rule('personal:mine', { source: 'personal', alwaysApply: true })],
    });
    expect(r.inline.map((i) => i.rule.name)).toEqual(['personal:mine']);
  });

  it('keeps natively loaded glob rules out of the index too', () => {
    const r = resolve({
      engine: 'claude-code',
      projectRules: [rule('claude:server', { source: 'claude', globs: ['server/**'] })],
    });
    expect(r.index).toEqual([]);
  });

  it('inlines a natively loaded rule the user picked with @', () => {
    const r = resolve({
      engine: 'cursor-agent',
      projectRules: [
        rule('cursor:release', { source: 'cursor' }),
        rule('cursor:style', { source: 'cursor', description: 'Style' }),
        rule('cursor:git', { source: 'cursor', alwaysApply: true }),
      ],
      manualNames: ['cursor:release', 'cursor:style', 'cursor:git'],
    });
    expect(reasons(r)).toEqual({ 'cursor:release': 'manual', 'cursor:style': 'manual' });
    // Always-on native rules are already in every turn; a pick does not repeat them.
    expect(r.nativeSkipped).toEqual(['cursor:git']);
  });
});

describe('always-on budget', () => {
  it('warns when always-on rules exceed 12 KB', () => {
    const big = rule('big', { alwaysApply: true, body: 'x'.repeat(ALWAYS_RULES_WARN_BYTES + 1) });
    const r = resolve({ projectRules: [big] });
    expect(r.alwaysBytes).toBe(ALWAYS_RULES_WARN_BYTES + 1);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/12 KB/);
  });

  it('counts personal always rules and ignores glob rules toward the budget', () => {
    const r = resolve({
      projectRules: [rule('g', { globs: ['*.ts'], body: 'y'.repeat(20_000) })],
      personalRules: [rule('personal:p', { source: 'personal', alwaysApply: true, body: 'abc' })],
      changedFiles: ['a.ts'],
    });
    expect(r.alwaysBytes).toBe(3);
    expect(r.warnings).toEqual([]);
  });
});

describe('formatSessionRules', () => {
  it('renders Project rules, then Personal rules, then the Rules index', () => {
    const r = resolve({
      projectRules: [
        rule('style', { alwaysApply: true, body: 'PROJECT BODY' }),
        rule('db', { globs: ['server/db/**'], description: 'Database rules' }),
      ],
      personalRules: [
        rule('personal:terse', { source: 'personal', alwaysApply: true, body: 'PERSONAL BODY' }),
      ],
    });
    const out = formatSessionRules(r);
    const project = out.indexOf('## Project rules');
    const personal = out.indexOf('## Personal rules');
    const index = out.indexOf('## Rules index');
    expect(project).toBeGreaterThanOrEqual(0);
    expect(personal).toBeGreaterThan(project);
    expect(index).toBeGreaterThan(personal);
    expect(out.slice(project, personal)).toContain('PROJECT BODY');
    expect(out.slice(personal, index)).toContain('PERSONAL BODY');
    expect(out.slice(index)).toContain('**db**: Database rules (files: `server/db/**`)');
    expect(out).toContain('"tool":"rule"');
  });

  it('returns an empty string when nothing applies', () => {
    expect(formatSessionRules(resolve({}))).toBe('');
  });
});

describe('prompts that cannot load rules on demand', () => {
  it('inlines indexed personal rules and points committed ones at their file', () => {
    const input = {
      projectRules: [rule('db', { globs: ['server/db/**'], description: 'Database rules' })],
      personalRules: [
        rule('personal:terse', { source: 'personal', description: 'Short replies', body: 'TERSE' }),
        rule('personal:sql', { source: 'personal', globs: ['**/*.sql'], body: 'SQL' }),
        rule('personal:manual', { source: 'personal', body: 'MANUAL' }),
      ],
    };
    const r = resolve({ ...input, onDemand: false });
    expect(reasons(r)).toEqual({ 'personal:terse': 'listed', 'personal:sql': 'listed' });
    const out = formatSessionRules(r, { onDemand: false });
    expect(out).toContain('TERSE');
    expect(out).toContain('SQL');
    expect(out).not.toContain('MANUAL');
    expect(out).toContain('file `.agent-hub/rules/db.md`');
    expect(out).not.toContain('"tool":"rule"');
  });
});
