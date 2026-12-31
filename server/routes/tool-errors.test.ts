import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { configureToolErrorSink } from '../tool-errors.js';
import { insertToolError } from '../tool-errors-store.js';
import createToolErrorRoutes from './tool-errors.js';

vi.mock('../project-model.js', () => ({
  findProject: (id: string) => (id === 'p' ? { id, agents: [{ id: 'dev' }] } : null),
  findAgent: (id: string) => ({ project: { id: id === 'dev' ? 'p' : 'other' } }),
}));
const workspace = mkdtempSync(path.join(tmpdir(), 'tool-error-route-'));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));
const app = express();
app.use(express.json());
app.get('/api/projects/p', (_req, res) => res.json({ id: 'p', ahw: workspace }));
app.use(createToolErrorRoutes());
const endpoint = '/api/projects/p/tool-errors';
const line = 'TOOL_ERROR | 2026-11-30T01:02:03Z | Bash | npm test | exit 1 | failure';
const rows = () => getDb().prepare('SELECT * FROM tool_errors').all();
beforeEach(() => {
  getDb().exec('DELETE FROM tool_errors; DELETE FROM sessions');
  getStmts().createSession.run('s', 'dev', 'test', 'claude', 'model', 0, 0, 1);
  getStmts().createSession.run('foreign', 'other-dev', 'test', 'claude', 'model', 0, 0, 1);
  configureToolErrorSink((row) => insertToolError(getDb(), row));
});

describe('tool error ingestion', () => {
  it('stores legacy lines with header attribution, without re-logging, and deduplicates retries', async () => {
    const error = vi.spyOn(console, 'error');
    const body = { id: randomUUID(), line };
    try {
      for (let i = 0; i < 2; i++) {
        await request(app)
          .post(endpoint)
          .set('X-Agent-Hub-Session-Id', 's')
          .send(body)
          .expect(200, { id: body.id });
      }
      expect(rows()).toEqual([
        expect.objectContaining({
          ...{ project_id: 'p', session_id: 's', agent_id: 'dev', reported_by: 'agent' },
        }),
      ]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
  it('prefers explicit v2 session metadata to the caller header', async () => {
    await request(app)
      .post(endpoint)
      .set('X-Agent-Hub-Session-Id', 'foreign')
      .send({ id: randomUUID(), line: `${line} | {"v":2,"session":"s","sev":"soft"}` })
      .expect(200);
    expect(rows()).toEqual([expect.objectContaining({ session_id: 's', severity: 'soft' })]);
  });
  it.each([
    { line: 'invalid' },
    { line: `${line} | {"v":2,"session":"foreign"}` },
    { line: `${line} | {"v":2,"agent":"other-dev"}` },
    { line: `${line} | {"v":2,"session":"missing"}` },
  ])('rejects invalid records or cross-project linkage', async (body) => {
    await request(app)
      .post(endpoint)
      .send({ id: randomUUID(), ...body })
      .expect(400);
    expect(rows()).toHaveLength(0);
  });
  it('rejects invalid ids and missing projects', async () => {
    await request(app).post(endpoint).send({ id: 'bad', line }).expect(400);
    await request(app)
      .post('/api/projects/missing/tool-errors')
      .send({ id: randomUUID(), line })
      .expect(404);
  });
  it('reports a failed write without recursively logging it', async () => {
    configureToolErrorSink(() => {
      throw new Error('disk full');
    });
    await request(app).post(endpoint).send({ id: randomUUID(), line }).expect(503);
  });
  it.each(['v1', 'v2', 'unavailable'])(
    'preserves shell CLI, stdout and daily note with %s persistence',
    async (mode) => {
      if (mode === 'unavailable')
        configureToolErrorSink(() => {
          throw new Error('disk full');
        });
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      try {
        const address = server.address() as { port: number };
        const args = [
          '--tool',
          'Bash',
          '--action',
          'npm test',
          '--exit',
          'exit 1',
          '--summary',
          'shell failure',
        ];
        if (mode === 'v2') args.push('--sev', 'soft', '--tag', 'a | b', '--session-id', 's');
        const { stdout, stderr } = await promisify(execFile)(
          'bash',
          [path.resolve('default-skills/agent-hub/scripts/log-tool-error.sh'), ...args],
          {
            env: {
              ...process.env,
              PROJECT_ID: 'p',
              AGENT_HUB_SESSION_ID: 's',
              AGENT_HUB_URL: `http://127.0.0.1:${address.port}`,
              AGENT_HUB_API_KEY: '',
            },
          },
        );
        expect(stdout.trim()).toMatch(
          /^TOOL_ERROR \| .* \| Bash \| npm test \| exit 1 \| shell failure/,
        );
        if (mode !== 'v2') expect(stdout.trim().split(' | ')).toHaveLength(6);
        const note = readdirSync(path.join(workspace, 'memory'))
          .map((name) => readFileSync(path.join(workspace, 'memory', name), 'utf8'))
          .join('\n');
        expect(note).toContain(stdout.trim());
        expect(note).toMatch(/^## \d{2}:\d{2}$/m);
        expect(rows()).toHaveLength(mode === 'unavailable' ? 0 : 1);
        if (mode === 'unavailable') expect(stderr).toContain('daily note retained');
        else {
          expect(stderr).toBe('');
          expect(rows()[0]).toMatchObject({
            session_id: 's',
            agent_id: 'dev',
            severity: mode === 'v2' ? 'soft' : 'blocked',
          });
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});
