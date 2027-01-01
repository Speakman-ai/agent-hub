/**
 * The Gmail that outreach messages go out from. Without it they stay drafts to copy, and
 * everything else works, so this is missing and never failing. The app's own mail has
 * nothing to do with it (`app-email.ts`).
 */
import { outreachPlatform } from '../outreach-platform.js';
import { outreachOwner } from '../outreach-account.js';
import { registerSetupItem } from '../setup-status-registry.js';
import { outreachSettings } from '../../shared/utils/outreach.js';

registerSetupItem({
  id: 'outreach_gmail',
  label: 'Gmail for outreach',
  order: 67,
  check: ({ project }) => {
    const { email, problem } = outreachPlatform.mailbox(outreachOwner(project));
    const { senderName, senderAddress } = outreachSettings(project.autonomy?.outreach);
    // No setup session can help: only the person can sign in and say where they live.
    const missing = (reason: string) => ({ state: 'missing' as const, reason, setupHelps: false });
    if (problem) {
      return missing(`${problem} Until then outreach messages stay drafts to copy.`);
    }
    if (!senderName || !senderAddress) {
      return missing(
        `${email} is connected, but the outreach settings do not say who messages are from. They need a name and a postal address.`,
      );
    }
    return { state: 'ready', reason: `Approved outreach messages go out from ${email}.` };
  },
});
