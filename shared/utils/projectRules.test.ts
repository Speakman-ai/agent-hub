import { describe, expect, it } from 'vitest';
import {
  alwaysOnBytes,
  proposeAgentIdFor,
  type PersonalRule,
  type ProjectRuleSummary,
} from './projectRules';

function committed(name: string, extra: Partial<ProjectRuleSummary> = {}): ProjectRuleSummary {
  return {
    name,
    source: 'agent-hub',
    path: `.agent-hub/rules/${name}.md`,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    bytes: 0,
    parseError: null,
    ...extra,
  };
}

function personal(id: string, extra: Partial<PersonalRule> = {}): PersonalRule {
  return {
    id,
    projectId: 'proj',
    name: id,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    body: '',
    enabled: true,
    createdAt: '',
    updatedAt: '',
    ...extra,
  };
}

describe('alwaysOnBytes', () => {
  it('counts a same-named personal rule once, preferring the project one', () => {
    const total = alwaysOnBytes(
      [committed('a', { mode: 'always', bytes: 10 })],
      [
        personal('all', { name: 'x', projectId: null, mode: 'always', body: 'aaaa' }),
        personal('proj', { name: 'x', projectId: 'proj', mode: 'manual', body: 'bb' }),
        personal('off', { name: 'y', mode: 'always', enabled: false, body: 'cccc' }),
      ],
    );
    expect(total).toBe(10);
  });

  it('adds enabled always-on personal rules by their UTF-8 size', () => {
    expect(alwaysOnBytes([], [personal('p', { mode: 'always', body: 'é' })])).toBe(2);
  });
});

describe('proposeAgentIdFor', () => {
  it('prefers the dev agent', () => {
    expect(
      proposeAgentIdFor({
        agents: [
          { id: 'qa', role: 'qa' },
          { id: 'x', role: 'designer' },
          { id: 'd', role: 'dev' },
        ],
      }),
    ).toBe('d');
  });

  it('falls back to a building agent, never QA, reviewer or docs', () => {
    expect(
      proposeAgentIdFor({
        agents: [
          { id: 'qa', role: 'qa' },
          { id: 'rev', role: 'reviewer' },
          { id: 'doc', role: 'docs' },
          { id: 'b', role: null },
        ],
      }),
    ).toBe('b');
    expect(proposeAgentIdFor({ agents: [{ id: 'qa', role: 'QA' }] })).toBeNull();
    expect(proposeAgentIdFor({ agents: [] })).toBeNull();
    expect(proposeAgentIdFor(null)).toBeNull();
  });

  it('offers nothing on a workflow project, which has no Build sessions', () => {
    expect(proposeAgentIdFor({ mode: 'workflow', agents: [{ id: 'd', role: 'dev' }] })).toBeNull();
  });
});
