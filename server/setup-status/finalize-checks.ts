/**
 * Finalize checks. Ready: the default branch has a CI config that parses, or, when
 * it has none, the Hub stores one for the project, as Finalize itself resolves it.
 * Missing: neither, or only the scaffold's placeholder. Failing: the config is
 * invalid, or the last CI run of the default branch left jobs failing. Nothing but
 * CI on push writes that, so a project without it has no such evidence.
 */
import { withDbHandle } from '../db.js';
import { getServerCiConfig } from '../finalize/ci-config-store.js';
import { parseCiConfig } from '../finalize/ci-config.js';
import { STARTER_CI_PLACEHOLDER } from '../provisioning/stack-defaults.js';
import { readDefaultBranchHealth } from '../routes/finalize-default-branch-health.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

const CI_CONFIG = '.agent-hub/ci.yaml';

async function checkFinalizeChecks(ctx: SetupCheckContext): Promise<SetupCheckResult> {
  const { org, project } = ctx;
  const branch = await ctx.defaultBranch();
  const committed = await ctx.readDefaultBranchFile(CI_CONFIG);
  const yaml = committed ?? getServerCiConfig(org.stmts, project.id)?.yaml_text ?? null;
  if (yaml === null) {
    return {
      state: 'missing',
      reason: branch
        ? `There is no ${CI_CONFIG} on ${branch.branch ?? 'the default branch'}.`
        : 'The project has no repository with a default branch the Hub can read.',
    };
  }
  if (yaml.includes(STARTER_CI_PLACEHOLDER)) {
    return {
      state: 'missing',
      reason: `${CI_CONFIG} is still the placeholder the project was created with.`,
    };
  }
  const parsed = parseCiConfig(yaml);
  if (!parsed.ok) {
    return {
      state: 'failing',
      reason: `${CI_CONFIG} is not valid: ${parsed.error.message}`,
      setupHelps: true,
    };
  }
  const health = withDbHandle(org, () => readDefaultBranchHealth(org.db, project.id));
  if (health.state === 'red' || health.last_status === 'failed') {
    const jobs = [...new Set(health.failures.map((f) => f.job_id))].join(', ');
    return {
      state: 'failing',
      reason: `The last run on ${health.branch ?? 'the default branch'} failed${jobs ? `: ${jobs}` : ''}.`,
    };
  }
  const where = committed === null ? 'The CI config is stored on the Hub' : `${CI_CONFIG} is valid`;
  return {
    state: 'ready',
    reason:
      health.state === 'green'
        ? `${where}, and the last run on ${health.branch} passed.`
        : `${where}. No run on the default branch is on record.`,
  };
}

registerSetupItem({
  id: 'finalize_checks',
  label: 'Finalize checks',
  order: 10,
  check: checkFinalizeChecks,
  setupPath: 'finalize/setup-wizard',
  kind: 'finalize',
});
