/** The rules of the mail relay, with the mail service faked. Nothing is sent. */
import { mkdtempSync, rmSync } from 'fs';
import type http from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BULK_RECIPIENTS,
  DAY,
  HOUR,
  MAX_NEW_SUBSCRIBERS,
  MAX_PER_RECIPIENT,
  textOfHtml,
} from './mail-rules.js';
import type { RelayApp, RelayConfig } from './mail-wire.js';
import { lookAfterService, readMailEvent, sesTransport, takeEvents } from './relay-aws.js';
import { openRelayDb, type RelayDb } from './relay-db.js';
import { REQUESTS_PER_SECOND, appDoor, listen, unsubscribeDoor } from './relay-http.js';
import { createHubLink } from './relay-hub.js';
import {
  FORGET_APP_AFTER_MS,
  MailRejectedError,
  createMailRelay,
  fromHeader,
  hashToken,
  type MailRelay,
  type OutgoingMail,
} from './relay.js';

const START = Date.parse('2026-12-30T10:00:00Z');
let at: number;
let dir: string;
let db: RelayDb;
let relay: MailRelay;
let sent: OutgoingMail[];
let logged: string[];
let send: (mail: OutgoingMail) => Promise<void>;
let transactionalPerDay: number;

const app = (key: string, over: Partial<RelayApp> = {}): RelayApp => ({
  ...{ key, tokenHash: hashToken(`token-${key}`), name: 'Shop', label: key },
  ...{ domain: null, countFrom: 0, decisions: [], submitted: [] },
  ...over,
});
const configOf = (...apps: RelayApp[]): RelayConfig => ({
  appsBase: 'example-apps.com',
  limits: { transactionalPerDay, announcementsPerDay: 5 },
  apps,
});
const start = () =>
  createMailRelay({
    ...{ db, transport: { send: (m) => send(m) }, now: () => at },
    log: (line) => logged.push(line),
  });
const shop = () => relay.appOf('token-shop')!;
const mail = (to: string, over: object = {}) =>
  relay.submitMessage(shop(), { to, subject: 'Sign in', text: `Your link for ${to}`, ...over });
const join = (email: string) =>
  relay.subscribe(shop(), { email, consentedAt: new Date(at - HOUR).toISOString() });
const messages = () => relay.report().messages;
/** Send everything that may go out now, a second at a time. */
async function run(seconds = 10) {
  for (let i = 0; i < seconds; i++) {
    await relay.drain();
    at += 1000;
  }
}
const token = (m: OutgoingMail) => /_mail\/unsubscribe\/([\w-]+)/.exec(m.text!)![1]!;

