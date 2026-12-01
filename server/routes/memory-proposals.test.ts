/**
 * Review routes for proposed memory changes: an API key (an agent run) cannot
 * approve a reflector proposal, a signed-in Admin can, and a changed target
 * comes back as 409 `stale` with its current text. No CLI is spawned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type { Role } from '../roles.js';
import createMemoryProposalRoutes from './memory-proposals.js';
import { MEMORY_FILE, mutateMemory } from '../memory-entries.js';
import { recordMemoryProposal } from '../memory-proposals.js';

const PROJECT_ID = 'proj';

describe('memory proposal review routes', () => {
  let ws: string;
  let ids: string[];

  function buildApp(role: Role = 'Admin', personLogin = false) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const r = req as unknown as { authRole?: Role; authUserId?: string };
      r.authRole = role;
      r.authUserId = 'u1';
      if (personLogin) (r as { authViaPersonLogin?: boolean }).authViaPersonLogin = true;
      next();
    });
    const project = { id: PROJECT_ID, name: 'Proj', cwd: ws, ahw: ws };
    const broadcast = vi.fn();
    app.use(
      createMemoryProposalRoutes({
        findProject: (id: string) => (id === PROJECT_ID ? project : null),
        broadcast,
      } as unknown as Parameters<typeof createMemoryProposalRoutes>[0]),
    );
    return { app, broadcast };
  }

  const url = (id: string, action: string) =>
    `/api/projects/${PROJECT_ID}/memory-proposals/${id}/${action}`;
  const memory = () => readFileSync(path.join(ws, MEMORY_FILE), 'utf-8');
  const propose = (delta: unknown) => {
    const res = recordMemoryProposal({
      workspace: ws,
      delta,
      sessionId: 's1',
      shownIds: ids,
      evidence: null,
    });
    if (!res.ok) throw new Error(res.error);
    return res.record.id;
  };

  beforeEach(() => {
    ws = mkdtempSync(path.join(os.tmpdir(), 'memory-proposal-routes-'));
    writeFileSync(path.join(ws, MEMORY_FILE), '## Notes\n- The API runs on port 3051.\n');
    ids = mutateMemory(ws, (store) => store.entries.map((e) => e.id));
  });

  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it('lists pending proposals with the target text', async () => {
    propose({ op: 'update', id: ids[0], text: 'The API runs on port 4000.' });
    const res = await supertest(buildApp('User').app).get(
      `/api/projects/${PROJECT_ID}/memory-proposals`,
    );
    expect(res.status).toBe(200);
    expect(res.body.proposals).toMatchObject([
      { delta: { op: 'update' }, target: { text: 'The API runs on port 3051.' }, stale: false },
    ]);
  });

  it('an API key cannot approve a reflector proposal; a signed-in Admin can', async () => {
    const id = propose({ op: 'add', text: 'Server tests mock the CLI wrapper.' });
    const byKey = await supertest(buildApp('Admin').app)
      .post(url(id, 'approve'))
      .set('x-api-key', 'k');
    expect(byKey.status).toBe(403);
    expect(byKey.body.code).toBe('requires_person');
    expect(memory()).not.toContain('mock the CLI');

    expect((await supertest(buildApp('User', true).app).post(url(id, 'approve'))).status).toBe(403);

    const { app, broadcast } = buildApp('Admin', true);
    const ok = await supertest(app).post(url(id, 'approve'));
    expect(ok.status).toBe(200);
    expect(ok.body.proposal.status).toBe('approved');
    expect(memory()).toContain('Server tests mock the CLI wrapper.');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'skill_improvement_update', kind: 'memory' }),
    );
  });

  it('returns 409 stale with the current text, then applies once confirmed', async () => {
    const id = propose({ op: 'update', id: ids[0], text: 'The API runs on port 4000.' });
    writeFileSync(path.join(ws, MEMORY_FILE), memory().replace('port 3051', 'port 3052'));
    const { app } = buildApp('Admin', true);
    const stale = await supertest(app).post(url(id, 'approve'));
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale', currentText: 'The API runs on port 3052.' });
    const ok = await supertest(app)
      .post(url(id, 'approve'))
      .send({ confirmedTargetText: 'The API runs on port 3052.' });
    expect(ok.status).toBe(200);
    expect(memory()).toContain('port 4000');
  });

  it('an API key Admin may reject', async () => {
    const id = propose({ op: 'add', text: 'Server tests mock the CLI wrapper.' });
    const res = await supertest(buildApp('Admin').app)
      .post(url(id, 'reject'))
      .send({ reason: 'not durable' });
    expect(res.status).toBe(200);
    expect(res.body.proposal).toMatchObject({ status: 'rejected', rejectReason: 'not durable' });
  });
});
