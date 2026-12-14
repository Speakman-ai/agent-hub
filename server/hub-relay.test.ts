/**
 * Hub relay: consult starts and follow-ups from a hub channel, build modes
 * refused, and relayed turns reported back to the channel as batched wakes.
 * Session dispatch and handleChat are mocked; no CLI is spawned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { AppConfig, Project, RouteDeps } from './types.js';
import type { NeedsInputKind } from '../shared/utils/sessionState.js';

const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }));

vi.mock('./background-agent-session.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./background-agent-session.js')>();
  return { ...real, dispatchBackgroundAgentSession: mocks.dispatch };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('./orgs.js');
const { createUser } = await import('./users-store.js');
const { initDb, getStmts, getDb } = await import('./db.js');
const { ensureMainHubChannel, clearHubChatSession, createHubWorkerSession } =
  await import('./hub-assistant.js');
const { createHubChannel } = await import('./hub-channels.js');
const { setSessionOwner } = await import('./session-ownership.js');
const relay = await import('./hub-relay.js');
const { default: createHubRelayRoutes } = await import('./routes/hub-relay.js');
const { augmentChatTurnForHubMode } = await import('./chat.js');
const { default: createSessionDispatchRoutes, dispatchProjectSession } =
  await import('./routes/session-dispatch.js');
const { HUB_RELAY_WAKE_HEADING } = await import('../shared/utils/hubRelay.js');
const { canViewProject } = await import('./project-visibility.js');
const { agentActivity } = await import('./devtools/agent-activity.js');
const { desktopTurnDecision } = await import('./desktop-runner/session-runner.js');
const { automationSourceKnown } = await import('./desktop-runner/cloud-turn.js');
const { serverAgentCaller } = await import('./server-agent-skills.js');

const HUB_CFG = {
  engineValidModels: { 'claude-code': ['claude-opus-5'] },
  engineDefaultModels: { 'claude-code': 'claude-opus-5' },
  dataDir: tmpdir(),
} as unknown as AppConfig;

const project = {
  id: 'web',
  name: 'Web',
  cwd: '/tmp/web',
  agents: [{ id: 'web-dev', name: 'Web Dev', role: 'dev', engine: 'claude-code' }],
} as unknown as Project;

/** A private project the caller does not own: access revoked. */
const secretProject = {
  id: 'secret',
  name: 'Secret',
  cwd: '/tmp/secret',
  visibility: 'private',
  ownerUserId: 'someone-else',
  agents: [{ id: 'sec-dev', name: 'Sec Dev', role: 'dev', engine: 'claude-code' }],
} as unknown as Project;

/** Sessions whose interaction (exit handler, continuation) is still going. */
const interacting = new Set<string>();
/** Sessions whose turn tail still runs. */
const tails = new Set<string>();

/** Project ids the caller was removed from mid-test. */
const revoked = new Set<string>();

let userA = '';
let userB = '';
let hubA = '';
let channelA = '';
let hubB = '';
let handleChat: ReturnType<typeof vi.fn>;
let accept = true;
const activeProcesses = new Map<string, unknown>();
let needsInput: Record<string, NeedsInputKind | null> = {};

function mount(authUserId: string, backgroundStartGraceMs?: number): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { authUserId, authUser: 'x', authRole: 'Owner' });
    next();
  });
  const deps = {
    stmts: getStmts(),
    findProject: (id: string) => (id === 'web' ? project : null),
    findAgent: (agentId: string) =>
      agentId === 'web-dev'
        ? { project, agent: project.agents[0] }
        : agentId === 'sec-dev'
          ? { project: secretProject, agent: secretProject.agents[0] }
          : null,
    broadcast: () => undefined,
    handleChat: (ws: unknown, msg: unknown) =>
      (handleChat as unknown as (ws: unknown, msg: unknown) => Promise<void>)(ws, msg),
    config: HUB_CFG,
  } as unknown as RouteDeps;
  app.use(createHubRelayRoutes(deps, { backgroundStartGraceMs }));
  app.use(createSessionDispatchRoutes(deps));
  return app;
}

function projectSession(id: string, ownerUserId: string, agentId = 'web-dev'): string {
  getStmts().createSession.run(
    id,
    agentId,
    `Session ${id}`,
    'claude-code',
    'claude-opus-5',
    0,
    0,
    1,
  );
  setSessionOwner(id, ownerUserId);
  return id;
}

let msgSeq = 0;
function assistantSays(sessionId: string, content: string): string {
  const id = `m-${++msgSeq}`;
  const at = `2026-12-13 10:00:${String(msgSeq).padStart(2, '0')}`;
  getDb()
    .prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, sessionId, 'assistant', content, at);
  return id;
}

function userSays(sessionId: string, content: string): string {
  const id = `u-${++msgSeq}`;
  getDb()
    .prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, sessionId, 'user', content, '2026-12-13 10:00:00');
  return id;
}

function wakes(): Array<{ sessionId: string; content: string; _hubRelayWake?: boolean }> {
  return handleChat.mock.calls
    .map((c) => c[1] as { sessionId: string; content: string; _hubRelayWake?: boolean })
    .filter((m) => m._hubRelayWake);
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-relay-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userA = createUser({ username: 'relay-a', passwordHash: 'x' }).id;
  userB = createUser({ username: 'relay-b', passwordHash: 'x' }).id;
  const mainA = ensureMainHubChannel({ stmts: getStmts(), userId: userA, config: HUB_CFG });
  hubA = mainA.session.id;
  channelA = mainA.channel.id;
  hubB = ensureMainHubChannel({ stmts: getStmts(), userId: userB, config: HUB_CFG }).session.id;
  mocks.dispatch.mockReset();
  mocks.dispatch.mockImplementation((_p: unknown, opts: { sessionMode?: string }) => ({
    sessionId: 'started-1',
    agentId: 'web-dev',
    mode: opts.sessionMode ?? 'manual',
    skippedSkills: [],
  }));
  accept = true;
  revoked.clear();
  interacting.clear();
  tails.clear();
  activeProcesses.clear();
  needsInput = {};
  msgSeq = 0;
  handleChat = vi.fn(
    async (_ws: unknown, msg: { _onUserMessagePersisted?: (ok: boolean) => void }) => {
      msg._onUserMessagePersisted?.(accept);
    },
  );
  relay.resetHubRelay();
  relay.initHubRelay(relayDeps());
});

