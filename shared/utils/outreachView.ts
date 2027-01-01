/**
 * What the Outreach page shows and offers, the same on web and mobile. Drafts, states and
 * reasons are the server's; here is only which of its routes make sense for a draft, so that
 * nobody is offered what the server would refuse.
 */
import { countText } from './operationsReport.js';
import {
  OUTREACH_DAILY_LIMITS,
  OUTREACH_ERROR,
  OUTREACH_EVERY_DAYS,
  OUTREACH_FORM_PLACEHOLDERS,
  OUTREACH_KINDS,
  OUTREACH_RUN_LABELS,
  OUTREACH_SENDABLE,
  OUTREACH_STATE_LABELS,
  type OutreachCounts,
  type OutreachDraftWire,
  type OutreachKind,
  type OutreachSendable,
  type OutreachWire,
} from './outreach.js';

/** Only a project created with the self-running option has outreach, also while it is off. */
export const hasOutreach = (project: { autonomy?: unknown } | null | undefined): boolean =>
  !!project?.autonomy;

export const waitingTitle = (count: number): string =>
  `${countText(count, 'outreach draft')} ${count === 1 ? 'waits' : 'wait'} for an answer`;
/** About the ones in the state `unconfirmed`. */
export const checkTitle = (count: number): string =>
  count === 1
    ? '1 was tried and not confirmed: look whether it arrived'
    : `${count} were tried and not confirmed: look whether they arrived`;
/** What the count in the navigation is made of. */
export const attentionTitle = ({ toAnswer, toCheck, needsAttention }: OutreachCounts): string =>
  `${countText(needsAttention, 'outreach item')} ${needsAttention === 1 ? 'needs' : 'need'} your attention: ${[
    ...(toAnswer > 0 ? [`${countText(toAnswer, 'draft')} to answer`] : []),
    ...(toCheck > 0 ? [`${toCheck} unconfirmed to check`] : []),
  ].join(' and ')}`;
/** The same on the page, as a sentence for each, and how many are drafted where that differs. */
export const attentionLines = ({ drafted, toAnswer, toCheck }: OutreachCounts): string[] => [
  ...(toAnswer + toCheck === 0 ? [OUTREACH_VIEW_COPY.nothingWaits] : []),
  ...(toAnswer > 0 ? [`${waitingTitle(toAnswer)}.`] : []),
  ...(toCheck > 0 ? [`${checkTitle(toCheck)}.`] : []),
  ...(drafted > toAnswer
    ? [`Drafted in all: ${drafted}, with those that need no answer from you.`]
    : []),
];

export const OUTREACH_GROUP_TITLES: Record<OutreachKind, string> = {
  community_post: 'Community posts',
  message: 'Messages',
  directory: 'Directory entries',
  announcement: 'Announcements',
};
const COUNTED: Record<OutreachSendable, [one: string, many: string]> = {
  message: ['message', 'messages'],
  announcement: ['announcement', 'announcements'],
  directory: ['directory entry', 'directory entries'],
};

