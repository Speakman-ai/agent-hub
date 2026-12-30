/** One answer with everything the Email settings can show, for both clients' tests. */
import type { ProductionEmailResponse } from './productionEmail.js';

export function productionEmailExample(): ProductionEmailResponse {
  return {
    ...{ state: 'stopped', detail: 'Too many people marked the mail as spam.' },
    address: 'shop@example-apps.com',
    today: { sent: 12, limit: 500, announcements: 40, announcementLimit: 2000 },
    rates: {
      ...{ sent: 400, bounces: 4, complaints: 2 },
      ...{ maxBounceRate: 0.05, maxComplaintRate: 0.001 },
    },
    subscribers: 31,
    stop: { reason: 'complaints', at: 1 },
    domain: {
      ...{ hostname: 'shop.example.org', ready: false },
      detail: 'Missing: TXT record _dmarc.shop.example.org.',
      records: [
        {
          ...{ type: 'TXT', name: '_dmarc.shop.example.org', value: 'v=DMARC1; p=none;' },
          ...{ purpose: 'Email: policy (DMARC)', ok: false, detail: 'There is none yet.' },
        },
      ],
    },
    announcements: [
      {
        ...{ id: 'a1', subject: 'New page', text: 'Come and see.', recipients: 31, sent: 0 },
        ...{ askedBy: 'the app', state: 'waiting', detail: null, createdAt: 2 },
      },
      {
        ...{ id: 'a2', subject: 'Old news', text: '', recipients: 20, sent: 19 },
        ...{ askedBy: 'Outreach', state: 'sent', detail: null, createdAt: 1 },
      },
    ],
    messages: [
      {
        ...{ id: 'm1', kind: 'transactional', recipient: 'a***@example.org' },
        ...{ state: 'bounced', detail: 'NoEmail', createdAt: 1 },
      },
    ],
    testMail: [
      {
        ...{ id: 't1', environment: 'pr-12', kind: 'transactional', recipient: 'qa@example.org' },
        ...{ subject: 'Sign in', text: 'https://pr-12.example/login?t=1', createdAt: 1 },
      },
    ],
    canManage: true,
  };
}

/** What each client has to show of it, by test id. */
export const PRODUCTION_EMAIL_EXAMPLE_TEXTS: ReadonlyArray<[id: string, texts: string[]]> = [
  ['email-state', ['Announcements stopped']],
  ['email-detail', ['Too many people marked the mail as spam.']],
  ['email-fact-sender', ['Built-in address', 'shop@example-apps.com']],
  ['email-fact-today', ['12 of 500']],
  ['email-fact-announcements-today', ['40 of 2000']],
  ['email-fact-bounces', ['4 of 400 (1%), announcements stop above 5%']],
  ['email-fact-complaints', ['2 of 400 (0.5%), announcements stop above 0.1%']],
  ['email-fact-subscribers', ['31']],
  ['email-domain', ['shop.example.org', 'Missing: TXT record', 'v=DMARC1; p=none;', 'Not found']],
  ['announcement-a1', ['New page', 'Come and see.', 'For 31 people', 'Waiting for a person']],
  ['announcement-a2', ['Old news', 'Sent to 19 of 20 people', 'Outreach']],
  ['email-message-m1', ['a***@example.org', 'Bounced', 'NoEmail', 'Personal']],
  ['test-mail-t1', ['pr-12', 'qa@example.org', 'Sign in', 'https://pr-12.example/login?t=1']],
];
