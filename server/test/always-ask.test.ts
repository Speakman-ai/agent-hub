/**
 * Actions a self-running project always asks a person about, through the real
 * routes and the real deploy orchestrator, and that a project created without
 * the option is not touched at any of these points.
 */
import { mkdtemp } from 'fs/promises';
import { EventEmitter, Readable } from 'stream';
import os from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initAlwaysAsk,
  MAX_TELL_TRIES,
  registerAlwaysAskKind,
  registerWaitingWork,
  requirePersonFor,
  sweepWaitingApprovals,
  type WaitingWorkHandler,
} from '../always-ask.js';
import {
  initAlwaysAskAgent,
  runApprovalAction,
  withdrawSessionRequests,
  type AlwaysAskAgentDeps,
} from '../always-ask-agent.js';
import { __resetApprovalWaitersForTests, answerApprovalRequest } from '../approval-requests.js';
import {
  cancelOrphanedApprovalRequests,
  getApprovalRequest,
  listApprovalRequestsForUser,
  saveApprovalRule,
} from '../approvals-store.js';
import { createApiKey } from '../api-keys-store.js';
import { getOrCreateBrowserProfile } from '../browser-profiles-store.js';
import config from '../config.js';
import { getStmts } from '../db.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import {
  approveDeployment,
  triggerDeployment,
  type DeployOrchestratorDeps,
} from '../deploy/deploy-orchestrator.js';
import { initDeployPersonApproval } from '../deploy/deploy-person-approval.js';
import { maybeRunDeployTriggers } from '../deploy/deploy-trigger-hook.js';
import {
  getDeployment,
  getDeploymentEnvironment,
  listDeploymentApprovals,
  listDeployments,
} from '../deploy/deployment-store.js';
import type { RunnerBackend } from '../finalize/runner-backend.js';
import type { SpawnedStep } from '../finalize/step-runner.js';
import * as deploymentStore from '../deploy/deployment-store.js';
import * as memberships from '../memberships-store.js';
import { createMembership } from '../memberships-store.js';
import * as notificationsStore from '../notifications-store.js';
import { markMessageFromPerson } from '../message-person.js';
import { listNotifications } from '../notifications-store.js';
import { currentOrg } from '../org-work.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { activeServerProfileKey } from '../server-profile-scope.js';
import type { AppConfig, Project } from '../types.js';
import { createUser } from '../users-store.js';
import { createAgent, createProject, getRequest } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const SECRET = 'always-ask-secret';
const GATEWAY = 'x-agent-hub-gateway-caller';

let request: supertest.Agent;
let originalApiKey: string | null;
let owner: string;
let ownerKey: string;
let adminKey: string;

