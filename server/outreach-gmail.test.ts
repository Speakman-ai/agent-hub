import { afterEach, describe, expect, it, vi } from 'vitest';
const connection = vi.hoisted(() => ({
  status: {} as Record<string, unknown>,
  token: 't' as string | null,
}));
vi.mock('./google-connections-store.js', () => ({
  getGoogleConnectionStatus: () => connection.status,
  getActiveAccessToken: async () => connection.token,
}));
import { GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE } from './google-scopes.js';
import { mailboxOf, rawMessage, repliersIn, sendFromGmail } from './outreach-gmail.js';

const config = { googleOAuth: null };
const message = {
  ...{ userId: 'u', accountId: 'a', to: 'ada@market.org' },
  ...{ subject: 'Märkte und Stände: eine lange Zeile für alle', text: 'Hällo\n\nAda' },
};
const answers = (status: number, body: unknown = {}) => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock as unknown as ReturnType<typeof vi.fn>;
};
afterEach(() => {
  vi.unstubAllGlobals();
  connection.token = 't';
});

describe('the mailbox', () => {
  it('needs a connection with permission to send', () => {
    connection.status = { connected: false, email: null, grantedScopes: [] };
    expect(mailboxOf('u').problem).toContain('No Gmail is connected');
    connection.status = {
      connected: true,
      email: 'me@x.org',
      accountId: 'a',
      grantedScopes: [GMAIL_READONLY_SCOPE],
    };
    expect(mailboxOf('u')).toMatchObject({ email: null });
    connection.status = {
      connected: true,
      email: 'me@x.org',
      accountId: 'a',
      grantedScopes: [GMAIL_SEND_SCOPE],
    };
    expect(mailboxOf('u')).toEqual({
      email: 'me@x.org',
      accountId: 'a',
      problem: null,
      seesReplies: false,
    });
    expect(mailboxOf(null).email).toBeNull();
  });
});

describe('sending', () => {
  it('sends one message to one person, without copies', async () => {
    const fetchMock = answers(200, { id: 'm1', threadId: 't1' });
    expect(await sendFromGmail(config, message)).toEqual({
      sent: true,
      messageId: 'm1',
      threadId: 't1',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const { raw } = JSON.parse(fetchMock.mock.calls[0]![1].body);
    const [head, body] = Buffer.from(raw, 'base64url').toString().split('\r\n\r\n');
    expect(head!.match(/^To: .*$/gm)).toEqual(['To: ada@market.org']);
    expect(head).not.toMatch(/^(?:cc|bcc|reply-to|in-reply-to):/im);
    const subject = head!.match(/=\?UTF-8\?B\?([^?]+)\?=/g)!;
    expect(subject.map((w) => Buffer.from(w.slice(10, -2), 'base64').toString()).join('')).toBe(
      message.subject,
    );
    expect(Buffer.from(body!, 'base64').toString()).toBe('Hällo\r\n\r\nAda');
  });

  it('cannot be made to send to more people', () => {
    for (const to of ['a@b.org,c@d.org', 'a@b.org\r\nBcc: c@d.org']) {
      expect(() => rawMessage({ ...message, to })).toThrow();
    }
    expect(() => rawMessage({ ...message, subject: 'a\r\nBcc: c@d.org' })).toThrow();
  });

  it('knows what surely did not leave from what may have', async () => {
    answers(403, { error: { message: 'Rate Limit Exceeded' } });
    expect(await sendFromGmail(config, message)).toMatchObject({
      sent: false,
      sure: true,
      again: true,
    });
    answers(400, { error: { message: 'Invalid To header' } });
    expect(await sendFromGmail(config, message)).toMatchObject({ sure: true, again: false });
    answers(503);
    expect(await sendFromGmail(config, message)).toMatchObject({ sent: false, sure: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('socket hang up')));
    expect(await sendFromGmail(config, message)).toMatchObject({ sent: false, sure: false });
    connection.token = null;
    expect(await sendFromGmail(config, message)).toMatchObject({ sent: false, sure: true });
  });
});

it('reads only sender lines of one thread', async () => {
  const from = (value: string, labelIds: string[] = []) => ({
    labelIds,
    payload: { headers: [{ name: 'From', value }] },
  });
  const fetchMock = answers(200, {
    messages: [from('Me <me@x.org>', ['SENT']), from('Ada <Ada@market.org>'), from('me@x.org')],
  });
  const args = { userId: 'u', accountId: 'a', email: 'me@x.org', threadId: 't/1' };
  expect(await repliersIn(config, args)).toEqual(['Ada@market.org']);
  expect(fetchMock.mock.calls).toHaveLength(1);
  expect(fetchMock.mock.calls[0]![0]).toBe(
    'https://gmail.googleapis.com/gmail/v1/users/me/threads/t%2F1?format=metadata&metadataHeaders=From',
  );
});
