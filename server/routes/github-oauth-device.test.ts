import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Request } from 'express';
import request from 'supertest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { RouteDeps } from '../types.js';

let TMP_DIR = '';
vi.mock('../config.js', () => ({
  default: {
    apiKey: null,
    get dataDir() {
      return TMP_DIR;
    },
  },
}));

const mockFetchUser = vi.fn();
vi.mock('../github-oauth.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, fetchUserInfo: (...args: unknown[]) => mockFetchUser(...args) };
});

const mockRequestDeviceCode = vi.fn();
const mockPollDeviceToken = vi.fn();
const mockReadGhCliToken = vi.fn();
vi.mock('../github-device-flow.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    requestDeviceCode: (...args: unknown[]) => mockRequestDeviceCode(...args),
    pollDeviceToken: (...args: unknown[]) => mockPollDeviceToken(...args),
    readGhCliToken: (...args: unknown[]) => mockReadGhCliToken(...args),
  };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { setAuthFilePathForTests, reloadAuthRecord } = await import('../auth-store.js');
const createGithubOAuthRoutes = (await import('./github-oauth.js')).default;
const { getGithubConnection } = await import('../github-connections-store.js');
const { _resetPendingFlowsForTest } = await import('../github-device-flow.js');

const originalMode = process.env.AGENT_HUB_MODE;

function freshEnv() {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'gh-device-routes-test-'));
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  setAuthFilePathForTests(path.join(TMP_DIR, 'auth.json'));
  reloadAuthRecord();
  initOrgsDb();
  _resetPendingFlowsForTest();
  mockFetchUser.mockReset();
  mockRequestDeviceCode.mockReset();
  mockPollDeviceToken.mockReset();
  mockReadGhCliToken.mockReset();
}

function makeApp(authUserId: string, clientId: string | null = 'Ov23li'): express.Express {
  const deps = {
    config: { port: 3051, publicUrl: null, personalOAuth: null, githubDeviceClientId: clientId },
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as Request & { authUserId?: string }).authUserId = authUserId;
    next();
  });
  app.use(createGithubOAuthRoutes(deps));
  return app;
}

const grant = {
  deviceCode: 'dev-1',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  expiresInSec: 900,
  intervalSec: 0,
};

