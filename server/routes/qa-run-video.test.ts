/** Reading the video of a QA run: access, tickets, byte ranges and states. */
import '../test/setup.js';
import express from 'express';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import supertest from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { authMiddleware } from '../auth.js';
import { getDb, getStmts } from '../db.js';
import { createLocalNetworkGate, hashPairingToken } from '../local-network.js';
import { createRunningQaRun, openVideoTestDb, PROJECT } from '../qa-run-video.testkit.js';
import type { QaPlanKind } from '../qa-schema.js';
import { finishQaRun } from '../qa-status.js';
import { QaRunVideoSchema } from './qa-run-video.openapi.js';
import createQaRunVideoRoutes from './qa-run-video.js';
import type { Project, RouteDeps } from '../types.js';

const SECRET = 's'.repeat(64);
const who = vi.hoisted(() => ({ auth: true, owners: {} as Record<string, string> }));
const USERS: Record<string, object> = {
  ann: { id: 'ann', username: 'ann', credential_version: 0 },
  bob: { id: 'bob', username: 'bob', credential_version: 0 },
};
vi.mock('../auth-store.js', async (original) => ({
  ...(await original<object>()),
  getAuthRecord: () =>
    who.auth ? { username: 'ann', passwordHash: 'x', jwtSecret: SECRET, role: 'Owner' } : null,
}));
vi.mock('../users-store.js', async (original) => ({
  ...(await original<object>()),
  getUserById: (id: string) => USERS[id] ?? null,
  getUserByUsername: (name: string) => USERS[name] ?? null,
}));
vi.mock('../orgs.js', async (original) => ({
  ...(await original<object>()),
  getActiveOrgId: () => 'org',
}));
vi.mock('../memberships-store.js', async (original) => ({
  ...(await original<object>()),
  getMembershipRole: () => 'User',
}));

const { signJwt } = await import('../jwt.js');
const login = (user: string) => ({
  Authorization: `Bearer ${signJwt(user, SECRET, { claims: { uid: user } })}`,
});
const config = openVideoTestDb();
const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const TOKEN = 'ahpair_phone';
const network = { networkAccess: true, pairingTokenHash: hashPairingToken(TOKEN) };
let request: ReturnType<typeof supertest>;
/** A desktop app reached over the network. */
let desktop: ReturnType<typeof supertest>;
let run: ReturnType<typeof createRunningQaRun>;

const videoUrl = (runId = run.runId, project = PROJECT) =>
  `/api/projects/${project}/qa/runs/${runId}/video`;
const setOwner = (sessionId: string, user: string) =>
  getDb().prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(user, sessionId);

