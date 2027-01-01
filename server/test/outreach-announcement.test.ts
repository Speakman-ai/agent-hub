/**
 * News of the outreach agent between its approval and the mail relay, with the real relay
 * and a mail service that only remembers. What allowed it can end while it waits there.
 */
import './setup.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerApprovalRequest } from '../approval-requests.js';
import { initAlwaysAsk, sweepWaitingApprovals } from '../always-ask.js';
import { getApprovalRequest } from '../approvals-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { withSendingWithoutAsking } from '../outreach-ask.js';
import { deleteOutreachRows, getDraft, insertDraft, listDrafts } from '../outreach-drafts-store.js';
import { setOutreachPlatform } from '../outreach-platform.js';
import type { OutreachDraftRow } from '../outreach-schema.js';
import {
  approveDraft,
  declineDraft,
  editDraft,
  initOutreachApproval,
  lapseIn,
  moveDrafts,
} from '../outreach-send.js';
import {
  currentRelayConfig,
  ensureMailSender,
  initAnnouncementApproval,
  nextRelayConfig,
  readAnnouncement,
  recordRelayReport,
} from '../preview/production-email.js';
import { getAnnouncement, senderToken } from '../preview/production-email-store.js';
import { takenOverAutonomy } from '../project-autonomy.js';
import type { Project } from '../types.js';
import { autonomy } from './autonomy.js';
import { setUpMailHub, type MailHub } from './production-mail.js';

let shop: Project;
let mail: MailHub;
let undo: Array<() => void> = [];
const projectIn = (_org: string, id: string) => (id === shop.id ? shop : null);
const findProject = (id: string) => projectIn('', id);

const look = () =>
  moveDrafts(shop, {
    ...{ now: Date.now, findProject, saveProjects: () => {}, broadcast: () => {} },
  });
const put = (n = 1): OutreachDraftRow =>
  insertDraft({
    ...{ project_id: 'shop', run_id: 'r', kind: 'announcement', reason: 'It shipped.' },
    ...{ target_json: '{"name":"Signed-up users"}', subject: `News ${n}`, body: 'A search.' },
    ...{ campaign: 'outreach-news-abc123', created_at: Date.now() - 1000 + n },
  });
const unasked = (on: boolean) => {
  shop.autonomy = withSendingWithoutAsking(shop.autonomy!, 'announcement', on);
};
const relayApp = () =>
  mail.relay.appOf(senderToken({ orgId: getActiveOrgId(), projectId: 'shop' })!)!;
/** The relay hears of new announcements and says that they wait, as after an outage. */
const reportWaiting = (ids: string[]) =>
  recordRelayReport(
    {
      ...{ account: null, problem: null, domains: [], apps: [], messages: [] },
      announcements: ids.map((id) => ({
        ...{ id, key: relayApp().key, state: 'waiting' as const, subject: 's', text: 't' },
        ...{ recipients: 1, sent: 0, createdAt: 1 },
      })),
    },
    { projectIn },
  );
/** Queued for a relay that is away. */
async function queued(by: 'setting' | 'person' = 'setting'): Promise<OutreachDraftRow> {
  const row = put();
  if (by === 'setting') {
    unasked(true);
    await look();
  } else expect(approveDraft(shop, row, 'owner-1')).toEqual({ ok: true });
  await look();
  const now = getDraft(row.id)!;
  expect(readAnnouncement(now.announcement_id!)!.state).toBe('submitted');
  return now;
}
const requests = () =>
  getOrgsDb().prepare('SELECT id, status, user_id FROM approval_requests').all() as Array<{
    id: string;
    status: string;
    user_id: string;
  }>;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  shop = { id: 'shop', name: 'Shop', autonomy: autonomy(), agents: [] } as never;
  mail = await setUpMailHub(() => [shop]);
  initAlwaysAsk({ broadcast: () => {}, findProject });
  undo = [
    initAnnouncementApproval(),
    initOutreachApproval({ findProject, changed: () => {} }),
    setOutreachPlatform({ ownHosts: () => [], announcementProblem: () => null }),
  ];
  ensureMailSender(shop);
  await mail.sync();
  mail.relay.subscribe(relayApp(), {
    ...{ email: 'ann@example.org', consentedAt: '2026-01-01T00:00:00Z' },
  });
});
afterEach(() => {
  for (const fn of undo) fn();
  deleteOutreachRows('shop');
  mail.tearDown();
  vi.restoreAllMocks();
});

