/**
 * What waits for a person on a self-running project, and cannot be made in the
 * browser here: deploy schedules and merge triggers never fire in a preview, and
 * nobody can wait a day. Each goes through the code the real event runs.
 */
import path from 'node:path';
import { MAX_TELL_TRIES, sweepWaitingApprovals } from '../always-ask.js';
import { leaveRequestToSession, runApprovalAction, WAITING_SESSION } from '../always-ask-agent.js';
import { APPROVAL_TIMEOUT_MS } from '../approval-requests.js';
import {
  findPendingWaiting,
  saveApprovalRule,
  settleApprovalRequest,
  type ApprovalRequest,
} from '../approvals-store.js';
import { getOrCreateBrowserProfile } from '../browser-profiles-store.js';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { loadDeployConfig } from '../deploy/deploy-config.js';
import { DEPLOYMENT_WAITING_TYPE, triggerDeployment } from '../deploy/deploy-orchestrator.js';
import { runScheduledDeployment } from '../deploy/deploy-schedule-ticker.js';
import { loadEffectiveDeployConfig } from '../deploy/deploy-settings-store.js';
import { buildDeployOrchestratorDeps } from '../deploy/deploy-trigger-hook.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import { getSchedule } from '../deploy/deployment-schedule-store.js';
import { AGENT_HUB_SESSION_ID_HEADER } from '../kanban-caller-session.js';
import { markMessageFromPerson } from '../message-person.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { activeServerProfileKey } from '../server-profile-scope.js';
import { setSessionOwner } from '../session-ownership.js';
import type { BroadcastFn } from '../types.js';

/** Sends a request as the Owner and throws unless it succeeded. */
export type Send = <T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  json?: unknown,
  headers?: Record<string, string>,
) => Promise<T>;

/** What asked for the one production deploy of a seeded project. */
export type SeedDeploy =
  | 'agent'
  | 'schedule'
  | 'merge'
  | 'merge-unanswered'
  | 'merge-undelivered'
  | 'merge-held';

/** Which session asks to send something, and what became of the request. */
export type SeedSend =
  | 'hub'
  | 'offline-computer'
  | 'undelivered'
  | 'expired'
  | 'session-gone'
  | 'after-switch'
  | 'other-organization';

export const OTHER_ORGANIZATION = { id: 'second-organization', name: 'Second organization' };

/** Through the switch route, so nothing may be running yet: a turn would go on in the wrong one. */
export async function inOtherOrganization<T>(send: Send, work: () => T | Promise<T>): Promise<T> {
  const home = getActiveOrgId();
  await send('POST', '/api/orgs', OTHER_ORGANIZATION);
  await send('POST', `/api/orgs/${OTHER_ORGANIZATION.id}/switch`);
  try {
    return await work();
  } finally {
    await send('POST', `/api/orgs/${home}/switch`);
  }
}

/** Whether an agent of this project asked for something, in whichever organization it is. */
export function askedBefore(projectId: string): boolean {
  return !!getOrgsDb()
    .prepare('SELECT 1 FROM approval_requests WHERE project_id = ?')
    .get(projectId);
}

async function newSession(send: Send, agentId: string, name: string): Promise<string> {
  return (await send<{ id: string }>('POST', `/api/agents/${agentId}/sessions`, { name })).id;
}

/** What `maybeRunDeployTriggers` does for a merge; it does nothing in a second Hub. */
async function deployAsMerge(projectId: string, broadcast: BroadcastFn): Promise<string> {
  const project = findProject(projectId)!;
  const checkout = await prepareDeploymentCheckout({ project, ref: 'main' });
  const { id } = await triggerDeployment(
    {
      projectId,
      environment: 'production',
      ref: checkout.resolvedRef,
      worktreePath: checkout.worktreePath,
      config: await loadEffectiveDeployConfig(project, () =>
        loadDeployConfig(path.join(checkout.worktreePath, '.agent-hub', 'deploy.yaml')),
      ),
      trigger: 'push',
      triggeredBy: automaticWorkOwner(project),
      meta: { triggeredByEvent: 'merge', branch: 'main' },
      deferRun: true,
      cleanupWorktreeOnTerminal: true,
    },
    buildDeployOrchestratorDeps({
      broadcast,
      config,
      findProject,
      prepareCheckout: prepareDeploymentCheckout,
    }),
  );
  return id;
}

