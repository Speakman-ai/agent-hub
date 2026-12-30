/**
 * The mail service, Amazon SES: sending, custom domains, the state of the account, and
 * what became of each mail. Credentials are the relay machine's own role, so none is
 * stored anywhere.
 *
 * Bounces and complaints come through a queue in the same account that only the mail
 * service's topic can write to (`ops/terraform/modules/production-mail`). Nothing on
 * the internet can send one, and what comes while the relay is down waits.
 */
import {
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetAccountCommand,
  GetEmailIdentityCommand,
  PutEmailIdentityMailFromAttributesCommand,
  SESv2Client,
  SendEmailCommand,
  type GetEmailIdentityCommandOutput,
} from '@aws-sdk/client-sesv2';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { senderRecords } from './relay-records.js';
import {
  MailRejectedError,
  type MailEvent,
  type MailRelay,
  type MailTransport,
  type ServiceStatus,
} from './relay.js';

export interface MailServiceOptions {
  region: string;
  configurationSet: string;
  queueUrl: string;
  ses?: Pick<SESv2Client, 'send'>;
  sqs?: Pick<SQSClient, 'send'>;
}

/** Marks the domains the relay made. It never touches or uses another one of the account. */
const OWN_TAG = 'agent-hub-app-mail';

/** Answers that stay the same however often the mail is sent. */
const FINAL = new Set(['MessageRejected', 'BadRequestException', 'NotFoundException']);

const nameOf = (err: unknown): string => (err instanceof Error ? err.name : '');

export function sesTransport(opts: MailServiceOptions): MailTransport {
  const ses = opts.ses ?? new SESv2Client({ region: opts.region });
  return {
    async send(mail) {
      const part = (Data: string) => ({ Data, Charset: 'UTF-8' });
      try {
        await ses.send(
          new SendEmailCommand({
            FromEmailAddress: mail.from,
            Destination: { ToAddresses: [mail.to] },
            ConfigurationSetName: opts.configurationSet,
            EmailTags: [{ Name: 'message', Value: mail.id }],
            Content: {
              Simple: {
                Subject: part(mail.subject),
                Body: {
                  ...(mail.text ? { Text: part(mail.text) } : {}),
                  ...(mail.html ? { Html: part(mail.html) } : {}),
                },
                Headers: mail.headers.map((h) => ({ Name: h.name, Value: h.value })),
              },
            },
          }),
        );
      } catch (err) {
        const text = `${nameOf(err)}: ${err instanceof Error ? err.message : String(err)}`;
        if (FINAL.has(nameOf(err))) throw new MailRejectedError(text);
        throw new Error(text);
      }
    },
  };
}

/** What a published event means for the mail, or null when it says nothing new. */
export function readMailEvent(body: string): MailEvent | null {
  let event: any;
  try {
    event = JSON.parse(body);
  } catch {
    return null;
  }
  const messageId = event?.mail?.tags?.message?.[0];
  if (typeof messageId !== 'string') return null;
  const made = (
    outcome: MailEvent['outcome'],
    suppress: boolean,
    detail: string | null,
  ): MailEvent => ({ messageId, outcome, suppress, detail });
  switch (event.eventType) {
    case 'Delivery':
      return made('delivered', false, null);
    case 'Reject':
      return made('failed', false, String(event.reject?.reason ?? 'The mail service refused it.'));
    case 'Bounce': {
      const { bounceType, bounceSubType, bouncedRecipients } = event.bounce ?? {};
      const why = [bounceSubType, bouncedRecipients?.[0]?.diagnosticCode]
        .filter(Boolean)
        .join(': ');
      if (bounceType !== 'Permanent') return made('undelivered', false, why);
      // Not sent at all, because of an earlier bounce or complaint. Counts in no rate.
      const known = /Suppress/.test(String(bounceSubType));
      return made(known ? 'undelivered' : 'bounced', true, why);
    }
    case 'Complaint': {
      const known = event.complaint?.complaintSubType === 'OnAccountSuppressionList';
      const why = event.complaint?.complaintFeedbackType ?? 'Marked as spam.';
      return made(known ? 'undelivered' : 'complained', true, String(why));
    }
    default:
      return null;
  }
}

