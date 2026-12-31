import { describe, expect, it } from 'vitest';
import {
  ProductionPlanError,
  assertProductionPlan,
  checkProductionCompose,
  parseComposeConfig,
  planProductionApp,
  serviceContainerOptions,
  shareAppSize,
  splitEnvironment,
  type BuiltImage,
  type ProductionAppTarget,
} from './production-app-plan.js';
import { buildAppContainerArgv } from './production-app-container.js';
import { PRODUCTION_APP_SIZES } from './production-app-size.js';

const target: ProductionAppTarget = {
  size: 'small',
  service: 'web',
  port: 3000,
  health: '/healthz',
  healthTimeoutMs: 60_000,
};

type Service = Record<string, unknown>;
/** As `docker compose config --format json` prints it. */
const compose = (services: Record<string, Service>, more: Service = {}) => ({
  services,
  networks: { default: { name: 'shop_default', ipam: {} } },
  ...more,
});
const web = (over: Service = {}): Service => ({
  build: { context: '/w' },
  networks: { default: null },
  command: null,
  entrypoint: null,
  ...over,
});
const image = (n: number, over: Partial<BuiltImage> = {}): BuiltImage => ({
  image: `agent-hub-app/x:${n}`,
  volumes: [],
  hasHealthcheck: false,
  ...over,
});
const refusal = (services: Record<string, Service>, more: Service = {}) => {
  try {
    checkProductionCompose(compose(services, more), target);
  } catch (err) {
    expect(err).toBeInstanceOf(ProductionPlanError);
    return (err as Error).message;
  }
  return null;
};

