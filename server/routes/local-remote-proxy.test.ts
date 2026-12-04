import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import createLocalRemoteProxyRoutes from './local-remote-proxy.js';
import { setRemoteHubBridge, type RemoteHubBridge } from '../remote-hubs.js';
import {
  applyRemoteBoardSpawnEnv,
  BOARD_PROJECT_ENV,
  BOARD_URL_ENV,
  isProxiedRemotePath,
  listRemoteCardsForSession,
  recordRemoteCard,
  reconcileRemoteCardOwner,
  currentClaimSeq,
  forgetRemoteCard,
  relinkRemoteCardsToSession,
  setRemoteCardLinkDb,
} from '../remote-board-link.js';
import type { Project } from '../types.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from '../desktop-runner/turn-context.js';

const SECRET = 'ahub_personalkey000000';
const HUB = 'https://hub.example.com';

let project: Project;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
let db: Database.Database;
const fetchMock = vi.fn();
const bridgeOps: Array<{ op: string; args: unknown }> = [];

type Call = { url: string; method: string; headers: Headers; body: unknown };
function calls(): Call[] {
  return (fetchMock.mock.calls as Array<[string, RequestInit]>).map(([url, init]) => ({
    url,
    method: init.method ?? 'GET',
    headers: new Headers(init.headers),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }));
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(
    createLocalRemoteProxyRoutes({
      findProject: (id) => (id === project.id ? project : null),
    }),
  );
  return app;
}

const BASE = '/api/local/remote-proxy/api/projects/local-acme';

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  project = {
    id: 'local-acme',
    name: 'acme',
    cwd: '/tmp/acme',
    ahw: '/tmp/acme',
    workInPlace: true,
    agents: [],
    remoteLink: {
      hubId: 'h1',
      hubUrl: HUB,
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: 'agenthub',
      linkedAt: '2026-12-01T00:00:00.000Z',
    },
  } as unknown as Project;
  db = new Database(':memory:');
  setRemoteCardLinkDb(db);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => json({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
  bridgeOps.length = 0;
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string, args: unknown) => {
      bridgeOps.push({ op, args });
      if (op === 'getKey') return { url: HUB, hubId: 'h1', key: SECRET };
      if (op === 'markSignedOut') return {};
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  setRemoteCardLinkDb(null);
  db.close();
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

/**
 * A remote board for relink tests. GET board/cards lists `owners`; PUT on a
 * card honours `expectedSessionId` the way the real route does.
 */
function fakeRemoteBoard(
  owners: Record<string, string | null>,
  opts: { beforePut?: (cardId: string) => Promise<void> | void; failPut?: string[] } = {},
) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const path = url.slice(`${HUB}/api/projects/acme/`.length);
    const method = init.method ?? 'GET';
    if (method === 'GET' && path === 'board/cards') {
      return json(Object.entries(owners).map(([id, session_id]) => ({ id, session_id })));
    }
    const m = /^board\/cards\/([^/]+)$/.exec(path);
    if (method === 'PUT' && m) {
      const id = m[1];
      await opts.beforePut?.(id);
      if (opts.failPut?.includes(id)) return json({ error: 'nope' }, 500);
      if (!(id in owners)) return json({ error: 'Card not found' }, 404);
      const body = JSON.parse(String(init.body)) as Record<string, string | null>;
      if ('expectedSessionId' in body && owners[id] !== body.expectedSessionId) {
        return json({ error: "The card's session changed.", code: 'session_changed' }, 409);
      }
      if ('sessionId' in body) owners[id] = body.sessionId;
      return json({ id, session_id: owners[id] });
    }
    return json({ ok: true });
  });
}

const puts = () => calls().filter((c) => c.method === 'PUT');

