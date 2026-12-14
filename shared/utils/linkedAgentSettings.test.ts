import { describe, expect, it } from 'vitest';
import { isSettingsListedAgent } from './linkedAgentSettings';

describe('isSettingsListedAgent', () => {
  it('hides the local copy of a Hub agent while the project is linked', () => {
    expect(isSettingsListedAgent({ role: 'dev', hubMirror: true, local: true })).toBe(false);
    expect(isSettingsListedAgent({ role: 'dev', local: true })).toBe(true);
  });

  it('lists former copies once the project is unlinked', () => {
    // Unlinked: the gateway no longer marks the project's agents `local`.
    expect(isSettingsListedAgent({ role: 'dev', hubMirror: true })).toBe(true);
  });

  it('leaves the Reviewer to its own page', () => {
    expect(isSettingsListedAgent({ role: 'reviewer' })).toBe(false);
  });

  it('hides agents a linked project took out of use, and lists them once unlinked', () => {
    for (const mark of [{ droppedOnLink: true }, { foldedInto: 'hub-dev' }, { hubRemoved: true }]) {
      expect(isSettingsListedAgent({ role: 'dev', local: true, ...mark })).toBe(false);
      expect(isSettingsListedAgent({ role: 'dev', ...mark })).toBe(true);
    }
  });
});