describe('what production refuses in a compose file', () => {
  it.each([
    ['privileged', { privileged: true }, 'privileged'],
    ['the host network', { network_mode: 'host' }, 'network_mode'],
    ["another container's network", { network_mode: 'service:db' }, 'network_mode'],
    ['host processes', { pid: 'host' }, 'pid'],
    ['host memory', { ipc: 'host' }, 'ipc'],
    ['capabilities', { cap_add: ['SYS_ADMIN'] }, 'cap_add'],
    ['devices', { devices: [{ source: '/dev/sda' }] }, 'devices'],
    ['security options', { security_opt: ['seccomp:unconfined'] }, 'security_opt'],
    ['another runtime', { runtime: 'sysbox' }, 'runtime'],
    [
      'the Docker socket',
      { volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/x' }] },
      'the Docker socket',
    ],
    [
      'a host folder',
      { volumes: [{ type: 'bind', source: '/w/src', target: '/app/src' }] },
      'the bind mount /w/src',
    ],
    [
      'a published port',
      { ports: [{ target: 3000, published: '80', protocol: 'tcp' }] },
      'the published host port 80:3000',
    ],
  ])('%s, naming the service and the setting', (_, setting, named) => {
    const message = refusal({ web: web(), worker: web(setting) });
    expect(message).toContain('Service "worker"');
    expect(message).toContain(named);
    expect(message).toMatch(/because/);
  });

  it('a setting it does not know, instead of dropping it', () => {
    expect(refusal({ web: web({ configs: [{ source: 'a' }] }) })).toMatch(
      /"configs".*not supported/,
    );
    expect(refusal({ web: web({ something_new: 1 }) })).toMatch(/"something_new"/);
  });

  it('what it would have to run differently', () => {
    const shared = { volumes: [{ type: 'volume', source: 'files', target: '/files' }] };
    expect(refusal({ web: web(shared), worker: web(shared) })).toMatch(/shared with "web"/);
    expect(refusal({ web: web({ deploy: { replicas: 3 } }) })).toMatch(/more than one copy/);
    expect(refusal({ web: web({ networks: { default: { aliases: ['api'] } } }) })).toMatch(/alias/);
    expect(refusal({ web: web() }, { networks: { lan: { driver: 'macvlan' } } })).toMatch(/"lan"/);
    expect(refusal({ web: web() }, { networks: { lan: { external: true } } })).toMatch(/"lan"/);
    expect(refusal({ api: web() })).toMatch(/no service "web"/);
  });

  it('nothing in an ordinary file', () => {
    expect(
      refusal({
        web: web({
          ports: [{ target: 3000, protocol: 'tcp' }],
          expose: ['3000'],
          restart: 'always',
          privileged: false,
          cap_add: [],
          labels: { a: 'b' },
          healthcheck: { test: ['CMD', 'true'] },
        }),
      }),
    ).toBeNull();
  });
});

describe('sharing one size over the services', () => {
  const none = { cpus: null, memoryMib: null };

  it('never hands out more than the size, however it is split', () => {
    for (const size of ['small', 'medium', 'large'] as const) {
      const total = PRODUCTION_APP_SIZES[size];
      for (let n = 1; n <= 9; n++) {
        for (const first of [none, { cpus: 0.1, memoryMib: 100 }, { cpus: 0.33, memoryMib: 333 }]) {
          const shares = shareAppSize(size, [first, ...Array(n - 1).fill(none)]);
          const sum = (k: 'cpus' | 'memoryMib' | 'diskGib') => shares.reduce((s, x) => s + x[k], 0);
          expect(sum('cpus')).toBeLessThanOrEqual(total.cpus);
          expect(sum('memoryMib')).toBeLessThanOrEqual(total.memoryMib);
          expect(sum('diskGib')).toBeLessThanOrEqual(total.diskGib);
          expect(Math.min(...shares.map((s) => s.cpus))).toBeGreaterThan(0);
        }
      }
    }
  });

  it('gives a service what it asks for and the others an equal part of the rest', () => {
    expect(shareAppSize('small', [none, { cpus: 0.25, memoryMib: 256 }, none])).toEqual([
      { cpus: 0.125, memoryMib: 384, diskGib: 3 },
      { cpus: 0.25, memoryMib: 256, diskGib: 3 },
      { cpus: 0.125, memoryMib: 384, diskGib: 3 },
    ]);
  });

  it('refuses services that ask for more than the app has', () => {
    expect(() => shareAppSize('small', [{ cpus: 2, memoryMib: null }])).toThrow(/more CPU/);
    expect(() => shareAppSize('small', [{ cpus: null, memoryMib: 2048 }])).toThrow(/more memory/);
    expect(() => shareAppSize('small', Array(11).fill(none))).toThrow(/more disk/);
  });
});

describe('planProductionApp', () => {
  const stack = () =>
    planProductionApp(
      compose({
        web: web({
          environment: { DATABASE_URL: 'postgres://db/app', EMPTY: '', UNSET: null, PORT: 3000 },
          entrypoint: ['/bin/sh', '-c'],
          command: ['npm start'],
          depends_on: {
            migrate: { condition: 'service_completed_successfully' },
            db: { condition: 'service_healthy' },
          },
          user: '1000:1000',
          working_dir: '/app',
        }),
        migrate: web({ depends_on: { db: { condition: 'service_healthy' } } }),
        db: {
          image: 'postgres:16',
          volumes: [{ type: 'volume', source: 'data', target: '/var/lib/postgresql/data' }],
          healthcheck: { test: ['CMD-SHELL', 'pg_isready -U app'], interval: '5s', retries: 9 },
          tmpfs: ['/run:size=64m'],
        },
      }),
      target,
      { web: image(0), migrate: image(1), db: image(2, { volumes: ['/var/lib/postgresql/data'] }) },
    );

  it('puts services in starting order and marks the ones that run once', () => {
    const plan = stack();
    expect(plan.services.map((s) => [s.name, s.oneShot])).toEqual([
      ['db', false],
      ['migrate', true],
      ['web', false],
    ]);
  });

  it('says which services keep data that does not last', () => {
    const plan = stack();
    expect(plan.ephemeral).toEqual(['db']);
    expect(plan.services[0]!.memoryPaths).toEqual(['/var/lib/postgresql/data', '/run']);
  });

  it('keeps what a container is started with', () => {
    const plan = stack();
    const app = plan.services.find((s) => s.name === 'web')!;
    expect(app.env).toEqual({ DATABASE_URL: 'postgres://db/app', EMPTY: '', PORT: '3000' });
    const argv = buildAppContainerArgv({
      name: 'a',
      network: 'n',
      ...serviceContainerOptions(plan, app),
    });
    expect(argv.slice(-3)).toEqual(['agent-hub-app/x:0', '-c', 'npm start']);
    expect(argv[argv.indexOf('--entrypoint') + 1]).toBe('/bin/sh');
    expect(argv[argv.indexOf('--network-alias') + 1]).toBe('web');
    expect(argv[argv.indexOf('--user') + 1]).toBe('1000:1000');
    expect(argv[argv.indexOf('--workdir') + 1]).toBe('/app');
    // Values never show in a process list.
    expect(argv.join(' ')).not.toContain('postgres://');
  });

  // The image may have an ENTRYPOINT and CMD of its own, which must not run instead.
  it('runs what replaces a cleared entrypoint, and refuses to fall back to the image default', () => {
    const run = (over: Service) => {
      const plan = planProductionApp(compose({ web: web(over) }), target, { web: image(0) });
      const argv = buildAppContainerArgv({
        name: 'a',
        network: 'n',
        ...serviceContainerOptions(plan, plan.services[0]!),
      });
      const entrypoint = argv.indexOf('--entrypoint');
      return {
        entrypoint: entrypoint < 0 ? null : argv[entrypoint + 1],
        args: argv.slice(argv.indexOf('agent-hub-app/x:0') + 1),
      };
    };
    expect(run({})).toEqual({ entrypoint: null, args: [] });
    expect(run({ command: ['serve'] })).toEqual({ entrypoint: null, args: ['serve'] });
    expect(run({ entrypoint: [], command: ['node', 'a.js'] })).toEqual({
      entrypoint: 'node',
      args: ['a.js'],
    });
    expect(run({ entrypoint: ['node'], command: [] })).toEqual({ entrypoint: 'node', args: [] });
    for (const over of [
      { entrypoint: [] },
      { entrypoint: [], command: [] },
      { entrypoint: [''] },
    ]) {
      expect(refusal({ web: web(over) })).toMatch(/Service "web".*an empty entrypoint/);
    }
    expect(refusal({ web: web({ command: [] }) })).toMatch(/Service "web".*an empty command/);
  });

  it('refuses waiting for the health of a service that has no check', () => {
    const services = {
      web: web({ depends_on: { db: { condition: 'service_healthy' } } }),
      db: { image: 'db' },
    };
    const images = { web: image(0), db: image(1) };
    expect(() => planProductionApp(compose(services), target, images)).toThrow(/healthcheck/);
    images.db.hasHealthcheck = true;
    expect(planProductionApp(compose(services), target, images).services).toHaveLength(2);
  });

  describe('the health check of an image that has its own', () => {
    const own = { hasHealthcheck: true };
    const healthFlags = (healthcheck: unknown, over: Partial<BuiltImage> = own) => {
      const plan = planProductionApp(compose({ web: web({ healthcheck }) }), target, {
        web: image(0, over),
      });
      const received = assertProductionPlan(JSON.parse(JSON.stringify(plan)));
      const argv = buildAppContainerArgv({
        name: 'a',
        network: 'n',
        ...serviceContainerOptions(received, received.services[0]!),
      });
      const isHealth = (a?: string) => /^--(health-|no-healthcheck)/.test(a ?? '');
      return argv.filter(
        (a, i) => isHealth(a) || (isHealth(argv[i - 1]) && argv[i - 1] !== '--no-healthcheck'),
      );
    };

    it.each([
      ['disable', { disable: true }],
      ['disable beside a test', { disable: true, test: ['CMD', 'true'], interval: '5s' }],
      ['NONE', { test: ['NONE'] }],
      ['NONE beside timings', { test: ['NONE'], interval: '5s', retries: 3 }],
    ])('is turned off by %s', (_, healthcheck) => {
      expect(healthFlags(healthcheck)).toEqual(['--no-healthcheck']);
    });

    it('is kept with other timings, also when a test is not named', () => {
      const timings = {
        ...{ interval: '5s', timeout: '2s', start_period: '1m0s', start_interval: '1s' },
        retries: 7,
      };
      const flags = [
        ...['--health-interval', '5s', '--health-timeout', '2s'],
        ...['--health-start-period', '1m0s', '--health-start-interval', '1s'],
        ...['--health-retries', '7'],
      ];
      expect(healthFlags(timings)).toEqual(flags);
      expect(healthFlags({ ...timings, test: [] })).toEqual(flags);
      expect(healthFlags({ retries: 7 })).toEqual(['--health-retries', '7']);
    });

    it('is left alone where compose says nothing', () => {
      for (const nothing of [undefined, null, {}, { disable: false }]) {
        expect(healthFlags(nothing)).toEqual([]);
      }
    });

    it('is replaced by a test of its own', () => {
      expect(healthFlags({ test: ['CMD', 'ready', "it's"] })).toEqual([
        '--health-cmd',
        "'ready' 'it'\\''s'",
      ]);
      expect(healthFlags({ test: 'ready || exit 1' })).toEqual(['--health-cmd', 'ready || exit 1']);
    });

    it.each([
      ['a list', ['CMD-SHELL', 'none'], 'none'],
      ['a string', 'none', 'none'],
      ['a string in capitals', 'NONE', 'NONE'],
      ['a list in capitals', ['CMD-SHELL', 'NONE'], 'NONE'],
      ['a program', ['CMD', 'NONE'], "'NONE'"],
      ['a string with spaces around it', ' NONE ', ' NONE '],
      ['another keyword', 'CMD', 'CMD'],
    ])('is replaced by a command that reads like a keyword, given as %s', (_, test, command) => {
      expect(healthFlags({ test })).toEqual(['--health-cmd', command]);
      expect(healthFlags({ test, retries: 2 })).toEqual([
        ...['--health-cmd', command, '--health-retries', '2'],
      ]);
    });

    it('is not guessed from a form compose does not define', () => {
      const why = (healthcheck: unknown) => refusal({ web: web({ healthcheck }) });
      expect(why({ test: ['curl', 'localhost'] })).toMatch(/Service "web".*begins with "curl"/);
      expect(why({ test: ['none'] })).toMatch(/Service "web".*begins with "none"/);
      expect(why({ test: [' NONE'] })).toMatch(/Service "web".*begins with " NONE"/);
      expect(why({ test: ['cmd', 'true'] })).toMatch(/Service "web".*begins with "cmd"/);
      expect(why({ test: ['CMD-SHELL', 'curl', '-f'] })).toMatch(
        /Service "web".*more than one item after "CMD-SHELL"/,
      );
      expect(why({ test: ['CMD-SHELL'] })).toMatch(/Service "web".*an empty healthcheck/);
      expect(why({ test: '' })).toMatch(/Service "web".*an empty healthcheck/);
      expect(why({ test: ['CMD'] })).toMatch(/Service "web".*an empty healthcheck/);
      expect(why({ test: ['CMD-SHELL', ''] })).toMatch(/Service "web".*an empty healthcheck/);
    });

    it('can be waited for unless it is off, and timings alone are no check', () => {
      const waitFor = (healthcheck: unknown, hasHealthcheck: boolean) => () =>
        planProductionApp(
          compose({
            web: web({ depends_on: { db: { condition: 'service_healthy' } } }),
            db: { image: 'db', healthcheck },
          }),
          target,
          { web: image(0), db: image(1, { hasHealthcheck }) },
        );
      expect(waitFor({ interval: '5s' }, true)).not.toThrow();
      expect(waitFor({ interval: '5s' }, false)).toThrow(/Give "db" a healthcheck/);
      expect(waitFor({ test: 'none' }, false)).not.toThrow();
      expect(waitFor({ test: ['CMD-SHELL', 'none'] }, false)).not.toThrow();
      expect(waitFor({ disable: true }, true)).toThrow(/Give "db" a healthcheck/);
      expect(waitFor({ test: ['NONE'] }, true)).toThrow(/Give "db" a healthcheck/);
    });
  });

  it('refuses a circle, and a front service that others wait to finish', () => {
    const on = (name: string, condition = 'service_started') =>
      web({ depends_on: { [name]: { condition } } });
    const images = { web: image(0), b: image(1) };
    expect(() =>
      planProductionApp(compose({ web: on('b'), b: on('web') }), target, images),
    ).toThrow(/depends on itself/);
    expect(() =>
      planProductionApp(
        compose({ web: web(), b: on('web', 'service_completed_successfully') }),
        target,
        images,
      ),
    ).toThrow(/answers visitors/);
  });

  it('is checked again by whoever receives it', () => {
    const plan = stack();
    expect(assertProductionPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    const change = (fn: (p: typeof plan) => void) => {
      const copy = structuredClone(plan);
      fn(copy);
      return () => assertProductionPlan(copy);
    };
    expect(change((p) => (p.services[0]!.limits = PRODUCTION_APP_SIZES.small))).toThrow(/size/);
    expect(change((p) => (p.services[0]!.image = '--privileged'))).toThrow(/image/);
    expect(change((p) => (p.services[0]!.memoryPaths = ['/x:exec']))).toThrow(/volume path/);
    expect(change((p) => (p.services[0]!.user = '--privileged'))).toThrow(/user/);
    expect(change((p) => p.services.reverse())).toThrow(/depends_on/);
    expect(() => assertProductionPlan(null)).toThrow(ProductionPlanError);
  });
});

it('reads what compose prints, which doubles every dollar sign', () => {
  expect(parseComposeConfig('{"a":"p$$ss$$$$word"}')).toEqual({ a: 'p$ss$$word' });
  expect(parseComposeConfig('{"a":"p$ss"}')).toEqual({ a: 'p$ss' });
  expect(() => parseComposeConfig('nope')).toThrow(ProductionPlanError);
});

it('puts values with a line break past the env file, and refuses names docker reads itself', () => {
  expect(splitEnvironment({ A: '1', KEY: 'a\nb' })).toEqual({
    file: 'A=1\n',
    passed: { KEY: 'a\nb' },
  });
  expect(refusal({ web: web({ environment: { DOCKER_HOST: 'a\nb' } }) })).toMatch(/line break/);
  expect(refusal({ web: web({ environment: { 'A B': '1' } }) })).toMatch(/variable name/);
});