/** A finished run with one stored file. */
function storeVideo(kind?: QaPlanKind) {
  run = createRunningQaRun({ kind });
  setOwner(run.sessionId, 'ann');
  finishQaRun(run.runId);
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO qa_run_videos (run_id, plan_id, project_id, session_id, created_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(run.runId, run.planId, PROJECT, run.sessionId, now, now);
  const key = `${run.sessionId}/video`;
  mkdirSync(path.join(config.dataDir, 'artifacts', run.sessionId), { recursive: true });
  writeFileSync(path.join(config.dataDir, 'artifacts', key), bytes);
  getDb()
    .prepare(
      `INSERT INTO qa_run_video_parts (run_id, idx, status, started_at, duration_ms, size, width,
         height, file_name, storage_kind, storage_key)
       VALUES (?, 0, 'stored', ?, 5000, ?, 1280, 720, 'part-0.webm', 'local', ?)`,
    )
    .run(run.runId, now, bytes.length, key);
  return key;
}

beforeAll(() => {
  const routes = createQaRunVideoRoutes({
    findProject: (id: string) => (['proj', 'other'].includes(id) ? ({ id } as Project) : null),
    config,
  } as unknown as RouteDeps);
  request = supertest(express().use(authMiddleware, routes));
  const gate = createLocalNetworkGate({
    settings: () => ({ ...network, pairingTokenCreatedAt: null, upgradeNoticePending: false }),
    identity: () => ({ localAddresses: ['192.168.1.20'], localHostnames: [] }),
    extraOrigins: () => [],
    serverPort: () => 3051,
  });
  desktop = supertest(express().use(gate.middleware(), authMiddleware, routes));
});

beforeEach(() => {
  who.auth = true;
  storeVideo();
});

describe('GET /qa/runs/:runId/video', () => {
  it('returns the video in the documented shape', async () => {
    const res = await request.get(videoUrl()).set(login('ann'));
    expect(res.status).toBe(200);
    expect(QaRunVideoSchema.strict().parse(res.body)).toMatchObject({
      state: 'ready',
      durationMs: 5000,
      sizeBytes: 1000,
    });
    expect(res.body.urlsExpireAt).toBeGreaterThan(Date.now() + 11 * 3_600_000);
    expect(res.body.deletedAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });

  it('is for the owner of the QA session', async () => {
    expect((await request.get(videoUrl())).status).toBe(401);
    expect((await request.get(videoUrl()).set(login('bob'))).status).toBe(404);
    expect((await request.get(`${videoUrl()}/parts/0`).set(login('bob'))).status).toBe(404);
    expect((await request.get(videoUrl(run.runId, 'other')).set(login('ann'))).status).toBe(404);
    expect((await request.get(videoUrl('nope')).set(login('ann'))).status).toBe(404);
  });

  it('is also for readers of the session whose Finalize run was tested', async () => {
    getStmts().createSession.run('dev-session', 'dev', 'Dev', 'claude-code', 'sonnet', 0, 0, 1);
    setOwner('dev-session', 'bob');
    getDb().pragma('foreign_keys = OFF');
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email,
           started_at)
         VALUES ('frun', '', 'dev-session', 'proj', 'b', 'sha', 'k', 'running', 'user', 'u', 'n', 'e', 1)`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO finalize_qa_environments (id, run_id, project_id, org_id, head_sha, attempt, source,
           runner_kind, runner_ref, status, deadline_at, created_at)
         VALUES ('env', 'frun', 'proj', 'org', 'sha', 1, 'preview', 'local', 'r', 'stopped', 1, 1)`,
      )
      .run();
    getDb()
      .prepare("UPDATE qa_runs SET finalize_environment_id = 'env' WHERE id = ?")
      .run(run.runId);
    expect((await request.get(videoUrl()).set(login('bob'))).status).toBe(200);
    expect((await request.get(`${videoUrl()}/parts/0`).set(login('bob'))).status).toBe(200);
  });

  it('is for the whole project when the run was a readiness check', async () => {
    storeVideo('readiness');
    expect((await request.get(videoUrl()).set(login('bob'))).status).toBe(200);
  });

  it('plays a run without an owner on a server that has no sign-in', async () => {
    getDb().prepare('UPDATE sessions SET owner_user_id = NULL WHERE id = ?').run(run.sessionId);
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    try {
      const res = await request.get(videoUrl());
      expect(res.body).toMatchObject({ state: 'ready', urlsExpireAt: null });
      expect((await request.get(res.body.parts[0].url)).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('plays on a phone paired with a desktop app, until the pairing token changes', async () => {
    getDb().prepare('UPDATE sessions SET owner_user_id = NULL WHERE id = ?').run(run.sessionId);
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const host = { Host: '192.168.1.20:3051' };
    try {
      expect((await desktop.get(videoUrl()).set(host)).status).toBe(401);
      const res = await desktop.get(videoUrl()).set({ ...host, 'x-agent-hub-pairing': TOKEN });
      expect(res.body.urlsExpireAt).toBeGreaterThan(Date.now());
      const [url, ticket] = res.body.parts[0].url.split('?') as [string, string];
      expect(ticket).not.toContain(TOKEN);
      const status = async (target: string) => (await desktop.get(target).set(host)).status;
      expect(await status(`${url}?${ticket}`)).toBe(200);
      expect(await status(url)).toBe(401);
      expect(await status(`${videoUrl()}?${ticket}`)).toBe(401);
      expect(await status(`${videoUrl('another')}/parts/0?${ticket}`)).toBe(401);
      network.pairingTokenHash = hashPairingToken('ahpair_new');
      expect(await status(`${url}?${ticket}`)).toBe(401);
    } finally {
      network.pairingTokenHash = hashPairingToken(TOKEN);
      vi.unstubAllEnvs();
    }
  });

  it('says why there is no video', async () => {
    run = createRunningQaRun();
    setOwner(run.sessionId, 'ann');
    const res = await request.get(videoUrl()).set(login('ann'));
    expect(res.body).toMatchObject({ state: 'none', reason: 'QA has not opened a browser yet.' });
  });
});

describe('the files', () => {
  const partUrl = async () =>
    (await request.get(videoUrl()).set(login('ann'))).body.parts[0].url as string;

  it('open with the URL alone, for this run and for reading only', async () => {
    const url = await partUrl();
    const res = await request.get(url);
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'video/webm',
      'accept-ranges': 'bytes',
      'content-length': '1000',
    });
    expect(res.body).toEqual(bytes);
    const head = await request.head(url);
    expect(head.headers['content-length']).toBe('1000');

    const ticket = url.split('ticket=')[1]!;
    expect((await request.get(`${videoUrl()}?ticket=${ticket}`)).status).toBe(401);
    // It is not a login.
    const asLogin = { Authorization: `Bearer ${decodeURIComponent(ticket)}` };
    expect((await request.get(videoUrl()).set(asLogin)).status).toBe(401);
    storeVideo();
    expect((await request.get(`${videoUrl()}/parts/0?ticket=${ticket}`)).status).toBe(401);
    expect((await request.get(`${videoUrl()}/parts/0`)).status).toBe(401);
  });

  it('follow the access of the user the URL was made for', async () => {
    const url = await partUrl();
    setOwner(run.sessionId, 'bob');
    expect((await request.get(url)).status).toBe(404);
  });

  it.each([
    ['bytes=0-99', 206, 0, 99],
    ['bytes=900-', 206, 900, 999],
    ['bytes=990-5000', 206, 990, 999],
    ['bytes=-10', 206, 990, 999],
    ['bytes=0-1,5-6', 200, 0, 999],
    ['lines=1-2', 200, 0, 999],
  ])('answer %s with %i', async (range, status, from, to) => {
    const res = await request.get(await partUrl()).set('Range', range);
    expect(res.status).toBe(status);
    expect(res.body).toEqual(bytes.subarray(from, to + 1));
    expect(res.headers['content-range']).toBe(
      status === 206 ? `bytes ${from}-${to}/1000` : undefined,
    );
  });

  it('refuse a range outside the file, and restart when the file is another one', async () => {
    const url = await partUrl();
    const outside = await request.get(url).set('Range', 'bytes=1000-');
    expect(outside.status).toBe(416);
    expect(outside.headers['content-range']).toBe('bytes */1000');
    const { etag } = (await request.get(url)).headers;
    const range = { Range: 'bytes=0-9' };
    expect((await request.get(url).set({ ...range, 'If-Range': etag! })).status).toBe(206);
    expect((await request.get(url).set({ ...range, 'If-Range': '"x"' })).status).toBe(200);
  });

  it('are gone once the video has expired, and an unreadable store is an error', async () => {
    const url = await partUrl();
    rmSync(path.join(config.dataDir, 'artifacts', run.sessionId), { recursive: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const missing = await request.get(url);
    expect(missing.status).toBe(500);
    expect(missing.headers['content-type']).toContain('json');
    error.mockRestore();
    getDb().prepare('UPDATE qa_run_videos SET expired_at = 1 WHERE run_id = ?').run(run.runId);
    expect((await request.get(url)).status).toBe(410);
  });
});