function user(name: string, role: 'User' | 'Admin') {
  const { id } = createUser({
    username: `${name}-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  createMembership(id, getActiveOrgId(), role);
  return { id, key: createApiKey(id, name).token };
}

beforeAll(async () => {
  request = await getRequest();
  originalApiKey = config.apiKey;
  // The person who created the project need not be an Admin.
  ({ id: owner, key: ownerKey } = user('ask-owner', 'User'));
  adminKey = user('ask-admin', 'Admin').key;
}, 60_000);

const broadcasts: Array<Record<string, unknown>> = [];
beforeEach(() => {
  broadcasts.length = 0;
  initAlwaysAsk({ broadcast: (data) => broadcasts.push(data), findProject });
});
afterEach(() => {
  config.apiKey = originalApiKey;
  __resetApprovalWaitersForTests();
  vi.restoreAllMocks();
});
afterAll(() => {
  config.apiKey = originalApiKey;
});

async function project(asking: boolean): Promise<Project> {
  const body = asking ? { autonomy: { level: 'supervised' } } : {};
  const { id } = await createProject({ ...body, visibility: 'shared' } as never);
  const p = findProject(id as string)!;
  if (p.autonomy) p.autonomy.ownerUserId = owner;
  return p;
}

const pendingFor = (p: Project) =>
  listApprovalRequestsForUser(owner, { status: 'pending' }).filter((a) => a.projectId === p.id);

/** As the person in the app, whose desktop gateway vouches for them. */
const person = (key: string) => ({ 'x-api-key': key, [GATEWAY]: 'person' });

const undeliveredNotices = (p: Project) =>
  listNotifications(owner).items.filter(
    (n) => n.projectId === p.id && n.sourceKey.startsWith('approval_undelivered:'),
  );

/** Answer, and let the first try to pass it on finish. */
async function answered(id: string, decision: 'allow_once' | 'deny') {
  answerApprovalRequest(id, decision, owner);
  await new Promise((resolve) => setImmediate(resolve));
}

async function sweeps(n: number) {
  for (let i = 0; i < n; i++) await sweepWaitingApprovals();
}

const answer = (id: string, headers: Record<string, string>, decision = 'allow_once') => {
  config.apiKey = SECRET;
  return request.post(`/api/me/approvals/${id}/answer`).set(headers).send({ decision });
};

describe('production deploys', () => {
  const CONFIG = parseDeployConfig(
    `version: 1
environments:
  production:
    approval: false
    steps:
      - name: ship
        run: ./ship.sh
  staging:
    steps:
      - run: ./ship.sh
`,
  );
  const ran: string[] = [];
  const runnerBackend = {
    kind: 'fake',
    acquire: async () => ({
      spawnStep({ step }: { step: { run: string } }) {
        ran.push(step.run);
        const events = new EventEmitter();
        const child = {
          stdout: new Readable({ read() {} }),
          stderr: new Readable({ read() {} }),
          on: (event: string, cb: (arg: never) => void) => (events.on(event, cb as never), child),
          kill: () => true,
        } as unknown as SpawnedStep;
        setImmediate(() => events.emit('close', 0));
        return child;
      },
      release: async () => {},
    }),
  } as unknown as RunnerBackend;

  /** A deploy to an environment that also needs an Admin's approval. */
  async function deployGated(p: Project, trigger: string) {
    return triggerDeployment(
      {
        projectId: p.id,
        environment: 'production',
        ref: 'b'.repeat(40),
        worktreePath: '/tmp/always-ask-gated',
        config: parseDeployConfig(
          'version: 1\nenvironments:\n  production:\n    approval: true\n    steps:\n      - run: ./ship.sh\n',
        ),
        trigger,
      },
      orchestratorDeps,
    );
  }

  const orchestratorDeps: DeployOrchestratorDeps = {
    broadcast: () => {},
    runnerBackend,
    findProject,
  };
  let stopListening: () => void;
  beforeEach(() => {
    ran.length = 0;
    stopListening = initDeployPersonApproval(orchestratorDeps);
  });
  afterEach(() => stopListening());

  async function merge(p: Project, environment = 'production') {
    await maybeRunDeployTriggers(p, 'merge', ['refs/heads/main'], {
      broadcast: () => {},
      config: {} as AppConfig,
      findProject,
      findMatchingTriggers: () => [{ environment_name: environment }] as never,
      isEnvironmentDeployable: () => true,
      loadConfig: async () => CONFIG,
      prepareCheckout: async () => ({
        worktreePath: await mkdtemp(path.join(os.tmpdir(), 'always-ask-')),
        resolvedRef: 'a'.repeat(40),
      }),
      orchestratorDeps,
      log: () => {},
    });
    return listDeployments(p.id)[0]!;
  }
  const status = (id: string) => getDeployment(id)!.status;

  it('a merge deploy waits though the environment needs no approval, and the owner is told what it does', async () => {
    const p = await project(true);
    const deployment = await merge(p);
    expect(status(deployment.id)).toBe('awaiting_approval');
    expect(ran).toEqual([]);

    const [approval] = pendingFor(p);
    expect(approval).toMatchObject({
      askKind: 'production_deploy',
      action: 'deploy',
      target: `aaaaaaaaaaaa of ${p.name} to production`,
    });
    expect(approval!.details).toContain('Nothing was deployed there before.');
    expect(approval!.details).toContain('Steps: ship.');
    expect(approval!.details).toContain('Asked for by a merge to main.');
    const notice = listNotifications(owner).items.find(
      (n) => n.sourceKey === `approval_requested:${approval!.id}`,
    );
    expect(notice).toMatchObject({
      category: 'approval_requested',
      route: `#/deployments/${p.id}`,
      data: { approvalId: approval!.id },
    });
  });

  it('runs once the owner allows it, even after a restart', async () => {
    const p = await project(true);
    const deployment = await merge(p);
    cancelOrphanedApprovalRequests();
    const [approval] = pendingFor(p);
    await answer(approval!.id, person(ownerKey)).expect(200);
    await vi.waitFor(() => expect(status(deployment.id)).toBe('success'));
    expect(ran).toEqual(['./ship.sh']);
  });

  it('is cancelled and frees the environment when denied', async () => {
    const p = await project(true);
    const deployment = await merge(p);
    await answer(pendingFor(p)[0]!.id, person(ownerKey), 'deny').expect(200);
    await vi.waitFor(() => expect(status(deployment.id)).toBe('cancelled'));
    expect(getDeployment(deployment.id)!.error).toBe('A person denied this deployment.');
    expect(getDeploymentEnvironment(p.id, 'production')!.active_deployment_id).toBeNull();
  });

  describe('whose answer cannot be passed on', () => {
    const lock = (p: Project) => getDeploymentEnvironment(p.id, 'production')!.active_deployment_id;

    it('is cancelled after an allow, frees the environment, tells the owner once and never runs', async () => {
      const p = await project(true);
      const deployment = await merge(p);
      const [approval] = pendingFor(p);
      const role = vi.spyOn(memberships, 'getMembershipRole').mockImplementation(() => {
        throw new Error('database is locked');
      });
      await answered(approval!.id, 'allow_once');
      await sweeps(MAX_TELL_TRIES - 2);
      expect(status(deployment.id)).toBe('awaiting_approval');
      expect(undeliveredNotices(p)).toEqual([]);

      await sweeps(1);
      expect(status(deployment.id)).toBe('cancelled');
      expect(getDeployment(deployment.id)!.error).toContain('Agent Hub could not start it');
      expect(lock(p)).toBeNull();

      role.mockRestore();
      await sweeps(3);
      expect(status(deployment.id)).toBe('cancelled');
      expect(ran).toEqual([]);
      expect(undeliveredNotices(p)).toEqual([
        expect.objectContaining({
          category: 'escalation',
          body: expect.stringMatching(/to production" was allowed.*The deployment was cancelled/),
        }),
      ]);
    });

    it('does not keep the environment when cancelling fails halfway', async () => {
      const p = await project(true);
      const deployment = await merge(p);
      const release = vi.spyOn(deploymentStore, 'releaseEnvironmentLock');
      release.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      await answered(pendingFor(p)[0]!.id, 'deny');
      expect(status(deployment.id)).toBe('awaiting_approval');
      await sweeps(1);
      expect(status(deployment.id)).toBe('cancelled');
      expect(lock(p)).toBeNull();
      expect(undeliveredNotices(p)).toEqual([]);
    });
  });

  it('is denied a day later when nobody answers, and not before', async () => {
    const p = await project(true);
    const deployment = await merge(p);
    const [approval] = pendingFor(p);
    await sweepWaitingApprovals(approval!.requestedAt + DAY - 1);
    expect(status(deployment.id)).toBe('awaiting_approval');
    await sweepWaitingApprovals(approval!.requestedAt + DAY);
    expect(getApprovalRequest(approval!.id)).toMatchObject({
      status: 'denied',
      resolution: 'timeout',
    });
    expect(status(deployment.id)).toBe('cancelled');
    expect(getDeployment(deployment.id)!.error).toContain('within 24 hours');
  });

  it('can be approved on the Deployments page by a person, which closes the request, and not by an agent', async () => {
    const p = await project(true);
    const deployment = await merge(p);
    const [approval] = pendingFor(p);
    const approve = (headers: Record<string, string>) => {
      config.apiKey = SECRET;
      return request
        .post(`/api/projects/${p.id}/deployments/${deployment.id}/approve`)
        .set(headers)
        .send({});
    };
    await approve({ 'x-api-key': SECRET }).expect(403);
    await approve({ 'x-api-key': adminKey, [GATEWAY]: 'agent' }).expect(403);
    expect(status(deployment.id)).toBe('awaiting_approval');
    const by = { approverUserId: 'admin-1', approverRole: 'Admin' };
    await approveDeployment(
      { deploymentId: deployment.id, ...by, approvedBy: 'person' },
      orchestratorDeps,
    );
    expect(status(deployment.id)).toBe('success');
    expect(getApprovalRequest(approval!.id)).toMatchObject({
      status: 'allowed',
      resolvedBy: 'admin-1',
    });
  });

  it("keeps the owner's yes and waits for an Admin where the environment needs one", async () => {
    const p = await project(true);
    const deployment = await deployGated(p, 'push');
    const [approval] = pendingFor(p);
    await answer(approval!.id, person(ownerKey)).expect(200);
    await vi.waitFor(() =>
      expect(listDeploymentApprovals(deployment.id)).toEqual([
        expect.objectContaining({ approver_user_id: owner, approver_role: 'User' }),
      ]),
    );
    await sweepWaitingApprovals(approval!.requestedAt + DAY);
    expect(status(deployment.id)).toBe('awaiting_approval');
    expect(ran).toEqual([]);

    const by = { approverUserId: 'admin-1', approverRole: 'Admin' };
    await approveDeployment(
      { deploymentId: deployment.id, ...by, approvedBy: 'person' },
      orchestratorDeps,
    );
    expect(status(deployment.id)).toBe('success');
  });

  it.each(['schedule', 'release_gate'])(
    "needs only the owner's yes for a %s, which skips the environment's gate",
    async (trigger) => {
      const p = await project(true);
      const deployment = await deployGated(p, trigger);
      expect(status(deployment.id)).toBe('awaiting_approval');
      await answer(pendingFor(p)[0]!.id, person(ownerKey)).expect(200);
      await vi.waitFor(() => expect(status(deployment.id)).toBe('success'));
    },
  );

  it('asks nothing for another environment, a kind taken off the list, the option off, or an ordinary project', async () => {
    const listed = await project(true);
    const removed = await project(true);
    removed.autonomy!.alwaysAsk = [];
    removed.autonomy!.alwaysAskRemoved = ['production_deploy'];
    const off = await project(true);
    off.autonomy!.enabled = false;
    const ordinary = await project(false);
    for (const [p, env] of [
      [listed, 'staging'],
      [removed, 'production'],
      [off, 'production'],
      [ordinary, 'production'],
    ] as const) {
      const deployment = await merge(p, env);
      expect(status(deployment.id)).not.toBe('awaiting_approval');
      await vi.waitFor(() => expect(status(deployment.id)).toBe('success'));
      expect(pendingFor(p)).toEqual([]);
    }
  });
});

