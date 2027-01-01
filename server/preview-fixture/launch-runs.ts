/**
 * Launches at different points (`launch-run.ts`), each in a project of its own:
 *
 *   - `approval`: supervised, planned, and waiting for the Owner to approve the plan, which
 *     has billing tickets where a Stripe account is connected (`billing-baseline.ts`). The
 *     Hub raises that request itself, also after a restart;
 *   - `deploy-approval`: built, with its first production deploy waiting for the Owner. The
 *     caller makes that deployment first;
 *   - `live`: self-running, done, with nothing that ever waited for a person;
 *   - `failed`: stopped because the planning agent asked a question three times. The Hub
 *     delivers the notice;
 *   - `paused` and `capped`: planned, with the start of the epic next, which a pause and
 *     a spend cap hold;
 *   - `no-repository`: at its first step for an hour, with a repository that nothing was
 *     committed to. A pause or a cap has held it for all but the first minutes. The caller
 *     brings both.
 *
 * Only the past is written here. From there on the Hub drives them as it does any launch.
 */
import { randomUUID } from 'node:crypto';
import {
  BILLING_BASELINE,
  billingWanted,
  isBillingItem,
  noteNoBilling,
} from '../billing/billing-baseline.js';
import { getDb } from '../db.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import {
  addDeploymentStep,
  createDeployment,
  ensureDeploymentEnvironment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
  updateDeploymentStepStatus,
} from '../deploy/deployment-store.js';
import { recordEpicStart } from '../epic-plan-approval.js';
import { launchPlanItems } from '../launch-plan-contract.js';
import { launchItemMark, leftOutMark } from '../launch-plan-items.js';
import { getActiveOrgId } from '../orgs.js';
import { isOutreachItem } from '../outreach-baseline.js';
import type { OutreachItemId } from '../outreach-site-store.js';
import {
  createLaunchRun,
  getLaunchRun,
  patchLaunchRun,
  patchLaunchStep,
} from '../launch-run-store.js';
import { HOST_CHECK, RELEASE_STEPS } from '../preview/production-release.js';
import { insertRelease } from '../preview/production-release-store.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { armEpicPhases } from '../unattended-epic-plan.js';
import { noteCompletedEpic } from '../product-owner-store.js';
import { seedNothingToDo } from './product-owner.js';
import type { Project } from '../types.js';
import { LAUNCH_FAILURES, LAUNCH_STEPS, type LaunchStepId } from '../../shared/utils/launchRun.js';

export type SeedLaunch =
  | 'approval'
  | 'deploy-approval'
  | 'live'
  | 'failed'
  | 'paused'
  | 'capped'
  | 'no-repository';

export const LAUNCH_EPIC = 'First version';
const DESCRIPTION =
  'A page where the neighbours of one street lend each other tools. Someone lists a drill, and someone else asks for it for the weekend.';
/** Each ticket with the items of the outreach baseline it delivers. */
const PHASES: Array<[phase: string, tickets: Array<[title: string, ...items: OutreachItemId[]]>]> =
  [
    ['A page that runs', [['Show the list of tools']]],
    ['Lending', [['List a tool'], ['Ask for a tool'], ['Invite a neighbour', 'invite_flow']]],
    [
      'Being found',
      [
        ['Explain the app on a landing page with sign-up', 'landing_page'],
        ['Give every public page a title and a description', 'page_descriptions'],
        ['Add a sitemap and a robots file', 'sitemap_robots'],
      ],
    ],
  ];
/** Only where a Stripe account is connected. One ticket per item of the billing baseline. */
const BILLING_PHASE = 'Getting paid';
const LEFT_OUT =
  'The tools of a street are shown only to its neighbours after signing in, so nobody creates a page that others can open.';
const MINUTE = 60_000;

type Send = <T>(method: 'GET' | 'POST', url: string, json?: unknown) => Promise<T>;

