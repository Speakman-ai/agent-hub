import { describe, expect, it } from 'vitest';
import { api } from './api';

const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('the removed QA module', () => {
  it('has no request left in the web client', () => {
    const gone = /\/qa\/(plans|release-sweeps|settings)|\/qa-request/;
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(Object.keys(sources).filter((file) => gone.test(sources[file]!))).toEqual([]);
    const calls = Object.keys(api).filter((name) =>
      /Qa(Plan|Case|ReleaseSweep|Settings|Authoring|Result)|startQaRun|SessionQa/.test(name),
    );
    expect(calls).toEqual([]);
  });

  it('has no control left in the web client', () => {
    const gone = /Run QA Tests|New QA plan|onOpenQaPlan|Sign off|Release sweep/;
    expect(Object.keys(sources).filter((file) => gone.test(sources[file]!))).toEqual([]);
  });
});
