import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

const listPersonal = vi.fn();
vi.mock('./user-rules.js', () => ({
  listPersonalRulesForSession: (...args: unknown[]) => listPersonal(...args),
}));

import {
  buildSessionRules,
  clearProjectRulesCache,
  existingRepoPaths,
  listChangedFiles,
  loadProjectRulesCached,
  manualRuleNames,
  pathCandidates,
  runRuleReactStep,
  RULE_REACT_PAGE_BYTES,
  clearDeliveredRules,
  noteRulesDelivered,
  rulesUpdateForResumedTurn,
  fillSessionRulesPlaceholder,
  extractRulesSections,
  SESSION_RULES_PLACEHOLDER,
  type SessionRulesInput,
} from './session-rules.js';
import { CURSOR_HUB_RULE_MARKER } from './spawn-prompt-payload.js';

let root: string;

function write(rel: string, text: string): void {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: root, stdio: 'ignore' });
}

function input(partial: Partial<SessionRulesInput> = {}): SessionRulesInput {
  return {
    projectId: 'p1',
    engine: 'gemini-cli',
    checkoutRoot: root,
    isWorktree: false,
    baseBranch: null,
    ownerUserId: null,
    userMessage: '',
    cardDescription: null,
    ...partial,
  };
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'session-rules-'));
  clearProjectRulesCache();
  listPersonal.mockReset();
  listPersonal.mockReturnValue([]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('path extraction', () => {
  it('finds path-looking tokens and drops URLs, absolute paths and parent escapes', () => {
    expect(
      pathCandidates(
        'Edit `server/chat.ts:120`, see https://x.io/a.ts, /etc/passwd, ../up.ts and README.md.',
      ),
    ).toEqual(['server/chat.ts', 'README.md']);
  });

  it('keeps only paths that exist as files in the checkout', async () => {
    write('server/chat.ts', '');
    expect(await existingRepoPaths(root, 'touch server/chat.ts and server/missing.ts')).toEqual([
      'server/chat.ts',
    ]);
  });

  it('reads @names only when they match a rule', () => {
    expect(
      manualRuleNames('use @release-notes and @someone, (@personal:terse)', [
        'release-notes',
        'personal:terse',
      ]),
    ).toEqual(['release-notes', 'personal:terse']);
  });

  it('reads rules picked in the composer as @[name](rule:name) tokens', () => {
    const known = ['style/react', 'personal:terse', 'release-notes'];
    expect(
      manualRuleNames(
        'see @[style/react](rule:style/react), then @release-notes and @[personal:terse](rule:personal:terse).',
        known,
      ),
    ).toEqual(['style/react', 'release-notes', 'personal:terse']);
  });

  it('decodes percent-encoded rule token ids', () => {
    expect(
      manualRuleNames('see @[release notes](rule:release%20notes) and @[x](rule:%E0%A4)', [
        'release notes',
      ]),
    ).toEqual(['release notes']);
  });

  it('ignores rule tokens for unknown names and tokens inside code', () => {
    expect(
      manualRuleNames('@[gone](rule:gone) and `@[style/react](rule:style/react)`', [
        'style/react',
        'gone-not',
      ]),
    ).toEqual([]);
  });
});

describe('listChangedFiles', () => {
  it('includes committed, uncommitted and untracked changes vs the base branch', async () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    write('a.txt', '1');
    write('b.txt', '1');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('server/committed.ts', 'x');
    git('add', '.');
    git('commit', '-qm', 'feature');
    write('b.txt', '2');
    write('server/untracked.ts', 'x');
    const files = await listChangedFiles(root, 'main');
    expect(files.sort()).toEqual(['b.txt', 'server/committed.ts', 'server/untracked.ts']);
  });

  it('returns non-ASCII and spaced file names unquoted', async () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    write('a.txt', '1');
    git('add', '.');
    git('commit', '-qm', 'base');
    write('server/é.ts', 'x');
    write('server/with space.ts', 'x');
    write('a.txt', '2');
    const files = await listChangedFiles(root, 'main');
    expect(files.sort()).toEqual(['a.txt', 'server/with space.ts', 'server/é.ts'].sort());
    const out = await buildSessionRules(input({ isWorktree: true, baseBranch: 'main' }));
    expect(out.resolved.inline).toEqual([]);
  });

  it('matches a glob rule against a non-ASCII changed file', async () => {
    git('init', '-q', '-b', 'main');
    write('.agent-hub/rules/server.md', '---\nglobs: server/**/*.ts\n---\nSERVER RULE');
    write('server/é.ts', 'x');
    const out = await buildSessionRules(input({ isWorktree: true, baseBranch: 'main' }));
    expect(out.resolved.inline.map((i) => i.reason)).toEqual(['glob:server/é.ts']);
  });

  it('returns [] outside a git repo', async () => {
    expect(await listChangedFiles(root, 'main')).toEqual([]);
  });
});

