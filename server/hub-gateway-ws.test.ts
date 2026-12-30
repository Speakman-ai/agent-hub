import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import Database from 'better-sqlite3';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  clearHubGatewayAgents,
  clearHubGatewayNotOwners,
  clearHubGatewayStatuses,
  forgetHubGatewayProject,
  hubGatewayStatus,
  hubGatewayTransportStatus,
  hubKey,
  localAgentId,
  setHubGatewayStatus,
  rememberGatewayIds,
  setHubGatewayAgentsForTest,
  setHubGatewayDb,
} from './hub-gateway.js';
import { createHubGatewayWs, type HubGatewayWs } from './hub-gateway-ws.js';
import { RemoteHubBridgeError, setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import { stampWsPersonSender } from './ws-person-sender.js';
import type { Project } from './types.js';

const KEY = 'ahub_wsgatewaysecret00000000';
const NEW_KEY = 'ahub_wsgatewaysecret11111111';

/** A fake Hub chat socket on loopback that records connections and frames. */
interface FakeHub {
  url: string;
  wss: WebSocketServer;
  sockets: WebSocket[];
  requests: IncomingMessage[];
  frames: Array<Record<string, unknown>>;
  send(event: Record<string, unknown>): void;
  /** Close code to answer every new connection with (a dead key is 4401). */
  rejectWith: number | null;
  /** The Hub's current running turns, sent on connect and on every resync. */
  activeTasks: Array<Record<string, unknown>>;
  resyncs: number;
  /** Delay before answering a resync, or null to never answer it. */
  resyncDelayMs: number | null;
  /** Further events a resync is answered with (preview, Finalize, queues). */
  resyncExtras: Array<Record<string, unknown>>;
}

async function startHub(): Promise<FakeHub> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const hub: FakeHub = {
    url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    wss,
    sockets: [],
    requests: [],
    frames: [],
    rejectWith: null,
    activeTasks: [],
    resyncs: 0,
    resyncDelayMs: 0,
    resyncExtras: [],
    send(event) {
      for (const s of hub.sockets) if (s.readyState === s.OPEN) s.send(JSON.stringify(event));
    },
  };
  wss.on('connection', (ws, req) => {
    hub.requests.push(req);
    if (hub.rejectWith) {
      ws.close(hub.rejectWith, 'Unauthorized');
      return;
    }
    hub.sockets.push(ws);
    // Like the real Hub: snapshots right after connect.
    ws.send(JSON.stringify({ type: 'active-tasks-snapshot', tasks: hub.activeTasks }));
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'snapshots_resync') {
        hub.resyncs += 1;
        if (hub.resyncDelayMs === null) return;
        // The answer reflects the Hub's state when it is sent.
        setTimeout(() => {
          if (ws.readyState !== ws.OPEN) return;
          ws.send(JSON.stringify({ type: 'active-tasks-snapshot', tasks: hub.activeTasks }));
          ws.send(JSON.stringify({ type: 'awaiting-input-snapshot', items: [] }));
          for (const e of hub.resyncExtras) ws.send(JSON.stringify(e));
        }, hub.resyncDelayMs);
        return;
      }
      hub.frames.push(frame);
    });
  });
  return hub;
}

function linked(id: string, hubUrl: string, remote: string): Project {
  return {
    id,
    name: id,
    cwd: `/tmp/${id}`,
    ahw: `/tmp/${id}`,
    agents: [],
    remoteLink: {
      hubId: `hub-${remote}`,
      hubUrl,
      projectId: remote,
      projectName: remote,
      gitRemoteName: 'agenthub',
      linkedAt: '2026-12-01T00:00:00.000Z',
      gateway: true,
    },
  } as unknown as Project;
}

async function waitFor<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let hub: FakeHub;
let projects: Project[];
let delivered: Array<Record<string, unknown>>;
/** Delivery options per delivered event, same order as `delivered`. */
let deliveryOpts: Array<Record<string, unknown> | undefined>;
let gw: HubGatewayWs;
let db: Database.Database;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
let currentHubId = 'h1';
let currentKey: string | null;
let bridgeOps: Array<{ op: string; args: Record<string, unknown> }>;
let logSpies: Array<ReturnType<typeof vi.spyOn>>;

function makeGateway(
  opts: Parameters<typeof createHubGatewayWs>[1] = {},
  extra: Partial<Parameters<typeof createHubGatewayWs>[0]> = {},
) {
  gw = createHubGatewayWs(
    {
      ...extra,
      findProject: (id) => projects.find((p) => p.id === id) ?? null,
      getProjects: () => projects,
      hasLocalSession: extra.hasLocalSession ?? (() => false),
      hasLocalMessage: () => false,
      deliver: (e, o) => {
        delivered.push(e);
        deliveryOpts.push(o as Record<string, unknown> | undefined);
      },
      hasLocalClients: () => true,
    },
    { baseBackoffMs: 20, maxBackoffMs: 100, syncIntervalMs: 0, keepaliveMs: 0, ...opts },
  );
  return gw;
}

const target = () => ({ project: projects[0], link: projects[0].remoteLink! });
/** Relayed events of a type, without the Hub tags relayed events carry. */
const relayed = (type: string) =>
  delivered
    .filter((e) => e.type === type)
    .map(({ gatewayHub: _hub, hubScope: _scope, ...rest }) => rest as Record<string, unknown>);
/** Active-task snapshots relayed for one Hub, as their task lists. */
const taskSnapshots = (hubUrl: string) =>
  delivered
    .filter((e) => e.type === 'active-tasks-snapshot' && e.gatewayHub === hubKey(hubUrl))
    .map((e) => e.tasks as Array<Record<string, unknown>>);