export const OUTREACH_VIEW_COPY = {
  failed: 'The drafts could not be loaded.',
  retry: 'Try again',
  loading: 'Loading…',
  none: 'There are no drafts yet.',
  nothingWaits: 'Nothing waits for you.',
  kindEmpty: 'None yet.',
  reason: 'Why',
  rules: 'Rules of the community',
  rulesPage: 'Page with the rules',
  rulesUnchecked: 'Agent Hub did not check these on the page. Read the rules there yourself.',
  subject: 'Subject',
  text: 'Text',
  wholeMessage: 'The whole message, with the lines Agent Hub adds',
  form: 'What is filled in',
  formHint: `Agent Hub fills in ${OUTREACH_FORM_PLACEHOLDERS.email} and ${OUTREACH_FORM_PLACEHOLDERS.name} itself.`,
  addressFrom: 'The address is from',
  sendsFrom: 'Gmail account',
  recipients: 'Goes to',
  recipientsUnknown: 'Everybody who agreed to news from the app. How many is not known now.',
  onApproval: 'When you approve',
  cannotSend: 'Agent Hub does not send this one',
  communitySends:
    'You post this one yourself. Copy the text, open the community, and mark it as sent here.',
  openTarget: 'Open',
  writeMail: 'Open in your mail program',
  edit: 'Edit',
  save: 'Save',
  saving: 'Saving…',
  cancel: 'Cancel',
  approve: 'Approve and send',
  decline: 'Decline',
  declineReason: 'Why not? The agent reads this before it writes again.',
  neverContact: 'Never write to this person',
  copy: 'Copy the text',
  copyWhole: 'Copy with the sender lines',
  copied: 'Copied',
  copyFailed: 'It could not be copied. Select the text and copy it yourself.',
  markSent: 'I sent it myself',
  sentDay: 'Sent on',
  sentDayFormat: 'Sent on (YYYY-MM-DD)',
  sentUrl: 'Link to the post (optional)',
  confirmSent: 'Mark as sent',
  sentLink: 'Open what was sent',
  withoutAsking: 'Nobody was asked about it.',
  show: 'Show the draft',
  hide: 'Hide the draft',
  approveAll: 'Approve all',
  approveAllYes: 'Approve and send them',
  approveAllEditing: 'Save or cancel your open changes first.',
  settings: 'Sending and schedule',
  settingsOwner:
    'Only the person this project runs as sees and changes what follows, because it goes out in their name.',
  waitsForApproval:
    'This is not on yet: it waits for an approval. Look in your inbox under approvals.',
  gmail: 'Messages go out from',
} as const;

const isKnownState = (state: string): state is keyof typeof OUTREACH_STATE_LABELS =>
  Object.hasOwn(OUTREACH_STATE_LABELS, state);

/** The server's own words, so that a state this app does not know can still be read. */
export const draftStateLabel = (draft: Pick<OutreachDraftWire, 'state' | 'stateLabel'>): string =>
  draft.stateLabel ||
  (isKnownState(draft.state) ? OUTREACH_STATE_LABELS[draft.state] : draft.state);

export const isSent = ({ state }: Pick<OutreachDraftWire, 'state'>): boolean =>
  state === 'sent_by_hub' || state === 'sent_by_person';
/** Nothing is left to happen with it. One in an unknown state stays with the open ones. */
export const isAnswered = (draft: Pick<OutreachDraftWire, 'state'>): boolean =>
  isSent(draft) || draft.state === 'declined';

export interface DraftActions {
  edit: boolean;
  approve: boolean;
  decline: boolean;
  copy: boolean;
  markSent: boolean;
}
const NO_ACTIONS: DraftActions = {
  ...{ edit: false, approve: false, decline: false, copy: false, markSent: false },
};

/** What the server takes from this person for this draft. Nothing in a state not known here. */
export function draftActions(draft: OutreachDraftWire): DraftActions {
  const { state, kind, onApproval } = draft;
  if (!draft.canDecide) return NO_ACTIONS;
  if (state === 'approved') {
    // The app's email has the announcement already.
    return { ...NO_ACTIONS, decline: draft.result.announcementId === null };
  }
  // It may have arrived, and only a person who looked can say so.
  if (state === 'unconfirmed') return { ...NO_ACTIONS, decline: true, markSent: true };
  if (state !== 'drafted' && state !== 'declined') return NO_ACTIONS;
  const { code } = onApproval;
  /** This person must not hear from the project, so nothing here helps to write to them. */
  const closed = code === OUTREACH_ERROR.optedOut || code === OUTREACH_ERROR.messagedBefore;
  const own = !closed && code !== OUTREACH_ERROR.refused;
  return {
    edit: !closed,
    approve: onApproval.action === 'send',
    decline: state === 'drafted',
    // Nobody but the app can mail its users.
    copy: own && kind !== 'announcement',
    markSent: own && (kind !== 'announcement' || code === OUTREACH_ERROR.personSends),
  };
}