async function planEpic(send: Send, project: Project, merged: boolean) {
  const base = `/api/projects/${project.id}/board`;
  const key = { orgId: getActiveOrgId(), projectId: project.id };
  const withBilling = billingWanted(key);
  const { columns } = await send<{ columns: Array<{ id: string; name: string }> }>('GET', base);
  const columnId = columns.find((c) => c.name === (merged ? 'Done' : 'To Do'))!.id;
  const { id: epicId } = await send<{ id: string }>('POST', `${base}/epics`, {
    name: LAUNCH_EPIC,
    description: `${DESCRIPTION}\n\n**Left out**\n\n- ${leftOutMark('made_with_link')} ${LEFT_OUT}\n\n**Out of scope**\n\n- ${withBilling ? 'Deposits' : 'Payments'}`,
  });
  noteNoBilling(key, epicId);
  await send('POST', `${base}/spec-items`, {
    ...{ epicId, tag: 'stack', title: 'Which stack?', status: 'chosen' },
    decision: 'Node with server-rendered pages: the smallest thing that serves a list.',
  });
  const items = launchPlanItems({ project, description: DESCRIPTION, publicUrl: null });
  const markOf = (i: { id: string; title: string }) => `- ${i.title} (${launchItemMark(i.id)})`;
  const marks = items
    .filter((i) => i.kind === 'requirement')
    .filter((i) => !isOutreachItem(i.id) && !isBillingItem(i.id))
    .map(markOf);
  for (const [i, [name, tickets]] of PHASES.entries()) {
    const { id: phaseId } = await send<{ id: string }>('POST', `${base}/phases`, { epicId, name });
    for (const [title, ...delivers] of tickets) {
      const criteria = [
        '- It works in the browser',
        ...(i === 0 ? marks : []),
        ...items.filter((item) => (delivers as string[]).includes(item.id)).map(markOf),
      ];
      await send('POST', `${base}/cards`, {
        ...{ title, columnId, epicId, phaseId, priority: 'medium' },
        description: `In \`src/tools.js\`.\n\n## Acceptance criteria\n\n${criteria.join('\n')}`,
      });
    }
  }
  if (withBilling) {
    const { id: phaseId } = await send<{ id: string }>('POST', `${base}/phases`, {
      ...{ epicId, name: BILLING_PHASE },
    });
    for (const { id, title, text } of BILLING_BASELINE) {
      await send('POST', `${base}/cards`, {
        ...{ title, columnId, epicId, phaseId, priority: 'medium' },
        description: `In \`src/billing.js\`.\n\n${text}\n\n## Acceptance criteria\n\n- It works in the browser\n${markOf({ id, title })}`,
      });
    }
  }
  const { sessionId } = await send<{ sessionId: string }>(
    'POST',
    `${base}/epics/${epicId}/scope`,
    {},
  );
  armEpicPhases(epicId);
  return { epicId, sessionId };
}

/** The first production deploy, verified. `live` is the commit the app runs. */
function deployFirst(project: Project, live: string, now: number): string {
  const { id } = createDeployment({
    ...{ projectId: project.id, environment: 'production', ref: live, trigger: 'push' },
    triggeredBy: automaticWorkOwner(project),
    meta: { triggeredByEvent: 'launch', branch: 'main' },
  });
  ensureDeploymentEnvironment(project.id, 'production');
  for (const [i, name] of [
    RELEASE_STEPS.build,
    RELEASE_STEPS.health,
    RELEASE_STEPS.traffic,
  ].entries()) {
    const step = addDeploymentStep({ deploymentId: id, name, stepOrder: i + 1 });
    updateDeploymentStepStatus(step.id, 'success');
  }
  const deployment = updateDeploymentStatus(id, 'success')!;
  setEnvironmentCurrentRef(project.id, 'production', live, id);
  insertRelease({
    ...{ deploymentId: id, projectId: project.id, kind: 'deploy' },
    ...{ instanceId: `fixture-${project.id}`, watchedBy: 'host', finished: true },
  });
  startHealthCheck({
    ...{ deployment, from: null, rangeLinks: null, deployLog: '', now: now - 60 * MINUTE },
    health: { url: HOST_CHECK, status: 200, startTimeoutSeconds: 30, windowSeconds: 300 },
  });
  patchHealthCheck(id, {
    ...{ state: 'verified', finished: 1 },
    settled_at: new Date(now - 55 * MINUTE).toISOString(),
  });
  return id;
}