describe('remote board proxy allowlist', () => {
  it('accepts board and wiki paths only', () => {
    for (const ok of [
      'board',
      'board/cards',
      'board/cards/c1/comments',
      'board/epics',
      'board/phases/reorder',
      'board/cards/c1/blockers',
      'board/card-templates',
      'wiki',
      'wiki/search',
      'wiki/some-slug',
      'skills',
      'skills/my-skill',
    ]) {
      expect(isProxiedRemotePath(ok), ok).toBe(true);
    }
    expect(isProxiedRemotePath('skills', 'POST')).toBe(true);
    expect(isProxiedRemotePath('skills/my-skill', 'PUT')).toBe(true);
    expect(isProxiedRemotePath('skills/%2e%2e', 'PUT')).toBe(false);
    for (const bad of [
      'pulls',
      'wiki-files',
      'finalize/runs',
      'boardx',
      'board/../pulls',
      'board/%2e%2e/pulls',
      'wiki/a%2Fb',
      'board/',
      '',
    ]) {
      expect(isProxiedRemotePath(bad), bad).toBe(false);
    }
  });

  it('accepts notes and memory for reads only', () => {
    for (const ok of ['notes', 'notes/n1', 'memory']) {
      expect(isProxiedRemotePath(ok, 'GET'), ok).toBe(true);
      for (const write of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(isProxiedRemotePath(ok, write), `${write} ${ok}`).toBe(false);
      }
    }
    expect(isProxiedRemotePath('memory/2026-12-01', 'GET')).toBe(false);
    expect(isProxiedRemotePath('notes/../pulls', 'GET')).toBe(false);
    expect(isProxiedRemotePath('board/cards', 'POST')).toBe(true);
  });

  it('forwards a notes read and refuses a notes write', async () => {
    fetchMock.mockResolvedValueOnce(json([]));
    const read = await request(makeApp()).get(`${BASE}/notes?q=paycom`);
    expect(read.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/projects/acme/notes?q=paycom');
    const write = await request(makeApp()).post(`${BASE}/notes`).send({ title: 'x' });
    expect(write.status).toBe(404);
    expect(write.body.code).toBe('not_proxied');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for paths outside board and wiki without calling the remote', async () => {
    const res = await request(makeApp()).get(`${BASE}/pulls`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_proxied');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 404 outside local mode and for unlinked projects', async () => {
    delete process.env.AGENT_HUB_MODE;
    expect((await request(makeApp()).get(`${BASE}/board`)).status).toBe(404);
    process.env.AGENT_HUB_MODE = 'local';
    delete project.remoteLink;
    const res = await request(makeApp()).get(`${BASE}/board`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_linked');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('remote board proxy forwarding', () => {
  it('rewrites the project id, keeps the query, and sends only the user key', async () => {
    fetchMock.mockResolvedValueOnce(json({ results: [] }));
    const res = await request(makeApp())
      .get(`${BASE}/wiki/search?q=deploy&mode=fts`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .set('X-API-Key', 'local-key');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [] });
    const [c] = calls();
    expect(c.url).toBe(`${HUB}/api/projects/acme/wiki/search?q=deploy&mode=fts`);
    expect(c.headers.get('X-API-Key')).toBe(SECRET);
    expect(c.headers.get('X-Agent-Hub-Session-Id')).toBeNull();
  });

  it('passes remote errors through unchanged', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Card not found' }, 404));
    const res = await request(makeApp()).get(`${BASE}/board/cards/nope`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Card not found' });
  });

  it('marks the Hub signed out and answers signed_out when the remote rejects the key', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Unauthorized' }, 401));
    const res = await request(makeApp()).get(`${BASE}/board`);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('signed_out');
    expect(res.body.error).toContain('hub.example.com');
    expect(bridgeOps.some((o) => o.op === 'markSignedOut')).toBe(true);
  });

  it('answers signed_out when the desktop app holds no usable key', async () => {
    setRemoteHubBridge({
      available: () => true,
      request: (async () => {
        const { RemoteHubBridgeError } = await import('../remote-hubs.js');
        throw new RemoteHubBridgeError('signed_out', 'Signed out');
      }) as RemoteHubBridge['request'],
    });
    const res = await request(makeApp()).get(`${BASE}/board`);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('signed_out');
  });

  it('answers remote_unreachable on a network failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const res = await request(makeApp()).get(`${BASE}/board`);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      error: 'remote Hub unreachable: hub.example.com',
      code: 'remote_unreachable',
    });
  });
});

describe('cards created from a local session', () => {
  it('strips the session id, records the card and adds a provenance comment', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'card-1', title: 'Fix it' }, 201))
      .mockResolvedValueOnce(json({ id: 'comment-1' }, 201));
    const res = await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send({ title: 'Fix it', columnId: 'col', session_id: 'local-s1' });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('card-1');
    const [create, comment] = calls();
    expect(create.url).toBe(`${HUB}/api/projects/acme/board/cards`);
    expect(create.body).toEqual({ title: 'Fix it', columnId: 'col' });
    expect(comment.url).toBe(`${HUB}/api/projects/acme/board/cards/card-1/comments`);
    expect((comment.body as { content: string }).content).toMatch(
      /^Created from a local session on .+\.$/,
    );
    expect(await listRemoteCardsForSession('local-s1')).toEqual([
      {
        localSessionId: 'local-s1',
        hubUrl: HUB,
        remoteProjectId: 'acme',
        cardId: 'card-1',
        relinkedSessionId: null,
      },
    ]);
  });

  it('forwards the cloud id of a session the cloud Hub runs on this machine', async () => {
    setDesktopRunnerSystemPrompt('cloud-s9', 'prompt');
    clearDesktopRunnerSystemPrompt('cloud-s9');
    fetchMock.mockResolvedValue(json({ id: 'card-9', session_id: 'cloud-s9' }, 201));
    await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'cloud-s9')
      .send({ title: 'Direct', columnId: 'col' });
    await request(makeApp())
      .put(`${BASE}/board/cards/card-9`)
      .set('X-Agent-Hub-Session-Id', 'cloud-s9')
      .send({ sessionId: 'cloud-s9' });
    const [create, update] = calls();
    expect(create.body).toEqual({ title: 'Direct', columnId: 'col', session_id: 'cloud-s9' });
    expect(update.body).toEqual({ sessionId: 'cloud-s9' });
    // Linked on the remote already: no comment, nothing for a handoff to relink.
    expect(calls()).toHaveLength(2);
    expect(await listRemoteCardsForSession('cloud-s9')).toEqual([]);
  });

  it('names the cloud session on an epic it creates, so the remote links the epic to it', async () => {
    setDesktopRunnerSystemPrompt('cloud-s10', 'prompt');
    clearDesktopRunnerSystemPrompt('cloud-s10');
    fetchMock.mockResolvedValue(json({ id: 'epic-1' }, 201));
    await request(makeApp())
      .post(`${BASE}/board/epics`)
      .set('X-Agent-Hub-Session-Id', 'cloud-s10')
      .send({ name: 'Planned locally' });
    await request(makeApp())
      .post(`${BASE}/board/epics`)
      .set('X-Agent-Hub-Session-Id', 'cloud-s10')
      .send({ name: 'Opted out', sessionId: null });
    const [created, optedOut] = calls();
    expect(created.body).toEqual({ name: 'Planned locally', sessionId: 'cloud-s10' });
    expect(optedOut.body).toEqual({ name: 'Opted out', sessionId: null });
  });

  it('records a card created with only the session header', async () => {
    fetchMock.mockResolvedValue(json({ id: 'card-2' }, 201));
    await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send({ title: 'Other', columnId: 'col' });
    expect((await listRemoteCardsForSession('local-s1')).map((c) => c.cardId)).toEqual(['card-2']);
  });

  it('does not record a card the caller opted out of linking', async () => {
    fetchMock.mockResolvedValue(json({ id: 'card-3' }, 201));
    await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send({ title: 'Unlinked', columnId: 'col', sessionId: null });
    expect(calls()[0].body).toEqual({ title: 'Unlinked', columnId: 'col' });
    expect(await listRemoteCardsForSession('local-s1')).toEqual([]);
  });

  it('does not claim an existing card returned by title dedup', async () => {
    fetchMock.mockResolvedValue(
      json({ id: 'someone-elses' }, 200, { 'X-Agent-Hub-Card-Deduplicated': 'title' }),
    );
    const res = await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send({ title: 'Dup', columnId: 'col' });
    expect(res.headers['x-agent-hub-card-deduplicated']).toBe('title');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await listRemoteCardsForSession('local-s1')).toEqual([]);
  });

  it('records a card the agent links to its session on update', async () => {
    fetchMock.mockResolvedValue(json({ id: 'card-9' }));
    await request(makeApp())
      .put(`${BASE}/board/cards/card-9`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send({ sessionId: 'local-s1', priority: 'high' });
    expect(calls()[0].body).toEqual({ priority: 'high', sessionId: null });
    expect((await listRemoteCardsForSession('local-s1')).map((c) => c.cardId)).toEqual(['card-9']);
  });
});

