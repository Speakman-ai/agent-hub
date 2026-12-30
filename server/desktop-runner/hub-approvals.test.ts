/**
 * The agent's `approval` tool in a session that runs on a person's desktop: the
 * real Hub app and runner registry on one side, the desktop app's runner host
 * on the other, with frames crossing through the protocol parsers.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RUNNER_CAPABILITIES,
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_OUT,
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
  type DesktopRunnerCapability,
  type HubTurnFrame,
  type RunnerToHubFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { MAX_TELL_TRIES, sweepWaitingApprovals } from '../always-ask.js';
import { createApiKey } from '../api-keys-store.js';
import {
  __resetApprovalWaitersForTests,
  answerApprovalRequest,
  approvalGranted,
  hasLiveApprovalWaiter,
  runApprovalReActStep,
  type ApprovalStepOutcome,
} from '../approval-requests.js';
import {
  getApprovalRequest,
  listApprovalRequestsForUser,
  saveApprovalRule,
} from '../approvals-store.js';
import { getOrCreateBrowserProfile } from '../browser-profiles-store.js';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { createMembership } from '../memberships-store.js';
import { markMessageFromPerson } from '../message-person.js';
import { listNotifications } from '../notifications-store.js';
import { createOrg, getActiveOrgId, getOrgsDb } from '../orgs.js';
import { findProject } from '../project-model.js';
import { SECOND_HUB_ENV } from '../second-hub.js';
import { activeServerProfileKey } from '../server-profile-scope.js';
import { setSessionOwner } from '../session-ownership.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import type { Project, SessionRow } from '../types.js';
import { createUser } from '../users-store.js';
import {
  fetchAlwaysAsk,
  runDesktopRunApproval,
  type HubApprovalClient,
} from './desktop-approvals.js';
import { approvalAnswerTurn, turnApprovalsFor } from './hub-approvals.js';
import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
import { desktopRunnerRegistry as registry, type RunnerRegistration } from './registry.js';
import { clearDesktopRunnerSystemPrompt, setDesktopRunnerSystemPrompt } from './turn-context.js';

const HUB = 'https://hub.example.com';
const MACHINE = 'mac-1';
const DAY = 24 * 60 * 60 * 1000;

let request: supertest.Agent;
/** Owns the session and its machine. */
let dev: string;
/** The person automatic work reports to. */
let owner: string;
let ownerKey: string;

function user(name: string, role: 'User' | 'Admin' = 'User') {
  const { id } = createUser({ username: `${name}-${Date.now()}@example.com`, passwordHash: 'h' });
  createMembership(id, getActiveOrgId(), role);
  return { id, key: createApiKey(id, name).token };
}

beforeAll(async () => {
  request = await getRequest();
  dev = user('desk-dev').id;
  ({ id: owner, key: ownerKey } = user('desk-owner'));
}, 60_000);

const originalApiKey = config.apiKey;
const connected: RunnerRegistration[] = [];
afterEach(() => {
  for (const r of connected.splice(0)) r.unregister();
  __resetApprovalWaitersForTests();
  config.apiKey = originalApiKey;
});

let count = 0;
async function desktopSession(opts: { selfRunning: boolean; byPerson?: boolean }) {
  const created = await createProject({
    ...(opts.selfRunning ? { autonomy: { level: 'supervised' } } : {}),
    visibility: 'shared',
  } as never);
  const project = findProject(created.id as string)!;
  if (project.autonomy) project.autonomy.ownerUserId = owner;
  const agent = await createAgent({ projectId: project.id, role: 'dev', name: 'Builder' });
  const id = `desk-s-${++count}-${Date.now()}`;
  getStmts().createSession.run(id, agent.id, 'Launch', 'claude-code', 'auto', 1, 0, 1);
  setSessionOwner(id, dev);
  getStmts().setSessionDesktopRunner.run(MACHINE, 'Dev Mac', id);
  const messageId = `desk-m-${count}-${Date.now()}`;
  getStmts().addMessage.run(messageId, id, 'user', 'Go on', ...Array(7).fill(null));
  if (opts.byPerson) markMessageFromPerson(project, messageId);
  return { id, project, agentId: agent.id as string };
}
type Desk = Awaited<ReturnType<typeof desktopSession>>;

const row = (s: Desk) => getStmts().getSession.get(s.id) as SessionRow;
const pendingFor = (userId: string, p: Project) =>
  listApprovalRequestsForUser(userId, { status: 'pending' }).filter((a) => a.projectId === p.id);

