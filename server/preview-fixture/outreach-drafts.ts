/**
 * Projects with drafts of an outreach agent, or about to get some. All but one belong to
 * the Owner, who has a stand-in Gmail account that takes mail and delivers nothing:
 *
 *   - `approve-supervised` and `approve`: one message each that waits, one project per level;
 *   - `run`: no drafts and a running epic with one open ticket. Once that is done the
 *     stand-in agent (`fake-outreach.mjs`) writes one draft of each kind and proposes a page;
 *   - `limit`: three messages to three people;
 *   - `people`: a message that was sent, one more to the same person, and one to somebody
 *     who asked not to be contacted;
 *   - `switches`: no drafts. The Admin can open it;
 *   - `no-gmail`: belongs to the Admin, who has no Gmail connected, with one message;
 *   - `sources`: a community post for a site that brought visits, and a running epic with
 *     one open ticket;
 *   - `send`: an announcement and a directory entry. Sending the first is a stand-in: it
 *     shows up as sent in the Email settings of the project. Entries are filled in by the
 *     Hub's own browser, in forms on this machine (`outreach-forms.ts`);
 *   - `queued`: news that goes out without asking and is queued for the mail relay, which is
 *     away until the owner changes what allowed it (`outreach-relay.ts`);
 *   - `account`: a message approved for another Gmail account, waiting for its next try;
 *   - `rejects`, `phone`, `preview`: an entry for a directory that refuses it, that asks for a
 *     phone number the draft calls "Contact", and whose button only shows a preview;
 *   - `approve-all`: two messages, and a running epic with one open ticket after which the
 *     stand-in agent writes more drafts;
 *   - `reported`: three drafts that wait, one that was sent and one that was declined, and a
 *     report made while they waited ({@link seedOutreachReport});
 *   - `small`: a message, a directory entry and a community post that wait;
 *   - `mixed`: a message that waits, and a directory entry nobody knows has arrived;
 *   - `states`: one draft in each state, and a message that is refused.
 */
import { randomUUID } from 'node:crypto';
import { orgIdOfHandle } from '../org-databases.js';
import { currentDbHandle } from '../db.js';
import { withSendingWithoutAsking } from '../outreach-ask.js';
import { ensureOutreachAgent } from '../outreach-agent.js';
import {
  claimContact,
  insertDraft,
  listDrafts,
  newCampaign,
  optOut,
  outreachSince,
} from '../outreach-drafts-store.js';
import { outreachPlatform, setOutreachPlatform } from '../outreach-platform.js';
import { submitToStandIn } from './outreach-forms.js';
import { queuedNewsId, startQueuedNewsRelay } from './outreach-relay.js';
import { withCampaign } from '../outreach-rules.js';
import { BY_SETTING, OUTREACH_WAITING_TYPE } from '../outreach-send.js';
import type { OutreachDraftRow } from '../outreach-schema.js';
import {
  insertAnnouncement,
  moveAnnouncement,
  noteRelayAnnouncement,
} from '../preview/production-email-store.js';
import { listReports, saveReportSettings } from '../operations-report-store.js';
import { getProjectDataDir, saveProjects } from '../project-model.js';
import type { BroadcastFn, Project } from '../types.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  lastReportBoundary,
} from '../../shared/utils/operationsReport.js';
import { reporterOf } from './operations-reports.js';
import type { OutreachKind, OutreachTarget } from '../../shared/utils/outreach.js';

export type SeedOutreachDrafts =
  | 'approve'
  | 'run'
  | 'limit'
  | 'people'
  | 'switches'
  | 'no-gmail'
  | 'sources'
  | 'send'
  | 'queued'
  | 'account'
  | 'rejects'
  | 'phone'
  | 'preview'
  | 'approve-all'
  | 'reported'
  | 'small'
  | 'mixed'
  | 'states';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const OUTREACH_STAND_IN_GMAIL = 'owner@gmail.example';
const ANNOUNCED_TO = 31;