const CHANGES: Array<[what: string, code: string, change: () => void]> = [
  ['the owner is asked again', 'asked_again', () => unasked(false)],
  ['the project is paused', 'held', () => (shop.autonomy = { ...shop.autonomy!, paused: true })],
  [
    'another person took over',
    'taken_over',
    () => (shop.autonomy = takenOverAutonomy(shop.autonomy!, 'owner-2')),
  ],
  ['the option is off', 'held', () => (shop.autonomy = { ...shop.autonomy!, enabled: false })],
];

describe('news nobody was asked about', () => {
  it('goes out while everything that allowed it still holds', async () => {
    const row = await queued();
    await mail.sync();
    expect(mail.sent.map((m) => m.to)).toEqual(['ann@example.org']);
    await look();
    expect(getDraft(row.id)).toMatchObject({ state: 'sent_by_hub' });
    expect(requests()).toEqual([]);
  });

  it.each(CHANGES)(
    'is held when %s before the relay says that it waits',
    async (_w, code, change) => {
      const row = await queued();
      change();
      reportWaiting([row.announcement_id!]);
      expect(readAnnouncement(row.announcement_id!)!.state).toBe('denied');
      expect(getDraft(row.id)).toMatchObject({ state: 'drafted', announcement_id: null });
      expect(lapseIn(getDraft(row.id)!)!.code).toBe(code);
      await mail.sync();
      await look();
      await look();
      await mail.sync();
      expect(mail.sent).toEqual([]);
      // Asked once, of whoever the project runs as now. Turned off, nobody is asked.
      expect(requests().map((r) => r.user_id)).toEqual(
        shop.autonomy!.enabled ? [shop.autonomy!.ownerUserId] : [],
      );
    },
  );

  it.each(CHANGES)(
    'is held when %s after it was allowed, until the relay is told',
    async (_w, code, change) => {
      const row = await queued();
      reportWaiting([row.announcement_id!]);
      expect(readAnnouncement(row.announcement_id!)!.state).toBe('allowed');
      change();
      const { body } = currentRelayConfig(projectIn)!;
      expect(body).not.toContain('"allowed":true');
      expect(lapseIn(getDraft(row.id)!)!.code).toBe(code);
      await mail.sync();
      expect(mail.sent).toEqual([]);
    },
  );

  it('is taken back without the relay too, and goes out once after a new answer', async () => {
    const row = await queued();
    unasked(false);
    await look();
    await look();
    const { approval_id } = getDraft(row.id)!;
    expect(getApprovalRequest(approval_id!)!.details).toContain('This is asked again. ');
    // Nor does it go by itself once the owner does not want to be asked again.
    unasked(true);
    await look();
    await mail.sync();
    expect(mail.sent).toEqual([]);
    answerApprovalRequest(approval_id!, 'allow_once', 'owner-1');
    await sweepWaitingApprovals();
    await look();
    await mail.sync();
    await look();
    expect(mail.sent).toHaveLength(1);
    expect(getDraft(row.id)).toMatchObject({ state: 'sent_by_hub', lapse_json: null });
  });

  it.each(['edited', 'declined and edited'])(
    'still waits for an answer after it was held in a pause and then %s',
    async (how) => {
      const row = await queued();
      shop.autonomy = { ...shop.autonomy!, paused: true };
      await look();
      expect(lapseIn(getDraft(row.id)!)!.code).toBe('held');
      if (how !== 'edited') expect(declineDraft(shop, getDraft(row.id)!)).toEqual({ ok: true });
      expect(editDraft(shop, getDraft(row.id)!, { text: 'A better search.' })).toEqual({
        ok: true,
      });
      shop.autonomy = { ...shop.autonomy!, paused: false };
      for (let i = 0; i < 3; i++) await look();
      await mail.sync();
      expect(mail.sent).toEqual([]);
      const edited = getDraft(row.id)!;
      expect(edited.state).toBe('drafted');
      answerApprovalRequest(edited.approval_id!, 'allow_once', 'owner-1');
      await sweepWaitingApprovals();
      await look();
      await mail.sync();
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0]!.text).toContain('A better search.');
    },
  );

  it('keeps to a daily limit that was lowered while it waited', async () => {
    unasked(true);
    shop.autonomy!.outreach = { ...shop.autonomy!.outreach, dailyLimits: { announcement: 2 } };
    put(1);
    put(2);
    await look();
    await look();
    await look();
    const ids = listDrafts('shop').map((d) => d.announcement_id!);
    expect(ids.every(Boolean)).toBe(true);
    shop.autonomy!.outreach = { ...shop.autonomy!.outreach, dailyLimits: { announcement: 1 } };
    reportWaiting(ids);
    expect(ids.map((id) => readAnnouncement(id)!.state).sort()).toEqual(['allowed', 'denied']);
    const held = listDrafts('shop').find((d) => d.state === 'drafted')!;
    expect(lapseIn(held)!.code).toBe('daily_limit');
  });

  it('cannot be recalled once the relay was told, and the Hub does not say that it was', async () => {
    const row = await queued();
    reportWaiting([row.announcement_id!]);
    const told = await nextRelayConfig(null, { projectIn, holdMs: 0 });
    expect(told!.body).toContain('"allowed":true');
    unasked(false);
    await look();
    expect(getDraft(row.id)!.state).toBe('approved');
    // It is not told a second time, in case the first answer got lost.
    expect(currentRelayConfig(projectIn)!.body).not.toContain('"allowed":true');
    // It did get lost: the relay still waits long after.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 * 60_000 });
    reportWaiting([row.announcement_id!]);
    await look();
    vi.useRealTimers();
    expect(getAnnouncement(row.announcement_id!)!.state).toBe('denied');
    expect(getDraft(row.id)).toMatchObject({ state: 'drafted' });
  });

  it('stays here when nothing can tell whether it may go', async () => {
    const row = await queued();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getOrgsDb()
      .prepare(`UPDATE production_mail_announcements SET authority = 'gone' WHERE id = ?`)
      .run(row.announcement_id);
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(readAnnouncement(row.announcement_id!)!.state).toBe('waiting');
  });
});

