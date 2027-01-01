/**
 * What happens to a draft after the agent wrote it. The agent has no part in this: a person
 * approves, or the owner lets a kind go out without asking, and the Hub sends.
 *
 *   drafted ─ a person approves, or the kind is off the always-ask list ─▶ approved ─▶ sent_by_hub
 *      │  │                                                                 ├ nobody can tell ─▶ unconfirmed
 *      │  │                                                                 └ the approval lapsed ─▶ drafted
 *      │  └ a person sent it themselves ─▶ sent_by_person
 *      └ denied, or nobody answered for a day ─▶ declined
 *
 * A community post has no way from `drafted` to `approved`: {@link approveDraft} refuses it,
 * and {@link deliver} has no case for it.
 *
 * Everything that can forbid a draft is asked twice: when it is approved and right before it
 * leaves. An approval is for what the person saw: the owner and the Gmail account of then. It
 * is not evidence that either is still the same, so {@link lapseOf} reads both anew, and what
 * lapsed needs a person's new answer. An announcement waits in the app's email after that,
 * which asks {@link announcementAuthority} again before it lets the relay have it.
 *
 * `sending_at` is stored before anything can leave and cleared only when it surely
 * did not, so a crash or a lost answer never sends a second time. Whoever gets a message is
 * written down in the same step, and that row is unique.
 */
import { createHash } from 'crypto';
import {
  askPerson,
  asksPersonFor,
  registerWaitingWork,
  reportUndelivered,
  settleWaitingWork,
} from './always-ask.js';
import { APPROVAL_DETAILS_MAX_CHARS } from './approval-requests.js';
import type { ApprovalRequest } from './approvals-store.js';
import { getAlwaysAskKind } from './always-ask-kinds.js';
import { getDb } from './db.js';
import { assertLaunchIsHere } from './launch-run-org.js';
import {
  afterAccountChange,
  messagesMayGoUnasked,
  outreachOwner,
  sendingAccount,
  usesGmail,
} from './outreach-account.js';
import { ASK_KIND } from './outreach-ask.js';
import {
  approvedNotSent,
  claimContact,
  communityPostsSince,
  contactOf,
  draftOfAnnouncement,
  formOf,
  getDraft,
  listDrafts,
  moveDraft,
  optOut,
  patchDraft,
  releaseContact,
  rulesOf,
  sentToday,
  targetOf,
  undecidedDrafts,
} from './outreach-drafts-store.js';
import { outreachPlatform } from './outreach-platform.js';
import {
  SAME_TEXT,
  SAME_TEXT_DAYS,
  draftProblems,
  likeness,
  messageText,
  withCampaign,
  type DraftContent,
} from './outreach-rules.js';
import type { OutreachDraftRow } from './outreach-schema.js';
import { wakeOutreach } from './outreach-wake.js';
import { registerAnnouncementAuthority } from './preview/production-email.js';
import { ALLOWED_BY_SETTING } from './preview/production-email-store.js';
import { automaticWorkRefusal } from './project-autonomy.js';
import { autonomyUpdatedEvent, storeAutonomy } from './project-autonomy-pause.js';
import type { BroadcastFn, Project } from './types.js';
import {
  OUTREACH_ERROR,
  OUTREACH_KIND_LABELS,
  isSendable,
  outreachSettings,
  type OutreachErrorCode,
  type OutreachForm,
  type OutreachLapse,
  type OutreachSendable,
} from '../shared/utils/outreach.js';

export const OUTREACH_WAITING_TYPE = 'outreach_draft';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_SEND_ATTEMPTS = 3;
const REPLIES_EVERY_MS = 6 * HOUR;
const REPLIES_FOR_MS = 60 * DAY;
/** `approved_by` of a draft that went out because the owner does not want to be asked. */
export const BY_SETTING = ALLOWED_BY_SETTING;

/** Less than an approval holds, so that it can say that something is missing. */
const EVIDENCE_MAX = APPROVAL_DETAILS_MAX_CHARS - 250;
const LIMIT = 'The daily limit for sending without asking is reached.';
const OVER_LIMIT = `${LIMIT} It goes out on a later day, or when you approve it.`;

export type OutreachResult = { ok: true } | { ok: false; code: OutreachErrorCode; message: string };
const refuse = (code: OutreachErrorCode, message: string): OutreachResult & { ok: false } => ({
  ...{ ok: false, code, message },
});

const settingsOf = (project: Project) => outreachSettings(project.autonomy?.outreach);

export const contentOf = (row: OutreachDraftRow): DraftContent => ({
  ...{ kind: row.kind, target: targetOf(row), reason: row.reason, subject: row.subject },
  ...{ text: row.body, rules: rulesOf(row), form: formOf(row) },
});

/** Exactly what goes out. */
export const fullTextOf = (project: Project, row: OutreachDraftRow): string =>
  row.kind === 'message'
    ? messageText(row.body, targetOf(row), settingsOf(project), project.name || project.id)
    : row.body;

