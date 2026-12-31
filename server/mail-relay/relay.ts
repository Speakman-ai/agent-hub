/**
 * The mail relay of the production apps: the only thing that can send mail for them.
 * Apps are written by agents, so every rule is kept here and none in the app
 * (`mail-rules.ts`). It runs on a machine of its own and works while the Hub is away:
 * transactional mail goes out, unsubscribing works, and announcements wait until the
 * Hub says that a person allowed them.
 *
 * This file decides. The mail service is behind {@link MailTransport} (`relay-aws.ts`),
 * requests come through `relay-http.ts`, and the Hub through `relay-hub.ts`.
 */
import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  AnnouncementSchema,
  BULK_RECIPIENTS,
  DAY,
  HOUR,
  MAX_NEW_SUBSCRIBERS,
  MAX_OPEN_ANNOUNCEMENTS,
  MAX_PER_RECIPIENT,
  MessageSchema,
  RATE_WINDOW_MS,
  SubscriberSchema,
  UNSUBSCRIBE_PATH,
  parseAddress,
  parseMail,
  refusal,
  stopFor,
  textOfHtml,
  type MailAnswer,
  type MailRates,
  type StopReason,
} from './mail-rules.js';
import {
  announcementIsOpen,
  type AnnouncementRelayState,
  type MessageState,
  type RelayAccount,
  type RelayApp,
  type RelayConfig,
  type RelayDomainReport,
  type RelayReport,
} from './mail-wire.js';
import type { RelayDb, Row } from './relay-db.js';

export interface OutgoingMail {
  /** Ours. The mail service hands it back with every bounce and complaint. */
  id: string;
  from: string;
  to: string;
  subject: string;
  text: string | null;
  html: string | null;
  headers: Array<{ name: string; value: string }>;
}

export interface MailTransport {
  /** Resolves once the mail service took it. */
  send(mail: OutgoingMail): Promise<void>;
}
/** Trying again would end the same way. */
export class MailRejectedError extends Error {}

export interface ServiceStatus extends RelayAccount {
  /** Mails per second the account may send. */
  perSecond: number;
  perDay: number;
  sentLastDay: number;
}

/** What the mail service says became of a mail. */
export interface MailEvent {
  messageId: string;
  outcome: 'delivered' | 'bounced' | 'undelivered' | 'complained' | 'failed';
  /** The address may not be mailed again. */
  suppress: boolean;
  detail: string | null;
}

/** A sign-in link nobody got within the hour is of no use. */
const TRY_FOR_MS = { transactional: HOUR, announcement: DAY };
/** Refused mails that are recorded per app and day. Beyond that they are only refused. */
const RECORDED_REFUSALS = 100;
/** An app the Hub no longer names keeps its list this long, in case that is a mistake. */
export const FORGET_APP_AFTER_MS = 7 * DAY;
/** Announcements leave this part of the account's daily quota to sign-in mail. */
const ANNOUNCEMENT_QUOTA_SHARE = 0.5;
const REPORTED_MESSAGES = 500;

export const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');
export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const dayStart = (at: number): number => Date.parse(dayOf(at));

