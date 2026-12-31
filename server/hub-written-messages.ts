/**
 * Tells the user messages the Hub wrote from those a person sent.
 *
 * Schedules, wakes and briefs start turns with a message of role `user`, and only
 * projects with the self-running option mark the ones of a person
 * (`message-person.ts`). For the rest, the opening words of the Hub's own messages
 * are all there is. The test builds each of them with the code that sends it.
 */
import { HUB_RELAY_WAKE_HEADING } from '../shared/utils/hubRelay.js';

const OPENINGS: ReadonlyArray<string | RegExp> = [
  'Scheduled poller check-in (run ',
  'Background command progress check-in.',
  /^(A background shell|\d+ background shells) you started (has|have) finished\. Agent Hub woke/,
  'QA readiness check ended (commit ',
  'The server restarted while you were working.',
  '**Message from the epic manager** (epic "',
  '## Epic manager wake-up: ',
  '## Epic manager ruling: ',
  '# Epic brief: ',
  HUB_RELAY_WAKE_HEADING,
  /^New review on PR #\d+: \*\*.+\*\* requested changes\./,
  // The answer to an approval request, which counts as an approval.
  /^A person (allowed|denied) `[^`]*` on .*, which you asked for earlier\./,
  /^Nobody answered your request for `[^`]*` on /,
];

/** How much of a message `isHubWrittenMessage` needs, except of a card brief. */
export const HUB_WRITTEN_HEAD_CHARS = 1000;
export const CARD_BRIEF_OPENING = '# Task: ';
const CARD_BRIEF_LINK = /\*\*This session is (already )?linked to kanban card /;

export function isHubWrittenMessage(content: string): boolean {
  if (content.startsWith(CARD_BRIEF_OPENING)) return CARD_BRIEF_LINK.test(content);
  return OPENINGS.some((opening) =>
    typeof opening === 'string' ? content.startsWith(opening) : opening.test(content),
  );
}