/** The account it would go out from now, or the one it left or may have left from. */
export function sendsFromOf(project: Project, row: OutreachDraftRow): string | null {
  if (row.kind !== 'message' && row.kind !== 'directory') return null;
  return row.state === 'drafted' || row.state === 'declined'
    ? outreachPlatform.mailbox(outreachOwner(project)).email
    : (row.sent_from ?? row.approved_from);
}

/**
 * Stands for everything that would leave, as a person reads it before they approve. The
 * revision does not: the sender and the account can change without an edit of the draft.
 */
export const fingerprintOf = (project: Project, row: OutreachDraftRow): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        ...[row.revision, row.target_json, row.subject, fullTextOf(project, row), row.form_json],
        ...[sendsFromOf(project, row), settingsOf(project).senderName],
      ]),
    )
    .digest('hex')
    .slice(0, 32);

// --- What forbids a draft ---------------------------------------------------

/** Why this may not go to this person, or null. */
export function recipientRefusal(
  projectId: string,
  person: { address: string; name: string },
  exceptDraftId: string | null = null,
): (OutreachResult & { ok: false }) | null {
  const known = contactOf(projectId, person);
  if (known?.opted_out_at) {
    return refuse(
      OUTREACH_ERROR.optedOut,
      'This person asked not to be contacted, or answered an earlier message. This project does not write to them again.',
    );
  }
  if (known && known.draft_id !== exceptDraftId) {
    return refuse(
      OUTREACH_ERROR.messagedBefore,
      'This person was messaged before. This project writes to nobody twice.',
    );
  }
  return null;
}

/** The post of the last months that says the same, or null. */
export function sameCommunityPost(
  projectId: string,
  text: string,
  now: number,
  exceptDraftId: string | null = null,
): OutreachDraftRow | null {
  return (
    communityPostsSince(projectId, now - SAME_TEXT_DAYS * DAY).find(
      (row) => row.id !== exceptDraftId && likeness(row.body, text) >= SAME_TEXT,
    ) ?? null
  );
}

/** Everything that keeps the content of a draft from being used. */
export function contentRefusal(
  project: Project,
  draft: DraftContent,
  now: number,
  exceptDraftId: string | null = null,
): (OutreachResult & { ok: false }) | null {
  const problems = draftProblems(draft, { ownHosts: outreachPlatform.ownHosts(project.id) });
  if (problems.length > 0) return refuse(OUTREACH_ERROR.refused, problems.join(' '));
  if (draft.kind === 'message') {
    const { address, name } = draft.target;
    return recipientRefusal(project.id, { address: address!, name }, exceptDraftId);
  }
  if (draft.kind === 'community_post') {
    const same = sameCommunityPost(project.id, draft.text, now, exceptDraftId);
    if (same) {
      return refuse(
        OUTREACH_ERROR.refused,
        `The text is nearly the same as the post for ${targetOf(same).name}. The same text in several communities is spam, also over several days. Write this one for its own community or leave it out.`,
      );
    }
  }
  return null;
}

/** Why the Hub could not send a draft of this kind now, or null. */
function meansRefusal(
  project: Project,
  kind: OutreachSendable,
): (OutreachResult & { ok: false }) | null {
  if (kind === 'announcement') {
    const problem = outreachPlatform.announcementProblem(project);
    return problem ? refuse(OUTREACH_ERROR.noEmail, problem) : null;
  }
  const { problem } = outreachPlatform.mailbox(outreachOwner(project));
  // A directory gets that address as the contact.
  if (problem) return refuse(OUTREACH_ERROR.noGmail, problem);
  const { senderName, senderAddress } = settingsOf(project);
  if (!senderName || (kind === 'message' && !senderAddress)) {
    return refuse(
      OUTREACH_ERROR.noSender,
      'Nothing is sent before the settings say who it is from: a name, and for messages a postal address.',
    );
  }
  return null;
}

/** Why the Hub would not send this draft now, whoever approves it. */
export function sendRefusal(
  project: Project,
  row: OutreachDraftRow,
  now: number,
): (OutreachResult & { ok: false }) | null {
  if (!isSendable(row.kind)) {
    return refuse(
      OUTREACH_ERROR.personSends,
      'Agent Hub cannot send a community post. Post it yourself and mark it as sent.',
    );
  }
  if (row.person_only) {
    return refuse(
      OUTREACH_ERROR.personSends,
      row.detail ?? 'Agent Hub does not send this one. Send it yourself and mark it as sent.',
    );
  }
  return contentRefusal(project, contentOf(row), now, row.id) ?? meansRefusal(project, row.kind);
}

// --- What ends an approval --------------------------------------------------

export const lapseIn = (row: OutreachDraftRow): OutreachLapse | null =>
  row.lapse_json ? (JSON.parse(row.lapse_json) as OutreachLapse) : null;

