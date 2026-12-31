/**
 * The last steps of a launch: hosting and database, the first deploy, and its check.
 *
 * The deploy is the same as after a merge, so approvals, the always-ask list and the
 * health check work as for any other. A deploy the person cancelled or denied ends the
 * launch until it is retried. One nobody answered for a day is asked for again.
 */
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { getLaunchStep, patchLaunchStep } from './launch-run-store.js';
import {
  act,
  done,
  fail,
  wait,
  type LaunchStep,
  type Outcome,
  type StepContext,
} from './launch-run-types.js';
import { assertLaunchIsHere } from './launch-run-org.js';
import { held } from './launch-run-steps.js';
import { automaticWorkRefusal } from './project-autonomy.js';

interface DatabaseStepData {
  /** The supervisor's own count of failures when the launch last counted them. */
  failures?: number;
}

/** From a retry on only new failures count, whatever the supervisor had counted before. */
export const databaseStepData = (failures: number): string =>
  JSON.stringify({ failures } satisfies DatabaseStepData);

const production: LaunchStep = {
  look({ deps, project, step }) {
    const { platform } = deps;
    const problem = platform.hostingProblem();
    if (problem) return wait('hosting_off', { detail: problem });
    if (!platform.publicUrl(project.id)) {
      return wait('hosting_off', { detail: 'The app could not be given a public address.' });
    }
    const { state, detail, failures } = platform.readDatabase(project.id);
    if (state === 'ready') return done();
    if (state === 'waiting') return wait('creating_database', { detail });
    if (state === 'failed') {
      const { failures: before = 0 } = JSON.parse(step.data) as DatabaseStepData;
      // Its supervisor goes on trying meanwhile, also while nobody looks here. Each of its
      // failures is one attempt. It begins at zero again once a database was made.
      const count = failures < before ? failures : failures - before;
      if (count === 0) return wait('creating_database', { detail });
      return fail('database_failed', `failures:${failures}`, detail, {
        count,
        data: databaseStepData(failures),
      });
    }
    return act(() => {
      const made = platform.ensureDatabase(project);
      return made.ok
        ? wait('creating_database')
        : wait('hosting_off', { detail: made.message, about: made.reason });
    });
  },
};

interface DeployStepData {
  /** Deployments up to this mark are not of this attempt. */
  after?: number;
}

async function requestDeploy(ctx: StepContext): Promise<Outcome> {
  const { deps, project, step, now } = ctx;
  const { platform } = deps;
  const tip = await defaultBranchCommit(project);
  assertLaunchIsHere(ctx);
  if (!tip)
    return fail('deploy_refused', `no-commit:${now}`, 'The default branch is not readable.');
  if (platform.isLive(project.id, tip.headSha)) {
    const { counted } = step;
    if (counted && platform.healthOf(counted)?.state === 'unhealthy') {
      return fail(
        'app_unhealthy',
        counted,
        'The version that failed its check is still the newest one, so deploying it again would change nothing. Merge a fix first.',
        { final: true },
      );
    }
    // Somebody started the app by hand.
    return done();
  }
  // First, so that after a restart in between the deployment is known as the launch's own.
  const data: DeployStepData = { after: platform.lastDeployment(project.id) };
  patchLaunchStep(project.id, 'deploy', { data: JSON.stringify(data) });
  const asked = platform.requestDeploy(project, { sha: tip.headSha, branch: tip.branch });
  if (asked.ok) return wait('deploy_queued');
  const refused = automaticWorkRefusal(project, 'deploy', 'launch');
  return refused && asked.reason === refused
    ? held(project, refused)
    : fail('deploy_refused', `refused:${now}`, asked.message);
}

const deploy: LaunchStep = {
  look(ctx) {
    const { deps, project, step } = ctx;
    const { platform } = deps;
    const { after } = JSON.parse(step.data) as DeployStepData;
    const d = after === undefined ? null : platform.deploymentAfter(project.id, after);
    if (d && d.id !== step.counted) {
      const links = { deploymentId: d.id };
      switch (d.status) {
        case 'success':
          return done(links);
        case 'awaiting_approval':
          return wait('deploy_approval', { links });
        case 'pending':
        case 'running':
          return wait('deploying', { links });
        case 'cancelled': {
          const answer = platform.approvalOf(d.id);
          // Waiting for a person is no failure, however long it takes.
          if (answer === 'timeout') break;
          return answer === 'deny'
            ? fail('deploy_denied', d.id, null, { final: true, links })
            : fail('deploy_cancelled', d.id, d.error, { final: true, links });
        }
        default:
          return fail('deploy_failed', d.id, d.error, { links });
      }
    }
    if (platform.deployQueued(project.id)) return wait('deploy_queued');
    return act(() => requestDeploy(ctx));
  },
};

const verify: LaunchStep = {
  look({ deps, project, step, now }) {
    const { platform } = deps;
    const { deployment_id: deployed, data } = getLaunchStep(project.id, 'deploy');
    const { after } = JSON.parse(data) as DeployStepData;
    // A person may have deployed again since. That version is the one visitors get.
    const newest = after === undefined ? null : platform.deploymentAfter(project.id, after);
    const id = newest?.status === 'success' ? newest.id : deployed;
    const links = { deploymentId: id };
    const health = id ? platform.healthOf(id) : null;
    if (health?.state === 'verified') return done(links);
    if (health?.state === 'checking') return wait('verifying', { links });
    if (health?.state === 'unhealthy') {
      return fail('app_unhealthy', id!, health.detail, { back: 'deploy', links });
    }
    // Without a check of its own, such as when the option was off for a while, or a
    // person started the app by hand.
    if (platform.hostSaysHealthy(project.id, now)) return done(links);
    const unverified = () =>
      fail('not_verified', `unverified:${step.started_at}`, null, { back: 'deploy', links });
    return wait('verifying', { links, limit: { ms: VERIFY_LIMIT_MS, then: unverified } });
  },
};

/** For an app without a check of its own to be healthy for a window. */
export const VERIFY_LIMIT_MS = 30 * 60_000;

export const LIVE_STEPS = { production, deploy, verify };