beforeEach(() => {
  at = START;
  transactionalPerDay = 50;
  sent = [];
  logged = [];
  send = async (m) => void sent.push(m);
  dir = mkdtempSync(path.join(tmpdir(), 'mail-relay-'));
  db = openRelayDb(path.join(dir, 'relay.db'));
  relay = start();
  relay.applyConfig(configOf(app('shop'), app('other')));
  relay.setService({
    ...{ productionAccess: true, sending: true, baseVerified: true },
    ...{ perSecond: 50, perDay: 50_000, sentLastDay: 0 },
  });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('transactional mail', () => {
  it('goes out with no setup and is recorded with its kind and result, without its text', async () => {
    const answer = mail('Ann@Example.org');
    expect(answer).toMatchObject({ status: 202, body: { state: 'queued' } });
    await run(1);
    expect(sent).toEqual([
      expect.objectContaining({
        ...{ to: 'ann@example.org', from: '"Shop" <shop@example-apps.com>', headers: [] },
        subject: 'Sign in',
      }),
    ]);
    expect(messages()).toEqual([
      expect.objectContaining({
        ...{ key: 'shop', kind: 'transactional', recipient: 'ann@example.org', state: 'sent' },
      }),
    ]);
    expect(db.one('SELECT subject, text, html FROM messages')).toEqual({
      ...{ subject: null, text: null, html: null },
    });
    relay.recordEvent({
      ...{ messageId: sent[0]!.id, outcome: 'delivered', suppress: false, detail: null },
    });
    expect(relay.messageStatus(shop(), sent[0]!.id).body).toMatchObject({ state: 'delivered' });
    // Of another app.
    expect(relay.messageStatus(relay.appOf('token-other')!, sent[0]!.id).status).toBe(404);
  });

  it('has exactly one recipient', () => {
    for (const to of [
      ...['a@example.org, b@example.org', 'a@example.org;b@example.org', 'a@example.org b@x.org'],
      ...['"A" <a@example.org>', 'a@example.org\nBcc: b@example.org', 'nobody', ''],
      ['a@example.org', 'b@example.org'],
    ]) {
      expect(mail(to as string), String(to)).toMatchObject({ status: 400 });
    }
    expect(mail('a@example.org', { cc: 'b@example.org' }).status).toBe(400);
    expect(mail('a@example.org', { subject: 'Hi\r\nBcc: b@example.org' }).status).toBe(400);
    expect(messages()).toEqual([]);
  });

  it('is refused past the daily limit, which starts again the next day', () => {
    for (let i = 0; i < 50; i++) {
      expect(mail(`p${i}@example.org`, { text: `Order from ${'x'.repeat(i)}` }).status).toBe(202);
    }
    expect(mail('late@example.org')).toMatchObject({ status: 429, body: { code: 'daily_limit' } });
    expect(relay.report().apps[0]).toMatchObject({
      ...{ limitHitDay: '2026-12-30', today: { day: '2026-12-30', transactional: 50 } },
    });
    // The other app has a limit of its own.
    const other = relay.appOf('token-other')!;
    const body = { to: 'late@example.org', subject: 'Hi', text: 'Hi' };
    expect(relay.submitMessage(other, body).status).toBe(202);
    at = Date.parse('2026-12-31T00:00:01Z');
    expect(mail('late@example.org').status).toBe(202);
  });

  it('is limited per address, and refusals are recorded', () => {
    for (let i = 0; i < MAX_PER_RECIPIENT; i++) mail('ann@example.org');
    expect(mail('ann@example.org')).toMatchObject({
      status: 429,
      body: { code: 'recipient_limit' },
    });
    expect(messages().filter((m) => m.state === 'refused')).toEqual([
      expect.objectContaining({ detail: 'recipient_limit', recipient: 'ann@example.org' }),
    ]);
  });

  it('is refused when it is the same text to many people, also with their name in it', () => {
    transactionalPerDay = 500;
    relay.applyConfig(configOf(app('shop')));
    const blast = (i: number) =>
      mail(`person${i}x@example.org`, {
        subject: 'Big sale',
        text: `Hi person${i}x, 50% off!`,
      });
    for (let i = 0; i < BULK_RECIPIENTS; i++) expect(blast(i).status).toBe(202);
    expect(blast(299)).toMatchObject({
      status: 403,
      body: { code: 'looks_like_an_announcement' },
    });
    // A sign-in link or code is another text for each person.
    for (let i = 0; i < BULK_RECIPIENTS + 2; i++) {
      expect(mail(`q${i}x@example.org`, { text: `Your code is ${482913 + i}` }).status).toBe(202);
    }
    at += HOUR + 1;
    expect(blast(300).status).toBe(202);
  });

  it('is tried again while the mail service does not answer, for an hour', async () => {
    send = async () => {
      throw new Error('ThrottlingException: ann@example.org is slow');
    };
    mail('ann@example.org');
    await run(1);
    expect(messages()[0]).toMatchObject({ state: 'queued' });
    expect(messages()[0]!.detail).not.toContain('ann@');
    send = async (m) => void sent.push(m);
    at += 60_000;
    await run(1);
    expect(sent).toHaveLength(1);

    send = async () => {
      throw new Error('down');
    };
    mail('bob@example.org');
    for (let i = 0; i < 12; i++) {
      await run(1);
      at += 10 * 60_000;
    }
    expect(messages().find((m) => m.recipient === 'bob@example.org')!.state).toBe('failed');
  });

  it('fails at once when the mail service refuses it', async () => {
    send = async () => {
      throw new MailRejectedError('MessageRejected: Email address is not verified');
    };
    mail('ann@example.org');
    await run(1);
    expect(messages()[0]).toMatchObject({
      state: 'failed',
      detail: 'MessageRejected: Email address is not verified',
    });
  });

  it('works and keeps its limits while the Hub is away, also after a restart', async () => {
    mail('ann@example.org');
    db.run(`UPDATE messages SET state = 'sending'`);
    relay = start();
    relay.setService({
      ...{ productionAccess: true, sending: true, baseVerified: true },
      ...{ perSecond: 50, perDay: 50_000, sentLastDay: 0 },
    });
    mail('bob@example.org');
    await run(1);
    expect(sent.map((m) => m.to).sort()).toEqual(['ann@example.org', 'bob@example.org']);
    expect(relay.report().apps[0]!.today.transactional).toBe(2);
  });
});

describe('who it is from', () => {
  const domain = (missing: string[]) => ({ hostname: 'shop.example.org', missing });
  const from = 'hello@shop.example.org';
  const verified = (ok: boolean) =>
    relay.setDomainReport({
      ...{ key: 'shop', hostname: 'shop.example.org', records: [], verified: ok, problem: null },
    });

  it('refuses a custom domain whose records have not passed, and names what is missing', async () => {
    relay.applyConfig(
      configOf(app('shop', { domain: domain(['TXT record _dmarc.shop.example.org']) })),
    );
    verified(true);
    const refused = mail('ann@example.org', { from });
    expect(refused).toMatchObject({ status: 403, body: { code: 'sender_domain_not_ready' } });
    expect(refused.body!.error).toContain('TXT record _dmarc.shop.example.org');
    // Without a sender it goes out from the built-in address meanwhile.
    mail('ann@example.org');
    await run(1);
    expect(sent[0]!.from).toBe('"Shop" <shop@example-apps.com>');
  });

  it('waits for the mail service to confirm the domain too, then uses it', async () => {
    relay.applyConfig(configOf(app('shop', { domain: domain([]) })));
    expect(mail('ann@example.org', { from }).body!.error).toContain('has not confirmed');
    verified(true);
    mail('ann@example.org', { from });
    mail('ann@example.org');
    await run(1);
    expect(sent.map((m) => m.from)).toEqual([
      '"Shop" <hello@shop.example.org>',
      '"Shop" <noreply@shop.example.org>',
    ]);
  });

  describe('when the app cannot use the domain any more by the time a mail goes out', () => {
    const builtIn = '"Shop" <shop@example-apps.com>';
    const note =
      'The app cannot send from shop.example.org any more, so its built-in address was used.';
    const now = { hostname: 'shop.example.org', missing: [] };

    beforeEach(() => {
      relay.applyConfig(configOf(app('shop', { domain: now }), app('other')));
      verified(true);
    });

    it.each<[string, () => void]>([
      ['it was removed', () => relay.applyConfig(configOf(app('shop'), app('other')))],
      [
        'another app has it now, and it passed there',
        () => {
          relay.applyConfig(configOf(app('shop'), app('other', { domain: now })));
          relay.setDomainReport({
            ...{ key: 'other', hostname: 'shop.example.org', records: [] },
            ...{ verified: true, problem: null },
          });
        },
      ],
      [
        'the app has another one now',
        () => {
          relay.applyConfig(
            configOf(app('shop', { domain: { hostname: 'new.example.org', missing: [] } })),
          );
          relay.setDomainReport({
            ...{ key: 'shop', hostname: 'new.example.org', records: [] },
            ...{ verified: true, problem: null },
          });
        },
      ],
      [
        'a record is missing',
        () => relay.applyConfig(configOf(app('shop', { domain: domain(['TXT record x']) }))),
      ],
      ['the mail service does not confirm it', () => verified(false)],
    ])('uses the built-in address and says so: %s', async (_why, lose) => {
      const chosen = mail('ann@example.org', { from }).body!.id as string;
      const byDefault = mail('bob@example.org').body!.id as string;
      lose();
      await run(1);
      expect(sent.map((m) => m.from)).toEqual([builtIn, builtIn]);
      for (const id of [chosen, byDefault]) {
        expect(relay.messageStatus(shop(), id).body).toEqual({ id, state: 'sent', detail: note });
      }
      relay.recordEvent({
        ...{ messageId: chosen, outcome: 'delivered', suppress: false, detail: null },
      });
      expect(messages().find((m) => m.id === chosen)).toMatchObject({
        ...{ state: 'delivered', detail: note },
      });
    });

    it('asks again at every try', async () => {
      const tried: string[] = [];
      send = async (m) => {
        tried.push(m.from);
        throw new Error('down');
      };
      const id = mail('ann@example.org', { from }).body!.id as string;
      await run(1);
      relay.applyConfig(configOf(app('shop')));
      at += 60_000;
      await run(1);
      expect(relay.messageStatus(shop(), id).body!.detail).toBe(`${note} down`);
      // It is back: nothing to say any more.
      relay.applyConfig(configOf(app('shop', { domain: now })));
      send = async (m) => void tried.push(m.from);
      at += 60_000;
      await run(1);
      expect(tried).toEqual([`"Shop" <${from}>`, builtIn, `"Shop" <${from}>`]);
      expect(relay.messageStatus(shop(), id).body).toEqual({ id, state: 'sent', detail: null });
    });

    it('does not take the word of the mail service from when another app had the domain', () => {
      relay.applyConfig(configOf(app('shop'), app('other', { domain: now })));
      const other = relay.appOf('token-other')!;
      const body = { to: 'ann@example.org', subject: 'Hi', text: 'Hi', from };
      expect(relay.submitMessage(other, body)).toMatchObject({
        ...{ status: 403, body: { code: 'sender_domain_not_ready' } },
      });
    });
  });

  it("refuses any other sender, also another app's", () => {
    for (const other of ['ceo@example.org', 'other@example-apps.com', from]) {
      expect(mail('ann@example.org', { from: other })).toMatchObject({
        status: 403,
        body: { code: 'sender_not_allowed' },
      });
    }
  });

  it('keeps the name inside its header', () => {
    expect(fromHeader('A" <x@y.z>\r\nBcc: q', 'a@b.co')).toBe('"A   x@y.z   Bcc: q" <a@b.co>');
    expect(fromHeader('Café', 'a@b.co')).toBe('=?UTF-8?B?Q2Fmw6k=?= <a@b.co>');
  });
});

describe('announcements', () => {
  const announce = (text = 'We have a new page.') =>
    relay.submitAnnouncement(shop(), { subject: 'News', text });
  const decide = (id: string, allowed: boolean) =>
    relay.applyConfig(configOf(app('shop', { decisions: [{ id, allowed }] })));

  beforeEach(() => {
    for (const p of ['ann', 'bob', 'eve']) join(`${p}@example.org`);
  });

  it('wait for a person, then go only to people who are still on the list', async () => {
    const { status, body } = announce();
    expect({ status, body }).toMatchObject({
      ...{ status: 202, body: { state: 'waiting', recipients: 3 } },
    });
    await run();
    expect(sent).toEqual([]);
    expect(relay.report().announcements).toEqual([
      expect.objectContaining({ state: 'waiting', recipients: 3, text: 'We have a new page.' }),
    ]);
    // Meanwhile one unsubscribes, one is taken off and one is new, who was not approved.
    const tokenOf = (email: string) =>
      db.one('SELECT token FROM subscribers WHERE email = ?', email)!.token as string;
    relay.setUnsubscribed(tokenOf('bob@example.org'), true);
    relay.removeSubscriber(shop(), 'eve@example.org');
    join('new@example.org');

    decide(body!.id as string, true);
    await run();
    expect(sent.map((m) => m.to)).toEqual(['ann@example.org']);
    expect(
      messages()
        .map((m) => [m.recipient, m.state])
        .sort(),
    ).toEqual([
      ['ann@example.org', 'sent'],
      ['bob@example.org', 'skipped'],
      ['eve@example.org', 'skipped'],
    ]);
    expect(relay.announcementStatus(shop(), body!.id as string).body).toMatchObject({
      ...{ state: 'sent', sent: 1 },
    });
  });

  it('carry the one-click headers and a link in the text', async () => {
    decide(announce().body!.id as string, true);
    await run();
    const [m] = sent;
    const url = `https://shop.example-apps.com/_mail/unsubscribe/${token(m!)}`;
    expect(m!.headers).toEqual([
      { name: 'List-Unsubscribe', value: `<${url}>` },
      { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    ]);
    expect(m!.text).toContain(`Unsubscribe: ${url}`);
    expect(m!.from).toBe('"Shop" <shop+news@example-apps.com>');
    expect(new Set(sent.map(token)).size).toBe(3);
  });

  it('are never sent after a denial', async () => {
    const id = announce().body!.id as string;
    decide(id, false);
    decide(id, true);
    await run();
    expect(sent).toEqual([]);
    expect(relay.report().announcements[0]).toMatchObject({ id, state: 'denied' });
  });

  it('go only to the list, which nobody can be put back on by the app', async () => {
    expect(
      relay.submitAnnouncement(shop(), { subject: 'News', text: 'x', to: ['a@b.co'] }).status,
    ).toBe(400);
    decide(announce().body!.id as string, true);
    await run();
    relay.setUnsubscribed(token(sent[0]!), true);
    expect(join(sent[0]!.to)).toMatchObject({ status: 409, body: { code: 'unsubscribed' } });
    relay.removeSubscriber(shop(), sent[0]!.to);
    expect(join(sent[0]!.to).status).toBe(409);
    expect(relay.report().apps[0]!.subscribers).toBe(2);
    const nobody = relay.submitAnnouncement(relay.appOf('token-shop')!, {
      ...{ subject: 'News', text: 'Again' },
    });
    expect(nobody.body).toMatchObject({ recipients: 2 });
  });

  it('keep the link of an earlier one working after the app took the person off and added them', async () => {
    decide(announce().body!.id as string, true);
    await run();
    const [first] = sent;
    relay.removeSubscriber(shop(), first!.to);
    expect(relay.report().apps[0]!.subscribers).toBe(2);
    expect(join(first!.to).status).toBe(200);
    expect(relay.report().apps[0]!.subscribers).toBe(3);
    expect(relay.setUnsubscribed(token(first!), true)).toBe(true);
    expect(relay.report().apps[0]!.subscribers).toBe(2);
    expect(join(first!.to).status).toBe(409);
    // Also while they are off the list: their word outlasts the app's.
    relay.removeSubscriber(shop(), sent[1]!.to);
    relay.setUnsubscribed(token(sent[1]!), true);
    expect(join(sent[1]!.to).status).toBe(409);
    // On the page they can come back.
    relay.setUnsubscribed(token(sent[1]!), false);
    expect(relay.report().apps[0]!.subscribers).toBe(2);
  });

  it('are bounded in how many people are added a day, also when the app takes them off again', () => {
    for (let i = 3; i < MAX_NEW_SUBSCRIBERS; i++) {
      expect(join(`n${i}@example.org`).status).toBe(201);
      relay.removeSubscriber(shop(), `n${i}@example.org`);
    }
    expect(join('late@example.org')).toMatchObject({
      ...{ status: 429, body: { code: 'subscriber_limit' } },
    });
    // Not after a restart either, nor for who was on the list before.
    db.close();
    db = openRelayDb(path.join(dir, 'relay.db'));
    relay = start();
    relay.tidy();
    expect(join('n3@example.org').status).toBe(429);
    at += DAY + 1;
    expect(join('late@example.org').status).toBe(201);
    relay.tidy();
    expect(db.all('SELECT * FROM additions')).toHaveLength(1);
  });

  it('keep no address that is off the list and never got a link', async () => {
    const emails = () => db.all('SELECT email FROM subscribers ORDER BY email').map((r) => r.email);
    relay.removeSubscriber(shop(), 'ann@example.org');
    expect(emails()).toEqual(['bob@example.org', 'eve@example.org']);
    decide(announce().body!.id as string, true);
    await run();
    relay.removeSubscriber(shop(), 'bob@example.org');
    expect(emails()).toEqual(['bob@example.org', 'eve@example.org']);
  });

  it('do not come from a domain the app lost while they waited', async () => {
    const domain = { hostname: 'shop.example.org', missing: [] };
    relay.applyConfig(configOf(app('shop', { domain })));
    relay.setDomainReport({
      ...{ key: 'shop', hostname: 'shop.example.org', records: [], verified: true, problem: null },
    });
    const id = announce().body!.id as string;
    relay.applyConfig(configOf(app('shop'), app('other', { domain })));
    relay.applyConfig(
      configOf(app('shop', { decisions: [{ id, allowed: true }] }), app('other', { domain })),
    );
    await run();
    expect(sent.map((m) => m.from)).toEqual(Array(3).fill('"Shop" <shop+news@example-apps.com>'));
  });

  it('spread over days at the daily limit, and leave transactional mail alone', async () => {
    for (let i = 0; i < 4; i++) join(`more${i}@example.org`);
    decide(announce().body!.id as string, true);
    await run();
    expect(sent).toHaveLength(5);
    expect(relay.report().announcements[0]!.state).toBe('sending');
    mail('ann@example.org');
    await run(1);
    expect(sent).toHaveLength(6);
    at += DAY;
    await run();
    expect(sent).toHaveLength(8);
    expect(relay.report().announcements[0]!.state).toBe('sent');
  });

  it('leave half of the daily quota to sign-in mail, also between two looks at it', async () => {
    transactionalPerDay = 500;
    const withRoom = (over: Partial<RelayApp> = {}): RelayConfig => {
      const next = configOf(app('shop', over));
      return { ...next, limits: { ...next.limits, announcementsPerDay: 2000 } };
    };
    const status = (sentLastDay: number) => ({
      ...{ productionAccess: true, sending: true, baseVerified: true },
      ...{ perSecond: 14, perDay: 200, sentLastDay },
    });
    relay.applyConfig(withRoom());
    for (let i = 0; i < 150; i++) join(`more${i}@example.org`);
    relay.setService(status(20));
    const id = announce().body!.id as string;
    mail('ann@example.org');
    await run(1);
    relay.applyConfig(withRoom({ decisions: [{ id, allowed: true }] }));
    await run(30);
    // 20 before, one sign-in mail, and announcements up to 100 of 200.
    expect(sent).toHaveLength(80);
    mail('bob@example.org');
    await run(1);
    expect(sent.at(-1)!.subject).toBe('Sign in');
    // The same figures again, now from the mail service.
    relay.setService(status(101));
    await run(30);
    expect(sent).toHaveLength(81);
    // A day later there is room again.
    relay.setService(status(0));
    await run(30);
    expect(sent).toHaveLength(1 + 1 + 153);
  });

  it('wait after a start until the mail service said how much of the day is used', async () => {
    const id = announce().body!.id as string;
    relay = start();
    decide(id, true);
    mail('ann@example.org');
    await run(3);
    expect(sent.map((m) => m.subject)).toEqual(['Sign in']);
  });

  it('the Hub can submit one, which waits the same way', async () => {
    const submitted = [{ id: 'hub-1', subject: 'From the Hub', text: 'Hello' }];
    relay.applyConfig(configOf(app('shop', { submitted })));
    relay.applyConfig(configOf(app('shop', { submitted })));
    expect(relay.report().announcements).toEqual([
      expect.objectContaining({ id: 'hub-1', state: 'waiting', recipients: 3 }),
    ]);
    await run();
    expect(sent).toEqual([]);
  });

  it('are refused without anyone who agreed, or with a consent of tomorrow', () => {
    const other = relay.appOf('token-other')!;
    expect(relay.submitAnnouncement(other, { subject: 'a', text: 'b' })).toMatchObject({
      ...{ status: 409, body: { code: 'no_subscribers' } },
    });
    const consentedAt = new Date(at + DAY).toISOString();
    expect(relay.subscribe(shop(), { email: 'x@example.org', consentedAt }).status).toBe(400);
    expect(relay.subscribe(shop(), { email: 'x@example.org' }).status).toBe(400);
  });
});

describe('bounces and complaints', () => {
  const event = (messageId: string, outcome: 'bounced' | 'complained') =>
    relay.recordEvent({ messageId, outcome, suppress: true, detail: 'x' });

  /** Two people of a few complain about an announcement. */
  async function complaints() {
    for (let i = 0; i < 5; i++) join(`p${i}@example.org`);
    const { body } = relay.submitAnnouncement(shop(), { subject: 'News', text: 'x' });
    relay.applyConfig(
      configOf(app('shop', { decisions: [{ id: body!.id as string, allowed: true }] })),
    );
    await run();
    event(sent[0]!.id, 'complained');
    expect(relay.report().apps[0]!.stop).toBeNull();
    event(sent[1]!.id, 'complained');
  }

  it('stop mail to that address for good', async () => {
    mail('ann@example.org');
    await run(1);
    event(sent[0]!.id, 'bounced');
    expect(mail('ann@example.org')).toMatchObject({
      status: 403,
      body: { code: 'recipient_suppressed' },
    });
    expect(join('ann@example.org').status).toBe(409);
    expect(
      messages()
        .map((m) => m.state)
        .sort(),
    ).toEqual(['bounced', 'refused']);
  });

  it('above the complaint rate stop announcements, those that wait too, and not sign-in mail', async () => {
    await complaints();
    expect(relay.report().apps[0]!.stop).toMatchObject({ reason: 'complaints', rate: 0.4 });
    expect(relay.submitAnnouncement(shop(), { subject: 'More', text: 'x' })).toMatchObject({
      ...{ status: 403, body: { code: 'announcements_stopped' } },
    });
    expect(mail('zoe@example.org').status).toBe(202);
  });

  it('stop announcements also when complaints are here before the answer to the send', async () => {
    send = async (m) => {
      sent.push(m);
      event(m.id, 'complained');
    };
    mail('ann@example.org');
    mail('bob@example.org', { text: 'Another' });
    await run(1);
    expect(messages().map((m) => m.state)).toEqual(['complained', 'complained']);
    expect(relay.report().apps[0]!.stop).toMatchObject({ reason: 'complaints', rate: 1 });
  });

  it('are kept, and the mail is not sent again, when that answer is lost', async () => {
    send = async (m) => {
      sent.push(m);
      event(m.id, 'bounced');
      throw new Error('socket hang up');
    };
    mail('ann@example.org');
    await run(1);
    at += HOUR / 2;
    await run(2);
    expect(sent).toHaveLength(1);
    expect(messages().map((m) => m.state)).toEqual(['bounced']);
  });

  it('until a person allows them again, from when on the rate counts anew', async () => {
    await complaints();
    relay.applyConfig(configOf(app('shop', { countFrom: at + 1 })));
    at += 1000;
    expect(relay.report().apps[0]!.stop).toBeNull();
    // A late complaint about a mail from before.
    event(sent[2]!.id, 'complained');
    expect(relay.report().apps[0]!.stop).toBeNull();
  });

  it('do not go back to an earlier state when events come late or twice', async () => {
    mail('ann@example.org');
    await run(1);
    event(sent[0]!.id, 'complained');
    relay.recordEvent({
      ...{ messageId: sent[0]!.id, outcome: 'delivered', suppress: false, detail: null },
    });
    expect(messages()[0]!.state).toBe('complained');
  });
});

it('a disk from before additions were counted keeps its people and its count', () => {
  join('ann@example.org');
  db.run('DROP TABLE additions');
  db.run('ALTER TABLE subscribers DROP COLUMN has_link');
  db.run('ALTER TABLE messages DROP COLUMN not_sent_as');
  db.close();
  db = openRelayDb(path.join(dir, 'relay.db'));
  relay = start();
  expect(db.all('SELECT app, at FROM additions')).toEqual([{ app: 'shop', at: START }]);
  // Nobody knows whether they have a link, so the row stays.
  relay.removeSubscriber(shop(), 'ann@example.org');
  expect(db.all('SELECT email FROM subscribers')).toHaveLength(1);
  expect(mail('ann@example.org').status).toBe(202);
});

describe('an app the Hub no longer names', () => {
  it('leaves nothing to a new project with the same id', () => {
    join('ann@example.org');
    relay.applyConfig(configOf(app('shop')));
    expect(relay.report().apps[0]!.subscribers).toBe(1);
    relay.applyConfig(configOf());
    relay.applyConfig(configOf(app('shop', { tokenHash: hashToken('another') })));
    expect(relay.report().apps[0]!.subscribers).toBe(0);
    expect(db.all('SELECT * FROM subscribers')).toEqual([]);
  });

  it('is shut out at once and forgotten after a week', () => {
    join('ann@example.org');
    relay.applyConfig(configOf(app('other')));
    expect(relay.appOf('token-shop')).toBeNull();
    relay.tidy();
    expect(db.all('SELECT * FROM subscribers')).toHaveLength(1);
    at += FORGET_APP_AFTER_MS + 1;
    relay.tidy();
    expect(db.all('SELECT * FROM subscribers')).toHaveLength(0);
  });
});

describe('over HTTP', () => {
  const servers: http.Server[] = [];
  const open = async (door: Parameters<typeof listen>[0]) => {
    const server = await listen(door, { host: '127.0.0.1', port: 0 });
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  it('takes mail only with the token of an app, and as that app', async () => {
    const url = await open(appDoor(relay, () => at));
    const post = (bearer: string, path = '/v1/messages') =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ to: 'ann@example.org', subject: 'Hi', text: 'Hi', from: undefined }),
      });
    expect((await post('nonsense')).status).toBe(401);
    expect((await post(hashToken('token-shop'))).status).toBe(401);
    expect((await post('token-other')).status).toBe(202);
    expect(messages()[0]).toMatchObject({ key: 'other' });
    // The links are not answered here, nor mail at the other door.
    expect((await post('token-shop', '/_mail/unsubscribe/x')).status).toBe(404);
    const edge = await open(unsubscribeDoor(relay));
    expect((await fetch(`${edge}/v1/messages`, { method: 'POST' })).status).toBe(404);
    const flood = await Promise.all(
      Array.from({ length: REQUESTS_PER_SECOND + 2 }, () => post('token-shop')),
    );
    expect(flood.some((r) => r.status === 429)).toBe(true);
  });

  it('unsubscribes with one POST and no sign-in, and not when a filter opens the link', async () => {
    join('ann@example.org');
    const own = db.one('SELECT token FROM subscribers')!.token as string;
    const url = `${await open(unsubscribeDoor(relay))}/_mail/unsubscribe/${own}`;
    const gone = () => relay.subscription(own)!.unsubscribed;

    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<form method="post">');
    expect(gone()).toBe(false);

    // As RFC 8058 has it, in both of its forms.
    for (const body of [new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }), new FormData()]) {
      relay.setUnsubscribed(own, false);
      if (body instanceof FormData) body.set('List-Unsubscribe', 'One-Click');
      const res = await fetch(url, { method: 'POST', body, redirect: 'manual' });
      expect(res.status).toBe(200);
      expect(gone()).toBe(true);
    }
    const back = new URLSearchParams({ action: 'subscribe' });
    await fetch(url, { method: 'POST', body: back });
    expect(gone()).toBe(false);
    expect((await fetch(url.slice(0, -3) + 'abc', { method: 'POST' })).status).toBe(404);
  });
});