/** Why an approval does not count any more, whatever became of the draft since, or null. */
function lapseOf(project: Project, row: OutreachDraftRow): OutreachLapse | null {
  const kind = row.kind as OutreachSendable;
  // Only the mailbox of whoever agreed to it.
  if (row.approved_for !== outreachOwner(project)) {
    return {
      code: 'taken_over',
      text: 'Someone else took over this project, so it has to be approved again.',
    };
  }
  if (usesGmail(kind)) {
    const account = sendingAccount(project);
    if (!account || account.accountId !== row.approved_account) {
      const was = row.approved_from ?? 'another Gmail account';
      const now = !account
        ? 'It is not connected any more, or may not send'
        : kind === 'message'
          ? `It would go out from ${account.email} now`
          : `The contact would be ${account.email} now`;
      return {
        code: 'account_changed',
        text: `It was approved for ${was}. ${now}, so it has to be approved again.`,
      };
    }
  }
  if (row.approved_by !== BY_SETTING) return null;
  const unasked =
    !asksPersonFor(project, ASK_KIND[kind]) &&
    (kind !== 'message' || messagesMayGoUnasked(project));
  return unasked
    ? null
    : {
        code: 'asked_again',
        text: 'This kind is asked about again, so a person has to approve it.',
      };
}

/** Why what nobody was asked about may not leave at this moment, or null. */
function unaskedLapseOf(
  project: Project,
  row: OutreachDraftRow,
  now: number,
): OutreachLapse | null {
  if (row.approved_by !== BY_SETTING) return null;
  const kind = row.kind as OutreachSendable;
  if (!project.autonomy?.enabled || automaticWorkRefusal(project, 'outreach', 'send')) {
    return {
      code: 'held',
      text: 'Automatic work on the project was stopped before it went out, so a person has to approve it.',
    };
  }
  return sentToday(project.id, kind, now, row.id) >= settingsOf(project).dailyLimits[kind]
    ? { code: 'daily_limit', text: `${LIMIT} It goes out when you approve it.` }
    : null;
}

/** Everything that has to hold at the moment something leaves, read anew. */
function lapseNow(project: Project, row: OutreachDraftRow, now: number): OutreachLapse | null {
  const lapse = lapseOf(project, row) ?? unaskedLapseOf(project, row, now);
  if (lapse) return lapse;
  const refused =
    row.kind === 'announcement'
      ? // Whether the app can send mail is for its relay to say.
        contentRefusal(project, contentOf(row), now, row.id)
      : sendRefusal(project, row, now);
  return refused && { code: 'refused', text: refused.message };
}

/** Back to a draft that only a person's new answer sends. It did not leave. */
function giveBack(row: OutreachDraftRow, lapse: OutreachLapse): void {
  releaseContact(row.project_id, row.id);
  patchDraft(row.id, {
    ...{ state: 'drafted', approved_by: null, approved_for: null, approved_account: null },
    ...{ approved_from: null, approval_id: null, announcement_id: null, decided_at: null },
    ...{ sending_at: null, tried_at: null, attempts: 0, retry_at: 0, sent_from: null },
    ...{ detail: lapse.text, lapse_json: JSON.stringify(lapse) },
  });
}

/** Tells open pages of a change that no route and no look of the job made. */
let draftChanged: (projectId: string) => void = () => {};

/** What the app's email asks before the relay may have an announcement of this agent. */
const announcementAuthority = {
  lapsed: ({ id }: { id: string }, project: Project): string | null => {
    const row = draftOfAnnouncement(project.id, id);
    return row
      ? (lapseNow(project, row, Date.now())?.text ?? null)
      : 'The draft it came from is not approved any more.';
  },
  takenBack: ({ id }: { id: string }, project: Project): void => {
    const row = draftOfAnnouncement(project.id, id);
    const lapse = row && lapseNow(project, row, Date.now());
    if (!lapse) return;
    giveBack(row, lapse);
    draftChanged(project.id);
  },
};
registerAnnouncementAuthority(OUTREACH_WAITING_TYPE, announcementAuthority);

// --- What a person does -----------------------------------------------------

const waitingFor = (row: Pick<OutreachDraftRow, 'id' | 'revision'>) => ({
  ...{ type: OUTREACH_WAITING_TYPE, ref: `${row.id}:${row.revision}` },
});
/** Close the request of a draft, if one waits. */
function closeRequest(row: OutreachDraftRow, allowedBy: string | null = null): void {
  if (row.approval_id) settleWaitingWork(waitingFor(row), allowedBy ? { allowedBy } : 'withdrawn');
}

const CHANGED = refuse(
  OUTREACH_ERROR.changed,
  'The draft was changed or answered meanwhile. Look at it again.',
);

