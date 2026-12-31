/**
 * "Start the epic" sent over a real socket into the real chat handler: it
 * approves a supervised plan only when a person sent it, now or from the queue.
 */
import './setup.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApiKey } from '../api-keys-store.js';
import createChatHandler, { type ChatHandlerDeps } from '../chat.js';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { getEpicManager } from '../epic-manager.js';
import { pendingEpicStartApproval } from '../epic-plan-approval.js';
import { lastMessageFromPerson } from '../message-person.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { editQueuedMessage } from '../queue-item-edit.js';
import { drainedQueueChatMessage, type DrainedQueueRow } from '../queued-turn-kind.js';
import { createUser } from '../users-store.js';
import createWebSocket from '../websocket.js';
import type { ChatMessage, EnrichedAgent, SessionRow, WebSocketDeps } from '../types.js';
import { createAgent, createProject, getRequest } from './helpers.js';

vi.mock('../per-user-cli-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../per-user-cli-spawn.js')>()),
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const ANSWER = [
  '```agenthub:ask:answer',
  JSON.stringify({ askId: 's', answers: { 'Start the epic?': 'Start the epic' } }),
  '```',
].join('\n');

let request: supertest.Agent;
let userId: string;
let personKey: string;
let agentKey: string;
let server: Server;
let handleChat: (ws: unknown, msg: ChatMessage) => Promise<void>;
const originalApiKey = config.apiKey;
/** Sessions with a turn running, whose next message is queued. */
const busy = new Map<string, unknown>();
const sockets: WebSocket[] = [];

