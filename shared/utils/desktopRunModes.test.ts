import { describe, expect, it } from 'vitest';
import {
  DESKTOP_RUN_OPEN_MODES,
  desktopRunControlBlock,
  desktopRunModeRefusal,
} from './desktopRunModes';

const desktop = { runner_kind: 'desktop', runner_machine_id: 'mac-1' };

describe('desktop-run session modes', () => {
  it('opens chat, Epic mode, Skill Builder, Consult (ask mode) and Orchestrate', () => {
    expect([...DESKTOP_RUN_OPEN_MODES]).toEqual([
      'chat',
      'scoping',
      'skill-builder',
      'consult',
      'orchestrate',
    ]);
    for (const mode of DESKTOP_RUN_OPEN_MODES) expect(desktopRunModeRefusal(mode)).toBeNull();
    expect(desktopRunModeRefusal(null)).toBeNull();
  });

  it('closes the other modes with a reason that names them', () => {
    expect(desktopRunModeRefusal('design')).toBe(
      'Design is not available yet on sessions that run on a machine.',
    );
    for (const mode of ['design', 'hub', 'qa', 'no-guardrails']) {
      expect(desktopRunModeRefusal(mode)).toMatch(/is not available yet on sessions that run/);
    }
  });

  it('offers every picker option on sessions the Hub runs', () => {
    for (const v of ['orchestrate', 'design', 'scoping', 'merge']) {
      expect(desktopRunControlBlock({}, v)).toBeNull();
      expect(desktopRunControlBlock(null, v)).toBeNull();
    }
  });

  it('disables closed modes on a desktop-run session and keeps ship levels and open modes', () => {
    expect(desktopRunControlBlock(desktop, 'design')).toMatch(/^Design/);
    expect(desktopRunControlBlock(desktop, 'qa')).toMatch(/^QA/);
    for (const v of [
      'manual',
      'review',
      'push',
      'merge',
      'scoping',
      'skill-builder',
      'consult',
      'orchestrate',
    ]) {
      expect(desktopRunControlBlock(desktop, v)).toBeNull();
    }
  });
});