describe('news a person approved', () => {
  it('goes out during a pause', async () => {
    await queued('person');
    shop.autonomy = { ...shop.autonomy!, paused: true };
    await mail.sync();
    expect(mail.sent).toHaveLength(1);
  });

  it('is asked about again when another person took over', async () => {
    const row = await queued('person');
    shop.autonomy = takenOverAutonomy(shop.autonomy!, 'owner-2');
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(lapseIn(getDraft(row.id)!)!.code).toBe('taken_over');
  });
});

describe('news the app asks to send', () => {
  const announce = () =>
    mail.relay.submitAnnouncement(relayApp(), { subject: 'News', text: 'x' }).body!.id as string;
  const waits = (id: string) => {
    mail.relay.applyConfig(JSON.parse(currentRelayConfig(projectIn)!.body));
    recordRelayReport(mail.relay.report(), { projectIn });
    return getAnnouncement(id)!;
  };

  it('is held when the owner wants to be asked again before the relay is told', async () => {
    unasked(true);
    const id = announce();
    expect(waits(id).state).toBe('allowed');
    unasked(false);
    await mail.sync();
    expect(mail.sent).toEqual([]);
    expect(getAnnouncement(id)).toMatchObject({ state: 'waiting', allowedBy: null });
    const [asked] = requests();
    expect(getApprovalRequest(asked!.id)!.details).toContain('It was allowed before and not sent.');
    answerApprovalRequest(asked!.id, 'allow_once', 'owner-1');
    await sweepWaitingApprovals();
    await mail.sync();
    expect(mail.sent).toHaveLength(1);
  });

  it('goes out during a pause as before, and after a person said so whoever owns it', async () => {
    unasked(true);
    const id = announce();
    waits(id);
    shop.autonomy = { ...shop.autonomy!, paused: true };
    await mail.sync();
    expect(mail.sent).toHaveLength(1);

    unasked(false);
    announce();
    await mail.sync();
    const { id: request } = requests().find((r) => r.status === 'pending')!;
    answerApprovalRequest(request, 'allow_once', 'owner-1');
    await sweepWaitingApprovals();
    shop.autonomy = takenOverAutonomy(shop.autonomy!, 'owner-2');
    await mail.sync();
    expect(mail.sent).toHaveLength(2);
  });
});
