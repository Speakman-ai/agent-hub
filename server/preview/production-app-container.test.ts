import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import {
  buildAppContainerArgv,
  buildAppNetworkArgv,
  productionAppLimitArgs,
  type AppContainerOptions,
} from './production-app-container.js';
import {
  DEFAULT_PRODUCTION_APP_SIZE,
  PRODUCTION_APP_SIZES,
  assertWithinAppSize,
  isProductionAppSize,
  listProductionAppSizes,
} from './production-app-size.js';

const POOL = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../ops/terraform/modules/production-pool',
);

const run = (over: Partial<AppContainerOptions> = {}) =>
  buildAppContainerArgv({
    name: 'app-shop',
    network: 'net-shop',
    image: 'shop:abc',
    size: 'small',
    imageVolumes: [],
    ...over,
  });

/** The value after each occurrence of a flag. */
const values = (argv: string[], flag: string) => argv.filter((_, i) => argv[i - 1] === flag);

describe('production app sizes', () => {
  it('defaults to the smallest, listed first', () => {
    expect(listProductionAppSizes()[0].name).toBe(DEFAULT_PRODUCTION_APP_SIZE);
    const cpus = listProductionAppSizes().map((s) => s.cpus);
    expect(cpus).toEqual([...cpus].sort((a, b) => a - b));
    expect(isProductionAppSize('huge')).toBe(false);
    expect(isProductionAppSize('toString')).toBe(false);
  });

  it('holds the containers of one app to its size together', () => {
    const half = { cpus: 0.25, memoryMib: 512, diskGib: 5 };
    expect(() => assertWithinAppSize('small', [half, half])).not.toThrow();
    expect(() => assertWithinAppSize('small', [half, half, half])).toThrow(/more than its size/);
    expect(() => assertWithinAppSize('small', [{ ...half, memoryMib: 0 }])).toThrow(/limit/);
  });
});

describe('buildAppContainerArgv', () => {
  it('caps CPU, memory without swap, disk and processes at the size', () => {
    for (const { name, cpus, memoryMib, diskGib } of listProductionAppSizes()) {
      const argv = run({ size: name });
      const bytes = String(memoryMib * 1024 * 1024);
      expect(values(argv, '--cpus')).toEqual([String(cpus)]);
      expect(values(argv, '--memory')).toEqual([bytes]);
      expect(values(argv, '--memory-swap')).toEqual([bytes]);
      expect(values(argv, '--storage-opt')).toEqual([`size=${diskGib}g`]);
      expect(values(argv, '--pids-limit')).toEqual(['512']);
    }
  });

  it('gives no way to the host', () => {
    const argv = run({ envFile: '/run/shop.env', labels: { app: 'shop' }, command: ['serve'] });
    for (const flag of [
      '--privileged',
      '-v',
      '--volume',
      '--mount',
      '--device',
      '--pid',
      '--ipc',
    ]) {
      expect(argv, flag).not.toContain(flag);
    }
    expect(argv.join(' ')).not.toContain('docker.sock');
    expect(values(argv, '--cap-drop')).toEqual(['ALL']);
    expect(values(argv, '--cap-add')).not.toContain('NET_RAW');
    expect(values(argv, '--cap-add')).not.toContain('SYS_ADMIN');
    expect(values(argv, '--security-opt')).toEqual(['no-new-privileges']);
    expect(argv.slice(-2)).toEqual(['shop:abc', 'serve']);
  });

  it("refuses the host's network, another container's, and names that are flags", () => {
    for (const network of ['host', 'bridge', 'none', 'container:hub', '--privileged']) {
      expect(() => run({ network }), network).toThrow();
    }
    expect(() => run({ image: '--privileged' })).toThrow();
    expect(() => run({ name: '-v' })).toThrow();
  });

  it('puts the volumes an image declares in limited memory, not on the host disk', () => {
    expect(values(run({ imageVolumes: ['/data'] }), '--tmpfs')).toEqual(['/data']);
    expect(() => run({ imageVolumes: ['/data:exec,size=100g'] })).toThrow(/volume path/);
  });

  it('refuses a container that asks for more than the size of its app', () => {
    expect(() => run({ limits: PRODUCTION_APP_SIZES.large })).toThrow(/more than its size/);
  });
});

describe('buildAppNetworkArgv', () => {
  it('turns traffic between containers off unless the app has several of its own', () => {
    const icc = (argv: string[]) => values(argv, '--opt');
    expect(icc(buildAppNetworkArgv({ name: 'net-shop' }))).toEqual([
      'com.docker.network.bridge.enable_icc=false',
    ]);
    expect(icc(buildAppNetworkArgv({ name: 'net-shop', ownContainersTalk: true }))).toEqual([
      'com.docker.network.bridge.enable_icc=true',
    ]);
  });
});

it('the check on a host runs its containers under exactly these limits', () => {
  const script = readFileSync(path.join(POOL, 'host-check.sh'), 'utf8');
  const args = (name: string) =>
    new RegExp(`${name}=\\(([^)]*)\\)`).exec(script)![1].trim().split(/\s+/);
  expect(args('APP_ARGS')).toEqual(productionAppLimitArgs(PRODUCTION_APP_SIZES.small));
  expect(['docker', 'network', 'create', ...args('NETWORK_ARGS'), 'n']).toEqual(
    buildAppNetworkArgv({ name: 'n' }),
  );
});

describe('the port for the edge', () => {
  const publish = { address: '10.0.153.7', port: 20001, containerPort: 3000 };

  it('is bound to the private address, and is the only one', () => {
    expect(values(run({ publish }), '--publish')).toEqual(['10.0.153.7:20001:3000/tcp']);
    expect(run().join(' ')).not.toMatch(/--publish|-p /);
  });

  it.each([
    { address: '0.0.0.0' },
    { address: '' },
    { address: '127.0.0.1' },
    { address: '169.254.169.254' },
    { address: '203.0.113.10' },
    { port: 22 },
    { port: 19999 },
    { port: 30000 },
  ])('is refused as %o', (over) => {
    expect(() => run({ publish: { ...publish, ...over } })).toThrow(/Not a usable address/);
  });
});
