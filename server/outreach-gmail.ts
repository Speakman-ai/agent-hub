/**
 * The mailbox of the person automatic work runs as, for outreach messages and nothing else.
 * It sends one message to one address, and reads who wrote in the threads that came of it:
 * sender lines only, never a text, and never any other thread.
 *
 * Gmail allows 500 messages a day from a personal account and 2000 from a Workspace one,
 * shared with the person's own mail (read 2027-01-01), which is why the Hub's own limit is
 * far below (`OUTREACH_DAILY_LIMITS`).
 */
import { getActiveAccessToken, getGoogleConnectionStatus } from './google-connections-store.js';
import { hasGmailReadScope, hasGmailSendScope } from './google-scopes.js';
import type { AppConfig } from './types.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TIMEOUT_MS = 30_000;

export interface OutreachMailbox {
  /** The account messages go out from, or null when none can be used. */
  email: string | null;
  accountId: string | null;
  /** Why not, for the person. */
  problem: string | null;
  seesReplies: boolean;
}

const none = (problem: string): OutreachMailbox => ({
  ...{ email: null, accountId: null, problem, seesReplies: false },
});

export function mailboxOf(userId: string | null): OutreachMailbox {
  if (!userId) return none('Nobody is signed in whose Gmail could be used.');
  const status = getGoogleConnectionStatus(userId);
  if (!status.connected || !status.email) {
    return none(
      'No Gmail is connected for the person this project runs as. They can connect it in their account settings, under Google.',
    );
  }
  if (!hasGmailSendScope(status.grantedScopes)) {
    return none(
      `${status.email} is connected, but without permission to send mail. Its owner can grant that in their account settings, under Google.`,
    );
  }
  return {
    ...{ email: status.email, accountId: status.accountId, problem: null },
    seesReplies: hasGmailReadScope(status.grantedScopes),
  };
}

export type SendOutcome =
  | { sent: true; messageId: string; threadId: string | null }
  /** `sure`: nothing left. Otherwise nobody knows, and it must not be tried again. */
  | { sent: false; sure: boolean; again: boolean; error: string };

export interface OutgoingMessage {
  userId: string;
  accountId: string;
  to: string;
  subject: string;
  text: string;
  /** Asked right before it leaves: why it may not any more, or null. */
  stop?: () => string | null;
}

const encoded = (value: string): string =>
  /^[\x20-\x7e]*$/.test(value)
    ? value
    : // An encoded word may not be longer than 75 characters.
      (value.match(/.{1,15}/gsu) ?? [])
        .map((part) => `=?UTF-8?B?${Buffer.from(part, 'utf8').toString('base64')}?=`)
        .join('\r\n ');

/** One recipient, no copies. Throws when a header could be broken open. */
export function rawMessage({
  to,
  subject,
  text,
}: Pick<OutgoingMessage, 'to' | 'subject' | 'text'>) {
  // eslint-disable-next-line no-control-regex
  if (/[\s,;<>"]/.test(to) || /[\x00-\x1f\x7f]/.test(subject)) {
    throw new Error('a header of the message is not one line');
  }
  const body = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64');
  return Buffer.from(
    [
      `To: ${to}`,
      `Subject: ${encoded(subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      ...(body.match(/.{1,76}/g) ?? []),
      '',
    ].join('\r\n'),
  ).toString('base64url');
}

export async function sendFromGmail(
  config: Pick<AppConfig, 'googleOAuth'>,
  message: OutgoingMessage,
): Promise<SendOutcome> {
  const notSent = (error: string, again = false): SendOutcome => ({
    ...{ sent: false, sure: true, again, error },
  });
  let raw: string;
  let token: string | null;
  try {
    raw = rawMessage(message);
    token = await getActiveAccessToken(message.userId, config.googleOAuth ?? null, {
      account: { accountId: message.accountId },
    });
  } catch (err) {
    return notSent(err instanceof Error ? err.message : String(err));
  }
  if (!token) return notSent('Google did not accept the sign-in of the account.', true);
  const stopped = message.stop?.();
  if (stopped) return notSent(stopped);
  try {
    const res = await fetch(`${API}/messages/send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 400 && res.status < 500) {
      const answer = (await res.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      const why = answer?.error?.message?.split('\n')[0]?.slice(0, 200);
      const limited = res.status === 429 || /rate.?limit|quota/i.test(why ?? '');
      return notSent(`Gmail refused it (${res.status})${why ? `: ${why}` : ''}`, limited);
    }
    const answer = res.ok ? ((await res.json()) as { id?: string; threadId?: string }) : null;
    if (!answer?.id) throw new Error(`Gmail answered ${res.status}`);
    return { sent: true, messageId: answer.id, threadId: answer.threadId ?? null };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { sent: false, sure: false, again: false, error };
  }
}

/** Who wrote in one of the project's own threads besides the account itself. */
export async function repliersIn(
  config: Pick<AppConfig, 'googleOAuth'>,
  args: { userId: string; accountId: string; email: string; threadId: string },
): Promise<string[]> {
  const token = await getActiveAccessToken(args.userId, config.googleOAuth ?? null, {
    account: { accountId: args.accountId },
  });
  if (!token) throw new Error('Google did not accept the sign-in of the account');
  const query = 'format=metadata&metadataHeaders=From';
  const res = await fetch(`${API}/threads/${encodeURIComponent(args.threadId)}?${query}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // Its owner deleted the thread.
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Gmail answered ${res.status}`);
  const thread = (await res.json()) as {
    messages?: Array<{
      labelIds?: string[];
      payload?: { headers?: Array<{ name?: string; value?: string }> };
    }>;
  };
  return (thread.messages ?? []).flatMap((m) => {
    if (m.labelIds?.includes('SENT')) return [];
    const from = m.payload?.headers?.find((h) => h.name?.toLowerCase() === 'from')?.value ?? '';
    const address = /<([^<>\s]+@[^<>\s]+)>/.exec(from)?.[1] ?? /[^\s<>]+@[^\s<>]+/.exec(from)?.[0];
    return address && address.toLowerCase() !== args.email.toLowerCase() ? [address] : [];
  });
}
