/**
 * What happens to a draft after the agent wrote it. The agent has no part in this: a person
 * approves, or the owner lets a kind go out without asking, and the Hub sends.
 *
 *   drafted ─ a person approves, or the kind is off the always-ask list ─▶ approved ─▶ sent_by_hub
 *      │  └ a person sent it themselves ─▶ sent_by_person
 *      └ denied, or nobody answered for a day ─▶ declined
 *
 * A community post has no way from `drafted` to `approved`: {@link approveDraft} refuses it,
 * and {@link deliver} has no case for it.
 *
 * Everything that can forbid a draft is asked twice: when it is approved and right before it
 * leaves. `sending_at` is stored before anything can leave and cleared only when it surely
 * did not, so a crash or a lost answer never sends a second time. Whoever gets a message is
 * written down in the same step, and that row is unique.
 */
import {
  asksPersonFor,
  registerWaitingWork,
  reportUndelivered,
  requirePersonFor,
  settleWaitingWork,
} from './always-ask.js';
import { APPROVAL_DETAILS_MAX_CHARS } from './approval-requests.js';
import type { ApprovalRequest } from './approvals-store.js';
import { getDb } from './db.js';
import { assertLaunchIsHere } from './launch-run-org.js';
import { ASK_KIND } from './outreach-ask.js';
import {
  approvedNotSent,
  claimContact,
  communityPostsSince,
  contactOf,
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
import { automaticWorkRefusal } from './project-autonomy.js';
import { localAutomationOwner } from './session-ownership.js';
import type { Project } from './types.js';
import {
  OUTREACH_ERROR,
  OUTREACH_KIND_LABELS,
  isSendable,
  outreachSettings,
  type OutreachErrorCode,
  type OutreachForm,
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
export const BY_SETTING = 'setting';

export type OutreachResult = { ok: true } | { ok: false; code: OutreachErrorCode; message: string };
const refuse = (code: OutreachErrorCode, message: string): OutreachResult & { ok: false } => ({
  ...{ ok: false, code, message },
});

/** Whom automatic work runs as, whose mailbox messages leave from. */
export const outreachOwner = (project: Project): string | null =>
  project.autonomy?.ownerUserId ?? localAutomationOwner();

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
  return moveDraft(row, ['drafted', 'declined'], {
    ...{ state: 'approved', approved_by: by, approved_for: outreachOwner(project) },
    ...{ approval_id: null, detail: null, attempts: 0, retry_at: 0, decided_at: now },
  });
}

export function approveDraft(
  project: Project,
  row: OutreachDraftRow,
  by: string,
  now = Date.now(),
): OutreachResult {
  if (row.state !== 'drafted' && row.state !== 'declined') {
    return refuse(OUTREACH_ERROR.wrongState, 'This draft was approved or sent already.');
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
  opts: { neverContact?: boolean; now?: number } = {},
): OutreachResult {
  const now = opts.now ?? Date.now();
  // One that is approved can still be stopped until it is on its way.
  const moved = moveDraft(row, ['drafted', 'approved'], {
    ...{ state: 'declined', detail: 'A person said no.', approval_id: null, decided_at: now },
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
  now = Date.now(),
): OutreachResult {
  const moved = moveDraft(row, ['drafted', 'declined'], {
    ...{ state: 'sent_by_person', detail: null, approval_id: null },
    ...{ decided_at: now, sent_at: now },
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
 * the page it is from. What was approved or asked before is asked again.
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

function evidenceOf(project: Project, row: OutreachDraftRow): { target: string; text: string } {
  const target = targetOf(row);
  const name = project.name || project.id;
  switch (row.kind as OutreachSendable) {
    case 'message': {
      const from = outreachPlatform.mailbox(outreachOwner(project)).email;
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
          `Allowing this fills in the form at ${target.url} and hands it in. Your name and your Gmail address are the contact.`,
          `Why: ${row.reason}`,
          ...(formOf(row)?.fields ?? []).map((f) => `${f.label}: ${f.value}`),
        ].join('\n\n'),
      };
  }
}

/** Ask the owner, or approve it in their name while the kind goes out without asking. */
function askOrRelease(project: Project, row: OutreachDraftRow, now: number): void {
  const kind = row.kind as OutreachSendable;
  const owner = outreachOwner(project);
  const asks = asksPersonFor(project, ASK_KIND[kind]);
  // It was asked of somebody else, or need not be asked any more.
  if (row.approval_id && (!asks || row.asked_for !== owner)) {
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
  const { target, text: whole } = evidenceOf(project, row);
  const text =
    whole.length <= EVIDENCE_MAX
      ? whole
      : `${whole.slice(0, EVIDENCE_MAX)}...\n\nThis is not all of it. Read the whole draft on the Outreach page before you answer.`;
  const need = requirePersonFor(project, ASK_KIND[kind], {
    ...{ target, evidence: text, askedBy: 'the outreach agent', waiting: waitingFor(row) },
    route: `#/outreach${encodeURIComponent(`:${project.id}`)}`,
  });
  if (need.required) {
    patchDraft(row.id, { approval_id: need.approvalId, asked_for: owner, detail: null });
  }
}
/** Less than an approval holds, so that it can say that something is missing. */
const EVIDENCE_MAX = APPROVAL_DETAILS_MAX_CHARS - 250;
const LIMIT = 'The daily limit for sending without asking is reached.';
const OVER_LIMIT = `${LIMIT} It goes out on a later day, or when you approve it.`;

const SAID_NO = 'A person said no.';
const NO_ANSWER = 'Nobody answered within 24 hours, so it was not sent.';
const NOT_PASSED_ON = 'Agent Hub could not pass on the answer, so it was not sent.';

/** Hear what people answer. Call it once at boot. */
export function initOutreachApproval(deps: {
  findProject: (id: string) => Project | null;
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
  return registerWaitingWork(OUTREACH_WAITING_TYPE, {
    tell: (approval) => {
      const row = rowOf(approval);
      const project = approval.projectId ? deps.findProject(approval.projectId) : null;
      if (!row || !project?.autonomy || row.project_id !== project.id) return true;
      if (approval.status !== 'allowed') {
        decline(row, approval.resolution === 'timeout' ? NO_ANSWER : SAID_NO);
        return true;
      }
      // Asked of the person before a takeover, about another mailbox. It is asked anew.
      if (row.asked_for !== outreachOwner(project)) {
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
  });
}

// --- Sending ----------------------------------------------------------------

/** Drafts this process is sending now. Any other with `sending_at` was interrupted. */
const inFlight = new Set<string>();

const MAYBE_SENT =
  'Agent Hub lost the connection while it was sent, so it may have arrived. Look whether it did, and mark it as sent then. Agent Hub does not try it again.';

/** Nobody knows whether it left. Only a person can settle that. */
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
  const owner = outreachOwner(project);
  const mailbox = outreachPlatform.mailbox(owner);
  const target = targetOf(row);
  const done = (change: Partial<OutreachDraftRow>) =>
    patchDraft(row.id, { ...change, state: 'sent_by_hub', sent_at: now(), detail: null });
  switch (row.kind) {
    case 'message': {
      patchDraft(row.id, { sent_from: mailbox.email });
      const outcome = await outreachPlatform.sendMessage({
        ...{ userId: owner!, accountId: mailbox.accountId!, to: target.address! },
        ...{ subject: row.subject, text: fullTextOf(project, row) },
      });
      if (outcome.sent) {
        return done({ message_id: outcome.messageId, thread_id: outcome.threadId });
      }
      return outcome.sure
        ? notSent(row, `It was not sent: ${outcome.error}`, outcome.again, now())
        : leaveToPerson(row, MAYBE_SENT);
    }
    case 'directory': {
      const outcome = await outreachPlatform.submitEntry({
        ...{ id: row.id, url: target.url!, form: formOf(row)! },
        contact: { email: mailbox.email!, name: settingsOf(project).senderName },
      });
      if (outcome.submitted) return done({ result: outcome.result });
      return leaveToPerson(
        row,
        outcome.sure
          ? `${outcome.reason} Nothing was handed in. Hand it in yourself and mark it as sent.`
          : `${outcome.reason} Look whether it did, and mark it as sent then. Agent Hub does not try it again.`,
      );
    }
    case 'announcement': {
      const result = outreachPlatform.submitAnnouncement({
        ...{ project, subject: row.subject, text: row.body, allowedBy: row.approved_by! },
      });
      if (!result.ok) return notSent(row, `It was not sent: ${result.message}`, false, now());
      // The app's email says later how it went (`followAnnouncement`).
      return patchDraft(row.id, { announcement_id: result.id });
    }
  }
}

/** An announcement is on its way once the app's email has it. */
function followAnnouncement(row: OutreachDraftRow, now: number): void {
  const a = outreachPlatform.readAnnouncement(row.announcement_id!);
  if (a?.state === 'sent') {
    const people = `${a.sent} ${a.sent === 1 ? 'person' : 'people'}`;
    patchDraft(row.id, {
      ...{ state: 'sent_by_hub', sent_at: now, result: `Sent to ${people}.`, detail: null },
    });
  } else if (!a || ['denied', 'stopped', 'failed'].includes(a.state)) {
    const why = a?.detail ?? "The app's email does not know it any more.";
    // Part of it may have gone out.
    if (!a || a.sent > 0) leaveToPerson(row, `It was not sent to everybody: ${why}`);
    else {
      patchDraft(row.id, { announcement_id: null });
      notSent(row, `It was not sent: ${why}`, false, now);
    }
  }
}

/** Why an approval does not hold any more, or null. */
function approvalLapsed(project: Project, row: OutreachDraftRow): string | null {
  // Only the mailbox of whoever agreed to it.
  if (row.approved_for !== outreachOwner(project)) {
    return 'Someone else took over this project, so it has to be approved again.';
  }
  return row.approved_by === BY_SETTING &&
    asksPersonFor(project, ASK_KIND[row.kind as OutreachSendable])
    ? 'This kind is asked about again.'
    : null;
}

/**
 * One look at the drafts of a project: ask about new ones, and send at most one approved
 * message, entry or announcement. Turned off, the project sends only what a person approved.
 */
export async function moveDrafts(
  project: Project,
  deps: { now: () => number; findProject: (id: string) => Project | null | undefined },
): Promise<boolean> {
  const { enabled } = project.autonomy!;
  const automatic = enabled && !automaticWorkRefusal(project, 'outreach', 'send');
  let changed = false;
  let sent = false;
  for (const { id } of undecidedDrafts(project.id)) {
    const row = getDraft(id);
    if (!row || inFlight.has(id)) continue;
    const now = deps.now();
    const before = JSON.stringify(row);
    if (row.state === 'drafted') {
      if (automatic && !row.person_only) askOrRelease(project, row, now);
    } else if (row.state === 'approved') {
      if (row.announcement_id) followAnnouncement(row, now);
      else if (row.sending_at) leaveToPerson(row, MAYBE_SENT);
      else sent = (await sendOne(project, row, { ...deps, automatic, sent })) || sent;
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
    patchDraft(row.id, { state: 'drafted', approved_by: null, approved_for: null, detail });
  const lapsed = approvalLapsed(project, row);
  if (lapsed) {
    back(lapsed);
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
    leaveToPerson(taken, MAYBE_SENT);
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
