/**
 * What the Hub and the mail relay tell each other. The relay asks for its
 * configuration and sends reports; nothing connects to it from the Hub. Part of the
 * relay's bundle: no Hub imports.
 */
import { z } from 'zod';

export const MESSAGE_STATES = [
  /** Accepted and not given to the mail service yet. */
  'queued',
  'sending',
  /** The mail service took it. */
  'sent',
  'delivered',
  /** The address does not exist or refuses for good. Nothing is sent there again. */
  'bounced',
  /** Given up for another reason, such as a full mailbox. */
  'undelivered',
  'complained',
  /** Not accepted from the app. */
  'refused',
  'failed',
  /** The person unsubscribed, or the announcement was stopped before their turn. */
  'skipped',
] as const;
export type MessageState = (typeof MESSAGE_STATES)[number];

export const MAIL_KINDS = ['transactional', 'announcement'] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

export const ANNOUNCEMENT_RELAY_STATES = [
  'waiting',
  'sending',
  'sent',
  'denied',
  /** Too many complaints or bounces. */
  'stopped',
  'no_subscribers',
] as const;
export type AnnouncementRelayState = (typeof ANNOUNCEMENT_RELAY_STATES)[number];
export const announcementIsOpen = (state: AnnouncementRelayState): boolean =>
  state === 'waiting' || state === 'sending';

export interface RelayApp {
  /** Of the organization and the project. */
  key: string;
  /** SHA-256 of the app's token, in hex. The relay never holds the token. */
  tokenHash: string;
  name: string;
  /** The part before the @ of its built-in address. */
  label: string;
  /** Its custom domain. `missing` names what has not passed yet; empty: use it. */
  domain: { hostname: string; missing: string[] } | null;
  /** Rates count from here, once a person allowed announcements again. */
  countFrom: number;
  /** What people answered to announcements. */
  decisions: Array<{ id: string; allowed: boolean }>;
  /** Announcements the Hub submits for the app. */
  submitted: Array<{ id: string; subject: string; text: string }>;
}

export interface RelayConfig {
  appsBase: string;
  limits: { transactionalPerDay: number; announcementsPerDay: number };
  apps: RelayApp[];
}

const record = z.object({
  type: z.enum(['CNAME', 'MX', 'TXT']),
  name: z.string().max(300),
  value: z.string().max(500),
  purpose: z.string().max(200),
});

export const RelayReportSchema = z.object({
  /** Null until the mail service was asked. */
  account: z
    .object({
      /** False: a new account, which sends to verified addresses only. */
      productionAccess: z.boolean(),
      /** The mail service lets the account send. */
      sending: z.boolean(),
      /** The apps base is verified there. */
      baseVerified: z.boolean(),
    })
    .nullable(),
  /** What keeps the relay from working, for the operator. */
  problem: z.string().max(1000).nullable(),
  domains: z.array(
    z.object({
      key: z.string().max(300),
      hostname: z.string().max(253),
      records: z.array(record).max(10),
      verified: z.boolean(),
      problem: z.string().max(500).nullable(),
    }),
  ),
  apps: z.array(
    z.object({
      key: z.string().max(300),
      subscribers: z.number().int(),
      /** Mails that count for the limit today, UTC. */
      today: z.object({
        day: z.string().max(10),
        transactional: z.number().int(),
        announcement: z.number().int(),
      }),
      /** The day the daily limit last refused a mail. */
      limitHitDay: z.string().max(10).nullable(),
      stop: z
        .object({ reason: z.enum(['complaints', 'bounces']), at: z.number(), rate: z.number() })
        .nullable(),
    }),
  ),
  /** All that are open, and those that ended since the last report that arrived. */
  announcements: z.array(
    z.object({
      id: z.string().max(64),
      key: z.string().max(300),
      state: z.enum(ANNOUNCEMENT_RELAY_STATES),
      subject: z.string().max(300),
      text: z.string().max(5000),
      recipients: z.number().int(),
      sent: z.number().int(),
      createdAt: z.number(),
    }),
  ),
  /** Changed since the last report that arrived. */
  messages: z
    .array(
      z.object({
        id: z.string().max(64),
        key: z.string().max(300),
        kind: z.enum(MAIL_KINDS),
        recipient: z.string().max(254),
        state: z.enum(MESSAGE_STATES),
        detail: z.string().max(300).nullable(),
        createdAt: z.number(),
        updatedAt: z.number(),
      }),
    )
    .max(500),
});
export type RelayReport = z.infer<typeof RelayReportSchema>;
export type RelayAccount = NonNullable<RelayReport['account']>;
export type RelayDomainReport = RelayReport['domains'][number];