describe('GitHub device-flow routes', () => {
  beforeEach(() => freshEnv());
  afterEach(() => setOrgsDbPathForTests(null));

  it('503s with no client ID and says so in status', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id, null);
    const start = await request(app).post('/api/auth/github/device/start');
    expect(start.status).toBe(503);
    expect(start.body.code).toBe('github_device_flow_not_configured');
    const status = await request(app).get('/api/auth/github/status');
    expect(status.body.deviceFlowAvailable).toBe(false);
  });

  it('starts a flow, then stores the token on the caller once GitHub approves', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockRequestDeviceCode.mockResolvedValue(grant);
    const start = await request(app).post('/api/auth/github/device/start');
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
    });
    expect(start.body).not.toHaveProperty('deviceCode');

    mockPollDeviceToken.mockResolvedValueOnce({ kind: 'pending' });
    const pending = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(pending.body.status).toBe('pending');

    mockPollDeviceToken.mockResolvedValueOnce({
      kind: 'token',
      token: { access_token: 'gho_device', token_type: 'bearer', scope: 'repo' },
    });
    mockFetchUser.mockResolvedValue({ id: 1, login: 'octocat' });
    const done = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(done.body).toEqual({ status: 'connected', login: 'octocat' });
    expect(getGithubConnection(alice.id)).toMatchObject({
      login: 'octocat',
      accessToken: 'gho_device',
      tokenExpiresAt: null,
      // Remembered so refresh uses the issuing app without a secret.
      deviceClientId: 'Ov23li',
    });

    // The flow is spent.
    const again = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(again.status).toBe(404);
  });

  it("refuses to let another user poll someone else's flow", async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const mallory = createUser({ username: 'mallory', passwordHash: 'x' });
    mockRequestDeviceCode.mockResolvedValue(grant);
    const start = await request(makeApp(alice.id)).post('/api/auth/github/device/start');
    const res = await request(makeApp(mallory.id))
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(res.status).toBe(404);
    expect(mockPollDeviceToken).not.toHaveBeenCalled();
  });

  it('runs one GitHub exchange at a time when polls overlap', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockRequestDeviceCode.mockResolvedValue(grant);
    const start = await request(app).post('/api/auth/github/device/start');
    let release: (v: unknown) => void = () => {};
    mockPollDeviceToken.mockReturnValueOnce(new Promise((r) => (release = r)));
    mockFetchUser.mockResolvedValue({ id: 1, login: 'octocat' });

    const first = request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId })
      .then((r) => r);
    await vi.waitFor(() => expect(mockPollDeviceToken).toHaveBeenCalledTimes(1));
    const second = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(second.body.status).toBe('pending');
    expect(mockPollDeviceToken).toHaveBeenCalledTimes(1);

    release({
      kind: 'token',
      token: { access_token: 'gho_device', token_type: 'bearer', scope: '' },
    });
    expect((await first).body).toEqual({ status: 'connected', login: 'octocat' });
    expect(mockPollDeviceToken).toHaveBeenCalledTimes(1);
  });

  it('drops a device token when GitHub was connected another way during the exchange', async () => {
    process.env.AGENT_HUB_MODE = 'local';
    try {
      const alice = createUser({ username: 'alice', passwordHash: 'x' });
      const app = makeApp(alice.id);
      mockRequestDeviceCode.mockResolvedValue(grant);
      const start = await request(app).post('/api/auth/github/device/start');
      mockPollDeviceToken.mockResolvedValueOnce({
        kind: 'token',
        token: { access_token: 'gho_flow_a', token_type: 'bearer', scope: '' },
      });
      let releaseA: (v: unknown) => void = () => {};
      mockFetchUser
        .mockReturnValueOnce(new Promise((r) => (releaseA = r)))
        .mockResolvedValue({ id: 2, login: 'account-b' });
      mockReadGhCliToken.mockResolvedValue('gho_cli_b');

      const pollA = request(app)
        .post('/api/auth/github/device/poll')
        .send({ flowId: start.body.flowId })
        .then((r) => r);
      await vi.waitFor(() => expect(mockFetchUser).toHaveBeenCalledTimes(1));
      const importB = await request(app).post('/api/auth/github/gh-cli');
      expect(importB.body).toEqual({ ok: true, login: 'account-b' });

      releaseA({ id: 1, login: 'account-a' });
      expect((await pollA).body).toEqual({ status: 'superseded' });
      expect(getGithubConnection(alice.id)).toMatchObject({
        login: 'account-b',
        accessToken: 'gho_cli_b',
      });
    } finally {
      if (originalMode === undefined) delete process.env.AGENT_HUB_MODE;
      else process.env.AGENT_HUB_MODE = originalMode;
    }
  });

  it('a cancel during an in-flight successful exchange stops the token being stored', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockRequestDeviceCode.mockResolvedValue(grant);
    const start = await request(app).post('/api/auth/github/device/start');
    mockPollDeviceToken.mockResolvedValueOnce({
      kind: 'token',
      token: { access_token: 'gho_cancelled', token_type: 'bearer', scope: '' },
    });
    let release: (v: unknown) => void = () => {};
    mockFetchUser.mockReturnValueOnce(new Promise((r) => (release = r)));

    const poll = request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId })
      .then((r) => r);
    await vi.waitFor(() => expect(mockFetchUser).toHaveBeenCalledTimes(1));
    const cancel = await request(app)
      .post('/api/auth/github/device/cancel')
      .send({ flowId: start.body.flowId });
    expect(cancel.body).toEqual({ ok: true });

    release({ id: 1, login: 'octocat' });
    expect((await poll).body).toEqual({ status: 'superseded' });
    expect(getGithubConnection(alice.id)).toBeNull();
  });

  it('a connection made between polls invalidates an older flow', async () => {
    process.env.AGENT_HUB_MODE = 'local';
    try {
      const alice = createUser({ username: 'alice', passwordHash: 'x' });
      const app = makeApp(alice.id);
      mockRequestDeviceCode.mockResolvedValue(grant);
      const start = await request(app).post('/api/auth/github/device/start');
      mockReadGhCliToken.mockResolvedValue('gho_cli_b');
      mockFetchUser.mockResolvedValue({ id: 2, login: 'account-b' });
      await request(app).post('/api/auth/github/gh-cli');

      // GitHub would now approve flow A, but the server must not ask.
      mockPollDeviceToken.mockResolvedValue({
        kind: 'token',
        token: { access_token: 'gho_flow_a', token_type: 'bearer', scope: '' },
      });
      const poll = await request(app)
        .post('/api/auth/github/device/poll')
        .send({ flowId: start.body.flowId });
      expect(poll.body).toEqual({ status: 'superseded' });
      expect(mockPollDeviceToken).not.toHaveBeenCalled();
      expect(getGithubConnection(alice.id)).toMatchObject({ accessToken: 'gho_cli_b' });
    } finally {
      if (originalMode === undefined) delete process.env.AGENT_HUB_MODE;
      else process.env.AGENT_HUB_MODE = originalMode;
    }
  });

  it('a disconnect between polls is not undone by an older flow', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockRequestDeviceCode.mockResolvedValue(grant);
    const start = await request(app).post('/api/auth/github/device/start');
    await request(app).delete('/api/auth/github');
    mockPollDeviceToken.mockResolvedValue({
      kind: 'token',
      token: { access_token: 'gho_flow_a', token_type: 'bearer', scope: '' },
    });
    mockFetchUser.mockResolvedValue({ id: 1, login: 'octocat' });
    const poll = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(poll.body).toEqual({ status: 'superseded' });
    expect(getGithubConnection(alice.id)).toBeNull();
  });

  it('a newer start replaces an older flow', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockRequestDeviceCode.mockResolvedValue(grant);
    const a = await request(app).post('/api/auth/github/device/start');
    await request(app).post('/api/auth/github/device/start');
    const poll = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: a.body.flowId });
    expect(poll.body).toEqual({ status: 'superseded' });
    expect(mockPollDeviceToken).not.toHaveBeenCalled();
  });

  it('a slow older start cannot replace a newer one or show its code', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    let releaseA: (v: unknown) => void = () => {};
    mockRequestDeviceCode
      .mockReturnValueOnce(new Promise((r) => (releaseA = r)))
      .mockResolvedValueOnce({ ...grant, deviceCode: 'dev-b', userCode: 'BBBB-2222' });

    const startA = request(app)
      .post('/api/auth/github/device/start')
      .then((r) => r);
    await vi.waitFor(() => expect(mockRequestDeviceCode).toHaveBeenCalledTimes(1));
    const startB = await request(app).post('/api/auth/github/device/start');
    expect(startB.body.userCode).toBe('BBBB-2222');

    releaseA({ ...grant, deviceCode: 'dev-a', userCode: 'AAAA-1111' });
    const a = await startA;
    expect(a.status).toBe(409);
    expect(a.body.code).toBe('github_device_flow_superseded');

    // B is unaffected and still completes.
    mockPollDeviceToken.mockResolvedValueOnce({
      kind: 'token',
      token: { access_token: 'gho_b', token_type: 'bearer', scope: '' },
    });
    mockFetchUser.mockResolvedValue({ id: 2, login: 'account-b' });
    const poll = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: startB.body.flowId });
    expect(poll.body).toEqual({ status: 'connected', login: 'account-b' });
    expect(mockPollDeviceToken.mock.calls[0][0].deviceCode).toBe('dev-b');
  });

  it('a disconnect during the start request makes that start stale', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    let release: (v: unknown) => void = () => {};
    mockRequestDeviceCode.mockReturnValueOnce(new Promise((r) => (release = r)));
    const start = request(app)
      .post('/api/auth/github/device/start')
      .then((r) => r);
    await vi.waitFor(() => expect(mockRequestDeviceCode).toHaveBeenCalledTimes(1));
    await request(app).delete('/api/auth/github');
    release(grant);
    expect((await start).status).toBe(409);
  });

  it('a slow PAT save loses to a disconnect made while it ran', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    let release: (v: unknown) => void = () => {};
    mockFetchUser.mockReturnValueOnce(new Promise((r) => (release = r)));
    const save = request(app)
      .post('/api/auth/github/connect-token')
      .send({ token: 'ghp_slow' })
      .then((r) => r);
    await vi.waitFor(() => expect(mockFetchUser).toHaveBeenCalledTimes(1));
    await request(app).delete('/api/auth/github');
    release({ id: 1, login: 'octocat' });
    const res = await save;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('github_connection_changed');
    expect(getGithubConnection(alice.id)).toBeNull();
  });

  it('reports denied without storing anything', async () => {
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockRequestDeviceCode.mockResolvedValue(grant);
    const start = await request(app).post('/api/auth/github/device/start');
    mockPollDeviceToken.mockResolvedValueOnce({ kind: 'denied' });
    const res = await request(app)
      .post('/api/auth/github/device/poll')
      .send({ flowId: start.body.flowId });
    expect(res.body).toEqual({ status: 'denied' });
    expect(getGithubConnection(alice.id)).toBeNull();
  });
});

