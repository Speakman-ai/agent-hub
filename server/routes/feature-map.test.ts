import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import createFeatureMapRoutes from './feature-map.js';
import type { RouteDeps } from '../types.js';

const VALID = `version: 1
features:
  - id: wiki
    name: Project wiki
    route: /wiki
    steps: [Open the Wiki page]
    proof: [Pages list renders]
`;

let dir = '';

function buildApp(role = 'Admin') {
  const deps = {
    findProject: (id: string) => (id === 'p1' ? { id: 'p1', cwd: dir } : null),
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { authRole?: string }).authRole = role;
    next();
  });
  app.use(createFeatureMapRoutes(deps));
  return app;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'feature-routes-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('feature map routes', () => {
  it('reports a missing file without an error', async () => {
    const res = await supertest(buildApp()).get('/api/projects/p1/features');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ exists: false, content: null, features: [], error: null });
  });

  it('404s for an unknown project', async () => {
    expect((await supertest(buildApp()).get('/api/projects/nope/features')).status).toBe(404);
  });

  it('saves valid YAML, then serves the map, the list and one entry', async () => {
    const app = buildApp();
    const put = await supertest(app).put('/api/projects/p1/features').send({ content: VALID });
    expect(put.status).toBe(200);
    expect(put.body.features[0].id).toBe('wiki');
    expect(readFileSync(path.join(dir, '.agent-hub/features.yaml'), 'utf8')).toBe(VALID);

    const full = await supertest(app).get('/api/projects/p1/features');
    expect(full.body).toMatchObject({ exists: true, content: VALID, error: null });
    const list = await supertest(app).get('/api/projects/p1/features/list');
    expect(list.body.features).toEqual([{ id: 'wiki', name: 'Project wiki' }]);
    const one = await supertest(app).get('/api/projects/p1/features/wiki');
    expect(one.body.feature.route).toBe('/wiki');
    expect((await supertest(app).get('/api/projects/p1/features/nope')).status).toBe(404);
  });

  it('refuses invalid YAML with its line and path and leaves the file alone', async () => {
    const put = await supertest(buildApp())
      .put('/api/projects/p1/features')
      .send({ content: VALID.replace('steps: [Open the Wiki page]', 'steps: []') });
    expect(put.status).toBe(400);
    expect(put.body).toMatchObject({
      error: 'feature_map_invalid',
      path: 'features.0.steps',
      line: 6,
    });
  });

  it('serves a malformed file as a 200 with error so the editor can fix it', async () => {
    mkdirSync(path.join(dir, '.agent-hub'));
    writeFileSync(path.join(dir, '.agent-hub/features.yaml'), 'version: 1\nfeatures: [\n');
    const app = buildApp();
    const res = await supertest(app).get('/api/projects/p1/features');
    expect(res.status).toBe(200);
    expect(res.body.features).toEqual([]);
    expect(res.body.error.message).toBeTruthy();
    expect((await supertest(app).get('/api/projects/p1/features/wiki')).status).toBe(422);
  });

  it('refuses to save an entry the single-entry route could not reach', async () => {
    const put = await supertest(buildApp())
      .put('/api/projects/p1/features')
      .send({ content: VALID.replace('id: wiki', 'id: list') });
    expect(put.status).toBe(400);
    expect(put.body).toMatchObject({ error: 'feature_map_invalid', path: 'features.0.id' });
  });

  it('requires Admin to write', async () => {
    const put = await supertest(buildApp('User'))
      .put('/api/projects/p1/features')
      .send({ content: VALID });
    expect(put.status).toBe(403);
  });
});
