/** What the Outreach page shows, for the tests of the web page and the mobile screen. */
import {
  OUTREACH_KIND_LABELS,
  OUTREACH_KIND_NOTES,
  OUTREACH_SENDABLE,
  OUTREACH_STATE_LABELS,
  type OutreachAttention,
  type OutreachCounts,
  type OutreachDraftWire,
  type OutreachWire,
} from '../utils/outreach.js';

export const GMAIL = 'me@gmail.example';

const ATTENTION: Record<string, OutreachAttention> = { drafted: 'answer', unconfirmed: 'check' };

export const outreachDraft = (over: Partial<OutreachDraftWire> = {}): OutreachDraftWire => ({
  ...{ id: 'm1', kind: 'message', state: 'drafted', revision: 1 },
  stateLabel: OUTREACH_STATE_LABELS[over.state ?? 'drafted'],
  target: {
    ...{ name: 'Nora Field', address: 'nora@news.example' },
    sourceUrl: 'https://news.example/contact',
  },
  ...{ reason: 'She edits a tools page.', rules: null, subject: 'A tip' },
  text: 'Hello Nora.',
  fullText: 'Hello Nora.\n\n-- \nShop Ltd\n1 Main Street\nJust reply if you do not want to hear.',
  ...{ form: null, campaign: 'outreach-message-abc123' },
  onApproval: {
    ...{ action: 'send', code: null },
    text: `Agent Hub sends it from ${GMAIL} to Nora Field, once.`,
  },
  ...{
    fingerprint: 'as-read',
    lapse: null,
    detail: null,
    sendsFrom: GMAIL,
    recipients: null,
    approvalId: null,
    canDecide: true,
  },
  attention: ATTENTION[over.state ?? 'drafted'] ?? null,
  ...over,
  result: {
    ...{ sentAt: null, messageId: null, announcementId: null, text: null, repliedAt: null },
    ...{ url: null, visits: null, signUps: null },
    ...over.result,
  },
  ...{ withoutAsking: false, createdAt: '2026-12-30T10:00:00.000Z' },
  decidedAt: over.decidedAt ?? null,
});

export const MESSAGE = outreachDraft();
export const POST = outreachDraft({
  ...{ id: 'c1', kind: 'community_post', subject: '', sendsFrom: null },
  target: { name: 'Market Forum', url: 'https://forum.example/tools' },
  ...{ reason: 'They ask about it.', text: 'We made a list.', fullText: 'We made a list.' },
  rules: {
    quotes: ['Show your own tools in the Friday thread only.'],
    ...{ url: 'https://forum.example/rules', found: true },
  },
  onApproval: {
    ...{ action: 'copy', code: 'outreach_person_sends' },
    text: 'Agent Hub cannot send a community post. Post it yourself and mark it as sent.',
  },
});
export const ENTRY = outreachDraft({
  ...{ id: 'd1', kind: 'directory', subject: '', text: '', fullText: '' },
  target: { name: 'Tool List', url: 'https://tools.example/submit' },
  reason: 'It lists shop tools.',
  form: {
    fields: [
      { selector: '#name', label: 'Name', value: 'Orders' },
      { selector: '#mail', label: 'Contact', value: '{{contact_email}}' },
    ],
    submit: '#send',
  },
  onApproval: {
    ...{ action: 'send', code: null },
    text: 'Agent Hub fills in the form at https://tools.example/submit.',
  },
});
export const NEWS = outreachDraft({
  ...{ id: 'a1', kind: 'announcement', subject: 'Sharing is here', sendsFrom: null },
  target: { name: 'Signed-up users' },
  ...{ reason: 'Most asked for it.', text: 'Share a list.', fullText: 'Share a list.' },
  recipients: 31,
  onApproval: {
    ...{ action: 'send', code: null },
    text: 'Agent Hub mails it to everybody who agreed to news from the app.',
  },
});

const counted = (drafts: OutreachDraftWire[]): OutreachCounts => {
  const of = (a: OutreachAttention) => drafts.filter((d) => d.attention === a).length;
  return {
    drafted: drafts.filter((d) => d.state === 'drafted').length,
    ...{ toAnswer: of('answer'), toCheck: of('check') },
    needsAttention: of('answer') + of('check'),
  };
};

export const outreach = (
  drafts: OutreachDraftWire[] = [NEWS, ENTRY, MESSAGE, POST],
  over: Partial<OutreachWire> = {},
): OutreachWire => ({
  projectId: 'p1',
  settings: {
    ...{ everyDays: 7, senderName: 'Shop Ltd', senderAddress: '1 Main Street' },
    kinds: OUTREACH_SENDABLE.map((kind) => ({
      ...{ kind, label: OUTREACH_KIND_LABELS[kind], note: OUTREACH_KIND_NOTES[kind] },
      ...{ sendWithoutAsking: false, dailyLimit: 3, sentToday: 0, lapsed: null },
    })),
  },
  ...{ canChange: true, canSendWithoutAsking: true },
  gmail: { email: GMAIL, problem: null, seesReplies: true },
  ...{ hold: null, nextRunAt: null, runs: [] },
  counts: counted(drafts),
  drafts,
  ...over,
});

/** A state a later server may send. */
export const UNKNOWN_STATE = outreachDraft({
  id: 'u1',
  state: 'sent_maybe' as never,
  stateLabel: 'Could not confirm, check it yourself',
});
