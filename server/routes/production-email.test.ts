/**
 * Email of production apps, Hub and relay together. The mail service is faked: what it
 * would have been given is in `mail.sent`. Nothing is sent.
 */
import '../test/setup.js';
import express from 'express';
import { readFileSync, readdirSync } from 'fs';
import path, { dirname } from 'path';
import request from 'supertest';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initAlwaysAsk, sweepWaitingApprovals } from '../always-ask.js';
import { settleApprovalRequest } from '../approvals-store.js';
import config from '../config.js';
import { currentDbHandle, getStmts } from '../db.js';
import { hubJobRefusal } from '../hub-jobs.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { withTestMail } from '../preview/mail-sink.js';
import { planProductionApp } from '../preview/production-app-plan.js';
import { checkDomain } from '../preview/production-domains.js';
import {
  ensureAddressLabel,
  insertDomain,
  listDomainRecords,
  patchDomain,
} from '../preview/production-domains-store.js';
import { currentEdgeConfig } from '../preview/production-edge.js';
import { createProductionEmailWatch, deleteOldMail } from '../preview/production-email-watch.js';
import {
  MAIL_TOKEN_PLACEHOLDER,
  MAIL_URL_PLACEHOLDER,
  RELAY_SILENCE_MS,
  appMailFigures,
  currentRelayConfig,
  ensureMailSender,
  initAnnouncementApproval,
  mailStatus,
  readAnnouncement,
  submitAnnouncement,
  withMailCredentials,
  withMailPlaceholders,
} from '../preview/production-email.js';
import { mailSetup } from '../preview/production-email-settings.js';
import { getSender, listSenders, senderToken } from '../preview/production-email-store.js';
import { autonomy } from '../test/autonomy.js';
import { fakeDns } from '../test/production-edge.js';
import { setUpMailHub, type MailHub } from '../test/production-mail.js';
import type { Project } from '../types.js';
import createMailSinkRoutes from './mail-sink.js';
import createProductionEmailRoutes from './production-email.js';
import createProductionMailRelayRoutes from './production-mail-relay.js';

const URL = '/api/projects/shop/production/email';
const project = (id: string, over: object = {}): Project =>
  ({ id, name: id === 'shop' ? 'Shop' : id, autonomy: autonomy(), agents: [], ...over }) as never;
let projects: Project[];
let mail: MailHub;
let stopListening: () => void;
let notices: Array<Record<string, any>>;

type Caller = { role?: string; agent?: boolean };
function app(caller: Caller = {}) {
  const a = express();
  a.use(createMailSinkRoutes());
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, {
      ...{ authRole: caller.role ?? 'Admin', authUserId: 'u1' },
      ...(caller.agent ? { authViaSpawnKey: true, authViaUserApiKey: true } : {}),
    });
    if (caller.agent) req.headers['x-agent-hub-session-id'] = 's1';
    next();
  });
  const findProject = (id: string) => projects.find((p) => p.id === id) ?? null;
  a.use(createProductionEmailRoutes({ findProject } as never));
  return a;
}
const read = async (caller: Caller = {}) => (await request(app(caller)).get(URL).expect(200)).body;
const answer = (id: string, allow: boolean, caller: Caller = {}) =>
  request(app(caller)).post(`${URL}/announcements/${id}/answer`).send({ allow });
const shop = () => projects[0]!;
const key = (projectId = 'shop') => ({ orgId: getActiveOrgId(), projectId });
const relayApp = (projectId = 'shop') => mail.relay.appOf(senderToken(key(projectId))!)!;
const send = (to: string, over: object = {}) =>
  mail.relay.submitMessage(relayApp(), { to, subject: 'Sign in', text: `For ${to}`, ...over });
const agree = (...people: string[]) => {
  for (const p of people) {
    mail.relay.subscribe(relayApp(), {
      ...{ email: `${p}@example.org`, consentedAt: '2026-01-01T00:00:00Z' },
    });
  }
};
const announce = (text = 'There is a new page.') =>
  mail.relay.submitAnnouncement(relayApp(), { subject: 'News', text }).body!.id as string;