function relayDeps(): Parameters<typeof relay.initHubRelay>[0] {
  return {
    stmts: getStmts(),
    dispatchStmts: getStmts(),
    dispatchProject: dispatchProjectSession,
    handleChat: handleChat as never,
    activeProcesses,
    settleMs: 10,
    batchMs: 100,
    retryBaseMs: 50,
    exhaustedRetryMs: 1_000_000_000,
    restoreGraceMs: 20,
    needsInput: (id) => needsInput[id] ?? null,
    interactionActive: (id) => interacting.has(id),
    turnTailPending: (id) => tails.has(id),
    projectOfAgent: (agentId) =>
      agentId === 'web-dev' ? project : agentId === 'sec-dev' ? secretProject : null,
    canOwnerUseProject: (ownerUserId, p) =>
      !revoked.has(p.id) && canViewProject(p, serverAgentCaller(ownerUserId)),
  };
}

afterEach(() => {
  relay.resetHubRelay();
  vi.useRealTimers();
});

describe('POST /api/me/relay/sessions', () => {
  it('starts a consult session from a hub channel without a confirm, recording the channel', async () => {
    const res = await request(mount(userA))
      .post('/api/me/relay/sessions')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ projectId: 'web', agentId: 'web-dev', prompt: 'How does login work?' })
      .expect(201);
    expect(res.body).toMatchObject({
      sessionId: 'started-1',
      mode: 'consult',
      channelId: channelA,
    });
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch.mock.calls[0]![1]).toMatchObject({
      sessionMode: 'consult',
      ownerUserId: userA,
      prompt: 'How does login work?',
    });
    // An ordinary project session: listed in its project, not hidden as a worker.
    expect(mocks.dispatch.mock.calls[0]![2]).not.toHaveProperty('spawnedFromSessionId');
    expect(relay.getHubRelaySession('started-1')).toMatchObject({
      channel_id: channelA,
      owner_user_id: userA,
      mode: 'consult',
    });
  });

  it('starts a build at Build or Build and Review without a tap', async () => {
    for (const mode of ['manual', 'review']) {
      mocks.dispatch.mockClear();
      const res = await request(mount(userA))
        .post('/api/me/relay/sessions')
        .set('X-Agent-Hub-Session-Id', hubA)
        .send({ projectId: 'web', agentId: 'web-dev', prompt: 'Add a --version flag', mode })
        .expect(201);
      expect(res.body).toMatchObject({ sessionId: 'started-1', mode, channelId: channelA });
      expect(mocks.dispatch.mock.calls[0]![1]).toMatchObject({ sessionMode: mode });
      expect(mocks.dispatch.mock.calls[0]![2]).not.toHaveProperty('spawnedFromSessionId');
    }
    expect(relay.getHubRelaySession('started-1')).toMatchObject({ channel_id: channelA });
  });

  it('tells the channel a project session now reports to it', async () => {
    const broadcast = vi.fn();
    relay.resetHubRelay();
    relay.initHubRelay({ ...relayDeps(), broadcast });
    mocks.dispatch.mockImplementation((_p: unknown, opts: { sessionMode?: string }) => {
      projectSession('started-live', userA);
      return {
        sessionId: 'started-live',
        agentId: 'web-dev',
        mode: opts.sessionMode ?? 'manual',
        skippedSkills: [],
      };
    });
    await request(mount(userA))
      .post('/api/me/relay/sessions')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ projectId: 'web', agentId: 'web-dev', prompt: 'Add a flag', mode: 'manual' })
      .expect(201);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'hub_relay_session',
        sessionId: 'started-live',
        session: expect.objectContaining({ id: 'started-live', relay_parent_session_id: hubA }),
      }),
    );
  });

  it('refuses Push and Auto Merge: they need the person to tap Start', async () => {
    for (const mode of ['push', 'merge']) {
      const res = await request(mount(userA))
        .post('/api/me/relay/sessions')
        .set('X-Agent-Hub-Session-Id', hubA)
        .send({ projectId: 'web', agentId: 'web-dev', prompt: 'Fix login', mode })
        .expect(409);
      expect(res.body.code).toBe('confirm_required');
    }
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('refuses callers that are not their own hub channel', async () => {
    projectSession('proj-a', userA);
    await request(mount(userA))
      .post('/api/me/relay/sessions')
      .set('X-Agent-Hub-Session-Id', 'proj-a')
      .send({ projectId: 'web', prompt: 'q' })
      .expect(403);
    const other = await request(mount(userA))
      .post('/api/me/relay/sessions')
      .set('X-Agent-Hub-Session-Id', hubB)
      .send({ projectId: 'web', prompt: 'q' })
      .expect(403);
    expect(other.body.code).toBe('not_session_owner');
    await request(mount(userA))
      .post('/api/me/relay/sessions')
      .send({ projectId: 'web', prompt: 'q' })
      .expect(400);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});

describe('POST /api/me/relay/sessions/:sessionId/messages', () => {
  it('sends a follow-up to a session relayed from the channel', async () => {
    projectSession('rel-1', userA);
    relay.recordHubRelaySession({
      sessionId: 'rel-1',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    const res = await request(mount(userA))
      .post('/api/me/relay/sessions/rel-1/messages')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ content: 'And logout?' })
      .expect(200);
    expect(res.body).toEqual({ ok: true, sessionId: 'rel-1', channelId: channelA });
    expect(handleChat.mock.calls[0]![1]).toMatchObject({
      sessionId: 'rel-1',
      agentId: 'web-dev',
      content: 'And logout?',
    });
  });

  it('sends follow-ups as owner-attributed hub-relay automation that desktop admission accepts', async () => {
    projectSession('rel-desk', userA);
    relay.recordHubRelaySession({
      sessionId: 'rel-desk',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'manual',
    });
    await request(mount(userA))
      .post('/api/me/relay/sessions/rel-desk/messages')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ content: 'Status?' })
      .expect(200);
    const msg = handleChat.mock.calls[0]![1] as { _desktopTurnSource?: unknown };
    expect(msg._desktopTurnSource).toEqual({
      kind: 'hub-relay',
      actingForUserId: userA,
      ref: channelA,
    });
    const target = { kind: 'desktop' as const, machineId: 'mac-1', machineName: 'Mac' };
    // The sender chat.ts builds for a server-side turn (no socket).
    const sender = {
      senderUserId: null,
      fromServer: true,
      fromQueue: false,
      source: msg._desktopTurnSource as never,
    };
    expect(
      desktopTurnDecision(target, userA, sender, { online: true, automatedTurnsAllowed: true }),
    ).toEqual({ action: 'allow' });
    expect(
      desktopTurnDecision(target, userA, sender, { online: true, automatedTurnsAllowed: false }),
    ).toMatchObject({ action: 'refuse', code: 'automation_off' });
    expect(
      desktopTurnDecision(target, userA, sender, { online: false, automatedTurnsAllowed: true }),
    ).toMatchObject({ action: 'hold' });
    // Another user's relay source is refused on this owner's machine.
    expect(
      desktopTurnDecision(target, userB, sender, { online: true, automatedTurnsAllowed: true }),
    ).toMatchObject({ action: 'refuse', code: 'not_owners_automation' });
    // Without a source, the same server call was refused as unattributed.
    expect(
      desktopTurnDecision(
        target,
        userA,
        { ...sender, source: null },
        { online: true, automatedTurnsAllowed: true },
      ),
    ).toMatchObject({ action: 'refuse', code: 'unattributed' });
  });

  it('leaves the hub-relay source off the frame for an app that does not know it', () => {
    const source = relay.hubRelayTurnSource(userA, channelA);
    const automation = { source: source.kind, actingForUserId: userA, ref: channelA };
    const registry = (known: boolean) =>
      ({ supports: () => known }) as unknown as Parameters<
        typeof automationSourceKnown
      >[0]['registry'];
    const args = { ownerUserId: userA };
    const target = { machineId: 'mac-1' };
    expect(automationSourceKnown({ registry: registry(true) }, args, target, automation)).toBe(
      true,
    );
    expect(automationSourceKnown({ registry: registry(false) }, args, target, automation)).toBe(
      false,
    );
    expect(
      automationSourceKnown({ registry: registry(false) }, args, target, {
        ...automation,
        source: 'poller',
      }),
    ).toBe(true);
  });

  it("returns 403 for another user's session, even one they relayed", async () => {
    const channelB = ensureMainHubChannel({ stmts: getStmts(), userId: userB, config: HUB_CFG })
      .channel.id;
    projectSession('rel-b', userB);
    relay.recordHubRelaySession({
      sessionId: 'rel-b',
      channelId: channelB,
      ownerUserId: userB,
      mode: 'consult',
    });
    const res = await request(mount(userA))
      .post('/api/me/relay/sessions/rel-b/messages')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ content: 'hi' })
      .expect(403);
    expect(res.body.code).toBe('not_session_owner');
    expect(handleChat).not.toHaveBeenCalled();
  });

  it('returns 403 once the caller lost access to the session project', async () => {
    projectSession('rel-sec', userA, 'sec-dev');
    relay.recordHubRelaySession({
      sessionId: 'rel-sec',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    const res = await request(mount(userA))
      .post('/api/me/relay/sessions/rel-sec/messages')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ content: 'hi' })
      .expect(403);
    expect(res.body.code).toBe('project_forbidden');
    expect(handleChat).not.toHaveBeenCalled();
  });

  it('refuses a follow-up from another channel so earlier answers keep their destination', async () => {
    vi.useFakeTimers();
    const channelB = createHubChannel({
      stmts: getStmts(),
      userId: userA,
      config: HUB_CFG,
      name: 'Other',
    });
    projectSession('rel-ab', userA);
    relay.recordHubRelaySession({
      sessionId: 'rel-ab',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    // Channel A's turn is still running when channel B tries a follow-up.
    activeProcesses.set('rel-ab', {});
    userSays('rel-ab', 'Question from A');
    const res = await request(mount(userA))
      .post('/api/me/relay/sessions/rel-ab/messages')
      .set('X-Agent-Hub-Session-Id', channelB.sessionId)
      .send({ content: 'Question from B' })
      .expect(403);
    expect(res.body.code).toBe('other_channel');
    expect(handleChat).not.toHaveBeenCalled();
    expect(relay.getHubRelaySession('rel-ab')!.channel_id).toBe(channelA);
    // A's answer still goes to A.
    assistantSays('rel-ab', 'Answer for A');
    activeProcesses.delete('rel-ab');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: 'rel-ab' });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]!.sessionId).toBe(hubA);
    expect(wakes()[0]!.content).toContain('> Answer for A');
  });

  it('never re-points a relayed session once its origin is recorded', () => {
    const channelB = createHubChannel({
      stmts: getStmts(),
      userId: userA,
      config: HUB_CFG,
      name: 'Second',
    });
    relay.recordHubRelaySession({
      sessionId: 'rel-fixed',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    relay.recordHubRelaySession({
      sessionId: 'rel-fixed',
      channelId: channelB.id,
      ownerUserId: userA,
      mode: 'consult',
    });
    expect(relay.getHubRelaySession('rel-fixed')!.channel_id).toBe(channelA);
  });

  it('returns 403 for an own session the hub did not relay', async () => {
    projectSession('mine', userA);
    const res = await request(mount(userA))
      .post('/api/me/relay/sessions/mine/messages')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ content: 'hi' })
      .expect(403);
    expect(res.body.code).toBe('not_relayed');
  });

  it('returns 409 when the session refuses the turn', async () => {
    accept = false;
    projectSession('rel-2', userA);
    relay.recordHubRelaySession({
      sessionId: 'rel-2',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    await request(mount(userA))
      .post('/api/me/relay/sessions/rel-2/messages')
      .set('X-Agent-Hub-Session-Id', hubA)
      .send({ content: 'hi' })
      .expect(409);
  });
});

