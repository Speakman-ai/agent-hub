import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const { initOrgsDb, setOrgsDbPathForTests, getOrgsDb } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { __resetSecretCryptoForTests } = await import('../secret-crypto.js');
const store = await import('../slack-inbox-store.js');
const { default: createSlackInboxRoutes } = await import('./slack-inbox.js');
const { SLACK_USER_SCOPES } = await import('../../shared/utils/slackInbox.js');

type Handler = (params: URLSearchParams, token: string) => unknown;
let slack: Record<string, Handler>;
let calls: Array<{ method: string; params: URLSearchParams; token: string }>;
let scopes = '';
let owner = '';
let other = '';
const broadcast = vi.fn();

const TEAMS: Record<string, { id: string; name: string }> = {
  'xoxp-work': { id: 'T1', name: 'Work' },
  'xoxp-home': { id: 'T2', name: 'Home' },
};

function app(userId: string, agentSession?: string, auth: object = {}) {
  const server = express();
  server.use(express.json());
  server.use((req: Request, _res, next) => {
    Object.assign(req, { authUserId: userId }, auth);
    if (agentSession) (req as any).authSpawnSessionId = agentSession;
    next();
  });
  server.use(createSlackInboxRoutes({ stmts: {}, broadcast } as unknown as RouteDeps));
  return request(server);
}

const link = async (token = 'xoxp-work', user = owner): Promise<string> =>
  (await app(user).post('/api/me/slack/connections').send({ token })).body.connection.id;
const messagesUrl = (id: string) => `/api/me/slack/connections/${id}/conversations/C123/messages`;
const posts = () => calls.filter((c) => c.method === 'chat.postMessage');

async function agentDraft(id: string, text = 'All fixed') {
  const res = await app(owner, 'sess-1').post(messagesUrl(id)).send({ text });
  expect(res.status).toBe(202);
  return res.body.draft;
}

beforeEach(() => {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'slack-inbox-'));
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  __resetSecretCryptoForTests();
  initOrgsDb();
  owner = createUser({ username: 'owner', passwordHash: 'x' }).id;
  other = createUser({ username: 'other', passwordHash: 'x' }).id;
  broadcast.mockClear();
  calls = [];
  scopes = SLACK_USER_SCOPES.join(',');
  slack = {
    'auth.test': (_p, token) => ({
      ok: true,
      url: 'https://acme.slack.com/',
      team: TEAMS[token]?.name,
      team_id: TEAMS[token]?.id,
      user: 'me',
      user_id: 'UME',
    }),
    'users.list': () => ({
      ok: true,
      members: [
        { id: 'UANA', profile: { display_name: 'Ana' } },
        { id: 'UME', profile: { display_name: 'Me' } },
      ],
    }),
    'users.conversations': () => ({
      ok: true,
      channels: [
        { id: 'C123', name: 'support' },
        { id: 'D1', is_im: true, user: 'UANA' },
      ],
    }),
    'conversations.history': () => ({
      ok: true,
      messages: [
        { ts: '1700000002.000100', user: 'UME', text: 'on it &amp; done' },
        {
          ts: '1700000001.000100',
          user: 'UANA',
          text: 'hey <@UME> see <https://x.test/a|the doc>',
        },
      ],
    }),
    'chat.postMessage': () => ({ ok: true, ts: '1700000009.000100' }),
  };
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    const method = url.replace('https://slack.com/api/', '');
    const params = new URLSearchParams(init.body);
    const token = init.headers.Authorization.replace('Bearer ', '');
    calls.push({ method, params, token });
    const out = slack[method]?.(params, token) ?? { ok: false, error: 'unknown_method' };
    return out instanceof Response
      ? out
      : new Response(JSON.stringify(out), { headers: { 'x-oauth-scopes': scopes } });
  });
});