/** One long request for events. */
export async function takeEvents(opts: MailServiceOptions, relay: MailRelay): Promise<void> {
  const sqs = opts.sqs ?? new SQSClient({ region: opts.region });
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: opts.queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 20,
    }),
  );
  for (const m of Messages) {
    const event = readMailEvent(m.Body ?? '');
    if (event) relay.recordEvent(event);
    // Only after it was stored: one that is not deleted comes again.
    await sqs.send(
      new DeleteMessageCommand({ QueueUrl: opts.queueUrl, ReceiptHandle: m.ReceiptHandle }),
    );
  }
}

const isVerified = (i: GetEmailIdentityCommandOutput): boolean =>
  i.VerifiedForSendingStatus === true && i.DkimAttributes?.Status === 'SUCCESS';

/** Ask for the state of the account and of each custom domain, and set up new ones. */
export async function lookAfterService(
  opts: MailServiceOptions,
  relay: MailRelay,
): Promise<ServiceStatus> {
  const ses = opts.ses ?? new SESv2Client({ region: opts.region });
  const identity = async (name: string): Promise<GetEmailIdentityCommandOutput | null> => {
    try {
      return await ses.send(new GetEmailIdentityCommand({ EmailIdentity: name }));
    } catch (err) {
      if (nameOf(err) === 'NotFoundException') return null;
      throw err;
    }
  };

  const askedAt = Date.now();
  const account = await ses.send(new GetAccountCommand({}));
  const base = relay.appsBase();
  const baseIdentity = base ? await identity(base) : null;
  const status: ServiceStatus = {
    productionAccess: account.ProductionAccessEnabled === true,
    // A pause by the mail service shows in the second one only.
    sending: account.SendingEnabled !== false && account.EnforcementStatus !== 'SHUTDOWN',
    baseVerified: !!baseIdentity && isVerified(baseIdentity),
    perSecond: account.SendQuota?.MaxSendRate ?? 1,
    perDay: account.SendQuota?.Max24HourSend ?? 200,
    sentLastDay: account.SendQuota?.SentLast24Hours ?? 0,
  };
  relay.setService(status, askedAt);

  const wanted = relay.wantedDomains();
  for (const { key, hostname } of wanted) {
    let found = await identity(hostname);
    if (!found) {
      await ses.send(
        new CreateEmailIdentityCommand({
          EmailIdentity: hostname,
          Tags: [{ Key: OWN_TAG, Value: 'true' }],
        }),
      );
      found = await identity(hostname);
    }
    if (!found) continue;
    if (!found.Tags?.some((t) => t.Key === OWN_TAG)) {
      relay.setDomainReport({
        ...{ key, hostname, records: [], verified: false },
        problem: 'the mail service account uses this domain for something else already',
      });
      continue;
    }
    if (found.MailFromAttributes?.MailFromDomain !== `bounces.${hostname}`) {
      await ses.send(
        new PutEmailIdentityMailFromAttributesCommand({
          EmailIdentity: hostname,
          MailFromDomain: `bounces.${hostname}`,
          // The signature alone still passes DMARC, so a lost record stops no sign-in mail.
          BehaviorOnMxFailure: 'USE_DEFAULT_VALUE',
        }),
      );
    }
    const { Tokens = [], SigningHostedZone } = found.DkimAttributes ?? {};
    relay.setDomainReport({
      ...{ key, hostname, verified: isVerified(found), problem: null },
      records: Tokens.length
        ? senderRecords(hostname, opts.region, {
            tokens: Tokens,
            zone: SigningHostedZone ?? 'dkim.amazonses.com',
          })
        : [],
    });
  }
  for (const hostname of relay.knownDomains()) {
    if (wanted.some((w) => w.hostname === hostname)) continue;
    const found = await identity(hostname);
    if (found?.Tags?.some((t) => t.Key === OWN_TAG)) {
      await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: hostname }));
    }
    relay.forgetDomain(hostname);
  }
  return status;
}