describe('answering', () => {
  const ask = (p: Project, ref: string) =>
    requirePersonFor(p, 'custom_domain_change', {
      target: 'Shop to shop.example.com',
      evidence: 'Visitors reach the app at shop.example.com.',
      askedBy: 'a test',
      waiting: { type: 'test_work', ref },
    });

  it('refuses every credential an agent may hold, and anyone but the owner', async () => {
    const p = await project(true);
    const asked = ask(p, 'agent-answers') as { approvalId: string };
    await answer(asked.approvalId, { 'x-api-key': SECRET }).expect(403);
    await answer(asked.approvalId, { 'x-api-key': ownerKey, [GATEWAY]: 'agent' }).expect(403);
    await answer(asked.approvalId, {
      ...person(ownerKey),
      'x-agent-hub-session-id': 'some-session',
    }).expect(403);
    // A bare personal key may be in an agent's hands.
    await answer(asked.approvalId, { 'x-api-key': ownerKey }).expect(403);
    await answer(asked.approvalId, person(adminKey)).expect(404);
    expect(getApprovalRequest(asked.approvalId)!.status).toBe('pending');
  });

  it('tells the waiting work once, retries work that could not hear it, and remembers nothing', async () => {
    const p = await project(true);
    const heard: string[] = [];
    let ready = false;
    const stop = registerWaitingWork('test_work', {
      tell: (a) => {
        heard.push(`${a.waiting!.ref}:${a.resolution}`);
        return ready;
      },
      end: () => null,
    });
    const asked = ask(p, 'domain-1') as { required: true; approvalId: string };
    // The same work asks once at a time.
    expect(ask(p, 'domain-1')).toEqual(asked);
    expect(ask(p, 'domain-2')).not.toEqual(asked);

    const res = await answer(asked.approvalId, person(ownerKey), 'always_allow').expect(200);
    expect(res.body).toMatchObject({ ruleId: null, approval: { resolution: 'allow_once' } });
    await vi.waitFor(() => expect(heard).toEqual(['domain-1:allow_once']));
    ready = true;
    await sweepWaitingApprovals();
    await sweepWaitingApprovals();
    expect(heard).toEqual(['domain-1:allow_once', 'domain-1:allow_once']);
    stop();
  });

  describe('when telling the work fails', () => {
    /** Work whose handler throws until `failing` is false. */
    function work() {
      const state = { failing: true, endFails: false, tries: 0, heard: 0, ended: 0 };
      const handler: WaitingWorkHandler = {
        tell: () => {
          state.tries++;
          if (state.failing) throw new Error('not now');
          state.heard++;
          return true;
        },
        end: () => {
          if (state.endFails) throw new Error('still not');
          state.ended++;
          return 'The domain was not changed.';
        },
      };
      return { state, handler, listen: () => registerWaitingWork('test_work', handler) };
    }
    let stop = () => {};
    beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
    afterEach(() => stop());

    async function asked(ref: string) {
      const p = await project(true);
      const { approvalId } = ask(p, ref) as { approvalId: string };
      return { p, approvalId };
    }

    it('tells it exactly once when a later try works', async () => {
      const { state, listen } = work();
      stop = listen();
      const { p, approvalId } = await asked('later');
      await answered(approvalId, 'allow_once');
      await sweeps(3);
      state.failing = false;
      await sweeps(3);
      expect(state).toMatchObject({ tries: 5, heard: 1, ended: 0 });
      expect(undeliveredNotices(p)).toEqual([]);
    });

    it.each([
      ['allow_once', 'was allowed'],
      ['deny', 'was denied'],
    ] as const)(
      'ends it once after %s, also when it could be told by then',
      async (decision, said) => {
        const { state, listen } = work();
        stop = listen();
        const { p, approvalId } = await asked(`never-${decision}`);
        await answered(approvalId, decision);
        await sweeps(MAX_TELL_TRIES - 1);
        state.failing = false;
        await sweeps(3);
        expect(state).toMatchObject({ tries: MAX_TELL_TRIES, heard: 0, ended: 1 });
        expect(undeliveredNotices(p).map((n) => n.body)).toEqual([
          `"change the domain of Shop to shop.example.com" ${said}, but Agent Hub could not pass that on. The domain was not changed.`,
        ]);
      },
    );

    it('goes on where it was after a restart', async () => {
      const { state, listen } = work();
      stop = listen();
      const { p, approvalId } = await asked('restart');
      await answered(approvalId, 'allow_once');
      await sweeps(3);
      stop();

      // Fresh modules on the same database file, as after a restart.
      vi.resetModules();
      (await import('../orgs.js')).initOrgsDb();
      const restarted = await import('../always-ask.js');
      expect(restarted.sweepWaitingApprovals).not.toBe(sweepWaitingApprovals);
      restarted.initAlwaysAsk({ broadcast: () => {}, findProject });
      const again = work();
      restarted.registerWaitingWork('test_work', again.handler);
      const left = MAX_TELL_TRIES - state.tries;
      for (let i = 0; i < left - 1; i++) await restarted.sweepWaitingApprovals();
      expect(again.state).toMatchObject({ tries: left - 1, ended: 0 });
      again.state.failing = false;
      for (let i = 0; i < 3; i++) await restarted.sweepWaitingApprovals();
      expect(again.state).toMatchObject({ tries: left, heard: 1, ended: 0 });
      expect(undeliveredNotices(p)).toEqual([]);
    });

    it('keeps trying to end it, and says so once while that fails', async () => {
      const { state, listen } = work();
      state.endFails = true;
      stop = listen();
      const { p, approvalId } = await asked('stuck');
      await answered(approvalId, 'allow_once');
      // The answer was the first try, and the last one also tried to end it.
      await sweeps(2 * MAX_TELL_TRIES - 3);
      expect(undeliveredNotices(p)).toEqual([]);
      const insert = vi.spyOn(notificationsStore, 'insertNotification');
      insert.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      await sweeps(1);
      expect(insert).toHaveBeenCalledTimes(1);
      expect(undeliveredNotices(p)).toEqual([]);
      await sweeps(5);
      expect(insert).toHaveBeenCalledTimes(2);
      expect(state).toMatchObject({ tries: MAX_TELL_TRIES, heard: 0, ended: 0 });
      expect(undeliveredNotices(p)).toEqual([
        expect.objectContaining({ body: expect.stringContaining('Agent Hub keeps trying') }),
      ]);
      state.endFails = false;
      await sweeps(2);
      expect(state.ended).toBe(1);
      expect(undeliveredNotices(p)).toHaveLength(2);
    });

    it('repeats only the notice when the inbox could not be written', async () => {
      const { state, listen } = work();
      stop = listen();
      const { p, approvalId } = await asked('notice');
      await answered(approvalId, 'allow_once');
      await sweeps(MAX_TELL_TRIES - 2);
      const insert = vi.spyOn(notificationsStore, 'insertNotification');
      insert.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      await sweeps(1);
      expect(undeliveredNotices(p)).toEqual([]);
      await sweeps(2);
      expect(undeliveredNotices(p)).toHaveLength(1);
      expect(state.ended).toBe(1);
    });
  });

  it('lets another module add a kind, on the list of projects that never saw it', async () => {
    const p = await project(true);
    await request
      .patch(`/api/projects/${p.id}`)
      .send({ autonomy: { alwaysAsk: ['purchase'] } })
      .expect(200);
    const remove = registerAlwaysAskKind('price_change', {
      label: 'Price change',
      description: 'Changing a price.',
      verb: 'change the price of',
      default: true,
    });
    const change = (target: Project) =>
      requirePersonFor(target, 'price_change', {
        target: 'Pro to $20',
        evidence: 'New subscribers pay $20 a month.',
        askedBy: 'a test',
        waiting: { type: 'test_work', ref: 'price' },
      });
    expect(change(findProject(p.id)!).required).toBe(true);
    expect(ask(findProject(p.id)!, 'removed-kind')).toEqual({ required: false });
    expect(change(await project(false))).toEqual({ required: false });
    remove();
    expect(() => change(p)).toThrow('unknown always-ask kind');
  });
});

