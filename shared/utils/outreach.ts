/**
 * The outreach agent of a self-running project: it drafts how people hear of the app. The
 * shapes of `/api/projects/:projectId/outreach`, its settings (`autonomy.outreach`), and
 * the words the server, web and mobile use. The server decides and sends
 * (`server/outreach.ts`, `server/outreach-send.ts`).
 */
export const OUTREACH_AGENT_ROLE = 'outreach';

/** To the notification fan-out, when the owner has to know that no drafts came out. */
export const OUTREACH_EVENT = 'outreach_updated';

export const OUTREACH_KINDS = ['community_post', 'message', 'directory', 'announcement'] as const;
export type OutreachKind = (typeof OUTREACH_KINDS)[number];

/** What the Hub can send. A community post is always sent by a person. */
export const OUTREACH_SENDABLE = ['message', 'announcement', 'directory'] as const;
export type OutreachSendable = (typeof OUTREACH_SENDABLE)[number];

export const isSendable = (kind: OutreachKind): kind is OutreachSendable =>
  (OUTREACH_SENDABLE as readonly string[]).includes(kind);

export const OUTREACH_KIND_LABELS: Record<OutreachKind, string> = {
  community_post: 'Community post',
  message: 'Message',
  directory: 'Directory entry',
  announcement: 'Announcement',
};

export const OUTREACH_STATES = [
  'drafted',
  'approved',
  'sent_by_person',
  'sent_by_hub',
  /** Agent Hub tried and cannot tell whether it arrived. It is never tried again by itself. */
  'unconfirmed',
  'declined',
] as const;
export type OutreachState = (typeof OUTREACH_STATES)[number];

export const OUTREACH_STATE_LABELS: Record<OutreachState, string> = {
  drafted: 'Drafted',
  approved: 'Approved, about to be sent',
  sent_by_person: 'Sent by a person',
  sent_by_hub: 'Sent by Agent Hub',
  unconfirmed: 'Tried, not confirmed',
  declined: 'Declined',
};

/**
 * Why an approval does not count any more. The draft is back to `drafted` then, and only a
 * person's new answer sends it, also where the kind goes out without asking.
 */
export const OUTREACH_LAPSES = {
  taken_over: 'Someone else took over the project',
  asked_again: 'This kind is asked about again',
  account_changed: 'The Gmail account changed',
  held: 'Automatic work is stopped',
  daily_limit: 'The daily limit is reached',
  refused: 'A rule forbids it now',
} as const;
export type OutreachLapseCode = keyof typeof OUTREACH_LAPSES;
export interface OutreachLapse {
  code: OutreachLapseCode;
  /** In full sentences, with the accounts where it is about them. */
  text: string;
}

/** Most of a kind that go out in one UTC day without anybody being asked. */
export const OUTREACH_DAILY_LIMITS = {
  message: { min: 1, max: 100, default: 20 },
  announcement: { min: 1, max: 5, default: 1 },
  directory: { min: 1, max: 20, default: 3 },
} as const satisfies Record<OutreachSendable, { min: number; max: number; default: number }>;

/** Of what a person writes when they decline. */
export const OUTREACH_DECLINE_REASON_MAX = 500;
export const OUTREACH_SENT_URL_MAX = 2000;
export const OUTREACH_EVERY_DAYS = { min: 0, max: 90, default: 7 } as const;
export const OUTREACH_SENDER_NAME_MAX = 100;
export const OUTREACH_SENDER_ADDRESS_MAX = 300;

/** As stored in `autonomy.outreach`. What is left out has its default. */
export interface StoredOutreachSettings {
  /** Days without a run after which it runs again. 0: only after an epic ships. */
  everyDays?: number;
  dailyLimits?: Partial<Record<OutreachSendable, number>>;
  /** Who every message says it is from. Nothing is sent until both are there. */
  senderName?: string;
  senderAddress?: string;
  /**
   * The Gmail account the owner was shown when they let messages go out without asking.
   * With another one, or without this, they are asked about again.
   */
  unaskedFrom?: { accountId: string; email: string };
}

export interface OutreachSettings {
  everyDays: number;
  dailyLimits: Record<OutreachSendable, number>;
  senderName: string;
  senderAddress: string;
}

const inRange = (
  value: number | undefined,
  { min, max, default: fallback }: { min: number; max: number; default: number },
): number => (Number.isInteger(value) && value! >= min && value! <= max ? value! : fallback);

