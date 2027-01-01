/**
 * The Google account outreach goes out from, and the one the owner was shown when they let
 * messages go out without asking. That permission is for the account they saw. Once it is
 * another one, messages are back on the always-ask list until the owner turns it on again.
 */
import { asksBefore, withSendingWithoutAsking } from './outreach-ask.js';
import { outreachPlatform } from './outreach-platform.js';
import { localAutomationOwner } from './session-ownership.js';
import type { Project } from './types.js';
import type { OutreachSendable } from '../shared/utils/outreach.js';
import type { ProjectAutonomy } from '../shared/utils/projectAutonomy.js';

export interface SendingAccount {
  accountId: string;
  email: string;
}

/** Whom automatic work runs as, whose mailbox messages leave from. */
export const outreachOwner = (project: Project): string | null =>
  project.autonomy?.ownerUserId ?? localAutomationOwner();

/** The account as it is now, or null while none can send. */
export function sendingAccount(project: Project): SendingAccount | null {
  const { accountId, email } = outreachPlatform.mailbox(outreachOwner(project));
  return accountId && email ? { accountId, email } : null;
}

/** An announcement goes out through the app's own email and has nothing to do with Gmail. */
export const usesGmail = (kind: OutreachSendable): boolean => kind !== 'announcement';

/**
 * `next` with the account the owner sees now, where they let messages go out without asking.
 * `confirmed`: a person answered it just now, also when that changes nothing on the list.
 */
export function withUnaskedAccount(
  project: Project,
  next: ProjectAutonomy,
  confirmed = false,
): ProjectAutonomy {
  const asks = asksBefore(next, 'message');
  if (!confirmed && asks === asksBefore(project.autonomy!, 'message')) return next;
  const { unaskedFrom: _before, ...outreach } = next.outreach ?? {};
  const account = asks ? null : sendingAccount(project);
  return { ...next, outreach: { ...outreach, ...(account && { unaskedFrom: account }) } };
}

const fits = (autonomy: ProjectAutonomy, account: SendingAccount | null): boolean =>
  !!account && autonomy.outreach?.unaskedFrom?.accountId === account.accountId;

/** Whether the owner let messages go out from the account that would be used now. */
export const messagesMayGoUnasked = (project: Project): boolean =>
  !!project.autonomy &&
  !asksBefore(project.autonomy, 'message') &&
  fits(project.autonomy, sendingAccount(project));

/** The option with messages asked about again, when the account is not the one that was shown. */
export function afterAccountChange(project: Project): ProjectAutonomy | null {
  const { autonomy } = project;
  if (!autonomy || asksBefore(autonomy, 'message')) return null;
  const account = sendingAccount(project);
  // None at all sends nothing, and the same one can come back.
  return account && !fits(autonomy, account)
    ? withSendingWithoutAsking(autonomy, 'message', false)
    : null;
}

/** Why that permission ended by itself, until the owner answers it either way. */
export function unaskedLapse(project: Project): string | null {
  const { autonomy } = project;
  const shown = autonomy?.outreach?.unaskedFrom;
  const account = sendingAccount(project);
  if (!autonomy || !account || fits(autonomy, account)) return null;
  if (!shown && asksBefore(autonomy, 'message')) return null;
  return `${shown ? `It was turned on for ${shown.email}. ` : ''}Messages would go out from ${account.email} now, so each one is asked about until you turn it on again.`;
}