describe('the approval tool', () => {
  let messages = 0;
  async function session(p: Project, byPerson: boolean) {
    const agent = await createAgent({ projectId: p.id, role: 'dev', name: 'Builder' });
    const id = `ask-s-${++messages}-${Date.now()}`;
    getStmts().createSession.run(id, agent.id, 'Launch', 'claude-code', 'auto', 1, 0, 1);
    const messageId = `ask-m-${messages}-${Date.now()}`;
    getStmts().addMessage.run(messageId, id, 'user', 'Go on', ...Array(7).fill(null));
    if (byPerson) markMessageFromPerson(p, messageId);
    return { id, agentId: agent.id as string };
  }

  function request_(p: Project, s: { id: string; agentId: string }, action = 'send_email') {
    const seen: string[] = [];
    const outcome = runApprovalAction(
      { op: 'request', action, target: 'https://mail.example.com', details: 'Welcome mail' },
      {
        sessionId: s.id,
        ownerUserId: owner,
        agentId: s.agentId,
        agentName: 'Builder',
        projectId: p.id,
        sessionName: 'Launch',
      },
      {
        broadcast: (d) => {
          if (d.type === 'approval_requested') seen.push((d.approval as { id: string }).id);
        },
      },
      p,
    );
    return { outcome, seen };
  }

  function alwaysAllow(p: Project, agentId: string, action: string): void {
    const profile = getOrCreateBrowserProfile(
      activeServerProfileKey({ userId: owner, agentId, projectId: p.id }),
    );
    saveApprovalRule({
      profileId: profile.id,
      userId: owner,
      domain: 'mail.example.com',
      action,
    });
  }

  it('asks in the chat a person is in, whatever they once always allowed', async () => {
    const p = await project(true);
    const s = await session(p, true);
    alwaysAllow(p, s.agentId, 'send_email');
    const { outcome, seen } = request_(p, s);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    // Not offered for the session, so the next one asks again too.
    expect(answerApprovalRequest(seen[0]!, 'allow_session', owner)).toMatchObject({
      ok: false,
      code: 'session_grant_unavailable',
    });
    answerApprovalRequest(seen[0]!, 'allow_once', owner);
    expect((await outcome).hostDetail).toBe('allow_once');
  });

  it('keeps using the rule for a kind not on the list, and on an ordinary project', async () => {
    const other = await project(true);
    const s1 = await session(other, true);
    alwaysAllow(other, s1.agentId, 'rename');
    expect((await request_(other, s1, 'rename').outcome).hostDetail).toBe('auto_allowed');

    const removed = await project(true);
    removed.autonomy!.alwaysAsk = [];
    removed.autonomy!.alwaysAskRemoved = ['outside_message'];
    const ordinary = await project(false);
    for (const p of [removed, ordinary]) {
      const s = await session(p, false);
      alwaysAllow(p, s.agentId, 'send_email');
      expect((await request_(p, s).outcome).hostDetail).toBe('auto_allowed');
    }
  });

  it('on an ordinary project still parks the turn when nobody is in the chat', async () => {
    const p = await project(false);
    const { outcome, seen } = request_(p, await session(p, false));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(getApprovalRequest(seen[0]!)).toMatchObject({ askKind: null, waiting: null });
    answerApprovalRequest(seen[0]!, 'deny', owner);
    expect((await outcome).hostDetail).toBe('deny');
  });

  describe('with no person behind the turn', () => {
    const dispatched: string[] = [];
    const notes: string[] = [];
    let deps: AlwaysAskAgentDeps;
    let stop: () => void;
    beforeEach(() => {
      dispatched.length = 0;
      notes.length = 0;
      deps = {
        findProject,
        getSession: (id) => getStmts().getSession.get(id) as never,
        isSessionBusy: () => false,
        isSessionFinalizing: () => false,
        isAwaitingUser: () => false,
        dispatchChat: (msg) => {
          dispatched.push(msg.content);
          msg._onUserMessagePersisted(true);
        },
        postNote: (_id, text) => notes.push(text),
      };
      stop = initAlwaysAskAgent(deps);
    });
    afterEach(() => stop());

    it('asks the owner, lets the turn end, and wakes the session with the answer', async () => {
      const p = await project(true);
      const s = await session(p, false);
      const outcome = await request_(p, s).outcome;
      expect(outcome).toMatchObject({ hostDetail: 'waiting_for_person' });
      // Not granted, so chat drops what the agent queued after it.
      expect(outcome.approval).toBeUndefined();
      const [approval] = pendingFor(p);
      expect(approval).toMatchObject({ askKind: 'outside_message', sessionId: s.id });
      expect(approval!.details).toContain('Asked for by Builder in "Launch".');

      await answer(approval!.id, person(ownerKey)).expect(200);
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      expect(dispatched[0]).toContain('A person allowed `send_email`');
      await sweepWaitingApprovals();
      expect(dispatched).toHaveLength(1);
    });

    it('wakes it with a denial after a day, once the session is free and the project not paused', async () => {
      const p = await project(true);
      await request_(p, await session(p, false)).outcome;
      const [approval] = pendingFor(p);
      deps.isSessionBusy = () => true;
      await sweepWaitingApprovals(approval!.requestedAt + DAY);
      expect(getApprovalRequest(approval!.id)!.resolution).toBe('timeout');
      deps.isSessionBusy = () => false;
      p.autonomy!.paused = true;
      await sweepWaitingApprovals();
      expect(dispatched).toEqual([]);
      p.autonomy!.paused = false;
      await sweepWaitingApprovals();
      expect(dispatched).toEqual([expect.stringContaining('within 24 hours')]);
    });

    it('leaves a note instead of the answer when it cannot be started', async () => {
      const p = await project(true);
      await request_(p, await session(p, false)).outcome;
      const start = deps.dispatchChat;
      deps.dispatchChat = async () => {
        throw new Error('no turn');
      };
      await answered(pendingFor(p)[0]!.id, 'allow_once');
      await sweeps(MAX_TELL_TRIES);
      deps.dispatchChat = start;
      await sweeps(2);
      expect(dispatched).toEqual([]);
      expect(notes).toEqual([expect.stringContaining('so it was not done')]);
      expect(undeliveredNotices(p)).toHaveLength(1);
    });

    it('belongs to the organization its turn started in, also when another is active', async () => {
      for (const enabled of [true, false]) {
        const p = await project(true);
        p.autonomy!.enabled = enabled;
        const s = await session(p, false);
        void runApprovalAction(
          { op: 'request', action: 'purchase', target: 'a domain' },
          { sessionId: s.id, ownerUserId: owner, agentId: s.agentId, projectId: p.id },
          { org: { ...currentOrg(), orgId: 'org-of-the-turn' } },
          p,
        );
        expect(pendingFor(p)).toEqual([expect.objectContaining({ orgId: 'org-of-the-turn' })]);
      }
      const ordinary = await project(false);
      const { seen } = request_(ordinary, await session(ordinary, false));
      expect(getApprovalRequest(seen[0]!)!.orgId).toBeNull();
    });

    it('withdraws what a deleted session asked', async () => {
      const p = await project(true);
      const s = await session(p, false);
      await request_(p, s).outcome;
      await request_(p, s, 'purchase').outcome;
      expect(pendingFor(p)).toHaveLength(2);
      withdrawSessionRequests(s.id);
      expect(pendingFor(p)).toEqual([]);
      expect(dispatched).toEqual([]);
    });
  });
});

