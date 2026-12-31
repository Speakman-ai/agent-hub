import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import {
  gitBlobId,
  goalsFileContent,
  goalsFromDescription,
  parseGoalsFile,
} from './project-goals-file.js';
import type { ProjectGoals } from '../shared/utils/projectGoals.js';

const GOALS: ProjectGoals = {
  audience: 'People who bake: at home',
  must: '- Scale a recipe\n- Keep it "simple"\n\n---\nWork offline',
  mustNot: '# Not a shop',
  measures: [
    { id: 'visits', name: 'Visits', source: 'replay_sessions', unit: null },
    { id: 'bakers', name: 'Bakers: signed up', source: 'entered_number', unit: 'bakers' },
  ],
  notes: 'Ask **Ana**.\n\n---\n\nMore.',
};

const file = (frontmatter: string, body = '') => `---\n${frontmatter}\n---\n${body}`;
const error = (frontmatter: string) => parseGoalsFile(file(frontmatter)).error;
const BASE = 'audience: a\nmust: b';

describe('the goals file', () => {
  it('reads back what was written, whatever the text holds', () => {
    expect(parseGoalsFile(goalsFileContent(GOALS))).toEqual({ goals: GOALS, error: null });
  });

  it('reads a file a person wrote, with lists, no ids and Windows line ends', () => {
    const text = file(
      'audience: Bakers\nmust:\n  - Scale a recipe\n  - Print it\nmeasures:\n  - name: Up time!\n    source: uptime\n  - {name: Up time, source: rollbacks, unit: ignored}',
      'A note.\n',
    ).replace(/\n/g, '\r\n');
    expect(parseGoalsFile(text).goals).toEqual({
      ...{ audience: 'Bakers', must: '- Scale a recipe\n- Print it', mustNot: '' },
      measures: [
        { id: 'up_time', name: 'Up time!', source: 'uptime', unit: null },
        { id: 'up_time_2', name: 'Up time', source: 'rollbacks', unit: null },
      ],
      notes: 'A note.',
    });
  });

  it.each([
    ['', 'Frontmatter must be a YAML mapping'],
    ['must: b', 'audience is missing'],
    ['audience: a\nmust: 3', 'must must be text or a list of texts'],
    [`${BASE}\nmustnot: c`, 'Unknown key "mustnot"'],
    [`${BASE}\nmeasures: uptime`, 'measures must be a list'],
    [`${BASE}\nmeasures: [uptime]`, 'measure 1 must have a name and a source'],
    [`${BASE}\nmeasures: [{name: A}]`, 'the source of measure 1 must be a name such as uptime'],
    [
      `${BASE}\nmeasures: [{name: A, source: a, id: x}, {name: B, source: b, id: x}]`,
      'two measures have the id x',
    ],
    [
      `${BASE}\nmeasures: [${Array(6).fill('{name: A, source: uptime}').join(', ')}]`,
      'measures has 6 entries, and at most 5 are allowed',
    ],
  ])('refuses %j as a whole', (frontmatter, message) => {
    expect(parseGoalsFile(file(frontmatter))).toEqual({ goals: null, error: message });
  });

  it('names what is wrong with broken YAML and missing frontmatter', () => {
    expect(error('audience: [a')).toBeTruthy();
    expect(parseGoalsFile('Just text').error).toBe(
      'The file does not start with frontmatter (---)',
    );
    expect(parseGoalsFile('---\naudience: a').error).toMatch(/no closing ---/);
  });

  it('does not write goals that do not fit', () => {
    const measures = Array.from({ length: 6 }, (_, i) => ({ ...GOALS.measures[0]!, id: `m${i}` }));
    expect(() => goalsFileContent({ ...GOALS, measures })).toThrow(/at most 5/);
    expect(() => goalsFileContent({ ...GOALS, audience: ' ' })).toThrow('audience is missing');
  });

  it('has the id git gives it', () => {
    const git = execFileSync('git', ['hash-object', '--stdin'], { input: 'Käse\n' });
    expect(gitBlobId('Käse\n')).toBe(git.toString().trim());
  });
});

describe('the first goals', () => {
  const from = (description: string, answers = {}) =>
    goalsFromDescription({ name: 'Swap' }, { description, ...answers });

  it('are the words of the description and the picked answers', () => {
    const description =
      'A site for neighbours with a garden. They offer spare vegetables. It must not become a shop.';
    const goals = from(description, {
      ...{ appType: 'web-app', integrations: ['db', 'auth'], authDetail: 'magic-link' },
    });
    expect(goals).toMatchObject({
      audience: 'A site for neighbours with a garden.',
      must: `${description}\n\nKind of product: Web app.\nNeeds: Auth, Database.\nSign-in: Magic link.`,
      mustNot: 'It must not become a shop.',
    });
    expect(goals.measures.length).toBeGreaterThan(0);
    expect(goals.measures.length).toBeLessThanOrEqual(5);
    expect(parseGoalsFile(goalsFileContent(goals)).goals).toEqual(goals);
  });

  it('invent nothing for an open answer, and say that nothing was ruled out', () => {
    const goals = from('Track my runs', { appType: 'idk', stack: 'idk', integrations: 'idk' });
    expect(goals).toMatchObject({
      ...{ audience: 'Track my runs', must: 'Track my runs' },
      mustNot: 'Nothing was ruled out when Swap was created.',
    });
  });

  it('fit in a file however long the description is', () => {
    const goals = from('For everyone who writes a lot. '.repeat(5000), { appType: 'cli' });
    expect(goals.must).toMatch(/Kind of product: CLI tool\.$/);
    expect(parseGoalsFile(goalsFileContent(goals)).error).toBeNull();
  });
});
