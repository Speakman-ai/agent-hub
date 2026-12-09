import { describe, expect, it, vi } from 'vitest';
import {
  isStartupLandingView,
  isStartupSetupView,
  startupAgentId,
  startupView,
  acknowledgeStartupProject,
  readStartupProjectId,
  subscribeStartupProjectReady,
} from './startupNavigation';

describe('startupAgentId', () => {
  const projects = [
    { id: 'local', agents: [{ id: 'local-dev' }] },
    { id: 'web', agents: [{ id: 'web-dev' }, { id: 'web-qa' }] },
  ];
  it('selects the start project first agent', () => {
    expect(startupAgentId(projects, 'web')).toBe('web-dev');
  });
  it('keeps the usual choice for an unknown or missing project', () => {
    expect(startupAgentId(projects, 'gone')).toBeNull();
    expect(startupAgentId(projects, null)).toBeNull();
  });
});

describe('startupView', () => {
  it('shows desktop setup first, then the first-run wizard', () => {
    expect(
      startupView({ desktopSetupFirst: true, firstRun: true, hasAnyAiCredentials: true }),
    ).toBe('desktop-setup');
    expect(
      startupView({ desktopSetupFirst: false, firstRun: true, hasAnyAiCredentials: true }),
    ).toBe('adaptive-wizard');
    expect(
      startupView({ desktopSetupFirst: false, firstRun: true, hasAnyAiCredentials: false }),
    ).toBeNull();
  });
});

describe('isStartupSetupView', () => {
  it('names the setup screens startup opens, and nothing else', () => {
    expect(isStartupSetupView('desktop-setup')).toBe(true);
    expect(isStartupSetupView('new-project-adaptive')).toBe(true);
    expect(isStartupSetupView('chat')).toBe(false);
    expect(isStartupSetupView('hub')).toBe(false);
  });
});

describe('isStartupLandingView', () => {
  it('lets the restored project replace setup and the default Hub page, not a deep link', () => {
    expect(isStartupLandingView('hub')).toBe(true);
    expect(isStartupLandingView('desktop-setup')).toBe(true);
    expect(isStartupLandingView('new-project-adaptive')).toBe(true);
    expect(isStartupLandingView('wiki')).toBe(false);
  });
});

describe('start project handoff', () => {
  it('reads without consuming, and acknowledges the project the window opened on', () => {
    const api = {
      peekStartupProjectId: vi.fn(() => 'web'),
      acknowledgeStartupProjectId: vi.fn(() => true),
    } as unknown as Window['electronAPI'];
    expect(readStartupProjectId(api)).toBe('web');
    expect(readStartupProjectId(api)).toBe('web');
    acknowledgeStartupProject(api, 'web');
    expect(api!.acknowledgeStartupProjectId).toHaveBeenCalledWith('web');
    expect(readStartupProjectId(undefined)).toBeNull();
  });

  it('passes the pending project on when main reports it late', () => {
    let fire = () => {};
    const api = {
      peekStartupProjectId: () => 'web',
      onStartupProjectReady: (cb: () => void) => {
        fire = cb;
        return () => {};
      },
    } as unknown as Window['electronAPI'];
    const seen = vi.fn();
    subscribeStartupProjectReady(api, seen);
    fire();
    expect(seen).toHaveBeenCalledWith('web');
    expect(subscribeStartupProjectReady(undefined, vi.fn())).toBeTypeOf('function');
  });
});
