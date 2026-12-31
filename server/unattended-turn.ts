/**
 * Sessions the Hub started for work nobody is there to answer: unattended setups, and the
 * session that plans the epic of a launch. `chat.ts` asks here, and hands over each end of
 * a turn.
 */
import { endLaunchPlanningTurn } from './launch-run-plan.js';
import { currentDbHandle } from './db.js';
import { launchPlannedIn } from './launch-run-store.js';
import { runInOrg, type OrgContext } from './org-context.js';
import {
  endUnattendedSetupTurn,
  openUnattendedSetup,
  type UnattendedSetupTurn,
} from './unattended-setup.js';

export const isUnattendedSession = (sessionId: string): boolean =>
  openUnattendedSetup(sessionId) !== null || launchPlannedIn(sessionId) !== null;

/**
 * Never rejects. `org` is the one the turn began in: a turn lasts long enough for another
 * to become active, and the setup or launch is not found there. Null when it began on a
 * project without the self-running option, which has neither.
 */
export async function endUnattendedTurn(
  turn: UnattendedSetupTurn,
  org: OrgContext | null,
): Promise<void> {
  try {
    if (org) runInOrg(org, () => endLaunchPlanningTurn(turn));
    else endLaunchPlanningTurn(turn);
  } catch (err) {
    console.error(`[launch] ending the turn of session ${turn.sessionId} failed:`, err);
  }
  await endUnattendedSetupTurn(turn, org?.handle ?? currentDbHandle());
}
