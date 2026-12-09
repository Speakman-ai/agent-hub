import { describe, it, expect } from 'vitest';
import { mergeProjectFields } from './projectRecord';

describe('mergeProjectFields', () => {
  const projects = [
    { id: 'a', name: 'A', securityScan: { schedule: 'weekly', onPush: false } },
    { id: 'b', name: 'B' },
  ];
  it('replaces only the listed keys of the saved project', () => {
    const next = mergeProjectFields(
      projects,
      'a',
      { id: 'a', name: 'ignored', securityScan: { schedule: 'daily', onPush: false } },
      ['securityScan'],
    );
    expect(next[0]).toEqual({
      id: 'a',
      name: 'A',
      securityScan: { schedule: 'daily', onPush: false },
    });
    expect(next[1]).toBe(projects[1]);
    expect(projects[0].securityScan?.schedule).toBe('weekly');
  });
  it('leaves the list alone when the response lacks the keys or the project', () => {
    expect(mergeProjectFields(projects, 'a', {}, ['securityScan'])).toBe(projects);
    expect(mergeProjectFields(projects, 'zz', { securityScan: {} }, ['securityScan'])).toBe(
      projects,
    );
    expect(mergeProjectFields(projects, 'a', null, ['securityScan'])).toBe(projects);
  });
});
