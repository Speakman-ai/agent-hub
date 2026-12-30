/**
 * Dev server. Its config is a project setting. Ready: one is saved. Missing: none
 * is. Failing: the last readiness check of the default branch could not start the
 * app with the config there is now.
 *
 * A preview that failed in a session is no evidence: it ran that session's code.
 * What an unattended run saved while it is open is not counted either, because it
 * is put back when the run stops.
 */
import { isDevServerConfigured } from '../dev-server-config.js';
import { readFinalizeQaSetup } from '../finalize/qa-setup.js';
import { loadQaReadiness } from '../qa-readiness.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';
import { settledPrEnv } from '../unattended-setup.js';

async function checkDevServer(ctx: SetupCheckContext): Promise<SetupCheckResult> {
  const { org, project } = ctx;
  const devServer = settledPrEnv(project, org)?.devServer;
  if (!isDevServerConfigured(devServer)) {
    return ctx.record('dev_server')?.reason === 'not_applicable'
      ? { state: 'not_needed', reason: 'Setup found nothing in this project to start.' }
      : { state: 'missing', reason: 'No command that starts the app is saved.' };
  }
  const command = `The app is started with "${String(devServer!.startCommand).trim()}"`;
  const { setup } = await readFinalizeQaSetup(project, await ctx.defaultBranch(), org);
  // With a preview stack, QA starts that instead.
  if (setup.environment !== 'dev_server') return { state: 'ready', reason: `${command}.` };
  const { result, outOfDate } = await loadQaReadiness(org, project);
  const boot = outOfDate ? undefined : result?.checks.find((c) => c.id === 'boot');
  if (boot?.status === 'failed') {
    return {
      state: 'failing',
      reason: `The app did not start at the last readiness check. ${boot.detail}`,
      setupHelps: true,
    };
  }
  return {
    state: 'ready',
    reason:
      boot?.status === 'passed'
        ? `${command}, which worked at the last readiness check.`
        : `${command}. No readiness check has tried it as it is now.`,
  };
}

registerSetupItem({
  id: 'dev_server',
  label: 'Dev server',
  order: 20,
  check: checkDevServer,
  setupPath: 'dev-server/setup-wizard',
  kind: 'dev_server',
});
