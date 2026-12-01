import { afterEach, describe, expect, it, vi } from 'vitest';

const cfg = { desktopRuntime: 'auto', dataDir: '/tmp/desktop-setup-test' };
vi.mock('../config.js', () => ({ default: cfg }));
vi.mock('./desktop-containers-store.js', async (orig) => ({
  ...(await orig<typeof import('./desktop-containers-store.js')>()),
  listActiveDesktopComputers: () => [],
}));

const {
  __resetDesktopRuntimeForTests,
  createDesktopContainerHost,
  getActiveDesktopRuntime,
  getContainerDesktopRuntime,
  registerContainerDesktopRuntimeOnBoot,
  resolveDesktopMaxRunning,
} = await import('./desktop-runtime-setup.js');

const { getDesktopRuntime, getDesktopRuntimeForLiveView, resetDesktopRuntimesForTests } =
  await import('./desktop-runtime-registry.js');

afterEach(() => {
  __resetDesktopRuntimeForTests();
  resetDesktopRuntimesForTests();
  cfg.desktopRuntime = 'auto';
  delete process.env.FINALIZE_RUNNER_BACKEND;
});

describe('container desktop runtime setup', () => {
  it('reads the capacity cap from env, defaulting to 4', () => {
    expect(resolveDesktopMaxRunning({})).toBe(4);
    expect(resolveDesktopMaxRunning({ AGENT_HUB_DESKTOP_MAX_RUNNING: '12' })).toBe(12);
    expect(resolveDesktopMaxRunning({ AGENT_HUB_DESKTOP_MAX_RUNNING: 'lots' })).toBe(4);
    expect(resolveDesktopMaxRunning({ AGENT_HUB_DESKTOP_MAX_RUNNING: '0' })).toBe(4);
  });

  it('maps placements to hosts', () => {
    expect(createDesktopContainerHost('hub-docker').placement).toBe('hub-docker');
    expect(createDesktopContainerHost('runner-fleet').placement).toBe('runner-fleet');
  });

  it('registers the container backend at boot when containers are selected', async () => {
    process.env.FINALIZE_RUNNER_BACKEND = 'remote';
    await registerContainerDesktopRuntimeOnBoot();
    const rt = getDesktopRuntime('container');
    expect(getDesktopRuntimeForLiveView('container')).toBe(getContainerDesktopRuntime());
    expect(rt?.kind).toBe('container');
  });

  it('registers the Hub-docker container backend at boot by default', async () => {
    await registerContainerDesktopRuntimeOnBoot();
    expect(getDesktopRuntime('container')?.kind).toBe('container');
    expect(getContainerDesktopRuntime()).toBe(getDesktopRuntimeForLiveView('container'));
  });

  it('a stale desktopRuntime=firecracker still resolves to the container runtime', async () => {
    cfg.desktopRuntime = 'firecracker';
    await registerContainerDesktopRuntimeOnBoot();
    expect(getActiveDesktopRuntime().kind).toBe('container');
  });

  it('resolves the active runtime for the computer tool', () => {
    const container = getActiveDesktopRuntime();
    expect(container.kind).toBe('container');
    // Agent-side: the tracked wrapper, not the raw runtime the live view uses.
    expect(container).toBe(getDesktopRuntime('container'));
    expect(container).not.toBe(getDesktopRuntimeForLiveView('container'));
  });
});
