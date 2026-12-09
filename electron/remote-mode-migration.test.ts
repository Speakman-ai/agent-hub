import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  awaitMigrationWithDeadline,
  createMigrationLocalApi,
  legacyHubSources,
  MAX_ATTEMPTS,
  migrateRemoteMode,
  readLegacyReuseSources,
  acknowledgeStartupProjectId,
  peekStartupProjectId,
  type MigrationHubRecord,
  type RemoteModeMigrationDeps,
} from './remote-mode-migration.js';

const HUB = 'https://hub.example.com';
const OTHER = 'https://other.example.com';
const JWT = 'eyJhbGciOi.jwt.payload';
const KEY = 'ahub_savedpersonalkey0123456789';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'remote-mode-migration-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What the page does once it opened on the project: read it, then acknowledge it. */
function takeStartup(dataDir: string): string | null {
  const id = peekStartupProjectId(dataDir);
  if (id) acknowledgeStartupProjectId(dataDir, id);
  return id;
}

function put(name: string, value: unknown) {
  writeFileSync(path.join(dir, name), JSON.stringify(value));
}

function read(name: string): string | null {
  const p = path.join(dir, name);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

/** Remote mode on HUB with its JWT, plus a saved server on OTHER with a personal key. */
function seedRemoteMode() {
  put('connection.json', { mode: 'remote', remoteUrl: `${HUB}/`, apiKey: '' });
  put('auth-token.json', {
    token: JWT,
    origin: HUB,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  put('remote-orgs.json', [
    { id: 'a', name: 'Main Hub', mode: 'remote', remote_url: HUB },
    { id: 'b', name: 'Other', mode: 'remote', remote_url: OTHER, api_key: KEY },
  ]);
  put('active-org.json', { activeOrgId: 'a' });
}

type AddReuse = RemoteModeMigrationDeps['hubs']['addReuse'];

/**
 * A fake Hub service: addReuse "mints" with the JWT or reuses the personal
 * key it finds in the legacy files, the way the real service does.
 */
function fakeDeps(opts: { addReuse?: AddReuse; activeAgent?: string | null } = {}) {
  const stored: MigrationHubRecord[] = [];
  const signedOut: Array<{ url: string; message: string }> = [];
  const added: Array<[string, string]> = [];
  const linked = new Map<string, string>();
  const reuse = vi.fn<AddReuse>(
    opts.addReuse ??
      (async ({ url }) => {
        const src = readLegacyReuseSources(dir);
        const viaJwt = src.authRecord?.origin === url;
        const viaKey = src.savedServers.some((s) => s.remote_url === url && s.api_key === KEY);
        if (!viaJwt && !viaKey) {
          throw Object.assign(new Error('no saved sign-in'), { code: 'no_reusable_sign_in' });
        }
        const hub = { id: `hub-${stored.length + 1}`, url, status: 'ok' };
        const i = stored.findIndex((h) => h.url === url);
        if (i >= 0) stored.splice(i, 1);
        stored.push(hub);
        return { hub };
      }),
  );
  const deps: RemoteModeMigrationDeps = {
    dataDir: dir,
    hubs: {
      list: () => stored,
      addReuse: reuse,
      addSignedOut: ({ url, message }) => {
        signedOut.push({ url, message });
        if (!stored.some((h) => h.url === url)) {
          stored.push({ id: `out-${stored.length + 1}`, url, status: 'signed_out' });
        }
      },
    },
    local: {
      listHubProjects: async (hubId) =>
        hubId.startsWith('hub-') && stored.find((h) => h.id === hubId)?.url === HUB
          ? [
              { id: 'web', name: 'Web', agentIds: ['web-dev'] },
              { id: 'api', name: 'API', agentIds: ['api-dev', 'api-qa'] },
            ]
          : [{ id: 'docs', name: 'Docs', agentIds: ['docs-dev'] }],
      addHubProject: async (hubId, remoteProjectId) => {
        const key = `${stored.find((h) => h.id === hubId)?.url}|${remoteProjectId}`;
        if (!linked.has(key)) {
          linked.set(key, `local-${remoteProjectId}`);
          added.push([hubId, remoteProjectId]);
        }
        return linked.get(key)!;
      },
    },
    readActiveAgentId: async () => opts.activeAgent ?? null,
  };
  return { deps, reuse, stored, signedOut, added };
}

describe('remote mode migration', () => {
  it('signs in with the saved JWT and the saved personal key, and adds every project', async () => {
    seedRemoteMode();
    const { deps, reuse, added } = fakeDeps();
    const result = await migrateRemoteMode(deps);
    expect(reuse.mock.calls.map((c) => c[0])).toEqual([
      { url: HUB, label: undefined },
      { url: OTHER, label: 'Other' },
    ]);
    expect(added.map(([, p]) => p).sort()).toEqual(['api', 'docs', 'web']);
    expect(result.hubs).toEqual([
      { url: HUB, state: 'done', projects: 2 },
      { url: OTHER, state: 'done', projects: 1 },
    ]);
  });

  it('removes the remote-mode files and every plaintext secret after success', async () => {
    seedRemoteMode();
    await migrateRemoteMode(fakeDeps().deps);
    expect(read('connection.json')).toBeNull();
    expect(read('auth-token.json')).toBeNull();
    expect(read('remote-orgs.json')).toBeNull();
    expect(read('active-org.json')).toBeNull();
    const leftovers = ['remote-mode-migration.json'].map(read).join('\n');
    expect(leftovers).not.toContain(JWT);
    expect(leftovers).not.toContain(KEY);
    expect(readLegacyReuseSources(dir)).toEqual({
      connection: null,
      authRecord: null,
      savedServers: [],
    });
  });

  it('is idempotent: a rerun signs in to nothing and adds no project twice', async () => {
    seedRemoteMode();
    const first = fakeDeps();
    await migrateRemoteMode(first.deps);
    const reusesBefore = first.reuse.mock.calls.length;
    const addedBefore = first.added.length;
    const again = await migrateRemoteMode(first.deps);
    expect(again.skipped).toBe(true);
    expect(first.reuse.mock.calls.length).toBe(reusesBefore);
    expect(first.added.length).toBe(addedBefore);
  });

  it('does not sign in again for a Hub that already has a working key', async () => {
    seedRemoteMode();
    const { deps, reuse, stored } = fakeDeps();
    stored.push({ id: 'hub-9', url: HUB, status: 'ok' });
    await migrateRemoteMode(deps);
    expect(reuse.mock.calls.map((c) => c[0].url)).toEqual([OTHER]);
  });

  it('uses a stored key whose last check was unreachable before the expired remote-mode sign-in', async () => {
    seedRemoteMode();
    put('auth-token.json', {
      token: JWT,
      origin: HUB,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const { deps, reuse, stored, added } = fakeDeps();
    stored.push({ id: 'hub-1', url: HUB, status: 'unreachable' });
    const result = await migrateRemoteMode(deps);
    expect(reuse.mock.calls.map((c) => c[0].url)).toEqual([OTHER]);
    expect(result.hubs.find((h) => h.url === HUB)).toMatchObject({ state: 'done', projects: 2 });
    expect(added.filter(([hubId]) => hubId === 'hub-1').map(([, p]) => p)).toEqual(['web', 'api']);
  });

  it('falls back to the remote-mode sign-in when the Hub rejects the stored key', async () => {
    seedRemoteMode();
    const { deps, reuse, stored } = fakeDeps();
    stored.push({ id: 'old-key', url: HUB, status: 'ok' });
    const list = deps.local.listHubProjects;
    deps.local.listHubProjects = async (hubId) => {
      if (hubId === 'old-key') {
        throw Object.assign(new Error('The Hub rejected the saved key.'), { code: 'signed_out' });
      }
      return list(hubId);
    };
    const result = await migrateRemoteMode(deps);
    expect(reuse.mock.calls.map((c) => c[0].url)).toEqual([HUB, OTHER]);
    expect(result.hubs.find((h) => h.url === HUB)).toMatchObject({ state: 'done', projects: 2 });
  });

  it('retries next launch when the stored key cannot reach the Hub', async () => {
    seedRemoteMode();
    const { deps, reuse, stored } = fakeDeps();
    stored.push({ id: 'hub-1', url: HUB, status: 'unreachable' });
    const list = deps.local.listHubProjects;
    deps.local.listHubProjects = async (hubId) => {
      if (hubId === 'hub-1') {
        throw Object.assign(new Error('The Hub answered HTTP 502.'), { code: 'unreachable' });
      }
      return list(hubId);
    };
    const result = await migrateRemoteMode(deps);
    expect(result.hubs.find((h) => h.url === HUB)?.state).toBe('pending');
    expect(reuse.mock.calls.map((c) => c[0].url)).toEqual([OTHER]);
    expect(read('auth-token.json')).toContain(JWT);
  });

  it('lists a Hub with an expired JWT as signed out and still migrates the others', async () => {
    seedRemoteMode();
    put('auth-token.json', {
      token: JWT,
      origin: HUB,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const { deps, signedOut, added, stored } = fakeDeps({
      addReuse: async ({ url }) => {
        if (url === HUB) {
          throw Object.assign(new Error('Your saved sign-in has expired.'), { code: 'signed_out' });
        }
        const hub = { id: 'hub-1', url, status: 'ok' };
        stored.push(hub);
        return { hub };
      },
    });
    const result = await migrateRemoteMode(deps);
    expect(signedOut.map((s) => s.url)).toEqual([HUB]);
    expect(stored.find((h) => h.url === HUB)?.status).toBe('signed_out');
    expect(added.map(([, p]) => p)).toEqual(['docs']);
    expect(result.hubs.map((h) => [h.url, h.state])).toEqual([
      [HUB, 'failed'],
      [OTHER, 'done'],
    ]);
    // The expired JWT is useless and goes; the migrated Hub's saved key goes;
    // the failed Hub keeps its saved entry.
    expect(read('auth-token.json')).toBeNull();
    expect(read('remote-orgs.json')).toContain(HUB);
    expect(read('remote-orgs.json')).not.toContain(KEY);
  });

  it('keeps an offline Hub secrets for a retry on the next launch, then gives up', async () => {
    seedRemoteMode();
    let offline = true;
    const { deps, reuse } = fakeDeps();
    const real = reuse.getMockImplementation()!;
    reuse.mockImplementation(async (args) => {
      if (args.url === HUB && offline) {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'unreachable' });
      }
      return real(args);
    });

    const first = await migrateRemoteMode(deps);
    expect(first.hubs.find((h) => h.url === HUB)?.state).toBe('pending');
    // The JWT and HUB's connection stay; the settled Hub's saved key is gone.
    expect(read('auth-token.json')).toContain(JWT);
    expect(read('connection.json')).toContain(HUB);
    expect(read('remote-orgs.json')).not.toContain(KEY);

    offline = false;
    const second = await migrateRemoteMode(deps);
    expect(second.hubs.find((h) => h.url === HUB)).toMatchObject({ state: 'done', projects: 2 });
    expect(read('auth-token.json')).toBeNull();
    expect(read('connection.json')).toBeNull();

    // A Hub that stays offline is given up after MAX_ATTEMPTS launches.
    rmSync(path.join(dir, 'remote-mode-migration.json'));
    seedRemoteMode();
    const down = fakeDeps({
      addReuse: async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'unreachable' });
      },
    });
    for (let i = 1; i < MAX_ATTEMPTS; i++) await migrateRemoteMode(down.deps);
    expect(read('auth-token.json')).toContain(JWT);
    const last = await migrateRemoteMode(down.deps);
    expect(last.hubs.find((h) => h.url === HUB)?.state).toBe('failed');
    // Given up, but a Hub that never migrated keeps its saved sign-in.
    expect(read('auth-token.json')).toContain(JWT);
  });

  it('migrates a given-up Hub once the user signed in to it, then removes its saved sign-in', async () => {
    seedRemoteMode();
    const { deps, stored, added } = fakeDeps({
      addReuse: async () => {
        throw Object.assign(new Error('refused'), { code: 'signed_out' });
      },
    });
    await migrateRemoteMode(deps);
    expect(read('auth-token.json')).toContain(JWT);
    // The user signs in from Settings, Remote Hubs.
    const i = stored.findIndex((h) => h.url === HUB);
    stored.splice(i, 1, { id: 'hub-1', url: HUB, status: 'ok' });
    stored.push({ id: 'hub-2', url: OTHER, status: 'ok' });
    added.length = 0;
    const result = await migrateRemoteMode(deps);
    expect(result.hubs.map((h) => h.state)).toEqual(['done', 'done']);
    expect(added.length).toBe(3);
    expect(read('auth-token.json')).toBeNull();
    expect(read('connection.json')).toBeNull();
    expect(read('remote-orgs.json')).toBeNull();
  });

  it('treats a malformed project list as a retry, never as a Hub with no projects', async () => {
    seedRemoteMode();
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ projects: 'oops' }), { status: 200 }),
    );
    const { deps } = fakeDeps();
    deps.local = {
      ...deps.local,
      listHubProjects: createMigrationLocalApi(
        'http://127.0.0.1:3051/api',
        fetchImpl as unknown as typeof fetch,
      ).listHubProjects,
    };
    const result = await migrateRemoteMode(deps);
    expect(result.hubs.map((h) => h.state)).toEqual(['pending', 'pending']);
    expect(read('auth-token.json')).toContain(JWT);
    expect(read('connection.json')).toContain(HUB);
    expect(read('remote-orgs.json')).toContain(KEY);
  });

  it('opens on the local copy of the project that was active in remote mode, once', async () => {
    seedRemoteMode();
    const result = await migrateRemoteMode(fakeDeps({ activeAgent: 'api-qa' }).deps);
    expect(result.startupProjectId).toBe('local-api');
    expect(takeStartup(dir)).toBe('local-api');
    expect(takeStartup(dir)).toBeNull();
  });

  it('keeps the start project pending until the page acknowledges that exact project', async () => {
    seedRemoteMode();
    await migrateRemoteMode(fakeDeps({ activeAgent: 'web-dev' }).deps);
    expect(peekStartupProjectId(dir)).toBe('local-web');
    expect(peekStartupProjectId(dir)).toBe('local-web');
    expect(acknowledgeStartupProjectId(dir, 'local-api')).toBe(false);
    expect(peekStartupProjectId(dir)).toBe('local-web');
    expect(acknowledgeStartupProjectId(dir, 'local-web')).toBe(true);
    expect(peekStartupProjectId(dir)).toBeNull();
  });

  it('retries finding the start project on the next launch when the Hub page could not be read', async () => {
    seedRemoteMode();
    const { deps, added } = fakeDeps();
    let readable = false;
    deps.readActiveAgentId = vi.fn(async () => {
      if (!readable) throw new Error('timeout');
      return 'api-qa';
    });
    const first = await migrateRemoteMode(deps);
    expect(first.hubs.every((h) => h.state === 'done')).toBe(true);
    expect(first.startupProjectId).toBeNull();
    // The Hub's projects are in and the remote-mode files are gone ...
    expect(read('connection.json')).toBeNull();
    expect(read('remote-mode-migration.json')).not.toContain('completedAt');
    const addedFirst = added.length;

    // ... and the next launch still finds the project remote mode had open.
    readable = true;
    const second = await migrateRemoteMode(deps);
    expect(second.startupProjectId).toBe('local-api');
    expect(added.length).toBe(addedFirst);
    expect(read('remote-mode-migration.json')).toContain('completedAt');

    // Found once: a third launch does not look again.
    await migrateRemoteMode(deps);
    expect(deps.readActiveAgentId).toHaveBeenCalledTimes(2);
  });

  it('gives up on the start project after repeated read failures without blocking completion', async () => {
    seedRemoteMode();
    const { deps } = fakeDeps();
    deps.readActiveAgentId = vi.fn(async () => {
      throw new Error('offline');
    });
    for (let i = 0; i < MAX_ATTEMPTS; i++) await migrateRemoteMode(deps);
    expect(read('remote-mode-migration.json')).toContain('completedAt');
    await migrateRemoteMode(deps);
    expect(deps.readActiveAgentId).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it('does not retry when the Hub page was read and nothing was open', async () => {
    seedRemoteMode();
    const { deps } = fakeDeps({ activeAgent: null });
    const read1 = vi.fn(async () => null);
    deps.readActiveAgentId = read1;
    await migrateRemoteMode(deps);
    await migrateRemoteMode(deps);
    expect(read1).toHaveBeenCalledTimes(1);
    expect(read('remote-mode-migration.json')).toContain('completedAt');
  });

  it('keeps a refused Hub pending when it could not be listed as signed out', async () => {
    seedRemoteMode();
    const { deps } = fakeDeps({
      addReuse: async () => {
        throw Object.assign(new Error('expired'), { code: 'signed_out' });
      },
    });
    deps.hubs.addSignedOut = () => {
      throw new Error('disk full');
    };
    const result = await migrateRemoteMode(deps);
    expect(result.hubs.map((h) => h.state)).toEqual(['pending', 'pending']);
    expect(read('auth-token.json')).toContain(JWT);
  });

  it('leaves the start project alone when the active agent is unknown', async () => {
    seedRemoteMode();
    const result = await migrateRemoteMode(fakeDeps({ activeAgent: 'gone' }).deps);
    expect(result.startupProjectId).toBeNull();
  });

  it('skips desktop pairing connections, which are not Hubs, and drops their token', async () => {
    put('connection.json', {
      mode: 'remote',
      remoteUrl: 'http://192.168.1.20:3051',
      apiKey: 'ahpair_0123456789abcdef0123456789abcdef',
    });
    expect(legacyHubSources(dir)).toEqual([]);
    const { deps, reuse } = fakeDeps();
    const result = await migrateRemoteMode(deps);
    expect(result.skipped).toBe(true);
    expect(reuse).not.toHaveBeenCalled();
    expect(read('connection.json')).toBeNull();
  });
});

