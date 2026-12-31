/**
 * Sessions the Hub started for work nobody is there to answer: unattended setups, and the
 * session that plans the epic of a launch. `chat.ts` asks here, and hands over each end of
 * a turn.
 */
import { endLaunchPlanningTurn } from './launch-run-plan.js';
import { launchPlannedIn } from './launch-run-store.js';
import {
  endUnattendedSetupTurn,
  openUnattendedSetup,
  type UnattendedSetupTurn,
} from './unattended-setup.js';

export const isUnattendedSession = (sessionId: string): boolean =>
  openUnattendedSetup(sessionId) !== null || launchPlannedIn(sessionId) !== null;

/** Never rejects. */
export async function endUnattendedTurn(turn: UnattendedSetupTurn): Promise<void> {
  try {
    endLaunchPlanningTurn(turn);
  } catch (err) {
    console.error(`[launch] ending the turn of session ${turn.sessionId} failed:`, err);
  }
  await endUnattendedSetupTurn(turn);
}
