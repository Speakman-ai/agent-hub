/** Rows of `production-email-schema.ts`. A token leaves this file only for the app it belongs to. */
import { createHash } from 'crypto';
import { getOrgsDb } from '../orgs.js';
import { decryptSecret, encryptSecret } from '../secret-crypto.js';
import type { RelayReport } from '../mail-relay/mail-wire.js';
import type { AnnouncementState, TestEmailWire } from '../../shared/utils/productionEmail.js';
import type { ProjectKey } from './production-domains-store.js';

type Row = Record<string, any>;

export interface MailSender extends ProjectKey {
  name: string;
  tokenHash: string;
  countFrom: number;
  /** Null until the relay reported about it. */
  subscribers: number | null;
  today: string | null;
  todayTransactional: number;
  todayAnnouncements: number;
  stopReason: 'complaints' | 'bounces' | null;
  stopAt: number | null;
  domain: string | null;
  domainVerified: boolean;
  domainProblem: string | null;
}

/** `allowedBy` of one nobody was asked about, because its kind is off the always-ask list. */
export const ALLOWED_BY_SETTING = 'setting';

export interface Announcement extends ProjectKey {
  id: string;
  subject: string;
  text: string;
  recipients: number | null;
  sent: number;
  askedBy: string;
  state: AnnouncementState;
  detail: string | null;
  relayOpen: boolean;
  asked: boolean;
  /** Whose word lets it go out: a person, or {@link ALLOWED_BY_SETTING}. Null: nobody's yet. */
  allowedBy: string | null;
  /** Whom automatic work ran as then, when the word counts only as long as that is so. */
  allowedFor: string | null;
  /** The module that knows whether that word still counts. Null: this one. */
  authority: string | null;
  /** When the relay was last given the word to send it. From then on it may be on its way. */
  toldAt: number | null;
  createdAt: number;
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');
const all = (sql: string, ...params: unknown[]): Row[] =>
  getOrgsDb()
    .prepare(sql)
    .all(...params) as Row[];
const run = (sql: string, ...params: unknown[]): number =>
  getOrgsDb()
    .prepare(sql)
    .run(...params).changes;

// Senders

const toSender = (r: Row): MailSender => ({
  orgId: r.org_id,
  projectId: r.project_id,
  name: r.name,
  tokenHash: r.token_hash,
  countFrom: r.count_from,
  subscribers: r.subscribers,
  today: r.today,
  todayTransactional: r.today_transactional,
  todayAnnouncements: r.today_announcements,
  stopReason: r.stop_reason,
  stopAt: r.stop_at,
  domain: r.domain,
  domainVerified: r.domain_verified === 1,
  domainProblem: r.domain_problem,
});

const OF_PROJECT = 'org_id = ? AND project_id = ?';

export const listSenders = (): MailSender[] =>
  all('SELECT * FROM production_mail_senders ORDER BY org_id, project_id').map(toSender);

export function getSender({ orgId, projectId }: ProjectKey): MailSender | null {
  const [row] = all(`SELECT * FROM production_mail_senders WHERE ${OF_PROJECT}`, orgId, projectId);
  return row ? toSender(row) : null;
}

/** Keeps the token of one that is there. */
export function saveSender(key: ProjectKey, name: string, token: string, now: number): void {
  run(
    `INSERT INTO production_mail_senders
       (org_id, project_id, name, token_ciphertext, token_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id, project_id) DO UPDATE SET name = excluded.name`,
    ...[key.orgId, key.projectId, name, encryptSecret(token), hash(token), now],
  );
}

export function senderToken({ orgId, projectId }: ProjectKey): string | null {
  const [row] = all(
    `SELECT token_ciphertext FROM production_mail_senders WHERE ${OF_PROJECT}`,
    orgId,
    projectId,
  );
  return row ? decryptSecret(row.token_ciphertext) : null;
}

export function saveSenderReport(key: ProjectKey, r: RelayReport['apps'][number]): void {
  run(
    `UPDATE production_mail_senders SET subscribers = ?, today = ?, today_transactional = ?,
       today_announcements = ?, stop_reason = ?, stop_at = ? WHERE ${OF_PROJECT}`,
    ...[r.subscribers, r.today.day, r.today.transactional, r.today.announcement],
    ...[r.stop?.reason ?? null, r.stop?.at ?? null, key.orgId, key.projectId],
  );
}

export function saveSenderDomain(
  key: ProjectKey,
  d: { hostname: string; verified: boolean; problem: string | null } | null,
): void {
  run(
    `UPDATE production_mail_senders SET domain = ?, domain_verified = ?, domain_problem = ?
      WHERE ${OF_PROJECT}`,
    ...[d?.hostname ?? null, d?.verified ? 1 : 0, d?.problem ?? null, key.orgId, key.projectId],
  );
}

/** A person allowed announcements again. */
export function countRatesFrom({ orgId, projectId }: ProjectKey, at: number): void {
  run(
    `UPDATE production_mail_senders SET count_from = ?, stop_reason = NULL, stop_at = NULL
      WHERE ${OF_PROJECT}`,
    ...[at, orgId, projectId],
  );
}

// The record of mails

export function saveMessage(key: ProjectKey, m: RelayReport['messages'][number]): void {
  run(
    `INSERT INTO production_mail_messages
       (id, org_id, project_id, kind, recipient, state, detail, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET state = excluded.state, detail = excluded.detail,
       updated_at = excluded.updated_at WHERE excluded.updated_at >= updated_at`,
    ...[m.id, key.orgId, key.projectId, m.kind, m.recipient, m.state, m.detail],
    ...[m.createdAt, m.updatedAt],
  );
}

export const listMessages = ({ orgId, projectId }: ProjectKey, limit: number): Row[] =>
  all(
    `SELECT * FROM production_mail_messages WHERE ${OF_PROJECT}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ...[orgId, projectId, limit],
  );

/** Mails by kind and state that were accepted from the app in [from, to). */
export const countMessages = (
  { orgId, projectId }: ProjectKey,
  from: number,
  to: number,
): Array<{ kind: 'transactional' | 'announcement'; state: string; count: number }> =>
  all(
    `SELECT kind, state, COUNT(*) AS count FROM production_mail_messages
      WHERE ${OF_PROJECT} AND created_at >= ? AND created_at < ? GROUP BY kind, state`,
    ...[orgId, projectId, from, to],
  ) as Array<{ kind: 'transactional' | 'announcement'; state: string; count: number }>;

// Announcements

const toAnnouncement = (r: Row): Announcement => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  subject: r.subject,
  text: r.text,
  recipients: r.recipients,
  sent: r.sent,
  askedBy: r.asked_by,
  state: r.state,
  detail: r.detail,
  relayOpen: r.relay_open === 1,
  asked: r.asked === 1,
  allowedBy: r.allowed_by ?? null,
  allowedFor: r.allowed_for ?? null,
  authority: r.authority ?? null,
  toldAt: r.told_at ?? null,
  createdAt: r.created_at,
});

export function getAnnouncement(id: string): Announcement | null {
  const [row] = all('SELECT * FROM production_mail_announcements WHERE id = ?', id);
  return row ? toAnnouncement(row) : null;
}

const OPEN = `state IN ('submitted','waiting','allowed','sending')`;

/** What the relay still has to hear about or holds. */
export const listOpenAnnouncements = (): Announcement[] =>
  all(
    `SELECT * FROM production_mail_announcements WHERE ${OPEN} OR relay_open = 1 ORDER BY created_at, id`,
  ).map(toAnnouncement);

export const listAnnouncements = (
  { orgId, projectId }: ProjectKey,
  limit: number,
): Announcement[] =>
  all(
    `SELECT * FROM production_mail_announcements WHERE ${OF_PROJECT}
      ORDER BY state IN ('submitted','waiting') DESC, created_at DESC LIMIT ?`,
    ...[orgId, projectId, limit],
  ).map(toAnnouncement);

export function insertAnnouncement(
  a: Pick<
    Announcement,
    | ('id' | 'orgId' | 'projectId' | 'subject' | 'text' | 'recipients')
    | ('askedBy' | 'state' | 'relayOpen' | 'createdAt')
  > &
    Partial<Pick<Announcement, 'allowedBy' | 'allowedFor' | 'authority'>>,
): void {
  run(
    `INSERT INTO production_mail_announcements
       (id, org_id, project_id, subject, text, recipients, asked_by, state, relay_open, created_at,
        allowed_by, allowed_for, authority)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...[a.id, a.orgId, a.projectId, a.subject, a.text, a.recipients, a.askedBy, a.state],
    ...[a.relayOpen ? 1 : 0, a.createdAt, a.allowedBy ?? null],
    ...[a.allowedFor ?? null, a.authority ?? null],
  );
}