describe('Amazon SES', () => {
  const opts = {
    region: 'us-east-2',
    configurationSet: 'apps',
    queueUrl: 'https://queue.invalid/q',
  };
  const awsError = (name: string) => Object.assign(new Error('no'), { name });

  it('gets each mail with its mark, its headers and the configuration set', async () => {
    const calls: any[] = [];
    const ses = { send: vi.fn(async (c: any) => void calls.push(c.input)) } as never;
    await sesTransport({ ...opts, ses }).send({
      ...{ id: 'm1', from: 'a@b.co', to: 'c@d.co', subject: 'S', text: 'T', html: null },
      headers: [{ name: 'List-Unsubscribe', value: '<https://x>' }],
    });
    expect(calls[0]).toMatchObject({
      ...{ FromEmailAddress: 'a@b.co', Destination: { ToAddresses: ['c@d.co'] } },
      ...{ ConfigurationSetName: 'apps', EmailTags: [{ Name: 'message', Value: 'm1' }] },
      Content: { Simple: { Headers: [{ Name: 'List-Unsubscribe', Value: '<https://x>' }] } },
    });
  });

  it('is asked again after a passing problem and not after a refusal', async () => {
    const failing = (name: string) =>
      sesTransport({ ...opts, ses: { send: async () => Promise.reject(awsError(name)) } as never });
    const m = { id: '1', from: 'a', to: 'b', subject: 'c', text: 'd', html: null, headers: [] };
    await expect(failing('MessageRejected').send(m)).rejects.toBeInstanceOf(MailRejectedError);
    for (const name of ['TooManyRequestsException', 'SendingPausedException']) {
      const err = await failing(name)
        .send(m)
        .catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(MailRejectedError);
    }
  });

  it('reports what became of a mail', () => {
    const event = (type: string, rest: object) =>
      readMailEvent(
        JSON.stringify({ eventType: type, mail: { tags: { message: ['m1'] } }, ...rest }),
      );
    const bounce = (bounceType: string, bounceSubType: string) =>
      event('Bounce', { bounce: { bounceType, bounceSubType } });
    expect(bounce('Permanent', 'NoEmail')).toMatchObject({ outcome: 'bounced', suppress: true });
    expect(bounce('Transient', 'MailboxFull')).toMatchObject({
      ...{ outcome: 'undelivered', suppress: false },
    });
    expect(bounce('Permanent', 'OnAccountSuppressionList')).toMatchObject({
      ...{ outcome: 'undelivered', suppress: true },
    });
    expect(event('Complaint', { complaint: {} })).toMatchObject({
      ...{ messageId: 'm1', outcome: 'complained', suppress: true },
    });
    expect(event('Delivery', {})).toMatchObject({ outcome: 'delivered' });
    expect(readMailEvent('nonsense')).toBeNull();
    expect(readMailEvent('{"eventType":"Bounce","mail":{}}')).toBeNull();
  });

  it('events are taken off the queue once they are stored', async () => {
    mail('ann@example.org');
    await run(1);
    const Body = JSON.stringify({
      ...{ eventType: 'Complaint', complaint: {} },
      mail: { tags: { message: [sent[0]!.id] } },
    });
    const seen: string[] = [];
    const sqs = {
      send: async (c: any) => {
        seen.push(c.constructor.name);
        return { Messages: [{ Body, ReceiptHandle: 'r' }] };
      },
    } as never;
    await takeEvents({ ...opts, sqs }, relay);
    expect(messages()[0]!.state).toBe('complained');
    expect(seen).toEqual(['ReceiveMessageCommand', 'DeleteMessageCommand']);
  });

  it('gets custom domains set up, and never one that something else uses', async () => {
    const identities: Record<string, any> = {
      'example-apps.com': { VerifiedForSendingStatus: true, DkimAttributes: { Status: 'SUCCESS' } },
      'taken.org': { VerifiedForSendingStatus: true, DkimAttributes: { Status: 'SUCCESS' } },
    };
    const deleted: string[] = [];
    const ses = {
      send: async (c: any) => {
        const name = c.input.EmailIdentity;
        switch (c.constructor.name) {
          case 'GetAccountCommand':
            return {
              ProductionAccessEnabled: false,
              SendingEnabled: true,
              EnforcementStatus: 'HEALTHY',
            };
          case 'GetEmailIdentityCommand':
            if (!identities[name]) throw awsError('NotFoundException');
            return identities[name];
          case 'CreateEmailIdentityCommand':
            identities[name] = {
              Tags: c.input.Tags,
              DkimAttributes: {
                Status: 'PENDING',
                Tokens: ['t1', 't2', 't3'],
                SigningHostedZone: 'z.example',
              },
            };
            return {};
          case 'DeleteEmailIdentityCommand':
            deleted.push(name);
            return {};
          default:
            return {};
        }
      },
    } as never;
    const domain = (hostname: string) => ({ hostname, missing: [] });
    relay.applyConfig(
      configOf(
        app('shop', { domain: domain('new.org') }),
        app('other', { domain: domain('taken.org') }),
      ),
    );
    const status = await lookAfterService({ ...opts, ses }, relay);
    expect(status).toMatchObject({ productionAccess: false, sending: true, baseVerified: true });
    const [fresh, taken] = relay.report().domains;
    expect(fresh).toMatchObject({ hostname: 'new.org', verified: false });
    expect(fresh!.records.map((r) => `${r.type} ${r.name} ${r.value}`)).toEqual([
      'CNAME t1._domainkey.new.org t1.z.example',
      'CNAME t2._domainkey.new.org t2.z.example',
      'CNAME t3._domainkey.new.org t3.z.example',
      'MX bounces.new.org 10 feedback-smtp.us-east-2.amazonses.com',
      'TXT bounces.new.org v=spf1 include:amazonses.com ~all',
      'TXT _dmarc.new.org v=DMARC1; p=none;',
    ]);
    expect(taken).toMatchObject({
      verified: false,
      problem: expect.stringMatching(/something else/),
    });

    relay.applyConfig(configOf(app('shop'), app('other')));
    await lookAfterService({ ...opts, ses }, relay);
    expect(deleted).toEqual(['new.org']);
  });
});

