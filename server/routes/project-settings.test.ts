import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import createProjectRoutes from './projects.js';
import type { Project, RouteDeps } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';

vi.mock('../project-members-store.js', () => ({
  assignedProjectIdsForUser: vi.fn(() => new Set<string>()),
  restrictedProjectIds: vi.fn(() => new Set<string>()),
}));

type Claims = Pick<AuthenticatedRequest, 'authLocalOrgBypass' | 'authUserId' | 'authRole'>;

// Defaults to the desktop app's local-bundle identity, which is what the auth
// middleware stamps in front of these routes there.
function fixture(claims: Claims = { authLocalOrgBypass: true }, extra: Partial<Project> = {}) {
  const project = {
    id: 'local',
    name: 'Local',
    cwd: '/local/repo',
    ahw: '/local/data',
    agents: [],
    ...extra,
  } as unknown as Project;
  const saveProjects = vi.fn();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, claims);
    next();
  });
  app.use(
    createProjectRoutes({
      findProject: (id: string) => (id === project.id ? project : null),
      getProjects: () => [project],
      saveProjects,
      broadcast: vi.fn(),
      config: { dataDir: '/tmp/agent-hub-settings-test' },
    } as unknown as RouteDeps),
  );
  return { app, project, saveProjects };
}

describe('project settings route', () => {
  it('hides a private project from a non-owner even without the app-level gate', async () => {
    const t = fixture(
      { authUserId: 'bob', authRole: 'Owner' },
      { visibility: 'private', ownerUserId: 'alice' },
    );
    for (const url of ['/api/projects/local', '/api/projects/local/settings']) {
      const res = await request(t.app).get(url).expect(404);
      expect(res.body).toEqual({ error: 'Project not found' });
    }
  });

  it('serves a private project to its owner', async () => {
    const t = fixture(
      { authUserId: 'alice', authRole: 'User' },
      { visibility: 'private', ownerUserId: 'alice' },
    );
    await request(t.app).get('/api/projects/local/settings').expect(200);
  });

  it('edits an unlinked project locally through the shared settings handler', async () => {
    const t = fixture();
    await request(t.app).get('/api/projects/local/settings').expect(200);
    const res = await request(t.app)
      .patch('/api/projects/local/settings')
      .send({ name: 'Renamed', awsEnabled: true })
      .expect(200);
    expect(res.body).toMatchObject({ name: 'Renamed', awsEnabled: true, cwd: '/local/repo' });
    expect(t.project.name).toBe('Renamed');
    expect(t.saveProjects).toHaveBeenCalledOnce();
  });
  it('rejects local-only fields before applying any settings', async () => {
    const t = fixture();
    await request(t.app)
      .patch('/api/projects/local/settings')
      .send({ name: 'Rejected', cwd: '/other' })
      .expect(400);
    expect(t.project.name).toBe('Local');
    expect(t.saveProjects).not.toHaveBeenCalled();
    await request(t.app).patch('/api/projects/local').send({ cwd: '/other' }).expect(200);
    expect(t.project.cwd).toBe('/other');
  });
});
