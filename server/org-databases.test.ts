/** Restart recovery and org pinning across organizations, one of them active. */
import './test/setup.js';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb, openDbHandle } from './db.js';
import type { EnvironmentStartRequest } from './preview/pr-environment-runner.js';
import { describeFinalizePhaseDetail } from '../shared/utils/finalizePhaseDetail.js';
import type { FinalizeRunRow, Project } from './types.js';

const dirs = vi.hoisted(() => ({ root: '' }));
vi.mock('./orgs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orgs.js')>()),
  orgDataDir: (id: string) => `${dirs.root}/${id}`,
}));
const runner = vi.hoisted(() => ({
  started: [] as unknown[],
  tornDown: [] as string[],
}));
vi.mock('./preview/pr-environment-runner.js', () => {
  const create = () => ({
    kind: 'remote',
    allocateRef: (key: string) => key,
    start: async (req: unknown) => runner.started.push(req),
    status: async () => ({ state: 'starting', upstream: null, detail: null }),
    readLogs: async (_ref: string, cursor: number) => ({ lines: [], cursor }),
    captureContainerLogs: async () => [],
    teardown: async (ref: string) => {
      runner.tornDown.push(ref);
      return { confirmed: true, detail: null };
    },
  });
  return { createLocalEnvironmentRunner: create, createRemoteEnvironmentRunner: create };
});