/** From here on the Hub sends it. `by` is the person, or {@link BY_SETTING}. */
function approve(project: Project, row: OutreachDraftRow, by: string, now: number): boolean {
  const account = usesGmail(row.kind as OutreachSendable) ? sendingAccount(project) : null;
  return moveDraft(row, ['drafted', 'declined'], {
    ...{ state: 'approved', approved_by: by, approved_for: outreachOwner(project) },
    ...{ approved_account: account?.accountId ?? null, approved_from: account?.email ?? null },
    lapse_json: null,
    ...{ approval_id: null, detail: null, attempts: 0, retry_at: 0, decided_at: now },
  });
}

export function approveDraft(
  project: Project,
  row: OutreachDraftRow,
  by: string,
  now = Date.now(),
  /** The account the person read on the page, when they say so. */
  sendsFrom?: string,
): OutreachResult {
  if (row.state !== 'drafted' && row.state !== 'declined') {
    return refuse(OUTREACH_ERROR.wrongState, 'This draft was approved or sent already.');
  }
  const account = sendingAccount(project);
  if (sendsFrom !== undefined && account && account.email !== sendsFrom) {
    return refuse(
      OUTREACH_ERROR.accountChanged,
      `It would go out from ${account.email} now and not from ${sendsFrom}. Look at it again.`,
    );
  }
  const refused = sendRefusal(project, row, now);
  if (refused) {
    patchDraft(row.id, { detail: refused.message });
    return refused;
  }
  const allowed = getDb().transaction(() => approve(project, row, by, now))();
  if (!allowed) return CHANGED;
  closeRequest(row, by);
  wakeOutreach();
  return { ok: true };
}

export function declineDraft(
  project: Project,
  row: OutreachDraftRow,
  opts: { reason?: string | undefined; neverContact?: boolean; now?: number } = {},
): OutreachResult {
  const now = opts.now ?? Date.now();
  const reason = opts.reason?.trim();
  // One that is approved can still be stopped until it is on its way.
  const moved = moveDraft(row, ['drafted', 'approved', 'unconfirmed'], {
    ...{ state: 'declined', approval_id: null, decided_at: now },
    // The agent reads it on its next run.
    detail: reason ? `A person said no: ${reason}` : SAID_NO,
  });
  if (!moved) return refuse(OUTREACH_ERROR.wrongState, 'This draft cannot be declined any more.');
  closeRequest(row);
  const { address, name } = targetOf(row);
  if (opts.neverContact && address) optOut(project.id, { address, name }, now);
  return { ok: true };
}

export function markSentByPerson(
  project: Project,
  row: OutreachDraftRow,
  sent: { at?: number; url?: string | undefined } = {},
  now = Date.now(),
): OutreachResult {
  const moved = moveDraft(row, ['drafted', 'declined', 'unconfirmed'], {
    ...{ state: 'sent_by_person', detail: null, approval_id: null, lapse_json: null },
    ...{ decided_at: now, sent_at: sent.at ?? now, sent_url: sent.url ?? null },
  });
  if (!moved) {
    return refuse(OUTREACH_ERROR.wrongState, 'This draft was approved or sent already.');
  }
  closeRequest(row);
  const { address, name } = targetOf(row);
  if (row.kind === 'message' && address) {
    claimContact(project.id, { address, name }, row.id, now);
  }
  return { ok: true };
}

export interface DraftEdit {
  subject?: string | undefined;
  text?: string | undefined;
  form?: OutreachForm | undefined;
}

/**
 * A person's change. Whom it goes to cannot be changed: the address was checked against
 * the page it is from. What was approved or asked before is asked again. A lapse stays: to
 * edit is not to approve, so the kind going out without asking does not release it.
 */
export function editDraft(
  project: Project,
  row: OutreachDraftRow,
  edit: DraftEdit,
  now = Date.now(),
): OutreachResult {
  if (row.state !== 'drafted' && row.state !== 'declined') {
    return refuse(OUTREACH_ERROR.wrongState, 'Only a draft that was not approved can be changed.');
  }
  const before = contentOf(row);
  const hosts = outreachPlatform.ownHosts(project.id);
  const next: DraftContent = {
    ...before,
    subject: edit.subject ?? before.subject,
    text: withCampaign(edit.text ?? before.text, hosts, row.campaign),
    form:
      before.form && edit.form
        ? {
            ...edit.form,
            fields: edit.form.fields.map((f) => ({
              ...f,
              value: withCampaign(f.value, hosts, row.campaign),
            })),
          }
        : before.form,
  };
  const refused = contentRefusal(project, next, now, row.id);
  if (refused) return refused;
  const moved = moveDraft(row, ['drafted', 'declined'], {
    ...{ state: 'drafted', revision: row.revision + 1, detail: null, approval_id: null },
    ...{ subject: next.subject, body: next.text, decided_at: null },
    form_json: next.form && JSON.stringify(next.form),
  });
  if (!moved) return CHANGED;
  closeRequest(row);
  wakeOutreach();
  return { ok: true };
}

// --- Asking -----------------------------------------------------------------