const approvals = () =>
  getOrgsDb()
    .prepare('SELECT id, status, action, target, details, ask_kind FROM approval_requests')
    .all() as Array<Record<string, string>>;
async function answerInInbox(outcome: 'allowed' | 'denied') {
  const { id } = approvals().find((a) => a.status === 'pending')!;
  settleApprovalRequest(id, {
    status: outcome,
    resolution: outcome === 'allowed' ? 'allow_once' : 'deny',
    resolvedBy: 'owner-1',
  });
  await sweepWaitingApprovals();
}
const watch = (now = Date.now) =>
  createProductionEmailWatch({
    findProject: (id) => projects.find((p) => p.id === id) ?? null,
    projectViewers: () => [],
    notify: async (event) => {
      notices.push(event);
      return { settled: event.notifyUserIds as string[] };
    },
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }] as never,
    now,
  });

beforeEach(async () => {
  projects = [project('shop'), project('other'), project('plain', { autonomy: undefined })];
  notices = [];
  mail = await setUpMailHub(() => projects);
  initAlwaysAsk({
    broadcast: () => {},
    findProject: (id) => projects.find((p) => p.id === id) ?? null,
  });
  stopListening = initAnnouncementApproval();
  for (const p of projects) ensureMailSender(p);
  await mail.sync();
});
afterEach(() => {
  stopListening();
  mail.tearDown();
});

describe('a project created without the option', () => {
  it('has none of the routes, no access and no sink', async () => {
    const url = '/api/projects/plain/production/email';
    await request(app()).get(url).expect(404);
    await request(app()).post(`${url}/announcements/resume`).expect(404);
    await request(app()).post(`${url}/announcements/x/answer`).send({ allow: true }).expect(404);
    expect(getSender(key('plain'))).toBeNull();
    expect(withMailPlaceholders(key('plain'), { A: '1' })).toEqual({ A: '1' });
    const env = { MAIL_API_URL: 'https://mine.example', A: '1' };
    expect(withTestMail(projects[2]!, 'pr-1', env)).toBe(env);
    const nothing = submitAnnouncement({
      ...{ project: projects[2]!, subject: 'a', text: 'b', askedBy: 'x' },
    });
    expect(nothing).toMatchObject({ ok: false, code: 'production_mail_not_set_up' });
    expect(currentRelayConfig()!.body).not.toContain('plain');
  });
});

describe('a Hub without the relay', () => {
  it('gives apps nothing, says so, and leaves the edge as it was', async () => {
    const before = currentEdgeConfig()!.body;
    expect(before).toContain('/_mail/unsubscribe/');
    vi.stubEnv('AGENT_HUB_PRODUCTION_MAIL_URL', '');
    expect(mailSetup()).toEqual({ state: 'off' });
    expect(currentEdgeConfig()!.body).not.toContain('_mail');
    ensureMailSender(project('late'));
    expect(getSender(key('late'))).toBeNull();
    expect(await read()).toMatchObject({ state: 'not_set_up', address: null, today: null });
    const relay = express().use(createProductionMailRelayRoutes({ projectIn: () => null }));
    await request(relay).get('/api/production-mail/config').expect(404);
    await request(relay).post('/api/production-mail/report').expect(404);
  });

  it('is what a second Hub is, whatever its settings say', () => {
    expect(mailSetup({ ...process.env, AGENT_HUB_PREVIEW: '1' })).toEqual({ state: 'off' });
  });
});

describe('the access of an app', () => {
  it('is a token for the relay, put in only when a production host starts the app', () => {
    const env = withMailPlaceholders(key(), {});
    expect(env).toEqual({
      MAIL_API_URL: MAIL_URL_PLACEHOLDER,
      MAIL_API_TOKEN: MAIL_TOKEN_PLACEHOLDER,
    });
    const plan = planProductionApp(
      { services: { web: { environment: { ...env, OTHER: 'x' } } } },
      { size: 'small', service: 'web', port: 3000, health: '/', healthTimeoutMs: 1000 },
      { web: { image: 'a/b:1', volumes: [], hasHealthcheck: false } },
    );
    const started = withMailCredentials(key(), plan).services[0]!.env;
    expect(started).toEqual({
      ...{ MAIL_API_URL: 'http://10.0.161.10:8025', OTHER: 'x' },
      MAIL_API_TOKEN: expect.stringMatching(/^ahmail_[\w-]{43}$/),
    });
    expect(JSON.stringify(plan)).not.toContain('ahmail_');
    // The relay is told a digest, which opens nothing.
    expect(currentRelayConfig()!.body).not.toContain(started.MAIL_API_TOKEN);
    const stored = getOrgsDb().prepare('SELECT * FROM production_mail_senders').all();
    expect(JSON.stringify(stored)).not.toContain(started.MAIL_API_TOKEN);
  });

  it('opens the relay for that app alone', () => {
    expect(mail.relay.appOf(senderToken(key('other'))!)!.label).toBe('other');
    expect(mail.relay.appOf(getSender(key())!.tokenHash)).toBeNull();
  });
});

