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
import { createHubGatewayMiddleware, setHubGatewayDb } from '../hub-gateway.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { setRemoteHubBridge, type RemoteHubBridge } from '../remote-hubs.js';
import { createUser } from '../users-store.js';
import type { Project } from '../types.js';
import { createAgent, getRequest } from './helpers.js';

const HUB = 'https://hub.example.com';
const WINDOW = {};
const AGENT = { 'x-api-key': 'local-agent-key', 'x-agent-hub-session-id': 'agent-session' };

let hub: supertest.Agent;
let key: string;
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
      hasLocalSession: () => false,
      hasLocalMessage: () => false,
    }),
  );
  const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetched);
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  setHubGatewayDb(getDb());
  try {
    await supertest(app)[method](`/api/projects/local/board${rest}`).set(headers).send(body);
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

async function supervisedEpic() {
  const projectId = `desk-${Math.random().toString(36).slice(2)}`;
  config.apiKey = 'hub-secret';
  const call = async (method: Method, path: string, body: object, status = 200) =>
    (await hub[method](path).set('x-api-key', key).send(body).expect(status)).body;
  await call('post', '/api/projects', { id: projectId, autonomy: { level: 'supervised' } }, 201);
  config.apiKey = null;
  await createAgent({ projectId, role: 'dev' });
  config.apiKey = 'hub-secret';
  const board = `/api/projects/${projectId}/board`;
  const epicId = (await call('post', `${board}/epics`, { name: 'E', color: '#6366F1' })).id;
  const { sessionId } = await call('post', `${board}/epics/${epicId}/scope`, {});
  const phaseId = (await call('post', `${board}/phases`, { epicId, name: 'P' })).id;
  await call('put', `${board}/phases/${phaseId}`, { autonomous: 1 });
  return { projectId, epicId, sessionId, phaseId } as Record<string, string>;
}

const approved = (epicId: string) =>
  !!getDb().prepare('SELECT 1 FROM epic_plan_approvals WHERE epic_id = ?').get(epicId);

describe.each<[string, Method, (e: Record<string, string>) => [string, object]]>([
  ['Run phase', 'post', (e) => [`/phases/${e.phaseId}/run`, {}]],
  ['turning the epic on', 'put', (e) => [`/epics/${e.epicId}`, { autonomous: 1 }]],
  [
    'turning planning off',
    'post',
    (e) => [`/epics/${e.epicId}/session-planning`, { sessionId: e.sessionId, planning: false }],
  ],
])('%s through the desktop app', (_name, method, start) => {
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
      .expect(200);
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
      .expect(200);
    expect(approved(epic.epicId!)).toBe(false);
  });
});
