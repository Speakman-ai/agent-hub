import dns from 'node:dns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autonomy } from '../test/autonomy.js';
import { DeployConfigError, parseDeployConfig, requireHealthAllowed } from './deploy-config.js';
import { environmentToDocument, saveDeploySettings } from './deploy-settings-store.js';
import {
  advanceHealth,
  checkHealth,
  pollHealth,
  publicLookup,
  startHealthProgress,
  type HealthOutcome,
  type HealthSpec,
} from './deploy-health.js';

const yaml = (health: string, origin = 'https://app.example.com') => `
version: 1
environments:
  production:
    origin: ${origin}
    health:
${health
  .split('\n')
  .map((line) => `      ${line}`)
  .join('\n')}
    steps:
      - run: ./deploy.sh
`;
const parse = (health: string, origin?: string) =>
  parseDeployConfig(yaml(health, origin)).environments.get('production')!;

describe('health in deploy.yaml', () => {
  it('takes a path on the origin, with defaults', () => {
    const env = parse('url: /healthz');
    expect(env.health).toEqual({
      url: 'https://app.example.com/healthz',
      status: 200,
      startTimeoutSeconds: 300,
      windowSeconds: 300,
    });
    expect(environmentToDocument(env).health).toEqual({
      url: 'https://app.example.com/healthz',
      status: 200,
      start_timeout_seconds: 300,
      window_seconds: 300,
    });
  });

  it('leaves an environment without one as it was', () => {
    const env = parseDeployConfig(
      'version: 1\nenvironments:\n  dev:\n    steps:\n      - run: x\n',
    ).environments.get('dev')!;
    expect(env).not.toHaveProperty('health');
    expect(environmentToDocument(env)).not.toHaveProperty('health');
  });

  it.each([
    ['url: /x\nstatus: "200"', '"health.status" must be a whole number'],
    ['url: /x\nwindow_seconds: 5', '"health.window_seconds" must be a whole number from 30'],
    ['url: /x\ntimeout: 5', 'unknown key "timeout"'],
    ['status: 200', '"health.url" is required'],
  ])('refuses %j', (health, message) => {
    expect(() => parse(health)).toThrow(message);
  });

  it('takes a public IPv6 address', () => {
    expect(parse('url: "http://[2606:4700::1111]/"').health?.url).toBe('http://[2606:4700::1111]/');
  });

  it.each([
    'http://localhost:3051/api/config',
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://[::]/',
    'http://10.0.0.5/',
    'http://[64:ff9b::a00:1]/',
    'http://[64:ff9b:1::a00:1]/',
    'http://[2002:a00:1::]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::10.0.0.1]/',
    'http://[fe90::1]/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/',
    'http://2130706433/',
    'http://user:pw@app.example.com/',
    'file:///etc/passwd',
  ])('refuses the address %s', (url) => {
    expect(() => parse(`url: "${url}"`)).toThrow(/must be a public http\(s\) address/);
  });

  it('refuses a path on an internal origin', () => {
    expect(() => parse('url: /healthz', 'http://10.1.2.3')).toThrow(/public/);
  });
});

describe('who may have a health check', () => {
  const config = parseDeployConfig(yaml('url: /healthz'));

  it('refuses it on a project created without the option', () => {
    for (const project of [null, {}, { autonomy: null } as never]) {
      expect(() => requireHealthAllowed(project, config)).toThrow(
        'only available in projects created with the self-running option',
      );
    }
    expect(() =>
      saveDeploySettings(
        { id: 'ordinary' },
        {
          production: {
            origin: 'https://a.example.com',
            health: { url: '/x' },
            steps: [{ run: 'x' }],
          },
        },
        null,
        null,
      ),
    ).toThrow(DeployConfigError);
  });

  it('allows it on one created with it, also while it is turned off', () => {
    expect(requireHealthAllowed({ autonomy: autonomy() }, config)).toBe(config);
    expect(requireHealthAllowed({ autonomy: autonomy({ enabled: false }) }, config)).toBe(config);
  });
});