describe('loadProjectRulesCached', () => {
  it('reuses the load until a rule file or directory changes', async () => {
    write('.agent-hub/rules/a.md', '---\nalwaysApply: true\n---\nfirst');
    const first = await loadProjectRulesCached(root);
    expect(await loadProjectRulesCached(root)).toBe(first);

    write('.agent-hub/rules/a.md', '---\nalwaysApply: true\n---\nsecond, longer');
    const future = new Date(Date.now() + 5_000);
    utimesSync(path.join(root, '.agent-hub/rules/a.md'), future, future);
    const second = await loadProjectRulesCached(root);
    expect(second).not.toBe(first);
    expect(second.rules[0].body).toBe('second, longer');

    write('.agent-hub/rules/b.md', '---\ndescription: B\n---\nb');
    utimesSync(path.join(root, '.agent-hub/rules'), future, new Date(Date.now() + 10_000));
    expect((await loadProjectRulesCached(root)).rules.map((r) => r.name)).toEqual(['a', 'b']);
  });
});

describe('loadProjectRulesCached directory watching', () => {
  it('sees a rule created in a folder that held no rule when the cache was filled', async () => {
    mkdirSync(path.join(root, '.agent-hub/rules/nested/empty'), { recursive: true });
    write('.agent-hub/rules/other/notes.txt', 'not a rule');
    write('.agent-hub/rules/top.md', '---\nalwaysApply: true\n---\ntop');
    expect((await loadProjectRulesCached(root)).rules.map((r) => r.name)).toEqual(['top']);

    const later = new Date(Date.now() + 5_000);
    write('.agent-hub/rules/nested/empty/new.md', '---\ndescription: New\n---\nnew');
    utimesSync(path.join(root, '.agent-hub/rules/nested/empty'), later, later);
    write('.agent-hub/rules/other/rule.md', '---\ndescription: Other\n---\nother');
    utimesSync(path.join(root, '.agent-hub/rules/other'), later, later);

    expect((await loadProjectRulesCached(root)).rules.map((r) => r.name).sort()).toEqual([
      'nested/empty/new',
      'other/rule',
      'top',
    ]);
  });
});