describe('editing the list', () => {
  const list = (id: string) => request.get(`/api/projects/${id}/autonomy/always-ask`);
  const edit = (id: string, headers: Record<string, string>, autonomy: object) =>
    request.patch(`/api/projects/${id}`).set(headers).send({ autonomy });

  it('starts with every initial kind, labelled, and stores what a person takes off', async () => {
    const { id } = await project(true);
    const { body } = await list(id).expect(200);
    expect(body.alwaysAsk.map((k: { kind: string }) => k.kind)).toEqual([
      'production_deploy',
      'custom_domain_change',
      'outside_message',
      'purchase',
      'deployed_data_deletion',
      'raise_spend_cap',
      'app_announcement',
      'payment_account_change',
      'plan_change',
      'outreach_message',
      'outreach_directory',
    ]);
    expect(body.alwaysAsk.every((k: { asks: boolean; label: string }) => k.asks && k.label)).toBe(
      true,
    );
    await edit(id, {}, { alwaysAsk: ['purchase'] }).expect(200);
    const after = (await list(id).expect(200)).body.alwaysAsk;
    expect(after.filter((k: { asks: boolean }) => k.asks)).toEqual([
      expect.objectContaining({ kind: 'purchase', label: 'Purchase' }),
    ]);
    await edit(id, {}, { alwaysAsk: ['nonsense'] }).expect(400);
  });

  it('refuses an agent, and any loosening that a person did not send themselves', async () => {
    const { id } = await project(true);
    config.apiKey = SECRET;
    const agents: Array<Record<string, string>> = [
      { 'x-api-key': SECRET },
      { 'x-api-key': adminKey, [GATEWAY]: 'agent' },
    ];
    for (const headers of agents) {
      const res = await edit(id, headers, { alwaysAsk: [] });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('autonomy_requires_person');
    }
    const bare = { 'x-api-key': adminKey };
    for (const change of [
      { alwaysAsk: [] },
      { enabled: false },
      { level: 'self_running' },
      { modelSpend: { dailyUsd: 100 } },
    ]) {
      await edit(id, bare, change).expect(403);
    }
    await edit(id, bare, { level: 'supervised' }).expect(200);
    // What leaves in the owner's name is not for another Admin to let go (outreach-ask.ts).
    const outreach = ['app_announcement', 'outreach_message', 'outreach_directory'];
    await edit(id, person(adminKey), { alwaysAsk: [] })
      .expect(403)
      .expect((r) => expect(r.body.code).toBe('outreach_requires_owner'));
    await edit(id, person(adminKey), { alwaysAsk: outreach }).expect(200);
  });

  it('does not exist on a project created without the option', async () => {
    const { id } = await project(false);
    await list(id).expect(404);
    const res = await edit(id, {}, { alwaysAsk: ['purchase'] }).expect(409);
    expect(res.body.code).toBe('autonomy_only_at_creation');
    expect(findProject(id)).not.toHaveProperty('autonomy');
  });
});
