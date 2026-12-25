/** With a runner fleet configured, nothing of the app under test starts on the Hub host. */
import '../test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../db.js';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import type { Project } from '../types.js';
import { finalizeQaEnvironments } from './qa-environment-setup.js';
import { createQaEnvironmentStore } from './qa-environment-store.js';

const started = vi.hoisted(() => [] as string[]);
vi.mock('../preview/pr-environment-runner.js', () => {
  const runner = (kind: string) => () => ({
    kind,
    allocateRef: (key: string) => key,
    start: async () => started.push(kind),
    status: async () => ({ state: 'starting', upstream: null, detail: null }),
    readLogs: async (_ref: string, cursor: number) => ({ lines: [], cursor }),
  });
  return {
    createLocalEnvironmentRunner: runner('local'),
    createRemoteEnvironmentRunner: runner('remote'),
  };
});
vi.mock('../preview/pr-environment-runtime-setup.js', () => ({
  readPreviewConfigAtSha: async () => ({
    compose: 'compose.yml',
    service: 'web',
    port: 3000,
    health: '/',
    healthTimeoutMinutes: 10,
    steps: [],
    secrets: [],
  }),
}));
vi.mock('./runner-backend.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runner-backend.js')>()),
  resolveBundleStore: () => ({}),
}));

afterEach(() => vi.unstubAllEnvs());

it('starts either kind of environment on the fleet runner only', async () => {
  vi.stubEnv('FINALIZE_RUNNER_BACKEND', 'remote');
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-fleet-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  getDb().pragma('foreign_keys = OFF');
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (id, session_id, project_id, card_id, branch, head_sha,
         idempotency_key, status, trigger_source, triggered_by_user_id, author_name,
         author_email, started_at)
       VALUES ('run-1', 's1', 'p1', 'c1', 'b', 'sha', 'key', 'running', 'manual', 'u', 'n', 'e', 1)`,
    )
    .run();
  const env = await finalizeQaEnvironments().start({
    runId: 'run-1',
    sessionId: null,
    project: { id: 'p1', cwd: '/nowhere' } as Project,
    environment: 'preview',
    sourcePath: '/nowhere',
    headSha: 'a'.repeat(40),
    qaTimeoutMinutes: 30,
  });
  expect(env.detail).toBeNull();
  expect(createQaEnvironmentStore(getDb()).get(env.id)?.runnerKind).toBe('remote');
  await vi.waitFor(() => expect(started).toEqual(['remote']));

  const devServer = await finalizeQaEnvironments().start({
    runId: 'run-1',
    sessionId: null,
    project: {
      id: 'p1',
      cwd: '/nowhere',
      prEnv: {
        devServer: {
          startCommand: 'npm run dev',
          portMap: [
            { internalPort: 3000, label: 'web' },
            { internalPort: 8000, label: 'api' },
          ],
        },
      },
    } as Project,
    environment: 'dev_server',
    sourcePath: '/nowhere',
    headSha: 'b'.repeat(40),
    qaTimeoutMinutes: 30,
  });
  expect(devServer).toMatchObject({ source: 'dev_server', runnerKind: 'remote', detail: null });
  expect(devServer.ports.map((p) => p.port)).toEqual([3000, 8000]);
  expect(env.ports).toEqual([]);
  await vi.waitFor(() => expect(started).toEqual(['remote', 'remote']));
});