/** Error texts of a mail service can quote an address. */
const withoutAddresses = (text: string): string =>
  text.replace(/[^\s<>"',;:]+@[^\s<>"',;:]+/g, '(address)').slice(0, 300);

/** Two mails with the same one say the same, but for the recipient's own address or name in it. */
function fingerprint(subject: string, body: string, to: string): string {
  const own = to.slice(0, to.indexOf('@'));
  const text = `${subject}\n${body}`.toLowerCase().split(to).join('').split(own).join('');
  return hashToken(text.replace(/\s+/g, ' ').trim());
}

/** `"Shop" <shop@example-apps.com>`, with the name as a mail header may hold it. */
export function fromHeader(name: string, address: string): string {
  let short = '';
  for (const c of name.replace(/[\p{Cc}"\\<>]/gu, ' ').trim()) {
    if (Buffer.byteLength(short + c) > 45) break;
    short += c;
  }
  if (!short) return address;
  return /^[ -~]*$/.test(short)
    ? `"${short}" <${address}>`
    : `=?UTF-8?B?${Buffer.from(short).toString('base64')}?= <${address}>`;
}

export interface MailRelayDeps {
  db: RelayDb;
  transport: MailTransport;
  now?: () => number;
  /** Never given an address, a subject or a body. */
  log?: (line: string) => void;
}

export function createMailRelay(deps: MailRelayDeps) {
  const { db, transport } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(`[mail-relay] ${line}`));

  const readState = (key: string): string | null =>
    (db.one('SELECT value FROM state WHERE key = ?', key)?.value as string | undefined) ?? null;
  const writeState = (key: string, value: string): void =>
    void db.run(
      `INSERT INTO state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );

  const stored = readState('config');
  let config: RelayConfig | null = stored ? (JSON.parse(stored) as RelayConfig) : null;
  let service: ServiceStatus | null = null;
  /** When the figures in `service` were asked for. */
  let serviceAskedAt = 0;
  let problem: string | null = null;

  // Whatever was on its way when the relay ended. A second sign-in mail does no harm.
  // Who may have had an announcement does not get it twice.
  db.run(`UPDATE messages SET state = 'queued' WHERE state = 'sending' AND kind = 'transactional'`);
  db.run(
    `UPDATE messages SET state = 'failed', detail = 'The relay ended while it was being sent.',
       reported = 0, updated_at = ? WHERE state = 'sending'`,
    now(),
  );

  const appByKey = (key: string): RelayApp | null =>
    config?.apps.find((a) => a.key === key) ?? null;
  const count = (sql: string, ...params: Array<string | number>): number =>
    Number(db.one(`SELECT COUNT(*) AS n FROM ${sql}`, ...params)!.n);

  function setMessage(id: string, state: MessageState, detail: string | null): void {
    db.run(
      'UPDATE messages SET state = ?, detail = ?, updated_at = ?, reported = 0 WHERE id = ?',
      ...[state, detail && withoutAddresses(detail), now(), id],
    );
    if (state !== 'queued') forgetContent(id);
  }
  const forgetContent = (id: string): void =>
    void db.run('UPDATE messages SET subject = NULL, text = NULL, html = NULL WHERE id = ?', id);

  // Who a mail comes from

  const domainReport = (hostname: string): RelayDomainReport | null => {
    const row = db.one('SELECT report FROM domains WHERE hostname = ?', hostname);
    return row ? (JSON.parse(row.report as string) as RelayDomainReport) : null;
  };

  /** Why the app's custom domain cannot be used yet, or null when it can. */
  function domainLacks(app: RelayApp, domain: NonNullable<RelayApp['domain']>): string | null {
    if (domain.missing.length) return domain.missing.join('; ');
    const report = domainReport(domain.hostname);
    // One from when another app had the domain says nothing about this one.
    const own = report?.key === app.key ? report : null;
    if (own?.verified) return null;
    return own?.problem ?? 'the mail service has not confirmed the domain yet';
  }

  const isAnnouncement = (kind: string): boolean => kind === 'announcement';

  /** The app's own domain as soon as it passed, and its built-in address until then. */
  function defaultSender(app: RelayApp, kind: string): string {
    if (app.domain && !domainLacks(app, app.domain)) {
      return `${isAnnouncement(kind) ? 'news' : 'noreply'}@${app.domain.hostname}`;
    }
    return `${app.label}${isAnnouncement(kind) ? '+news' : ''}@${config!.appsBase}`;
  }

  const builtInSender = (app: RelayApp): string => `${app.label}@${config!.appsBase}`;

  function chooseSender(app: RelayApp, from: string | undefined): string | MailAnswer {
    const builtIn = builtInSender(app);
    if (!from) return defaultSender(app, 'transactional');
    if (from === builtIn) return from;
    const host = from.slice(from.indexOf('@') + 1);
    if (host !== app.domain?.hostname) {
      return refusal(
        403,
        'sender_not_allowed',
        `This app sends from ${builtIn}${app.domain ? ` or an address at ${app.domain.hostname}` : ''}.`,
      );
    }
    const lacks = domainLacks(app, app.domain);
    return lacks
      ? refusal(403, 'sender_domain_not_ready', `${host} cannot send mail yet. Missing: ${lacks}.`)
      : from;
  }

  /** What to say about a mail beside its state. */
  function detailOf(row: Row): string | null {
    const said = row.detail as string | null;
    if (row.not_sent_as === null) return said;
    const host = String(row.not_sent_as).split('@')[1];
    const note = `The app cannot send from ${host} any more, so its built-in address was used.`;
    return `${note}${said ? ` ${said}` : ''}`.slice(0, 300);
  }

  // Limits

  const transactionalToday = (app: string): number =>
    count(
      `messages WHERE app = ? AND kind = 'transactional' AND created_at >= ? AND state != 'refused'`,
      app,
      dayStart(now()),
    );
  const announcementsToday = (app: string): number =>
    count(
      `messages WHERE app = ? AND kind = 'announcement' AND sent_at >= ?`,
      app,
      dayStart(now()),
    );
  const isSuppressed = (app: string, email: string): boolean =>
    !!db.one('SELECT 1 FROM suppressed WHERE app = ? AND email = ?', app, email);

  function rates(app: RelayApp): MailRates {
    const from = Math.max(now() - RATE_WINDOW_MS, app.countFrom);
    const row = db.one(
      `SELECT COUNT(*) AS sent, COALESCE(SUM(state = 'bounced'), 0) AS bounces,
              COALESCE(SUM(state = 'complained'), 0) AS complaints
         FROM messages WHERE app = ? AND sent_at >= ?`,
      app.key,
      from,
    )!;
    return {
      sent: Number(row.sent),
      bounces: Number(row.bounces),
      complaints: Number(row.complaints),
    };
  }

  const isStopped = (app: string): boolean =>
    db.one('SELECT stop_at FROM apps WHERE key = ?', app)?.stop_at != null;

  /** Transactional mail goes on: people have to be able to sign in. */
  function stopIfNeeded(key: string): void {
    const app = appByKey(key);
    if (!app || isStopped(key)) return;
    const figures = rates(app);
    const reason = stopFor(figures);
    if (!reason) return;
    db.run(
      'UPDATE apps SET stop_reason = ?, stop_at = ?, stop_rate = ? WHERE key = ?',
      ...[reason, now(), figures[reason] / figures.sent, key],
    );
    for (const a of db.all(
      `SELECT id FROM announcements WHERE app = ? AND state IN ('waiting','sending')`,
      key,
    )) {
      endAnnouncement(a.id as string, 'stopped');
    }
    log(`${key}: announcements stopped, too many ${reason}`);
  }

  // Transactional mail

  function submitMessage(app: RelayApp, body: unknown): MailAnswer {
    const parsed = parseMail(MessageSchema, body);
    if (!parsed.ok) return parsed.answer;
    const { to, subject, text, html, from } = parsed.value;
    const sender = chooseSender(app, from);
    const mark = fingerprint(subject, text ?? textOfHtml(html!), to);
    const at = now();
    return db.together(() => {
      const refused = typeof sender === 'string' ? whyNotTransactional(app, to, mark, at) : sender;
      const id = randomUUID();
      const insert = (state: MessageState, detail: string | null, mail: boolean) =>
        db.run(
          `INSERT INTO messages (id, app, kind, recipient, state, detail, sender, subject, text,
             html, fingerprint, created_at, updated_at)
           VALUES (?, ?, 'transactional', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...[id, app.key, to, state, detail, mail ? (sender as string) : null],
          ...[mail ? subject : null, mail ? (text ?? null) : null, mail ? (html ?? null) : null],
          ...[mark, at, at],
        );
      if (refused) {
        const today = count(
          `messages WHERE app = ? AND kind = 'transactional' AND state = 'refused' AND created_at >= ?`,
          app.key,
          dayStart(at),
        );
        if (today < RECORDED_REFUSALS) insert('refused', String(refused.body!.code), false);
        return refused;
      }
      insert('queued', null, true);
      return { status: 202, body: { id, state: 'queued' } };
    });
  }

  function whyNotTransactional(
    app: RelayApp,
    to: string,
    mark: string,
    at: number,
  ): MailAnswer | null {
    if (isSuppressed(app.key, to)) {
      return refusal(
        403,
        'recipient_suppressed',
        'Earlier mail to this address bounced or was marked as spam, so nothing is sent there.',
      );
    }
    const limit = config!.limits.transactionalPerDay;
    if (transactionalToday(app.key) >= limit) {
      db.run('UPDATE apps SET limit_hit_day = ? WHERE key = ?', dayOf(at), app.key);
      return refusal(429, 'daily_limit', `This app may send ${limit} transactional mails a day.`);
    }
    const accepted = `messages WHERE app = ? AND kind = 'transactional' AND state != 'refused'`;
    if (
      count(`${accepted} AND recipient = ? AND created_at > ?`, app.key, to, at - DAY) >=
      MAX_PER_RECIPIENT
    ) {
      return refusal(
        429,
        'recipient_limit',
        `One address gets at most ${MAX_PER_RECIPIENT} transactional mails in 24 hours.`,
      );
    }
    const others = db.one(
      `SELECT COUNT(DISTINCT recipient) AS n FROM ${accepted}
          AND fingerprint = ? AND created_at > ? AND recipient != ?`,
      ...[app.key, mark, at - HOUR, to],
    )!;
    if (Number(others.n) >= BULK_RECIPIENTS) {
      return refusal(
        403,
        'looks_like_an_announcement',
        `The same text went to ${BULK_RECIPIENTS} people within an hour. Send it as an announcement.`,
      );
    }
    return null;
  }

  function messageStatus(app: RelayApp, id: string): MailAnswer {
    const row = db.one('SELECT * FROM messages WHERE id = ? AND app = ?', id, app.key);
    return row
      ? { status: 200, body: { id, state: row.state, detail: detailOf(row) } }
      : refusal(404, 'not_found', 'This app sent no such message.');
  }

  // The list of people who agreed to announcements

  function subscribe(app: RelayApp, body: unknown): MailAnswer {
    const parsed = parseMail(SubscriberSchema, body);
    if (!parsed.ok) return parsed.answer;
    const { email } = parsed.value;
    const consentedAt = Date.parse(parsed.value.consentedAt);
    const at = now();
    if (consentedAt > at + 5 * 60_000) {
      return refusal(400, 'invalid_request', 'consentedAt: must not be in the future');
    }
    const known = db.one('SELECT * FROM subscribers WHERE app = ? AND email = ?', app.key, email);
    if (known?.unsubscribed_at != null) {
      return refusal(
        409,
        'unsubscribed',
        'This person used the unsubscribe link. Only they can undo that, on the same page.',
      );
    }
    if (isSuppressed(app.key, email)) {
      return refusal(
        409,
        'recipient_suppressed',
        'Mail to this address bounced or was marked as spam.',
      );
    }
    if (known) {
      db.run(
        'UPDATE subscribers SET consented_at = ?, removed_at = NULL WHERE app = ? AND email = ?',
        ...[consentedAt, app.key, email],
      );
      return { status: 200, body: { state: 'subscribed' } };
    }
    if (count('additions WHERE app = ? AND at > ?', app.key, at - DAY) >= MAX_NEW_SUBSCRIBERS) {
      return refusal(
        429,
        'subscriber_limit',
        `An app can add ${MAX_NEW_SUBSCRIBERS} subscribers in 24 hours.`,
      );
    }
    db.together(() => {
      db.run('INSERT INTO additions (app, at) VALUES (?, ?)', app.key, at);
      db.run(
        `INSERT INTO subscribers (app, email, consented_at, added_at, token, has_link)
         VALUES (?, ?, ?, ?, ?, 0)`,
        ...[app.key, email, consentedAt, at, randomBytes(24).toString('base64url')],
      );
    });
    return { status: 201, body: { state: 'subscribed' } };
  }

  /** The app took them off. It can add them again, and the links they have go on working. */
  function removeSubscriber(app: RelayApp, raw: string): MailAnswer {
    const email = parseAddress(raw);
    if (!email) return refusal(400, 'invalid_request', 'email: must be one email address');
    // Nobody has a link that needs the row.
    db.run('DELETE FROM subscribers WHERE app = ? AND email = ? AND has_link = 0', app.key, email);
    db.run(
      'UPDATE subscribers SET removed_at = COALESCE(removed_at, ?) WHERE app = ? AND email = ?',
      ...[now(), app.key, email],
    );
    return { status: 204, body: null };
  }

  function subscription(token: string): { appName: string; unsubscribed: boolean } | null {
    const row = db.one('SELECT app, unsubscribed_at FROM subscribers WHERE token = ?', token);
    if (!row) return null;
    return {
      appName: appByKey(row.app as string)?.name ?? 'this app',
      unsubscribed: row.unsubscribed_at !== null,
    };
  }

  /** False for a link that was never given out. */
  const setUnsubscribed = (token: string, unsubscribed: boolean): boolean =>
    unsubscribed
      ? db.run(
          'UPDATE subscribers SET unsubscribed_at = COALESCE(unsubscribed_at, ?) WHERE token = ?',
          now(),
          token,
        ) === 1
      : db.run(
          'UPDATE subscribers SET unsubscribed_at = NULL, removed_at = NULL WHERE token = ?',
          token,
        ) === 1;

  // Announcements

  const MAILABLE = `FROM subscribers s WHERE s.app = ?
    AND s.unsubscribed_at IS NULL AND s.removed_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM suppressed x WHERE x.app = s.app AND x.email = s.email)`;

  /** Fix who gets it: people who are added while it waits were not in the approval. */
  function holdAnnouncement(app: string, id: string, subject: string, text: string): number {
    const at = now();
    const recipients = Number(db.one(`SELECT COUNT(*) AS n ${MAILABLE}`, app)!.n);
    db.run(
      `INSERT INTO announcements (id, app, subject, text, state, recipients, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ...[id, app, subject, text, recipients ? 'waiting' : 'no_subscribers', recipients, at],
    );
    db.run(
      `INSERT INTO messages (id, app, kind, recipient, state, announcement_id, created_at,
         updated_at, reported)
       SELECT lower(hex(randomblob(16))), s.app, 'announcement', s.email, 'held', ?, ?, ?, 1
       ${MAILABLE}`,
      ...[id, at, at, app],
    );
    return recipients;
  }

  function submitAnnouncement(app: RelayApp, body: unknown): MailAnswer {
    const parsed = parseMail(AnnouncementSchema, body);
    if (!parsed.ok) return parsed.answer;
    return db.together(() => {
      if (isStopped(app.key)) {
        return refusal(
          403,
          'announcements_stopped',
          'Too many people marked the mail as spam, or too many addresses do not exist. A person has to allow announcements again.',
        );
      }
      if (
        count(`announcements WHERE app = ? AND state IN ('waiting','sending')`, app.key) >=
        MAX_OPEN_ANNOUNCEMENTS
      ) {
        return refusal(
          409,
          'too_many_announcements',
          `${MAX_OPEN_ANNOUNCEMENTS} announcements wait or are being sent already.`,
        );
      }
      if (!db.one(`SELECT 1 ${MAILABLE} LIMIT 1`, app.key)) {
        return refusal(409, 'no_subscribers', 'Nobody agreed to get announcements yet.');
      }
      const id = randomUUID();
      const recipients = holdAnnouncement(app.key, id, parsed.value.subject, parsed.value.text);
      return { status: 202, body: { id, state: 'waiting', recipients } };
    });
  }

  function announcementStatus(app: RelayApp, id: string): MailAnswer {
    const row = db.one('SELECT * FROM announcements WHERE id = ? AND app = ?', id, app.key);
    if (!row) return refusal(404, 'not_found', 'This app has no such announcement.');
    return {
      status: 200,
      body: { id, state: row.state, recipients: row.recipients, sent: sentOf(id) },
    };
  }

  const sentOf = (announcementId: string): number =>
    count('messages WHERE announcement_id = ? AND sent_at IS NOT NULL', announcementId);

  function endAnnouncement(id: string, state: AnnouncementRelayState): void {
    db.run(`DELETE FROM messages WHERE announcement_id = ? AND state = 'held'`, id);
    db.run(
      `UPDATE messages SET state = 'skipped', detail = ?, updated_at = ?, reported = 0
        WHERE announcement_id = ? AND state = 'queued'`,
      ...[`The announcement ended: ${state}.`, now(), id],
    );
    db.run('UPDATE announcements SET state = ?, reported = 0 WHERE id = ?', state, id);
  }

  function decide(app: string, id: string, allowed: boolean): void {
    const row = db.one('SELECT state FROM announcements WHERE id = ? AND app = ?', id, app);
    if (row?.state !== 'waiting') return;
    if (!allowed) return endAnnouncement(id, 'denied');
    db.run(`UPDATE announcements SET state = 'sending', reported = 0 WHERE id = ?`, id);
    db.run(
      `UPDATE messages SET state = 'queued', updated_at = ? WHERE announcement_id = ? AND state = 'held'`,
      now(),
      id,
    );
  }

  // Sending

  const unsubscribeUrl = (app: RelayApp, token: string): string =>
    // The built-in address is the app's as long as it exists, and never redirects here.
    `https://${app.label}.${config!.appsBase}${UNSUBSCRIBE_PATH}${token}`;

  /**
   * The mail as it goes out, or null when its recipient may not get it any more. Asked at
   * every try, because the app can have lost its domain since the mail was accepted.
   */
  function compose(row: Row, app: RelayApp): OutgoingMail | null {
    const id = row.id as string;
    const to = row.recipient as string;
    if (isSuppressed(app.key, to)) return null;
    if (row.kind === 'transactional') {
      const accepted = row.sender as string;
      // Not dropped: somebody waits for this mail to sign in.
      const sender = chooseSender(app, accepted) === accepted ? accepted : builtInSender(app);
      db.run(
        'UPDATE messages SET not_sent_as = ? WHERE id = ?',
        sender === accepted ? null : accepted,
        id,
      );
      return {
        ...{ id, to, headers: [] },
        from: fromHeader(app.name, sender),
        subject: row.subject as string,
        text: row.text as string | null,
        html: row.html as string | null,
      };
    }
    const person = db.one(
      `SELECT token FROM subscribers WHERE app = ? AND email = ?
          AND unsubscribed_at IS NULL AND removed_at IS NULL`,
      app.key,
      to,
    );
    const a = db.one('SELECT * FROM announcements WHERE id = ?', row.announcement_id!);
    if (!person || !a) return null;
    db.run('UPDATE subscribers SET has_link = 1 WHERE app = ? AND email = ?', app.key, to);
    const url = unsubscribeUrl(app, person.token as string);
    return {
      ...{ id, to, subject: a.subject as string, html: null },
      from: fromHeader(app.name, defaultSender(app, 'announcement')),
      text: `${a.text}\n\n--\nYou get this because you agreed to news from ${app.name}.\nUnsubscribe: ${url}\n`,
      // RFC 8058: one HTTPS address, and a POST to it is enough.
      headers: [
        { name: 'List-Unsubscribe', value: `<${url}>` },
        { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
      ],
    };
  }

  async function sendOne(row: Row): Promise<void> {
    const id = row.id as string;
    const app = appByKey(row.app as string);
    const mail = app && compose(row, app);
    if (!mail) return setMessage(id, 'skipped', 'The recipient may not get it any more.');
    const tries = Number(row.tries) + 1;
    db.run(`UPDATE messages SET state = 'sending', tries = ? WHERE id = ?`, tries, id);
    try {
      await transport.send(mail);
      // The answer of the recipient's server can be here before this one.
      db.run(
        `UPDATE messages SET sent_at = COALESCE(sent_at, ?), updated_at = ?, reported = 0, detail = NULL,
           state = CASE state WHEN 'sending' THEN 'sent' ELSE state END WHERE id = ?`,
        ...[now(), now(), id],
      );
      forgetContent(id);
    } catch (err) {
      // The answer was lost, but an event says that the mail service took it.
      if (db.one('SELECT state FROM messages WHERE id = ?', id)?.state !== 'sending') return;
      const detail = err instanceof Error ? err.message : String(err);
      const tooOld =
        now() - Number(row.created_at) >= TRY_FOR_MS[row.kind as keyof typeof TRY_FOR_MS] &&
        // An announcement can have waited days for its approval.
        (row.kind === 'transactional' || tries >= 10);
      if (err instanceof MailRejectedError || tooOld) {
        return setMessage(id, 'failed', detail);
      }
      setMessage(id, 'queued', detail);
      const wait = Math.min(10 * 60_000, 15_000 * 2 ** Math.min(tries - 1, 6));
      db.run('UPDATE messages SET next_try_at = ? WHERE id = ?', now() + wait, id);
    }
  }

  const DUE = `SELECT * FROM messages WHERE state = 'queued' AND next_try_at <= ?`;

  /**
   * How many more mails of any kind the account may send before announcements have to
   * leave the rest of its day to sign-in mail. The mail service is asked every few
   * minutes only, so what went out since is added.
   */
  function announcementAllowance(): number {
    // Not asked yet since the start: nobody knows how much of the day is used.
    if (!service) return 0;
    // The mail service says -1 for an account without a limit.
    if (service.perDay < 0) return Infinity;
    const since = count('messages WHERE sent_at >= ?', serviceAskedAt);
    return Math.floor(service.perDay * ANNOUNCEMENT_QUOTA_SHARE) - service.sentLastDay - since;
  }

  function nextMails(): Row[] {
    const most = Math.max(1, Math.min(50, Math.floor(service?.perSecond ?? 1)));
    const rows = db.all(
      `${DUE} AND kind = 'transactional' ORDER BY created_at LIMIT ?`,
      now(),
      most,
    );
    const allowance = announcementAllowance();
    for (const { app } of db.all(
      `SELECT DISTINCT app FROM announcements WHERE state = 'sending'`,
    )) {
      const room = Math.min(
        most - rows.length,
        allowance - rows.length,
        config!.limits.announcementsPerDay - announcementsToday(app as string),
      );
      if (room <= 0) continue;
      rows.push(
        ...db.all(
          `${DUE} AND kind = 'announcement' AND app = ? ORDER BY created_at LIMIT ?`,
          ...[now(), app!, room],
        ),
      );
    }
    return rows;
  }

  let draining = false;
  /** Called every second: sends as many as the account may send in one. */
  async function drain(): Promise<void> {
    if (draining || !config) return;
    draining = true;
    try {
      await Promise.all(nextMails().map(sendOne));
      for (const a of db.all(
        `SELECT id FROM announcements a WHERE state = 'sending' AND NOT EXISTS
           (SELECT 1 FROM messages m WHERE m.announcement_id = a.id AND m.state IN ('queued','sending'))`,
      )) {
        endAnnouncement(a.id as string, 'sent');
      }
    } finally {
      draining = false;
    }
  }

  // What the mail service reports back

  const RANK: Partial<Record<string, number>> = {
    ...{ sending: 0, sent: 1, delivered: 2, undelivered: 3, failed: 3, bounced: 4, complained: 5 },
  };

  function recordEvent(event: MailEvent): void {
    const row = db.one('SELECT * FROM messages WHERE id = ?', event.messageId);
    if (!row) return log('an event for a mail this relay does not know');
    db.together(() => {
      // It can be here before the answer to the send, and has to count at once.
      db.run(
        'UPDATE messages SET sent_at = COALESCE(sent_at, ?) WHERE id = ?',
        ...[now(), event.messageId],
      );
      // Events come more than once and in any order.
      if ((RANK[event.outcome] ?? 0) > (RANK[row.state as string] ?? 0)) {
        setMessage(event.messageId, event.outcome, event.detail);
      }
      if (event.suppress) {
        db.run(
          'INSERT OR IGNORE INTO suppressed (app, email, reason, at) VALUES (?, ?, ?, ?)',
          ...[row.app!, row.recipient!, event.outcome, now()],
        );
      }
      stopIfNeeded(row.app as string);
    });
  }

  // The Hub

  function applyConfig(next: RelayConfig): void {
    db.together(() => {
      config = next;
      writeState('config', JSON.stringify(next));
      for (const app of next.apps) {
        const known = db.one('SELECT token_hash FROM apps WHERE key = ?', app.key);
        // Another project with the id of a deleted one: its people are not this one's.
        if (known && known.token_hash !== app.tokenHash) forgetApp(app.key);
        db.run(
          `INSERT INTO apps (key, token_hash) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET gone_since = NULL`,
          ...[app.key, app.tokenHash],
        );
        db.run(
          `UPDATE apps SET stop_reason = NULL, stop_at = NULL, stop_rate = NULL
            WHERE key = ? AND stop_at < ?`,
          app.key,
          app.countFrom,
        );
        for (const s of app.submitted) {
          if (db.one('SELECT 1 FROM announcements WHERE id = ?', s.id)) continue;
          holdAnnouncement(app.key, s.id, s.subject, s.text);
          if (isStopped(app.key)) endAnnouncement(s.id, 'stopped');
        }
        for (const d of app.decisions) decide(app.key, d.id, d.allowed);
      }
      const named = new Set(next.apps.map((a) => a.key));
      for (const { key } of db.all('SELECT key FROM apps WHERE gone_since IS NULL')) {
        if (!named.has(key as string)) {
          db.run('UPDATE apps SET gone_since = ? WHERE key = ?', now(), key!);
        }
      }
    });
  }

  function report(): RelayReport {
    const at = now();
    return {
      account: service && {
        productionAccess: service.productionAccess,
        sending: service.sending,
        baseVerified: service.baseVerified,
      },
      problem: problem && withoutAddresses(problem),
      domains: wantedDomains().flatMap(({ hostname }) => domainReport(hostname) ?? []),
      apps: (config?.apps ?? []).map(({ key }) => {
        const row = db.one('SELECT * FROM apps WHERE key = ?', key)!;
        return {
          key,
          subscribers: Number(db.one(`SELECT COUNT(*) AS n ${MAILABLE}`, key)!.n),
          today: {
            day: dayOf(at),
            transactional: transactionalToday(key),
            announcement: announcementsToday(key),
          },
          limitHitDay: row.limit_hit_day as string | null,
          stop:
            row.stop_at === null
              ? null
              : {
                  reason: row.stop_reason as StopReason,
                  at: Number(row.stop_at),
                  rate: Number(row.stop_rate),
                },
        };
      }),
      announcements: db.all('SELECT * FROM announcements').flatMap((a) => {
        const state = a.state as AnnouncementRelayState;
        if (!announcementIsOpen(state) && a.reported) return [];
        return {
          ...{ id: a.id as string, key: a.app as string, state },
          ...{ subject: a.subject as string, text: a.text as string },
          recipients: Number(a.recipients),
          sent: sentOf(a.id as string),
          createdAt: Number(a.created_at),
        };
      }),
      messages: db
        .all(
          'SELECT * FROM messages WHERE reported = 0 ORDER BY updated_at LIMIT ?',
          REPORTED_MESSAGES,
        )
        .map((m) => ({
          ...{ id: m.id as string, key: m.app as string, recipient: m.recipient as string },
          kind: m.kind as RelayReport['messages'][number]['kind'],
          state: m.state as MessageState,
          detail: detailOf(m),
          createdAt: Number(m.created_at),
          updatedAt: Number(m.updated_at),
        })),
    };
  }

  /** The Hub has it. What changed since stays to be reported. */
  function reportArrived(sent: RelayReport): void {
    db.together(() => {
      for (const m of sent.messages) {
        db.run(
          'UPDATE messages SET reported = 1 WHERE id = ? AND state = ? AND updated_at = ?',
          ...[m.id, m.state, m.updatedAt],
        );
      }
      for (const a of sent.announcements) {
        if (announcementIsOpen(a.state)) continue;
        db.run('UPDATE announcements SET reported = 1 WHERE id = ? AND state = ?', a.id, a.state);
      }
    });
  }

  const wantedDomains = (): Array<{ key: string; hostname: string }> =>
    (config?.apps ?? []).flatMap((a) =>
      a.domain ? [{ key: a.key, hostname: a.domain.hostname }] : [],
    );

  function forgetApp(key: string): void {
    for (const table of ['messages', 'subscribers', 'additions', 'suppressed', 'announcements']) {
      db.run(`DELETE FROM ${table} WHERE app = ?`, key);
    }
    db.run('DELETE FROM apps WHERE key = ?', key);
  }

  /** Drop what nothing is counted from any more. */
  function tidy(): void {
    const old = now() - RATE_WINDOW_MS - 5 * DAY;
    db.together(() => {
      db.run('DELETE FROM additions WHERE at <= ?', now() - DAY);
      db.run(
        `DELETE FROM messages WHERE created_at < ? AND state NOT IN ('held','queued','sending')`,
        old,
      );
      db.run(
        `DELETE FROM announcements WHERE created_at < ? AND state NOT IN ('waiting','sending')`,
        old,
      );
      for (const { key } of db.all(
        'SELECT key FROM apps WHERE gone_since < ?',
        now() - FORGET_APP_AFTER_MS,
      )) {
        forgetApp(key as string);
      }
    });
  }

  return {
    /** The app a token belongs to. */
    appOf: (token: string): RelayApp | null => {
      const hash = hashToken(token);
      return config?.apps.find((a) => a.tokenHash === hash) ?? null;
    },
    submitMessage,
    messageStatus,
    subscribe,
    removeSubscriber,
    submitAnnouncement,
    announcementStatus,
    subscription,
    setUnsubscribed,
    drain,
    recordEvent,
    applyConfig,
    report,
    reportArrived,
    tidy,
    appsBase: (): string | null => config?.appsBase ?? null,
    wantedDomains,
    knownDomains: (): string[] =>
      db.all('SELECT hostname FROM domains').map((r) => r.hostname as string),
    setDomainReport(r: RelayDomainReport): void {
      db.run(
        `INSERT INTO domains (hostname, app, report) VALUES (?, ?, ?)
           ON CONFLICT(hostname) DO UPDATE SET app = excluded.app, report = excluded.report`,
        ...[r.hostname, r.key, JSON.stringify(r)],
      );
    },
    forgetDomain: (hostname: string): void =>
      void db.run('DELETE FROM domains WHERE hostname = ?', hostname),
    /** `askedAt` is from before the question, so no mail sent meanwhile is missed. */
    setService(status: ServiceStatus, askedAt = now()): void {
      service = status;
      serviceAskedAt = askedAt;
    },
    setProblem(text: string | null): void {
      problem = text;
    },
  };
}
export type MailRelay = ReturnType<typeof createMailRelay>;
