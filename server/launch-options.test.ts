import './test/setup.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hub = vi.hoisted(() => ({
  second: null as string | null,
  edge: null as object | null,
  problem: null as string | null,
  database: true,
  builds: true,
  host: null as object | null,
}));
vi.mock('./second-hub.js', async (original) => ({
  ...(await original<typeof import('./second-hub.js')>()),
  secondaryHubReason: () => hub.second,
}));
vi.mock('./preview/production-edge-settings.js', async (original) => ({
  ...(await original<typeof import('./preview/production-edge-settings.js')>()),
  publicEdge: () => hub.edge,
}));
vi.mock('./launch-run-platform.js', () => ({
  launchPlatform: { hostingProblem: () => hub.problem },
}));
vi.mock('./preview/production-database-settings.js', async (original) => ({
  ...(await original<typeof import('./preview/production-database-settings.js')>()),
  productionDatabaseSettings: () => ({ enabled: hub.database, service: null }),
}));
vi.mock('./preview/production-pool-settings.js', () => ({
  productionPoolSettings: () => ({ enabled: true, cloud: hub.host && { host: hub.host } }),
}));
vi.mock('./preview/production-environment.js', () => ({ buildsPossible: () => hub.builds }));

const { launchOptions } = await import('./launch-options.js');

afterEach(() => {
  Object.assign(hub, { second: null, edge: null, problem: null, database: true, builds: true });
  hub.host = null;
});

describe('launchOptions', () => {
  it('offers a launch with the sizes of the Hub and what is always asked', () => {
    const options = launchOptions();
    expect(options).toMatchObject({ available: true, reason: null, defaultSize: 'small' });
    expect(options.sizes.map((s) => s.name)).toEqual(['small', 'medium', 'large']);
    expect(options.alwaysAsk.map((k) => k.kind)).toContain('production_deploy');
  });

  it('leaves out a size that fits on no host', () => {
    hub.host = { cpus: 1.75, memoryMib: 7000, diskGib: 80 };
    expect(launchOptions().sizes.map((s) => s.name)).toEqual(['small', 'medium']);
  });

  it.each([
    ['hosting is off', { problem: 'Production hosting is turned off on this Hub.' }, /turned off/],
    ['there is no database service', { database: false }, /database service/],
    ['apps cannot be built', { builds: false }, /runner fleet/],
  ])('offers none while %s', (_name, state, reason) => {
    Object.assign(hub, state);
    const options = launchOptions();
    expect(options.available).toBe(false);
    expect(options.reason).toMatch(reason);
  });

  it('follows the Hub its data is from on a second Hub, which hosts nothing itself', () => {
    Object.assign(hub, { second: 'this Hub is a preview', problem: 'x', database: false });
    expect(launchOptions().available).toBe(false);
    hub.edge = { appsBase: 'example-apps.com', ipv4: '192.0.2.1', ipv6: null };
    expect(launchOptions()).toMatchObject({ available: true, reason: null });
  });
});