describe('transactional mail', () => {
  it('is sent with no setup and recorded with its kind and result', async () => {
    send('ann@example.org');
    await mail.sync();
    expect(mail.sent).toEqual([
      expect.objectContaining({ from: '"Shop" <shop@example-apps.com>', to: 'ann@example.org' }),
    ]);
    const body = await read();
    expect(body).toMatchObject({
      ...{ state: 'ready', address: 'shop@example-apps.com', subscribers: 0 },
      today: { sent: 1, limit: 3, announcements: 0, announcementLimit: 2000 },
      rates: { sent: 1, bounces: 0, complaints: 0 },
    });
    // Who got it is stored, and not shown to agents or people.
    expect(body.messages).toEqual([
      expect.objectContaining({
        ...{ kind: 'transactional', state: 'sent', recipient: 'a***@example.org' },
      }),
    ]);
    const rows = getOrgsDb().prepare('SELECT * FROM production_mail_messages').all();
    expect(rows).toEqual([expect.objectContaining({ recipient: 'ann@example.org' })]);
    expect(JSON.stringify(rows)).not.toMatch(/Sign in|For ann/);
  });

  it('is refused past the daily limit, and the owner is told once', async () => {
    for (const p of ['a', 'b', 'c']) send(`${p}@example.org`);
    expect(send('d@example.org')).toMatchObject({ status: 429, body: { code: 'daily_limit' } });
    await mail.sync();
    send('e@example.org');
    await mail.sync();
    const w = watch();
    await w.tick();
    await w.tick();
    expect(notices).toEqual([
      expect.objectContaining({
        ...{ projectId: 'shop', notifyUserIds: ['owner-1'] },
        title: 'Shop: the daily mail limit is reached',
      }),
    ]);
    expect(appMailFigures('shop', 0, Date.now() + 1)).toMatchObject({
      transactional: { sent: 3, refused: 2 },
    });
  });
});

