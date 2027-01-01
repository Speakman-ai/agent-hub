/**
 * Email of production apps in several states, on projects that exist for other cases.
 * The rows are written directly: a preview is a second Hub, which has no mail relay, so
 * nothing is sent. An announcement that waits can be answered and then stays allowed.
 * Only {@link seedLostDomainMail} runs the relay's own code, with nothing behind it.
 */
import { getActiveOrgId } from '../orgs.js';
import { senderRecords } from '../mail-relay/relay-records.js';
import {
  ensureAddressLabel,
  listDomainRecords,
  listDomains,
  patchDomainRecord,
  setDomainRecords,
} from '../preview/production-domains-store.js';
import { MAIL_RECORDS } from '../preview/production-email.js';
import { DEFAULT_MAIL_LIMITS } from '../preview/production-email-settings.js';
import {
  getSender,
  insertAnnouncement,
  insertSinkMessage,
  listMessages,
  noteRelayAnnouncement,
  saveMessage,
  saveSender,
  saveSenderDomain,
  saveSenderReport,
  setMailState,
} from '../preview/production-email-store.js';
import type { MessageState } from '../mail-relay/mail-wire.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** `domain`: whether the sender records of the project's custom domain are found. */
interface SeedEmail {
  sentToday: number;
  stop?: 'complaints';
  domain?: 'found' | 'missing';
  announcement?: { subject: string; text: string };
  testMail?: boolean;
  /** Mails were accepted from this domain and went out after the app had lost it. */
  lostDomain?: string;
  messages: Array<[to: string, state: MessageState, detail?: string]>;
}

export const EMAIL_SEEDS: Record<string, SeedEmail> = {
  'self-running-paused': {
    ...{ sentToday: 12, domain: 'found', testMail: true },
    lostDomain: 'old-shop.example.org',
    announcement: {
      subject: 'Shared lists are here',
      text: 'You can now share a list with someone else.\n\nOpen a list and press Share.',
    },
    messages: [
      ['ann@example.org', 'delivered'],
      ['bob@example.org', 'sent'],
      ['gone@example.org', 'bounced', 'NoEmail'],
    ],
  },
  'self-running-active': {
    ...{ sentToday: DEFAULT_MAIL_LIMITS.transactionalPerDay, domain: 'missing' },
    messages: [['late@example.org', 'refused', 'daily_limit']],
  },
  'self-running-settings': {
    ...{ sentToday: 3, stop: 'complaints' },
    messages: [
      ['cat@example.org', 'complained', 'abuse'],
      ['dan@example.org', 'complained', 'abuse'],
      ['eve@example.org', 'delivered'],
    ],
  },
  // For an announcement of its outreach agent (`outreach-drafts.ts`).
  'self-running-outreach-send': { sentToday: 2, messages: [['ann@example.org', 'delivered']] },
  'self-running-outreach-queued-ask': { sentToday: 0, messages: [] },
  'self-running-outreach-queued-pause': { sentToday: 0, messages: [] },
  'self-running-outreach-queued-takeover': { sentToday: 0, messages: [] },
};