describe('gh CLI login reuse', () => {
  beforeEach(() => freshEnv());
  afterEach(() => {
    setOrgsDbPathForTests(null);
    if (originalMode === undefined) delete process.env.AGENT_HUB_MODE;
    else process.env.AGENT_HUB_MODE = originalMode;
  });

  it('is not offered on a hosted Hub, and never reads the host gh login there', async () => {
    delete process.env.AGENT_HUB_MODE;
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    expect((await request(app).get('/api/auth/github/gh-cli')).status).toBe(404);
    expect((await request(app).post('/api/auth/github/gh-cli')).status).toBe(404);
    expect(mockReadGhCliToken).not.toHaveBeenCalled();
    const status = await request(app).get('/api/auth/github/status');
    expect(status.body.ghCliImportAvailable).toBe(false);
  });

  it('reports and imports the gh login on the local app', async () => {
    process.env.AGENT_HUB_MODE = 'local';
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockReadGhCliToken.mockResolvedValue('gho_from_gh');
    mockFetchUser.mockResolvedValue({ id: 1, login: 'octocat' });

    const probe = await request(app).get('/api/auth/github/gh-cli');
    expect(probe.body).toEqual({ available: true, login: 'octocat' });
    expect(getGithubConnection(alice.id)).toBeNull();

    const imported = await request(app).post('/api/auth/github/gh-cli');
    expect(imported.body).toEqual({ ok: true, login: 'octocat' });
    expect(getGithubConnection(alice.id)).toMatchObject({ accessToken: 'gho_from_gh' });
  });

  it('a slow gh import loses to a token pasted while it ran', async () => {
    process.env.AGENT_HUB_MODE = 'local';
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    const app = makeApp(alice.id);
    mockReadGhCliToken.mockResolvedValue('gho_from_gh');
    let release: (v: unknown) => void = () => {};
    mockFetchUser
      .mockReturnValueOnce(new Promise((r) => (release = r)))
      .mockResolvedValue({ id: 2, login: 'pasted' });
    const imported = request(app)
      .post('/api/auth/github/gh-cli')
      .then((r) => r);
    await vi.waitFor(() => expect(mockFetchUser).toHaveBeenCalledTimes(1));
    await request(app).post('/api/auth/github/connect-token').send({ token: 'ghp_pasted' });
    release({ id: 1, login: 'octocat' });
    expect((await imported).status).toBe(409);
    expect(getGithubConnection(alice.id)).toMatchObject({ accessToken: 'ghp_pasted' });
  });

  it('409s when gh is not signed in', async () => {
    process.env.AGENT_HUB_MODE = 'local';
    const alice = createUser({ username: 'alice', passwordHash: 'x' });
    mockReadGhCliToken.mockResolvedValue(null);
    const res = await request(makeApp(alice.id)).post('/api/auth/github/gh-cli');
    expect(res.status).toBe(409);
  });
});
