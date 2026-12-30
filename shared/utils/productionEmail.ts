/**
 * Email of a self-running project's app: the wire format of
 * `/api/projects/:projectId/production/email` and the words web and mobile show.
 */

export const PRODUCTION_EMAIL_STATES = [
  /** This Hub sends no mail for apps. */
  'not_set_up',
  /** The app gets its access with its next build. */
  'no_app',
  /** The mail service is new and sends to verified addresses only. */
  'limited',
  'ready',
  /** Announcements are stopped. Sign-in mail goes on. */
  'stopped',
  /** Something the operator of the Hub has to look at. */
  'trouble',
] as const;
export type ProductionEmailState = (typeof PRODUCTION_EMAIL_STATES)[number];

export const ANNOUNCEMENT_STATES = [
  /** Given to the relay, which has not counted the recipients yet. */
  'submitted',
  'waiting',
  'allowed',
  'sending',
  'sent',
  'denied',
  'stopped',
  'failed',
] as const;
export type AnnouncementState = (typeof ANNOUNCEMENT_STATES)[number];

export interface AnnouncementWire {
  id: string;
  subject: string;
  /** Empty once it ended. */
  text: string;
  /** Null until they were counted. */
  recipients: number | null;
  sent: number;
  askedBy: string;
  state: AnnouncementState;
  detail: string | null;
  createdAt: number;
}

export interface EmailMessageWire {
  id: string;
  kind: 'transactional' | 'announcement';
  /** With most of the name taken out. */
  recipient: string;
  state: string;
  detail: string | null;
  createdAt: number;
}

export interface TestEmailWire {
  id: string;
  /** Such as `pr-12`. */
  environment: string;
  kind: 'transactional' | 'announcement';
  recipient: string;
  subject: string;
  text: string;
  createdAt: number;
}

export interface ProductionEmailResponse {
  state: ProductionEmailState;
  detail: string | null;
  /** The built-in sender. Null while this Hub sends no mail for apps. */
  address: string | null;
  today: { sent: number; limit: number; announcements: number; announcementLimit: number } | null;
  /** The last 30 days, or since announcements were allowed again. */
  rates: {
    sent: number;
    bounces: number;
    complaints: number;
    /** Above these, announcements stop. */
    maxBounceRate: number;
    maxComplaintRate: number;
  } | null;
  subscribers: number | null;
  stop: { reason: 'complaints' | 'bounces'; at: number } | null;
  /** The custom domain as a sender. */
  domain: {
    hostname: string;
    ready: boolean;
    detail: string | null;
    records: Array<{
      type: string;
      name: string;
      value: string;
      purpose: string;
      ok: boolean;
      detail: string | null;
    }>;
  } | null;
  /** The ones that wait first, then the newest. */
  announcements: AnnouncementWire[];
  messages: EmailMessageWire[];
  /** Mail of pull request and QA environments, which is kept here and never sent. */
  testMail: TestEmailWire[];
  /** The caller may answer: a person with the Admin role. */
  canManage: boolean;
}

export const PRODUCTION_EMAIL_POLL_MS = 15_000;

export const EMAIL_COPY = {
  title: 'Email',
  intro: 'Mail the production app sends, and mail its test environments would have sent.',
  sender: 'Built-in address',
  today: 'Sign-in and other personal mail today',
  announcementsToday: 'Announcement mails today',
  bounces: 'Bounced, last 30 days',
  complaints: 'Marked as spam, last 30 days',
  subscribers: 'People who agreed to announcements',
  domain: 'Your own domain as sender',
  domainReady: 'Mail goes out from',
  domainWaiting:
    'Mail goes out from the built-in address until these DNS records are found. Create them at your DNS provider:',
  recordOk: 'Found',
  recordMissing: 'Not found yet',
  announcements: 'Announcements',
  noAnnouncements: 'No announcements yet. Each one waits here until a person allows it.',
  allow: 'Send',
  deny: 'Do not send',
  resume: 'Allow announcements again',
  messages: 'Latest mail',
  noMessages: 'No mail yet.',
  testMail: 'Mail from test environments',
  testMailHint:
    'Pull request and QA environments send nothing. What they would have sent is here for 7 days.',
  noTestMail: 'No test mail.',
  readOnly: 'Only an Admin or Owner signed in to Agent Hub can answer.',
  loadFailed: 'The email settings could not be loaded.',
  retry: 'Try again',
  failed: 'Not done:',
  loading: 'Loading…',
} as const;