export function seedProductionEmail(projectId: string, name: string, now = Date.now()): void {
  setMailState(
    'public',
    JSON.stringify({ appsBase: 'example-apps.com', limits: DEFAULT_MAIL_LIMITS }),
  );
  setMailState(
    'account',
    JSON.stringify({ productionAccess: true, sending: true, baseVerified: true }),
  );
  const seed = EMAIL_SEEDS[projectId];
  const key = { orgId: getActiveOrgId(), projectId };
  if (!seed || getSender(key)) return;
  ensureAddressLabel(key, now);
  saveSender(key, name, `fixture-token-of-${projectId}`, now - 20 * DAY);
  saveSenderReport(key, {
    ...{ key: projectId, subscribers: 31, limitHitDay: null },
    today: {
      day: new Date(now).toISOString().slice(0, 10),
      transactional: seed.sentToday,
      announcement: 0,
    },
    stop: seed.stop ? { reason: seed.stop, at: now - DAY, rate: 0.02 } : null,
  });
  seed.messages.forEach(([recipient, state, detail], n) => {
    const at = now - (n + 1) * 7 * MINUTE;
    saveMessage(key, {
      ...{ id: `fixture-${projectId}-${n}`, key: projectId, kind: 'transactional' },
      ...{ recipient, state, detail: detail ?? null, createdAt: at, updatedAt: at },
    });
  });
  if (seed.announcement) {
    const id = `fixture-${projectId}-news`;
    insertAnnouncement({
      ...{ ...key, ...seed.announcement, id, recipients: 31, askedBy: 'the app' },
      ...{ state: 'waiting', relayOpen: true, createdAt: now - 30 * MINUTE },
    });
    noteRelayAnnouncement(id, { recipients: 31, sent: 0, open: true });
  }
  const domain = seed.domain && listDomains(key)[0];
  if (domain) {
    const ok = seed.domain === 'found';
    setDomainRecords(
      domain.id,
      MAIL_RECORDS,
      senderRecords(domain.hostname, 'us-east-2', {
        tokens: ['fixture1', 'fixture2', 'fixture3'],
        zone: 'dkim.amazonses.com',
      }),
    );
    for (const r of listDomainRecords(domain.id)) {
      patchDomainRecord(domain.id, r, {
        ok,
        detail: ok ? null : `There is no ${r.type} record for ${r.name} yet.`,
      });
    }
    saveSenderDomain(key, { hostname: domain.hostname, verified: ok, problem: null });
  }
  if (seed.testMail) {
    insertSinkMessage(
      key,
      {
        ...{ id: `fixture-${projectId}-test`, environment: 'pr-12', kind: 'transactional' },
        ...{ recipient: 'qa@example.org', subject: 'Your sign-in link' },
        text: 'Sign in (https://pr-12.example.com/login?token=preview)',
      },
      now - 5 * MINUTE,
      10,
    );
  }
}

/**
 * Two mails that a relay accepted while a custom domain was ready and sent once it was
 * gone. The relay is real, so what the page says about them is its own text. Its database
 * is in memory and its mail service takes everything and sends nothing.
 */
export async function seedLostDomainMail(projectId: string, name: string): Promise<void> {
  const hostname = EMAIL_SEEDS[projectId]?.lostDomain;
  const key = { orgId: getActiveOrgId(), projectId };
  const idOf = (n: number) => `fixture-${projectId}-lost-domain-${n}`;
  if (!hostname || !getSender(key) || listMessages(key, 100).some((m) => m.id === idOf(0))) return;
  // Loaded here, so a Hub that is no preview does not load the relay and its database.
  const { openRelayDb } = await import('../mail-relay/relay-db.js');
  const { createMailRelay, hashToken } = await import('../mail-relay/relay.js');
  const db = openRelayDb(':memory:');
  try {
    let at = Date.now() - 40 * MINUTE;
    const token = 'fixture';
    const relay = createMailRelay({
      ...{ db, transport: { send: async () => {} }, now: () => at, log: () => {} },
    });
    const configure = (domain: { hostname: string; missing: string[] } | null) =>
      relay.applyConfig({
        ...{ appsBase: 'example-apps.com', limits: DEFAULT_MAIL_LIMITS },
        apps: [
          {
            ...{ key: projectId, tokenHash: hashToken(token), name, label: projectId, domain },
            ...{ countFrom: 0, decisions: [], submitted: [] },
          },
        ],
      });
    configure({ hostname, missing: [] });
    relay.setDomainReport({ key: projectId, hostname, records: [], verified: true, problem: null });
    const ids = ['hana@example.org', 'ivan@example.org'].map((to) => {
      const { status, body } = relay.submitMessage(relay.appOf(token)!, {
        ...{ to, from: `hello@${hostname}`, subject: 'Sign in', text: `Your link for ${to}` },
      });
      if (status !== 202) throw new Error(`the relay refused fixture mail: ${body?.code}`);
      return body!.id as string;
    });
    configure(null);
    // One mail a second until the mail service says how many it takes.
    for (const _ of ids) {
      at += 1000;
      await relay.drain();
    }
    relay.recordEvent({
      ...{ messageId: ids[1]!, outcome: 'delivered', suppress: false, detail: null },
    });
    for (const m of relay.report().messages) {
      saveMessage(key, { ...m, id: idOf(ids.indexOf(m.id)) });
    }
  } finally {
    db.close();
  }
}