export interface DraftGroup {
  kind: OutreachKind;
  title: string;
  /** Waiting, or on its way. Newest first. */
  open: OutreachDraftWire[];
  /** Sent or declined. The latest answer first. */
  answered: OutreachDraftWire[];
}
export const ANSWERED_SHOWN = 5;

export function draftGroups(drafts: readonly OutreachDraftWire[]): DraftGroup[] {
  const when = (d: OutreachDraftWire) => d.decidedAt ?? d.createdAt;
  return OUTREACH_KINDS.map((kind) => {
    const own = drafts.filter((d) => d.kind === kind);
    return {
      ...{ kind, title: OUTREACH_GROUP_TITLES[kind] },
      open: own.filter((d) => !isAnswered(d)),
      answered: own.filter(isAnswered).sort((a, b) => when(b).localeCompare(when(a))),
    };
  });
}

const isWeb = (url: string | undefined): url is string => !!url && /^https?:\/\//i.test(url);
/** An address of a draft as something to open, or null when it is no web address. */
export const webLink = (url: string | null | undefined): string | null =>
  isWeb(url ?? undefined) ? url! : null;

/** Where a person sends it: the community, the form, or a new mail. */
export function targetLink(draft: OutreachDraftWire): { href: string; label: string } | null {
  const { kind, target, subject } = draft;
  if (kind === 'message') {
    return draftActions(draft).copy && target.address
      ? {
          href: `mailto:${target.address}?subject=${encodeURIComponent(subject)}`,
          label: OUTREACH_VIEW_COPY.writeMail,
        }
      : null;
  }
  return isWeb(target.url)
    ? { href: target.url, label: `${OUTREACH_VIEW_COPY.openTarget} ${target.name}` }
    : null;
}

export const targetName = ({ target }: Pick<OutreachDraftWire, 'target'>): string =>
  target.address ? `${target.name} <${target.address}>` : target.name;

/** What is in each field when the Hub hands the form in. */
export const formRows = (
  draft: Pick<OutreachDraftWire, 'form' | 'sendsFrom'>,
  senderName: string,
): Array<{ label: string; value: string }> =>
  (draft.form?.fields ?? []).map(({ label, value }) => ({
    label,
    value: value
      .replaceAll(
        OUTREACH_FORM_PLACEHOLDERS.email,
        draft.sendsFrom ?? OUTREACH_FORM_PLACEHOLDERS.email,
      )
      .replaceAll(OUTREACH_FORM_PLACEHOLDERS.name, senderName || OUTREACH_FORM_PLACEHOLDERS.name),
  }));

/** The values typed for a form, with one of them changed. */
export const withValue = (values: readonly string[], at: number, value: string): string[] =>
  values.map((old, i) => (i === at ? value : old));

/** What a person takes along to hand in or send it themselves, exactly as it was edited. */
export const copyText = (draft: OutreachDraftWire, senderName: string): string =>
  draft.kind === 'directory'
    ? formRows(draft, senderName)
        .map(({ label, value }) => `${label}: ${value}`)
        .join('\n')
    : draft.text;

/** Of a message that was not sent: a declined one can still be approved. */
export const hasAddedLines = (draft: OutreachDraftWire): boolean =>
  draft.kind === 'message' && !isSent(draft);
/** A message as the Hub would send it, until it was sent. Then it is what was written. */
export const shownText = (draft: OutreachDraftWire): string =>
  hasAddedLines(draft) ? draft.fullText : draft.text;

/** Said once: the server repeats the reason where an approval would send nothing. */
export const draftDetail = (draft: OutreachDraftWire): string | null =>
  draft.detail === draft.onApproval.text || draft.detail === draft.lapse?.text
    ? null
    : draft.detail;
/** It was approved once. Only a new answer sends it, whatever the switches say. */
export const lapseText = ({ state, lapse }: OutreachDraftWire): string | null =>
  state === 'drafted' && lapse
    ? `It was approved before, and that does not count any more. ${lapse.text}`
    : null;
/** A person has something to do with it. */
export const needsPerson = ({ attention }: Pick<OutreachDraftWire, 'attention'>): boolean =>
  !!attention;