type Tone = 'ok' | 'busy' | 'error';

export const EMAIL_STATE_VIEW: Record<ProductionEmailState, { label: string; tone: Tone }> = {
  not_set_up: { label: 'Not set up', tone: 'busy' },
  no_app: { label: 'Waiting for the app', tone: 'busy' },
  limited: { label: 'Verified addresses only', tone: 'busy' },
  ready: { label: 'Ready', tone: 'ok' },
  stopped: { label: 'Announcements stopped', tone: 'error' },
  trouble: { label: 'Not working', tone: 'error' },
};

export const ANNOUNCEMENT_STATE_VIEW: Record<AnnouncementState, { label: string; tone: Tone }> = {
  submitted: { label: 'Counting recipients', tone: 'busy' },
  waiting: { label: 'Waiting for a person', tone: 'busy' },
  allowed: { label: 'Allowed', tone: 'ok' },
  sending: { label: 'Sending', tone: 'ok' },
  sent: { label: 'Sent', tone: 'ok' },
  denied: { label: 'Not sent', tone: 'error' },
  stopped: { label: 'Stopped', tone: 'error' },
  failed: { label: 'Failed', tone: 'error' },
};

export interface EmailFact {
  id: string;
  label: string;
  text: string;
  /** Said in a warning color. */
  bad: boolean;
}

/** The lines both clients show about what the app sends. */
export function emailFacts(d: ProductionEmailResponse): EmailFact[] {
  const fact = (id: string, label: string, text: string, bad = false): EmailFact => ({
    ...{ id, label, text, bad },
  });
  const { today, rates } = d;
  return [
    ...(d.address ? [fact('sender', EMAIL_COPY.sender, d.address)] : []),
    ...(today
      ? [
          fact(
            'today',
            EMAIL_COPY.today,
            `${today.sent} of ${today.limit}`,
            today.sent >= today.limit,
          ),
          fact(
            'announcements-today',
            EMAIL_COPY.announcementsToday,
            `${today.announcements} of ${today.announcementLimit}`,
          ),
        ]
      : []),
    ...(rates
      ? [
          fact(
            'bounces',
            EMAIL_COPY.bounces,
            rateText(rates.bounces, rates.sent, rates.maxBounceRate),
            d.stop?.reason === 'bounces',
          ),
          fact(
            'complaints',
            EMAIL_COPY.complaints,
            rateText(rates.complaints, rates.sent, rates.maxComplaintRate),
            d.stop?.reason === 'complaints',
          ),
        ]
      : []),
    ...(d.subscribers === null
      ? []
      : [fact('subscribers', EMAIL_COPY.subscribers, String(d.subscribers))]),
  ];
}

const percent = (part: number, whole: number): string =>
  whole ? `${Number(((100 * part) / whole).toFixed(2))}%` : '0%';

/** "3 of 412 (0.73%), announcements stop above 0.1%" */
export const rateText = (part: number, whole: number, max: number): string =>
  `${part} of ${whole} (${percent(part, whole)}), announcements stop above ${percent(max, 1)}`;

export const announcementCount = (a: AnnouncementWire): string => {
  if (a.recipients === null) return '';
  const people = `${a.recipients} ${a.recipients === 1 ? 'person' : 'people'}`;
  return a.state === 'waiting' ? `For ${people}.` : `Sent to ${a.sent} of ${people}.`;
};

/** An address shown without telling whose it is. */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  return at < 1 ? '***' : `${address[0]}***${address.slice(at)}`;
}

const MESSAGE_LABELS: Record<string, string> = {
  ...{ queued: 'Waiting', sending: 'Sending', sent: 'Sent', delivered: 'Delivered' },
  ...{ bounced: 'Bounced', undelivered: 'Not delivered', complained: 'Marked as spam' },
  ...{ refused: 'Refused', failed: 'Failed', skipped: 'Skipped' },
};
export const mailKindLabel = (kind: 'transactional' | 'announcement'): string =>
  kind === 'announcement' ? 'Announcement' : 'Personal';
export const messageLabel = (state: string): string => MESSAGE_LABELS[state] ?? state;