/** The desktop app on the session's machine. `marker: false` is a Hub that says nothing. */
function machine(
  s: Desk,
  opts: { capabilities?: DesktopRunnerCapability[]; marker?: boolean } = {},
) {
  const up: RunnerToHubFrame[] = [];
  const turns: HubTurnFrame[] = [];
  const ref: { host?: ReturnType<typeof createLocalRunnerHost> } = {};
  let whileTurn: () => Promise<void> = async () => {};
  const registration = registry.register(
    {
      userId: dev,
      machineId: MACHINE,
      machineName: 'Dev Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: s.project.id, folderName: 'app' }],
      capabilities: opts.capabilities ?? [...DESKTOP_RUNNER_CAPABILITIES],
    },
    {
      send: (frame) => {
        const parsed = parseHubToRunnerFrame(JSON.stringify(frame));
        if (!parsed.ok) throw new Error(parsed.error);
        if (parsed.frame.type === 'turn') turns.push(parsed.frame);
        queueMicrotask(() =>
          ref.host!.handleMessage({
            type: DESKTOP_RUNNER_IPC_IN,
            hubUrl: HUB,
            hubId: 'h',
            frame: parsed.frame,
          }),
        );
        return true;
      },
      close: () => {},
    },
  );
  connected.push(registration);
  const sessions = new Map<string, Record<string, unknown>>();
  ref.host = createLocalRunnerHost({
    getProjects: () => [
      {
        id: 'local-proj',
        cwd: mkdtempSync(path.join(tmpdir(), 'desk-approvals-')),
        agents: [{ id: 'local-dev', role: 'dev', engine: 'claude-code' }],
        remoteLink: { hubId: 'h', hubUrl: HUB, projectId: s.project.id },
      },
    ],
    getSession: (id: string) => sessions.get(id),
    createSession: ({ id, agentId, engine, model }: Record<string, string>) => {
      sessions.set(id, { id, agent_id: agentId, engine, model });
    },
    setSessionEngine: () => {},
    setEngineSessionId: () => {},
    isKnownEngine: () => true,
    defaultModel: () => 'm',
    handleChat: () => whileTurn(),
    handleCancel: () => {},
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: setDesktopRunnerSystemPrompt,
    clearSystemPrompt: clearDesktopRunnerSystemPrompt,
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg: { type: string; frame?: unknown }) => {
      if (msg.type !== DESKTOP_RUNNER_IPC_OUT) return;
      const parsed = parseRunnerToHubFrame(JSON.stringify(msg.frame));
      if (!parsed.ok) throw new Error(parsed.error);
      up.push(parsed.frame);
      registration.handleFrame(parsed.frame);
    },
    siteApprovalCancelPollMs: 5,
    idlePollMs: 1,
    idleChecks: 2,
    logger: { warn: () => {} },
  } as unknown as LocalRunnerHostDeps);
  const host = ref.host;

  // A rule saved on this computer, for its own user, that allows the action.
  const localUser = createUser({ username: `local-${randomUUID()}`, passwordHash: 'h' }).id;
  const localCtx = {
    sessionId: s.id,
    ownerUserId: localUser,
    agentId: 'local-dev',
    projectId: 'local-proj',
  };
  const allowHere = (action: string) =>
    saveApprovalRule({
      profileId: getOrCreateBrowserProfile(
        activeServerProfileKey({
          userId: localUser,
          agentId: 'local-dev',
          projectId: 'local-proj',
        }),
      ).id,
      userId: localUser,
      domain: 'mail.example.com',
      action,
    });

  /** One turn whose agent asks for `action`, as the desktop's chat handles it. */
  async function ask(
    action: string,
    extra: {
      isCancelled?: () => boolean;
      alwaysAskOf?: typeof fetchAlwaysAsk;
    } = {},
  ): Promise<ApprovalStepOutcome> {
    const input = { op: 'request', action, target: 'https://mail.example.com', details: 'Welcome' };
    let settle!: (v: ApprovalStepOutcome) => void;
    const result = new Promise<ApprovalStepOutcome>((r) => (settle = r));
    whileTurn = async () => {
      whileTurn = async () => {};
      settle(
        await runDesktopRunApproval(input, s.id, {
          hub: host.approvals,
          local: () => runApprovalReActStep(input, localCtx),
          ...extra,
        }),
      );
    };
    const turn = registry.sendTurn(dev, MACHINE, {
      sessionId: s.id,
      remoteProjectId: s.project.id,
      agentId: s.agentId,
      agentRole: 'dev',
      engine: 'claude-code',
      model: null,
      message: 'go on',
      systemPrompt: 'PROMPT',
      ...(opts.marker === false ? {} : { approvals: turnApprovalsFor(s.project).approvals }),
    });
    await turn.done.catch(() => {});
    return result;
  }
  const drop = () => {
    registration.unregister();
    host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB });
  };
  const asked = () => up.filter((f) => f.type === 'approval-request');
  return { ask, allowHere, localUser, up, asked, turns, drop };
}