/** What the relay says of one. Its own answer is not changed by this. */
export function noteRelayAnnouncement(
  id: string,
  r: { recipients: number; sent: number; open: boolean },
): void {
  run(
    'UPDATE production_mail_announcements SET recipients = ?, sent = ?, relay_open = ? WHERE id = ?',
    ...[r.recipients, r.sent, r.open ? 1 : 0, id],
  );
}

export const markAnnouncementAsked = (id: string): void =>
  void run('UPDATE production_mail_announcements SET asked = 1 WHERE id = ?', id);

/** Somebody's word for one that waits. False when it does not wait any more. */
export const allowAnnouncement = (id: string, by: string, allowedFor: string | null): boolean =>
  run(
    `UPDATE production_mail_announcements
        SET state = 'allowed', detail = NULL, allowed_by = ?, allowed_for = ?, authority = NULL
      WHERE id = ? AND state = 'waiting'`,
    ...[by, allowedFor, id],
  ) === 1;

/** That word does not count any more, so it waits for another one. */
export const askAnnouncementAgain = (id: string, why: string): void =>
  void run(
    `UPDATE production_mail_announcements
        SET state = CASE state WHEN 'allowed' THEN 'waiting' ELSE state END, detail = ?,
            allowed_by = NULL, allowed_for = NULL, authority = NULL, asked = 0
      WHERE id = ? AND state IN ('submitted','waiting','allowed')`,
    ...[why, id],
  );

