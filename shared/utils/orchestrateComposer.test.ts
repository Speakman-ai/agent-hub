import { describe, expect, it } from 'vitest';
import { orchestrateComposerCopy } from './orchestrateComposer';

describe('orchestrateComposerCopy', () => {
  it('returns the Orchestrate placeholder for an Orchestrate chat', () => {
    expect(orchestrateComposerCopy('orchestrate')).toEqual({
      placeholder: 'Plan the work, then start a session…',
    });
  });

  it('returns null for every other mode', () => {
    for (const mode of ['consult', 'chat', 'hub', null, undefined]) {
      expect(orchestrateComposerCopy(mode)).toBeNull();
    }
  });
});
