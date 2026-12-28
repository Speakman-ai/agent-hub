import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
const { api } = await import('./api');

const root = path.resolve(__dirname, '../..');
const files = [
  'App.tsx',
  ...readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && !/\.(test|testkit|generated)\.tsx?$/.test(f))
    .map((f) => path.join('src', f)),
];
const having = (gone: RegExp) =>
  files.filter((file) => gone.test(readFileSync(path.join(root, file), 'utf8')));

describe('the removed QA module', () => {
  it('has no request left in the app', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(having(/\/qa\/(plans|release-sweeps|settings)|\/qa-request/)).toEqual([]);
    const calls = Object.keys(api).filter((name) =>
      /Qa(Plan|Case|ReleaseSweep|Settings|Authoring|Result|EnvironmentDefault)|startQaRun|SessionQa/.test(
        name,
      ),
    );
    expect(calls).toEqual([]);
  });

  it('has no control left in the app', () => {
    expect(
      having(/Run QA Tests|New QA plan|onOpenQaPlan|onOpenPlan|Sign off|[Rr]elease sweep/),
    ).toEqual([]);
  });
});
