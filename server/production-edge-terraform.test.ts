/**
 * The production edge as written in Terraform, and its sync script against a fake Hub
 * and a fake Caddy. `ops/terraform/tests/production-edge.tftest.hcl` plans it against
 * mocked providers.
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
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
  let asked: string[];
  let refused: any[];
  let loads: string[];
  let caddyStatus: number;

  const text = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString())).on('end', () => resolve(body));
    });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'edge-sync-'));
    [asked, refused, loads, caddyStatus] = [[], [], [], 200];
    hub = http.createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer hush') return res.writeHead(401).end();
      if (req.url === '/api/production-edge/refused') {
        refused.push(JSON.parse(await text(req)));
        return res.writeHead(204).end();
      }
      const loaded = String(req.headers['if-none-match']).replaceAll('"', '');
      asked.push(loaded);
      const { status, version, body } = answer(loaded);
      if (status === 304) await new Promise((r) => setTimeout(r, 50));
      res.writeHead(status, version ? { ETag: `"${version}"` } : {}).end(body);
    });
    caddy = http.createServer(async (req, res) => {
      loads.push(`${req.method} ${req.url} ${await text(req)}`);
      res.writeHead(caddyStatus).end(caddyStatus === 200 ? '' : '{"error":"unknown module"}');
    });
    await new Promise<void>((r) => hub.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => caddy.listen(path.join(dir, 'admin.sock'), () => r()));
    writeFileSync(
      path.join(dir, 'env'),
      `EDGE_HUB_URL='http://127.0.0.1:${(hub.address() as AddressInfo).port}'\n`,
    );
  });
  afterEach(async () => {
    script?.kill('SIGKILL');
    hub.closeAllConnections();
    hub.close();
    caddy.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = () => {
    script = spawn('bash', [SYNC], {
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH,
        TMPDIR: dir,
        EDGE_ENV_FILE: path.join(dir, 'env'),
        EDGE_SOCKET: path.join(dir, 'admin.sock'),
        EDGE_TOKEN: 'hush',
        EDGE_RETRY_SECONDS: '0.1',
        EDGE_REFUSED_SECONDS: '0.1',
      },
    });
  };

  it('loads a new configuration, says which one it has, and rides out a Hub that is away', async () => {
    let version = 'aa';
    let away = false;
    answer = (loaded) =>
      away
        ? { status: 502 }
        : loaded === version
          ? { status: 304 }
          : { status: 200, version, body: `{"v":"${version}"}` };
    run();
    await expect.poll(() => asked.at(-1)).toBe('aa');
    expect(asked[0]).toBe('');
    expect(loads).toEqual(['POST /load {"v":"aa"}']);
    away = true;
    await new Promise((r) => setTimeout(r, 400));
    expect(loads).toHaveLength(1);
    [away, version] = [false, 'bb'];
    await expect.poll(() => asked.at(-1), { timeout: 5000 }).toBe('bb');
    expect(loads.at(-1)).toBe('POST /load {"v":"bb"}');
  });

  it('does not take a Caddy that is not up yet for one that refuses', async () => {
    answer = () => ({ status: 200, version: 'dd', body: '{}' });
    await new Promise((r) => caddy.close(r));
    run();
    await expect.poll(() => asked.length, { timeout: 5000 }).toBeGreaterThan(1);
    expect(refused).toEqual([]);
    await new Promise<void>((r) => caddy.listen(path.join(dir, 'admin.sock'), () => r()));
    await expect.poll(() => asked.at(-1), { timeout: 5000 }).toBe('dd');
  });

  it('reports one Caddy refuses, and never says that it has it', async () => {
    caddyStatus = 400;
    answer = () => ({ status: 200, version: 'cc', body: '{}' });
    run();
    await expect.poll(() => refused.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(refused[0]).toEqual({ version: 'cc', error: '{"error":"unknown module"}' });
    expect(new Set(asked)).toEqual(new Set(['']));
  });
});