function askedFor(waiting: { type: string; ref: string }) {
  const approval = findPendingWaiting({ waiting });
  if (!approval) throw new Error(`Preview fixture: ${waiting.type} ${waiting.ref} did not ask`);
  return approval;
}

/** Make the request a day and an hour old, and let the sweep deny it. */
async function leaveUnanswered(waiting: { type: string; ref: string }): Promise<void> {
  const approval = askedFor(waiting);
  const age = APPROVAL_TIMEOUT_MS + 60 * 60 * 1000;
  getOrgsDb()
    .prepare(
      `UPDATE approval_requests
          SET requested_at = requested_at - @age, expires_at = expires_at - @age
        WHERE id = @id`,
    )
    .run({ age, id: approval.id });
  getOrgsDb()
    .prepare('UPDATE notifications SET created_at = ? WHERE source_key = ?')
    .run(new Date(approval.requestedAt - age).toISOString(), `approval_requested:${approval.id}`);
  if (waiting.type === DEPLOYMENT_WAITING_TYPE) {
    getDb()
      .prepare("UPDATE deployments SET created_at = datetime(created_at, '-25 hours') WHERE id = ?")
      .run(waiting.ref);
  }
  await sweepWaitingApprovals();
}

/** The person asked allowed it, and what waited has not heard so. */
function allowUntold(approval: ApprovalRequest): void {
  settleApprovalRequest(approval.id, {
    status: 'allowed',
    resolution: 'allow_once',
    resolvedBy: approval.userId,
  });
}

/** The Owner allowed it, every try to pass that on failed, and the sweep ends what waited. */
async function leaveUndelivered(waiting: { type: string; ref: string }): Promise<void> {
  const approval = askedFor(waiting);
  // Failures first: a sweep in between would pass the answer on.
  getOrgsDb()
    .prepare('UPDATE approval_requests SET tell_failures = ? WHERE id = ?')
    .run(MAX_TELL_TRIES, approval.id);
  allowUntold(approval);
  await sweepWaitingApprovals();
}

/** One production deploy to an environment that needs no approval of its own. */
export async function seedProductionDeploy(opts: {
  send: Send;
  broadcast: BroadcastFn;
  projectId: string;
  agentId: string;
  by: SeedDeploy;
}): Promise<void> {
  const { send, broadcast, projectId, agentId, by } = opts;
  const base = `/api/projects/${projectId}`;
  const { deployments } = await send<{ deployments: unknown[] }>('GET', `${base}/deployments`);
  if (deployments.length > 0) return;
  await send('PUT', `${base}/deploy/settings`, {
    environments: {
      production: {
        approval: false,
        'runs-on': 'host',
        steps: [{ name: 'Publish the start page', run: 'echo published' }],
      },
    },
  });
  if (by === 'agent') {
    const sessionId = await newSession(send, agentId, 'Ship the start page');
    await send(
      'POST',
      `${base}/deployments`,
      { environment: 'production', ref: 'main' },
      { [AGENT_HUB_SESSION_ID_HEADER]: sessionId },
    );
  } else if (by === 'schedule') {
    const url = `${base}/deploy/environments/production/schedules`;
    const { schedule } = await send<{ schedule: { id: string } }>('POST', url, {
      ref: 'main',
      cron: '0 3 * * *',
    });
    const outcome = await runScheduledDeployment(getSchedule(projectId, schedule.id)!, {
      broadcast,
      config,
      findProject,
    });
    if (outcome.status !== 'deployed') {
      throw new Error(`Preview fixture: the scheduled deploy did not start: ${outcome.status}`);
    }
  } else {
    const id = await deployAsMerge(projectId, broadcast);
    const waiting = { type: DEPLOYMENT_WAITING_TYPE, ref: id };
    if (by === 'merge-unanswered') await leaveUnanswered(waiting);
    if (by === 'merge-undelivered') await leaveUndelivered(waiting);
    // Its project has no owner who can open it, so it waits for a takeover.
    if (by === 'merge-held') allowUntold(askedFor(waiting));
  }
}

