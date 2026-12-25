/**
 * The dev-server bring-up. The commands really run, in bash on this machine
 * with the state directory and gateway port moved, against small Node
 * fixtures; only docker is a stand-in script.
 */
import { spawn } from 'child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENVIRONMENT_GATEWAY_SCRIPT } from './environment-gateway-script.js';
import {
  ENVIRONMENT_GATEWAY_PORT,
  buildEnvironmentPhases,
  environmentBringupLimitMs,
  environmentDiagnosticsCommand,
  environmentTeardownCommand,
  isInfrastructureBringupError,
  runEnvironmentBringup,
  type EnvironmentExec,
} from './runner-environment.js';
import {
  ENVIRONMENT_PREVIEW_MOUNT as MOUNT,
  type DevServerEnvironmentSpec,
} from './runner-environment-dev-server.js';

const MIN = 60_000;
const SPEC: DevServerEnvironmentSpec = {
  kind: 'dev_server',
  composeProject: 'qa-x',
  startCommand: 'npm run dev',
  ports: [{ port: 3000, label: 'web' }],
  health: '/',
};
const TWO_PORTS = { ...SPEC, ports: [...SPEC.ports, { port: 8000, label: 'api' }] };

describe('phases', () => {
  it('runs packages, build and seed before the start command, from cwd', () => {
    const phases = buildEnvironmentPhases({
      ...SPEC,
      cwd: "it's/web",
      aptPackages: ['imagemagick'],
      buildCommand: 'npm ci',
      seedCommand: 'npm run seed',
    });
    expect(phases.map((p) => p.name)).toEqual([
      'environment gateway',
      'system packages',
      'build command',
      'seed command',
      'start command',
    ]);
    expect(phases[2].run).toContain(`cd -- 'it'\\''s/web'\nexec sh -c 'npm ci'`);
    expect(buildEnvironmentPhases(SPEC)).toHaveLength(2);
  });

  it('allows for a cold boot in the deadline', () => {
    const phases = buildEnvironmentPhases(SPEC).reduce((sum, p) => sum + p.deadlineMs, 0);
    expect(environmentBringupLimitMs(SPEC)).toBe(phases + 30 * MIN + 5 * MIN);
    expect(environmentBringupLimitMs({ ...SPEC, healthTimeoutMs: 40 * MIN })).toBe(
      phases + 40 * MIN + 40 * MIN,
    );
  });
});

describe('waiting for the app', () => {
  /** `probe` answers each poll: exit marker, health status, then the other ports. */
  async function wait(
    spec: DevServerEnvironmentSpec,
    probe: (minute: number) => string | null,
  ): Promise<{ error?: string; minutes: number; runs: string[] }> {
    let t = 0;
    const runs: string[] = [];
    const exec: EnvironmentExec = async (run) => {
      runs.push(run);
      if (!run.includes('%{http_code}')) return { exitCode: 0, stdout: '' };
      const out = probe(t / MIN);
      return out === null ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: out };
    };
    const res = await runEnvironmentBringup({
      spec,
      env: {},
      exec,
      log: () => {},
      now: () => t,
      sleep: async (ms) => void (t += ms),
      healthPollMs: MIN,
    });
    return { ...(res.ok ? {} : { error: res.error }), minutes: t / MIN, runs };
  }

  it('gives a cold boot 30 minutes, then the ready timeout from the first answer', async () => {
    const slow = await wait(SPEC, (m) => (m < 28 ? '-\n502' : m < 32 ? '-\n503' : '-\n302'));
    expect(slow).toMatchObject({ minutes: 32 });
    expect(slow.error).toBeUndefined();
    const never = await wait(SPEC, () => '-\n502');
    expect(never).toMatchObject({
      minutes: 30,
      error: 'Nothing answered on web:3000/ within 30 min.',
    });
    const broken = await wait(SPEC, () => '-\n500');
    expect(broken.minutes).toBe(5);
    expect(broken.error).toMatch(/did not become healthy within 300s .*HTTP 500/);
  });

  it('fails as soon as the start command exits, whatever its code', async () => {
    const res = await wait(SPEC, (m) => (m < 2 ? '-\n502' : '0\n502'));
    expect(res.minutes).toBe(2);
    expect(res.error).toMatch(/exited \(code 0\) before the app was ready/);
    expect(isInfrastructureBringupError(res.error)).toBe(false);
    expect(res.runs.at(-1)).toBe(environmentDiagnosticsCommand(SPEC));
  });

  it('is ready only once every port answers', async () => {
    const ok = await wait(TWO_PORTS, (m) => (m < 3 ? '-\n200\n000' : '-\n200\n404'));
    expect(ok).toMatchObject({ minutes: 3 });
    expect(ok.error).toBeUndefined();
    const missing = await wait(TWO_PORTS, () => '-\n200\n000');
    expect(missing.error).toBe('web:3000/ is healthy, but nothing answers HTTP on api:8000.');
  });

  it('gives up on a container that no longer runs commands, and does not blame the app', async () => {
    const res = await wait(SPEC, (m) => (m < 1 ? '-\n502' : null));
    expect(res.minutes).toBe(5);
    expect(isInfrastructureBringupError(res.error)).toBe(true);
  });
});