describe('an announcement', () => {
  beforeEach(() => agree('ann', 'bob'));

  it('is not sent until a person allows it, and skips who unsubscribed', async () => {
    const id = announce();
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(approvals()).toEqual([
      expect.objectContaining({
        ...{ status: 'pending', ask_kind: 'app_announcement', action: 'send the announcement' },
        target: '"News" to 2 people for Shop',
      }),
    ]);
    const { details } = approvals()[0]!;
    for (const part of ['2 people', 'Subject: News', 'There is a new page.', 'by the app']) {
      expect(details).toContain(part);
    }
    const token = /unsubscribe/; // the link is only in the mail
    expect(details).not.toMatch(new RegExp(`https?://.*${token.source}`));

    mail.relay.removeSubscriber(relayApp(), 'bob@example.org');
    await answerInInbox('allowed');
    await mail.sync();
    expect(mail.sent.map((m) => m.to)).toEqual(['ann@example.org']);
    expect(readAnnouncement(id)).toMatchObject({ state: 'sent', sent: 1, recipients: 2 });
    expect((await read()).announcements[0]).toMatchObject({ id, state: 'sent', text: '' });
    expect(approvals()).toHaveLength(1);
  });

  it('shows all of the longest text a person is asked to allow', async () => {
    const text = `${'x'.repeat(1490)} THE END`;
    announce(text);
    await mail.sync();
    expect(approvals()[0]!.details).toContain('THE END');
    expect(approvals()[0]!.details).toMatch(/Asked for by the app\.$/);
  });

  it('is never sent after a denial', async () => {
    const id = announce();
    await mail.sync();
    await answerInInbox('denied');
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(readAnnouncement(id)).toMatchObject({ state: 'denied', detail: 'A person said no.' });
    expect(mail.relay.report().announcements).toEqual([]);
  });

  it('can be answered on the Email page by an Admin, and not by an agent or a User', async () => {
    const id = announce();
    await mail.sync();
    expect((await read()).canManage).toBe(true);
    expect((await read({ agent: true })).canManage).toBe(false);
    const agent = await answer(id, true, { agent: true }).expect(403);
    expect(agent.body.code).toBe('production_email_requires_person');
    await answer(id, true, { role: 'User' }).expect(403);
    await mail.sync();
    expect(mail.sent).toEqual([]);
    await answer(id, true).expect(200);
    expect(approvals()[0]!.status).toBe('allowed');
    await answer(id, false).expect(409);
    await answer('nonsense', true).expect(404);
    await mail.sync();
    expect(mail.sent).toHaveLength(2);
  });

  it('waits without asking while the option is off, and is asked about once it is on', async () => {
    projects[0] = project('shop', { autonomy: autonomy({ enabled: false }) });
    announce();
    await mail.sync();
    expect(approvals()).toEqual([]);
    expect(mail.sent).toEqual([]);
    projects[0] = project('shop');
    await mail.sync();
    expect(approvals()).toHaveLength(1);
  });

  it('goes out without a question only when the owner took it off the list', async () => {
    projects[0] = project('shop', {
      autonomy: autonomy({ alwaysAsk: [], alwaysAskRemoved: ['app_announcement'] }),
    });
    announce();
    await mail.sync();
    expect(approvals()).toEqual([]);
    expect(mail.sent).toHaveLength(2);
  });

  it('can come from the Hub and waits the same way', async () => {
    const result = submitAnnouncement({
      ...{ project: shop(), subject: 'From an agent', text: 'Hello', askedBy: 'Outreach' },
    });
    expect(result).toMatchObject({ ok: true });
    const { id } = result as { id: string };
    expect(readAnnouncement(id)!.state).toBe('submitted');
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(approvals()[0]!.details).toContain('Asked for by Outreach.');
    await answerInInbox('allowed');
    await mail.sync();
    expect(mail.sent).toHaveLength(2);
    expect(readAnnouncement(id)!.state).toBe('sent');
  });

  it('ends for good when the relay lost it', async () => {
    const id = announce();
    await mail.sync();
    mail.replaceRelay();
    await mail.sync();
    expect(readAnnouncement(id)).toMatchObject({ state: 'failed' });
    expect(approvals()[0]!.status).toBe('cancelled');
  });
});

describe('too many complaints', () => {
  it('stop announcements, tell the owner once, and a person can allow them again', async () => {
    agree('a', 'b', 'c');
    announce();
    await mail.sync();
    await answerInInbox('allowed');
    await mail.sync();
    const waits = announce('Another one');
    await mail.sync();
    for (const m of mail.sent.slice(0, 2)) {
      mail.relay.recordEvent({
        ...{ messageId: m.id, outcome: 'complained', suppress: true, detail: 'abuse' },
      });
    }
    await mail.sync();
    expect(readAnnouncement(waits)!.state).toBe('stopped');
    expect(approvals().map((a) => a.status)).toEqual(['allowed', 'cancelled']);
    expect(await read()).toMatchObject({
      ...{ state: 'stopped', stop: { reason: 'complaints' }, rates: { complaints: 2, sent: 3 } },
    });
    const again = submitAnnouncement({
      ...{ project: shop(), subject: 'a', text: 'b', askedBy: 'x' },
    });
    expect(again).toMatchObject({ ok: false, code: 'announcements_stopped' });
    expect(send('zoe@example.org').status).toBe(202);
    const w = watch();
    await w.tick();
    await mail.sync();
    await w.tick();
    expect(notices.map((n) => n.title)).toEqual(['Shop: announcements are stopped']);

    await request(app({ agent: true }))
      .post(`${URL}/announcements/resume`)
      .expect(403);
    const { body } = await request(app()).post(`${URL}/announcements/resume`).expect(200);
    expect(body.state).toBe('ready');
    await new Promise((r) => setTimeout(r, 2));
    await mail.sync();
    expect((await read()).stop).toBeNull();
    expect(mail.relay.report().apps.find((a) => a.stop)).toBeUndefined();
    await request(app()).post(`${URL}/announcements/resume`).expect(409);
  });
});

