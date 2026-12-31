import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import JSZip from 'jszip';
import supertest from 'supertest';
import type { AuthenticatedRequest } from '../auth.js';
import createInstanceBackupRoutes from '../routes/instance-backup.js';
import type { RouteDeps } from '../types.js';
import {
  AGENT_WORKSPACE_FILES,
  seedFixtureAgentWorkspaces,
  SKIPPED_WORKSPACE_FILE,
} from './agent-workspaces.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'seed-agent-workspaces-'));
const dataDir = path.join(home, 'data');
const projectId = 'fixture-project';
const workspace = path.join(home, 'workspaces', projectId);

afterAll(() => rmSync(home, { recursive: true, force: true }));

function backupApp() {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as AuthenticatedRequest).authRole = 'Owner';
    next();
  });
  app.use(createInstanceBackupRoutes({ config: { dataDir } } as unknown as RouteDeps));
  return supertest(app);
}

describe('preview fixture agent workspaces', () => {
  it('gives the backup workspace files to size and pack, without the session folder', async () => {
    seedFixtureAgentWorkspaces({ dataDir, projectId });
    const api = backupApp();

    const manifest = await api.get('/api/instance-backup/manifest').expect(200);
    const item = manifest.body.items.find((i: { id: string }) => i.id === 'workspaces');
    const bytes = Object.values(AGENT_WORKSPACE_FILES).reduce(
      (n, text) => n + Buffer.byteLength(text),
      0,
    );
    expect(item.estimatedBytes).toBe(bytes);

    const res = await api
      .post('/api/instance-backup/bundle')
      .send({ items: ['workspaces'] })
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const zip = await JSZip.loadAsync(res.body as Buffer);
    for (const [name, text] of Object.entries(AGENT_WORKSPACE_FILES)) {
      expect(await zip.file(`workspaces/${projectId}/${name}`)?.async('string')).toBe(text);
    }
    expect(zip.file(`workspaces/${projectId}/${SKIPPED_WORKSPACE_FILE}`)).toBeNull();
  });

  it('keeps an edited file on the next boot', () => {
    seedFixtureAgentWorkspaces({ dataDir, projectId });
    writeFileSync(path.join(workspace, 'AGENTS.md'), 'edited');
    seedFixtureAgentWorkspaces({ dataDir, projectId });
    expect(readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toBe('edited');
  });

  it('has a folder it may write to in the preview image', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const stage = dockerfile
      .split(/^FROM /m)
      .find((s) => s.split('\n')[0]!.endsWith(' AS preview'))!;
    const image = /^ENV AGENT_HUB_DATA_DIR=(\S+)$/m.exec(stage)![1]!;
    const folder = path.posix.join(path.posix.dirname(image), 'workspaces');
    const made = /^RUN install -d -o node -g node (.+)$/m.exec(stage)![1]!.split(' ');
    expect(made).toContain(folder);
  });
});