export async function seedLaunchRun(args: {
  send: Send;
  project: Project;
  kind: SeedLaunch;
  agentId: string;
  live: string;
  now?: number;
}): Promise<void> {
  const { send, project, kind, agentId, live, now = Date.now() } = args;
  const { id } = project;
  if (getLaunchRun(id)) return;
  const built = kind === 'live' || kind === 'deploy-approval';
  const unplanned = kind === 'failed' || kind === 'no-repository';
  const planned = unplanned ? null : await planEpic(send, project, built);

  // In one go: the Hub looks at launches every few seconds.
  getDb().transaction(() => {
    createLaunchRun(project, {
      description: DESCRIPTION,
      createdBy: automaticWorkOwner(project),
      now: now - (kind === 'no-repository' ? 60 : 90) * MINUTE,
    });
    if (kind === 'no-repository') {
      patchLaunchStep(id, 'plan', { active_ms: 3 * MINUTE });
      return;
    }
    if (!planned) {
      const question = 'Should people pay a deposit for a tool?';
      const at = now - 5 * MINUTE;
      patchLaunchStep(id, 'plan', {
        ...{ state: 'failed', reason: 'plan_asked', detail: question },
        ...{ attempts: 3, reason_at: at, ended_at: at },
      });
      patchLaunchRun(id, {
        ...{ state: 'failed', ended_at: at },
        notice: JSON.stringify({
          key: `launch_run:${randomUUID()}:failed`,
          title: `The launch of ${project.name} stopped`,
          body: `Plan the first epic: ${LAUNCH_FAILURES.plan_asked} ${question} An Admin or Owner can retry it.`,
        }),
      });
      return;
    }
    const { epicId, sessionId } = planned;
    const next: LaunchStepId | null =
      kind === 'live'
        ? null
        : kind === 'deploy-approval'
          ? 'deploy'
          : kind === 'approval'
            ? 'approve_plan'
            : 'start_epic';
    const over = next ? LAUNCH_STEPS.slice(0, LAUNCH_STEPS.indexOf(next)) : LAUNCH_STEPS;
    const deploymentId = kind === 'live' ? deployFirst(project, live, now) : null;
    for (const step of over) {
      patchLaunchStep(id, step, {
        state: step === 'approve_plan' ? 'skipped' : 'done',
        ...{ started_at: now - 80 * MINUTE, ended_at: now - 55 * MINUTE },
        ...(step === 'plan' && { session_id: sessionId }),
        ...((step === 'deploy' || step === 'verify') && { deployment_id: deploymentId }),
      });
    }
    if (kind === 'deploy-approval') {
      recordEpicStart(project, epicId, { agent: { agentId, sessionId } });
      const own = getDb()
        .prepare('SELECT MAX(rowid) FROM deployments WHERE project_id = ?')
        .pluck()
        .get(id) as number | null;
      if (own === null) throw new Error(`Preview fixture: ${id} has no deployment to wait for`);
      patchLaunchStep(id, 'deploy', { data: JSON.stringify({ after: own - 1 }) });
    }
    if (next) {
      patchLaunchStep(id, next, { state: 'running', started_at: now });
      patchLaunchRun(id, { epic_id: epicId, step: next });
      return;
    }
    recordEpicStart(project, epicId, { agent: { agentId, sessionId } });
    // Its product owner looked already, so that this one stays as it is.
    noteCompletedEpic(id, epicId, now - 55 * MINUTE);
    seedNothingToDo(id, now);
    patchLaunchRun(id, {
      ...{ epic_id: epicId, step: 'verify', state: 'done', ended_at: now - 55 * MINUTE },
    });
  })();
}