describe('unlinking a card from a local session', () => {
  async function linkThenUpdate(update: Record<string, unknown>, status = 200) {
    fetchMock.mockResolvedValueOnce(json({ id: 'card-9' }));
    await request(makeApp())
      .put(`${BASE}/board/cards/card-9`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send({ sessionId: 'local-s1' });
    expect((await listRemoteCardsForSession('local-s1')).map((c) => c.cardId)).toEqual(['card-9']);
    fetchMock.mockResolvedValueOnce(json({ id: 'card-9' }, status));
    return request(makeApp())
      .put(`${BASE}/board/cards/card-9`)
      .set('X-Agent-Hub-Session-Id', 'local-s1')
      .send(update);
  }

  it('forgets the card on sessionId null, so the handoff does not relink it', async () => {
    const res = await linkThenUpdate({ sessionId: null });
    expect(res.status).toBe(200);
    expect(calls()[1].body).toEqual({});
    expect(await listRemoteCardsForSession('local-s1')).toEqual([]);
    fetchMock.mockClear();
    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: [],
      skipped: [],
      failed: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forgets the card when it is pointed at another session', async () => {
    await linkThenUpdate({ session_id: 'someone-else' });
    expect(await listRemoteCardsForSession('local-s1')).toEqual([]);
  });

  it('keeps the card when the remote refuses the unlink', async () => {
    const res = await linkThenUpdate({ sessionId: null }, 404);
    expect(res.status).toBe(404);
    expect((await listRemoteCardsForSession('local-s1')).map((c) => c.cardId)).toEqual(['card-9']);
  });

  it('leaves the mapping alone on updates that do not mention a session', async () => {
    await linkThenUpdate({ priority: 'low' });
    expect((await listRemoteCardsForSession('local-s1')).map((c) => c.cardId)).toEqual(['card-9']);
  });
});

describe('one local owner per remote card', () => {
  const target = { hubUrl: HUB, projectId: 'acme' };

  async function link(sessionId: string, cardId = 'card-9') {
    fetchMock.mockResolvedValueOnce(json({ id: cardId, session_id: null }));
    await request(makeApp())
      .put(`${BASE}/board/cards/${cardId}`)
      .set('X-Agent-Hub-Session-Id', sessionId)
      .send({ sessionId });
  }

  const owned = async (sessionId: string) =>
    (await listRemoteCardsForSession(sessionId)).map((c) => c.cardId);

  it('moves a card linked to A and then B to B, so handing off A leaves it alone', async () => {
    await link('local-a');
    await link('local-b');
    expect(await owned('local-a')).toEqual([]);
    expect(await owned('local-b')).toEqual(['card-9']);

    fetchMock.mockClear();
    expect(await relinkRemoteCardsToSession('local-a', 'cloud-a')).toEqual({
      relinked: [],
      skipped: [],
      failed: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips a card another session claims while the handoff is running', async () => {
    await recordRemoteCard('local-a', target, 'card-1', await currentClaimSeq());
    await recordRemoteCard('local-a', target, 'card-2', await currentClaimSeq());
    fakeRemoteBoard(
      { 'card-1': null, 'card-2': null },
      {
        beforePut: async (id) => {
          if (id === 'card-1')
            await recordRemoteCard('local-b', target, 'card-2', await currentClaimSeq());
        },
      },
    );
    expect(await relinkRemoteCardsToSession('local-a', 'cloud-a')).toEqual({
      relinked: ['card-1'],
      skipped: [],
      failed: [],
    });
    expect(puts().map((c) => c.url)).toEqual([`${HUB}/api/projects/acme/board/cards/card-1`]);
    expect(await owned('local-b')).toEqual(['card-2']);
  });

  it("B's link of a new card before A's create response arrives is kept", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST' && url.endsWith('/board/cards')) {
        // The card exists remotely; B links it while A's response is in flight.
        await recordRemoteCard('local-b', target, 'card-new', await currentClaimSeq());
        return json({ id: 'card-new', session_id: null }, 201);
      }
      return json({ id: 'comment' }, 201);
    });
    const res = await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-a')
      .send({ title: 'New', columnId: 'col' });
    expect(res.status).toBe(201);
    expect(await owned('local-b')).toEqual(['card-new']);
    expect(await owned('local-a')).toEqual([]);
  });

  it("B's link and unlink of a new card before A's create response arrives stay unlinked", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST' && url.endsWith('/board/cards')) {
        await recordRemoteCard('local-b', target, 'card-new', await currentClaimSeq());
        await forgetRemoteCard(target, 'card-new', await currentClaimSeq());
        return json({ id: 'card-new', session_id: null }, 201);
      }
      return json({ id: 'comment' }, 201);
    });
    await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-a')
      .send({ title: 'New', columnId: 'col' });
    expect(await owned('local-a')).toEqual([]);
    expect(await owned('local-b')).toEqual([]);

    fetchMock.mockClear();
    expect(await relinkRemoteCardsToSession('local-a', 'cloud-a')).toEqual({
      relinked: [],
      skipped: [],
      failed: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an unlink of a new card before A's create response arrives is kept", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST' && url.endsWith('/board/cards')) {
        // B unlinks the card through the proxy; nobody has recorded it locally yet.
        fetchMock.mockImplementationOnce(async () => json({ id: 'card-new', session_id: null }));
        await request(makeApp())
          .put(`${BASE}/board/cards/card-new`)
          .set('X-Agent-Hub-Session-Id', 'local-b')
          .send({ sessionId: null })
          .expect(200);
        return json({ id: 'card-new', session_id: null }, 201);
      }
      return json({ id: 'comment' }, 201);
    });
    await request(makeApp())
      .post(`${BASE}/board/cards`)
      .set('X-Agent-Hub-Session-Id', 'local-a')
      .send({ title: 'New', columnId: 'col' });
    expect(await owned('local-a')).toEqual([]);

    fetchMock.mockClear();
    expect(await relinkRemoteCardsToSession('local-a', 'cloud-a')).toEqual({
      relinked: [],
      skipped: [],
      failed: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a drop on a card with no row still blocks an older claim', async () => {
    const before = await currentClaimSeq();
    await forgetRemoteCard(target, 'fresh', await currentClaimSeq());
    expect(await recordRemoteCard('local-a', target, 'fresh', before)).toBe(false);
    expect(await owned('local-a')).toEqual([]);
  });

  it('a dropped card keeps its claim number, so a stale write cannot bring it back', async () => {
    const before = await currentClaimSeq();
    await recordRemoteCard('local-a', target, 'card-9', await currentClaimSeq());
    await forgetRemoteCard(target, 'card-9', await currentClaimSeq());
    expect(await recordRemoteCard('local-a', target, 'card-9', before)).toBe(false);
    expect(await owned('local-a')).toEqual([]);
    // A write that saw the drop can claim it again.
    expect(await recordRemoteCard('local-b', target, 'card-9', await currentClaimSeq())).toBe(true);
    expect(await owned('local-b')).toEqual(['card-9']);
  });

  it('record and forget are compare-and-set on the claim number', async () => {
    const before = await currentClaimSeq();
    expect(await recordRemoteCard('local-a', target, 'card-9', before)).toBe(true);
    // A claim read before A's claim cannot replace or drop it.
    expect(await recordRemoteCard('local-b', target, 'card-9', before)).toBe(false);
    await forgetRemoteCard(target, 'card-9', before);
    expect(await owned('local-a')).toEqual(['card-9']);
    // One read after it can.
    expect(await recordRemoteCard('local-b', target, 'card-9', await currentClaimSeq())).toBe(true);
    expect(await owned('local-b')).toEqual(['card-9']);
  });

  it('a link takes the card from a remote session on the remote too', async () => {
    await link('local-a');
    expect(calls()[0].body).toEqual({ sessionId: null });
  });

  it('forgets a card deleted through the proxy', async () => {
    await link('local-a');
    fetchMock.mockResolvedValueOnce(json({ ok: true }));
    await request(makeApp()).delete(`${BASE}/board/cards/card-9`);
    expect(await owned('local-a')).toEqual([]);
  });

  it('forgets a card assigned to a new remote session', async () => {
    await link('local-a');
    fetchMock.mockResolvedValueOnce(
      json({ sessionId: 'remote-1', card: { id: 'card-9', session_id: 'remote-1' } }),
    );
    await request(makeApp()).post(`${BASE}/board/cards/card-9/assign`).send({ agentId: 'dev' });
    expect(await owned('local-a')).toEqual([]);
  });

  it('forgets a card whose write response shows another remote owner', async () => {
    await link('local-a');
    fetchMock.mockResolvedValueOnce(json({ id: 'card-9', session_id: 'remote-2' }));
    await request(makeApp()).post(`${BASE}/board/cards/card-9/move`).send({ columnId: 'c2' });
    expect(await owned('local-a')).toEqual([]);
  });

  it('keeps a card the handoff relinked when the remote shows the cloud session', async () => {
    await recordRemoteCard('local-a', target, 'card-9', await currentClaimSeq());
    fakeRemoteBoard({ 'card-9': null });
    expect((await relinkRemoteCardsToSession('local-a', 'cloud-a')).relinked).toEqual(['card-9']);
    fetchMock.mockResolvedValueOnce(json({ id: 'card-9', session_id: 'cloud-a' }));
    await request(makeApp()).post(`${BASE}/board/cards/card-9/move`).send({ columnId: 'c2' });
    expect(await owned('local-a')).toEqual(['card-9']);
  });

  it('a session that links a handed-off card claims it again', async () => {
    await recordRemoteCard('local-a', target, 'card-9', await currentClaimSeq());
    fakeRemoteBoard({ 'card-9': null });
    expect((await relinkRemoteCardsToSession('local-a', 'cloud-a')).relinked).toEqual(['card-9']);
    await recordRemoteCard('local-b', target, 'card-9', await currentClaimSeq());
    const [row] = await listRemoteCardsForSession('local-b');
    expect(row.relinkedSessionId).toBeNull();
  });
});