/** As the signed-in owner, whose key only counts while the Hub has sign-in on. */
const answer = (id: string) => {
  config.apiKey = 'hub-approvals-secret';
  return request
    .post(`/api/me/approvals/${id}/answer`)
    .set({ 'x-api-key': ownerKey, 'x-agent-hub-gateway-caller': 'person' })
    .send({ decision: 'allow_once' });
};

describe('a listed action on a self-running project', () => {
  it('asks the person in the chat on the Hub, whatever this computer once always allowed', async () => {
    const s = await desktopSession({ selfRunning: true, byPerson: true });
    const m = machine(s);
    m.allowHere('send_email');
    const pending = m.ask('Send Email');
    await vi.waitFor(() => expect(pendingFor(dev, s.project)).toHaveLength(1));
    const [approval] = pendingFor(dev, s.project);
    expect(approval).toMatchObject({ askKind: 'outside_message', sessionId: s.id, waiting: null });
    answerApprovalRequest(approval!.id, 'allow_once', dev);
    const outcome = await pending;
    expect(outcome.hostDetail).toBe('allow_once');
    expect(approvalGranted(outcome)).toBe(true);
  });

  it('is not granted when the person denies it', async () => {
    const s = await desktopSession({ selfRunning: true, byPerson: true });
    const m = machine(s);
    const pending = m.ask('purchase');
    await vi.waitFor(() => expect(pendingFor(dev, s.project)).toHaveLength(1));
    answerApprovalRequest(pendingFor(dev, s.project)[0]!.id, 'deny', dev);
    const outcome = await pending;
    expect(outcome).toMatchObject({ hostDetail: 'deny', hostExit: 2 });
    expect(approvalGranted(outcome)).toBe(false);
  });

  it('closes the request when the turn is stopped on the machine', async () => {
    const s = await desktopSession({ selfRunning: true, byPerson: true });
    const m = machine(s);
    let stopped = false;
    const pending = m.ask('purchase', { isCancelled: () => stopped });
    await vi.waitFor(() => expect(pendingFor(dev, s.project)).toHaveLength(1));
    const { id } = pendingFor(dev, s.project)[0]!;
    stopped = true;
    expect(approvalGranted(await pending)).toBe(false);
    await vi.waitFor(() => expect(getApprovalRequest(id)!.status).toBe('cancelled'));
  });

  it('leaves an action that is not listed to this computer and its rules', async () => {
    const s = await desktopSession({ selfRunning: true });
    const m = machine(s);
    m.allowHere('rename');
    expect((await m.ask('rename')).hostDetail).toBe('auto_allowed');
    expect(pendingFor(owner, s.project)).toEqual([]);
  });

  it('asks the owner when nobody is in the chat, and starts the session there with the answer', async () => {
    const s = await desktopSession({ selfRunning: true });
    const m = machine(s);
    m.allowHere('send_email');
    const outcome = await m.ask('send_email');
    expect(outcome).toMatchObject({ hostDetail: 'waiting_for_person', hostExit: 0 });
    expect(approvalGranted(outcome)).toBe(false);
    const [approval] = pendingFor(owner, s.project);
    expect(approval).toMatchObject({ askKind: 'outside_message', sessionId: s.id });

    m.turns.length = 0;
    await answer(approval!.id).expect(200);
    await vi.waitFor(() => expect(m.turns).toHaveLength(1), { timeout: 10_000 });
    expect(m.turns[0]!.message).toContain('A person allowed `send_email`');
    expect(m.turns[0]!).toMatchObject({
      approvals: 'hub',
      automation: { source: 'approval-answer', actingForUserId: dev, ref: approval!.id },
    });
  }, 20_000);

  it('is denied after a day, and the session told once its machine is back', async () => {
    const s = await desktopSession({ selfRunning: true });
    const m = machine(s);
    await m.ask('send_email');
    const { id, requestedAt } = pendingFor(owner, s.project)[0]!;
    m.drop();
    await sweepWaitingApprovals(requestedAt + DAY);
    expect(getApprovalRequest(id)).toMatchObject({ status: 'denied', resolution: 'timeout' });
    const back = machine(s);
    await sweepWaitingApprovals();
    await vi.waitFor(() => expect(back.turns).toHaveLength(1), { timeout: 10_000 });
    expect(back.turns[0]!.message).toContain('within 24 hours');
  }, 20_000);

  it('stays open when the connection drops, and starts the session with the answer', async () => {
    const s = await desktopSession({ selfRunning: true, byPerson: true });
    const m = machine(s);
    const pending = m.ask('send_email');
    await vi.waitFor(() => expect(pendingFor(dev, s.project)).toHaveLength(1));
    const { id } = pendingFor(dev, s.project)[0]!;
    m.drop();
    const outcome = await pending;
    expect(outcome.hostDetail).toBe('waiting_for_person');
    expect(outcome.markdown).toContain('is not approved yet');
    expect(approvalGranted(outcome)).toBe(false);
    expect(hasLiveApprovalWaiter(id)).toBe(false);
    expect(getApprovalRequest(id)).toMatchObject({
      status: 'pending',
      waiting: { type: 'session', ref: s.id },
    });

    // Answered while the machine is away: kept, not lost with a refused turn.
    answerApprovalRequest(id, 'allow_once', dev);
    await sweepWaitingApprovals();
    const back = machine(s);
    await sweepWaitingApprovals();
    await vi.waitFor(() => expect(back.turns).toHaveLength(1), { timeout: 10_000 });
    expect(back.turns[0]!.message).toContain('A person allowed `send_email`');
  }, 20_000);

  it('is refused for a session of another machine or user', async () => {
    const s = await desktopSession({ selfRunning: true, byPerson: true });
    const m = machine(s);
    getStmts().setSessionDesktopRunner.run('other-mac', 'Other Mac', s.id);
    const outcome = await m.ask('send_email');
    expect(outcome).toMatchObject({ hostExit: 1, hostDetail: 'hub_unavailable' });
    expect(outcome.markdown).toContain('session was not found on the Hub');
    expect(pendingFor(dev, s.project)).toEqual([]);
  });
});