describe('the link to the Hub', () => {
  it('keeps what the Hub has not taken, and sends it again', async () => {
    mail('ann@example.org');
    let status = 503;
    const posted: any[] = [];
    const link = createHubLink({
      ...{ url: 'https://hub.invalid', token: 't', relay, log: () => {} },
      fetch: (async (_url: string, init: RequestInit) => {
        posted.push(JSON.parse(init.body as string));
        return new Response(null, { status });
      }) as typeof fetch,
    });
    expect(await link.push()).toBe(false);
    status = 204;
    expect(await link.push()).toBe(true);
    expect(posted[1].messages).toEqual(posted[0].messages);
    expect(await link.push()).toBe(false);
    expect(posted[2].messages).toEqual([]);
  });

  it('names the version it has, and keeps going when the Hub is away', async () => {
    const asked: Array<string | null> = [];
    const answers = [
      new Response(JSON.stringify(configOf(app('fresh'))), { headers: { etag: '"abc123"' } }),
      new Response(null, { status: 304 }),
      new Response('no', { status: 502 }),
    ];
    const link = createHubLink({
      ...{ url: 'https://hub.invalid', token: 't', relay, log: () => {} },
      fetch: (async (_url: string, init: RequestInit) => {
        asked.push(new Headers(init.headers).get('if-none-match'));
        return answers.shift()!;
      }) as typeof fetch,
    });
    expect([await link.pull(), await link.pull(), await link.pull()]).toEqual([true, true, false]);
    expect(asked).toEqual(['""', '"abc123"', '"abc123"']);
    expect(relay.appOf('token-fresh')).not.toBeNull();
  });
});

it('writes no address and no text to its log', async () => {
  mail('ann@example.org', { text: 'secret link' });
  await run(1);
  relay.recordEvent({ messageId: 'unknown', outcome: 'bounced', suppress: true, detail: null });
  expect(logged.join('\n')).not.toMatch(/@|secret/);
});

it('reads HTML in one pass', () => {
  expect(
    textOfHtml(
      '<head><title>x</title></head><p>Hi &amp; welcome</p><a class="b" href="https://a/b?c=1&amp;d">Sign in</a><script>no()</script>',
    ),
  ).toBe('Hi & welcome\nSign in (https://a/b?c=1&d)');
  const before = performance.now();
  textOfHtml('<a href="'.repeat(20_000));
  textOfHtml("<a href='x'>".repeat(16_000));
  textOfHtml('<'.repeat(200_000));
  expect(performance.now() - before).toBeLessThan(2000);
});
