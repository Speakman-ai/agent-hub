import { describe, expect, it } from 'vitest';
import { mergeAdditive } from './additive-merge.js';

const FEATURES = '.agent-hub/features.yaml';
const HEAD = 'version: 1\nfeatures:\n';
const entry = (id: string, name = id): string =>
  `  - id: ${id}\n    name: ${name}\n    steps:\n      - Open it\n    proof:\n      - It opens\n`;
const map = (...entries: string[]): string => HEAD + entries.join('\n');
const merge = (base: string, ours: string, theirs: string, path = FEATURES) =>
  mergeAdditive({ path, base, ours, theirs });

describe('mergeAdditive', () => {
  const base = map(entry('one'), entry('last'));

  it('keeps the entries both sides added at the end, ours first', async () => {
    const add = (id: string) => map(entry('one'), entry('last'), entry(id));
    expect(await merge(base, add('a'), add('b'))).toEqual({
      ok: true,
      text: map(entry('one'), entry('last'), entry('a'), entry('b')),
    });
  });

  it('keeps the entries both sides added in the middle, next to other edits', async () => {
    const ours = map(entry('one', 'renamed'), entry('a'), entry('a2'), entry('last'));
    const theirs = map(entry('one'), entry('b'), entry('last'));
    expect(await merge(base, ours, theirs)).toEqual({
      ok: true,
      text: map(entry('one', 'renamed'), entry('a'), entry('a2'), entry('b'), entry('last')),
    });
  });

  it('refuses two entries with one id', async () => {
    const add = (name: string) => map(entry('one'), entry('last'), entry('same', name));
    expect((await merge(base, add('A'), add('B'))).ok).toBe(false);
  });

  it('refuses two entries with one id in a list that is not a feature map', async () => {
    const add = (by: string) => `- id: one\n- { id: same, by: ${by} }\n`;
    expect((await merge('- id: one\n', add('a'), add('b'), 'x.yaml')).ok).toBe(false);
  });

  it('refuses a conflict over an existing entry', async () => {
    const rename = (name: string) => map(entry('one', name), entry('last'));
    expect(await merge(base, rename('A'), rename('B'))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('more than added entries'),
    });
  });

  it('refuses when one side removed what the other added next to', async () => {
    const ours = map(entry('one'));
    const theirs = map(entry('one'), entry('last'), entry('b'));
    expect((await merge(base, ours, theirs)).ok).toBe(false);
  });

  it('refuses a feature map either side left invalid', async () => {
    const broken = `${base}\n  - id: broken\n`;
    const result = await merge(base, broken, map(entry('one'), entry('last'), entry('b')));
    expect(result).toMatchObject({ ok: false });
  });

  it('refuses a repeated key and a repeated plain item', async () => {
    const keys = 'a: 1\n';
    expect((await merge(keys, `${keys}b: 1\n`, `${keys}b: 1\nc: 2\n`, 'x.yaml')).ok).toBe(false);
    const list = '- a\n';
    const twice = await merge(list, `${list}- b\n- c\n`, `${list}- d\n- b\n`, 'x.yaml');
    expect(twice.ok).toBe(false);
  });

  it('merges keys of a JSON object only when the result is still JSON', async () => {
    const json = (...rows: string[]): string => `{\n  "a": 1,\n${rows.join('')}  "z": 1\n}\n`;
    const both = await merge(json(), json('  "b": 1,\n'), json('  "c": 1,\n'), 'x.json');
    expect(both.ok && JSON.parse(both.text)).toEqual({ a: 1, b: 1, c: 1, z: 1 });
    const end = (row: string): string => `{\n  "a": 1${row}\n}\n`;
    expect((await merge(end(''), end(',\n  "b": 1'), end(',\n  "c": 1'), 'x.json')).ok).toBe(false);
  });

  it('refuses files it cannot check', async () => {
    expect(await merge('a\n', 'a\nb\n', 'a\nc\n', 'x.ts')).toMatchObject({ ok: false });
  });
});