/** The stored settings with defaults. Anything out of range reads as the default. */
export function outreachSettings(
  stored: StoredOutreachSettings | null | undefined,
): OutreachSettings {
  return {
    everyDays: inRange(stored?.everyDays, OUTREACH_EVERY_DAYS),
    dailyLimits: {
      message: inRange(stored?.dailyLimits?.message, OUTREACH_DAILY_LIMITS.message),
      announcement: inRange(stored?.dailyLimits?.announcement, OUTREACH_DAILY_LIMITS.announcement),
      directory: inRange(stored?.dailyLimits?.directory, OUTREACH_DAILY_LIMITS.directory),
    },
    senderName: stored?.senderName?.trim() ?? '',
    senderAddress: stored?.senderAddress?.trim() ?? '',
  };
}

/** What one draft is aimed at. Which fields there are depends on the kind. */
export interface OutreachTarget {
  /** The person, community or directory. "Signed-up users" for an announcement. */
  name: string;
  /** Where a community post goes, or the directory's own submission form. */
  url?: string;
  /** Message: the one address it goes to. */
  address?: string;
  /** Message: the public page the address is on. */
  sourceUrl?: string;
}

/** One field of a directory's form. */
export interface OutreachFormField {
  selector: string;
  label: string;
  value: string;
}
export interface OutreachForm {
  fields: OutreachFormField[];
  submit: string;
}

/** Filled in by the Hub when a directory form is submitted, so that the agent never has them. */
export const OUTREACH_FORM_PLACEHOLDERS = {
  email: '{{contact_email}}',
  name: '{{contact_name}}',
} as const;

export interface OutreachRules {
  /** Quoted from the community, word for word. */
  quotes: string[];
  url: string;
  /** Agent Hub found them on that page. Null: it did not look, as on a social platform. */
  found: boolean | null;
}

export const OUTREACH_HOLDS = {
  project_held: 'Automatic work on the project is stopped.',
  launch: 'The first version is still being launched.',
  no_address: 'The app has no public address yet, so there is nothing to link to.',
  engine:
    'The outreach agent runs on Claude Code only, because there Agent Hub can take every tool away that could send something. Choose Claude Code for it on the Agents page.',
  week_limit: 'It has written as many drafts this week as it may.',
  too_many_waiting: 'Many drafts wait for an answer. It writes more once some are decided.',
  not_due: 'It runs when an epic ships, or when the time is up.',
} as const;
export type OutreachHold = keyof typeof OUTREACH_HOLDS;

export const OUTREACH_RUN_STATES = ['drafting', 'done', 'nothing', 'failed'] as const;
export type OutreachRunState = (typeof OUTREACH_RUN_STATES)[number];
export const OUTREACH_RUN_LABELS: Record<OutreachRunState, string> = {
  drafting: 'Writing drafts',
  done: 'Wrote drafts',
  nothing: 'Nothing worth writing',
  failed: 'No usable drafts',
};

/** What Agent Hub does when a person approves the draft. */
export interface OutreachOnApproval {
  /** `send`: Agent Hub sends it. `copy`: a person sends it. `none`: nothing is left to do. */
  action: 'send' | 'copy' | 'none';
  text: string;
  /** Why Agent Hub does not send it, when it does not. */
  code: OutreachErrorCode | null;
}

/** What a person has to do: answer a draft, or look whether something arrived. */
export const OUTREACH_ATTENTION = ['answer', 'check'] as const;
export type OutreachAttention = (typeof OUTREACH_ATTENTION)[number];

export interface OutreachCounts {
  /** Every draft in the state `drafted`, whoever has to do something about it, if anybody. */
  drafted: number;
  /** Drafts that wait for the answer of this caller, so without those that go out by themselves. */
  toAnswer: number;
  /** Unconfirmed ones this caller has to look for. */
  toCheck: number;
  /** `toAnswer` and `toCheck` together: the count in the navigation. */
  needsAttention: number;
}

export interface OutreachDraftWire {
  id: string;
  kind: OutreachKind;
  state: OutreachState;
  /** For a client that does not know the state. */
  stateLabel: string;
  /** Counts up with each edit. Send it along with an approval. */
  revision: number;
  target: OutreachTarget;
  /** Why this target, and why now. */
  reason: string;
  /** Community post: the rules of the community. */
  rules: OutreachRules | null;
  subject: string;
  /** What the agent wrote, or a person changed it to. */
  text: string;
  /** Exactly what goes out, with the lines Agent Hub adds to a message. */
  fullText: string;
  form: OutreachForm | null;
  /** The campaign of every link in it. */
  campaign: string;
  onApproval: OutreachOnApproval;
  /** Why it was not sent, or what to know before answering. */
  detail: string | null;
  /** It was approved before, and why that does not count any more. Null once it is approved anew. */
  lapse: OutreachLapse | null;
  /** The Gmail account it would go out from, or went out from. */
  sendsFrom: string | null;
  /** Stands for all that would leave, sender included. Send it along with an approval. */
  fingerprint: string;
  /** Announcement that was not sent: how many people get it as of now. Null: not known. */
  recipients: number | null;
  /** The request in the approvals list, while one waits. */
  approvalId: string | null;
  /** Whether this caller may approve, edit or decline it. */
  canDecide: boolean;
  /** What this caller has to do with it, or null. */
  attention: OutreachAttention | null;
  result: {
    sentAt: string | null;
    /** Gmail's id of the message. */
    messageId: string | null;
    announcementId: string | null;
    /** What the directory said, or how many people an announcement reached. */
    text: string | null;
    repliedAt: string | null;
    /** Where a person says it can be seen. */
    url: string | null;
    /** Visits its links brought in the last 30 days, and sign-ups among them. Null: not counted. */
    visits: number | null;
    signUps: number | null;
  };
  /** Approved without anybody being asked. */
  withoutAsking: boolean;
  createdAt: string;
  decidedAt: string | null;
}