describe('connections', () => {
  it('links two workspaces and reads each with its own token', async () => {
    const work = await link('xoxp-work');
    const home = await link('xoxp-home');
    const list = await app(owner).get('/api/me/slack/connections');
    expect(list.body.connections.map((c: any) => c.teamName)).toEqual(['Work', 'Home']);
    expect(JSON.stringify(list.body)).not.toContain('xoxp-');

    calls = [];
    await app(owner).get(messagesUrl(home));
    expect(new Set(calls.map((c) => c.token))).toEqual(new Set(['xoxp-home']));
    expect(work).not.toBe(home);
  });

  it('stores the token encrypted', async () => {
    await link();
    const row = getOrgsDb().prepare('SELECT token_enc FROM slack_connections').get() as any;
    expect(row.token_enc).not.toContain('xoxp-work');
  });

  it('refuses a bot token and an app missing scopes', async () => {
    const bot = await app(owner).post('/api/me/slack/connections').send({ token: 'xoxb-1' });
    expect(bot.body.code).toBe('slack_user_token_required');
    scopes = 'chat:write';
    const thin = await app(owner).post('/api/me/slack/connections').send({ token: 'xoxp-work' });
    expect(thin.status).toBe(400);
    expect(thin.body.error).toContain('search:read');
  });

  it("never serves another user's workspace", async () => {
    const id = await link();
    for (const res of [
      await app(other).get(messagesUrl(id)),
      await app(other).post(messagesUrl(id)).send({ text: 'hi' }),
      await app(other).delete(`/api/me/slack/connections/${id}`),
    ]) {
      expect(res.status).toBe(404);
    }
    expect(posts()).toHaveLength(0);
  });

  it('asks for a reconnect, not a Hub sign-in, when Slack revokes the token', async () => {
    const id = await link();
    slack['conversations.history'] = () => ({ ok: false, error: 'token_revoked' });
    const res = await app(owner).get(messagesUrl(id));
    expect([res.status, res.body.code]).toEqual([409, 'slack_reconnect_required']);
  });

  it('drops held replies when the workspace is relinked as another Slack user', async () => {
    const id = await link();
    await agentDraft(id);
    slack['auth.test'] = () => ({
      ok: true,
      url: 'https://acme.slack.com/',
      team: 'Work',
      team_id: 'T1',
      user: 'alt',
      user_id: 'UALT',
    });
    expect(await link()).not.toBe(id);
    expect(store.listOpenSlackDrafts(owner)).toEqual([]);
  });
});

describe('reading', () => {
  it('returns messages oldest first as plain text with names', async () => {
    const res = await app(owner).get(messagesUrl(await link()));
    expect(res.body.messages.map((m: any) => [m.userName, m.isSelf, m.text])).toEqual([
      ['Ana', false, 'hey @Me see the doc (https://x.test/a)'],
      ['Me', true, 'on it & done'],
    ]);
    expect(res.body.messages[0].permalink).toBe(
      'https://acme.slack.com/archives/C123/p1700000001000100',
    );
  });

  it('shows DMs always and a channel once it is added', async () => {
    const id = await link();
    const inInbox = async () =>
      (await app(owner).get(`/api/me/slack/connections/${id}/conversations`)).body.conversations
        .filter((c: any) => c.inInbox)
        .map((c: any) => c.name)
        .sort();
    expect(await inInbox()).toEqual(['Ana']);
    await app(owner)
      .put(`/api/me/slack/connections/${id}/channels/C123`)
      .send({ inInbox: true })
      .expect(200);
    expect(await inInbox()).toEqual(['Ana', 'support']);
  });

  it('keeps only real mentions and finds their thread', async () => {
    const id = await link();
    const match = (over: object) => ({
      ts: '1700000005.000100',
      user: 'UANA',
      text: 'ping <@UME>',
      channel: { id: 'C123', name: 'support' },
      permalink: 'https://acme.slack.com/archives/C123/p1?thread_ts=1700000001.000100',
      ...over,
    });
    slack['search.messages'] = () => ({
      ok: true,
      messages: { matches: [match({}), match({ text: 'UME in passing' })] },
    });
    const res = await app(owner).get(`/api/me/slack/connections/${id}/mentions`);
    expect(res.body.messages).toHaveLength(1);
    expect(res.body.messages[0]).toMatchObject({
      channelName: '#support',
      threadTs: '1700000001.000100',
      text: 'ping @Me',
    });
  });

  it('pages back from a message, holding no Slack cursor', async () => {
    const id = await link();
    const page = slack['conversations.history'];
    slack['conversations.history'] = (p, t) => ({
      ...(page(p, t) as object),
      has_more: true,
      response_metadata: { next_cursor: 'expires' },
    });
    const res = await app(owner).get(messagesUrl(id)).query({ before: '1700000003.000100' });
    expect(res.body.hasOlder).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('expires');
    const { params } = calls.find((c) => c.method === 'conversations.history')!;
    expect(params.get('latest')).toBe('1700000003.000100');
    expect(params.has('cursor')).toBe(false);
  });

  it('reads a long thread to its newest reply', async () => {
    const id = await link();
    slack['conversations.replies'] = (p) => {
      const page = Number(p.get('cursor') ?? 0);
      return {
        ok: true,
        messages: [{ ts: `170000000${page}.000100`, user: 'UANA', text: `reply ${page}` }],
        response_metadata: { next_cursor: page < 7 ? String(page + 1) : '' },
      };
    };
    const res = await app(owner).get(messagesUrl(id)).query({ threadTs: '1700000000.000100' });
    expect(res.body.messages.at(-1).text).toBe('reply 7');
    expect(res.body.messages).toHaveLength(8);
    expect(res.body.hasOlder).toBe(false);
  });

  it('passes on how long Slack asked to wait', async () => {
    const id = await link();
    slack['conversations.history'] = () =>
      new Response('', { status: 429, headers: { 'retry-after': '12' } });
    const res = await app(owner).get(messagesUrl(id));
    expect([res.status, res.headers['retry-after']]).toEqual([429, '12']);
  });
});