describe('temporary Hub failures', () => {
  it('keeps the saved sign-in after a failed key creation (HTTP 503) and succeeds next launch', async () => {
    seedRemoteMode();
    let hubDown = true;
    const { deps, reuse } = fakeDeps();
    const real = reuse.getMockImplementation()!;
    reuse.mockImplementation(async (args) => {
      if (args.url === HUB && hubDown) {
        throw Object.assign(new Error('The Hub did not create a key (HTTP 503).'), {
          code: 'mint_failed',
        });
      }
      return real(args);
    });
    const first = await migrateRemoteMode(deps);
    expect(first.hubs.find((h) => h.url === HUB)?.state).toBe('pending');
    expect(read('auth-token.json')).toContain(JWT);
    expect(read('connection.json')).toContain(HUB);

    hubDown = false;
    const second = await migrateRemoteMode(deps);
    expect(second.hubs.find((h) => h.url === HUB)).toMatchObject({ state: 'done', projects: 2 });
    expect(read('auth-token.json')).toBeNull();
  });
});

describe('launch deadline', () => {
  afterEach(() => vi.useRealTimers());

  it('opens the window at the deadline and reports the start project when a slow migration ends', async () => {
    vi.useFakeTimers();
    seedRemoteMode();
    const { deps } = fakeDeps({ activeAgent: 'web-dev' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = { ...deps, local: { ...deps.local } };
    slow.local.listHubProjects = async (hubId) => {
      await gate;
      return deps.local.listHubProjects(hubId);
    };
    const late = vi.fn();
    const waiting = awaitMigrationWithDeadline(migrateRemoteMode(slow), {
      waitMs: 20_000,
      onLateStartupProject: late,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await waiting).toBe('deadline');
    expect(late).not.toHaveBeenCalled();

    vi.useRealTimers();
    release();
    await vi.waitFor(() => expect(late).toHaveBeenCalledWith('local-web'));
    // The page then takes it once, through the same hand-out as at startup.
    expect(takeStartup(dir)).toBe('local-web');
    expect(takeStartup(dir)).toBeNull();
  });

  it('keeps the start project consumed when the page takes it while another Hub is still pending', async () => {
    seedRemoteMode();
    const { deps } = fakeDeps({ activeAgent: 'web-dev' });
    let releaseOther!: () => void;
    const otherGate = new Promise<void>((r) => (releaseOther = r));
    let hubDone!: () => void;
    const hubFinished = new Promise<void>((r) => (hubDone = r));
    const slow = { ...deps, local: { ...deps.local } };
    slow.local.listHubProjects = async (hubId) => {
      const projects = await deps.local.listHubProjects(hubId);
      if (projects.some((p) => p.id === 'docs')) {
        hubDone();
        await otherGate;
      }
      return projects;
    };
    const late = vi.fn();
    const waiting = awaitMigrationWithDeadline(migrateRemoteMode(slow), {
      waitMs: 0,
      onLateStartupProject: late,
    });
    expect(await waiting).toBe('deadline');
    await hubFinished;
    // The active Hub is done; the page takes the start project now.
    expect(takeStartup(dir)).toBe('local-web');

    releaseOther();
    await vi.waitFor(() => expect(read('remote-mode-migration.json')).toContain('completedAt'));
    expect(takeStartup(dir)).toBeNull();
    expect(late).not.toHaveBeenCalled();
    // A later launch does not hand it out again either.
    expect((await migrateRemoteMode(deps)).startupProjectId).toBeNull();
    expect(takeStartup(dir)).toBeNull();
  });

  it('does not report a start project the window already got at launch', async () => {
    seedRemoteMode();
    const late = vi.fn();
    const outcome = await awaitMigrationWithDeadline(
      migrateRemoteMode(fakeDeps({ activeAgent: 'web-dev' }).deps),
      { waitMs: 20_000, onLateStartupProject: late },
    );
    expect(outcome).toBe('done');
    expect(late).not.toHaveBeenCalled();
  });
});

describe('migration local API', () => {
  it('returns the existing project when a Hub project was already added', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ project: { id: 'web' } }), { status: 201 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'already', code: 'already_added', projectId: 'web' }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Signed out', code: 'signed_out' }), { status: 422 }),
      );
    const api = createMigrationLocalApi('http://127.0.0.1:3051/api', fetchImpl as typeof fetch);
    expect(await api.addHubProject('h1', 'web')).toBe('web');
    expect(await api.addHubProject('h1', 'web')).toBe('web');
    await expect(api.addHubProject('h1', 'web')).rejects.toMatchObject({ code: 'signed_out' });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3051/api/local/linked-projects');
    expect(JSON.parse(String(init.body))).toEqual({ hubId: 'h1', remoteProjectId: 'web' });
  });
});