describe('forward cards in a hub channel', () => {
  it('records the session a tapped card starts, so it reports back', async () => {
    await request(mount(userA))
      .post('/api/projects/web/sessions/dispatch')
      .send({
        prompt: 'Fix login',
        agentId: 'web-dev',
        mode: 'manual',
        idempotencyKey: `session-forward:${hubA}:msg-1:fw-1:0`,
      })
      .expect(201);
    expect(relay.getHubRelaySession('started-1')).toMatchObject({
      channel_id: channelA,
      mode: 'manual',
    });
    // It stays an ordinary project session.
    expect(mocks.dispatch.mock.calls[0]![2]).not.toHaveProperty('spawnedFromSessionId');
  });

  it('ignores cards tapped outside hub channels', async () => {
    projectSession('plain', userA);
    await request(mount(userA))
      .post('/api/projects/web/sessions/dispatch')
      .send({ prompt: 'Fix login', idempotencyKey: 'session-forward:plain:msg-1:fw-1:0' })
      .expect(201);
    expect(relay.getHubRelaySession('started-1')).toBeNull();
    expect(mocks.dispatch.mock.calls[0]![2]).not.toHaveProperty('spawnedFromSessionId');
  });

  it('adds the compact Start action only in a hub channel', () => {
    projectSession('plain2', userA);
    const event = {
      type: 'session_forward',
      forwardId: 'fw-1',
      projectId: 'web',
      agentId: 'web-dev',
      name: 'Fix login',
      summary: 'Fix the redirect',
      prompt: 'Fix it',
      mode: 'review' as const,
    };
    expect(relay.decorateHubForwardEvent(hubA, event)).toMatchObject({
      ...event,
      inlineAction: {
        kind: 'hub_relay_start',
        forwardId: 'fw-1',
        projectId: 'web',
        agentId: 'web-dev',
        mode: 'review',
        label: 'Start build and review',
      },
    });
    expect(relay.decorateHubForwardEvent('plain2', event)).not.toHaveProperty('inlineAction');
  });
});

