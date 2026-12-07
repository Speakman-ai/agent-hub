import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import createProjectRoutes from './projects.js';
import type { Project, RouteDeps } from '../types.js';

function fixture() {
  const project = {
    id: 'local',
    name: 'Local',
    cwd: '/local/repo',
    ahw: '/local/data',
    agents: [],
  } as unknown as Project;
  const saveProjects = vi.fn();
  const app = express();
  app.use(express.json());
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
