/**
 * The card-creating wrappers must not pass off a deduplicated create as a new
 * card. The server answers 200 with the existing card and says so only in the
 * `X-Agent-Hub-Card-Deduplicated` header.
 * Runs the real scripts against a loopback HTTP server.
 */
import { spawn } from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(__dirname, 'default-skills', 'agent-hub', 'scripts');
const CREATE = 'POST /api/projects/p1/board/cards';

interface Call {
  route: string;
  sessionHeader: string | undefined;
  body: Record<string, unknown> | null;
}

let server: http.Server;
let base: string;
let calls: Call[];
let match: string | null;
let createStatus: number;

beforeEach(async () => {
  calls = [];
  match = null;
  createStatus = 200;
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const route = `${req.method} ${req.url}`;
      calls.push({
        route,
        sessionHeader: req.headers['x-agent-hub-session-id'] as string | undefined,
        body: raw ? JSON.parse(raw) : null,
      });
      res.setHeader('Content-Type', 'application/json');
      if (route === 'GET /api/projects/p1/board') {
        res.end(JSON.stringify({ columns: [{ id: 'col-1', name: 'To Do' }] }));
      } else if (route === CREATE) {
        res.statusCode = createStatus;
        if (match) res.setHeader('X-Agent-Hub-Card-Deduplicated', match);
        res.end(
          JSON.stringify(
            match ? { id: 'old-card', title: 'My "own" card' } : { id: 'new-card', title: 'New' },
          ),
        );
      } else {
        res.end(JSON.stringify({ id: 'new-card', epic_id: 'epic-1' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function run(script: string, args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn('bash', [path.join(SCRIPTS, script), ...args], {
        env: {
          PATH: process.env.PATH || '',
          HOME: os.tmpdir(),
          AGENT_HUB_API_KEY: 'test-key',
          AGENT_HUB_URL: base,
          AGENT_HUB_SESSION_ID: 'sess-1',
          PROJECT_ID: 'p1',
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

const createCall = () => calls.find((c) => c.route === CREATE);

describe.each([
  { script: 'kanban-create-card.sh', args: ['--title', 'New'] },
  { script: 'board.sh', args: ['create', '{"title":"New","columnId":"col-1"}'] },
])('$script card creation', ({ script, args }) => {
  it('prints a new card and exits 0', async () => {
    const r = await run(script, args);
    expect(r).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(r.stdout)).toEqual({ id: 'new-card', title: 'New' });
    expect(createCall()?.sessionHeader).toBe('sess-1');
  });

  it('fails on a session match, naming the card and the unlinked option', async () => {
    match = 'session';
    const r = await run(script, args);
    expect(r).toMatchObject({ status: 3, stdout: '' });
    expect(r.stderr).toContain('no card was created');
    expect(r.stderr).toContain('old-card "My "own" card"');
    expect(r.stderr).toContain('kanban-create-card.sh with --unlinked');
    expect(r.stderr).toContain('"sessionId": null');
  });

  it('fails on a title match and asks for another title, since unlinking cannot help', async () => {
    match = 'title';
    const r = await run(script, args);
    expect(r).toMatchObject({ status: 3, stdout: '' });
    expect(r.stderr).toContain('no card was created');
    expect(r.stderr).toContain('old-card "My "own" card"');
    expect(r.stderr).toContain('different title');
    expect(r.stderr).not.toContain('--unlinked');
  });

  it('fails on a match kind it does not know', async () => {
    match = 'other';
    const r = await run(script, args);
    expect(r).toMatchObject({ status: 3, stdout: '' });
    expect(r.stderr).toContain('no card was created');
  });

  it('still reports an API error as one', async () => {
    createStatus = 404;
    const r = await run(script, args);
    expect(r).toMatchObject({ status: 22, stdout: '' });
    expect(r.stderr).toContain('HTTP 404');
  });
});

describe('kanban-create-card.sh --unlinked', () => {
  it('sends sessionId null and no session header', async () => {
    const r = await run('kanban-create-card.sh', ['--title', 'Follow-up', '--unlinked']);
    expect(r).toMatchObject({ status: 0, stderr: '' });
    expect(createCall()?.sessionHeader).toBeUndefined();
    expect(createCall()?.body).toMatchObject({ title: 'Follow-up', sessionId: null });
    expect(createCall()?.body).not.toHaveProperty('session_id');
  });

  it('refuses to be combined with --session-id', async () => {
    const args = ['--title', 'Follow-up', '--unlinked', '--session-id', 's2'];
    const r = await run('kanban-create-card.sh', args);
    expect(r.status).toBe(2);
    expect(calls).toEqual([]);
  });
});

describe('kanban-create-card.sh --epic-id', () => {
  const args = ['--title', 'New', '--epic-id', 'epic-1'];

  it('links a new card', async () => {
    const r = await run('kanban-create-card.sh', args);
    expect(r.status).toBe(0);
    expect(calls.at(-1)).toMatchObject({
      route: `${CREATE}/new-card/epic`,
      body: { epicId: 'epic-1' },
    });
  });

  it.each(['session', 'title'])('leaves the existing card alone on a %s match', async (kind) => {
    match = kind;
    const r = await run('kanban-create-card.sh', args);
    expect(r.status).toBe(3);
    expect(calls.map((c) => c.route)).toEqual(['GET /api/projects/p1/board', CREATE]);
  });
});