it('a gateway that does not start is infrastructure', async () => {
  const exec: EnvironmentExec = async () => ({ exitCode: 1, stdout: '' });
  const res = await runEnvironmentBringup({ spec: SPEC, env: {}, exec, log: () => {} });
  expect(!res.ok && isInfrastructureBringupError(res.error)).toBe(true);
});

it('tears down with the stop command, never with the compose defaults', () => {
  expect(environmentTeardownCommand(SPEC)).toBe('true');
  expect(environmentTeardownCommand({ ...SPEC, stopCommand: 'make stop' })).toContain('make stop');
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** Listens on 127.0.0.1 only, like many dev servers. */
const APP = `
const http = require('http');
const name = process.argv[2];
const port = Number(process.argv[3] || process.env.PORT);
console.log(name + ' starting NODE_ENV=' + process.env.NODE_ENV);
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/page') {
    res.setHeader('content-type', 'text/html');
    return res.end('<html><head><base href="/"><title>' + name + '</title></head></html>');
  }
  if (url.pathname === '/away') {
    res.writeHead(302, { location: url.searchParams.get('to') });
    return res.end();
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, url: req.url, method: req.method, host: req.headers.host,
      origin: req.headers.origin, body }));
  });
});
server.on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nupgrade: x\\r\\nconnection: Upgrade\\r\\n\\r\\n');
  socket.end(name + ' ' + req.url);
});
setTimeout(() => server.listen(port, '127.0.0.1'), 200);
`;

// `setsid` and /proc: the runner image is Linux.
describe.skipIf(process.platform !== 'linux')('real commands', () => {
  let root: string;
  let gateway: number;
  let web: number;
  let api: number;
  let log: string[];

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'dev-env-'));
    mkdirSync(path.join(root, 'repo/sub'), { recursive: true });
    mkdirSync(path.join(root, 'bin'));
    writeFileSync(path.join(root, 'app.cjs'), APP);
    // `docker compose up` serves the app on the published port; anything else prints nothing.
    writeFileSync(
      path.join(root, 'bin/docker'),
      `#!/bin/sh\n[ "$1 $2" = "compose up" ] && exec node ${root}/app.cjs compose "$AGENT_HUB_HOST_PORT"\nexit 0\n`,
    );
    chmodSync(path.join(root, 'bin/docker'), 0o755);
    [gateway, web, api] = [await freePort(), await freePort(), await freePort()];
    log = [];
  });

  afterEach(() => {
    // Everything started mentions the temp dir on its command line. Two passes:
    // the gateway loop can respawn its child in between.
    for (let pass = 0; pass < 2; pass++) {
      for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
        try {
          if (
            Number(pid) !== process.pid &&
            readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(root)
          ) {
            process.kill(Number(pid), 'SIGKILL');
          }
        } catch {
          // Already gone.
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  const local = (run: string) =>
    run
      .replaceAll('/tmp/agent-hub-dev-server', `${root}/state`)
      .replaceAll('/tmp/agent-hub-prenv', `${root}/prenv`)
      .replaceAll(String(ENVIRONMENT_GATEWAY_PORT), String(gateway));

  const exec: EnvironmentExec = (run, opts) =>
    new Promise((resolve) => {
      const child = spawn('bash', ['-euo', 'pipefail', '-c', local(run)], {
        cwd: path.join(root, 'repo'),
        env: { HOME: root, PATH: `${root}/bin:${process.env.PATH}`, ...opts.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d;
        if (!opts.quiet) log.push(String(d));
      });
      child.stderr.on('data', (d: Buffer) => {
        if (!opts.quiet) log.push(String(d));
      });
      child.on('close', (exitCode) => resolve({ exitCode, stdout }));
    });

  const boot = (over: Partial<DevServerEnvironmentSpec>) =>
    runEnvironmentBringup({
      spec: { ...SPEC, ports: [{ port: web, label: 'web' }], ...over },
      env: { PORT: String(web), AGENT_HUB_HOST_PORT: String(web) },
      exec,
      log: (l) => log.push(`${l}\n`),
      healthPollMs: 100,
    });

  /** Through the gateway, as the browser sends it. */
  const get = (p: string, init: { method?: string; body?: string; headers?: object } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gateway,
            path: p,
            method: init.method,
            headers: { host: '10.0.3.4:49153', ...init.headers },
          },
          (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
          },
        );
        req.on('error', reject);
        req.end(init.body);
      },
    );

  it('one port: builds, seeds, keeps the app running, and serves it unchanged at /', async () => {
    const res = await boot({
      cwd: 'sub',
      buildCommand: 'echo "built $NODE_ENV" > out.txt && echo building',
      seedCommand: 'cat out.txt && echo seeded >> out.txt',
      startCommand: `cat out.txt; exec node ${root}/app.cjs web`,
    });
    expect(res).toEqual({ ok: true });
    const text = log.join('');
    expect(text).toContain('building');
    expect(text).toContain('seeded');
    expect(text).toContain('web starting NODE_ENV=development');
    expect(readFileSync(path.join(root, 'repo/sub/out.txt'), 'utf8')).toBe(
      'built development\nseeded\n',
    );

    const echo = await get('/a?b=1', {
      method: 'POST',
      body: 'hi',
      headers: { origin: 'http://10.0.3.4:49153' },
    });
    expect(JSON.parse(echo.body)).toEqual({
      name: 'web',
      url: '/a?b=1',
      method: 'POST',
      host: `localhost:${web}`,
      origin: `http://localhost:${web}`,
      body: 'hi',
    });
    const foreign = await get('/', { headers: { origin: 'https://evil.example' } });
    expect(JSON.parse(foreign.body).origin).toBe('https://evil.example');
    expect((await get('/page')).body).toContain('<base href="/">');
    // Without other ports the documented address is just another path of the app.
    expect(JSON.parse((await get(`${MOUNT}/p/${web}/x`)).body).url).toBe(`${MOUNT}/p/${web}/x`);
    const away = await get(`/away?to=http://localhost:${web}/next%3Fq=1`);
    expect(away.headers.location).toBe('/next?q=1');
  }, 30_000);

  it('two ports: one origin, with the address the setup skill documents', async () => {
    const res = await boot({
      ports: [
        { port: web, label: 'web' },
        { port: api, label: 'api' },
      ],
      startCommand: `node ${root}/app.cjs api ${api} & exec node ${root}/app.cjs web`,
    });
    expect(res).toEqual({ ok: true });

    const page = await get('/page', { headers: { 'accept-encoding': 'gzip' } });
    expect(page.body).toBe(`<html><head><base href="${MOUNT}/"><title>web</title></head></html>`);
    expect(page.headers['content-length']).toBe(String(page.body.length));
    // What the skill's snippet computes from that base.
    const base = new URL(/href="([^"]+)"/.exec(page.body)![1], 'http://10.0.3.4:49153');
    const mount = /^(\/api\/sessions\/[^/]+\/preview\/proxy)\/$/.exec(base.pathname)![1];
    expect(JSON.parse((await get(`${mount}/p/${api}/v1/items?x=1`)).body)).toMatchObject({
      name: 'api',
      url: '/v1/items?x=1',
      host: `localhost:${api}`,
    });

    const name = async (p: string) => JSON.parse((await get(p)).body) as unknown;
    expect(await name('/x')).toMatchObject({ name: 'web', url: '/x' });
    expect(await name(`${MOUNT}/x`)).toMatchObject({ name: 'web', url: '/x' });
    expect(await name(`${MOUNT}/p/${web}`)).toMatchObject({ name: 'web', url: '/' });
    // Only mapped ports: not the gateway's own, nor anything else in there.
    for (const port of [gateway, 22]) expect((await get(`${MOUNT}/p/${port}/`)).status).toBe(404);

    const redirect = async (p: string) => (await get(p)).headers.location;
    const sub = `${MOUNT}/p/${api}`;
    expect(await redirect(`${sub}/away?to=/login`)).toBe(`${sub}/login`);
    expect(await redirect(`/away?to=http://localhost:${api}/docs`)).toBe(`${sub}/docs`);
    expect(await redirect('/away?to=/login')).toBe('/login');
    expect(await redirect('/away?to=https://example.com/')).toBe('https://example.com/');

    const ws = await new Promise<string>((resolve, reject) => {
      const s = net.connect(gateway, '127.0.0.1', () =>
        s.write(`GET ${sub}/live HTTP/1.1\r\nhost: h\r\nconnection: Upgrade\r\nupgrade: x\r\n\r\n`),
      );
      let out = '';
      s.on('data', (d) => (out += d));
      s.on('error', reject);
      s.on('close', () => resolve(out));
    });
    expect(ws).toMatch(/^HTTP\/1.1 101 [\s\S]*api \/live$/);
  }, 30_000);

  it.each(['primary', 'secondary'])(
    'keeps redirects to a %s port 80',
    async (role) => {
      // The gateway alone: a test cannot count on binding port 80 for an app.
      const ports = role === 'primary' ? [80, web] : [web, 80];
      writeFileSync(path.join(root, 'gateway.cjs'), ENVIRONMENT_GATEWAY_SCRIPT);
      const config = JSON.stringify({ listen: gateway, ports, mount: MOUNT });
      spawn('node', [path.join(root, 'gateway.cjs'), config], { stdio: 'ignore' });
      spawn('node', [path.join(root, 'app.cjs'), 'web', String(web)], { stdio: 'ignore' });
      const app = `${MOUNT}/p/${web}`;
      await vi.waitFor(async () => expect((await get(`${app}/x`)).status).toBe(200), 10_000);

      const expected = role === 'primary' ? '/login?a=1' : `${MOUNT}/p/80/login?a=1`;
      for (const host of ['localhost:80', 'localhost', '127.0.0.1']) {
        const to = encodeURIComponent(`http://${host}/login?a=1`);
        expect((await get(`${app}/away?to=${to}`)).headers.location, host).toBe(expected);
      }
      // 443 is not mapped, so an https address is not one of ours.
      const https = encodeURIComponent('https://localhost/login');
      expect((await get(`${app}/away?to=${https}`)).headers.location).toBe(
        'https://localhost/login',
      );
    },
    30_000,
  );

  it('a compose start command publishes on AGENT_HUB_HOST_PORT and stays attached', async () => {
    expect(await boot({ startCommand: 'docker compose up' })).toEqual({ ok: true });
    expect(JSON.parse((await get('/')).body).name).toBe('compose');
    expect(log.join('')).toContain('compose starting');
  }, 30_000);

  it('a failing seed fails the boot with its output, and the app never starts', async () => {
    const res = await boot({
      seedCommand: 'echo "relation users does not exist" >&2; exit 3',
      startCommand: `touch ${root}/started`,
    });
    expect(res).toEqual({ ok: false, error: '"seed command" failed (exit 3).' });
    expect(log.join('')).toContain('relation users does not exist');
    expect(readdirSync(root)).not.toContain('started');
  }, 30_000);

  it('an app that crashes reports its exit code and its last words', async () => {
    const res = await boot({ startCommand: 'echo booting; printf "Error: no config"; exit 7' });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('(code 7)') });
    const text = log.join('');
    expect(text.match(/booting/g)).toHaveLength(1);
    expect(text).toContain('Error: no config');
  }, 30_000);

  it('keeps the newest part of a flood of output', async () => {
    await boot({ startCommand: 'seq 1 5000; exit 1' });
    const lines = log.join('').split('\n');
    expect(lines).toContain('5000');
    expect(lines).not.toContain('100');
    expect(log.join('')).toMatch(/lines of app output left out/);
  }, 30_000);
});
