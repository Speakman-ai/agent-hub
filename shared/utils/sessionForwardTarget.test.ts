import { describe, expect, it } from 'vitest';
import {
  sessionForwardRunner,
  sessionForwardTargetLabel,
  sessionForwardTargetText,
  sessionForwardTargets,
} from './sessionForwardTarget';

describe('sessionForwardTargets', () => {
  it('offers Cloud only outside the desktop app or before the project is linked', () => {
    const cloudOnly = { options: ['cloud'], defaultTarget: 'cloud' };
    expect(
      sessionForwardTargets({ machineId: null, projectLinked: null, sourceMachineId: null }),
    ).toEqual(cloudOnly);
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: false, sourceMachineId: 'mac-1' }),
    ).toEqual(cloudOnly);
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: null, sourceMachineId: null }),
    ).toEqual(cloudOnly);
  });

  it('defaults to where the forwarding session runs', () => {
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: true, sourceMachineId: 'mac-1' }),
    ).toEqual({ options: ['this-computer', 'cloud'], defaultTarget: 'this-computer' });
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: true, sourceMachineId: null }),
    ).toEqual({ options: ['this-computer', 'cloud'], defaultTarget: 'cloud' });
    // A session on another machine: this one is not where it runs.
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: true, sourceMachineId: 'mac-2' })
        .defaultTarget,
    ).toBe('cloud');
  });

  it("keeps an epic card's worker in the cloud", () => {
    expect(
      sessionForwardTargets({
        machineId: 'mac-1',
        projectLinked: true,
        sourceMachineId: 'mac-1',
        cardId: 'card-1',
      }),
    ).toEqual({ options: ['cloud'], defaultTarget: 'cloud' });
  });

  it('builds the dispatch runner only for this computer', () => {
    expect(sessionForwardRunner('this-computer', 'mac-1')).toEqual({
      kind: 'desktop',
      machineId: 'mac-1',
    });
    expect(sessionForwardRunner('cloud', 'mac-1')).toBeUndefined();
    expect(sessionForwardRunner('this-computer', null)).toBeUndefined();
  });
});

describe('sessionForwardTargetText', () => {
  it("says an epic card's worker runs where the epic says", () => {
    expect(sessionForwardTargetText('cloud', null)).toBe('Cloud');
    expect(sessionForwardTargetText('cloud', 'card-7')).toBe("The epic's run target");
    expect(sessionForwardTargetText('cloud', 'card-7', { kind: 'cloud' })).toBe(
      "Cloud (epic's target)",
    );
    expect(
      sessionForwardTargetText('cloud', 'card-7', {
        kind: 'desktop',
        machineId: 'mac-1',
        machineName: 'Ana Mac',
      }),
    ).toBe("Ana Mac (epic's target)");
    expect(sessionForwardTargetText('cloud', 'card-7', { kind: 'local' })).toBe(
      "This computer (epic's target)",
    );
  });
});

describe('sessionForwardTargetLabel', () => {
  it('names the default target Cloud on a Hub', () => {
    expect(sessionForwardTargetLabel('cloud')).toBe('Cloud');
    expect(sessionForwardTargetLabel('cloud', false)).toBe('Cloud');
    expect(sessionForwardTargetLabel('this-computer', false)).toBe('This computer');
    expect(sessionForwardTargetText('cloud', null, null, false)).toBe('Cloud');
  });

  it("names it This computer on the desktop app's local server", () => {
    expect(sessionForwardTargetLabel('cloud', true)).toBe('This computer');
    expect(sessionForwardTargetText('cloud', null, null, true)).toBe('This computer');
  });

  it("keeps an epic card's target text on the local server", () => {
    expect(sessionForwardTargetText('cloud', 'card-7', { kind: 'local' }, true)).toBe(
      "This computer (epic's target)",
    );
    expect(sessionForwardTargetText('cloud', 'card-7', null, true)).toBe("The epic's run target");
  });
});