function evidenceOf(
  project: Project,
  row: OutreachDraftRow,
  from: string | undefined,
): { target: string; text: string } {
  const target = targetOf(row);
  const name = project.name || project.id;
  switch (row.kind as OutreachSendable) {
    case 'message': {
      return {
        target: `${target.name} <${target.address}> for ${name}`,
        text: [
          `Allowing this sends one message from your Gmail ${from} to ${target.name} <${target.address}>.`,
          `Why this person: ${row.reason}`,
          `Subject: ${row.subject}`,
          fullTextOf(project, row),
        ].join('\n\n'),
      };
    }
    case 'announcement':
      return {
        target: `"${row.subject}" to the signed-up users of ${name}`,
        text: [
          'Allowing this mails everybody who agreed to news from the app, with an unsubscribe link.',
          `Why: ${row.reason}`,
          `Subject: ${row.subject}`,
          row.body,
        ].join('\n\n'),
      };
    case 'directory':
      return {
        target: `${target.name} (${target.url}) for ${name}`,
        text: [
          `Allowing this fills in the form at ${target.url} and hands it in. Your name and your Gmail address ${from} are the contact.`,
          `Why: ${row.reason}`,
          ...(formOf(row)?.fields ?? []).map((f) => `${f.label}: ${f.value}`),
        ].join('\n\n'),
      };
  }
}

/** Whether a person has to answer before this one leaves. */
const asksAbout = (project: Project, row: OutreachDraftRow): boolean =>
  !!row.lapse_json ||
  asksPersonFor(project, ASK_KIND[row.kind as OutreachSendable]) ||
  (row.kind === 'message' && !messagesMayGoUnasked(project));

/**
 * Whether a draft leaves without anybody doing something: now, on a later day when the daily
 * limit is reached, or once a pause or a cap ends.
 */
export const goesOutUnasked = (project: Project, row: OutreachDraftRow, now: number): boolean =>
  row.state === 'drafted' &&
  isSendable(row.kind) &&
  !row.person_only &&
  !!project.autonomy?.enabled &&
  !asksAbout(project, row) &&
  sendRefusal(project, row, now) === null;

/** Ask the owner, or approve it in their name while the kind goes out without asking. */
function askOrRelease(project: Project, row: OutreachDraftRow, now: number): void {
  const kind = row.kind as OutreachSendable;
  const owner = outreachOwner(project);
  const account = usesGmail(kind) ? sendingAccount(project) : null;
  const lapse = lapseIn(row);
  const asks = asksAbout(project, row);
  // It was asked of somebody else or about another account, or need not be asked any more.
  const stale = row.asked_for !== owner || row.asked_account !== (account?.accountId ?? null);
  if (row.approval_id && (!asks || stale)) {
    closeRequest(row);
    patchDraft(row.id, { approval_id: null });
  } else if (row.approval_id) return;
  const refused = sendRefusal(project, row, now);
  if (refused) {
    if (row.detail !== refused.message) patchDraft(row.id, { detail: refused.message });
    return;
  }
  if (!asks) {
    const { dailyLimits } = settingsOf(project);
    const used = sentToday(project.id, kind, now) + approvedNotSent(project.id, kind);
    if (used < dailyLimits[kind]) approve(project, row, BY_SETTING, now);
    else if (!row.detail?.startsWith(LIMIT)) {
      patchDraft(row.id, {
        detail: OVER_LIMIT,
      });
    }
    return;
  }
  const { target, text: what } = evidenceOf(project, row, account?.email);
  const whole = lapse ? `This is asked again. ${lapse.text}\n\n${what}` : what;
  const text =
    whole.length <= EVIDENCE_MAX
      ? whole
      : `${whole.slice(0, EVIDENCE_MAX)}...\n\nThis is not all of it. Read the whole draft on the Outreach page before you answer.`;
  // Also about a kind that is off the list, when its approval lapsed.
  const approvalId = askPerson(project, ASK_KIND[kind], {
    ...{ target, evidence: text, askedBy: 'the outreach agent', waiting: waitingFor(row) },
    action: getAlwaysAskKind(ASK_KIND[kind])!.verb,
    route: `#/outreach${encodeURIComponent(`:${project.id}`)}`,
  });
  patchDraft(row.id, {
    ...{ approval_id: approvalId, asked_for: owner, asked_account: account?.accountId ?? null },
    detail: lapse?.text ?? null,
  });
}
const SAID_NO = 'A person said no.';
const NO_ANSWER = 'Nobody answered within 24 hours, so it was not sent.';
const NOT_PASSED_ON = 'Agent Hub could not pass on the answer, so it was not sent.';