/** Null: the relay did not get it after all. */
export const noteAnnouncementTold = (id: string, at: number | null): void =>
  void run('UPDATE production_mail_announcements SET told_at = ? WHERE id = ?', at, id);

/** False when it was not in one of `from` any more. The text goes when it ends. */
export function moveAnnouncement(
  id: string,
  from: readonly AnnouncementState[],
  to: AnnouncementState,
  detail: string | null = null,
  now = Date.now(),
): boolean {
  const ends = ['sent', 'denied', 'stopped', 'failed'].includes(to);
  return (
    run(
      `UPDATE production_mail_announcements SET state = ?, detail = ?, ended_at = ?,
         text = CASE WHEN ? THEN '' ELSE text END
        WHERE id = ? AND state IN (${from.map(() => '?').join(',')})`,
      ...[to, detail, ends ? now : null, ends ? 1 : 0, id, ...from],
    ) === 1
  );
}

// Notices to the person a project reports to

export interface MailNotice extends ProjectKey {
  sourceKey: string;
  title: string;
  body: string;
}

/** The same key is sent once. */
export const saveNotice = (n: MailNotice, now: number): void =>
  void run(
    `INSERT OR IGNORE INTO production_mail_notices
       (source_key, org_id, project_id, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ...[n.sourceKey, n.orgId, n.projectId, n.title, n.body, now],
  );

export const listUnsentNotices = (): MailNotice[] =>
  all(
    `SELECT source_key AS sourceKey, org_id AS orgId, project_id AS projectId, title, body
       FROM production_mail_notices WHERE sent_at IS NULL ORDER BY created_at, rowid`,
  ) as MailNotice[];

export const markNoticeSent = (sourceKey: string, now: number): void =>
  void run('UPDATE production_mail_notices SET sent_at = ? WHERE source_key = ?', now, sourceKey);

// The relay

export type MailStateKey = 'last_seen_at' | 'account' | 'problem' | 'public';

export const getMailState = (key: MailStateKey): string | null =>
  (all('SELECT value FROM production_mail_state WHERE key = ?', key)[0]?.value ?? null) as
    | string
    | null;

export function setMailState(key: MailStateKey, value: string | null): void {
  if (value === null) run('DELETE FROM production_mail_state WHERE key = ?', key);
  else {
    run(
      `INSERT INTO production_mail_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ...[key, value],
    );
  }
}