export function whatNow(draft: OutreachDraftWire): string {
  const { kind, state, onApproval } = draft;
  if (state === 'unconfirmed') return onApproval.text;
  if (kind === 'community_post') return OUTREACH_VIEW_COPY.communitySends;
  const { onApproval: sends, cannotSend } = OUTREACH_VIEW_COPY;
  return `${onApproval.action === 'send' ? sends : cannotSend}: ${onApproval.text}`;
}

export function recipientsText(draft: Pick<OutreachDraftWire, 'recipients'>): string {
  return typeof draft.recipients === 'number'
    ? `${countText(draft.recipients, 'person', 'people')} who agreed to news from the app`
    : OUTREACH_VIEW_COPY.recipientsUnknown;
}

/** What became of one that was sent. Unknown is said, and never shown as zero. */
export function broughtText({
  visits,
  signUps,
}: Pick<OutreachDraftWire['result'], 'visits' | 'signUps'>): string {
  if (typeof visits !== 'number') return 'How many visits its links brought is unknown.';
  const signedUp =
    signUps === null ? 'an unknown number of sign-ups' : countText(signUps, 'sign-up');
  return visits === 0
    ? 'Its links brought no visits in the last 30 days.'
    : `Its links brought ${countText(visits, 'visit')} and ${signedUp} in the last 30 days.`;
}

/** What the agent is doing, or why it writes nothing now, and when it runs next. */
export function runText({ hold, runs, nextRunAt }: OutreachWire): string {
  const [last] = runs;
  return [
    last?.state === 'drafting'
      ? `${OUTREACH_RUN_LABELS.drafting}.`
      : last?.reason
        ? `Last run: ${OUTREACH_RUN_LABELS[last.state].toLowerCase()}. ${last.reason}`
        : null,
    hold?.text,
    nextRunAt && `The next run is on ${dayOf(nextRunAt)} at the latest.`,
  ]
    .filter(Boolean)
    .join(' ');
}

const pad = (n: number): string => String(n).padStart(2, '0');
/** The day where the person is, as `YYYY-MM-DD`. */
export const localDay = (at: Date = new Date()): string =>
  `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
export const dayOf = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** That day as a moment: now for today, and noon for an earlier one. Null when it is no day. */
export function sentMoment(day: string, now: Date = new Date()): string | null {
  const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim()) ?? [];
  if (!y) return null;
  const noon = new Date(Number(y), Number(m) - 1, Number(d), 12);
  if (localDay(noon) !== day.trim() || localDay(noon) > localDay(now)) return null;
  return (localDay(noon) === localDay(now) ? now : noon).toISOString();
}
export const SENT_DAY_PROBLEM = 'Give a day until today, as YYYY-MM-DD.';
export const SENT_URL_PROBLEM = 'The link has to start with https:// or http://.';

// --- Approve all ------------------------------------------------------------

/** What "Approve all" covers: what waits and the Hub can send. Never a community post. */
export const approvable = (drafts: readonly OutreachDraftWire[]): OutreachDraftWire[] =>
  drafts.filter((d) => d.state === 'drafted' && draftActions(d).approve);

const list = (parts: readonly string[]): string =>
  parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

/** "This sends 2 messages and 1 announcement. Messages go out from me@example.com." */
export function approveAllQuestion(drafts: readonly OutreachDraftWire[]): string {
  const count = (kind: OutreachSendable) => drafts.filter((d) => d.kind === kind).length;
  const counts = OUTREACH_SENDABLE.flatMap((kind) =>
    count(kind) > 0 ? [countText(count(kind), ...COUNTED[kind])] : [],
  );
  const from = drafts.find((d) => d.kind === 'message')?.sendsFrom;
  return [
    `This sends ${list(counts)}.`,
    ...(from ? [`Messages go out from the Gmail account ${from}.`] : []),
    'Community posts are not part of it, and neither is anything that is written from now on.',
  ].join(' ');
}

export interface ApproveAllOutcome {
  approved: number;
  asked: number;
  failed: Array<{ id: string; name: string; why: string }>;
}
export const approveAllResult = ({ approved, asked }: ApproveAllOutcome): string =>
  approved === asked
    ? `${countText(asked, 'draft')} approved.`
    : `${approved} of ${countText(asked, 'draft')} approved.`;

// --- Settings ---------------------------------------------------------------

/** What then leaves with nobody looking at it. Beside the switch, on or off. */
export function unaskedText(
  kind: OutreachSendable,
  limit: number | null,
  gmail: string | null,
): string {
  const account = gmail
    ? `your Gmail account ${gmail}`
    : 'your Gmail account, once one is connected';
  const upTo = limit === null ? '' : `up to ${countText(limit, ...COUNTED[kind])} a day `;
  const go = limit === 1 ? 'goes' : 'go';
  const what =
    kind === 'message'
      ? `${upTo || 'messages '}${go} out from ${account}`
      : kind === 'announcement'
        ? `${upTo || 'announcements '}${go} out through the app's email to everybody who agreed to news from it`
        : `${upTo || 'directory entries '}${limit === 1 ? 'is' : 'are'} handed in with your name and ${account} as the contact`;
  return `When this is on, ${what}, and nobody reads them first. Who is contacted is your responsibility.`;
}