describe('a custom domain', () => {
  const records = [
    {
      type: 'CNAME',
      name: 't1._domainkey.shop.example.org',
      value: 't1.dkim.example',
      purpose: 'a',
    },
    { type: 'TXT', name: '_dmarc.shop.example.org', value: 'v=DMARC1; p=none;', purpose: 'b' },
  ] as const;
  const from = 'hello@shop.example.org';
  let id: string;
  const found: Record<string, object> = { 'shop.example.org': { A: ['203.0.113.10'] } };
  const check = () =>
    checkDomain(id, { dns: fakeDns(found as never), certificateProblem: async () => null });

  beforeEach(async () => {
    id = insertDomain(key(), [{ hostname: 'shop.example.org', redirects: false }], 1);
    patchDomain(id, { state: 'live', since: Date.now() });
    await mail.sync();
    mail.relay.setDomainReport({
      ...{ key: relayApp().key, hostname: 'shop.example.org', records: [...records] },
      ...{ verified: true, problem: null },
    });
    await mail.sync();
  });

  it('sends only once its records passed, and the refusal names the missing one', async () => {
    expect(listDomainRecords(id).map((r) => [r.source, r.type, r.ok])).toEqual([
      ['mail', 'CNAME', false],
      ['mail', 'TXT', false],
    ]);
    found['t1._domainkey.shop.example.org'] = { CNAME: ['t1.dkim.example'] };
    await check();
    await mail.sync();
    const refused = send('ann@example.org', { from });
    expect(refused).toMatchObject({ status: 403, body: { code: 'sender_domain_not_ready' } });
    expect(refused.body!.error).toContain('TXT record _dmarc.shop.example.org');
    expect(refused.body!.error).not.toContain('CNAME');
    expect((await read()).domain).toMatchObject({
      ...{ hostname: 'shop.example.org', ready: false },
      detail: 'Missing: TXT record _dmarc.shop.example.org.',
    });

    // A policy the owner has for the whole domain counts too.
    found['_dmarc.example.org'] = { TXT: ['v=DMARC1; p=reject; rua=mailto:x@example.org'] };
    await check();
    await mail.sync();
    expect((await read()).domain).toMatchObject({ ready: true, detail: null });
    expect(send('ann@example.org', { from }).status).toBe(202);
  });
});

describe('unsubscribe links', () => {
  it('go from every address of an app to the relay, before its redirects and unlogged', () => {
    insertDomain(key(), [{ hostname: 'shop.example.org', redirects: false }], 1);
    const id = getOrgsDb().prepare('SELECT id FROM production_domains').pluck().get() as string;
    patchDomain(id, { state: 'live' });
    ensureAddressLabel(key());
    const [route, ...rest] = JSON.parse(currentEdgeConfig()!.body).apps.http.servers.edge.routes;
    expect(route.match).toEqual([
      {
        host: ['other.example-apps.com', 'shop.example-apps.com', 'shop.example.org'],
        path: ['/_mail/unsubscribe/*'],
      },
    ]);
    expect(route.terminal).toBe(true);
    expect(route.handle[0]).toEqual({ handler: 'vars', log_skip: true });
    expect(route.handle.at(-1)).toMatchObject({
      ...{ handler: 'reverse_proxy', upstreams: [{ dial: '10.0.161.10:8026' }] },
    });
    // The built-in address redirects everything else to the custom domain.
    expect(JSON.stringify(rest)).toContain('https://shop.example.org{http.request.uri}');
  });
});

