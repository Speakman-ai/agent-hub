/**
 * One-step Open Folder on the local desktop app: pick a directory and get a
 * project with that folder as cwd, one dev agent and work-in-place sessions.
 * Hosted Hubs refuse the route.
 */
import { mkdirSync, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type supertest from 'supertest';
import { getRequest } from './helpers.js';
import { slugifyFolderName, uniqueOpenFolderProjectId } from '../routes/projects.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

type ProjectBody = {
  id: string;
  name: string;
  cwd: string;
  workInPlace?: boolean;
  agents: Array<{ id: string; role?: string; engine: string }>;
};

function makeFolder(name: string): string {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'open-folder-'));
  const dir = path.join(parent, name);
  mkdirSync(dir);
  return dir;
}

describe('POST /api/projects/open-folder', () => {
  it('local mode: creates the project from the folder with one dev agent, in place', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const folder = makeFolder(`My App ${Date.now()}`);
    const res = await request.post('/api/projects/open-folder').send({ path: folder }).expect(201);
    const body = res.body as ProjectBody;
    expect(body.cwd).toBe(folder);
    expect(body.name).toBe(path.basename(folder));
    expect(body.id).toBe(slugifyFolderName(path.basename(folder)));
    expect(body.workInPlace).toBe(true);
    const devs = body.agents.filter((a) => a.id === `${body.id}-dev`);
    expect(devs).toHaveLength(1);
    expect(devs[0].role).toBe('dev');
    expect(devs[0].engine).toBe('claude-code');

    const session = await request.post(`/api/agents/${devs[0].id}/sessions`).send({}).expect(200);
    expect(Number((session.body as { use_worktree: number }).use_worktree)).toBe(0);
  });

  it('local mode: reopening a folder returns the existing project', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const folder = makeFolder(`reopen-${Date.now()}`);
    const first = await request
      .post('/api/projects/open-folder')
      .send({ path: folder })
      .expect(201);
    const again = await request
      .post('/api/projects/open-folder')
      .send({ path: `${folder}/` })
      .expect(200);
    expect((again.body as ProjectBody).id).toBe((first.body as ProjectBody).id);
  });

  it('local mode: a second folder with the same name gets a de-duplicated slug', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const name = `twin-${Date.now()}`;
    const a = await request
      .post('/api/projects/open-folder')
      .send({ path: makeFolder(name) })
      .expect(201);
    const b = await request
      .post('/api/projects/open-folder')
      .send({ path: makeFolder(name) })
      .expect(201);
    expect((a.body as ProjectBody).id).toBe(name);
    expect((b.body as ProjectBody).id).toBe(`${name}-2`);
    expect((b.body as ProjectBody).name).toBe(name);
  });

  it('local mode: honors a name and engine from the caller', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const stamp = Date.now();
    const res = await request
      .post('/api/projects/open-folder')
      .send({ path: makeFolder(`raw-${stamp}`), name: `Nice Name ${stamp}`, engine: 'codex' })
      .expect(201);
    const body = res.body as ProjectBody;
    expect(body.name).toBe(`Nice Name ${stamp}`);
    expect(body.id).toBe(`nice-name-${stamp}`);
    expect(body.agents.find((a) => a.id === `${body.id}-dev`)?.engine).toBe('codex');
  });

  it('local mode: rejects a missing or non-folder path', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    await request.post('/api/projects/open-folder').send({}).expect(400);
    await request.post('/api/projects/open-folder').send({ path: 'relative/dir' }).expect(400);
    await request
      .post('/api/projects/open-folder')
      .send({ path: path.join(os.tmpdir(), `missing-${Date.now()}`) })
      .expect(400);
  });

  it('local mode: rejects a relative path even when it names an existing folder', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const res = await request.post('/api/projects/open-folder').send({ path: '.' }).expect(400);
    expect((res.body as { error: string }).error).toBe('path must be absolute');
  });

  it('hosted Hub: refuses Open Folder', async () => {
    const res = await request
      .post('/api/projects/open-folder')
      .send({ path: makeFolder(`hosted-${Date.now()}`) })
      .expect(400);
    expect((res.body as { code: string }).code).toBe('open_folder_requires_local_mode');
  });
});

describe('open-folder slug helpers', () => {
  it('slugifies folder names', () => {
    expect(slugifyFolderName('My Cool_App!')).toBe('my-cool-app');
    expect(slugifyFolderName('...')).toBe('project');
  });

  it('appends the first free numeric suffix', () => {
    const taken = new Set(['app', 'app-2']);
    expect(uniqueOpenFolderProjectId('app', (id) => taken.has(id))).toBe('app-3');
    expect(uniqueOpenFolderProjectId('web', (id) => taken.has(id))).toBe('web');
  });
});
