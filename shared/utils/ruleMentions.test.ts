import { describe, it, expect, vi } from 'vitest';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import {
  createRuleMentionLoader,
  filterRuleMentions,
  manualRulesField,
  manualRulesInMessage,
  ruleMention,
  ruleMentionOptions,
  ruleMentionSuggestions,
} from './ruleMentions';
import { createMarkdownLocator, parseHubChatRefTokens } from './hubChatRefTokens';
import type { PersonalRule, ProjectRuleSummary } from './projectRules';

const locate = createMarkdownLocator((body) =>
  fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }),
);

function committed(name: string, extra: Partial<ProjectRuleSummary> = {}): ProjectRuleSummary {
  return {
    name,
    source: 'agent-hub',
    path: `.agent-hub/rules/${name}.md`,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    bytes: 10,
    parseError: null,
    ...extra,
  };
}

function personal(name: string, extra: Partial<PersonalRule> = {}): PersonalRule {
  return {
    id: name,
    projectId: null,
    name,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    body: 'x',
    enabled: true,
    createdAt: '',
    updatedAt: '',
    ...extra,
  };
}

describe('ruleMentionOptions', () => {
  it('lists committed and personal rules, skipping always-on and disabled ones', () => {
    const options = ruleMentionOptions(
      [
        committed('style/react', { description: 'React conventions' }),
        committed('CLAUDE.md', { alwaysApply: true }),
      ],
      [
        personal('terse'),
        personal('off', { enabled: false }),
        personal('loud', { alwaysApply: true }),
      ],
    );
    expect(options).toEqual([
      { name: 'style/react', description: 'React conventions', personal: false },
      { name: 'personal:terse', description: null, personal: true },
    ]);
  });
});

describe('filterRuleMentions', () => {
  const options = ruleMentionOptions(
    [
      committed('style/react', { description: 'React conventions' }),
      committed('release-notes', { description: 'How to write a changelog' }),
      committed('cursor:react-hooks'),
    ],
    [personal('terse', { description: 'Short commit messages' })],
  );

  it('ranks name prefix, then segment prefix, then substring, then description', () => {
    expect(filterRuleMentions(options, 're').map((o) => o.name)).toEqual([
      'release-notes',
      'cursor:react-hooks',
      'style/react',
    ]);
    expect(filterRuleMentions(options, 'commit').map((o) => o.name)).toEqual(['personal:terse']);
    expect(filterRuleMentions(options, 'CHANGELOG').map((o) => o.name)).toEqual(['release-notes']);
  });

  it('lists every rule for a bare @ and nothing for a miss', () => {
    expect(filterRuleMentions(options, '')).toHaveLength(4);
    expect(filterRuleMentions(options, 'zzz')).toEqual([]);
    expect(filterRuleMentions(options, '', 2)).toHaveLength(2);
  });

  it('builds popup suggestions with the description as detail', () => {
    expect(ruleMentionSuggestions(options, 'terse', 'web')).toEqual([
      {
        kind: 'rule',
        targetId: 'personal:terse',
        label: 'personal:terse',
        detail: 'Short commit messages',
        projectId: 'web',
      },
    ]);
  });
});

describe('ruleMention', () => {
  it('encodes a picked rule as a live rule token shown as @name', () => {
    const picked = ruleMention('style/react');
    expect(picked).toEqual({
      display: '@style/react',
      token: '@[style\\/react](rule:style/react)',
    });
    const [t] = parseHubChatRefTokens(`use ${picked!.token} here`, locate);
    expect(t).toMatchObject({ kind: 'rule', targetId: 'style/react', label: 'style/react' });
    expect(ruleMention('personal:terse')?.token).toBe('@[personal\\:terse](rule:personal:terse)');
  });

  it('encodes names with spaces, parentheses and Unicode reversibly', () => {
    for (const name of ['release notes', 'docs/ünïcode (v)', 'a%41b', 'cursor:naïve rule']) {
      const picked = ruleMention(name)!;
      expect(picked).not.toBeNull();
      expect(picked.display).toBe(`@${name}`);
      expect(manualRulesInMessage(`use ${picked.token} now`, locate)).toEqual([name]);
    }
    expect(ruleMention('release notes')?.token).toBe('@[release notes](rule:release%20notes)');
  });

  it('refuses a name whose token would be too long, and does not list it', () => {
    const long = 'é'.repeat(80);
    expect(ruleMention(long)).toBeNull();
    expect(ruleMentionOptions([committed(long)], [])).toEqual([]);
  });
});

describe('createRuleMentionLoader', () => {
  it('loads once per project and session, and retries after a failure', async () => {
    let t = 0;
    const committedFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ rules: [committed('a')] });
    const personalFn = vi.fn().mockResolvedValue({ rules: [personal('b')] });
    const load = createRuleMentionLoader({ committed: committedFn, personal: personalFn }, () => t);

    expect((await load('web', 's1')).map((o) => o.name)).toEqual(['personal:b']);
    expect((await load('web', 's1')).map((o) => o.name)).toEqual(['a', 'personal:b']);
    expect(committedFn).toHaveBeenCalledTimes(2);
    expect(committedFn).toHaveBeenLastCalledWith('web', 's1');

    await load('web', 's1');
    expect(committedFn).toHaveBeenCalledTimes(2);

    t = 20_000;
    await load('web', 's1');
    expect(committedFn).toHaveBeenCalledTimes(3);
    await load('web', 's2');
    expect(committedFn).toHaveBeenLastCalledWith('web', 's2');
  });
});

describe('manualRulesInMessage', () => {
  it('lists the targets of live rule tokens once, in order', () => {
    const a = ruleMention('style/react')!.token;
    const b = ruleMention('personal:terse')!.token;
    expect(manualRulesInMessage(`${b} then ${a} and ${b} again`, locate)).toEqual([
      'personal:terse',
      'style/react',
    ]);
  });

  it('ignores plain @names, other ref kinds and tokens in code', () => {
    expect(
      manualRulesInMessage(
        '@style/react @[bob](user:u1) `@[style/react](rule:style/react)`',
        locate,
      ),
    ).toEqual([]);
  });
});

describe('manualRulesField', () => {
  it('names the rules a message picked, or nothing', () => {
    expect(manualRulesField('Fix @[style\\/react](rule:style/react) now', locate)).toEqual({
      manualRules: ['style/react'],
    });
    expect(manualRulesField('Fix @style/react now', locate)).toEqual({});
    expect(manualRulesField(undefined, locate)).toEqual({});
  });
});