const SPEC: HealthSpec = { status: 200, startTimeoutSeconds: 60, windowSeconds: 120 };

/** Poll every 10 s with the answers of `at(second)`, until there is an outcome. */
function run(at: (second: number) => boolean, spec = SPEC): { outcome: HealthOutcome; at: number } {
  let progress = startHealthProgress(0);
  for (let second = 10; second <= 3600; second += 10) {
    const step = advanceHealth(progress, at(second), spec, second * 1000);
    if (step.outcome !== 'pending') return { outcome: step.outcome, at: second };
    progress = step.progress;
  }
  return { outcome: 'pending', at: 3600 };
}

describe('advanceHealth', () => {
  it('is healthy only after the whole window', () => {
    expect(run(() => true)).toEqual({ outcome: 'healthy', at: 130 });
    expect(run((s) => s > 40)).toEqual({ outcome: 'healthy', at: 170 });
  });

  it('times out when it never came up', () => {
    expect(run(() => false)).toEqual({ outcome: 'timed_out', at: 60 });
  });

  it('is unhealthy once it failed for the timeout after it was up', () => {
    expect(run((s) => s < 50)).toEqual({ outcome: 'unhealthy', at: 110 });
  });

  it('does not end on one failed poll, and starts the window over', () => {
    expect(run((s) => s !== 100)).toEqual({ outcome: 'healthy', at: 230 });
  });

  it('ends an app that never stays up', () => {
    expect(run((s) => s % 50 !== 0)).toEqual({ outcome: 'unhealthy', at: 360 });
  });

  it('does not count time nobody watched', () => {
    let progress = startHealthProgress(0);
    for (const s of [10, 20, 30, 40]) {
      progress = advanceHealth(progress, true, SPEC, s * 1000).progress;
    }
    // The Hub was down for an hour.
    const back = advanceHealth(progress, true, SPEC, 3_640_000);
    expect(back.outcome).toBe('pending');
    expect(back.progress.streakMs).toBe(40_000);
    const down = advanceHealth(
      { ...progress, lastOk: false, streakMs: 20_000 },
      false,
      SPEC,
      3_640_000,
    );
    expect(down.outcome).toBe('pending');
  });
});

describe('asking the target', () => {
  const fetchMock = vi.fn();
  beforeEach(() => vi.stubGlobal('fetch', fetchMock));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('compares the exact status and does not follow redirects', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 302 }));
    const step = await checkHealth('https://app.example.com/', SPEC, startHealthProgress(0), {
      now: () => 10_000,
    });
    expect(step.poll).toEqual({ status: 302, error: null });
    expect(step.progress.lastOk).toBe(false);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  it('never calls an internal address', async () => {
    // Node resolves no name for a literal address, so the lookup never sees these.
    for (const host of [
      '169.254.169.254',
      '10.0.0.1',
      '[64:ff9b::a00:1]',
      '[2002:a00:1::]',
      '[::]',
    ]) {
      expect((await pollHealth(`http://${host}/`)).error, host).toContain('public');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says why there was no answer', async () => {
    fetchMock.mockRejectedValue(
      new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }),
    );
    expect(await pollHealth('https://app.example.com/')).toEqual({
      status: null,
      error: 'ECONNREFUSED',
    });
  });

  const lookup = (addresses: string[]) => {
    vi.spyOn(dns, 'lookup').mockImplementation(((
      _h: string,
      _o: unknown,
      cb: (...a: unknown[]) => void,
    ) =>
      cb(
        null,
        addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
      )) as never);
    return new Promise((resolve) =>
      publicLookup('app.example.com', { all: true }, (err, found) =>
        resolve(err ? err.message : found),
      ),
    );
  };

  it('refuses a public name that points at an internal address', async () => {
    for (const address of [
      '10.0.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '::',
      '::ffff:10.0.0.1',
      '64:ff9b::a00:1',
      'fd00:ec2::254',
    ]) {
      expect(await lookup(['93.184.216.34', address]), address).toBe(
        'app.example.com is not a public address',
      );
    }
    expect(await lookup(['93.184.216.34'])).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });
});
