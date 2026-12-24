import { readFileSync } from 'fs';
import http from 'http';
import net, { type AddressInfo } from 'net';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ALB_IDLE_TIMEOUT_SECONDS,
  applyKeepAliveTimeout,
  keepAliveTimeoutMsFor,
  resolveAlbIdleTimeoutSeconds,
} from './http-keep-alive.js';

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const TF_DIR = join(SERVER_DIR, '..', 'ops', 'terraform');
const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8');

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('load balancer idle timeout contract', () => {
  const tfDefault = Number(
    /variable "alb_idle_timeout" \{[\s\S]*?\n\s*default\s*=\s*(\d+)/.exec(
      read(TF_DIR, 'variables.tf'),
    )?.[1],
  );

  it('keeps connections open longer than the Terraform default ALB idle timeout', () => {
    expect(tfDefault).toBeGreaterThan(0);
    expect(DEFAULT_ALB_IDLE_TIMEOUT_SECONDS).toBe(tfDefault);
    const server = http.createServer();
    applyKeepAliveTimeout(server, resolveAlbIdleTimeoutSeconds(undefined));
    expect(server.keepAliveTimeout).toBeGreaterThan(tfDefault * 1000);
  });

  it('feeds the ALB and both Hub env files from the same variable', () => {
    expect(read(TF_DIR, 'alb.tf')).toMatch(/idle_timeout\s*=\s*var\.alb_idle_timeout\b/);
    const rendered = read(TF_DIR, 'locals-agent-hub.tf').match(
      /"AGENT_HUB_ALB_IDLE_TIMEOUT_SECONDS=\$\{tostring\(var\.alb_idle_timeout\)\}"/g,
    );
    expect(rendered).toHaveLength(2);
  });

  it('is applied to the Hub server from config before it listens', () => {
    const index = read(SERVER_DIR, 'index.ts');
    const applied = index.indexOf('applyKeepAliveTimeout(server, config.albIdleTimeoutSeconds)');
    expect(applied).toBeGreaterThan(index.indexOf('const server = createServer(app)'));
    expect(applied).toBeLessThan(index.indexOf('server.listen('));
    expect(read(SERVER_DIR, 'config.ts')).toContain(
      'process.env.AGENT_HUB_ALB_IDLE_TIMEOUT_SECONDS',
    );
  });
});

describe('resolveAlbIdleTimeoutSeconds', () => {
  it.each([
    ['60', 60],
    [4000, 4000],
    [' 120 ', 120],
  ])('accepts %j', (raw, expected) => {
    expect(resolveAlbIdleTimeoutSeconds(raw)).toBe(expected);
  });

  it.each([undefined, null, '', 'abc', 0, -5, 1.5, 4001, true])('falls back for %j', (raw) => {
    expect(resolveAlbIdleTimeoutSeconds(raw)).toBe(DEFAULT_ALB_IDLE_TIMEOUT_SECONDS);
  });

  it('stays above the load balancer across the whole AWS range', () => {
    for (const s of [1, 60, 300, 4000]) expect(keepAliveTimeoutMsFor(s)).toBeGreaterThan(s * 1000);
  });
});

describe('connection behavior', () => {
  let server: http.Server | undefined;
  let socket: net.Socket | undefined;

  afterEach(async () => {
    socket?.destroy();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = socket = undefined;
  });

  async function connect(s: http.Server) {
    server = s;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const client = net.connect((s.address() as AddressInfo).port, '127.0.0.1');
    socket = client;
    let received = '';
    client.on('data', (chunk) => (received += chunk));
    client.on('error', () => {});
    const exchange = async (request: string, reply: string) => {
      received = '';
      client.write(request);
      await expect.poll(() => received, { timeout: 2000 }).toContain(reply);
      return received;
    };
    return { client, exchange };
  }

  const GET = 'GET / HTTP/1.1\r\nHost: hub\r\n\r\n';

  it('reuses an idle connection past headersTimeout', async () => {
    const s = http.createServer({ connectionsCheckingInterval: 20 }, (_req, res) => res.end('ok'));
    applyKeepAliveTimeout(s, 300);
    s.headersTimeout = 100;
    const { exchange } = await connect(s);
    expect(await exchange(GET, 'ok')).toContain('Keep-Alive: timeout=310');
    await wait(400);
    expect(await exchange(GET, 'ok')).toContain('200 OK');
  });

  it('leaves an upgraded socket open past the keep-alive timeout', async () => {
    const s = http.createServer((_req, res) => res.end('ok'));
    s.keepAliveTimeout = 500;
    s.keepAliveTimeoutBuffer = 0;
    s.on('upgrade', (_req, upgraded) => {
      upgraded.on('error', () => {});
      upgraded.on('end', () => upgraded.destroy());
      upgraded.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n',
      );
      upgraded.on('data', (chunk: Buffer) => upgraded.write(`echo:${chunk}`));
    });
    const { client, exchange } = await connect(s);
    // Upgrade on a connection that already served a request, as a load balancer may do.
    await exchange(GET, 'ok');
    await exchange(
      'GET / HTTP/1.1\r\nHost: hub\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n',
      '101 Switching',
    );
    await wait(1000);
    expect(client.destroyed).toBe(false);
    await exchange('ping', 'echo:ping');
  });
});
