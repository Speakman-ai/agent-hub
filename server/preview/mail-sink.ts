/**
 * Where the mail of pull request and QA environments ends. Such an environment gets
 * `MAIL_API_URL` and `MAIL_API_TOKEN` like the live app, but they open this sink: it
 * reads the same requests as the relay, keeps what would have been sent for the Email
 * page and QA, and sends nothing.
 *
 * It is set after every other variable, so an environment that copies its variables
 * from anywhere still ends up here. The live app's own access is in no store it could
 * be copied from.
 */
import { randomBytes, randomUUID } from 'crypto';
import config from '../config.js';
import {
  AnnouncementSchema,
  MessageSchema,
  SubscriberSchema,
  parseAddress,
  parseMail,
  refusal,
  textOfHtml,
  type MailAnswer,
} from '../mail-relay/mail-rules.js';
import { getActiveOrgId } from '../orgs.js';
import type { Project } from '../types.js';
import { MAIL_API_TOKEN, MAIL_API_URL } from './production-email.js';
import {
  addSinkSubscriber,
  insertSinkEnvironment,
  insertSinkMessage,
  listSinkSubscribers,
  removeSinkSubscriber,
  type SinkEnvironment,
} from './production-email-store.js';

export const MAIL_SINK_PATH = '/api/mail-sink';
/** Mails kept per environment. */
const KEPT = 100;
/** Of an announcement: enough to see it. */
const SHOWN_RECIPIENTS = 20;
const TEXT_KEPT = 20_000;

/**
 * The variables of a test environment, with mail going to the sink. Those of a project
 * created without the self-running option are returned as they are.
 */
export function withTestMail(
  project: Project,
  environment: string,
  env: Record<string, string>,
  orgId: () => string = getActiveOrgId,
): Record<string, string> {
  if (!project.autonomy) return env;
  // Environments run on other machines, which know only the public address.
  const base = config.publicUrl?.replace(/\/+$/, '');
  if (!base) {
    const { [MAIL_API_URL]: _url, [MAIL_API_TOKEN]: _token, ...rest } = env;
    return rest;
  }
  const token = `ahmail_${randomBytes(32).toString('base64url')}`;
  insertSinkEnvironment({ orgId: orgId(), projectId: project.id }, environment, token, Date.now());
  return { ...env, [MAIL_API_URL]: `${base}${MAIL_SINK_PATH}`, [MAIL_API_TOKEN]: token };
}

const keep = (
  env: SinkEnvironment,
  m: {
    kind: 'transactional' | 'announcement';
    recipient: string;
    subject: string;
    text: string;
  },
): string => {
  const id = randomUUID();
  insertSinkMessage(
    env,
    { ...m, text: m.text.slice(0, TEXT_KEPT), id, environment: env.environment },
    Date.now(),
    KEPT,
  );
  return id;
};

/** The relay's own requests, answered without a relay. */
export const mailSink = {
  message(env: SinkEnvironment, body: unknown): MailAnswer {
    const parsed = parseMail(MessageSchema, body);
    if (!parsed.ok) return parsed.answer;
    const { to, subject, text, html } = parsed.value;
    const id = keep(env, {
      ...{ kind: 'transactional', recipient: to, subject },
      // Its links are what QA is after.
      text: html ? textOfHtml(html) : (text ?? ''),
    });
    return { status: 202, body: { id, state: 'queued' } };
  },
  subscriber(env: SinkEnvironment, body: unknown): MailAnswer {
    const parsed = parseMail(SubscriberSchema, body);
    if (!parsed.ok) return parsed.answer;
    addSinkSubscriber(env, parsed.value.email);
    return { status: 201, body: { state: 'subscribed' } };
  },
  removeSubscriber(env: SinkEnvironment, raw: string): MailAnswer {
    const email = parseAddress(raw);
    if (!email) return refusal(400, 'invalid_request', 'email: must be one email address');
    removeSinkSubscriber(env, email);
    return { status: 204, body: null };
  },
  /** Kept at once, because nobody is asked about a test. */
  announcement(env: SinkEnvironment, body: unknown): MailAnswer {
    const parsed = parseMail(AnnouncementSchema, body);
    if (!parsed.ok) return parsed.answer;
    const people = listSinkSubscribers(env);
    if (!people.length) {
      return refusal(409, 'no_subscribers', 'Nobody agreed to get announcements yet.');
    }
    for (const recipient of people.slice(0, SHOWN_RECIPIENTS)) {
      keep(env, { kind: 'announcement', recipient, ...parsed.value });
    }
    return {
      status: 202,
      body: { id: randomUUID(), state: 'waiting', recipients: people.length },
    };
  },
};