/**
 * The Owner once chose Always allow for "send" on a site. The agent of a session
 * nobody is in now asks to send something there, which waits all the same.
 * `on: 'offline-computer'`: that session runs on a computer of the Owner's that
 * never connects, so the answer has to be kept. `on: 'undelivered'`: it was
 * allowed, but the session could not be started with the answer. `on: 'expired'`:
 * nobody answered for a day. In a project whose owner is gone, the session hears
 * that once someone takes over. `on: 'session-gone'`: it was allowed after the
 * session was removed from the database. `on: 'after-switch'`: a person was asked
 * in the chat, and the connection to the computer the turn ran on dropped while
 * another organization was active. `on: 'other-organization'`: call it while that
 * one is active.
 */
export async function seedRequestToSend(opts: {
  send: Send;
  broadcast: BroadcastFn;
  projectId: string;
  agentId: string;
  on: SeedSend;
}): Promise<void> {
  const { send, broadcast, projectId, agentId, on } = opts;
  const name = {
    hub: 'Tell customers about the launch',
    'offline-computer': 'Tell customers from my computer',
    undelivered: 'Tell customers, answer lost',
    expired: 'Tell customers, nobody answered',
    'session-gone': 'Tell customers, session removed',
    'after-switch': 'Tell customers after a switch',
    'other-organization': 'Tell partners from the second organization',
  }[on];
  // Not through the route, which does not list another person's session.
  const known = getDb().prepare('SELECT 1 FROM sessions WHERE agent_id = ? AND name = ?');
  if (known.get(agentId, name) || (on === 'session-gone' && askedBefore(projectId))) return;
  const project = findProject(projectId)!;
  const userId = automaticWorkOwner(project);
  if (!userId) throw new Error(`Preview fixture: ${projectId} has no owner to ask`);
  saveApprovalRule({
    profileId: getOrCreateBrowserProfile(activeServerProfileKey({ userId, agentId, projectId })).id,
    userId,
    domain: 'mail.example.com',
    action: 'send',
  });
  let sessionId: string;
  if (on === 'other-organization') {
    // The route would store it in the database of the organization the Hub started in.
    sessionId = `${agentId}-session`;
    getStmts().createSession.run(sessionId, agentId, name, 'claude-code', 'auto', 1, 0, 1);
  } else {
    sessionId = await newSession(send, agentId, name);
  }
  // A scheduled run belongs to the person automatic work runs as.
  setSessionOwner(sessionId, userId);
  if (on === 'offline-computer') {
    getStmts().setSessionDesktopRunner.run('preview-offline-computer', 'Owner Laptop', sessionId);
  }
  const say = (role: 'user' | 'assistant', content: string) =>
    getStmts().addMessage.run(
      `${sessionId}-${role}`,
      sessionId,
      role,
      content,
      ...Array<null>(7).fill(null),
    );
  say('user', 'Scheduled run: tell the customers on the list that the app is live.');
  say('assistant', 'The announcement is written. I asked a person to allow sending it.');
  if (on === 'after-switch') markMessageFromPerson(project, `${sessionId}-user`);
  let parkedId = '';
  const outcome = runApprovalAction(
    {
      op: 'request',
      action: 'send',
      target:
        on === 'other-organization'
          ? 'https://partners.example.org/newsletter'
          : 'https://mail.example.com/compose',
      details: 'The launch announcement, to the 12 customers on the waiting list.',
    },
    {
      sessionId,
      ownerUserId: userId,
      agentId,
      agentName: 'Dev',
      projectId,
      sessionName: name,
    },
    { broadcast, onPending: (approval) => (parkedId = approval.id) },
    project,
  );
  if (on === 'after-switch') {
    // What the Hub does when that computer disconnects (`desktop-runner/hub-approvals.ts`).
    const left = await inOtherOrganization(send, () => leaveRequestToSession(parkedId, sessionId));
    if (!left) throw new Error(`Preview fixture: ${projectId} has no request to leave waiting`);
  }
  await outcome;
  if (on === 'session-gone') {
    getDb().prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }
  const waiting = { type: WAITING_SESSION, ref: sessionId };
  if (on === 'undelivered' || on === 'session-gone') await leaveUndelivered(waiting);
  if (on === 'expired') await leaveUnanswered(waiting);
}