describe('buildSessionRules', () => {
  it('inlines a glob rule once a matching file is changed in the worktree', async () => {
    git('init', '-q', '-b', 'main');
    write('.agent-hub/rules/server.md', '---\nglobs: server/**/*.ts\n---\nSERVER RULE');
    const before = await buildSessionRules(input({ isWorktree: true, baseBranch: 'main' }));
    expect(before.prompt).toContain('## Rules index');
    expect(before.prompt).not.toContain('SERVER RULE');

    write('server/x.ts', '');
    const after = await buildSessionRules(input({ isWorktree: true, baseBranch: 'main' }));
    expect(after.prompt).toContain('## Project rules');
    expect(after.prompt).toContain('SERVER RULE');
    expect(after.resolved.inline[0].reason).toBe('glob:server/x.ts');
  });

  it('reads personal rules for the session owner only', async () => {
    listPersonal.mockReturnValue([
      {
        name: 'personal:terse',
        source: 'personal',
        path: '',
        description: null,
        globs: [],
        alwaysApply: true,
        mode: 'always',
        bytes: 5,
        parseError: null,
        body: 'TERSE',
      },
    ]);
    const owned = await buildSessionRules(input({ ownerUserId: 'u-owner' }));
    expect(listPersonal).toHaveBeenCalledWith('u-owner', 'p1');
    expect(owned.prompt).toContain('## Personal rules');
    expect(owned.prompt).toContain('TERSE');

    listPersonal.mockClear();
    const unowned = await buildSessionRules(input({ ownerUserId: null }));
    expect(listPersonal).not.toHaveBeenCalled();
    expect(unowned.prompt).not.toContain('TERSE');
  });

  it("never feeds the Hub's own Cursor session rule back in", async () => {
    write(
      '.cursor/rules/agent-hub.session-s1.mdc',
      `---\nalwaysApply: true\n---\n${CURSOR_HUB_RULE_MARKER}\nHUB PROMPT`,
    );
    const out = await buildSessionRules(input());
    expect(out.prompt).not.toContain('HUB PROMPT');
  });

  it('warns once per session when always-on rules exceed 12 KB', async () => {
    write('.agent-hub/rules/big.md', `---\nalwaysApply: true\n---\n${'x'.repeat(13 * 1024)}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await buildSessionRules(input(), 'sess-big');
      await buildSessionRules(input(), 'sess-big');
      expect(out.resolved.warnings).toHaveLength(1);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('sess-big'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('rules placeholder', () => {
  it('swaps the placeholder for marked rule sections that read back unchanged', () => {
    const prompt = `head${SESSION_RULES_PLACEHOLDER}\n\n## Next`;
    const rules = '\n\n## Project rules\n$&';
    const filled = fillSessionRulesPlaceholder(prompt, rules);
    expect(filled).toContain('## Project rules\n$&');
    expect(filled.indexOf('## Project rules')).toBeLessThan(filled.indexOf('## Next'));
    expect(extractRulesSections(filled)).toBe(rules);
  });

  it('marks an empty rule set, so it reads back as none rather than unknown', () => {
    const filled = fillSessionRulesPlaceholder(`head${SESSION_RULES_PLACEHOLDER}`, '');
    expect(extractRulesSections(filled)).toBe('');
  });

  it('reads null from a prompt built without the resolver', () => {
    expect(extractRulesSections('# You are X\n\n## CLAUDE.md\nbody')).toBeNull();
  });
});

describe('runRuleReactStep', () => {
  it('returns a committed rule body by name', async () => {
    write('.agent-hub/rules/db.md', '---\ndescription: DB\nglobs: server/db/**\n---\nDB BODY');
    const r = await runRuleReactStep({
      name: 'db',
      projectId: 'p1',
      checkoutRoot: root,
      ownerUserId: null,
    });
    expect(r.hostExit).toBe(0);
    expect(r.markdown).toContain('## Rule: db');
    expect(r.markdown).toContain('DB BODY');
    expect(r.markdown).toContain('`server/db/**`');
    expect(r.loaded).toEqual({
      name: 'db',
      source: 'agent-hub',
      path: '.agent-hub/rules/db.md',
      bytes: Buffer.byteLength('DB BODY'),
    });
  });

  it('reads personal rules for the owner only and lists what exists on a miss', async () => {
    listPersonal.mockImplementation((uid: string) =>
      uid === 'u1'
        ? [
            {
              name: 'personal:mine',
              source: 'personal',
              path: '',
              description: 'd',
              globs: [],
              alwaysApply: false,
              mode: 'agent',
              bytes: 4,
              parseError: null,
              body: 'MINE',
            },
          ]
        : [],
    );
    const ok = await runRuleReactStep({
      name: '@personal:mine',
      projectId: 'p1',
      checkoutRoot: root,
      ownerUserId: 'u1',
    });
    expect(ok.markdown).toContain('MINE');
    const miss = await runRuleReactStep({
      name: 'personal:mine',
      projectId: 'p1',
      checkoutRoot: root,
      ownerUserId: null,
    });
    expect(listPersonal).toHaveBeenCalledTimes(1);
    expect(miss.hostExit).toBe(2);
    expect(miss.loaded).toBeUndefined();
    expect(miss.markdown).not.toContain('MINE');
  });
});

describe('rulesUpdateForResumedTurn', () => {
  const RULES = '\n\n## Project rules\nRULE BODY';

  it('sends nothing while rules are unchanged and the full sections when they change', () => {
    clearDeliveredRules();
    noteRulesDelivered('s-a', RULES);
    expect(rulesUpdateForResumedTurn('s-a', RULES)).toBe('');
    const changed = rulesUpdateForResumedTurn('s-a', `${RULES}\nMORE`);
    expect(changed).toContain('rules for this turn changed');
    expect(changed).toContain('MORE');
    noteRulesDelivered('s-a', `${RULES}\nMORE`);
    expect(rulesUpdateForResumedTurn('s-a', `${RULES}\nMORE`)).toBe('');
  });

  it('records nothing itself, so an update not yet delivered is sent again', () => {
    clearDeliveredRules();
    noteRulesDelivered('s-f', RULES);
    expect(rulesUpdateForResumedTurn('s-f', `${RULES}\nB`)).toContain('B');
    // The launch failed: nothing was noted, so the next turn retries.
    expect(rulesUpdateForResumedTurn('s-f', `${RULES}\nB`)).toContain('B');
  });

  it('withdraws rules that stop applying', () => {
    clearDeliveredRules();
    noteRulesDelivered('s-b', RULES);
    expect(rulesUpdateForResumedTurn('s-b', '')).toMatch(/no longer apply/);
    noteRulesDelivered('s-b', '');
    expect(rulesUpdateForResumedTurn('s-b', '')).toBe('');
  });

  it('withdraws rules after the delivery record is lost (restart or eviction)', () => {
    clearDeliveredRules();
    noteRulesDelivered('s-c', RULES);
    clearDeliveredRules();
    expect(rulesUpdateForResumedTurn('s-c', '')).toMatch(/no longer apply/);
  });

  it('re-sends current rules after the delivery record is lost', () => {
    clearDeliveredRules();
    noteRulesDelivered('s-d', RULES);
    clearDeliveredRules();
    expect(rulesUpdateForResumedTurn('s-d', RULES)).toContain('RULE BODY');
  });

  it('sends nothing for a conversation that started with no rules', () => {
    clearDeliveredRules();
    noteRulesDelivered('s-e', '');
    expect(rulesUpdateForResumedTurn('s-e', '')).toBe('');
  });
});

describe('runRuleReactStep paging', () => {
  const load = (name: string, offset = 0, maxBytes?: number) =>
    runRuleReactStep({
      name,
      projectId: 'p1',
      checkoutRoot: root,
      ownerUserId: null,
      offset,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    });

  it('pages a long rule so following the offsets returns the whole body', async () => {
    const body = Array.from({ length: 4000 }, (_, i) => `line ${i} é ✓`).join('\n');
    write('.agent-hub/rules/long.md', `---\ndescription: Long\n---\n${body}`);
    let offset = 0;
    let text = '';
    for (let i = 0; i < 20; i++) {
      const r = await load('long', offset);
      expect(r.hostExit).toBe(0);
      const content = r.markdown.split('\n').slice(2).join('\n');
      const next = /"offset":(\d+)\}/.exec(r.markdown);
      text += next ? content.replace(/\n\n\[Rule continues:[^\n]*\]$/, '') : content;
      if (!next) break;
      offset = Number(next[1]);
    }
    expect(Buffer.byteLength(body)).toBeGreaterThan(RULE_REACT_PAGE_BYTES * 2);
    expect(text).toBe(body);
  });

  it('refuses to load into a batch that has no room left, and says how to retry', async () => {
    write('.agent-hub/rules/small.md', '---\ndescription: S\n---\nSMALL');
    const r = await load('small', 0, 100);
    expect(r.hostExit).toBe(2);
    expect(r.markdown).toContain('{"tool":"rule","name":"small","offset":0}');
    expect(r.markdown).not.toContain('SMALL\n');
  });
});