/** Hear what people answer. Call it once at boot. */
export function initOutreachApproval(deps: {
  findProject: (id: string) => Project | null;
  /** The draft looks different now, for who has it open. */
  changed: (projectId: string) => void;
}): () => void {
  const rowOf = (approval: ApprovalRequest): OutreachDraftRow | null => {
    const [, id = '', revision = ''] = /^(.+):(\d+)$/.exec(approval.waiting!.ref) ?? [];
    const row = getDraft(id);
    // Changed, answered on the page, or its project is gone.
    return row?.state === 'drafted' && row.revision === Number(revision) ? row : null;
  };
  const decline = (row: OutreachDraftRow, detail: string): boolean =>
    moveDraft(row, ['drafted'], {
      ...{ state: 'declined', approval_id: null, detail, decided_at: Date.now() },
    });
  draftChanged = deps.changed;
  const told = (row: OutreachDraftRow | null): void => {
    const now = row && getDraft(row.id);
    if (now && JSON.stringify(now) !== JSON.stringify(row)) draftChanged(now.project_id);
  };
  const handler: Parameters<typeof registerWaitingWork>[1] = {
    tell: (approval) => {
      const row = rowOf(approval);
      const project = approval.projectId ? deps.findProject(approval.projectId) : null;
      if (!row || !project?.autonomy || row.project_id !== project.id) return true;
      if (approval.status !== 'allowed') {
        decline(row, approval.resolution === 'timeout' ? NO_ANSWER : SAID_NO);
        return true;
      }
      // Asked before a takeover, or about another mailbox than the one of now. Asked anew.
      const account = usesGmail(row.kind as OutreachSendable) ? sendingAccount(project) : null;
      if (
        row.asked_for !== outreachOwner(project) ||
        row.asked_account !== (account?.accountId ?? null)
      ) {
        patchDraft(row.id, { approval_id: null });
        return true;
      }
      // Something forbids it since it was asked.
      const refused = sendRefusal(project, row, Date.now());
      if (refused) {
        patchDraft(row.id, { approval_id: null, detail: refused.message });
        void reportUndelivered(approval, `It was not sent: ${refused.message}`);
        return false;
      }
      approve(project, row, approval.resolvedBy ?? approval.userId ?? 'owner', Date.now());
      wakeOutreach();
      return true;
    },
    end: (approval) => {
      const row = rowOf(approval);
      const how = approval.status === 'allowed' ? NOT_PASSED_ON : NO_ANSWER;
      if (row && decline(row, how)) return how;
      // A second try after the notice failed.
      const [id = ''] = approval.waiting!.ref.split(':');
      return getDraft(id)?.detail === how ? how : null;
    },
  };
  return registerWaitingWork(OUTREACH_WAITING_TYPE, {
    tell: (approval) => {
      const before = rowOf(approval);
      const done = handler.tell(approval);
      told(before);
      return done;
    },
    end: (approval) => {
      const before = rowOf(approval);
      const how = handler.end(approval);
      told(before);
      return how;
    },
  });
}

// --- Sending ----------------------------------------------------------------

/** Drafts this process is sending now. Any other with `sending_at` was interrupted. */
const inFlight = new Set<string>();

const MAYBE_SENT =
  'Agent Hub lost the connection while it was sent, so it may have arrived. Look whether it did, and mark it as sent then. Agent Hub does not try it again.';

/** Nobody knows whether it left. Only a person can settle that. */
const unconfirmed = (row: OutreachDraftRow, detail: string): void =>
  patchDraft(row.id, {
    ...{ state: 'unconfirmed', person_only: 1, detail, approval_id: null, sending_at: null },
  });
/** It surely did not leave, and Agent Hub cannot send it. */
const leaveToPerson = (row: OutreachDraftRow, detail: string): void =>
  patchDraft(row.id, {
    ...{ state: 'drafted', person_only: 1, detail, approval_id: null, sending_at: null },
  });

/** It surely did not leave. Tried again while that can help, and else back with the reason. */
function notSent(row: OutreachDraftRow, detail: string, again: boolean, now: number): void {
  releaseContact(row.project_id, row.id);
  const attempts = row.attempts + 1;
  const retry = again && attempts < MAX_SEND_ATTEMPTS;
  patchDraft(row.id, {
    ...{ sending_at: null, tried_at: null, attempts, detail },
    ...(retry
      ? { retry_at: now + attempts * 10 * MINUTE }
      : // Approving it again is a person's decision, also where nobody is asked.
        { state: 'drafted' as const, person_only: 0, approved_by: null }),
    // Nobody is asked about this kind, so it would be released again at once.
    ...(!retry && row.approved_by === BY_SETTING && { person_only: 1 }),
  });
}

/**
 * Takes the draft, and whom it goes to, in one step. Null when it may not leave now. One
 * nobody was asked about is held to the limit as it is at this moment, since the owner can
 * lower it after the draft was let through.
 */
