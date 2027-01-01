/**
 * The production edge as written in Terraform, and its sync script against a fake Hub
 * and a fake Caddy. `ops/terraform/tests/production-edge.tftest.hcl` plans it against
 * mocked providers.
 */
import { spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import http, { type IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path, { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHILD_MAY_INHERIT, childEnvFromHub } from './child-env.js';
import { APP_PORT_RANGE } from './preview/production-app-ports.js';
import { DEFAULT_EDGE_LIMITS } from './preview/production-edge-settings.js';
import { isLiveHubSetting } from './second-hub.js';

const TF = join(dirname(fileURLToPath(import.meta.url)), '..', 'ops', 'terraform');
const read = (rel: string): string => readFileSync(join(TF, rel), 'utf8');
const root = read('production-edge.tf');
const edge = read('modules/production-edge/main.tf');
const userData = read('modules/production-edge/user-data.sh.tftpl');
const SYNC = join(TF, 'modules/production-edge/edge-sync.sh');

function block(src: string, header: string): string {
  const start = src.indexOf(`${header} {`);
  expect(start, `missing ${header}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${header}`);
}
const headers = (src: string) =>
  [...src.matchAll(/^((?:resource|data|module) .*) \{$/gm)].map((m) => m[1]!);

describe('the edge in Terraform', () => {
  it('is off by default, with everything behind the one variable', () => {
    expect(block(root, 'variable "enable_production_edge"')).toMatch(/default\s*=\s*false/);
    expect(headers(root).length).toBeGreaterThan(6);
    for (const header of headers(root)) {
      expect(block(root, header), header).toMatch(/count\s*=\s*var\.enable_production_edge/);
    }
    expect(root).toMatch(/production_edge_hub_env = var\.enable_production_edge \? \[/);
    expect(read('environments/prod/prod.tfvars')).not.toContain('enable_production_edge');
  });

  it('lets visitors in on two ports, and has none for its configuration', () => {
    const ingress = headers(edge).filter((h) => h.includes('ingress_rule'));
    expect(ingress).toHaveLength(2);
    for (const header of ingress) {
      expect(block(edge, header)).toMatch(/for_each\s*=\s*toset\(\["80", "443"\]\)/);
    }
    expect(edge + userData).not.toMatch(/2019/);
  });

  it('opens the hosts to the edge alone, and only on the ports apps have', () => {
    expect(root).toContain(
      `production_app_ports = { from = ${APP_PORT_RANGE.from}, to = ${APP_PORT_RANGE.to} }`,
    );
    const rule = block(
      root,
      'resource "aws_vpc_security_group_ingress_rule" "production_edge_to_apps"',
    );
    expect(rule).toMatch(/referenced_security_group_id = module\.production_edge\[0\]/);
    expect(rule).not.toMatch(/cidr/);
    expect(rule).toMatch(/from_port\s*=\s*local\.production_app_ports\.from/);
    // Before the pool's own rule that denies the VPC.
    for (const name of ['production_edge_to_apps', 'production_edge_app_replies']) {
      const acl = block(root, `resource "aws_network_acl_rule" "${name}"`);
      expect(Number(/rule_number\s*=\s*(\d+)/.exec(acl)![1])).toBeLessThan(100);
      expect(acl).toMatch(/cidr_block\s*=\s*var\.production_edge_subnet_cidr_block/);
    }
  });

  it('reaches nothing else in the VPC, the Hub included', () => {
    for (const name of ['vpc_denied', 'vpc_ipv6_denied']) {
      const rule = block(edge, `resource "aws_network_acl_rule" "${name}"`);
      expect(rule).toMatch(/rule_action\s*=\s*"deny"/);
      expect(rule).toMatch(/for_each\s*=\s*local\.directions/);
    }
    expect(edge).toContain('directions = { in = false, out = true }');
  });

  it('may change one DNS record', () => {
    const iam = block(edge, 'resource "aws_iam_role_policy" "edge"');
    expect(iam).toContain('["_acme-challenge.${var.apps_base}"]');
    expect(iam).toMatch(/RecordTypes"\s*=\s*\["TXT"\]/);
    expect(iam.match(/route53:ChangeResourceRecordSets"/g)).toHaveLength(1);
  });

  it('keeps addresses, certificates and keys when the machine is replaced', () => {
    expect(block(edge, 'resource "aws_eip" "edge"')).toMatch(
      /network_interface\s*=\s*aws_network_interface\.edge\.id/,
    );
    const disk = block(edge, 'resource "aws_ebs_volume" "state"');
    expect(disk).toMatch(/encrypted\s*=\s*true/);
    expect(disk).not.toContain('aws_instance');
    expect(userData).toMatch(/blkid "\$disk" .* \|\| mkfs\.xfs/);
    expect(userData).toContain('AssertPathIsMountPoint=/var/lib/agent-hub-edge');
  });

  it('runs Caddy with no rights on the machine, from the configuration it had last', () => {
    for (const flag of ['--user 1000:1000', '--read-only', '--cap-drop ALL', 'no-new-privileges']) {
      expect(userData).toContain(flag);
    }
    expect(userData).not.toMatch(/docker\.sock|--privileged/);
    expect(readFileSync(join(TF, '..', 'edge', 'Dockerfile'), 'utf8')).toContain('"--resume"');
  });

  it('gives the Hub the limits it would take anyway', () => {
    const fallback = (name: string) =>
      Number(/default\s*=\s*(\d+)/.exec(block(root, `variable "${name}"`))![1]);
    expect({
      appPerSecond: fallback('production_edge_app_requests_per_second'),
      visitorPerSecond: fallback('production_edge_visitor_requests_per_second'),
      maxBodyMb: fallback('production_edge_max_body_mb'),
    }).toEqual(DEFAULT_EDGE_LIMITS);
  });
});

describe('the visit counter', () => {
  const visits = userData.slice(
    userData.indexOf('agent-hub-edge-counter <<'),
    userData.indexOf('agent-hub-edge.service <<'),
  );

  it('has no network, no secret and no disk but for its counts', () => {
    for (const flag of [
      ...['--network none', '--user 1000:1000', '--read-only', '--cap-drop ALL'],
      // Neither swapped out nor dumped, since it holds addresses in memory.
      ...['no-new-privileges', '--ulimit core=0', '--memory 256m --memory-swap 256m'],
    ]) {
      expect(visits).toContain(flag);
    }
    expect([...visits.matchAll(/-v (\S+):/g)].map((m) => m[1])).toEqual([
      '/run/agent-hub-edge-visits',
      '/var/lib/agent-hub-edge/visits',
    ]);
    expect(visits).not.toMatch(/TOKEN|admin\.sock|--privileged/);
  });

  it('can stop without any effect on apps', () => {
    expect(userData).toMatch(/enable --now --no-block agent-hub-edge-counter\.service/);
    const caddy = userData.slice(
      userData.indexOf('agent-hub-edge.service <<'),
      userData.indexOf('agent-hub-edge-sync.service <<'),
    );
    expect(caddy).not.toContain('counter');
  });
});

describe('the script that brings counts to the Hub', () => {
  it('keeps a batch until the Hub has it, and sends nothing twice after that', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'edge-visits-'));
    const file = path.join(dir, 'batch.json');
    const got: string[] = [];
    let status = 502;
    const hub = http.createServer((req, res) => {
      let body = `${req.method} ${req.url} ${req.headers.authorization} `;
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => (got.push(body), res.writeHead(status).end()));
    });
    await new Promise<void>((r) => hub.listen(0, '127.0.0.1', () => r()));
    writeFileSync(file, '{"id":"1"}');
    const env = path.join(dir, 'env');
    const { port } = hub.address() as AddressInfo;
    writeFileSync(env, `EDGE_HUB_URL='http://127.0.0.1:${port}'\n`);
    const script = spawn('bash', [join(TF, 'modules/production-edge/edge-visits.sh')], {
      ...{ stdio: 'ignore', detached: true },
      env: {
        ...{ PATH: process.env.PATH, TMPDIR: dir, EDGE_ENV_FILE: env, EDGE_TOKEN: 'hush' },
        ...{ EDGE_VISITS_DIR: dir, EDGE_VISITS_SECONDS: '0.1' },
      },
    });
    const soon = { timeout: 5000 };
    try {
      await expect.poll(() => got.length, soon).toBeGreaterThan(2);
      expect(existsSync(file)).toBe(true);
      status = 204;
      await expect.poll(() => existsSync(file), soon).toBe(false);
      expect(new Set(got)).toEqual(
        new Set(['POST /api/production-edge/visits Bearer hush {"id":"1"}']),
      );
      const sent = got.length;
      await new Promise((r) => setTimeout(r, 400));
      expect(got).toHaveLength(sent);
      // One the Hub will never take does not hold up the next.
      status = 400;
      writeFileSync(file, 'broken');
      await expect.poll(() => existsSync(file), soon).toBe(false);
    } finally {
      process.kill(-script.pid!, 'SIGKILL');
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('the settings stay with the live Hub', () => {
  const names = [...root.matchAll(/"(AGENT_HUB_PRODUCTION_EDGE_[A-Z0-9_]+)=/g)].map((m) => m[1]!);
  expect(names).toHaveLength(12);
  const env = childEnvFromHub(Object.fromEntries(names.map((n) => [n, 'x'])));
  const inventory = read('locals-agent-hub.tf');
  for (const name of names) {
    expect(isLiveHubSetting(name), name).toBe(true);
    expect(CHILD_MAY_INHERIT, name).not.toHaveProperty(name);
    expect(env, name).not.toHaveProperty(name);
    if (!name.endsWith('_TOKEN')) expect(inventory).toContain(`"${name}"`);
  }
});

describe('the sync script', () => {
  let dir: string;
  let script: ChildProcess;
  let hub: http.Server;
  let caddy: http.Server;
  /** What the Hub answers to each request for a configuration. */
  let answer: (loaded: string) => { status: number; version?: string; body?: string };
  /** Each version the script named, and what Caddy was doing at that moment. */
  let features: string[];
  let asked: Array<{ says: string; runs: string | null; loading: boolean }>;
  let refused: any[];
  let loads: string[];
  let caddyStatus: number;
  /** The configuration Caddy runs, and the one it starts with. */
  let running: any;
  let onDisk: any;
  /** Caddy has one lock for loading a configuration and for reading it. */
  let lock: Promise<unknown>;
  let loading: number;
  /** What a load waits for before it takes effect. */
  let slow: Promise<unknown> | null;
  let readable: boolean;

  const text = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString())).on('end', () => resolve(body));
    });
  const config = (version: string) => ({ status: 200, version, body: `{"@id":"${version}"}` });
  /** A Hub that wants `version()` and has nothing to say to an edge that runs it. */
  const wants = (version: () => string) => (loaded: string) =>
    loaded === version() ? { status: 304 } : config(version());
  const said = () => asked.map((a) => a.says);
  const socket = () => path.join(dir, 'admin.sock');
  const caddyListens = () => new Promise<void>((r) => caddy.listen(socket(), () => r()));
  /** `docker` starts it again, with the configuration it stored last. */
  const restartCaddy = async () => {
    caddy.closeAllConnections();
    await new Promise((r) => caddy.close(r));
    running = onDisk;
    await caddyListens();
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'edge-sync-'));
    [asked, refused, loads, caddyStatus, features] = [[], [], [], 200, []];
    [running, onDisk, lock, loading, slow, readable] = [
      null,
      null,
      Promise.resolve(),
      0,
      null,
      true,
    ];
    hub = http.createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer hush') return res.writeHead(401).end();
      if (req.url === '/api/production-edge/refused') {
        refused.push(JSON.parse(await text(req)));
        return res.writeHead(204).end();
      }
      const says = String(req.headers['if-none-match']).replaceAll('"', '');
      features.push(String(req.headers['x-agent-hub-edge-features']));
      asked.push({ says, runs: running?.['@id'] ?? null, loading: loading > 0 });
      const { status, version, body } = answer(says);
      if (status === 304) await new Promise((r) => setTimeout(r, 50));
      res.writeHead(status, version ? { ETag: `"${version}"` } : {}).end(body);
    });
    // As Caddy 2.11 does it: a load goes on when the client has left, and whoever reads
    // the configuration waits for it.
    caddy = http.createServer(async (req, res) => {
      const body = await text(req);
      const before = lock;
      if (req.method === 'GET') {
        await before;
        return res.writeHead(readable ? 200 : 500).end(`${JSON.stringify(running)}\n`);
      }
      loads.push(`${req.method} ${req.url} ${body}`);
      loading++;
      lock = (async () => {
        await before;
        await slow;
        if (caddyStatus === 200) running = onDisk = JSON.parse(body);
        loading--;
      })();
      await lock;
      res.writeHead(caddyStatus).end(caddyStatus === 200 ? '' : '{"error":"unknown module"}');
    });
    await new Promise<void>((r) => hub.listen(0, '127.0.0.1', () => r()));
    await caddyListens();
    writeFileSync(
      path.join(dir, 'env'),
      `EDGE_HUB_URL='http://127.0.0.1:${(hub.address() as AddressInfo).port}'\n`,
    );
    // A minute of waiting for a load passes in a moment.
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(
      path.join(dir, 'bin/curl'),
      `#!/usr/bin/env bash
if [[ "$*" == */load* ]]; then
  args=()
  for arg in "$@"; do [ "$arg" = 60 ] && arg=0.3; args+=("$arg"); done
  set -- "\${args[@]}"
fi
PATH="\${PATH#*:}" exec curl "$@"
`,
      { mode: 0o755 },
    );
  });
  const kill = () => {
    if (script?.pid && script.exitCode === null) process.kill(-script.pid, 'SIGKILL');
  };
  afterEach(async () => {
    kill();
    hub.closeAllConnections();
    hub.close();
    caddy.closeAllConnections();
    caddy.close();
    rmSync(dir, { recursive: true, force: true });
  });
  /** What `docker image inspect` prints, or null when it fails. */
  const label = (text: string | null) =>
    writeFileSync(
      path.join(dir, 'bin/docker'),
      `#!/usr/bin/env bash\n${text === null ? 'exit 1' : `echo '${text}'`}\n`,
      { mode: 0o755 },
    );
  const run = () => {
    script = spawn('bash', [SYNC], {
      stdio: 'ignore',
      // A group of its own, so that what it started ends with it.
      detached: true,
      env: {
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        TMPDIR: dir,
        EDGE_ENV_FILE: path.join(dir, 'env'),
        EDGE_SOCKET: socket(),
        EDGE_TOKEN: 'hush',
        EDGE_RETRY_SECONDS: '0.1',
        EDGE_REFUSED_SECONDS: '0.1',
        EDGE_SLOW_LOAD_SECONDS: '0.3',
      },
    });
  };
  /** A version was named only while Caddy ran it and nothing was about to change that. */
  const expectHonest = () =>
    expect(asked.filter((a) => a.says && (a.loading || a.says !== a.runs))).toEqual([]);
  const soon = { timeout: 5000 };

  it('loads a new configuration, says which one it has, and rides out a Hub that is away', async () => {
    let version = 'aa';
    let away = false;
    answer = (loaded) => (away ? { status: 502 } : wants(() => version)(loaded));
    run();
    await expect.poll(() => said().at(-1), soon).toBe('aa');
    expect(said()[0]).toBe('');
    expect(loads).toEqual(['POST /load {"@id":"aa"}']);
    away = true;
    await new Promise((r) => setTimeout(r, 400));
    expect(loads).toHaveLength(1);
    [away, version] = [false, 'bb'];
    await expect.poll(() => said().at(-1), soon).toBe('bb');
    expect(loads.at(-1)).toBe('POST /load {"@id":"bb"}');
    expectHonest();
  });

  it('says what its image can do, and when it does not know', async () => {
    answer = wants(() => 'aa');
    for (const [text, said] of [
      ['visits', 'visits'],
      ['', 'none'],
      [null, 'unknown'],
    ] as const) {
      label(text);
      run();
      await expect.poll(() => features.at(-1), soon).toBe(said);
      kill();
    }
  });

  it('never names the version before while a slow load may still take its place', async () => {
    let version = 'aa';
    answer = wants(() => version);
    run();
    await expect.poll(() => said().at(-1), soon).toBe('aa');

    let finish = () => {};
    slow = new Promise<void>((r) => (finish = r));
    version = 'bb';
    await expect.poll(() => loads.length, soon).toBe(2);
    const from = asked.length;
    // The Hub takes the change back while the load goes on.
    version = 'aa';
    await expect.poll(() => asked.length, soon).toBeGreaterThan(from + 1);
    expect(new Set(said().slice(from))).toEqual(new Set(['']));
    expect(loads).toHaveLength(2);

    finish();
    // The slow one took effect. The script says so, and gets the right one again.
    await expect.poll(() => loads.at(-1), soon).toBe('POST /load {"@id":"aa"}');
    await expect.poll(() => said().at(-1), soon).toBe('aa');
    expect(running).toEqual({ '@id': 'aa' });
    expect(said().slice(from)).toContain('bb');
    expectHonest();
  });

  it('says what Caddy runs after Caddy started with an older configuration', async () => {
    let version = 'aa';
    answer = wants(() => version);
    run();
    await expect.poll(() => said().at(-1), soon).toBe('aa');
    const older = onDisk;
    version = 'bb';
    await expect.poll(() => said().at(-1), soon).toBe('bb');
    // Storing it failed, which Caddy only logs.
    onDisk = older;
    const from = asked.length;
    await restartCaddy();
    await expect.poll(() => loads.length, soon).toBe(3);
    expect(said().slice(from)).toContain('aa');
    await expect.poll(() => said().at(-1), soon).toBe('bb');
    expect(running).toEqual({ '@id': 'bb' });
  });

  it('starts again in the middle of a load, and names nothing until that is over', async () => {
    let version = 'aa';
    answer = wants(() => version);
    run();
    await expect.poll(() => said().at(-1), soon).toBe('aa');
    let finish = () => {};
    slow = new Promise<void>((r) => (finish = r));
    version = 'bb';
    await expect.poll(() => loads.length, soon).toBe(2);
    kill();
    version = 'aa';
    const from = asked.length;
    run();
    await new Promise((r) => setTimeout(r, 300));
    expect(said().slice(from).join('')).toBe('');
    finish();
    await expect.poll(() => loads.length, soon).toBe(3);
    await expect.poll(() => said().at(-1), soon).toBe('aa');
    expect(running).toEqual({ '@id': 'aa' });
    expectHonest();
  });

  it('says that it does not know when Caddy cannot be read, and keeps the pace', async () => {
    answer = wants(() => 'aa');
    readable = false;
    run();
    await expect.poll(() => loads.length, soon).toBeGreaterThan(2);
    expect(new Set(said())).toEqual(new Set(['']));
    const from = loads.length;
    await new Promise((r) => setTimeout(r, 500));
    expect(loads.length - from).toBeLessThan(6);
    expect(refused).toEqual([]);
    readable = true;
    await expect.poll(() => said().at(-1), soon).toBe('aa');
  });

  it('names no configuration that is not from the Hub', async () => {
    running = { apps: {} };
    answer = () => ({ status: 200, version: 'aa', body: '{}' });
    run();
    await expect.poll(() => loads.length, soon).toBeGreaterThan(1);
    expect(new Set(said())).toEqual(new Set(['']));
  });

  it('does not take a Caddy that is not up yet for one that refuses', async () => {
    answer = () => config('dd');
    await new Promise((r) => caddy.close(r));
    run();
    await expect.poll(() => asked.length, soon).toBeGreaterThan(1);
    expect(refused).toEqual([]);
    expect(new Set(said())).toEqual(new Set(['']));
    await caddyListens();
    await expect.poll(() => said().at(-1), soon).toBe('dd');
  });

  it('reports one Caddy refuses, and goes on naming the one it runs', async () => {
    let version = 'aa';
    answer = wants(() => version);
    run();
    await expect.poll(() => said().at(-1), soon).toBe('aa');
    [caddyStatus, version] = [400, 'cc'];
    await expect.poll(() => refused.length, soon).toBeGreaterThan(1);
    expect(refused[0]).toEqual({ version: 'cc', error: '{"error":"unknown module"}' });
    expect(said()).not.toContain('cc');
    expect(said().at(-1)).toBe('aa');
    expectHonest();
  });
});