describe('when the Hub switches organization while a person is asked', () => {
  let home: string;
  let other: string;
  beforeAll(() => {
    home = getActiveOrgId();
    vi.stubEnv(SECOND_HUB_ENV, '1');
    other = createOrg({ name: 'Other org' })!.id;
    vi.unstubAllEnvs();
  });
  const switchTo = async (orgId: string) => {
    config.apiKey = null;
    // A second Hub keeps its organizations in its own data folder, not in the home folder.
    vi.stubEnv(SECOND_HUB_ENV, '1');
    await request.post(`/api/orgs/${orgId}/switch`).expect(200);
    vi.unstubAllEnvs();
    expect(getActiveOrgId()).toBe(orgId);
  };
  afterEach(() => switchTo(home));

  /** Asked at home; the machine disconnects while the other organization is active. */
  async function droppedElsewhere() {
    const s = await desktopSession({ selfRunning: true, byPerson: true });
    const m = machine(s);
    const pending = m.ask('send_email');
    await vi.waitFor(() => expect(pendingFor(dev, s.project)).toHaveLength(1));
    const approval = pendingFor(dev, s.project)[0]!;
    await switchTo(other);
    m.drop();
    expect((await pending).hostDetail).toBe('waiting_for_person');
    expect(getApprovalRequest(approval.id)).toMatchObject({
      status: 'pending',
      waiting: { type: 'session', ref: s.id },
      orgId: home,
    });
    return { s, approval };
  }

  it('starts the session that asked with the answer, once', async () => {
    const { s, approval } = await droppedElsewhere();
    await sweepWaitingApprovals();
    await switchTo(home);
    const back = machine(s);
    expect(answerApprovalRequest(approval.id, 'allow_once', dev).ok).toBe(true);
    await vi.waitFor(() => expect(back.turns).toHaveLength(1), { timeout: 10_000 });
    expect(back.turns[0]!.message).toContain('A person allowed `send_email`');
    await sweepWaitingApprovals();
    await sweepWaitingApprovals();
    expect(back.turns).toHaveLength(1);
  }, 20_000);

  it('keeps an answer the other organization cannot pass on', async () => {
    const { s, approval } = await droppedElsewhere();
    await switchTo(home);
    answerApprovalRequest(approval.id, 'allow_once', dev);
    await switchTo(other);
    for (let i = 0; i <= MAX_TELL_TRIES; i++) await sweepWaitingApprovals();
    await switchTo(home);
    const back = machine(s);
    await sweepWaitingApprovals();
    await vi.waitFor(() => expect(back.turns).toHaveLength(1), { timeout: 10_000 });
  }, 20_000);

  it('tells the session that asked when nobody answered for a day', async () => {
    const { s, approval } = await droppedElsewhere();
    await sweepWaitingApprovals(approval.requestedAt + DAY);
    expect(getApprovalRequest(approval.id)!.status).toBe('pending');
    await switchTo(home);
    const back = machine(s);
    await sweepWaitingApprovals(approval.requestedAt + DAY);
    await vi.waitFor(() => expect(back.turns).toHaveLength(1), { timeout: 10_000 });
    expect(back.turns[0]!.message).toContain('within 24 hours');
    expect(getApprovalRequest(approval.id)).toMatchObject({ resolution: 'timeout' });
  }, 20_000);

  it('hides the request from the other organization, also from its Admins', async () => {
    const { approval } = await droppedElsewhere();
    const admin = user('desk-other-admin', 'Admin');
    createMembership(owner, other, 'User');
    // As on an install that stores no owner, where any Admin may answer.
    const setUser = getOrgsDb().prepare('UPDATE approval_requests SET user_id = ? WHERE id = ?');
    for (const [userId, key] of [
      [null, admin.key],
      [owner, ownerKey],
    ] as const) {
      setUser.run(userId, approval.id);
      const as = { 'x-api-key': key, 'x-agent-hub-gateway-caller': 'person' };
      config.apiKey = 'hub-approvals-secret';
      const list = await request.get('/api/me/approvals').set(as).expect(200);
      expect(list.body.approvals.map((a: { id: string }) => a.id)).not.toContain(approval.id);
      await request.get(`/api/me/approvals/${approval.id}`).set(as).expect(404);
      await request
        .post(`/api/me/approvals/${approval.id}/answer`)
        .set(as)
        .send({ decision: 'allow_once' })
        .expect(404);
    }
    expect(getApprovalRequest(approval.id)!.status).toBe('pending');
    await switchTo(home);
    await answer(approval.id).expect(200);
  }, 20_000);
});