function take(
  project: Project,
  row: OutreachDraftRow,
  now: number,
): OutreachDraftRow | 'over_limit' | null {
  return getDb().transaction(() => {
    const kind = row.kind as OutreachSendable;
    if (
      row.approved_by === BY_SETTING &&
      sentToday(project.id, kind, now) >= settingsOf(project).dailyLimits[kind]
    ) {
      return 'over_limit';
    }
    const taken = getDb()
      .prepare(
        `UPDATE outreach_drafts SET sending_at = ?, tried_at = ?
          WHERE id = ? AND revision = ? AND state = 'approved' AND sending_at IS NULL`,
      )
      .run(now, now, row.id, row.revision);
    if (taken.changes !== 1) return null;
    const { address, name } = targetOf(row);
    if (
      row.kind === 'message' &&
      !claimContact(project.id, { address: address!, name }, row.id, now)
    ) {
      throw new Error('the recipient was taken meanwhile');
    }
    return getDraft(row.id);
  })();
}

/** Sends one approved draft. There is no case for a community post. */
async function deliver(project: Project, row: OutreachDraftRow, now: () => number): Promise<void> {
  const target = targetOf(row);
  // Signing in to Google and filling in a form take their time, so each asks once more.
  const stop = (): string | null => lapseNow(project, row, now())?.text ?? null;
  const givenBack = (): boolean => {
    const lapse = lapseNow(project, row, now());
    if (lapse) giveBack(row, lapse);
    return !!lapse;
  };
  const done = (change: Partial<OutreachDraftRow>) =>
    patchDraft(row.id, { ...change, state: 'sent_by_hub', sent_at: now(), detail: null });
  switch (row.kind) {
    case 'message': {
      patchDraft(row.id, { sent_from: row.approved_from });
      const outcome = await outreachPlatform.sendMessage({
        ...{ userId: row.approved_for!, accountId: row.approved_account!, to: target.address! },
        ...{ subject: row.subject, text: fullTextOf(project, row), stop },
      });
      if (outcome.sent) {
        return done({ message_id: outcome.messageId, thread_id: outcome.threadId });
      }
      if (!outcome.sure) return unconfirmed(row, MAYBE_SENT);
      if (givenBack()) return;
      return notSent(row, `It was not sent: ${outcome.error}`, outcome.again, now());
    }
    case 'directory': {
      const outcome = await outreachPlatform.submitEntry({
        ...{ id: row.id, url: target.url!, form: formOf(row)! },
        contact: { email: row.approved_from!, name: settingsOf(project).senderName },
        stop,
      });
      if (outcome.submitted) return done({ result: outcome.result });
      if (!outcome.sure) {
        return unconfirmed(
          row,
          `${outcome.reason} The entry may not have arrived. Look whether it did, and mark it as sent then. Agent Hub does not try it again.`,
        );
      }
      if (givenBack()) return;
      if (outcome.again)
        return notSent(row, `It was not handed in: ${outcome.reason}`, true, now());
      return leaveToPerson(
        row,
        `${outcome.reason} Nothing was handed in. Hand it in yourself and mark it as sent.`,
      );
    }
    case 'announcement': {
      const result = outreachPlatform.submitAnnouncement({
        ...{ project, subject: row.subject, text: row.body, allowedBy: row.approved_by! },
        ...{ allowedFor: row.approved_for, authority: OUTREACH_WAITING_TYPE },
      });
      if (!result.ok) return notSent(row, `It was not sent: ${result.message}`, false, now());
      // The app's email says later how it went (`followAnnouncement`).
      return patchDraft(row.id, { announcement_id: result.id });
    }
  }
}

/** An announcement is on its way once the relay of the app's email was told to send it. */
function followAnnouncement(project: Project, seen: OutreachDraftRow, now: number): void {
  // Until then it is taken back when what allowed it is gone.
  outreachPlatform.recheckAnnouncement(seen.announcement_id!, project);
  const row = getDraft(seen.id);
  if (row?.state !== 'approved' || !row.announcement_id) return;
  const a = outreachPlatform.readAnnouncement(row.announcement_id!);
  if (a?.state === 'sent') {
    const people = `${a.sent} ${a.sent === 1 ? 'person' : 'people'}`;
    patchDraft(row.id, {
      ...{ state: 'sent_by_hub', sent_at: now, result: `Sent to ${people}.`, detail: null },
    });
  } else if (!a || ['denied', 'stopped', 'failed'].includes(a.state)) {
    const why = a?.detail ?? "The app's email does not know it any more.";
    // Part of it may have gone out.
    if (!a || a.sent > 0) unconfirmed(row, `It was not sent to everybody: ${why}`);
    else {
      patchDraft(row.id, { announcement_id: null });
      notSent(row, `It was not sent: ${why}`, false, now);
    }
  }
}

/**
 * One look at the drafts of a project: ask about new ones, and send at most one approved
 * message, entry or announcement. Turned off, the project sends only what a person approved.
 */