/** Before any project is made, since the job looks at each as soon as it exists. */
export function startOutreachStandIns(isGmailOwner: (userId: string) => boolean): void {
  const { mailbox } = outreachPlatform;
  startQueuedNewsRelay();
  setOutreachPlatform({
    mailbox: (userId) =>
      userId && isGmailOwner(userId)
        ? {
            ...{ email: OUTREACH_STAND_IN_GMAIL, accountId: 'preview', problem: null },
            seesReplies: true,
          }
        : mailbox(userId),
    sendMessage: async () => ({
      ...{ sent: true, messageId: `preview-${randomUUID().slice(0, 8)}`, threadId: null },
    }),
    repliers: async () => [],
    // Every page has the addresses and the rules the stand-in agent names.
    readPage: async () =>
      'Nora Field, editor: nora@stallnews.example. Show your own tools in the Friday thread only.',
    submitEntry: submitToStandIn,
    announcementRecipients: () => ANNOUNCED_TO,
    submitAnnouncement: ({ project, subject, text, allowedBy, allowedFor, authority }) => {
      const id = randomUUID();
      const key = { orgId: orgIdOfHandle(currentDbHandle()), projectId: project.id };
      insertAnnouncement({
        ...{ ...key, id, subject, text, recipients: ANNOUNCED_TO },
        ...{ askedBy: 'the outreach agent', state: 'sending', relayOpen: false },
        ...{ createdAt: Date.now(), allowedBy, allowedFor, authority },
      });
      setTimeout(() => {
        noteRelayAnnouncement(id, { recipients: ANNOUNCED_TO, sent: ANNOUNCED_TO, open: false });
        moveAnnouncement(id, ['sending'], 'sent');
      }, 10_000).unref();
      return { ok: true, id };
    },
  });
}

const person = (name: string, role: string): { target: OutreachTarget; reason: string } => {
  const address = `${name.split(' ')[0]!.toLowerCase()}@stallnews.example`;
  return {
    target: { name, address, sourceUrl: 'https://stallnews.example/contact' },
    reason: `${name} ${role} and wrote about orders on paper last month.`,
  };
};

