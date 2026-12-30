/**
 * QA readiness. Ready: what QA needs is there and the last readiness check that
 * counts for the default branch reached "Testable". Missing: something it needs is
 * not there, or it was never checked. Failing: that check did not get there, or a
 * test account was refused since. A check that could not finish says nothing.
 *
 * Whether Finalize QA is switched on is not part of the state, only of the reason.
 */
import { withDbHandle } from '../db.js';
import { readFinalizeQaSetup } from '../finalize/qa-setup.js';
import { loadQaReadiness } from '../qa-readiness.js';
import { qaSetupState } from '../qa-setup-turn-on.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';
import { finalizeQaMode } from '../../shared/utils/finalizeQa.js';
import { QA_READINESS_LEVEL_LABELS } from '../../shared/utils/qaReadiness.js';

async function checkQaReadiness(ctx: SetupCheckContext): Promise<SetupCheckResult> {
  const { org, project } = ctx;
  const { notApplicable, turnOn } = withDbHandle(org, () => qaSetupState(project.id));
  if (notApplicable) {
    return {
      state: 'not_needed',
      reason: `QA does not apply to this project. ${notApplicable.reason}`,
    };
  }
  const { setup } = await readFinalizeQaSetup(project, await ctx.defaultBranch(), org);
  const state = await loadQaReadiness(org, project);
  if (!state.result && ctx.record('qa')?.reason === 'not_applicable') {
    return { state: 'not_needed', reason: 'Setup found nothing in this project for QA to test.' };
  }
  const gap = setup.gaps[0];
  if (gap) return { state: 'missing', reason: gap.message };
  if (!state.result) return { state: 'missing', reason: state.gap!.message };
  const changed = state.outOfDate ? ' The setup changed since, so check it again.' : '';
  if (!state.canTurnOn) {
    return { state: 'failing', reason: `${state.gap!.message}${changed}`, setupHelps: true };
  }
  const refused = state.brokenLogins?.[0];
  if (refused) {
    return {
      state: 'failing',
      reason: `The test account ${refused.label} can no longer sign in. ${refused.detail}`,
      setupHelps: true,
    };
  }
  const result = `The last readiness check reached "${QA_READINESS_LEVEL_LABELS[state.level!]}".`;
  let off = '';
  if (finalizeQaMode(project.finalizeQa) === 'off') {
    if (!turnOn) off = ' QA in Finalize is turned off.';
    else if (turnOn.status === 'failed') {
      off = ` QA in Finalize was not turned on: ${turnOn.message ?? ''}`;
    } else off = ' QA in Finalize turns on once the setup change is merged.';
  }
  return { state: 'ready', reason: `${result}${changed}${off}` };
}

registerSetupItem({
  id: 'qa_readiness',
  label: 'QA readiness',
  order: 30,
  check: checkQaReadiness,
  setupPath: 'qa-setup/wizard',
  kind: 'qa',
});