describe('report-back wakes', () => {
  function relayed(id: string): string {
    projectSession(id, userA);
    relay.recordHubRelaySession({
      sessionId: id,
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    return id;
  }

  it('wakes the origin channel with the final reply and a session link when a turn ends', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-3');
    assistantSays(id, `Login uses OAuth.\n${'x'.repeat(10_000)}\nConclusion: it works.`);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(200);
    const sent = wakes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sessionId).toBe(hubA);
    expect(sent[0]!.content.startsWith(HUB_RELAY_WAKE_HEADING)).toBe(true);
    expect(sent[0]!.content).toMatch(/Link: @\[Session rel\\?-3\]\(session:rel-3\)/);
    expect(sent[0]!.content).toContain('> Login uses OAuth.');
    expect(sent[0]!.content).toContain('Conclusion: it works.');
    expect(sent[0]!.content).toContain('middle of the reply cut');
    expect(sent[0]!.content.length).toBeLessThan(6_000);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);

    // The same reply is not reported twice.
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(200);
    expect(wakes()).toHaveLength(1);
  });

  it('batches results from sessions that finish close together into one wake', async () => {
    vi.useFakeTimers();
    const a = relayed('rel-a');
    const b = relayed('rel-b2');
    assistantSays(a, 'Answer A');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: a });
    await vi.advanceTimersByTimeAsync(40);
    assistantSays(b, 'Answer B');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: b });
    await vi.advanceTimersByTimeAsync(300);
    const sent = wakes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('2 sessions you started');
    expect(sent[0]!.content).toContain('> Answer A');
    expect(sent[0]!.content).toContain('> Answer B');
  });

  it('tells the channel when a relayed session needs input', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-4');
    needsInput[id] = 'approval';
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: id,
      needsInput: 'approval',
    });
    await vi.advanceTimersByTimeAsync(200);
    const sent = wakes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('approve an action');
    expect(sent[0]!.content).toContain('(session:rel-4)');

    // A question left at turn end is reported with the reply.
    const q = relayed('rel-5');
    assistantSays(q, 'Which environment?');
    needsInput[q] = 'question';
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: q });
    await vi.advanceTimersByTimeAsync(200);
    expect(wakes()).toHaveLength(2);
    expect(wakes()[1]!.content).toContain('waiting on an answer from the user');
    expect(wakes()[1]!.content).toContain('> Which environment?');
  });

  it('drops a needs-input notice resolved before the wake goes out', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-11');
    needsInput[id] = 'approval';
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: id,
      needsInput: 'approval',
    });
    await vi.advanceTimersByTimeAsync(20);
    needsInput[id] = null;
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: id,
      needsInput: null,
    });
    assistantSays(id, 'Approved and finished');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    const sent = wakes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('> Approved and finished');
    expect(sent[0]!.content).not.toContain('approve an action');
  });

  it('sends no wake when the only report was a resolved request', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-12');
    needsInput[id] = 'approval';
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: id,
      needsInput: 'approval',
    });
    // Answered while the channel was busy, before anything cleared the row.
    activeProcesses.set(hubA, {});
    await vi.advanceTimersByTimeAsync(200);
    needsInput[id] = null;
    activeProcesses.delete(hubA);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: hubA });
    await vi.advanceTimersByTimeAsync(10);
    expect(wakes()).toHaveLength(0);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
  });

  it('waits for the channel’s own turn to end before waking it', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-6');
    activeProcesses.set(hubA, {});
    assistantSays(id, 'Done');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(0);
    activeProcesses.delete(hubA);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: hubA });
    await vi.advanceTimersByTimeAsync(10);
    expect(wakes()).toHaveLength(1);
  });

  it('keeps reports when the wake is refused and retries', async () => {
    vi.useFakeTimers();
    accept = false;
    const id = relayed('rel-7');
    assistantSays(id, 'Result');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(130);
    expect(wakes()).toHaveLength(1);
    expect(relay.listHubRelayReports(channelA)).toHaveLength(1);
    accept = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(wakes().length).toBeGreaterThanOrEqual(2);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
  });

  it('reports to the channel’s new session after a clear', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-8');
    const cleared = clearHubChatSession({ stmts: getStmts(), userId: userA, config: HUB_CFG });
    assistantSays(id, 'After clear');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(200);
    expect(wakes()[0]!.sessionId).toBe(cleared.session.id);
    expect(cleared.session.id).not.toBe(hubA);
  });

  it('settles a session whose turn ended just before a restart', async () => {
    vi.useFakeTimers();
    const done = relayed('rel-13');
    assistantSays(done, 'Answer saved before the restart');
    const old = relayed('rel-14');
    const reported = assistantSays(old, 'Already reported');
    getDb()
      .prepare('UPDATE hub_relay_sessions SET last_reported_message_id = ? WHERE session_id = ?')
      .run(reported, old);
    // Restart: the in-memory settle timer is gone, no turn-end broadcast comes.
    relay.resetHubRelay();
    relay.initHubRelay(relayDeps());
    await vi.advanceTimersByTimeAsync(300);
    const sent = wakes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('> Answer saved before the restart');
    expect(sent[0]!.content).not.toContain('Already reported');
  });

  it('retries on the channel turn end after the fast retries run out', async () => {
    vi.useFakeTimers();
    accept = false;
    const id = relayed('rel-15');
    assistantSays(id, 'Stranded answer');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(10_000);
    const attempts = wakes().length;
    expect(attempts).toBe(7);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wakes()).toHaveLength(attempts);
    accept = true;
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: hubA });
    await vi.advanceTimersByTimeAsync(10);
    expect(wakes()).toHaveLength(attempts + 1);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
  });

  it('drops a report when access to the project is revoked before the wake', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-16');
    assistantSays(id, 'Confidential answer');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(20);
    expect(relay.listHubRelayReports(channelA)).toHaveLength(1);
    revoked.add('web');
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(0);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
  });

  it('drops reports restored after a restart once access is gone', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-17');
    assistantSays(id, 'Queued before restart');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(20);
    relay.resetHubRelay();
    revoked.add('web');
    relay.initHubRelay(relayDeps());
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(0);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
  });

  it("reports the owner's own Server Agent worker back to the channel", async () => {
    vi.useFakeTimers();
    const worker = createHubWorkerSession({
      stmts: getStmts(),
      userId: userA,
      config: HUB_CFG,
      name: 'Send the invoice',
      parentSessionId: hubA,
    });
    relay.recordHubRelaySession({
      sessionId: worker.id,
      channelId: channelA,
      ownerUserId: userA,
      mode: 'manual',
    });
    assistantSays(worker.id, 'Drafted the cover note.');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: worker.id });
    await vi.advanceTimersByTimeAsync(300);
    const sent = wakes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sessionId).toBe(hubA);
    expect(sent[0]!.content).toContain('> Drafted the cover note.');
  });

  describe('background runs', () => {
    const backgroundRun = () => {
      const worker = createHubWorkerSession({
        stmts: getStmts(),
        userId: userA,
        config: HUB_CFG,
        name: 'Send the invoice',
        parentSessionId: hubA,
      });
      relay.recordHubRelaySession({
        sessionId: worker.id,
        channelId: channelA,
        ownerUserId: userA,
        mode: 'background',
      });
      return worker.id;
    };
    const closed = (id: string) =>
      Boolean((getStmts().getSession.get(id) as { deleted_at: string | null }).deleted_at);

    it('closes itself once its result is queued, and the result still reaches the channel', async () => {
      vi.useFakeTimers();
      const broadcast = vi.fn();
      relay.resetHubRelay();
      relay.initHubRelay({ ...relayDeps(), broadcast });
      const run = backgroundRun();
      assistantSays(run, 'Marked both todos done.');
      relay.observeBroadcastForHubRelay({ type: 'done', sessionId: run });
      await vi.advanceTimersByTimeAsync(50);
      expect(closed(run)).toBe(true);
      expect(broadcast).toHaveBeenCalledWith({ type: 'session_deleted', sessionId: run });

      await vi.advanceTimersByTimeAsync(300);
      const sent = wakes();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.sessionId).toBe(hubA);
      expect(sent[0]!.content).toContain('> Marked both todos done.');
      // Nothing to open any more: the assistant gets no link to hand out.
      expect(sent[0]!.content).not.toContain('Link:');
      expect(sent[0]!.content).not.toContain(run);
    });

    it('releases what it holds when it closes, and closes even when that fails', async () => {
      vi.useFakeTimers();
      const release = vi.fn(async (_id: string) => undefined);
      relay.resetHubRelay();
      relay.initHubRelay({ ...relayDeps(), releaseSessionResources: release });
      const done = backgroundRun();
      assistantSays(done, 'Read the page.');
      relay.observeBroadcastForHubRelay({ type: 'done', sessionId: done });
      await vi.advanceTimersByTimeAsync(50);
      expect(closed(done)).toBe(true);
      expect(release).toHaveBeenCalledWith(done);

      // A run still waiting on the person keeps its browser.
      const waiting = backgroundRun();
      assistantSays(waiting, 'Sign in so I can read it.');
      needsInput[waiting] = 'approval';
      relay.observeBroadcastForHubRelay({ type: 'done', sessionId: waiting });
      await vi.advanceTimersByTimeAsync(50);
      expect(closed(waiting)).toBe(false);
      expect(release).not.toHaveBeenCalledWith(waiting);

      // One whose turn was rejected is cleaned up too, and a failing cleanup
      // does not leave it open.
      release.mockRejectedValueOnce(new Error('chromium gone'));
      const failed = backgroundRun();
      relay.failBackgroundRun(failed, 'engine offline', { report: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toHaveBeenCalledWith(failed);
      expect(closed(failed)).toBe(true);
    });

    it('stays open while it waits on the person, then closes after the turn they unblock', async () => {
      vi.useFakeTimers();
      const run = backgroundRun();
      assistantSays(run, 'I need your approval to send it.');
      needsInput[run] = 'approval';
      relay.observeBroadcastForHubRelay({ type: 'done', sessionId: run });
      await vi.advanceTimersByTimeAsync(300);
      expect(closed(run)).toBe(false);
      expect(wakes()[0]!.content).toContain('Link:');

      delete needsInput[run];
      assistantSays(run, 'Sent.');
      relay.observeBroadcastForHubRelay({ type: 'done', sessionId: run });
      await vi.advanceTimersByTimeAsync(50);
      expect(closed(run)).toBe(true);
    });

    it('launches a real build session for its channel', async () => {
      const run = backgroundRun();
      const res = await request(mount(userA))
        .post('/api/me/relay/sessions')
        .set('X-Agent-Hub-Session-Id', run)
        .send({ projectId: 'web', agentId: 'web-dev', prompt: 'Add a flag', mode: 'manual' })
        .expect(201);
      expect(res.body).toMatchObject({ sessionId: 'started-1', mode: 'manual' });
      expect(relay.getHubRelaySession('started-1')).toMatchObject({
        channel_id: channelA,
        mode: 'manual',
      });
    });

    it('is started by the channel offloading a task, and only by the channel', async () => {
      const res = await request(mount(userA))
        .post('/api/me/relay/background')
        .set('X-Agent-Hub-Session-Id', hubA)
        .send({ name: 'Add dark mode', task: 'Add a dark mode toggle to the Web project.' })
        .expect(201);
      expect(res.body.channelId).toBe(channelA);
      const runId = res.body.sessionId as string;
      expect(relay.getHubRelaySession(runId)).toMatchObject({
        channel_id: channelA,
        mode: 'background',
      });
      expect(getStmts().getSpawnedSessions.all(hubA)).toEqual([
        expect.objectContaining({ id: runId, name: 'Add dark mode' }),
      ]);
      const started = handleChat.mock.calls.map(
        (c) => c[1] as { sessionId: string; content: string },
      );
      expect(started).toHaveLength(1);
      expect(started[0]!.sessionId).toBe(runId);
      expect(started[0]!.content).toContain('Add a dark mode toggle to the Web project.');
      expect(started[0]!.content).toContain('--mode manual');

      // A run cannot offload again, and another user cannot use this channel.
      await request(mount(userA))
        .post('/api/me/relay/background')
        .set('X-Agent-Hub-Session-Id', runId)
        .send({ name: 'x', task: 'y' })
        .expect(403);
      await request(mount(userB))
        .post('/api/me/relay/background')
        .set('X-Agent-Hub-Session-Id', hubA)
        .send({ name: 'x', task: 'y' })
        .expect(403);
      expect(handleChat).toHaveBeenCalledTimes(1);
    });

    it('reports a start that fails at once to the caller and closes the run', async () => {
      handleChat.mockRejectedValueOnce(new Error('engine offline'));
      const res = await request(mount(userA))
        .post('/api/me/relay/background')
        .set('X-Agent-Hub-Session-Id', hubA)
        .send({ name: 'Add dark mode', task: 'Add a dark mode toggle.' })
        .expect(502);
      expect(res.body).toMatchObject({ code: 'background_start_failed' });
      expect(res.body.error).toContain('engine offline');
      const runs = getDb()
        .prepare("SELECT session_id FROM hub_relay_sessions WHERE mode = 'background'")
        .all() as Array<{ session_id: string }>;
      expect(runs).toHaveLength(1);
      expect(closed(runs[0]!.session_id)).toBe(true);
      // The caller is the channel's own assistant, so the channel gets no second report.
      expect(relay.listHubRelayReports(channelA)).toEqual([]);
    });

    it('tells the channel when the turn fails after the route answered, and closes the run', async () => {
      let fail: (err: Error) => void = () => undefined;
      handleChat.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            fail = reject;
          }),
      );
      const res = await request(mount(userA, 5))
        .post('/api/me/relay/background')
        .set('X-Agent-Hub-Session-Id', hubA)
        .send({ name: 'Add dark mode', task: 'Add a dark mode toggle.' })
        .expect(201);
      const runId = res.body.sessionId as string;
      expect(closed(runId)).toBe(false);

      fail(new Error('worktree setup failed'));
      await vi.waitFor(() => expect(closed(runId)).toBe(true));
      expect(relay.listHubRelayReports(channelA)).toEqual([
        expect.objectContaining({
          session_id: runId,
          kind: 'error',
          detail: expect.stringContaining('worktree setup failed'),
        }),
      ]);
      await vi.waitFor(() => expect(wakes()).toHaveLength(1));
      expect(wakes()[0]!.sessionId).toBe(hubA);
      expect(wakes()[0]!.content).toContain('worktree setup failed');
    });

    it('gets its own instructions: it starts builds itself and is not told to offload', () => {
      const run = backgroundRun();
      const assemble = (sessionId: string) =>
        augmentChatTurnForHubMode({
          session: { session_mode: 'hub' },
          paths: { skillsDir: tmpdir() },
          sessionId,
          stmts: getStmts(),
          broadcast: () => undefined,
          loadSkills: false,
        }).preamble;
      const worker = assemble(run);
      expect(worker).toContain('running one task in the background');
      expect(worker).toContain('--mode manual');
      expect(worker).toContain('`relay.sh background` is for the channel only');
      expect(worker).not.toContain('offload it');
      expect(worker).not.toContain('Do not start the build yourself');
      expect(worker).not.toContain('```agenthub:forward');
      // The channel itself keeps offloading.
      const channel = assemble(hubA);
      expect(channel).toContain('Do not start the build yourself');
      expect(channel).not.toContain('running one task in the background');
    });

    it('starts a consult for its channel, which then reports to that channel', async () => {
      const run = backgroundRun();
      const res = await request(mount(userA))
        .post('/api/me/relay/sessions')
        .set('X-Agent-Hub-Session-Id', run)
        .send({ projectId: 'web', agentId: 'web-dev', prompt: 'Why did lint fail?' })
        .expect(201);
      expect(res.body).toMatchObject({ sessionId: 'started-1', channelId: channelA });
      expect(mocks.dispatch.mock.calls[0]![2]).not.toHaveProperty('spawnedFromSessionId');
      expect(relay.getHubRelaySession('started-1')).toMatchObject({
        channel_id: channelA,
        mode: 'consult',
      });
    });

    it("an ordinary Server Agent worker cannot use the relay, nor another user's run", async () => {
      const worker = createHubWorkerSession({
        stmts: getStmts(),
        userId: userA,
        config: HUB_CFG,
        name: 'Plain worker',
        parentSessionId: hubA,
      });
      await request(mount(userA))
        .post('/api/me/relay/sessions')
        .set('X-Agent-Hub-Session-Id', worker.id)
        .send({ projectId: 'web', agentId: 'web-dev', prompt: 'x' })
        .expect(403);
      const run = backgroundRun();
      await request(mount(userB))
        .post('/api/me/relay/sessions')
        .set('X-Agent-Hub-Session-Id', run)
        .send({ projectId: 'web', agentId: 'web-dev', prompt: 'x' })
        .expect(403);
      expect(mocks.dispatch).not.toHaveBeenCalled();
    });
  });

  it("a channel's Server Agent worker is never adopted as Everything", () => {
    const worker = createHubWorkerSession({
      stmts: getStmts(),
      userId: userA,
      config: HUB_CFG,
      name: 'Send the invoice',
      parentSessionId: hubA,
    });
    relay.recordHubRelaySession({
      sessionId: worker.id,
      channelId: channelA,
      ownerUserId: userA,
      mode: 'manual',
    });
    const attached = () =>
      (getStmts().getSession.get(worker.id) as { spawned_from_session_id: string | null })
        .spawned_from_session_id;
    // A write to the channel session's mode keeps its workers attached.
    getStmts().updateSessionMode.run('hub', hubA);
    expect(attached()).toBe(hubA);
    // Archiving Everything detaches the worker, which leaves it an unclaimed
    // Server Agent session. The next Everything is a fresh session, not that one.
    getStmts().softDeleteSession.run(hubA);
    expect(attached()).toBeNull();
    const next = ensureMainHubChannel({ stmts: getStmts(), userId: userA, config: HUB_CFG });
    expect(next.session.id).not.toBe(worker.id);
    expect(next.session.id).not.toBe(hubA);
  });

  it('never queues answers or notices from a project the owner cannot see', async () => {
    vi.useFakeTimers();
    projectSession('rel-sec2', userA, 'sec-dev');
    relay.recordHubRelaySession({
      sessionId: 'rel-sec2',
      channelId: channelA,
      ownerUserId: userA,
      mode: 'consult',
    });
    assistantSays('rel-sec2', 'Private answer');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: 'rel-sec2' });
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: 'rel-sec2',
      needsInput: 'approval',
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
    expect(wakes()).toHaveLength(0);
  });

  it('reports a failed turn even across a restart before the settle', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-18');
    relay.observeBroadcastForHubRelay({ type: 'error', sessionId: id, error: 'out of credits' });
    relay.resetHubRelay();
    relay.initHubRelay(relayDeps());
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]!.content).toContain('the turn failed: out of credits');
  });

  it('reports a turn that streamed text and then failed as both reply and failure', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-19');
    assistantSays(id, 'Started checking the logs');
    relay.observeBroadcastForHubRelay({ type: 'error', sessionId: id, error: 'rate limited' });
    await vi.advanceTimersByTimeAsync(300);
    const content = wakes()[0]!.content;
    expect(content).toContain('> Started checking the logs');
    expect(content).toContain('the turn failed: rate limited');
  });

  it('reads a failed turn from the session record when the error broadcast was missed', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-20');
    assistantSays(id, 'Partial output');
    getStmts().updateSessionLastTurnError.run('engine exited with code 1', id);
    relay.resetHubRelay();
    relay.initHubRelay(relayDeps());
    await vi.advanceTimersByTimeAsync(300);
    const content = wakes()[0]!.content;
    expect(content).toContain('> Partial output');
    expect(content).toContain('the turn failed: engine exited with code 1');
    // Settling again does not repeat the old failure.
    relay.settleRelayedSession(id);
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
  });

  it('tells the channel about a disputed review that arrives after the reply was delivered', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-21');
    assistantSays(id, 'Fix is committed');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
    // Finalize ends later with a disputed review; no chat turn ends.
    needsInput[id] = 'review_disputed';
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: id,
      needsInput: 'review_disputed',
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(2);
    expect(wakes()[1]!.content).toContain('rule on a disputed review');
    expect(wakes()[1]!.content).not.toContain('Fix is committed');
  });

  it('reports a question once when its broadcast and the turn end both see it', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-22');
    assistantSays(id, 'Which branch?');
    needsInput[id] = 'question';
    relay.observeBroadcastForHubRelay({
      type: 'session_needs_input',
      sessionId: id,
      needsInput: 'question',
    });
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
    const content = wakes()[0]!.content;
    expect(content).toContain('> Which branch?');
    expect(content.match(/waiting on an answer/g)).toHaveLength(1);
  });

  it('reports both answers when a follow-up was queued while the first turn ran', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-23');
    userSays(id, 'Question A');
    assistantSays(id, 'Answer A');
    // Turn A ends while follow-up B is already queued: the session stays busy.
    activeProcesses.set(id, {});
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(50);
    // B is promoted after A's reply and runs.
    userSays(id, 'Question B');
    assistantSays(id, 'Answer B');
    activeProcesses.delete(id);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
    const content = wakes()[0]!.content;
    expect(content).toContain('> Answer A');
    expect(content).toContain('> Answer B');
    expect(content.indexOf('> Answer A')).toBeLessThan(content.indexOf('> Answer B'));
  });

  it('reports a turn whose answer is followed by more than 100 rows before the session idles', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-25');
    userSays(id, 'Question A');
    assistantSays(id, 'Answer A');
    activeProcesses.set(id, {});
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(50);
    // Queued follow-ups run while A waits to be settled: 60 turns, 120 rows.
    for (let i = 0; i < 60; i++) {
      userSays(id, `Question ${i}`);
      assistantSays(id, `Answer ${i}`);
    }
    activeProcesses.delete(id);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    const content = wakes()
      .map((w) => w.content)
      .join('\n');
    expect(content).toContain('> Answer A');
    expect(content).toContain('> Answer 0\n');
    expect(content).toContain('> Answer 59');
  });

  it('resumes after the reported message and skips nothing when the cursor is far back', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-26');
    userSays(id, 'Q1');
    const first = assistantSays(id, 'Already sent');
    getDb()
      .prepare('UPDATE hub_relay_sessions SET last_reported_message_id = ? WHERE session_id = ?')
      .run(first, id);
    for (let i = 0; i < 120; i++) userSays(id, `filler ${i}`);
    assistantSays(id, 'Fresh answer');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    const content = wakes()[0]!.content;
    expect(content).toContain('> Fresh answer');
    expect(content).not.toContain('Already sent');
  });

  it('waits through a slow turn tail and continuation, then relays only the final answer', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-27');
    userSays(id, 'Check the deploy');
    assistantSays(id, 'Let me look at the logs');
    // done fires; the CLI is gone but the tail and the ReAct continuation are not.
    interacting.add(id);
    tails.add(id);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
    tails.delete(id);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
    // The continuation answers and the interaction ends.
    assistantSays(id, 'The deploy is green');
    interacting.delete(id);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]!.content).toContain('> The deploy is green');
    expect(wakes()[0]!.content).not.toContain('Let me look at the logs');
  });

  it('holds a channel wake while the hub session’s interaction is still going', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-28');
    assistantSays(id, 'Result');
    interacting.add(hubA);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(wakes()).toHaveLength(0);
    interacting.delete(hubA);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: hubA });
    await vi.advanceTimersByTimeAsync(10);
    expect(wakes()).toHaveLength(1);
  });

  it('uses the process-wide interaction tracker by default', async () => {
    vi.useFakeTimers();
    relay.resetHubRelay();
    const { interactionActive: _a, turnTailPending: _t, ...defaults } = relayDeps();
    relay.initHubRelay(defaults);
    const id = relayed('rel-29');
    assistantSays(id, 'Intermediate');
    const release = agentActivity.begin(id);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wakes()).toHaveLength(1);
  });

  it('splits a long backlog into wakes under the byte budget, keeping every report until it is sent', async () => {
    vi.useFakeTimers();
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const id = relayed(`rel-long-${i}`);
      ids.push(id);
      assistantSays(id, `ANSWER-${i}-START ${'y'.repeat(3_900)}`);
    }
    // Settle all 30 before the channel wakes.
    activeProcesses.set(hubA, {});
    for (const id of ids) relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    expect(relay.listHubRelayReports(channelA)).toHaveLength(30);
    activeProcesses.delete(hubA);
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: hubA });
    await vi.advanceTimersByTimeAsync(10);
    // The first wake took only part of the backlog; the rest is still queued.
    expect(wakes()).toHaveLength(1);
    const left = relay.listHubRelayReports(channelA).length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(30);
    await vi.advanceTimersByTimeAsync(5_000);
    const sent = wakes();
    expect(sent.length).toBeGreaterThan(2);
    for (const w of sent) {
      expect(Buffer.byteLength(w.content, 'utf8')).toBeLessThanOrEqual(
        relay.HUB_RELAY_WAKE_BUDGET_BYTES,
      );
    }
    const all = sent.map((w) => w.content).join('\n');
    for (let i = 0; i < 30; i++) {
      expect(all.match(new RegExp(`ANSWER-${i}-START`, 'g'))).toHaveLength(1);
    }
    expect(relay.listHubRelayReports(channelA)).toEqual([]);
  });

  it('keeps the reports of a refused partial wake for the retry', async () => {
    vi.useFakeTimers();
    accept = false;
    for (let i = 0; i < 12; i++) {
      const id = relayed(`rel-ref-${i}`);
      assistantSays(id, `R${i} ${'z'.repeat(3_900)}`);
      relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    }
    await vi.advanceTimersByTimeAsync(130);
    expect(wakes()).toHaveLength(1);
    expect(relay.listHubRelayReports(channelA)).toHaveLength(12);
  });

  it('reports only the last message of a ReAct turn', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-24');
    userSays(id, 'Look into it');
    assistantSays(id, 'Checking the wiki first');
    assistantSays(id, 'Found it: the cache is stale');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: id });
    await vi.advanceTimersByTimeAsync(300);
    const content = wakes()[0]!.content;
    expect(content).toContain('> Found it: the cache is stale');
    expect(content).not.toContain('Checking the wiki first');
  });

  it('reports a failed turn', async () => {
    vi.useFakeTimers();
    const id = relayed('rel-9');
    relay.observeBroadcastForHubRelay({ type: 'error', sessionId: id, error: 'engine crashed' });
    await vi.advanceTimersByTimeAsync(200);
    expect(wakes()[0]!.content).toContain('the turn failed: engine crashed');
  });

  it('reports to the right channel of several', async () => {
    vi.useFakeTimers();
    const extra = createHubChannel({
      stmts: getStmts(),
      userId: userA,
      config: HUB_CFG,
      name: 'Deploys',
    });
    projectSession('rel-10', userA);
    relay.recordHubRelaySession({
      sessionId: 'rel-10',
      channelId: extra.id,
      ownerUserId: userA,
      mode: 'consult',
    });
    assistantSays('rel-10', 'Deploy is green');
    relay.observeBroadcastForHubRelay({ type: 'done', sessionId: 'rel-10' });
    await vi.advanceTimersByTimeAsync(200);
    expect(wakes()[0]!.sessionId).toBe(extra.sessionId);
  });
});