export interface OutreachSettingsForm {
  everyDays: string;
  senderName: string;
  senderAddress: string;
  kinds: Record<OutreachSendable, { on: boolean; limit: string }>;
}

export function settingsForm({ settings }: Pick<OutreachWire, 'settings'>): OutreachSettingsForm {
  const of = (kind: OutreachSendable) => {
    const k = settings.kinds.find((one) => one.kind === kind);
    return { on: k?.sendWithoutAsking ?? false, limit: String(k?.dailyLimit ?? '') };
  };
  return {
    ...{ everyDays: String(settings.everyDays), senderName: settings.senderName },
    senderAddress: settings.senderAddress,
    kinds: {
      ...{ message: of('message'), announcement: of('announcement'), directory: of('directory') },
    },
  };
}

/** The body of `PUT /outreach/settings`. */
export interface OutreachSettingsPatch {
  everyDays?: number;
  senderName?: string;
  senderAddress?: string;
  dailyLimits?: Partial<Record<OutreachSendable, number>>;
  sendWithoutAsking?: Partial<Record<OutreachSendable, boolean>>;
}

const whole = (text: string, { min, max }: { min: number; max: number }): number | null => {
  const value = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return value >= min && value <= max ? value : null;
};
export const limitOf = (kind: OutreachSendable, text: string): number | null =>
  whole(text, OUTREACH_DAILY_LIMITS[kind]);

/** What changed, as the server takes it, or why it cannot be saved. */
export function settingsPatch(
  before: OutreachSettingsForm,
  after: OutreachSettingsForm,
): { patch: OutreachSettingsPatch } | { error: string } {
  const patch: OutreachSettingsPatch = {};
  if (after.everyDays.trim() !== before.everyDays) {
    const days = whole(after.everyDays, OUTREACH_EVERY_DAYS);
    if (days === null) {
      return { error: `Give a number of days from 0 to ${OUTREACH_EVERY_DAYS.max}.` };
    }
    patch.everyDays = days;
  }
  for (const key of ['senderName', 'senderAddress'] as const) {
    if (after[key].trim() !== before[key]) patch[key] = after[key].trim();
  }
  for (const kind of OUTREACH_SENDABLE) {
    const [was, is] = [before.kinds[kind], after.kinds[kind]];
    if (is.limit.trim() !== was.limit) {
      const limit = limitOf(kind, is.limit);
      const { min, max } = OUTREACH_DAILY_LIMITS[kind];
      if (limit === null) {
        return { error: `${OUTREACH_GROUP_TITLES[kind]}: give a number from ${min} to ${max}.` };
      }
      patch.dailyLimits = { ...patch.dailyLimits, [kind]: limit };
    }
    if (is.on !== was.on) patch.sendWithoutAsking = { ...patch.sendWithoutAsking, [kind]: is.on };
  }
  return { patch };
}