describe('relinkRemoteCardsToSession', () => {
  const target = { hubUrl: HUB, projectId: 'acme' };
  const owned = async (sessionId: string) =>
    (await listRemoteCardsForSession(sessionId)).map((c) => c.cardId);

  it('points every card the session owns at the cloud session, once', async () => {
    await recordRemoteCard('local-s1', target, 'card-1', await currentClaimSeq());
    await recordRemoteCard('local-s1', target, 'card-2', await currentClaimSeq());
    await recordRemoteCard('local-other', target, 'card-3', await currentClaimSeq());
    const owners: Record<string, string | null> = {
      'card-1': null,
      'card-2': null,
      'card-3': null,
    };
    fakeRemoteBoard(owners, { failPut: ['card-2'] });

    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: ['card-1'],
      skipped: [],
      failed: [{ cardId: 'card-2', error: 'HTTP 500' }],
    });
    expect(puts().map((c) => [c.url, c.body])).toEqual([
      [
        `${HUB}/api/projects/acme/board/cards/card-1`,
        { sessionId: 'cloud-7', expectedSessionId: null },
      ],
      [
        `${HUB}/api/projects/acme/board/cards/card-2`,
        { sessionId: 'cloud-7', expectedSessionId: null },
      ],
    ]);
    expect(owners['card-3']).toBeNull();

    fetchMock.mockClear();
    fakeRemoteBoard(owners);
    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: ['card-2'],
      skipped: [],
      failed: [],
    });
    expect(puts().map((c) => c.url)).toEqual([`${HUB}/api/projects/acme/board/cards/card-2`]);
  });

  /**
   * Run A's handoff while `session` links card-9 through the proxy during A's
   * read of the board. Without the lock the link lands before A's write; with
   * it, it waits (A goes on after a 100ms cap) and lands after.
   */
  async function handoffWithLinkDuringRead(session: string) {
    await recordRemoteCard('local-a', target, 'card-9', await currentClaimSeq());
    const owners: Record<string, string | null> = { 'card-9': null };
    fakeRemoteBoard(owners);
    const base = fetchMock.getMockImplementation()!;
    let link: Promise<unknown> | null = null;
    let linkArrived!: () => void;
    const linkAtRemote = new Promise<void>((r) => (linkArrived = r));
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (method === 'PUT' && link && JSON.parse(String(init.body)).sessionId === null) {
        linkArrived();
      }
      const res = await base(url, init);
      if (method === 'GET' && !link) {
        link = request(makeApp())
          .put(`${BASE}/board/cards/card-9`)
          .set('X-Agent-Hub-Session-Id', session)
          .send({ sessionId: session })
          .then((r) => r);
        await Promise.race([linkAtRemote, new Promise((r) => setTimeout(r, 100))]);
      }
      return res;
    });
    const result = await relinkRemoteCardsToSession('local-a', 'cloud-a');
    await link;
    return { result, owners };
  }

  /** The remote owner and the local claim row tell the same story. */
  async function expectConsistent(owners: Record<string, string | null>) {
    const rows = [
      ...(await listRemoteCardsForSession('local-a')),
      ...(await listRemoteCardsForSession('local-b')),
    ].filter((c) => c.cardId === 'card-9');
    expect(rows.length).toBeLessThanOrEqual(1);
    // A locally owned card shows on the remote as no owner, or as the cloud
    // session its handoff recorded.
    if (rows[0]) expect(owners['card-9']).toBe(rows[0].relinkedSessionId);
  }

  it('A renewing its own claim during the handoff board read leaves remote and local in step', async () => {
    const { owners } = await handoffWithLinkDuringRead('local-a');
    await expectConsistent(owners);
    // Ordered after the handoff: A's renewed link takes the card back locally.
    expect(owners['card-9']).toBeNull();
    expect((await listRemoteCardsForSession('local-a'))[0]?.relinkedSessionId).toBeNull();
  });

  it('B linking the same card during the handoff board read leaves remote and local in step', async () => {
    const { owners } = await handoffWithLinkDuringRead('local-b');
    await expectConsistent(owners);
    expect(await owned('local-b')).toEqual(['card-9']);
    expect(await owned('local-a')).toEqual([]);
  });

  it("B's link of the same card during A's handoff write waits for it and wins", async () => {
    await recordRemoteCard('local-a', target, 'card-9', await currentClaimSeq());
    const owners: Record<string, string | null> = { 'card-9': null };
    let bLink: Promise<unknown> | null = null;
    let bArrived!: () => void;
    const bAtRemote = new Promise<void>((resolve) => (bArrived = resolve));
    fakeRemoteBoard(owners, {
      beforePut: async (id) => {
        if (id !== 'card-9') return;
        if (bLink) {
          bArrived();
          return;
        }
        // Fired while A holds the card's lock. Give B's write every chance to
        // reach the remote first; with the lock it cannot, so A goes on after
        // the cap.
        bLink = request(makeApp())
          .put(`${BASE}/board/cards/card-9`)
          .set('X-Agent-Hub-Session-Id', 'local-b')
          .send({ sessionId: 'local-b' })
          .then((r) => r);
        await Promise.race([bAtRemote, new Promise((r) => setTimeout(r, 100))]);
      },
    });
    const result = await relinkRemoteCardsToSession('local-a', 'cloud-a');
    expect(result.relinked).toEqual(['card-9']);
    await bLink;
    // Order on the remote: A's handoff, then B's takeover. B ends up owning it
    // locally and the remote shows no owner, not cloud-a.
    expect(puts().map((c) => c.body)).toEqual([
      { sessionId: 'cloud-a', expectedSessionId: null },
      { sessionId: null },
    ]);
    expect(owners['card-9']).toBeNull();
    expect(await owned('local-b')).toEqual(['card-9']);
    expect(await owned('local-a')).toEqual([]);
  });

  it('a stale board read cannot drop a claim made after it', async () => {
    await recordRemoteCard('local-a', target, 'card-9', await currentClaimSeq());
    const seen = await currentClaimSeq();
    await recordRemoteCard('local-b', target, 'card-9', await currentClaimSeq());
    expect(
      await reconcileRemoteCardOwner(target, { id: 'card-9', session_id: 'remote-x' }, seen),
    ).toBe(true);
    expect(await owned('local-b')).toEqual(['card-9']);
  });

  it('leaves a card alone that a remote session claimed before the handoff', async () => {
    await recordRemoteCard('local-s1', target, 'card-1', await currentClaimSeq());
    const owners: Record<string, string | null> = { 'card-1': 'remote-x' };
    fakeRemoteBoard(owners);
    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: [],
      skipped: [{ cardId: 'card-1', reason: 'claimed' }],
      failed: [],
    });
    expect(puts()).toEqual([]);
    expect(owners['card-1']).toBe('remote-x');
    expect(await owned('local-s1')).toEqual([]);
  });

  it('does not overwrite a claim that lands between the read and the write', async () => {
    await recordRemoteCard('local-s1', target, 'card-1', await currentClaimSeq());
    const owners: Record<string, string | null> = { 'card-1': null };
    fakeRemoteBoard(owners, {
      beforePut: () => {
        owners['card-1'] = 'remote-y';
      },
    });
    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: [],
      skipped: [{ cardId: 'card-1', reason: 'claimed' }],
      failed: [],
    });
    expect(owners['card-1']).toBe('remote-y');
    expect(await owned('local-s1')).toEqual([]);
  });

  it('drops a card deleted on the remote', async () => {
    await recordRemoteCard('local-s1', target, 'gone', await currentClaimSeq());
    fakeRemoteBoard({});
    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: [],
      skipped: [{ cardId: 'gone', reason: 'deleted' }],
      failed: [],
    });
    expect(await owned('local-s1')).toEqual([]);
  });

  it('counts a card already on the cloud session as relinked without writing', async () => {
    await recordRemoteCard('local-s1', target, 'card-1', await currentClaimSeq());
    fakeRemoteBoard({ 'card-1': 'cloud-7' });
    expect((await relinkRemoteCardsToSession('local-s1', 'cloud-7')).relinked).toEqual(['card-1']);
    expect(puts()).toEqual([]);
  });

  it('reports cards it could not reach', async () => {
    await recordRemoteCard('local-s1', target, 'card-1', await currentClaimSeq());
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    expect(await relinkRemoteCardsToSession('local-s1', 'cloud-7')).toEqual({
      relinked: [],
      skipped: [],
      failed: [{ cardId: 'card-1', error: 'remote Hub unreachable: hub.example.com' }],
    });
    expect(await owned('local-s1')).toEqual(['card-1']);
  });
});

describe('applyRemoteBoardSpawnEnv', () => {
  it('points a linked project at the local proxy with the local project id', () => {
    const env: Record<string, string | undefined> = {};
    applyRemoteBoardSpawnEnv(env, project, 'http://127.0.0.1:3051/');
    expect(env).toEqual({
      [BOARD_URL_ENV]: 'http://127.0.0.1:3051/api/local/remote-proxy',
      [BOARD_PROJECT_ENV]: 'local-acme',
    });
  });

  it('adds nothing for an unlinked project, a worktree project, or a hosted Hub', () => {
    const unlinked = { ...project, remoteLink: undefined } as Project;
    const worktree = { ...project, workInPlace: false } as Project;
    for (const p of [unlinked, worktree, null]) {
      const env: Record<string, string | undefined> = {};
      applyRemoteBoardSpawnEnv(env, p, 'http://127.0.0.1:3051');
      expect(env).toEqual({});
    }
    delete process.env.AGENT_HUB_MODE;
    const env: Record<string, string | undefined> = {};
    applyRemoteBoardSpawnEnv(env, project, 'http://127.0.0.1:3051');
    expect(env).toEqual({});
  });
});
