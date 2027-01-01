/**
 * "Send without asking" and the list of actions that always wait for a person are one
 * thing: a kind of outreach goes out without asking exactly while it is off that list
 * (`always-ask-kinds.ts`). Announcements share the kind of those the app itself submits, so
 * that no two switches can say different things about the same mail.
 *
 * Only the person automatic work runs as may take one of these off, and a takeover puts
 * them back: the next person has not agreed to anything yet.
 */
import { APP_ANNOUNCEMENT, describeAlwaysAsk, registerAlwaysAskKind } from './always-ask-kinds.js';
import type { ProjectAutonomy } from '../shared/utils/projectAutonomy.js';
import {
  OUTREACH_SENDABLE,
  outreachSettings,
  type OutreachSendable,
} from '../shared/utils/outreach.js';

export const OUTREACH_MESSAGE = 'outreach_message';
export const OUTREACH_DIRECTORY = 'outreach_directory';

registerAlwaysAskKind(OUTREACH_MESSAGE, {
  label: 'Outreach message from your Gmail',
  description:
    'A message the outreach agent drafted to one named person, sent from the Gmail of the person this project runs as.',
  verb: 'send a message to',
  default: true,
});
registerAlwaysAskKind(OUTREACH_DIRECTORY, {
  label: 'Directory entry',
  description: 'Handing in an entry the outreach agent drafted for a directory.',
  verb: 'hand in an entry to',
  default: true,
});

export const ASK_KIND: Record<OutreachSendable, string> = {
  message: OUTREACH_MESSAGE,
  announcement: APP_ANNOUNCEMENT,
  directory: OUTREACH_DIRECTORY,
};
const KINDS: readonly string[] = OUTREACH_SENDABLE.map((kind) => ASK_KIND[kind]);

const askedFor = (autonomy: ProjectAutonomy): Set<string> =>
  new Set(describeAlwaysAsk(autonomy).flatMap((k) => (k.asks ? [k.kind] : [])));

/** Whether the project's list says to ask. Also answers while the option is off. */
export const asksBefore = (autonomy: ProjectAutonomy, kind: OutreachSendable): boolean =>
  askedFor(autonomy).has(ASK_KIND[kind]);

/**
 * Whether `next` uses the owner's name or mailbox for more than `before` did: a kind that
 * goes out without asking, a higher daily limit, another sender under the messages, or
 * another Gmail account they may leave from.
 */
export function letsOutreachOut(before: ProjectAutonomy, next: ProjectAutonomy): boolean {
  const [was, is] = [askedFor(before), askedFor(next)];
  const [old, now] = [outreachSettings(before.outreach), outreachSettings(next.outreach)];
  return (
    KINDS.some((kind) => was.has(kind) && !is.has(kind)) ||
    OUTREACH_SENDABLE.some((kind) => now.dailyLimits[kind] > old.dailyLimits[kind]) ||
    (!!next.outreach?.unaskedFrom &&
      next.outreach.unaskedFrom.accountId !== before.outreach?.unaskedFrom?.accountId) ||
    now.senderName !== old.senderName ||
    now.senderAddress !== old.senderAddress
  );
}

/** The stored option after one kind is switched. Nothing else on the list changes. */
export function withSendingWithoutAsking(
  autonomy: ProjectAutonomy,
  kind: OutreachSendable,
  withoutAsking: boolean,
): ProjectAutonomy {
  const id = ASK_KIND[kind];
  const without = (list: readonly string[] | undefined) => (list ?? []).filter((k) => k !== id);
  // Without a list every default kind is asked about, so one has to be there from now on.
  const listed = autonomy.alwaysAsk ?? [...askedFor(autonomy)];
  return {
    ...autonomy,
    alwaysAsk: withoutAsking ? without(listed) : [...without(listed), id],
    alwaysAskRemoved: withoutAsking
      ? [...without(autonomy.alwaysAskRemoved), id]
      : without(autonomy.alwaysAskRemoved),
  };
}

/** Somebody else is the owner now, and has allowed nothing. */
export const askAboutOutreachAgain = (autonomy: ProjectAutonomy): ProjectAutonomy =>
  OUTREACH_SENDABLE.reduce(
    (next, kind) => (asksBefore(next, kind) ? next : withSendingWithoutAsking(next, kind, false)),
    autonomy,
  );
