import { describe, expect, it } from 'vitest';
import { SETUP_STOP_REASONS } from './setupRecord.js';
import { setupRunDetail, setupRunNote, type SetupItemRun } from './setupStatus.js';
import { setupStatusExample } from './setupStatus.testkit.js';

const run = setupStatusExample().items[0]!.lastRun!;

describe('setupRunNote', () => {
  it('has plain words for every reason a run can stop with', () => {
    for (const reason of SETUP_STOP_REASONS) {
      const note = setupRunNote('missing', { ...run, reason })!;
      expect(note).toMatch(/^The last setup run stopped: [A-Z].*\.$/);
      expect(note).not.toContain(reason);
    }
  });

  it('says nothing of an old stop once the item is set up', () => {
    expect(setupRunNote('ready', run)).toBeNull();
    expect(setupRunNote('not_needed', run)).toBeNull();
    expect(setupRunNote('missing', null)).toBeNull();
  });

  it('says that a setup is at work, whatever the state', () => {
    const at = (status: SetupItemRun['status']) => setupRunNote('ready', { ...run, status });
    expect(at('running')).toMatch(/working on it/);
    expect(at('finalizing')).toMatch(/going through Finalize/);
    expect(at('complete')).toBeNull();
  });
});

it('shows the details of a stopped run only while the item is not set up', () => {
  const [item] = setupStatusExample().items;
  expect(setupRunDetail(item!)).toBe('Only a README.');
  expect(setupRunDetail({ ...item!, state: 'ready' })).toBeNull();
});
