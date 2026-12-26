/**
 * The board, kanban, epic and wiki wrappers switch to `AGENT_HUB_BOARD_URL`
 * when a linked local session sets it, and behave as before when it is unset.
 * Other wrappers keep using `AGENT_HUB_URL`.
 * Runs the real scripts against a loopback HTTP server.
 */
import { spawn } from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(__dirname, 'default-skills', 'agent-hub', 'scripts');

function run(script: string, args: string[], env: Record<string, string>) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn('bash', [path.join(SCRIPTS, script), ...args], {
        env: {
          PATH: process.env.PATH || '',
          HOME: os.tmpdir(),
          AGENT_HUB_API_KEY: 'test-key',
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    },
  );
}

async function withServer(
  reply: (url: string) => { status: number; body: unknown },
  fn: (base: string, seen: string[]) => Promise<void>,
) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const r = reply(req.url || '');
    res.statusCode = r.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(r.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ok = () => ({ status: 200, body: { columns: [], cards: [] } });

describe('board target selection in the agent-hub wrappers', () => {
  it('uses AGENT_HUB_URL and PROJECT_ID when AGENT_HUB_BOARD_URL is unset', async () => {
    await withServer(ok, async (base, seen) => {
      const r = await run('board.sh', ['get'], { AGENT_HUB_URL: base, PROJECT_ID: 'p1' });
      expect(r.status).toBe(0);
      expect(seen).toEqual(['GET /api/projects/p1/board']);
    });
  });

  it('sends board, kanban and wiki calls to the board target when AGENT_HUB_BOARD_URL is set', async () => {
    await withServer(ok, async (local, localSeen) => {
      await withServer(
        (url) =>
          url.includes('/wiki/search')
            ? { status: 200, body: { results: [] } }
            : { status: 200, body: { columns: [], cards: [] } },
        async (proxyBase, proxySeen) => {
          const env = {
            AGENT_HUB_URL: local,
            PROJECT_ID: 'local-acme',
            AGENT_HUB_BOARD_URL: proxyBase,
            AGENT_HUB_BOARD_PROJECT_ID: 'local-acme',
          };
          expect((await run('board.sh', ['get'], env)).status).toBe(0);
          expect((await run('get-board-state.sh', [], env)).status).toBe(0);
          expect((await run('epics.sh', ['list'], env)).status).toBe(0);
          expect((await run('wiki-search.sh', ['deploy'], env)).status).toBe(0);
          expect(proxySeen).toEqual([
            'GET /api/projects/local-acme/board',
            'GET /api/projects/local-acme/board',
            'GET /api/projects/local-acme/board/epics',
            'GET /api/projects/local-acme/wiki/search?q=deploy&mode=hybrid',
          ]);
          expect(localSeen).toEqual([]);

          // ah-api.sh itself (and every non-board wrapper) stays local.
          expect((await run('ah-api.sh', ['GET', '/api/health'], env)).status).toBe(0);
          expect(localSeen).toEqual(['GET /api/health']);
        },
      );
    });
  });

  it('epics.sh records, lists and releases an epic manager hold', async () => {
    await withServer(ok, async (base, seen) => {
      const env = { AGENT_HUB_URL: base, PROJECT_ID: 'p1' };
      const question = 'Build "phase 5"?';
      expect((await run('epics.sh', ['hold', 'e1', 'phase', 'ph1', question], env)).status).toBe(0);
      expect((await run('epics.sh', ['holds', 'e1'], env)).status).toBe(0);
      expect((await run('epics.sh', ['release', 'e1', 'h1'], env)).status).toBe(0);
      expect((await run('epics.sh', ['hold', 'e1', 'column', 'x', question], env)).status).toBe(2);
      expect(seen).toEqual([
        'POST /api/projects/p1/board/epics/e1/holds',
        'GET /api/projects/p1/board/epics/e1/holds',
        'DELETE /api/projects/p1/board/epics/e1/holds/h1',
      ]);
    });
  });

  it('sends notes.sh reads to the board target in a linked session and stays local otherwise', async () => {
    await withServer(
      () => ({ status: 200, body: [] }),
      async (proxyBase, proxySeen) => {
        const env = {
          AGENT_HUB_URL: 'http://127.0.0.1:9',
          PROJECT_ID: 'local-acme',
          AGENT_HUB_BOARD_URL: proxyBase,
          AGENT_HUB_BOARD_PROJECT_ID: 'local-acme',
        };
        expect((await run('notes.sh', ['list', 'paycom hires'], env)).status).toBe(0);
        expect((await run('notes.sh', ['read', 'n1'], env)).status).toBe(0);
        expect((await run('notes.sh', ['memory'], env)).status).toBe(0);
        expect(proxySeen).toEqual([
          'GET /api/projects/local-acme/notes?q=paycom%20hires',
          'GET /api/projects/local-acme/notes/n1',
          'GET /api/projects/local-acme/memory',
        ]);
      },
    );
    await withServer(
      () => ({ status: 200, body: [] }),
      async (base, seen) => {
        const r = await run('notes.sh', ['list'], { AGENT_HUB_URL: base, PROJECT_ID: 'p1' });
        expect(r.status).toBe(0);
        expect(seen).toEqual(['GET /api/projects/p1/notes']);
      },
    );
  });

  it('prints the gateway reason when the Hub is offline', async () => {
    await withServer(
      () => ({
        status: 502,
        body: { error: 'Hub offline: hub.example.com', code: 'hub_offline' },
      }),
      async (proxyBase) => {
        const r = await run('board.sh', ['list'], {
          PROJECT_ID: 'local-acme',
          AGENT_HUB_BOARD_URL: proxyBase,
        });
        expect(r.status).not.toBe(0);
        expect(r.stderr.split('\n')[0]).toBe('ah_api: Hub offline: hub.example.com');
      },
    );
  });

  it('does not print a proxy line for the same body when not in proxy mode', async () => {
    await withServer(
      () => ({
        status: 502,
        body: { error: 'Hub offline: x', code: 'hub_offline' },
      }),
      async (base) => {
        const r = await run('board.sh', ['list'], { AGENT_HUB_URL: base, PROJECT_ID: 'p1' });
        expect(r.status).not.toBe(0);
        expect(r.stderr.split('\n')[0]).toBe(
          'ah_api: HTTP 502 on GET /api/projects/p1/board/cards',
        );
      },
    );
  });

  it('refuses wiki file uploads in a linked session', async () => {
    const r = await run('wiki.sh', ['files'], {
      PROJECT_ID: 'local-acme',
      AGENT_HUB_BOARD_URL: 'http://127.0.0.1:9',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('not reachable from a session linked to a remote Hub');
  });
});