export interface OutreachKindWire {
  kind: OutreachSendable;
  label: string;
  sendWithoutAsking: boolean;
  dailyLimit: number;
  sentToday: number;
  /** What to know before turning on "send without asking". */
  note: string;
  /** Why sending without asking ended by itself until the owner turns it on again. */
  lapsed: string | null;
}

export interface OutreachWire {
  projectId: string;
  settings: {
    everyDays: number;
    senderName: string;
    senderAddress: string;
    kinds: OutreachKindWire[];
  };
  /** An Admin, as a person: the schedule, the sender and the limits. */
  canChange: boolean;
  /** Only the person automatic work runs as may turn on "send without asking". */
  canSendWithoutAsking: boolean;
  gmail: {
    /** The account messages go out from. */
    email: string | null;
    /** Why no message can be sent, or null. */
    problem: string | null;
    /** Whether Agent Hub can see that somebody answered. */
    seesReplies: boolean;
  };
  hold: { code: OutreachHold; text: string } | null;
  nextRunAt: string | null;
  runs: Array<{
    id: string;
    trigger: 'epic_completed' | 'schedule';
    state: OutreachRunState;
    sessionId: string | null;
    drafts: number;
    refused: number;
    reason: string | null;
    createdAt: string;
    endedAt: string | null;
  }>;
  counts: OutreachCounts;
  /** Newest first. */
  drafts: OutreachDraftWire[];
}

export const OUTREACH_ERROR = {
  notFound: 'outreach_draft_not_found',
  requiresPerson: 'outreach_requires_person',
  requiresOwner: 'outreach_requires_owner',
  changed: 'outreach_draft_changed',
  wrongState: 'outreach_wrong_state',
  refused: 'outreach_refused',
  personSends: 'outreach_person_sends',
  noGmail: 'outreach_no_gmail',
  noSender: 'outreach_no_sender',
  noEmail: 'outreach_no_app_email',
  messagedBefore: 'outreach_messaged_before',
  optedOut: 'outreach_opted_out',
  accountChanged: 'outreach_account_changed',
} as const;
export type OutreachErrorCode = (typeof OUTREACH_ERROR)[keyof typeof OUTREACH_ERROR];

export const OUTREACH_COPY = {
  title: 'Outreach',
  hint: 'An agent drafts how people hear of the app. Nothing it writes leaves Agent Hub before you approve it, unless you turn that off for a kind.',
  sendWithoutAsking: 'Send without asking',
  dailyLimit: 'Most per day (UTC) without asking',
  senderName: 'Your name or company in messages',
  senderAddress: 'Postal address in messages',
  senderHint:
    'Every message says who it is from and where to reach you by post. No message is sent until both are filled in.',
  everyDays: 'Run again after days',
  everyDaysHint: 'It also runs after each epic ships. 0 for only then.',
  seesNoReplies:
    'Agent Hub may not read this mailbox, so it cannot show who answered. Nobody gets a second message either way.',
} as const;

/** Beside the switch of each kind. It is no legal advice and must not read like a promise. */
export const OUTREACH_KIND_NOTES: Record<OutreachSendable, string> = {
  message:
    'These are commercial messages to people who did not ask for them, sent from your Gmail in your name. Which rules apply depends on who and where each person is, and Agent Hub cannot know that. In the EU, and for sole traders in the UK, you may need consent before you write at all. In the US the message needs your postal address, an honest subject and a way to opt out. Agent Hub adds those lines and writes to nobody twice, but that does not make a message lawful. If you turn this on, you are responsible for every message it sends.',
  announcement:
    'This covers every announcement to people who agreed to news from the app, also the ones the app itself asks to send. Each has an unsubscribe link. You are responsible for what they say. The daily limit counts those of the outreach agent.',
  directory:
    'Agent Hub fills in the form of the directory with your name and email address. It stops at a sign-in, a payment or a CAPTCHA. You are responsible for keeping to the terms of each directory.',
};
