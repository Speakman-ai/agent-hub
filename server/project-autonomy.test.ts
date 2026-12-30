import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAlwaysAsk } from './always-ask-kinds.js';
import {
  __resetAutomaticWorkLog,
  automaticWorkRefusal,
  autonomyForNewProject,
  patchedAutonomy,
  patchMayLoosen,
  pausedAutonomy,
  registerAutomaticWorkCheck,
  resumedAutonomy,
} from './project-autonomy.js';
import { PAUSED, autonomy, withEverythingRefused } from './test/autonomy.js';
import type { Project } from './types.js';

const project = (over: Partial<Project> = {}): Project =>
  ({ id: 'p1', name: 'P', ...over }) as Project;

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  __resetAutomaticWorkLog();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('automaticWorkRefusal', () => {
  it('asks nothing of a project without the option, or with it turned off', () => {
    const check = vi.fn(() => 'cap_reached');
    const remove = registerAutomaticWorkCheck('cap', check);
    expect(automaticWorkRefusal(project(), 'epic')).toBeNull();
    expect(
      automaticWorkRefusal(project({ autonomy: { ...PAUSED, enabled: false } }), 'epic'),
    ).toBeNull();
    expect(check).not.toHaveBeenCalled();
    remove();
  });

  it('names the pause, then the reason a registered check gives, until it is removed', () => {
    const p = project({ autonomy: autonomy() });
    const remove = registerAutomaticWorkCheck('cap', (_p, kind) =>
      kind === 'deploy' ? null : 'cap_reached',
    );
    expect(automaticWorkRefusal({ ...p, autonomy: PAUSED }, 'epic')).toBe('project_paused');
    expect(automaticWorkRefusal(p, 'epic')).toBe('cap_reached');
    expect(automaticWorkRefusal(p, 'deploy')).toBeNull();
    remove();
    expect(automaticWorkRefusal(p, 'epic')).toBeNull();
  });

  it('holds the work when a limit cannot be read', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const remove = registerAutomaticWorkCheck('cap', () => {
      throw new Error('db closed');
    });
    expect(automaticWorkRefusal(project({ autonomy: autonomy() }), 'epic')).toBe(
      'cap_check_failed',
    );
    remove();
  });

  it('logs a refused start once per reason, and again for the next pause', async () => {
    const p = project({ autonomy: PAUSED });
    for (let tick = 0; tick < 3; tick++) automaticWorkRefusal(p, 'epic', 'Checkout');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('epic (Checkout) not started: project_paused');

    automaticWorkRefusal(p, 'deploy', 'merge trigger');
    expect(log).toHaveBeenCalledTimes(2);

    // Another reason for the same start is news.
    p.autonomy = autonomy();
    await withEverythingRefused(() => automaticWorkRefusal(p, 'epic', 'Checkout'));
    expect(log).toHaveBeenCalledTimes(3);

    p.autonomy = PAUSED;
    automaticWorkRefusal(p, 'deploy', 'merge trigger');
    expect(log).toHaveBeenCalledTimes(3);
    p.autonomy = resumedAutonomy(p, PAUSED);
    p.autonomy = PAUSED;
    automaticWorkRefusal(p, 'deploy', 'merge trigger');
    expect(log).toHaveBeenCalledTimes(4);
  });
});

describe('autonomy writes', () => {
  it('stores nothing when the option was not chosen, and starts supervised', () => {
    expect(autonomyForNewProject(undefined, 'u')).toBeNull();
    expect(autonomyForNewProject({ enabled: false, level: 'self_running' }, 'u')).toBeNull();
    expect(autonomyForNewProject({}, 'u')).toEqual(
      autonomy({ level: 'supervised', ownerUserId: 'u', alwaysAsk: defaultAlwaysAsk() }),
    );
  });

  it('counts every change not known to tighten as one that may loosen', () => {
    for (const patch of [{}, { enabled: true }, { level: 'supervised' as const }]) {
      expect(patchMayLoosen(patch)).toBe(false);
    }
    for (const patch of [
      { enabled: false },
      { level: 'self_running' as const },
      { alwaysAsk: [] },
      // A field a later limit adds.
      { someCap: null } as object,
    ]) {
      expect(patchMayLoosen(patch)).toBe(true);
    }
  });

  it('keeps a pause across off and on, and the first pause time across a second pause', () => {
    const paused = pausedAutonomy(autonomy(), 'holiday', new Date('2026-01-01T00:00:00Z'));
    expect(patchedAutonomy(patchedAutonomy(paused, { enabled: false }), { enabled: true })).toEqual(
      paused,
    );
    expect(pausedAutonomy(paused, null, new Date('2026-01-02T00:00:00Z'))).toEqual(paused);
  });
});