describe('a test environment', () => {
  const post = (env: Record<string, string>, path: string, body: object) =>
    request(app())
      .post(`${env.MAIL_API_URL!.replace('https://hub.agenthub.dev', '')}/v1/${path}`)
      .set('Authorization', `Bearer ${env.MAIL_API_TOKEN}`)
      .send(body);

  it('has its mail kept in the sink, where QA can read the sign-in link, and sends none', async () => {
    const copied = withMailPlaceholders(key(), {});
    // Whatever it copied, also the live app's own access.
    copied.MAIL_API_TOKEN = senderToken(key())!;
    const env = withTestMail(shop(), 'pr-12', { ...copied, DB: 'x' });
    expect(env).toMatchObject({ DB: 'x', MAIL_API_URL: 'https://hub.agenthub.dev/api/mail-sink' });
    expect(env.MAIL_API_TOKEN).not.toBe(copied.MAIL_API_TOKEN);

    await post(env, 'messages', {
      ...{ to: 'ann@example.org', subject: 'Sign in' },
      html: '<p>Hi</p><a href="https://pr-12.example/login?t=abc">Sign in</a>',
    }).expect(202);
    await post(env, 'announcements', { subject: 'News', text: 'x' }).expect(409);
    await post(env, 'subscribers', {
      ...{ email: 'bob@example.org', consentedAt: '2026-01-01T00:00:00Z' },
    }).expect(201);
    await post(env, 'announcements', { subject: 'News', text: 'x' }).expect(202);
    await post(env, 'messages', { to: 'a@b.co,c@d.co', subject: 'x', text: 'x' }).expect(400);

    const { testMail, messages } = await read({ agent: true });
    expect(testMail).toEqual([
      expect.objectContaining({ kind: 'announcement', recipient: 'bob@example.org' }),
      expect.objectContaining({
        ...{ environment: 'pr-12', recipient: 'ann@example.org' },
        text: 'Hi\nSign in (https://pr-12.example/login?t=abc)',
      }),
    ]);
    expect(messages).toEqual([]);
    const other = await request(app()).get(`${URL}?environment=pr-13`);
    expect(other.body.testMail).toEqual([]);
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(mail.relay.appOf(env.MAIL_API_TOKEN!)).toBeNull();
    expect(approvals()).toEqual([]);
  });

  it('has its mail, its list and its token deleted in time, also without a relay', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_MAIL_URL', '');
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    const DAY = 24 * 60 * 60_000;
    const env = withTestMail(shop(), 'pr-12', {});
    const consentedAt = '2026-01-01T00:00:00Z';
    await post(env, 'messages', { to: 'a@b.co', subject: 'x', text: 'x' }).expect(202);
    await post(env, 'subscribers', { email: 'a@b.co', consentedAt }).expect(201);
    const kept = () =>
      ['messages', 'environments', 'subscribers'].map(
        (t) => getOrgsDb().prepare(`SELECT * FROM mail_sink_${t}`).all().length,
      );
    expect(hubJobRefusal('mail-retention')).toBeNull();
    deleteOldMail(Date.now() + 6 * DAY);
    expect(kept()).toEqual([1, 1, 1]);
    deleteOldMail(Date.now() + 7 * DAY + 1000);
    expect(kept()).toEqual([0, 1, 1]);
    deleteOldMail(Date.now() + 91 * DAY);
    expect(kept()).toEqual([0, 0, 0]);
  });

  it('cannot use the token of the live app there, nor any other', async () => {
    const env = withTestMail(shop(), 'pr-12', {});
    for (const MAIL_API_TOKEN of [senderToken(key())!, 'relay-token', '']) {
      await post({ ...env, MAIL_API_TOKEN }, 'messages', {}).expect(401);
    }
  });

  it('gets no mail access at all when it could not reach this Hub', () => {
    const before = config.publicUrl;
    Object.assign(config, { publicUrl: null });
    try {
      const env = { MAIL_API_TOKEN: 'copied', MAIL_API_URL: 'copied', A: '1' };
      expect(withTestMail(shop(), 'pr-1', env)).toEqual({ A: '1' });
    } finally {
      Object.assign(config, { publicUrl: before });
    }
  });
});