it('tells the owner when the session that asked no longer exists', async () => {
  const s = await desktopSession({ selfRunning: true });
  await machine(s).ask('send_email');
  const { id } = pendingFor(owner, s.project)[0]!;
  getDb().prepare('DELETE FROM messages WHERE session_id = ?').run(s.id);
  getDb().prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
  answerApprovalRequest(id, 'allow_once', owner);
  const notices = () => listNotifications(owner).items.filter((n) => n.sourceKey.endsWith(id));
  const before = notices().length;
  for (let i = 0; i <= MAX_TELL_TRIES; i++) await sweepWaitingApprovals();
  expect(notices()).toHaveLength(before + 1);
  expect(notices().map((n) => n.body)).toContainEqual(
    expect.stringContaining('The session that asked no longer exists, so it was not done.'),
  );
});

describe('a project created without the option', () => {
  it('uses the rules saved on this computer, with no request to the Hub', async () => {
    const s = await desktopSession({ selfRunning: false });
    const m = machine(s);
    m.allowHere('send_email');
    const outcome = await m.ask('send_email');
    expect(outcome.hostDetail).toBe('auto_allowed');
    expect(approvalGranted(outcome)).toBe(true);
    expect(m.asked()).toEqual([]);
  });

  it("asks this computer's person, who can allow it for the session", async () => {
    const s = await desktopSession({ selfRunning: false });
    const m = machine(s);
    const here = () => listApprovalRequestsForUser(m.localUser, { status: 'pending' });
    const pending = m.ask('send_email');
    await vi.waitFor(() => expect(here()).toHaveLength(1));
    expect(here()[0]).toMatchObject({ askKind: null, waiting: null });
    expect(answerApprovalRequest(here()[0]!.id, 'allow_session', m.localUser).ok).toBe(true);
    expect((await pending).hostDetail).toBe('allow_session');
    expect(m.asked()).toEqual([]);
    expect(pendingFor(dev, s.project)).toEqual([]);
  });

  it('is not held to the newer desktop app', async () => {
    const { project } = await desktopSession({ selfRunning: false });
    expect(turnApprovalsFor(project)).toEqual({ approvals: 'local', requiresHubApprovals: false });
  });
});

