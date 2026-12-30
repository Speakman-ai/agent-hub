/**
 * Starting a supervised epic from the desktop app: the call goes through the
 * real Hub gateway, and what it sent is given to the real Hub with the
 * person's own key, for their window and for an agent on their computer.
 */
import express from 'express';
import supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import config from '../config.js';
import { getDb } from '../db.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from '../desktop-runner/turn-context.js';
import { getEpicManager } from '../epic-manager.js';
import { getEpicWorkerStarter, setEpicWorkerStarter } from '../epic-worker-dispatch.js';
import { createHubGatewayMiddleware, setHubGatewayDb } from '../hub-gateway.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { setRemoteHubBridge, type RemoteHubBridge } from '../remote-hubs.js';
import { createUser } from '../users-store.js';
import type { Project } from '../types.js';
import { createAgent, getRequest } from './helpers.js';

const HUB = 'https://hub.example.com';
const WINDOW = {};
const AGENT = { 'x-api-key': 'local-agent-key', 'x-agent-hub-session-id': 'agent-session' };

let hub: supertest.Agent;
let key: string;
let userId: string;
let originalApiKey: string | null;
let previousBridge: RemoteHubBridge;

beforeAll(async () => {
  hub = await getRequest();
  const user = createUser({
    username: `desktop-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  createMembership(user.id, getActiveOrgId(), 'Admin');
  // The agent runs here for a Hub session, so its calls may name one.
  setDesktopRunnerSystemPrompt(AGENT['x-agent-hub-session-id'], 'prompt');
  clearDesktopRunnerSystemPrompt(AGENT['x-agent-hub-session-id']);
  userId = user.id;
  key = createApiKey(user.id, 'desktop').token;
  originalApiKey = config.apiKey;
  previousBridge = setRemoteHubBridge({
    available: () => true,
    request: (async () => ({ url: HUB, hubId: 'h', key })) as RemoteHubBridge['request'],
  });
}, 60_000);

afterAll(() => {
  config.apiKey = originalApiKey;
  setRemoteHubBridge(previousBridge);
  setHubGatewayDb(null);
});

beforeEach(() => {
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
});

type Method = 'post' | 'put';

/** What the desktop app's gateway sends the Hub for this local call. */
async function throughGateway(
  projectId: string,
  method: Method,
  rest: string,
  headers: Record<string, string>,
  body: object,
  /** A Hub session this computer runs, and the whole path of a call about it. */
  runner?: { sessionId: string; path?: string },
): Promise<{ path: string; headers: Record<string, string>; body: unknown }> {
  const project = {
    id: 'local',
    name: 'local',
    agents: [],
    remoteLink: { hubId: 'h', hubUrl: HUB, projectId, gateway: true },
  } as unknown as Project;
  const app = express();
  app.use(express.json());
  app.use(
    createHubGatewayMiddleware({
      findProject: (id) => (id === 'local' ? project : null),
      getProjects: () => [project],
      hasLocalSession: (id) => id === runner?.sessionId,
      hasLocalMessage: () => false,
      isRunnerSession: (id) => id === runner?.sessionId,
      sessionProjectId: (id) => (id === runner?.sessionId ? 'local' : null),
    }),
  );
  const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetched);
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  setHubGatewayDb(getDb());
  try {
    await supertest(app)
      [method](runner?.path ?? `/api/projects/local/board${rest}`)
      .set(headers)
      .send(body);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
  expect(fetched).toHaveBeenCalledTimes(1);
  const [url, init] = fetched.mock.calls[0]!;
  return {
    path: new URL(url).pathname,
    headers: Object.fromEntries(new Headers(init.headers)),
    body: JSON.parse(String(init.body)),
  };
}

async function supervisedEpic(autonomy: object | null = { level: 'supervised' }) {
  const projectId = `desk-${Math.random().toString(36).slice(2)}`;
  config.apiKey = 'hub-secret';
  const call = async (method: Method, path: string, body: object, status = 200) =>
    (await hub[method](path).set('x-api-key', key).send(body).expect(status)).body;
  await call('post', '/api/projects', { id: projectId, ...(autonomy && { autonomy }) }, 201);
  config.apiKey = null;
  await createAgent({ projectId, role: 'dev' });
  config.apiKey = 'hub-secret';
  const board = `/api/projects/${projectId}/board`;
  const epicId = (await call('post', `${board}/epics`, { name: 'E', color: '#6366F1' })).id;
  const { sessionId } = await call('post', `${board}/epics/${epicId}/scope`, {});
  const phaseId = (await call('post', `${board}/phases`, { epicId, name: 'P' })).id;
  await call('put', `${board}/phases/${phaseId}`, { autonomous: 1 });
  const { columns } = (await hub.get(board).set('x-api-key', key).expect(200)).body;
  const columnId = columns.find((c: { name: string }) => c.name === 'To Do').id;
  const card = await call('post', `${board}/cards`, { title: 'Cart', columnId, epicId, phaseId });
  return { projectId, epicId, sessionId, phaseId, cardId: card.id } as Record<string, string>;
}

const approved = (epicId: string) =>
  !!getDb().prepare('SELECT 1 FROM epic_plan_approvals WHERE epic_id = ?').get(epicId);

/** The last value is what an agent's start answers: refused, or a person is asked. */
describe.each<[string, Method, (e: Record<string, string>) => [string, object], number]>([
  ['Run phase', 'post', (e) => [`/phases/${e.phaseId}/run`, {}], 409],
  ['turning the epic on', 'put', (e) => [`/epics/${e.epicId}`, { autonomous: 1 }], 409],
  [
    'turning planning off',
    'post',
    (e) => [`/epics/${e.epicId}/session-planning`, { sessionId: e.sessionId, planning: false }],
    202,
  ],
])('%s through the desktop app', (_name, method, start, asksFirst) => {
  it.each([
    ['the window approves the plan', WINDOW, true],
    ['an agent does not', AGENT, false],
  ])('from %s', async (_who, headers, expected) => {
    const epic = await supervisedEpic();
    const [rest, body] = start(epic);
    const sent = await throughGateway(epic.projectId!, method, rest, headers, body);
    await hub[method](sent.path)
      .set(sent.headers)
      .send(sent.body as object)
      .expect(expected ? 200 : asksFirst);
    expect(approved(epic.epicId!)).toBe(expected);
  });

  it('from an app too old to say who asked approves nothing', async () => {
    const epic = await supervisedEpic();
    const [rest, body] = start(epic);
    const {
      path,
      headers,
      body: sentBody,
    } = await throughGateway(epic.projectId!, method, rest, WINDOW, body);
    delete headers['x-agent-hub-gateway-caller'];
    await hub[method](path)
      .set(headers)
      .send(sentBody as object)
      .expect(asksFirst);
    expect(approved(epic.epicId!)).toBe(false);
  });
});

describe('starting one epic card through the desktop app', () => {
  const press = async (epic: Record<string, string>, headers: Record<string, string>) => {
    const sent = await throughGateway(
      epic.projectId!,
      'post',
      `/cards/${epic.cardId}/start-in-epic`,
      headers,
      {},
    );
    return hub
      .post(sent.path)
      .set(sent.headers)
      .send(sent.body as object);
  };

  /** Someone else set the project up than the person whose app this is. */
  function ownedByAnother(epic: Record<string, string>): string {
    const owner = createUser({
      username: `owner-${epic.projectId}@example.com`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    }).id;
    createMembership(owner, getActiveOrgId(), 'Admin');
    findProject(epic.projectId!)!.autonomy!.ownerUserId = owner;
    return owner;
  }

  /** Records what the route asks for, in place of the start itself. */
  async function askedOf(epic: Record<string, string>, headers: Record<string, string>) {
    const real = getEpicWorkerStarter();
    const start = vi.fn((_args: object) => ({
      status: 'started' as const,
      sessionId: 's-1',
      agentId: 'a-1',
      name: 'Cart',
      mode: 'push',
      turn: Promise.resolve(),
    }));
    setEpicWorkerStarter(start);
    try {
      expect((await press(epic, headers)).status).toBe(201);
    } finally {
      setEpicWorkerStarter(real);
    }
    return start.mock.calls[0]![0];
  }

  it('an agent cannot start a card of a plan nobody approved', async () => {
    const epic = await supervisedEpic();
    const res = await press(epic, AGENT);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('epic_card_paused');
    expect(res.body.error).toContain('plan_approval_required');
    expect(
      getDb().prepare('SELECT session_id FROM kanban_cards WHERE id = ?').get(epic.cardId),
    ).toEqual({ session_id: null });
  });

  it.each(['supervised', 'self_running'])(
    "on a %s project an agent's start is automatic work of the project owner, the window's is not",
    async (level) => {
      const epic = await supervisedEpic({ level, modelSpend: { dailyUsd: 50 } });
      const owner = ownedByAnother(epic);
      expect(await askedOf(epic, AGENT)).toMatchObject({
        startedByPerson: false,
        ownerUserId: owner,
      });
      expect(await askedOf(epic, WINDOW)).toMatchObject({
        startedByPerson: true,
        ownerUserId: userId,
      });
    },
  );

  it.each([
    ['without the option', false],
    ['with the option turned off', true],
  ])('a project %s starts it for an agent as for the person', async (_name, created) => {
    const epic = await supervisedEpic(created ? { level: 'supervised' } : null);
    if (created) {
      ownedByAnother(epic);
      findProject(epic.projectId!)!.autonomy!.enabled = false;
    }
    const asked = await askedOf(epic, AGENT);
    expect(asked).toMatchObject({ startedByPerson: true, ownerUserId: userId });
    expect(asked).toEqual(await askedOf(epic, WINDOW));
  });
});

describe('an agent the desktop app runs for a Hub session', () => {
  type Epic = Record<string, string>;
  /** `[method, board path, body, whole path]` of each call that creates or starts an epic. */
  const CALLS: Array<[string, (e: Epic) => [Method, string, object, string?]]> = [
    ['creating an epic', () => ['post', '/epics', { name: 'Next' }]],
    ['start-epic', (e) => ['post', '', {}, `/api/sessions/${e.sessionId}/start-epic`]],
    [
      'turning planning off',
      (e) => [
        'post',
        `/epics/${e.epicId}/session-planning`,
        { sessionId: e.sessionId, planning: false },
      ],
    ],
    ['Run phase', (e) => ['post', `/phases/${e.phaseId}/run`, {}]],
    ['turning the epic on', (e) => ['put', `/epics/${e.epicId}`, { autonomous: 1 }]],
  ];

  async function call(epic: Epic, pick: (typeof CALLS)[number][1], callerSessionId: string) {
    const [method, rest, body, path] = pick(epic);
    const sent = await throughGateway(
      epic.projectId!,
      method,
      rest,
      { ...AGENT, 'x-agent-hub-session-id': callerSessionId },
      body,
      { sessionId: callerSessionId, path },
    );
    return hub[method](sent.path)
      .set(sent.headers)
      .send(sent.body as object);
  }

  /** The option is off, so only a person behind the turn lets the call through. */
  async function optionOff(lastMessageBy: 'person' | 'schedule') {
    const epic = await supervisedEpic();
    findProject(epic.projectId!)!.autonomy!.enabled = false;
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, metadata) VALUES (?, ?, 'user', 'Go', ?)`,
      )
      .run(
        `m-${epic.sessionId}`,
        epic.sessionId,
        lastMessageBy === 'person' ? '{"sentByPerson":true}' : null,
      );
    // The machine runs it: its agent's calls keep the session.
    setDesktopRunnerSystemPrompt(epic.sessionId!, 'prompt');
    return epic;
  }

  it.each(CALLS)('%s counts the person chatting in its session', async (_name, pick) => {
    const epic = await optionOff('person');
    expect((await call(epic, pick, epic.sessionId!)).status).toBe(200);
  });

  it.each(CALLS)('%s is refused with no person behind the turn', async (_name, pick) => {
    const epic = await optionOff('schedule');
    const res = await call(epic, pick, epic.sessionId!);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('person_required');
  });

  it('does not take the person of another session named in the body for its own', async () => {
    const epic = await optionOff('person');
    const other = (
      await hub
        .post(`/api/projects/${epic.projectId}/board/epics/${epic.epicId}/scope`)
        .set('x-api-key', key)
        .send({})
        .expect(200)
    ).body.sessionId as string;
    setDesktopRunnerSystemPrompt(other, 'prompt');
    const create = () => ['post', '/epics', { name: 'Next', sessionId: epic.sessionId }] as never;
    expect((await call(epic, create, other)).status).toBe(403);
  });
});