describe('the setup status', () => {
  const state = (over: Partial<Parameters<MailHub['relay']['setService']>[0]>) => {
    mail.relay.setService({
      ...{ productionAccess: true, sending: true, baseVerified: true },
      ...{ perSecond: 1, perDay: 200, sentLastDay: 0, ...over },
    });
    return mail.sync().then(() => mailStatus(key()));
  };

  it('says what the operator still has to do', async () => {
    expect(await state({})).toEqual({ state: 'ready', detail: null });
    expect(await state({ productionAccess: false })).toMatchObject({
      ...{ state: 'limited', detail: expect.stringMatching(/production access/) },
    });
    expect(await state({ baseVerified: false })).toMatchObject({ state: 'trouble' });
    expect(await state({ sending: false })).toMatchObject({ state: 'trouble' });
    expect(mailStatus(key('late'))).toMatchObject({ state: 'no_app' });
  });

  it('says when the relay is silent, and the owners of the Hub are told', async () => {
    const later = Date.now() + RELAY_SILENCE_MS + 1;
    expect(mailStatus(key(), later).detail).toMatch(/not in contact/);
    let at = Date.now();
    const w = watch(() => at);
    at = later;
    await w.tick();
    const raised = () =>
      getOrgsDb().prepare('SELECT title FROM production_pool_notices').pluck().all();
    expect(raised()).toEqual(['The mail relay is not in contact with the Hub']);
    at = Date.now();
    await w.tick();
    expect(raised()).toEqual([]);
  });
});

describe('a deleted project', () => {
  it('cannot send any more, and nothing about its people is kept', async () => {
    agree('ann');
    announce();
    send('ann@example.org');
    withTestMail(shop(), 'pr-1', {});
    await mail.sync();
    deleteProjectScopedRows(getStmts(), shop());
    for (const table of ['senders', 'messages', 'announcements', 'notices']) {
      const rows = getOrgsDb().prepare(`SELECT * FROM production_mail_${table}`).all();
      expect(JSON.stringify(rows), table).not.toContain('"shop"');
    }
    expect(getOrgsDb().prepare('SELECT * FROM mail_sink_environments').all()).toEqual([]);
    expect(approvals()[0]!.status).toBe('cancelled');
    await mail.sync();
    expect(listSenders().map((s) => s.projectId)).toEqual(['other']);
    expect(mail.relay.report().apps.map((a) => a.key)).toEqual([`${getActiveOrgId()}/other`]);
  });
});

describe('the relay routes', () => {
  it('open with the token of the relay and nothing else', async () => {
    const a = express().use(createProductionMailRelayRoutes({ projectIn: () => null, holdMs: 0 }));
    const get = (token: string) =>
      request(a).get('/api/production-mail/config').set('Authorization', `Bearer ${token}`);
    await get(senderToken(key())!).expect(401);
    await get('edge-token').expect(401);
    const { headers } = await get('relay-token').expect(200);
    await get('relay-token').set('If-None-Match', headers.etag!).expect(304);
    await request(a)
      .post('/api/production-mail/report')
      .set('Authorization', 'Bearer relay-token')
      .send({ apps: 'x' })
      .expect(400);
  });
});

describe("the owner's Gmail", () => {
  it('is not reachable from the code that sends app mail', () => {
    const server = path.join(dirname(fileURLToPath(import.meta.url)), '..');
    const own = [
      ...readdirSync(path.join(server, 'mail-relay')).map((f) => `mail-relay/${f}`),
      ...readdirSync(path.join(server, 'preview'))
        .filter((f) => /^(production-email|mail-sink)/.test(f))
        .map((f) => `preview/${f}`),
      ...['routes/production-email.ts', 'routes/production-mail-relay.ts', 'routes/mail-sink.ts'],
    ].filter((f) => !f.includes('.test.'));
    expect(own.length).toBeGreaterThan(14);
    for (const file of own) {
      const source = readFileSync(path.join(server, file), 'utf8');
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
      expect(imports.filter((i) => /google|gmail|email-delivery|smtp|nodemailer/i.test(i))).toEqual(
        [],
      );
      // The relay is a program of its own: nothing of the Hub is in it.
      if (file.startsWith('mail-relay/')) {
        expect(
          imports.filter((i) => i.startsWith('../')),
          file,
        ).toEqual([]);
      }
      expect(source, file).not.toMatch(/googleapis|gmail\.send|google-scopes/);
    }
  });
});