export async function moveDrafts(
  project: Project,
  deps: {
    now: () => number;
    findProject: (id: string) => Project | null | undefined;
    saveProjects: () => void;
    broadcast: BroadcastFn;
  },
): Promise<boolean> {
  // Asked for each draft: sending one takes its time, and the owner can change this meanwhile.
  const automatic = (): boolean =>
    project.autonomy!.enabled && !automaticWorkRefusal(project, 'outreach', 'send');
  let changed = false;
  const asked = afterAccountChange(project);
  if (asked) {
    storeAutonomy(project, asked, deps.saveProjects);
    deps.broadcast(autonomyUpdatedEvent(project.id));
    changed = true;
  }
  let sent = false;
  for (const { id } of undecidedDrafts(project.id)) {
    const row = getDraft(id);
    if (!row || inFlight.has(id)) continue;
    const now = deps.now();
    const before = JSON.stringify(row);
    if (row.state === 'drafted') {
      // What lapsed is only ever asked about, which a pause does not hold.
      const mayAsk = row.lapse_json ? project.autonomy!.enabled : automatic();
      if (mayAsk && !row.person_only) askOrRelease(project, row, now);
    } else if (row.state === 'approved') {
      if (row.announcement_id) followAnnouncement(project, row, now);
      else if (row.sending_at) unconfirmed(row, MAYBE_SENT);
      else sent = (await sendOne(project, row, { ...deps, automatic: automatic(), sent })) || sent;
    }
    changed ||= JSON.stringify(getDraft(id)) !== before;
  }
  return changed;
}

async function sendOne(
  project: Project,
  row: OutreachDraftRow,
  deps: {
    now: () => number;
    findProject: (id: string) => Project | null | undefined;
    automatic: boolean;
    sent: boolean;
  },
): Promise<boolean> {
  const now = deps.now();
  const back = (detail: string) =>
    patchDraft(row.id, {
      ...{ state: 'drafted', approved_by: null, approved_for: null, detail },
      ...{ approved_account: null, approved_from: null },
    });
  // Also while it waits for another try.
  const lapse = lapseOf(project, row);
  if (lapse) {
    giveBack(row, lapse);
    return false;
  }
  // What a person allowed goes out during a pause. What nobody was asked about waits.
  if (row.approved_by === BY_SETTING && !deps.automatic) return false;
  if (deps.sent || now < row.retry_at) return false;
  const refused = sendRefusal(project, row, now);
  if (refused) {
    back(refused.message);
    return false;
  }
  let taken: ReturnType<typeof take> = null;
  try {
    taken = take(project, row, now);
  } catch {
    // The next look says why.
  }
  if (taken === 'over_limit') back(OVER_LIMIT);
  if (!taken || taken === 'over_limit') return false;
  inFlight.add(row.id);
  try {
    await deliver(project, taken, deps.now);
  } catch (err) {
    console.error(`[outreach] sending draft ${row.id} failed:`, err);
    unconfirmed(taken, MAYBE_SENT);
  } finally {
    inFlight.delete(row.id);
  }
  console.log(`[outreach] ${project.id}: ${OUTREACH_KIND_LABELS[row.kind]} ${row.id} was handled`);
  assertLaunchIsHere({ deps, project });
  return true;
}

// --- Replies ----------------------------------------------------------------

/**
 * Who answered a message of this project. Any answer ends it: whether it meant no is not
 * judged, and an answer from another address of that person closes that one too. Only the
 * threads the project started, in the mailbox they were sent from, while it is still the
 * owner's.
 */
export async function readReplies(project: Project, now: number): Promise<void> {
  const owner = outreachOwner(project);
  const mailbox = outreachPlatform.mailbox(owner);
  if (!owner || !mailbox.email || !mailbox.accountId || !mailbox.seesReplies) return;
  const due = listDrafts(project.id)
    .filter(
      (d) =>
        d.kind === 'message' &&
        d.thread_id &&
        !d.replied_at &&
        d.sent_from === mailbox.email &&
        now - (d.sent_at ?? 0) < REPLIES_FOR_MS &&
        now - (d.replies_read_at ?? 0) >= REPLIES_EVERY_MS,
    )
    .slice(0, 5);
  for (const draft of due) {
    patchDraft(draft.id, { replies_read_at: now });
    try {
      const from = await outreachPlatform.repliers({
        ...{ userId: owner, accountId: mailbox.accountId, email: mailbox.email },
        threadId: draft.thread_id!,
      });
      if (from.length === 0) continue;
      const { address, name } = targetOf(draft);
      for (const one of new Set([address!, ...from])) {
        optOut(project.id, { address: one, name }, now);
      }
      // A notice that it could not be delivered is no answer of a person.
      const bounced = from.every((a) => /^(?:mailer-daemon|postmaster)@/i.test(a));
      patchDraft(draft.id, {
        ...(bounced ? { result: 'It could not be delivered.' } : { replied_at: now }),
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.warn(`[outreach] ${project.id}: replies could not be read: ${why}`);
      return;
    }
  }
}

/** Test seam. */
export const __forgetInFlight = (): void => inFlight.clear();