export function seedOutreachDrafts(
  project: Project,
  kind: SeedOutreachDrafts,
  now = Date.now(),
): void {
  const { id } = project;
  const first = outreachSince(id, now - DAY).first;
  if (!first) return;
  ensureOutreachAgent(project, { saveProjects, getProjectDataDir });
  project.autonomy = {
    ...project.autonomy!,
    outreach: {
      ...project.autonomy!.outreach,
      ...{ senderName: 'Stall Orders Ltd', senderAddress: '12 Market Square, 89073 Ulm, Germany' },
    },
  };
  saveProjects();
  const hosts = outreachPlatform.ownHosts(id);
  const link = `https://${hosts[0]}/`;
  let n = 0;
  const draft = (
    of: OutreachKind,
    more: { target: OutreachTarget; reason: string } & Partial<OutreachDraftRow>,
  ): OutreachDraftRow => {
    const { target, ...row } = more;
    const campaign = row.campaign ?? newCampaign(of);
    return insertDraft({
      ...{ project_id: id, run_id: 'preview', kind: of, campaign, subject: '', body: '' },
      ...row,
      ...(row.body && { body: withCampaign(row.body, hosts, campaign) }),
      target_json: JSON.stringify(target),
      created_at: row.created_at ?? now - (20 - n++) * MINUTE,
    });
  };
  const message = (name: string, role: string, more: Partial<OutreachDraftRow> = {}) =>
    draft('message', {
      ...person(name, role),
      subject: 'Tomorrow’s orders for market stalls',
      body: `Hello ${name.split(' ')[0]},\n\nwe made an app that shows market traders what was ordered for tomorrow, in the order the van stops. You write about stalls, so you may know whether that helps.\n\n${link}`,
      ...more,
    });

  const post = (more: Partial<OutreachDraftRow> = {}) =>
    draft('community_post', {
      target: { name: 'Market Forum', url: 'https://forum.example/tools' },
      reason: 'Traders there ask every spring how others keep track of orders.',
      body: `We sell at two markets and kept losing order slips, so we made a page that lists tomorrow's orders by stop. It is free for one van. What would you need before you gave up paper? ${link}`,
      rules_json: JSON.stringify({
        quotes: ['Show your own tools in the Friday thread only.'],
        ...{ url: 'https://forum.example/rules', found: true },
      }),
      ...more,
    });
  const news = (more: Partial<OutreachDraftRow> = {}) =>
    draft('announcement', {
      target: { name: 'Signed-up users' },
      reason: 'Shared lists shipped, which most of them asked for.',
      subject: 'You can share a list now',
      body: `Open a list and press Share. Whoever gets the link sees tomorrow's stops.\n\n${link}`,
      ...more,
    });
  const sentByHub: Partial<OutreachDraftRow> = {
    ...{ state: 'sent_by_hub', approved_by: project.autonomy.ownerUserId },
    ...{ decided_at: now - DAY, sent_at: now - DAY },
  };
  const entry = (
    site: string,
    name: string,
    contact: [selector: string, value: string],
    more: Partial<OutreachDraftRow> = {},
  ) =>
    draft('directory', {
      target: { name, url: `https://${site}/submit` },
      reason: 'It lists free tools for traders by trade.',
      form_json: JSON.stringify({
        fields: [
          { selector: '#name', label: 'Name of the tool', value: 'Stall Orders' },
          { selector: '#url', label: 'Website', value: link },
          { selector: contact[0], label: 'Contact', value: contact[1] },
        ],
        submit: '#submit',
      }),
      ...more,
    });
  const EMAIL: [string, string] = ['#email', '{{contact_email}}'];
  const unconfirmed: Partial<OutreachDraftRow> = {
    ...{ state: 'unconfirmed', person_only: 1, sent_from: OUTREACH_STAND_IN_GMAIL },
    detail:
      'The page did not say whether it took the entry. Look whether it did, and mark it as sent then. Agent Hub does not try it again.',
  };

  switch (kind) {
    case 'queued': {
      project.autonomy = withSendingWithoutAsking(project.autonomy, 'announcement', true);
      saveProjects();
      const { ownerUserId } = project.autonomy;
      const row = draft('announcement', {
        target: { name: 'Signed-up users' },
        reason: 'The list of stops shipped, which many asked for.',
        subject: 'Your stops, in the order you drive',
        body: `Tomorrow's list is now sorted by stop.\n\n${link}`,
        ...{ state: 'approved', approved_by: BY_SETTING, approved_for: ownerUserId },
        ...{ announcement_id: queuedNewsId(id), decided_at: now, sending_at: now, tried_at: now },
      });
      insertAnnouncement({
        ...{ orgId: orgIdOfHandle(currentDbHandle()), projectId: id, id: queuedNewsId(id) },
        ...{ subject: row.subject, text: row.body, recipients: null, relayOpen: false },
        ...{ askedBy: 'the outreach agent', state: 'submitted', createdAt: now },
        ...{ allowedBy: BY_SETTING, allowedFor: ownerUserId, authority: OUTREACH_WAITING_TYPE },
      });
      break;
    }
    case 'account':
      message('Paula Lind', 'writes about street markets', {
        ...{ state: 'approved', approved_by: project.autonomy.ownerUserId },
        ...{ approved_for: project.autonomy.ownerUserId, approved_account: 'preview-before' },
        ...{ approved_from: 'owner.before@gmail.example', decided_at: now, attempts: 1 },
        ...{ retry_at: now + 5 * MINUTE, detail: 'It was not sent: Gmail was busy.' },
      });
      break;
    case 'rejects':
      entry('rejects.tools.example', 'Picky Tools', EMAIL);
      break;
    case 'phone':
      entry('phone.tools.example', 'Call Me Tools', ['#n', '5550100']);
      break;
    case 'preview':
      entry('preview.tools.example', 'Preview Tools', EMAIL);
      break;
    case 'approve':
      message(
        project.autonomy.level === 'supervised' ? 'Ines Hartmann' : 'Tomas Novak',
        'runs a newsletter for traders',
      );
      break;
    case 'limit':
      message('Amal Haddad', 'leads a traders association');
      message('Bruno Costa', 'teaches new traders');
      message('Celia Strand', 'organizes the spring market');
      break;
    case 'people': {
      const { target } = person('Greta Olsen', '');
      const sent = message('Greta Olsen', 'edits a market guide', {
        ...{ state: 'sent_by_hub', approved_by: project.autonomy.ownerUserId, sent_at: now - DAY },
        ...{ created_at: now - 2 * DAY, decided_at: now - DAY, message_id: 'preview-earlier' },
        sent_from: OUTREACH_STAND_IN_GMAIL,
      });
      const greta = { address: target.address!, name: target.name };
      claimContact(id, greta, sent.id, now - DAY);
      message('Greta Olsen', 'edits a market guide');
      message('Hugo Brandt', 'sells at three markets');
      optOut(id, { address: 'hugo@stallnews.example', name: 'Hugo Brandt' }, now - 5 * MINUTE);
      break;
    }
    case 'no-gmail':
      message('Lena Vogt', 'writes about small shops');
      break;
    case 'sources':
      post();
      break;
    case 'send':
      news();
      entry('tools.example', 'Small Shop Tools', EMAIL);
      break;
    case 'approve-all':
      message('Jonas Weber', 'writes about market days');
      message('Klara Berg', 'trains new traders');
      break;
    case 'reported':
      message('Lars Holm', 'edits a market guide');
      message('Mira Sand', 'teaches new traders');
      post();
      message('Nils Ekman', 'runs a traders podcast', {
        ...sentByHub,
        ...{ message_id: 'preview-reported', sent_from: OUTREACH_STAND_IN_GMAIL },
      });
      entry('tools.example', 'Small Shop Tools', EMAIL, {
        ...{ state: 'declined', decided_at: now - DAY, detail: 'A person said no.' },
      });
      break;
    case 'small':
      message('Olga Brandt', 'leads a traders association');
      entry('tools.example', 'Small Shop Tools', EMAIL);
      post();
      break;
    case 'mixed':
      message('Petra Lang', 'writes about street markets');
      entry('tools.example', 'Small Shop Tools', EMAIL, unconfirmed);
      break;
    case 'states': {
      const owner = project.autonomy.ownerUserId;
      post({
        ...{ state: 'sent_by_person', decided_at: now - DAY, sent_at: now - DAY },
        sent_url: 'https://forum.example/tools/77',
      });
      message('Paula Reich', 'writes about small shops', {
        ...{ state: 'approved', approved_by: owner, approved_for: owner, attempts: 1 },
        ...{ approved_account: 'preview', approved_from: OUTREACH_STAND_IN_GMAIL },
        detail: 'It was not sent: Gmail did not answer. Agent Hub tries it again.',
        // So that it stays in this state.
        ...{ retry_at: now + 365 * DAY, decided_at: now - DAY },
      });
      message('Rosa Lind', 'edits a market guide', {
        ...{ state: 'declined', decided_at: now - DAY },
        detail: 'A person said no: She covers fashion, not food.',
      });
      message('Sven Falk', 'sells at three markets');
      optOut(id, { address: 'sven@stallnews.example', name: 'Sven Falk' }, now - 5 * MINUTE);
      news({ ...sentByHub, result: `Sent to ${ANNOUNCED_TO} people.` });
      entry('tools.example', 'Small Shop Tools', EMAIL, unconfirmed);
      break;
    }
    case 'run':
    case 'switches':
      break;
  }
  if (kind !== 'run' && kind !== 'switches' && listDrafts(id).length === 0) {
    throw new Error(`Preview fixture: ${id} got no drafts`);
  }
}

/** The report a person reads beside the drafts, made while they wait. */
export async function seedOutreachReport(
  project: Project,
  broadcast: BroadcastFn,
  now = Date.now(),
): Promise<void> {
  if (listReports(project.id, 1).length > 0) return;
  const coveredTo = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now) - 7 * DAY;
  saveReportSettings(project.id, {
    ...{ schedule: DEFAULT_REPORT_SCHEDULE, coveredTo, changedAt: coveredTo },
  });
  await reporterOf(project.id, broadcast, { now: () => now }).tick();
  if (listReports(project.id, 1).length !== 1) {
    throw new Error(`Preview fixture: ${project.id} did not get its report`);
  }
}
