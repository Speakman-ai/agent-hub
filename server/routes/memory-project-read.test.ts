/**
 * GET /api/projects/:projectId/memory returns the project's MEMORY.md and its
 * daily notes, so callers that only know the project (a linked desktop
 * session reading through the remote proxy) can read them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

const projects = vi.hoisted(() => new Map<string, { id: string; ahw?: string }>());
vi.mock('../project-model.js', () => ({ findProject: (id: string) => projects.get(id) ?? null }));
vi.mock('../heartbeat.js', () => ({ runWikiMemorySync: vi.fn() }));

import createMemoryRoutes from './memory.js';

describe('GET /api/projects/:projectId/memory', () => {
  let ws: string;
  const app = () => {
    const a = express();
    a.use(createMemoryRoutes());
    return a;
  };

  beforeEach(() => {
    ws = mkdtempSync(path.join(os.tmpdir(), 'project-memory-'));
    writeFileSync(path.join(ws, 'MEMORY.md'), '# Memory\n- Paycom sync runs nightly');
    mkdirSync(path.join(ws, 'memory'));
    writeFileSync(path.join(ws, 'memory', '2026-12-01.md'), 'older');
    writeFileSync(path.join(ws, 'memory', '2026-12-02.md'), 'terminations flow');
    projects.set('acme', { id: 'acme', ahw: ws });
    projects.set('bare', { id: 'bare' });
  });

  afterEach(() => {
    projects.clear();
    rmSync(ws, { recursive: true, force: true });
  });

  it('returns MEMORY.md and daily notes newest first', async () => {
    const res = await supertest(app()).get('/api/projects/acme/memory');
    expect(res.status).toBe(200);
    expect(res.body.memory).toContain('Paycom sync runs nightly');
    expect(res.body.dailyNotes.map((n: { date: string }) => n.date)).toEqual([
      '2026-12-02',
      '2026-12-01',
    ]);
  });

  it('404s an unknown project and 400s one without a workspace', async () => {
    expect((await supertest(app()).get('/api/projects/nope/memory')).status).toBe(404);
    expect((await supertest(app()).get('/api/projects/bare/memory')).status).toBe(400);
  });
});
