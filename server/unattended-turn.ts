/**
 * Sessions the Hub started for work nobody is there to answer: unattended setups, and the
 * sessions that plan the epic of a launch or the next one of a product owner, and the runs
 * of an outreach agent. `chat.ts` asks here, and hands over each end of
 * a turn.
 */
import { endLaunchPlanningTurn } from './launch-run-plan.js';
import { currentDbHandle } from './db.js';
import { launchPlannedIn } from './launch-run-store.js';
import { outreachRunIn } from './outreach-drafts-store.js';
import { endOutreachTurn } from './outreach.js';
import { endProductPlanningTurn } from './product-owner.js';
import { productPlannedIn } from './product-owner-store.js';
import { runInOrg, type OrgContext } from './org-context.js';
import {
  endUnattendedSetupTurn,
  openUnattendedSetup,
  type UnattendedSetupTurn,
} from './unattended-setup.js';

/** It plans an epic, and the Hub decides about the plan. */
export const isUnattendedPlanning = (sessionId: string): boolean =>
  launchPlannedIn(sessionId) !== null || productPlannedIn(sessionId) !== null;

export const isUnattendedSession = (sessionId: string): boolean =>
  openUnattendedSetup(sessionId) !== null ||
  isUnattendedPlanning(sessionId) ||
  outreachRunIn(sessionId) !== null;

/**
 * Never rejects. `org` is the one the turn began in: a turn lasts long enough for another
 * to become active, and the setup or plan is not found there. Null when it began on a
 * project without the self-running option, which has neither.
 */
export async function endUnattendedTurn(
  turn: UnattendedSetupTurn,
  org: OrgContext | null,
): Promise<void> {
  for (const end of [endLaunchPlanningTurn, endProductPlanningTurn, endOutreachTurn]) {
    try {
      if (org) runInOrg(org, () => end(turn));
      else end(turn);
    } catch (err) {
      console.error(`[planning] ending the turn of session ${turn.sessionId} failed:`, err);
    }
  }
  await endUnattendedSetupTurn(turn, org?.handle ?? currentDbHandle());
}