describe('sending', () => {
  it('posts as the user, with markup escaped so nothing pings by accident', async () => {
    const id = await link();
    await app(owner)
      .post(messagesUrl(id))
      .send({ text: '<!channel> a & b', threadTs: '1700000001.000100' })
      .expect(201);
    expect(posts()[0].params.get('text')).toBe('&lt;!channel&gt; a &amp; b');
    expect(posts()[0].params.get('thread_ts')).toBe('1700000001.000100');
  });

  it("holds an agent's message until the owner approves it", async () => {
    const id = await link();
    const draft = await agentDraft(id);
    expect(posts()).toHaveLength(0);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'slack_draft_update', ownerUserId: owner }),
    );

    const url = `/api/me/slack/drafts/${draft.id}`;
    const byAgent = await app(owner, 'sess-1')
      .post(`${url}/approve`)
      .send({ revision: draft.revision });
    expect(byAgent.status).toBe(403);
    const byOther = await app(other).post(`${url}/approve`).send({ revision: draft.revision });
    expect(byOther.status).toBe(404);
    expect(posts()).toHaveLength(0);

    const ok = await app(owner)
      .post(`${url}/approve`)
      .send({ revision: draft.revision, text: 'Edited' });
    expect(ok.body.draft.status).toBe('sent');
    expect(posts().map((c) => c.params.get('text'))).toEqual(['Edited']);
  });

  it('sends once when approved twice at the same time', async () => {
    const id = await link();
    const draft = await agentDraft(id);
    const approve = () =>
      app(owner)
        .post(`/api/me/slack/drafts/${draft.id}/approve`)
        .send({ revision: draft.revision });
    const statuses = (await Promise.all([approve(), approve()])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(posts()).toHaveLength(1);
  });

  // Recovery and autopilot keys, and the global key: agents with no session on the request.
  it.each([{ authViaAgentKey: true }, { authViaApiKey: true }])(
    'never lets a sessionless agent post, approve or change connections (%o)',
    async (auth) => {
      const id = await link();
      const draft = await agentDraft(id);
      const agent = app(owner, undefined, auth);
      const revision = { revision: draft.revision };
      for (const res of [
        await agent.post(messagesUrl(id)).send({ text: 'hi' }),
        await agent.post(`/api/me/slack/drafts/${draft.id}/approve`).send(revision),
        await agent.post(`/api/me/slack/drafts/${draft.id}/discard`).send(revision),
        await agent.delete(`/api/me/slack/connections/${id}`),
      ]) {
        expect(res.status).toBe(403);
      }
      expect(posts()).toHaveLength(0);
      expect(store.getSlackDraft(draft.id, owner)!.status).toBe('pending');
    },
  );

  it('returns a refused draft to pending, and marks an unanswered one unconfirmed', async () => {
    const id = await link();
    const draft = await agentDraft(id);
    const url = `/api/me/slack/drafts/${draft.id}/approve`;
    slack['chat.postMessage'] = () => ({ ok: false, error: 'is_archived' });
    await app(owner).post(url).send({ revision: draft.revision });
    const refused = store.getSlackDraft(draft.id, owner)!;
    expect(refused.status).toBe('pending');
    expect(refused.error).toContain('is_archived');

    slack['chat.postMessage'] = () => {
      throw new Error('socket hang up');
    };
    const res = await app(owner).post(url).send({ revision: refused.revision });
    expect(res.body.code).toBe('slack_send_unconfirmed');
    expect(store.getSlackDraft(draft.id, owner)!.status).toBe('unconfirmed');
  });

  it('treats a send interrupted by a restart as unconfirmed', async () => {
    const draft = await agentDraft(await link());
    store.claimSlackDraft(draft.id, owner, draft.revision);
    store.restartSlackDraftAttemptsForTests();
    expect(store.listOpenSlackDrafts(owner)[0].status).toBe('unconfirmed');
  });

  it('refuses connection changes from an agent', async () => {
    const id = await link();
    const agent = app(owner, 'sess-1');
    expect((await agent.delete(`/api/me/slack/connections/${id}`)).status).toBe(403);
    expect(
      (await agent.post('/api/me/slack/connections').send({ token: 'xoxp-home' })).status,
    ).toBe(403);
  });
});