describe('a Hub too old to take requests', () => {
  it('refuses a listed action and says why, and asks here about the rest', async () => {
    const s = await desktopSession({ selfRunning: true });
    const m = machine(s, { marker: false });
    m.allowHere('send_email');
    m.allowHere('purchase');
    m.allowHere('rename');
    const alwaysAskOf = vi.fn(async () => ['outside_message']);
    const refused = await m.ask('send_email', { alwaysAskOf });
    expect(refused).toMatchObject({ hostExit: 1, hostDetail: 'hub_too_old' });
    expect(refused.markdown).toContain('The Hub needs updating');
    expect(alwaysAskOf).toHaveBeenCalledWith(HUB, s.project.id);
    expect((await m.ask('purchase', { alwaysAskOf })).hostDetail).toBe('auto_allowed');
    alwaysAskOf.mockClear();
    expect((await m.ask('rename', { alwaysAskOf })).hostDetail).toBe('auto_allowed');
    expect(alwaysAskOf).not.toHaveBeenCalled();
  });

  it('works as before on a project with no list', async () => {
    const s = await desktopSession({ selfRunning: false });
    const m = machine(s, { marker: false });
    m.allowHere('send_email');
    expect((await m.ask('send_email', { alwaysAskOf: async () => null })).hostDetail).toBe(
      'auto_allowed',
    );
  });

  it('refuses when the project cannot be looked up', async () => {
    const s = await desktopSession({ selfRunning: true });
    const m = machine(s, { marker: false });
    m.allowHere('send_email');
    const outcome = await m.ask('send_email', {
      alwaysAskOf: async () => {
        throw new Error('signed out');
      },
    });
    expect(outcome).toMatchObject({ hostExit: 1, hostDetail: 'hub_unavailable' });
    expect(outcome.markdown).toContain('signed out');
  });

  it("reads the list from the Hub's always-ask route", async () => {
    const via = (project: Project) =>
      fetchAlwaysAsk(HUB, project.id, async (_hub, route) => {
        const res = await request.get(route);
        return new Response(res.text, {
          status: res.status,
          headers: { 'content-type': res.headers['content-type'] as string },
        });
      });
    expect(await via((await desktopSession({ selfRunning: true })).project)).toContain('purchase');
    expect(await via((await desktopSession({ selfRunning: false })).project)).toBeNull();
    const page = async () => new Response('<html>', { headers: { 'content-type': 'text/html' } });
    expect(await fetchAlwaysAsk(HUB, 'p', page)).toBeNull();
    const broken = async () => new Response('{}', { status: 500 });
    await expect(fetchAlwaysAsk(HUB, 'p', broken)).rejects.toThrow('HTTP 500');
  });
});

describe('approvalAnswerTurn', () => {
  it('waits while the machine cannot take the turn', async () => {
    const s = await desktopSession({ selfRunning: true });
    const deps = { registry, ownerOf: () => dev };
    expect(approvalAnswerTurn(row(s), deps)).toBe('wait');
    machine(s, { capabilities: ['turn-mode'] });
    expect(approvalAnswerTurn(row(s), deps)).toBe('wait');
    machine(s);
    expect(approvalAnswerTurn(row(s), deps)).toEqual({
      kind: 'approval-answer',
      actingForUserId: dev,
    });
    expect(approvalAnswerTurn(row(s), { ...deps, workerRefusal: () => 'full' })).toBe('wait');
    expect(approvalAnswerTurn({ ...row(s), runner_kind: null } as SessionRow, deps)).toBeNull();
  });
});

it('does not send a request for a turn that was already stopped', async () => {
  const hub: HubApprovalClient = {
    decidedBy: () => 'hub',
    projectOf: () => null,
    request: vi.fn(),
  };
  const outcome = await runDesktopRunApproval(
    { op: 'request', action: 'send', target: 'x' },
    's1',
    { hub, local: vi.fn(), isCancelled: () => true },
  );
  expect(outcome.hostDetail).toBe('cancelled_before_request');
  expect(hub.request).not.toHaveBeenCalled();
});
