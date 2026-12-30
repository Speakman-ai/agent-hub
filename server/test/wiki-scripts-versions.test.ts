/**
 * `wiki.sh` and `wiki-upsert.sh` against a stub server that keeps versions the way
 * the Hub does: they state the version the session read, and explain a refusal.
 */
import { spawn } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const SCRIPTS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../default-skills/agent-hub/scripts',
);

type StubPage = {
  id: string;
  slug: string;
  content: string;
  version?: number;
  updated_by: string;
  updated_at: string;
};

const PAGE: StubPage = {
  id: 'page-1',
  slug: 'my-page',
  content: '# My Page\n\noriginal\n',
  version: 3,
  updated_by: 'ana',
  updated_at: '2026-01-02 03:04:05',
};

let tmp: string;
let server: http.Server;
let page: StubPage | null;
let calls: { method: string; url: string; body: Record<string, unknown> | null }[];

beforeEach(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'wiki-scripts-'));
  calls = [];
  page = { ...PAGE };
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      calls.push({ method: req.method!, url: req.url!, body });
      const reply = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (req.method === 'POST' && req.url!.endsWith('/wiki')) {
        page = { ...PAGE, id: 'page-new', content: String(body!.content), version: 1 };
        return reply(201, page);
      }
      if (!page) return reply(404, { error: 'Page not found' });
      if (req.url!.endsWith('/versions')) return reply(200, { currentVersion: page.version });
      if (req.method === 'GET') return reply(200, page);
      if (body?.baseVersion !== undefined && body.baseVersion !== page.version) {
        return reply(409, { error: 'Page changed', code: 'version_conflict' });
      }
      if (page.version) page.version++;
      if (typeof body?.content === 'string') page.content = body.content;
      reply(200, page);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

function run(script: string, args: string[], session = 'session-a') {
  const env = {
    ...process.env,
    AGENT_HUB_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    AGENT_HUB_BOARD_URL: '',
    AGENT_HUB_API_KEY: 'k',
    AGENT_HUB_SESSION_ID: session,
    PROJECT_ID: 'proj-x',
    TMPDIR: tmp,
  };
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(path.join(SCRIPTS, script), args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function mdFile(body: string): string {
  const file = path.join(tmp, 'page.md');
  writeFileSync(file, body);
  return file;
}

const upsert = (text = 'mine', ...rest: string[]) =>
  run('wiki-upsert.sh', ['my-page', mdFile(`# My Page\n\n${text}\n`), ...rest]);
const saves = () => calls.filter((c) => c.method !== 'GET');

describe('wiki scripts and page versions', () => {
  it('sends the version the session read, then the one it saved', async () => {
    expect((await run('wiki.sh', ['read', 'my-page'])).status).toBe(0);
    const first = await upsert('one');
    expect(first.status, first.stderr).toBe(0);
    const second = await upsert('two');
    expect(second.status, second.stderr).toBe(0);
    expect(saves().map((c) => [c.method, c.body!.baseVersion])).toEqual([
      ['PUT', 3],
      ['PUT', 4],
    ]);
  });

  it('explains a page that changed after it was read, and saves nothing', async () => {
    await run('wiki.sh', ['read', 'my-page']);
    page!.version = 4;
    page!.content = 'their change';
    const res = await upsert();
    expect(res.status).toBe(22);
    expect(res.stderr).toContain('Somebody else saved this page after you read it');
    expect(res.stderr).toContain('wiki.sh read my-page');
    expect(page!.content).toBe('their change');
  });

  it('refuses to replace a page the session has not read', async () => {
    await run('wiki.sh', ['read', 'my-page'], 'session-b');
    const res = await upsert();
    expect(res.status).toBe(4);
    expect(res.stderr).toMatch(/has not read it.*version 3, saved by ana/);
    expect(saves()).toEqual([]);
  });

  it('refuses to replace a page that was deleted and created again', async () => {
    await run('wiki.sh', ['read', 'my-page']);
    page!.id = 'page-2';
    const res = await upsert();
    expect(res.status).toBe(4);
    expect(res.stderr).toContain('deleted and created again');
    expect(saves()).toEqual([]);
  });

  it('notes a page read through ah-api.sh', async () => {
    await run('ah-api.sh', ['GET', '/api/projects/proj-x/wiki/my-page']);
    expect((await upsert()).status).toBe(0);
    expect(saves()[0]!.body!.baseVersion).toBe(3);
  });

  it('takes --base-version, and rejects one that is not a number', async () => {
    expect((await upsert('x', '--base-version', '2')).status).toBe(22);
    expect((await upsert('x', '--base-version', '3')).status).toBe(0);
    expect((await upsert('x', '--base-version', 'new')).status).toBe(2);
    expect(saves().map((c) => c.body!.baseVersion)).toEqual([2, 3]);
  });

  it('refuses a blank file before any request', async () => {
    const res = await run('wiki-upsert.sh', ['my-page', mdFile(' \n\n')]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('is blank');
    expect(calls).toEqual([]);
  });

  it('creates a missing page and can update it straight after', async () => {
    page = null;
    const created = await upsert('new');
    expect(created.status, created.stderr).toBe(0);
    expect((await upsert('again')).status).toBe(0);
    expect(saves().map((c) => [c.method, c.body!.baseVersion])).toEqual([
      ['POST', undefined],
      ['PUT', 1],
    ]);
  });

  it('saves to a server that has no page versions', async () => {
    delete page!.version;
    const res = await upsert();
    expect(res.status, res.stderr).toBe(0);
    expect(saves()[0]!.body).not.toHaveProperty('baseVersion');
  });

  it('wiki.sh update sends the version too, and keeps one given in the JSON', async () => {
    const unread = await run('wiki.sh', ['update', 'my-page', '{"content":"x"}']);
    expect(unread.status).toBe(4);
    await run('wiki.sh', ['read', 'my-page']);
    await run('wiki.sh', ['update', 'my-page', '{"content":"x"}']);
    await run('wiki.sh', ['update', 'my-page', '{"content":"y","baseVersion":1}']);
    expect(saves().map((c) => c.body!.baseVersion)).toEqual([3, 1]);
  });

  it('lists, reads and restores versions', async () => {
    expect((await run('wiki.sh', ['versions', 'my-page'])).status).toBe(0);
    expect((await run('wiki.sh', ['version', 'my-page', '2'])).status).toBe(0);
    const res = await run('wiki.sh', ['restore', 'my-page', '2']);
    expect(res.status, res.stderr).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.url.split('/wiki/')[1]}`)).toEqual([
      'GET my-page/versions',
      'GET my-page/versions/2',
      'GET my-page/versions',
      'POST my-page/versions/2/restore',
    ]);
    expect(saves()[0]!.body).toEqual({ baseVersion: 3 });
    // The restored text is what the session has now.
    expect((await upsert()).status).toBe(0);
  });

  it('asks for a read when its notes folder is not usable', async () => {
    const uid = process.getuid!();
    mkdirSync(path.join(tmp, 'elsewhere'));
    symlinkSync(path.join(tmp, 'elsewhere'), path.join(tmp, `ah-wiki-${uid}-session-a`));
    expect((await run('wiki.sh', ['read', 'my-page'])).status).toBe(0);
    expect((await upsert()).status).toBe(4);
  });
});
