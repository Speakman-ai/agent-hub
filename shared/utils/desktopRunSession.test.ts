import { describe, it, expect } from 'vitest';
import {
  applyDesktopRunnerStatus,
  desktopRunComposerBlock,
  isDesktopRunnerStatusEvent,
  runsOnLabel,
} from './desktopRunSession';

const desktop = {
  id: 's1',
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
  runner_online: true,
};

describe('desktop-run session helpers', () => {
  it('labels only desktop-run sessions', () => {
    expect(runsOnLabel(desktop)).toBe('Runs on Alice Mac');
    expect(runsOnLabel({ runner_kind: null })).toBeNull();
    expect(runsOnLabel({ ...desktop, runner_machine_name: '' })).toBe('Runs on mac-1');
  });

  it('blocks the composer only when the machine is known to be offline', () => {
    expect(desktopRunComposerBlock(desktop)).toBeNull();
    expect(desktopRunComposerBlock({ ...desktop, runner_online: false })).toBe(
      'Offline: Alice Mac is not connected',
    );
    expect(desktopRunComposerBlock({ runner_online: false })).toBeNull();
  });

  it('applies a status event to the matching machine only', () => {
    const other = { ...desktop, id: 's2', runner_machine_id: 'mac-2' };
    const cloud = { id: 's3', runner_kind: null };
    const list = [desktop, other, cloud];
    const event = { type: 'desktop_runner_status' as const, machineId: 'mac-1', online: false };
    expect(isDesktopRunnerStatusEvent(event)).toBe(true);
    const next = applyDesktopRunnerStatus(list, event);
    expect(next[0]).toMatchObject({ runner_online: false });
    expect(next[1]).toBe(other);
    expect(next[2]).toBe(cloud);
    expect(applyDesktopRunnerStatus(next, event)).toBe(next);
    expect(isDesktopRunnerStatusEvent({ type: 'desktop_runner_status', machineId: 'x' })).toBe(
      false,
    );
  });
});