// The sink of test environments

export interface SinkEnvironment extends ProjectKey {
  tokenHash: string;
  environment: string;
}

export function insertSinkEnvironment(
  key: ProjectKey,
  environment: string,
  token: string,
  now: number,
): void {
  run(
    'INSERT INTO mail_sink_environments (token_hash, org_id, project_id, environment, created_at) VALUES (?, ?, ?, ?, ?)',
    ...[hash(token), key.orgId, key.projectId, environment, now],
  );
}

export function sinkEnvironmentOf(token: string): SinkEnvironment | null {
  const [row] = all('SELECT * FROM mail_sink_environments WHERE token_hash = ?', hash(token));
  return row
    ? {
        ...{ tokenHash: row.token_hash, orgId: row.org_id, projectId: row.project_id },
        environment: row.environment,
      }
    : null;
}

export const addSinkSubscriber = (env: SinkEnvironment, email: string): void =>
  void run(
    'INSERT OR IGNORE INTO mail_sink_subscribers (token_hash, email) VALUES (?, ?)',
    ...[env.tokenHash, email],
  );
export const removeSinkSubscriber = (env: SinkEnvironment, email: string): void =>
  void run(
    'DELETE FROM mail_sink_subscribers WHERE token_hash = ? AND email = ?',
    ...[env.tokenHash, email],
  );
export const listSinkSubscribers = (env: SinkEnvironment): string[] =>
  all(
    'SELECT email FROM mail_sink_subscribers WHERE token_hash = ? ORDER BY rowid',
    env.tokenHash,
  ).map((r) => r.email);

export function insertSinkMessage(
  key: ProjectKey,
  m: Omit<TestEmailWire, 'createdAt'>,
  now: number,
  keep: number,
): void {
  run(
    `INSERT INTO mail_sink_messages
       (id, org_id, project_id, environment, kind, recipient, subject, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...[m.id, key.orgId, key.projectId, m.environment, m.kind, m.recipient, m.subject, m.text],
    now,
  );
  run(
    `DELETE FROM mail_sink_messages WHERE ${OF_PROJECT} AND environment = ? AND id NOT IN
       (SELECT id FROM mail_sink_messages WHERE ${OF_PROJECT} AND environment = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
    ...[key.orgId, key.projectId, m.environment, key.orgId, key.projectId, m.environment, keep],
  );
}

export const listSinkMessages = (
  { orgId, projectId }: ProjectKey,
  environment: string | null,
  limit: number,
): TestEmailWire[] =>
  all(
    `SELECT id, environment, kind, recipient, subject, text, created_at AS createdAt
       FROM mail_sink_messages WHERE ${OF_PROJECT} AND (? IS NULL OR environment = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ...[orgId, projectId, environment, environment, limit],
  ) as TestEmailWire[];

// Cleaning up

export function pruneMail(before: { messages: number; sink: number; environments: number }): void {
  run('DELETE FROM production_mail_messages WHERE created_at < ?', before.messages);
  run('DELETE FROM production_mail_notices WHERE sent_at < ?', before.messages);
  run('DELETE FROM mail_sink_messages WHERE created_at < ?', before.sink);
  run('DELETE FROM mail_sink_environments WHERE created_at < ?', before.environments);
  run(
    'DELETE FROM mail_sink_subscribers WHERE token_hash NOT IN (SELECT token_hash FROM mail_sink_environments)',
  );
}

/** Everything of a deleted project. */
export function purgeProjectMail({ orgId, projectId }: ProjectKey): void {
  getOrgsDb().transaction(() => {
    run(
      `DELETE FROM mail_sink_subscribers WHERE token_hash IN
         (SELECT token_hash FROM mail_sink_environments WHERE ${OF_PROJECT})`,
      ...[orgId, projectId],
    );
    for (const table of [
      ...['production_mail_senders', 'production_mail_messages', 'production_mail_announcements'],
      ...['production_mail_notices', 'mail_sink_environments', 'mail_sink_messages'],
    ]) {
      run(`DELETE FROM ${table} WHERE ${OF_PROJECT}`, orgId, projectId);
    }
  })();
}