beforeEach(async () => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  hub = await startHub();
  projects = [
    linked('local-a', hub.url, 'acme'),
    { id: 'plain', name: 'plain', cwd: '/tmp/plain', agents: [] } as unknown as Project,
  ];
  delivered = [];
  deliveryOpts = [];
  db = new Database(':memory:');
  setHubGatewayDb(db);
  clearHubGatewayStatuses();
  clearHubGatewayNotOwners();
  clearHubGatewayAgents();
  currentKey = KEY;
  currentHubId = 'h1';
  bridgeOps = [];
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string, args: Record<string, unknown>) => {
      bridgeOps.push({ op, args });
      if (op === 'getKey') {
        if (!currentKey) throw new RemoteHubBridgeError('signed_out', 'signed out');
        return { url: args.url, hubId: currentHubId, key: currentKey };
      }
      if (op === 'markSignedOut') {
        currentKey = null;
        return {};
      }
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
  logSpies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
  // The REST gateway already learned this session is in the linked project.
  await rememberGatewayIds(target(), [{ kind: 'session', id: 's1' }]);
});

afterEach(async () => {
  gw?.close();
  for (const s of hub.sockets) s.terminate();
  await new Promise<void>((r) => hub.wss.close(() => r()));
  vi.restoreAllMocks();
  setRemoteHubBridge(prevBridge);
  setHubGatewayDb(null);
  db.close();
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('hub gateway websocket relay', () => {
  it('tells the Hub when the window, not an agent, sent a frame', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    const local = (headers: Record<string, string>) => {
      const client = { send: vi.fn() };
      stampWsPersonSender(client, { ok: true, localBypass: true }, {
        headers,
        url: '/',
      } as unknown as IncomingMessage);
      return client;
    };
    const chat = { type: 'chat', agentId: localAgentId(hub.url, 'dev'), sessionId: 's1' };
    await gw.forward(local({}), { ...chat, content: 'window' });
    await gw.forward(local({ 'x-api-key': 'k' }), {
      ...{ ...chat, content: 'agent' },
      gatewaySentByPerson: true,
      _sentByPerson: true,
    });
    await waitFor(() => hub.frames.length === 2);
    expect(hub.frames).toEqual([
      {
        type: 'chat',
        agentId: 'dev',
        sessionId: 's1',
        content: 'window',
        gatewaySentByPerson: true,
      },
      { type: 'chat', agentId: 'dev', sessionId: 's1', content: 'agent' },
    ]);
  });

  it('forwards a chat frame and streams the reply back with local ids', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    const client = { send: vi.fn() };
    const handled = await gw.forward(client, {
      type: 'chat',
      agentId: localAgentId(hub.url, 'dev'),
      sessionId: 's1',
      content: 'hello',
      extraEnv: { LD_PRELOAD: 'x' },
    });
    expect(handled).toBe(true);
    const frame = await waitFor(() => hub.frames.find((f) => f.type === 'chat'));
    expect(frame).toEqual({ type: 'chat', agentId: 'dev', sessionId: 's1', content: 'hello' });

    hub.send({ type: 'message_added', sessionId: 's1', agentId: 'dev', message: { id: 'm1' } });
    hub.send({ type: 'stream', sessionId: 's1', agentId: 'dev', delta: 'Hi' });
    const stream = await waitFor(() => relayed('stream')[0]);
    expect(stream).toEqual({
      type: 'stream',
      sessionId: 's1',
      agentId: localAgentId(hub.url, 'dev'),
      delta: 'Hi',
    });
    // Order is kept.
    expect(
      delivered.map((e) => e.type).filter((t) => t === 'message_added' || t === 'stream'),
    ).toEqual(['message_added', 'stream']);
    // The Hub's snapshot reaches the UI only tagged with the Hub, so it replaces only its sessions.
    for (const snap of delivered.filter((e) => e.type === 'active-tasks-snapshot')) {
      expect(snap.gatewayHub).toBe(hubKey(hub.url));
    }
    expect(client.send).not.toHaveBeenCalled();
  });

  it('sends cancel, dequeue and queue edits to the Hub', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    const client = { send: vi.fn() };
    expect(await gw.forward(client, { type: 'cancel', sessionId: 's1' })).toBe(true);
    expect(await gw.forward(client, { type: 'dequeue', sessionId: 's1', messageId: 'q1' })).toBe(
      true,
    );
    await waitFor(() => hub.frames.length === 2);
    expect(hub.frames).toEqual([
      { type: 'cancel', sessionId: 's1' },
      { type: 'dequeue', sessionId: 's1', messageId: 'q1' },
    ]);
  });

  it('leaves local sessions and other frame types to the local server', async () => {
    makeGateway();
    const client = { send: vi.fn() };
    expect(await gw.forward(client, { type: 'ping' })).toBe(false);
    expect(await gw.forward(client, { type: 'design_chat', designId: 'd', content: 'x' })).toBe(
      false,
    );
    gw.close();
    gw = createHubGatewayWs(
      {
        findProject: (id) => projects.find((p) => p.id === id) ?? null,
        getProjects: () => projects,
        hasLocalSession: (id) => id === 's1',
        hasLocalMessage: () => false,
        deliver: () => {},
        hasLocalClients: () => true,
      },
      { syncIntervalMs: 0 },
    );
    expect(await gw.forward(client, { type: 'cancel', sessionId: 's1' })).toBe(false);
  });

  it('sends frames for a desktop-run session with a local runner row to the Hub', async () => {
    gw = createHubGatewayWs(
      {
        findProject: (id) => projects.find((p) => p.id === id) ?? null,
        getProjects: () => projects,
        hasLocalSession: (id) => id === 's1',
        isRunnerSession: (id) => id === 's1',
        hasLocalMessage: () => false,
        deliver: () => {},
        hasLocalClients: () => true,
      },
      { syncIntervalMs: 0 },
    );
    gw.sync();
    await waitFor(() => hub.sockets.length === 1);
    const client = { send: vi.fn() };
    expect(
      await gw.forward(client, {
        type: 'chat',
        agentId: localAgentId(hub.url, 'dev'),
        sessionId: 's1',
        content: 'second turn',
      }),
    ).toBe(true);
    expect(await gw.forward(client, { type: 'cancel', sessionId: 's1' })).toBe(true);
    await waitFor(() => hub.frames.length === 2);
    expect(hub.frames).toEqual([
      { type: 'chat', agentId: 'dev', sessionId: 's1', content: 'second turn' },
      { type: 'cancel', sessionId: 's1' },
    ]);
    // A chat naming a local agent is the local server's.
    expect(await gw.forward(client, { type: 'chat', agentId: 'local-dev', sessionId: 's1' })).toBe(
      false,
    );
  });

  it("keeps the runner marker on the Hub's events about a session this computer runs", async () => {
    makeGateway({}, { isRunnerSession: (id) => id === 's1' }).sync();
    await waitFor(() => hub.sockets.length === 1);
    await gw.forward({ send: vi.fn() }, { type: 'cancel', sessionId: 's1' });
    await waitFor(() => hub.frames.length === 1);
    // What the Hub sends: its own wire row, where the marker is always false.
    const hubRow = (id: string) => ({
      id,
      agent_id: 'dev',
      use_worktree: 1,
      finalize_automation: 'merge',
      hub_runner_session: false,
    });
    hub.send({ type: 'session_updated', sessionId: 's1', session: hubRow('s1') });
    const [event] = await waitFor(() => {
      const got = relayed('session_updated');
      return got.length ? got : undefined;
    });
    expect((event.session as Record<string, unknown>).hub_runner_session).toBe(true);
  });

  it('queues a frame sent before the upstream is open', async () => {
    makeGateway();
    const client = { send: vi.fn() };
    expect(await gw.forward(client, { type: 'cancel', sessionId: 's1' })).toBe(true);
    await waitFor(() => hub.frames.length === 1);
    expect(hub.frames[0]).toEqual({ type: 'cancel', sessionId: 's1' });
  });

  it('relays kanban and wiki updates of linked projects only, with local project ids', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.send({ type: 'kanban_update', projectId: 'other-on-hub', cardId: 'x' });
    hub.send({ type: 'kanban_update', projectId: 'acme', cardId: 'c1' });
    hub.send({ type: 'wiki_update', projectId: 'acme', page: { slug: 'p' } });
    await waitFor(() => relayed('wiki_update').length === 1);
    expect(relayed('kanban_update')).toEqual([
      { type: 'kanban_update', projectId: 'local-a', cardId: 'c1' },
    ]);
    expect(relayed('wiki_update')).toEqual([
      { type: 'wiki_update', projectId: 'local-a', page: { slug: 'p' } },
    ]);
  });

  it('relays machine presence without a project id and tags it with its Hub', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.send({
      type: 'desktop_runner_status',
      machineId: 'mac',
      machineName: 'Mac',
      online: false,
      localSessionsOff: true,
    });
    await waitFor(() => relayed('desktop_runner_status').length === 1);
    expect(delivered.find((e) => e.type === 'desktop_runner_status')).toMatchObject({
      machineId: 'mac',
      online: false,
      localSessionsOff: true,
      gatewayHub: hubKey(hub.url),
    });
  });

  it('relays Hub-level events only to UI sockets showing a project on that Hub, ids made local', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.send({ type: 'reminder_update', ownerUserId: 'u1', reminder: { id: 'r1' } });
    hub.send({
      type: 'notification_created',
      ownerUserId: 'u1',
      notification: { id: 'n1', projectId: 'acme' },
    });
    hub.send({ type: 'hub_chat_message', recipientUserIds: ['u1'], message: { id: 'm1' } });
    // A Hub-level event naming a project the desktop does not link still belongs to the person.
    hub.send({ type: 'server_agent_offer_update', ownerUserId: 'u1', projectId: 'unlinked' });
    await waitFor(() => relayed('server_agent_offer_update').length === 1);
    expect(relayed('reminder_update')).toEqual([
      { type: 'reminder_update', ownerUserId: 'u1', reminder: { id: 'r1' } },
    ]);
    expect(relayed('notification_created')[0]).toMatchObject({
      notification: { id: 'n1', projectId: 'local-a' },
    });
    expect(relayed('hub_chat_message')).toHaveLength(1);
    const hubLevel = ['reminder_update', 'notification_created', 'hub_chat_message'];
    for (const [i, e] of delivered.entries()) {
      if (!hubLevel.includes(e.type as string)) continue;
      expect(e.gatewayHub).toBe(hubKey(hub.url));
      // Same value as the client's gatewayHubScope, so a late frame can be checked.
      expect(e.hubScope).toBe(hub.url.toLowerCase());
      expect(deliveryOpts[i]).toEqual({ activeHub: hub.url.toLowerCase() });
    }
  });

  it("relays a Hub's approvals by the active Hub, even for a project the desktop does not link", async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.send({
      type: 'approval_requested',
      approval: { id: 'ap1', projectId: 'unlinked', sessionId: 'hub-s9' },
    });
    hub.send({ type: 'approval_resolved', approvalId: 'ap0', projectId: 'acme' });
    await waitFor(() => relayed('approval_resolved').length === 1);
    expect(relayed('approval_requested')).toHaveLength(1);
    expect(relayed('approval_resolved')[0]).toMatchObject({ projectId: 'local-a' });
    for (const [i, e] of delivered.entries()) {
      if (!String(e.type).startsWith('approval_')) continue;
      expect(deliveryOpts[i]).toEqual({ activeHub: hub.url.toLowerCase() });
    }
  });

  it("keeps the Server Agent's learned session in reconnect snapshots and live events", async () => {
    // Learned when /api/me/hub-session was fetched for local-a.
    await rememberGatewayIds(target(), [{ kind: 'session', id: 'hub-agent-s' }]);
    hub.activeTasks = [
      { sessionId: 'hub-agent-s', projectId: '__hub__', status: 'running' },
      { sessionId: 'someone-elses', projectId: '__hub__', status: 'running' },
      { sessionId: 's1', projectId: 'acme', status: 'running' },
    ];
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).some((t) => t.length === 2));
    const tasks = taskSnapshots(hub.url).find((t) => t.length === 2)!;
    expect(tasks.map((t) => t.sessionId).sort()).toEqual(['hub-agent-s', 's1']);
    expect(tasks.find((t) => t.sessionId === 's1')).toMatchObject({ projectId: 'local-a' });

    hub.send({ type: 'session-progress', sessionId: 'hub-agent-s', projectId: '__hub__' });
    hub.send({ type: 'session-progress', sessionId: 'someone-elses', projectId: '__hub__' });
    hub.send({ type: 'kanban_update', projectId: 'acme' });
    await waitFor(() => relayed('kanban_update').length === 1);
    expect(relayed('session-progress').map((e) => e.sessionId)).toEqual(['hub-agent-s']);
  });

  it("relays a Server Agent channel's background run the Hub created after the channel loaded", async () => {
    // The channel was learned over REST; the run is created on the Hub by the
    // channel's own assistant, so no response here ever names it.
    await rememberGatewayIds(target(), [{ kind: 'session', id: 'hub-agent-s' }]);
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    const created = (id: string, parent: string) => ({
      type: 'session_created',
      agentId: '__hub_assistant__',
      session: { id, agent_id: '__hub_assistant__', spawned_from_session_id: parent },
    });
    hub.send(created('someone-elses-run', 'someone-elses'));
    hub.send(created('bg-run', 'hub-agent-s'));
    const e = await waitFor(() => relayed('session_created')[0]);
    expect((e.session as { id: string }).id).toBe('bg-run');

    // Recorded on the way through: its later events carry only its own id.
    hub.send({ type: 'session-progress', sessionId: 'bg-run', projectId: '__hub__' });
    hub.send({ type: 'session_deleted', sessionId: 'bg-run' });
    await waitFor(() => relayed('session_deleted').length === 1);
    expect(relayed('session-progress').map((p) => p.sessionId)).toEqual(['bg-run']);
    expect(relayed('session_created')).toHaveLength(1);
  });

  it('drops Hub-level events once no project on that Hub is linked', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    projects = projects.filter((p) => p.id !== 'local-a');
    hub.send({ type: 'reminder_update', ownerUserId: 'u1', reminder: { id: 'r1' } });
    hub.send({ type: 'kanban_update', projectId: 'acme' });
    await new Promise((r) => setTimeout(r, 50));
    expect(relayed('reminder_update')).toEqual([]);
  });

  it('relays events of a session it has not seen when its agent is in the linked project', async () => {
    setHubGatewayAgentsForTest(projects[0].remoteLink!, [{ id: 'dev', projectId: 'acme' }]);
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.send({ type: 'stream', sessionId: 'web-made', agentId: 'dev', delta: 'x' });
    const e = await waitFor(() => relayed('stream')[0]);
    expect(e.sessionId).toBe('web-made');
  });

  it('reconnects after a drop with backoff and shows the project offline meanwhile', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    hub.sockets[0].terminate();
    await waitFor(() => hubGatewayStatus(target()) === 'offline');
    expect(delivered).toContainEqual({
      type: 'hub_gateway_status',
      projectId: 'local-a',
      status: 'offline',
      rejectedSignIns: [],
    });
    await waitFor(() => hub.sockets.length === 2 && hub.sockets[1].readyState === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    // Events after the reconnect still arrive.
    hub.send({ type: 'kanban_update', projectId: 'acme' });
    await waitFor(() => relayed('kanban_update').length === 1);
  });

  it('keeps the project offline when a REST call succeeds while the live socket is down', async () => {
    makeGateway({ baseBackoffMs: 5_000, maxBackoffMs: 5_000 }).sync();
    await waitFor(() => hub.sockets.length === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    // Live drops: the next attempt is seconds away.
    hub.sockets[0].terminate();
    await waitFor(() => hubGatewayStatus(target()) === 'offline');
    // A REST call through the gateway answers fine (what hubGatewayFetch records).
    setHubGatewayStatus(target(), 'ok');
    expect(hubGatewayTransportStatus(target(), 'rest')).toBe('ok');
    expect(hubGatewayTransportStatus(target(), 'live')).toBe('offline');
    expect(hubGatewayStatus(target())).toBe('offline');
    const statuses = delivered.filter((e) => e.type === 'hub_gateway_status').map((e) => e.status);
    expect(statuses.at(-1)).toBe('offline');
  });

  it('attributes a Hub error that names no session only when one session sent frames', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    const sender = { send: vi.fn() };
    await gw.forward(sender, {
      type: 'chat',
      agentId: localAgentId(hub.url, 'gone'),
      sessionId: 's1',
      content: 'x',
    });
    await waitFor(() => hub.frames.length === 1);
    // Older Hubs answer the sending socket without a sessionId.
    hub.sockets[0].send(JSON.stringify({ type: 'error', error: 'Unknown agent: gone' }));
    await waitFor(() => relayed('error').length === 1);
    expect(relayed('error')[0]).toEqual({
      type: 'error',
      sessionId: 's1',
      error: 'Unknown agent: gone',
    });
  });

  it('never shows an unscoped error on the wrong session when two sessions sent frames', async () => {
    await rememberGatewayIds(target(), [{ kind: 'session', id: 's2' }]);
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    const a = { send: vi.fn() };
    const b = { send: vi.fn() };
    await gw.forward(a, { type: 'chat', agentId: localAgentId(hub.url, 'x'), sessionId: 's1' });
    await gw.forward(b, { type: 'cancel', sessionId: 's2' });
    await waitFor(() => hub.frames.length === 2);
    hub.sockets[0].send(JSON.stringify({ type: 'error', error: 'Session not found' }));
    // A scoped error after it still arrives, so the unscoped one was handled first.
    hub.sockets[0].send(
      JSON.stringify({ type: 'error', sessionId: 's1', error: 'Unknown agent: x' }),
    );
    await waitFor(() => relayed('error').length >= 1);
    expect(relayed('error')).toEqual([
      { type: 'error', sessionId: 's1', error: 'Unknown agent: x' },
    ]);
    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).not.toHaveBeenCalled();
  });

  it('relays Hub errors that name the session like any session event', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.sockets[0].send(
      JSON.stringify({ type: 'error', sessionId: 's1', error: 'Session not found' }),
    );
    await waitFor(() => relayed('error').length === 1);
    expect(relayed('error')[0]).toEqual({
      type: 'error',
      sessionId: 's1',
      error: 'Session not found',
    });
  });

  it('tells the UI when an unlinked project no longer has a status', async () => {
    makeGateway().sync();
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    forgetHubGatewayProject('local-a');
    expect(delivered.at(-1)).toEqual({
      type: 'hub_gateway_status',
      projectId: 'local-a',
      status: 'unknown',
      rejectedSignIns: [],
    });
  });

  it('gives a project linked or relinked while the Hub socket is down the offline status', async () => {
    makeGateway({ baseBackoffMs: 5_000, maxBackoffMs: 5_000 }).sync();
    await waitFor(() => hub.sockets.length === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    hub.sockets[0].terminate();
    await waitFor(() => hubGatewayStatus(target()) === 'offline');

    // Relink: the link code forgets the project's statuses, and REST answers.
    forgetHubGatewayProject('local-a');
    setHubGatewayStatus(target(), 'ok');
    await waitFor(() => hubGatewayStatus(target()) === 'offline');

    // A new project linked to the same Hub while it is down.
    projects.push(linked('local-c', hub.url, 'gamma'));
    forgetHubGatewayProject('local-c');
    const c = { project: projects[2], link: projects[2].remoteLink! };
    await waitFor(() => hubGatewayStatus(c) === 'offline');
    expect(hub.requests).toHaveLength(1);
  });

  it('relays a Hub snapshot with its linked sessions only, tagged with the Hub', async () => {
    hub.activeTasks = [
      { sessionId: 's1', messageId: 'm1', agentId: 'dev' },
      { sessionId: 'not-linked', messageId: 'm2', agentId: 'stranger' },
    ];
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    expect(taskSnapshots(hub.url)[0]).toEqual([
      { sessionId: 's1', messageId: 'm1', agentId: localAgentId(hub.url, 'dev') },
    ]);
    // Live events carry the same tag, so the UI knows the session's source.
    hub.send({ type: 'stream', sessionId: 's1', agentId: 'dev', delta: 'x' });
    await waitFor(() => delivered.some((e) => e.type === 'stream'));
    expect(delivered.find((e) => e.type === 'stream')!.gatewayHub).toBe(hubKey(hub.url));
  });

  it('answers a resync from the Hub state at that moment, not an earlier answer', async () => {
    hub.activeTasks = [{ sessionId: 's1', messageId: 'm1', agentId: 'dev' }];
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    hub.activeTasks = [];
    hub.send({ type: 'done', sessionId: 's1', agentId: 'dev' });
    await waitFor(() => relayed('done').length === 1);
    // A second UI socket connects.
    const before = taskSnapshots(hub.url).length;
    gw.resync();
    await waitFor(() => taskSnapshots(hub.url).length > before);
    expect(taskSnapshots(hub.url).at(-1)).toEqual([]);
  });

  it('clears a turn that started live and finished while the Hub socket was down', async () => {
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    hub.send({ type: 'thinking', sessionId: 's1', agentId: 'dev', messageId: 'm1' });
    await waitFor(() => relayed('thinking').length === 1);
    hub.sockets[0].terminate();
    await waitFor(() => hubGatewayStatus(target()) === 'offline');
    // The turn finishes on the Hub and its done event is lost.
    const before = taskSnapshots(hub.url).length;
    await waitFor(() => hub.sockets.length === 2);
    // The reconnect snapshot is relayed even though it is empty, so the UI drops the turn.
    await waitFor(() => taskSnapshots(hub.url).length > before);
    expect(taskSnapshots(hub.url).at(-1)).toEqual([]);
  });

  it('shows a running turn to a UI that reloads after it started, with local ids', async () => {
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    hub.activeTasks = [{ sessionId: 's1', messageId: 'm1', agentId: 'dev', projectId: 'acme' }];
    hub.resyncExtras = [
      { type: 'queue_updated', sessionId: 's1', queue: [] },
      {
        type: 'agenthub_preview',
        kind: 'preview_starting',
        sessionId: 's1',
        previewId: 'g1',
        projectId: 'acme',
      },
      {
        type: 'finalize_run_phase_changed',
        run_id: 'r1',
        session_id: 's1',
        phase: 'checks',
        status: 'running',
        snapshot: true,
      },
    ];
    // The desktop UI reloads: its new socket asks every Hub to send its state again.
    gw.resync();
    await waitFor(() => relayed('finalize_run_phase_changed').length === 1);
    expect(taskSnapshots(hub.url).at(-1)).toEqual([
      {
        sessionId: 's1',
        messageId: 'm1',
        agentId: localAgentId(hub.url, 'dev'),
        projectId: 'local-a',
      },
    ]);
    expect(relayed('agenthub_preview')[0]).toMatchObject({ sessionId: 's1', projectId: 'local-a' });
    expect(relayed('queue_updated')).toHaveLength(1);
    // Every relayed entry is tagged with its Hub, so the UI never lets it replace a local one.
    for (const e of delivered.filter((d) => d.type !== 'hub_gateway_status')) {
      expect(e.gatewayHub).toBe(hubKey(hub.url));
    }
    // The Hub's periodic broadcast is relayed the same way, and the turn ending clears it.
    hub.send({ type: 'active-tasks-snapshot', tasks: [] });
    await waitFor(() => taskSnapshots(hub.url).at(-1)?.length === 0);
  });

  it("clears a Hub's running turns as soon as its socket drops, not at the reconnect", async () => {
    hub.activeTasks = [{ sessionId: 's1', messageId: 'm1', agentId: 'dev', projectId: 'acme' }];
    makeGateway({ baseBackoffMs: 5_000, maxBackoffMs: 5_000 }).sync();
    await waitFor(() => taskSnapshots(hub.url).at(-1)?.length === 1);
    hub.sockets[0].terminate();
    await waitFor(() => hubGatewayStatus(target()) === 'offline');
    await waitFor(() => taskSnapshots(hub.url).at(-1)?.length === 0);
    expect(hub.sockets).toHaveLength(1);
    for (const type of ['awaiting-input-snapshot', 'background-shells-snapshot']) {
      expect(delivered.some((e) => e.type === type && e.gatewayHub === hubKey(hub.url))).toBe(true);
    }
  });

  it('does not send empty snapshots on every failed reconnect attempt', async () => {
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    hub.rejectWith = null;
    await new Promise<void>((r) => {
      for (const s of hub.sockets) s.terminate();
      hub.wss.close(() => r());
    });
    await waitFor(() => hubGatewayStatus(target()) === 'offline');
    await waitFor(() => taskSnapshots(hub.url).at(-1)?.length === 0);
    const after = taskSnapshots(hub.url).length;
    // Several backoff attempts fail against the closed port.
    await new Promise((r) => setTimeout(r, 300));
    expect(taskSnapshots(hub.url).length).toBe(after);
  });

  it('relays snapshot entries of sessions it has never seen when the Hub names their project', async () => {
    hub.activeTasks = [];
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    // Cold ownership cache: 'fresh' was never listed through REST or seen in an event.
    hub.send({
      type: 'session-needs-input-snapshot',
      items: [
        { sessionId: 'fresh', needsInput: 'question', projectId: 'acme' },
        { sessionId: 'elsewhere', needsInput: 'question', projectId: 'other-on-hub' },
      ],
    });
    await waitFor(() => relayed('session-needs-input-snapshot').length === 1);
    expect(relayed('session-needs-input-snapshot')[0].items).toEqual([
      { sessionId: 'fresh', needsInput: 'question', projectId: 'local-a' },
    ]);
    // Learned: its later events resolve without the project.
    hub.send({ type: 'stream', sessionId: 'fresh', delta: 'x' });
    await waitFor(() => relayed('stream').length === 1);
  });

  it('asks an older Hub which project an unknown snapshot session is in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/sessions/old-shell')) {
          return new Response(JSON.stringify({ id: 'old-shell', agent_id: 'dev' }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/agents')) {
          return new Response(JSON.stringify([{ id: 'dev', projectId: 'acme' }]), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      }),
    );
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    hub.send({
      type: 'background-shells-snapshot',
      sessions: [{ sessionId: 'old-shell', shells: [{ id: 'sh1', session_id: 'old-shell' }] }],
    });
    await waitFor(() => relayed('background-shells-snapshot').length === 1);
    expect(relayed('background-shells-snapshot')[0].sessions).toEqual([
      { sessionId: 'old-shell', shells: [{ id: 'sh1', session_id: 'old-shell' }] },
    ]);
    vi.unstubAllGlobals();
  });

  it('relays events that name their session only inside a carried row', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    // chat.ts: a user message sent from the web app.
    hub.send({
      type: 'message',
      message: { id: 'm9', session_id: 's1', role: 'user', content: 'hi from the web' },
    });
    // A background shell update.
    hub.send({ type: 'background_shell_update', shell: { id: 'sh1', session_id: 's1' } });
    await waitFor(() => relayed('background_shell_update').length === 1);
    expect(relayed('message')).toEqual([
      {
        type: 'message',
        message: { id: 'm9', session_id: 's1', role: 'user', content: 'hi from the web' },
      },
    ]);
    // A carried row of a session outside the linked projects stays on the Hub.
    hub.send({ type: 'message', message: { id: 'x', session_id: 'not-ours', role: 'user' } });
    hub.send({ type: 'kanban_update', projectId: 'acme' });
    await waitFor(() => relayed('kanban_update').length === 1);
    expect(relayed('message')).toHaveLength(1);
  });

  it("keeps every linked session of an older Hub's snapshot, however many are cached first", async () => {
    const cached = Array.from({ length: 25 }, (_, i) => `c${i}`);
    await rememberGatewayIds(
      target(),
      cached.map((id) => ({ kind: 'session' as const, id })),
    );
    const probed: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const m = /\/api\/sessions\/([^/?]+)$/.exec(url);
        if (m) {
          probed.push(m[1]);
          const agent = m[1] === 'late-linked' ? 'dev' : 'stranger';
          return new Response(JSON.stringify({ id: m[1], agent_id: agent }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/agents')) {
          return new Response(
            JSON.stringify([
              { id: 'dev', projectId: 'acme' },
              { id: 'stranger', projectId: 'other-on-hub' },
            ]),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );
    makeGateway().sync();
    await waitFor(() => taskSnapshots(hub.url).length >= 1);
    hub.send({
      type: 'awaiting-input-snapshot',
      items: [
        ...cached.map((id) => ({ sessionId: id, askIds: ['a'] })),
        { sessionId: 'late-linked', askIds: ['a'] },
        { sessionId: 'late-other', askIds: ['a'] },
      ],
    });
    await waitFor(() => relayed('awaiting-input-snapshot').length === 1);
    const ids = (relayed('awaiting-input-snapshot')[0].items as Array<{ sessionId: string }>).map(
      (i) => i.sessionId,
    );
    expect(ids).toEqual([...cached, 'late-linked']);
    // Only the unknown sessions were looked up.
    expect(probed.sort()).toEqual(['late-linked', 'late-other']);
    vi.unstubAllGlobals();
  });

  describe('two Hubs', () => {
    let hubB: FakeHub;
    beforeEach(async () => {
      hubB = await startHub();
      projects.push(linked('local-b', hubB.url, 'beta'));
      await rememberGatewayIds({ project: projects[2], link: projects[2].remoteLink! }, [
        { kind: 'session', id: 'b1' },
      ]);
    });
    afterEach(async () => {
      for (const s of hubB.sockets) s.terminate();
      await new Promise<void>((r) => hubB.wss.close(() => r()));
    });

    it('never brings back a turn A finished while B was slow to answer', async () => {
      hub.activeTasks = [{ sessionId: 's1', messageId: 'm1', agentId: 'dev' }];
      hubB.activeTasks = [{ sessionId: 'b1', messageId: 'mb', agentId: 'bdev' }];
      makeGateway().sync();
      await waitFor(
        () => taskSnapshots(hub.url).length >= 1 && taskSnapshots(hubB.url).length >= 1,
      );
      hubB.resyncDelayMs = 300;
      const aBefore = taskSnapshots(hub.url).length;
      gw.resync();
      // A answers at once with its running turn, then finishes it live.
      await waitFor(() => taskSnapshots(hub.url).length > aBefore);
      hub.activeTasks = [];
      hub.send({ type: 'done', sessionId: 's1', agentId: 'dev' });
      await waitFor(() => relayed('done').length === 1);
      const doneAt = delivered.findIndex((e) => e.type === 'done');
      // B answers later.
      await waitFor(() => taskSnapshots(hubB.url).length >= 2, 2000);
      // Nothing after A's done names A's turn: B's answer is tagged with B
      // and carries only B's sessions, so the UI replaces only those.
      const after = delivered.slice(doneAt + 1).filter((e) => e.type === 'active-tasks-snapshot');
      expect(after.length).toBeGreaterThan(0);
      for (const snap of after) {
        expect(snap.gatewayHub).toBe(hubKey(hubB.url));
        expect(snap.tasks).toEqual([
          { sessionId: 'b1', messageId: 'mb', agentId: localAgentId(hubB.url, 'bdev') },
        ]);
      }
    });

    it("leaves B's running turn alone when B never answers a resync", async () => {
      hubB.activeTasks = [{ sessionId: 'b1', messageId: 'mb', agentId: 'bdev' }];
      makeGateway().sync();
      await waitFor(() => taskSnapshots(hubB.url).length >= 1);
      hubB.resyncDelayMs = null;
      const bBefore = taskSnapshots(hubB.url).length;
      gw.resync();
      await waitFor(() => taskSnapshots(hub.url).length >= 2);
      await new Promise((r) => setTimeout(r, 150));
      // No snapshot for B was sent, so the UI keeps what it has for B.
      expect(taskSnapshots(hubB.url).length).toBe(bBefore);
    });

    it("clears B's sessions with an empty tagged snapshot when B's link goes away", async () => {
      hubB.activeTasks = [{ sessionId: 'b1', messageId: 'mb', agentId: 'bdev' }];
      makeGateway().sync();
      await waitFor(() => taskSnapshots(hubB.url).length >= 1);
      projects.splice(2, 1);
      gw.sync();
      await waitFor(() => taskSnapshots(hubB.url).at(-1)?.length === 0);
      // A's sessions are not touched by it.
      expect(
        delivered.filter(
          (e) => e.type === 'active-tasks-snapshot' && e.gatewayHub === hubKey(hub.url),
        ).length,
      ).toBeGreaterThan(0);
    });
  });

  it('rechecks a REST failure from the outage once the Hub answers again', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.sockets[0].terminate();
    await waitFor(() => hubGatewayStatus(target()) === 'offline');
    // A REST call failed while the Hub was down.
    setHubGatewayStatus(target(), 'offline');
    await waitFor(() => hub.sockets.length === 2);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    expect(hubGatewayTransportStatus(target(), 'rest')).toBe('ok');
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(`${hub.url}/api/auth/me`);
    vi.unstubAllGlobals();
  });

  it('marks the Hub signed out on a rejected key and stops until the key changes', async () => {
    hub.rejectWith = 4401;
    makeGateway().sync();
    await waitFor(() => hubGatewayStatus(target()) === 'signed_out');
    await waitFor(() => bridgeOps.some((o) => o.op === 'markSignedOut'));
    const mark = bridgeOps.find((o) => o.op === 'markSignedOut')!;
    expect(mark.args).toMatchObject({ url: hub.url, hubId: 'h1' });
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.requests).toHaveLength(1);

    // Frames get the sign-in error instead of waiting.
    const client = { send: vi.fn() };
    await gw.forward(client, { type: 'cancel', sessionId: 's1' });
    expect(JSON.parse(client.send.mock.calls[0][0])).toMatchObject({
      type: 'error',
      sessionId: 's1',
      code: 'hub_auth',
    });

    // The same key again does not reconnect; a new one does.
    currentKey = KEY;
    gw.sync();
    await new Promise((r) => setTimeout(r, 100));
    expect(hub.requests).toHaveLength(1);
    hub.rejectWith = null;
    currentKey = NEW_KEY;
    gw.sync();
    await waitFor(() => hub.sockets.length === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    expect(hub.requests[1].headers['x-api-key']).toBe(NEW_KEY);
  });

  it('reconnects with the new key when a new sign-in replaced the rejected one', async () => {
    hub.rejectWith = 4401;
    // The person signs in again while the old key's connection is refused.
    hub.wss.once('connection', () => {
      currentKey = NEW_KEY;
      currentHubId = 'h2';
      hub.rejectWith = null;
    });
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    expect(hub.requests.map((r) => r.headers['x-api-key'])).toEqual([KEY, NEW_KEY]);
    expect(delivered.some((e) => e.status === 'signed_out')).toBe(false);
    expect(bridgeOps.some((o) => o.op === 'markSignedOut')).toBe(false);
  });

  it('reports each rejected sign-in when consecutive keys are refused', async () => {
    hub.rejectWith = 4401;
    makeGateway().sync();
    await waitFor(() => hubGatewayStatus(target()) === 'signed_out');
    expect(delivered.at(-1)).toMatchObject({ status: 'signed_out', rejectedSignIns: ['h1'] });
    // A new sign-in whose key the Hub refuses as well.
    currentKey = NEW_KEY;
    currentHubId = 'h2';
    gw.sync();
    await waitFor(() => hub.requests.length === 2);
    await waitFor(() =>
      delivered.some(
        (e) => e.status === 'signed_out' && JSON.stringify(e.rejectedSignIns) === '["h2"]',
      ),
    );
    expect(hubGatewayStatus(target())).toBe('signed_out');
  });

  it('clears a REST sign-in failure once a new key connects', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    hub.rejectWith = 4401;
    makeGateway().sync();
    await waitFor(() => hubGatewayStatus(target()) === 'signed_out');
    // A REST call answered hub_auth while the Hub was signed out.
    setHubGatewayStatus(target(), 'signed_out');
    hub.rejectWith = null;
    currentKey = NEW_KEY;
    gw.sync();
    await waitFor(() => hub.sockets.length === 1);
    await waitFor(() => hubGatewayStatus(target()) === 'ok');
    expect(hubGatewayTransportStatus(target(), 'rest')).toBe('ok');
    vi.unstubAllGlobals();
  });

  it('sends the key in a header, never in the URL or a log line', async () => {
    makeGateway().sync();
    await waitFor(() => hub.sockets.length === 1);
    hub.sockets[0].terminate();
    await waitFor(() => hub.sockets.length === 2);
    for (const req of hub.requests) {
      expect(req.headers['x-api-key']).toBe(KEY);
      expect(req.url).toBe('/ws');
      expect(req.url).not.toContain(KEY);
    }
    for (const spy of logSpies) {
      for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(KEY);
    }
  });

  it("tags the upstream with this machine's id so local messages are not from another device", async () => {
    makeGateway({}, { machineId: () => 'machine-1' }).sync();
    await waitFor(() => hub.sockets.length === 1);
    expect(hub.requests[0].url).toBe('/ws?machineId=machine-1');
  });

  it('closes the upstream when no UI socket is open', async () => {
    let clients = true;
    gw = createHubGatewayWs(
      {
        findProject: (id) => projects.find((p) => p.id === id) ?? null,
        getProjects: () => projects,
        hasLocalSession: () => false,
        hasLocalMessage: () => false,
        deliver: () => {},
        hasLocalClients: () => clients,
      },
      { syncIntervalMs: 0, keepaliveMs: 0 },
    );
    gw.sync();
    await waitFor(() => hub.sockets.length === 1 && hub.sockets[0].readyState === 1);
    clients = false;
    gw.sync();
    await waitFor(() => hub.sockets[0].readyState === 3);
  });
});
