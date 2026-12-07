/**
 * Per-user project group labels: set, clear, reorder, isolation between
 * users, visibility, and cleanup when a project is deleted.
 */

import './setup.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import supertest from 'supertest';
import { describe, it, expect, beforeAll } from 'vitest';
import { createProject, getRequest } from './helpers.js';
import type { RouteDeps } from '../types.js';

let request: supertest.Agent;
let appRequest: supertest.Agent;
let p1: string;
let p2: string;
let p3: string;
let privateOther: string;

beforeAll(async () => {
  appRequest = await getRequest();
  const createProjectGroupRoutes = (await import('../routes/project-groups.js')).default;
  const { getProjects, findProject } = await import('../project-model.js');
  const app = express();
  app.use(express.json());
  // Stand-in for the auth middleware: `x-test-user` becomes a signed-in User.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const user = req.header('x-test-user');
    const r = req as unknown as { authUserId?: string; authRole?: string; authUser?: string };
    if (user) {
      r.authUserId = user;
      r.authUser = user;
      r.authRole = 'User';
    }
    next();
  });
  app.use(createProjectGroupRoutes({ getProjects, findProject } as unknown as RouteDeps));
  request = supertest.agent(app);
  p1 = (await createProject({ id: 'pg-alpha', name: 'Alpha' })).id as string;
  p2 = (await createProject({ id: 'pg-beta', name: 'Beta' })).id as string;
  p3 = (await createProject({ id: 'pg-gamma', name: 'Gamma' })).id as string;
  privateOther = (await createProject({ id: 'pg-private', name: 'Private', visibility: 'private' }))
    .id as string;
  const priv = findProject(privateOther);
  if (priv) priv.ownerUserId = 'someone-else';
});

const as = (user: string) => ({ 'x-test-user': user });

describe('/api/me/project-groups', () => {
  it('sets labels, keeps them per user, and orders labels', async () => {
    await request
      .put('/api/me/project-groups')
      .set(as('alice'))
      .send({ projectId: p1, label: '  Work  ' })
      .expect(200);
    await request
      .put('/api/me/project-groups')
      .set(as('alice'))
      .send({ projectId: p2, label: 'Side' })
      .expect(200);
    const res = await request
      .put('/api/me/project-groups')
      .set(as('alice'))
      .send({ projectId: p3, label: 'Work' })
      .expect(200);
    expect(res.body).toEqual({
      labels: ['Work', 'Side'],
      projects: { [p1]: 'Work', [p2]: 'Side', [p3]: 'Work' },
    });

    const bob = await request.get('/api/me/project-groups').set(as('bob')).expect(200);
    expect(bob.body).toEqual({ labels: [], projects: {} });

    const reordered = await request
      .put('/api/me/project-groups')
      .set(as('alice'))
      .send({ labels: ['Side', 'Nope', 'Side'] })
      .expect(200);
    expect(reordered.body.labels).toEqual(['Side', 'Work']);
  });

  it('clears with null or blank labels and drops unused labels from the order', async () => {
    await request
      .put('/api/me/project-groups')
      .set(as('carol'))
      .send({ projectId: p1, label: 'Solo' })
      .expect(200);
    await request
      .put('/api/me/project-groups')
      .set(as('carol'))
      .send({ projectId: p2, label: 'Other' })
      .expect(200);
    await request
      .put('/api/me/project-groups')
      .set(as('carol'))
      .send({ projectId: p1, label: '   ' })
      .expect(200);
    const res = await request
      .put('/api/me/project-groups')
      .set(as('carol'))
      .send({ projectId: p2, label: null })
      .expect(200);
    expect(res.body).toEqual({ labels: [], projects: {} });

    // A label that came back later goes to the end, not its old slot.
    await request
      .put('/api/me/project-groups')
      .set(as('carol'))
      .send({ projectId: p2, label: 'B' })
      .expect(200);
    const again = await request
      .put('/api/me/project-groups')
      .set(as('carol'))
      .send({ projectId: p1, label: 'Solo' })
      .expect(200);
    expect(again.body.labels).toEqual(['B', 'Solo']);
  });

  it('rejects bad bodies and projects the caller cannot see', async () => {
    await request.put('/api/me/project-groups').set(as('dave')).send({}).expect(400);
    await request.put('/api/me/project-groups').set(as('dave')).send({ projectId: p1 }).expect(400);
    await request
      .put('/api/me/project-groups')
      .set(as('dave'))
      .send({ projectId: p1, label: 'x'.repeat(61) })
      .expect(400);
    await request
      .put('/api/me/project-groups')
      .set(as('dave'))
      .send({ projectId: 'pg-missing', label: 'X' })
      .expect(404);
    await request
      .put('/api/me/project-groups')
      .set(as('dave'))
      .send({ projectId: privateOther, label: 'X' })
      .expect(404);
    // The project's owner may label it.
    await request
      .put('/api/me/project-groups')
      .set(as('someone-else'))
      .send({ projectId: privateOther, label: 'Mine' })
      .expect(200);
  });

  it('is mounted on the app, where the local user shares one set of labels', async () => {
    await appRequest
      .put('/api/me/project-groups')
      .send({ projectId: p1, label: 'Desk' })
      .expect(200);
    const res = await appRequest.get('/api/me/project-groups').expect(200);
    expect(res.body.projects[p1]).toBe('Desk');
    expect(res.body.labels).toContain('Desk');
  });

  it('removes label rows when the project is deleted', async () => {
    const id = (await createProject({ id: 'pg-doomed', name: 'Doomed' })).id as string;
    await request
      .put('/api/me/project-groups')
      .set(as('erin'))
      .send({ projectId: id, label: 'Gone' })
      .expect(200);
    await appRequest.delete(`/api/projects/${id}`).expect(204);

    const { getDb } = await import('../db.js');
    const rows = getDb()
      .prepare('SELECT COUNT(*) AS n FROM project_group_labels WHERE project_id = ?')
      .get(id) as { n: number };
    expect(rows.n).toBe(0);
    const order = getDb()
      .prepare('SELECT COUNT(*) AS n FROM project_group_label_order WHERE user_id = ?')
      .get('erin') as { n: number };
    expect(order.n).toBe(0);
  });
});