import {
  finalizeQaEnvironments,
  initFinalizeQaEnvironments,
  reconcileFinalizeQaEnvironments,
} from './finalize/qa-environment-setup.js';
import { createQaEnvironmentStore } from './finalize/qa-environment-store.js';
import { openOrgDatabases } from './org-databases.js';
import { createSessionDockerOwnership } from './preview/session-docker-ownership.js';
import { saveDeploySettings } from './deploy/deploy-settings-store.js';
import { hubInstanceId } from './hub-instance-id.js';
import { getOrgsDb, initOrgsDb, setActiveOrgId, setOrgsDbPathForTests } from './orgs.js';
import { replacePreviewSecrets } from './preview/preview-secrets-store.js';
import { __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';

const SHA = 'a'.repeat(40);

/** `createOrg` would make the directory in the real home. */
function addOrg(id: string, mode = 'local') {
  getOrgsDb()
    .prepare('INSERT INTO orgs (id, name, mode, position) VALUES (?, ?, ?, 1)')
    .run(id, id, mode);
  mkdirSync(path.join(dirs.root, id));
}

/** Make an org active the way a switch does. */
function switchTo(orgId: string) {
  initDb(path.join(dirs.root, orgId));
  setActiveOrgId(orgId);
}

function finalizeRun(id: string) {
  getDb().pragma('foreign_keys = OFF');
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (id, session_id, project_id, card_id, branch, head_sha,
         idempotency_key, status, trigger_source, triggered_by_user_id, author_name,
         author_email, started_at)
       VALUES (?, 's1', 'p1', 'c1', 'b', 'sha', ?, 'running', 'manual', 'u', 'n', 'e', 1)`,
    )
    .run(id, id);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  dirs.root = mkdtempSync(path.join(tmpdir(), 'ah-orgs-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dirs.root, 'key'));
  setOrgsDbPathForTests(path.join(dirs.root, 'orgs.db'));
  initOrgsDb();
  mkdirSync(path.join(dirs.root, 'default'));
  addOrg('b');
  switchTo('default');
  runner.started = [];
  runner.tornDown = [];
});

it('opens the other orgs without switching, and one broken database hides no other', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  addOrg('unused');
  addOrg('far', 'remote');
  addOrg('broken');
  writeFileSync(path.join(dirs.root, 'broken', 'agent-hub.db'), 'not a database, '.repeat(100));
  switchTo('b');
  switchTo('default');
  const active = getDb();
  const statements = getStmts();
  for (let i = 0; i < 2; i++) {
    const found = openOrgDatabases();
    expect(getDb()).toBe(active);
    expect(getStmts()).toBe(statements);
    expect(found.map((o) => [o.orgId, o.handle !== null, o.error !== null])).toEqual([
      ['default', true, false],
      ['b', true, false],
      ['unused', false, false],
      ['broken', false, true],
    ]);
  }
  expect(console.error).toHaveBeenCalledTimes(1);
});

it('knows which sessions of any org are its own to clean up after, and a copy does not', () => {
  const id = (n: number) => `${n}4eef516-1111-2222-3333-444455556666`;
  const add = (db: ReturnType<typeof getDb>, session: string, deleted: string | null) => {
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO sessions (id, agent_id, name, deleted_at) VALUES (?, 'a', 'n', ?)").run(
      session,
      deleted,
    );
  };
  const b = openDbHandle(path.join(dirs.root, 'b'));
  add(getDb(), id(1), '2026-01-01');
  add(b.db, id(2), null);
  add(b.db, id(3), '2026-01-01');
  const states = (
    o = createSessionDockerOwnership({ hubId: hubInstanceId, orgs: openOrgDatabases }),
  ) => {
    o.claimSessions();
    return [1, 2, 3, 4].map((n) => o.stateOf(id(n)));
  };
  expect(states()).toEqual(['ended', 'live', 'ended', 'foreign']);
  b.db.prepare('DELETE FROM sessions WHERE id = ?').run(id(3));
  expect(states()[2]).toBe('ended');

  // The same data under another orgs.db file is another Hub.
  getOrgsDb().pragma('wal_checkpoint(TRUNCATE)');
  copyFileSync(path.join(dirs.root, 'orgs.db'), path.join(dirs.root, 'orgs-copy.db'));
  setOrgsDbPathForTests(path.join(dirs.root, 'orgs-copy.db'));
  initOrgsDb();
  expect(states()).toEqual(['foreign', 'live', 'foreign', 'foreign']);
});

it('reconciles an org that has not been active since the restart', async () => {
  // What an earlier process recorded for org b.
  const b = openDbHandle(path.join(dirs.root, 'b'));
  const store = createQaEnvironmentStore(b.db);
  store.insert({
    id: 'e1',
    runId: 'gone',
    sessionId: null,
    projectId: 'p1',
    orgId: 'b',
    headSha: SHA,
    attempt: 1,
    source: 'preview',
    runnerKind: 'remote',
    runnerRef: 'ref-e1',
    waitingReason: null,
    createdAt: Date.now(),
    deadlineAt: Date.now() + 1e9,
  });
  await reconcileFinalizeQaEnvironments();
  expect(store.get('e1')).toMatchObject({ stopReason: 'run_missing', cleanup: 'done' });
  expect(runner.tornDown).toEqual(['ref-e1']);
  expect(getDb().name).toBe(path.join(dirs.root, 'default', 'agent-hub.db'));
});

it('keeps row, job, saved config and secrets in its org when the active org changes', async () => {
  const project = { id: 'p1', cwd: '/nowhere' } as Project;
  for (const org of ['default', 'b']) {
    switchTo(org);
    saveDeploySettings(
      project,
      { prod: { steps: [{ name: 'ship', run: 'true' }] } },
      { compose: 'compose.yml', service: `web-${org}`, port: 80, secrets: ['TOKEN'] },
      null,
    );
    replacePreviewSecrets('p1', [{ key: 'TOKEN', value: `secret-of-${org}`, kind: 'secret' }]);
  }
  switchTo('b');
  finalizeRun('run-1');
  const service = finalizeQaEnvironments();
  const starting = service.start({
    runId: 'run-1',
    sessionId: null,
    project,
    environment: 'preview',
    sourcePath: '/nowhere',
    headSha: SHA,
    qaTimeoutMinutes: 30,
  });
  switchTo('default');
  const env = await starting;
  expect(env).toMatchObject({ orgId: 'b', detail: null });
  await vi.waitFor(() => expect(runner.started).toHaveLength(1));
  expect(runner.started[0] as EnvironmentStartRequest).toMatchObject({
    orgId: 'b',
    spec: { service: 'web-b' },
    env: { TOKEN: 'secret-of-b' },
  });
  expect(createQaEnvironmentStore(getDb()).get(env.id)).toBeNull();
  expect(service.get(env.id)).not.toBeNull();
});

it('shows a slot wait on the Finalize run, for clients to render, and clears it', async () => {
  vi.stubEnv('AGENT_HUB_QA_ENV_MAX_PER_PROJECT', '1');
  saveDeploySettings(
    { id: 'p1' },
    { prod: { steps: [{ name: 'ship', run: 'true' }] } },
    { compose: 'compose.yml', service: 'web', port: 80 },
    null,
  );
  finalizeRun('run-1');
  finalizeRun('run-2');
  const events: Array<Record<string, unknown>> = [];
  initFinalizeQaEnvironments({ broadcast: (e) => void events.push(e as Record<string, unknown>) });
  const service = finalizeQaEnvironments();
  const start = (runId: string) =>
    service.start({
      runId,
      sessionId: null,
      project: { id: 'p1', cwd: '/nowhere' } as Project,
      environment: 'preview',
      sourcePath: '/nowhere',
      headSha: SHA,
      qaTimeoutMinutes: 30,
    });
  const shown = (runId: string) => {
    const run = getStmts().getFinalizeRun.get(runId) as FinalizeRunRow;
    return describeFinalizePhaseDetail(run.phase_detail, run.status);
  };
  const first = await start('run-1');
  await start('run-2');
  const text = 'Waiting for a QA environment slot: this project already has 1 of at most 1';
  expect([shown('run-1'), shown('run-2')]).toEqual([null, text]);
  expect(events).toMatchObject([
    { type: 'finalize_run_phase_changed', run_id: 'run-2', phase_detail: { reason: text } },
  ]);
  await service.stop(first.id);
  expect(shown('run-2')).toBeNull();
  expect(events.at(-1)).toMatchObject({ run_id: 'run-2', phase_detail: null });
});

it('identifies this Hub by its data, and a copy of that data as another Hub', () => {
  const first = hubInstanceId();
  expect(hubInstanceId()).toBe(first);
  const file = path.join(dirs.root, 'orgs.db');
  setOrgsDbPathForTests(file);
  initOrgsDb();
  expect(hubInstanceId()).toBe(first);
  getOrgsDb().pragma('wal_checkpoint(TRUNCATE)');
  copyFileSync(file, path.join(dirs.root, 'copy.db'));
  setOrgsDbPathForTests(path.join(dirs.root, 'copy.db'));
  initOrgsDb();
  expect(hubInstanceId()).not.toBe(first);
});
