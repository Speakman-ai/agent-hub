/**
 * What an app may send, in numbers and in shapes. The relay enforces it, the test
 * sink of pull request and QA environments reads requests the same way, and the
 * Email page shows it. Part of the relay's bundle: no Hub imports.
 */
import { z } from 'zod';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** Transactional mails to one address in 24 hours. */
export const MAX_PER_RECIPIENT = 20;
/** The same text to this many addresses within an hour is not a transactional mail. */
export const BULK_RECIPIENTS = 50;
/** People an app can add to its list in a day. */
export const MAX_NEW_SUBSCRIBERS = 1000;
/** Announcements of one app that wait or are being sent. */
export const MAX_OPEN_ANNOUNCEMENTS = 3;

/** Rates are counted over this long, or since a person allowed announcements again. */
export const RATE_WINDOW_MS = 30 * DAY;
/** Amazon SES asks senders to stay below this, and Gmail to stay below it too. */
export const MAX_COMPLAINT_RATE = 0.001;
/** One complaint says little about an app that sent few mails. */
export const MIN_COMPLAINTS = 2;
export const MAX_BOUNCE_RATE = 0.05;
export const MIN_BOUNCES = 10;

/** So that an approval in the inbox shows the whole text. */
export const ANNOUNCEMENT_MAX_CHARS = 1500;
export const SUBJECT_MAX_CHARS = 150;
const TEXT_MAX_CHARS = 100_000;
const HTML_MAX_CHARS = 200_000;

/** Where the edge passes requests on to the relay, on every address of an app. */
export const UNSUBSCRIBE_PATH = '/_mail/unsubscribe/';

/** Plain ASCII addresses. Refuses anything that could be read as more than one. */
const ADDRESS =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

const address = z
  .string()
  .max(254)
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => ADDRESS.test(s) && s.indexOf('@') <= 64, 'must be one email address');
const subject = z
  .string()
  .trim()
  .min(1)
  .max(SUBJECT_MAX_CHARS)
  .refine((s) => !/\p{Cc}/u.test(s), 'must be one line');

export const MessageSchema = z
  .object({
    /** One address. Several people are several messages. */
    to: address,
    subject,
    text: z.string().max(TEXT_MAX_CHARS).optional(),
    html: z.string().max(HTML_MAX_CHARS).optional(),
    from: address.optional(),
  })
  .strict()
  .refine((m) => m.text?.trim() || m.html?.trim(), 'text or html is required');
export type MessageRequest = z.infer<typeof MessageSchema>;

export const SubscriberSchema = z
  .object({
    email: address,
    /** When this person agreed to get announcements. */
    consentedAt: z.string().datetime({ offset: true }),
  })
  .strict();

/** Text only: a person approves what they read, and that is what is sent. */
export const AnnouncementSchema = z
  .object({ subject, text: z.string().trim().min(1).max(ANNOUNCEMENT_MAX_CHARS) })
  .strict();

export const parseAddress = (raw: string): string | null => {
  const parsed = address.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

export interface MailAnswer {
  status: number;
  body: Record<string, unknown> | null;
}

export const refusal = (status: number, code: string, error: string): MailAnswer => ({
  status,
  body: { error, code },
});

/** The request, or the answer that says what is wrong with it. Names no address. */
export function parseMail<T extends z.ZodTypeAny>(
  schema: T,
  body: unknown,
): { ok: true; value: z.infer<T> } | { ok: false; answer: MailAnswer } {
  const parsed = schema.safeParse(body);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issue = parsed.error.issues[0]!;
  const where = issue.path.join('.');
  return {
    ok: false,
    answer: refusal(400, 'invalid_request', `${where ? `${where}: ` : ''}${issue.message}`),
  };
}

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&amp;': '&',
};
const TAG_MAX = 4000;

/**
 * For people and for comparing: what a mail that has only HTML says, with its links.
 * One pass, because an app chooses the text.
 */
export function textOfHtml(html: string): string {
  let out = '';
  let href: string | null = null;
  let hidden: string | null = null;
  for (let at = 0; at < html.length; ) {
    const open = html.indexOf('<', at);
    const close = open < 0 ? -1 : html.indexOf('>', open);
    if (!hidden) out += html.slice(at, open < 0 ? undefined : open);
    if (close < 0) break;
    const tag = html.slice(open + 1, Math.min(close, open + TAG_MAX));
    const name = /^\/?([a-z][a-z0-9]*)/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    const ends = tag.startsWith('/');
    if (hidden) {
      if (ends && name === hidden) hidden = null;
    } else if (!ends && ['style', 'script', 'head'].includes(name)) hidden = name;
    else if (name === 'a') {
      if (ends && href) out += ` (${href})`;
      const link = ends ? null : /\shref="([^"]*)"|\shref='([^']*)'/i.exec(tag);
      href = link ? (link[1] ?? link[2] ?? null) : null;
    } else if (name === 'br' || (ends && /^(p|div|tr|h\d|li)$/.test(name))) out += '\n';
    at = close + 1;
  }
  return out
    .replace(/&(nbsp|lt|gt|quot|#39|amp);/g, (e) => ENTITIES[e]!)
    .split('\n')
    .map((line) => line.replace(/[ \t\r]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export interface MailRates {
  sent: number;
  bounces: number;
  complaints: number;
}
export type StopReason = 'complaints' | 'bounces';

/** Whether these figures stop an app's announcements. */
export function stopFor({ sent, bounces, complaints }: MailRates): StopReason | null {
  if (!sent) return null;
  if (complaints >= MIN_COMPLAINTS && complaints / sent > MAX_COMPLAINT_RATE) return 'complaints';
  if (bounces >= MIN_BOUNCES && bounces / sent > MAX_BOUNCE_RATE) return 'bounces';
  return null;
}