beforeAll(async () => {
  request = await getRequest();
  userId = createUser({
    username: `ws-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(userId, getActiveOrgId(), 'Admin');
  personKey = createApiKey(userId, 'desktop').token;
  agentKey = createApiKey(userId, 'spawn:another-session').token;
  const find = (agentId: string) => {
    const p = findProject(projectByAgent.get(agentId)!)!;
    return { project: p, agent: p.agents.find((a) => a.id === agentId)! };
  };
  ({ handleChat } = createChatHandler({
    broadcast: () => {},
    findAgent: find,
    getEnrichedAgent: (id: string) =>
      ({
        ...find(id).agent,
        projectId: find(id).project.id,
        cwd: '/tmp',
        ahw: '/tmp',
        workspace: '/tmp',
      }) as unknown as EnrichedAgent,
    activeProcesses: busy,
    autonomousProjects: new Set(),
    getClaudeBin: () => '/bin/true',
    getCursorBin: () => '/bin/true',
    getGeminiBin: () => '/bin/true',
    getCodexBin: () => '/bin/true',
    getGrokBin: () => '/bin/true',
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => '/tmp'),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  } as unknown as ChatHandlerDeps) as unknown as { handleChat: typeof handleChat });
  server = createServer();
  createWebSocket(server, {
    stmts: getStmts(),
    getProjects: () => [],
    handleChat,
    handleCancel: vi.fn(),
    handleDequeue: vi.fn(),
    handleEditQueueItem: (sessionId: string, id: string, content: string, byPerson: boolean) =>
      editQueuedMessage(
        { stmts: getStmts(), broadcast: () => {} },
        sessionId,
        id,
        content,
        byPerson,
      ),
    handleDesignChat: vi.fn(),
    handleDesignCancel: vi.fn(),
  } as unknown as WebSocketDeps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
});
afterEach(() => {
  for (const ws of sockets.splice(0)) ws.terminate();
  config.apiKey = originalApiKey;
  busy.clear();
  vi.restoreAllMocks();
});

const projectByAgent = new Map<string, string>();

async function planningChat() {
  config.apiKey = null;
  const projectId = (await createProject({ autonomy: { level: 'supervised' } } as never))
    .id as string;
  const agentId = (await createAgent({ projectId, role: 'dev' })).id as string;
  projectByAgent.set(agentId, projectId);
  config.apiKey = 'hub-secret';
  const board = `/api/projects/${projectId}/board`;
  const post = async (path: string, body: object) =>
    (await request.post(`${board}${path}`).set('x-api-key', personKey).send(body).expect(200))
      .body as Record<string, string>;
  const epicId = (await post('/epics', { name: 'E', color: '#6366F1' })).id!;
  const sessionId = (await post(`/epics/${epicId}/scope`, {})).sessionId!;
  await post('/phases', { epicId, name: 'P' });
  getDb().prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(userId, sessionId);
  return { agentId, epicId, sessionId };
}
type Chat = Awaited<ReturnType<typeof planningChat>>;

/** `credentials` is null for the web app on an install without sign-in. */
async function connect(credentials: string | null): Promise<WebSocket> {
  config.apiKey = credentials ? 'hub-secret' : null;
  const { port } = server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: credentials ? { 'x-api-key': credentials } : {},
  });
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  return ws;
}
const answer = (ws: WebSocket, chat: Chat, extra: object = {}) =>
  ws.send(
    JSON.stringify({
      ...{ type: 'chat', agentId: chat.agentId, sessionId: chat.sessionId, content: ANSWER },
      ...extra,
    }),
  );
const started = (chat: Chat) =>
  vi.waitFor(
    () => expect((getStmts().getSession.get(chat.sessionId) as SessionRow).epic_planning).toBe(0),
    { timeout: 5000 },
  );
const approved = (chat: Chat) =>
  !!getDb().prepare('SELECT 1 FROM epic_plan_approvals WHERE epic_id = ?').get(chat.epicId);
/** The epic started, or a person was asked to allow it. */
const judged = (chat: Chat, starts: boolean) =>
  starts
    ? started(chat)
    : vi.waitFor(() => expect(pendingEpicStartApproval(chat.epicId)).not.toBeNull(), {
        timeout: 5000,
      });
const rules = (chat: Chat) =>
  getDb()
    .prepare('SELECT sentence FROM chat_rules WHERE session_id = ?')
    .pluck()
    .all(chat.sessionId);
const queued = (chat: Chat) =>
  getStmts().getNextQueuedMessage.get(chat.sessionId) as DrainedQueueRow | undefined;

async function edit(credentials: string | null, chat: Chat, content: string): Promise<void> {
  const messageId = queued(chat)!.id;
  (await connect(credentials)).send(
    JSON.stringify({ type: 'edit_queue_item', sessionId: chat.sessionId, messageId, content }),
  );
  await vi.waitFor(() => expect(queued(chat)).toMatchObject({ content }));
}
async function agentWrote(chat: Chat): Promise<void> {
  answer(await connect(agentKey), chat, { content: 'Not yet' });
  await vi.waitFor(() => expect(queued(chat)).toBeDefined());
}
async function agentRewrote(chat: Chat): Promise<void> {
  answer(await connect(null), chat, { content: 'Not yet' });
  await vi.waitFor(() => expect(queued(chat)).toBeDefined());
  await edit(agentKey, chat, 'Still not');
}

const SENDERS: Array<[string, () => string | null, object, boolean]> = [
  ['the web app', () => null, {}, true],
  ['an agent key', () => agentKey, {}, false],
  [
    'an agent key claiming a person',
    () => agentKey,
    { gatewaySentByPerson: true, _sentByPerson: true },
    false,
  ],
  ['the desktop app, for its window', () => personKey, { gatewaySentByPerson: true }, true],
  ['the desktop app, for an agent', () => personKey, { _sentByPerson: true }, false],
];

describe.each(SENDERS)('"Start the epic" from %s', (_name, credentials, extra, counts) => {
  it(`${counts ? 'approves' : 'does not approve'} the plan when it runs at once`, async () => {
    const chat = await planningChat();
    answer(await connect(credentials()), chat, extra);
    await judged(chat, counts);
    expect(approved(chat)).toBe(counts);
  });

  it('is judged the same after waiting in the queue', async () => {
    const chat = await planningChat();
    busy.set(chat.sessionId, {});
    answer(await connect(credentials()), chat, extra);
    const row = await vi.waitFor(() => {
      const r = queued(chat);
      expect(r).toBeDefined();
      return r!;
    });
    busy.clear();
    await handleChat(null, drainedQueueChatMessage(row) as unknown as ChatMessage);
    await judged(chat, counts);
    expect(approved(chat)).toBe(counts);
  });
});

it.each([
  ['wrote', agentWrote],
  ['rewrote', agentRewrote],
])('a person answering in a queued message an agent %s approves the plan', async (_name, queue) => {
  const chat = await planningChat();
  busy.set(chat.sessionId, {});
  await queue(chat);
  expect(queued(chat)).toMatchObject({ sent_by_person: 0 });
  await edit(null, chat, ANSWER);
  busy.clear();
  await handleChat(null, drainedQueueChatMessage(queued(chat)!) as unknown as ChatMessage);
  await started(chat);
  expect(approved(chat)).toBe(true);
});

it("an agent rewriting a person's queued message does not speak for them", async () => {
  const chat = await planningChat();
  busy.set(chat.sessionId, {});
  answer(await connect(null), chat, { content: 'Not yet' });
  await vi.waitFor(() => expect(queued(chat)).toMatchObject({ sent_by_person: 1 }));
  await edit(agentKey, chat, ANSWER);
  expect(queued(chat)).toMatchObject({ sent_by_person: 0 });
});

describe('whose the last message of a chat is', () => {
  const say = async (credentials: string | null, chat: Chat, content: string) => {
    answer(await connect(credentials), chat, { content });
    await vi.waitFor(() => expect(lastContent(chat)).toBe(content), { timeout: 5000 });
  };
  const lastContent = (chat: Chat) =>
    (
      getDb()
        .prepare(
          "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY rowid DESC",
        )
        .get(chat.sessionId) as { content: string } | undefined
    )?.content;

  it.each([
    ['an epic manager wake', { _epicManagerWake: true }],
    ['a poller run', { _sessionPollerRun: true }],
    ['a background agent run', {}],
  ])("is not a person's after %s", async (_name, flags) => {
    const chat = await planningChat();
    await say(null, chat, 'Hello');
    expect(lastMessageFromPerson(chat.sessionId)).toBe(true);
    busy.clear();
    await handleChat(null, {
      ...{ type: 'chat', agentId: chat.agentId, sessionId: chat.sessionId, content: 'Tick' },
      ...flags,
    } as unknown as ChatMessage);
    expect(lastContent(chat)).toBe('Tick');
    // A busy chat queues it; it counts once its turn starts.
    getDb().prepare('DELETE FROM message_queue WHERE session_id = ?').run(chat.sessionId);
    expect(lastMessageFromPerson(chat.sessionId)).toBe(false);
  });

  it("is not a person's after another agent writes", async () => {
    const chat = await planningChat();
    await say(agentKey, chat, 'From an agent');
    expect(lastMessageFromPerson(chat.sessionId)).toBe(false);
  });
});

describe('a rule stated in a chat', () => {
  const RULE = 'Never use moment.';
  const ruleChat = async () => {
    const chat = await planningChat();
    findProject(projectByAgent.get(chat.agentId)!)!.reflector = { enabled: true };
    return chat;
  };
  const stored = (chat: Chat) =>
    vi.waitFor(
      () =>
        expect(
          getDb()
            .prepare(`SELECT 1 FROM messages WHERE session_id = ? AND content = ?`)
            .get(chat.sessionId, RULE),
        ).toBeDefined(),
      { timeout: 5000 },
    );

  it.each(SENDERS)('from %s', async (_name, credentials, extra, counts) => {
    const chat = await ruleChat();
    answer(await connect(credentials()), chat, { ...extra, content: RULE });
    await stored(chat);
    if (counts) await vi.waitFor(() => expect(rules(chat)).toEqual([RULE]));
    else expect(rules(chat)).toEqual([]);
  });

  it.each([
    ['an epic manager wake', { _epicManagerWake: true }],
    ['a poller run', { _sessionPollerRun: true }],
    ['a Finalize dispatch', { _finalizeInternal: true }],
    ['the prompt of a forward a person pressed', { _sentByPerson: true }],
  ])('is not kept from %s', async (_name, flags) => {
    const chat = await ruleChat();
    await handleChat(null, {
      ...{ type: 'chat', agentId: chat.agentId, sessionId: chat.sessionId, content: RULE },
      ...flags,
    } as unknown as ChatMessage);
    await stored(chat);
    expect(rules(chat)).toEqual([]);
  });

  it('is kept from a queued message once its turn starts', async () => {
    const chat = await ruleChat();
    getStmts().addMessage.run(
      ...[`a-${chat.sessionId}`, chat.sessionId, 'assistant', 'Done.'],
      ...[null, null, null, null, null, null, null],
    );
    busy.set(chat.sessionId, {});
    answer(await connect(null), chat, { content: RULE });
    await vi.waitFor(() => expect(queued(chat)).toBeDefined());
    expect(rules(chat)).toEqual([]);
    busy.clear();
    await handleChat(null, drainedQueueChatMessage(queued(chat)!) as unknown as ChatMessage);
    expect(rules(chat)).toEqual([RULE]);
  });
});
