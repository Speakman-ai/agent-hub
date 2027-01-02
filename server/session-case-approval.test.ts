/**
 * The acceptance case gate over the real chat handler. The build CLI is a shell
 * script that only counts its starts, and the drafting QA agent is played by the
 * test; no engine runs.
 */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveChatProcess } from './active-chat-process.js';
import {
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  approvedAcceptanceCases,
  editAcceptanceCases,
  getAcceptanceCases,
  loadAcceptanceCaseSummaries,
  markAcceptanceCasesNotNeeded,
  proposeAcceptanceCase,
} from './card-acceptance-cases.js';
import {
  acceptanceCaseDraftFinished,
  closeInterruptedAcceptanceCaseDrafts,
} from './card-case-drafting.js';
import { setCaseApprovalDefaultLookup } from './case-approval-default.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getDb, getStmts } from './db.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import { EpicManager } from './epic-manager.js';
import { notifyFinalizeSessionTurnEnd } from './finalize/turn-end.js';
import { holdQueuedMessagesOnStop, peekHeldQueuedMessages } from './held-queued-messages.js';
import { mapBroadcastToNotification } from './notification-fanout.js';
import { editQueuedMessage } from './queue-item-edit.js';
import { drainedQueueChatMessage, type DrainedQueueRow } from './queued-turn-kind.js';
import { drainIdleQueuedSessions } from './session-chat-busy.js';
import {
  CASE_GATE_NOTE_KIND,
  configureSessionCaseGate,
  dropSessionCaseHold,
  onSessionQueueChanged,
  reviewHeldSessionsOfProject,
  reviewSessionCaseHold,
  sessionCaseHoldBlocksQueue,
} from './session-case-approval.js';
import { heldCaseTurnFlags } from './session-case-holds.js';
import { sessionCaseGate } from './session-case-wait.js';
import {
  isSessionWorktreeLocked,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from './session-worktree-lock.js';
import { __resetNeedsInputForTests, computeSessionNeedsInput } from './session-needs-input.js';
import { computeSessionState } from './session-state.js';
import type {
  Agent,
  ChatMessage,
  EnrichedAgent,
  KanbanCardRow,
  MessageRow,
  Project,
  SessionRow,
} from './types.js';

vi.mock('./per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('./per-user-cli-spawn.js')>()),
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const run = randomUUID().slice(0, 8);
const PROJECT = `gate-${run}`;
const DEV = `${PROJECT}-dev`;
const QA = `${PROJECT}-qa`;
const CASE = {
  title: 'Pay',
  steps: 'Open /checkout',
  expected: 'A receipt shows',
  covers: 'Paying',
};
const timing = { pollMs: 2, idleMs: 20, timeoutMs: 2_000 };
const owner = { by: 'user', userId: 'u1' } as const;

let root: string;
let argFile: string;
let project: Project;
let broadcasts: Array<Record<string, unknown>>;
let active: Map<string, ActiveChatProcess>;
/** What the QA agent answers to each draft in turn: cases, a reason for none, or nothing usable. */
let answers: Array<'cases' | 'nothing' | 'fail' | 'never'>;
let chat: ReturnType<typeof createChatHandler>['handleChat'];

const broadcast = (m: Record<string, unknown>) => void broadcasts.push(m);
const findAgent = (id: string) => {
  const agent = project.agents.find((a) => a.id === id);
  return agent ? { project, agent } : null;
};
const say = (sessionId: string, role: string, content: string) =>
  getStmts().addMessage.run(
    ...[randomUUID(), sessionId, role, content, null, null],
    ...[null, null, null, null, null],
  );

/** The QA agent's turns are played; every other turn runs in the real handler. */
const handleChat = vi.fn(async (ws: unknown, msg: ChatMessage) => {
  if (msg.agentId !== QA) return chat(null, msg as Parameters<typeof chat>[1]);
  msg._onUserMessagePersisted?.(msg._acceptTurn?.({ busy: false }) ?? true);
  const answer = answers.shift() ?? 'cases';
  if (answer === 'never') return;
  const body = answer === 'cases' ? { cases: [CASE] } : { nothingToTest: 'Only a name changes.' };
  setTimeout(() => {
    say(
      msg.sessionId,
      'assistant',
      answer === 'fail' ? 'Hm.' : `<agenthub:qa-cases>${JSON.stringify(body)}</agenthub:qa-cases>`,
    );
    notifyFinalizeSessionTurnEnd(msg.sessionId);
  }, 0);
});

/** As in index.ts, without the parts that need a machine or a worktree. */
function drainQueue(sessionId: string): void {
  if (active.has(sessionId) || isSessionWorktreeLocked(sessionId)) return;
  if (sessionCaseHoldBlocksQueue(sessionId)) return;
  const next = getStmts().getNextQueuedMessage.get(sessionId) as DrainedQueueRow | undefined;
  if (!next) return;
  getStmts().dequeueMessage.run(next.id);
  void handleChat(null, {
    ...heldCaseTurnFlags(sessionId, next.id),
    ...drainedQueueChatMessage(next),
  } as unknown as ChatMessage);
}
/** What Stop does in index.ts. */
function stop(sessionId: string): void {
  dropSessionCaseHold(sessionId);
  holdQueuedMessagesOnStop({ stmts: getStmts(), broadcast, sessionId });
}
const boot = () =>
  configureSessionCaseGate({
    broadcast,
    config: {} as never,
    findAgent: findAgent as never,
    findProject: (id: string) => (id === PROJECT ? project : null),
    handleChat: handleChat as never,
    handleCancel: vi.fn(),
    drainQueue,
    timing,
  });

const builds = (): string[] =>
  existsSync(argFile) ? readFileSync(argFile, 'utf8').split('\u0000').slice(0, -1) : [];
/** The system prompt of each build. */
const systemPrompts = (): string[] =>
  readFileSync(`${argFile}.system`, 'utf8').split('\u0000').slice(0, -1);
const drafts = () => handleChat.mock.calls.filter(([, m]) => m.agentId === QA).length;
/** What the QA agent was asked in its newest draft. */
const draftPrompt = () =>
  handleChat.mock.calls.filter(([, m]) => m.agentId === QA).at(-1)![1].content as string;
const notes = (sessionId: string) =>
  (getStmts().getMessages.all(sessionId) as MessageRow[]).filter((m) =>
    m.metadata?.includes(CASE_GATE_NOTE_KIND),
  );
const queued = (sessionId: string) =>
  (getStmts().getQueuedMessages.all(sessionId) as Array<{ content: string }>).map((m) => m.content);
const target = (sessionId: string) => acceptanceCaseTargetForSession(sessionId, PROJECT);
const list = (sessionId: string) => getAcceptanceCases(target(sessionId));
const needs = (sessionId: string) => computeSessionNeedsInput(getStmts(), sessionId);
const until = (check: () => void) => vi.waitFor(check, { timeout: 8_000, interval: 10 });

function newSession(over: { approval?: 'person' | 'auto'; agent?: string; name?: string } = {}) {
  const id = randomUUID();
  const { agent = DEV, name = 'Work' } = over;
  getStmts().createSession.run(id, agent, name, 'claude-code', 'auto', 0, 0, 1);
  if (over.approval) getStmts().updateSessionAcceptanceCaseApproval.run(over.approval, id);
  return id;
}
function newCard(sessionId: string): string {
  const id = randomUUID();
  getStmts().createKanbanCard.run(
    ...[id, `${PROJECT}-doing`, `${PROJECT}-b`, 'Checkout', 'Users can pay', 'medium'],
    ...[null, null, sessionId, null, null, null, 0],
  );
  return id;
}
const send = (sessionId: string, content = 'Build the checkout', flags: object = {}) =>
  handleChat(null, { type: 'chat', agentId: DEV, sessionId, content, ...flags } as ChatMessage);
/** Send the first message in Approve myself and wait until the owner is asked. */
async function heldForPerson(sessionId: string) {
  await send(sessionId);
  await until(() => expect(needs(sessionId)).toBe('acceptance_cases'));
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'case-gate-'));
  getDb().exec(`
    INSERT INTO kanban_boards (id, project_id, name) VALUES ('${PROJECT}-b', '${PROJECT}', 'B');
    INSERT INTO kanban_columns (id, board_id, name, position)
      VALUES ('${PROJECT}-doing', '${PROJECT}-b', 'In Progress', 0);`);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  broadcasts = [];
  active = new Map();
  answers = [];
  handleChat.mockClear();
  __resetNeedsInputForTests();
  argFile = path.join(root, `${randomUUID()}.args`);
  const bin = path.join(root, `${randomUUID()}-fake-cli.sh`);
  writeFileSync(
    bin,
    `#!/bin/sh\nfor a in "$@"; do\n  [ "$last" = "--system-prompt-file" ] && { cat "$a"; printf '\\000'; } >> "${argFile}.system"\n  last="$a"\ndone\nprintf '%s\\000' "$last" >> "${argFile}"\ncat >/dev/null 2>&1\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  project = {
    ...{ id: PROJECT, name: 'Gate', cwd: root, ahw: root, mode: 'dev', acceptanceCases: 'on' },
    agents: [
      { id: DEV, name: 'Dev', role: 'dev', engine: 'claude-code' } as Agent,
      { id: QA, name: 'QA', role: 'qa', engine: 'claude-code' } as Agent,
    ],
  } as Project;
  const bins = Object.fromEntries(
    ['Claude', 'Cursor', 'Gemini', 'Codex', 'Grok'].map((e) => [`get${e}Bin`, () => bin]),
  );
  chat = createChatHandler({
    ...bins,
    broadcast,
    createCursorChat: undefined,
    findAgent,
    getEnrichedAgent: (id: string) =>
      ({
        id,
        name: 'Dev',
        engine: 'claude-code',
        projectId: PROJECT,
        cwd: root,
        ahw: root,
      }) as unknown as EnrichedAgent,
    activeProcesses: active,
    autonomousProjects: new Set(),
    uploadsDir: root,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => root),
    drainQueue,
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  } as unknown as ChatHandlerDeps).handleChat;
  boot();
});
afterEach(async () => {
  await until(() => expect(active.size).toBe(0));
  // The database is shared by the tests of this file.
  getDb().exec("UPDATE session_case_gates SET status = 'dropped' WHERE status = 'holding'");
  configureSessionCaseGate(null);
  setCaseApprovalDefaultLookup(null);
});

describe('a case the Hub proposed for an escaped defect', () => {
  const propose = (cardId: string) =>
    proposeAcceptanceCase(
      {},
      { projectId: PROJECT, cardId },
      { ...CASE, title: 'Does not happen again' },
      'link-1',
    );
  const comments = (cardId: string) =>
    (getStmts().getKanbanCardComments.all(cardId) as Array<{ content: string }>).filter((c) =>
      c.content.includes('Does not happen again'),
    );

  it('waits for the owner next to the cases drafted for the card', async () => {
    const id = newSession();
    const cardId = newCard(id);
    expect(propose(cardId)).toBe(true);
    await heldForPerson(id);
    expect(drafts()).toBe(1);
    expect(list(id).cases.map((c) => c.title)).toEqual(['Pay', 'Does not happen again']);
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
  });

  it('stays when there is nothing else to test', async () => {
    answers = ['nothing'];
    const id = newSession();
    propose(newCard(id));
    await heldForPerson(id);
    expect(list(id)).toMatchObject({ state: 'draft', noCasesReason: null });
    expect(list(id).cases).toHaveLength(1);
  });

  it('is never approved by the Hub: it goes into a comment', async () => {
    const id = newSession({ approval: 'auto' });
    const cardId = newCard(id);
    propose(cardId);
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(drafts()).toBe(1);
    expect(list(id)).toMatchObject({ state: 'approved', decision: { by: 'auto' } });
    expect(list(id).cases.map((c) => c.title)).toEqual(['Pay']);
    expect(comments(cardId)).toHaveLength(1);
  });
});

describe('turns the gate leaves alone', () => {
  it('starts the build at once with the setting off, and drafts nothing', async () => {
    project.acceptanceCases = 'off';
    const id = newSession();
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(drafts()).toBe(0);
    expect(list(id)).toMatchObject({ state: 'none', draftError: null });
    expect(notes(id)).toEqual([]);

    // Turning it on later does not stop a session that is already building.
    project.acceptanceCases = 'on';
    await send(id, 'Go on');
    await until(() => expect(builds()).toHaveLength(2));
    expect(drafts()).toBe(0);
  });

  it.each(['approved', 'not needed'])('uses a list that is already %s', async (decision) => {
    const id = newSession();
    newCard(id);
    editAcceptanceCases({}, target(id), { cases: [CASE] });
    if (decision === 'approved') approveAcceptanceCases({}, target(id), { approver: owner });
    else markAcceptanceCasesNotNeeded({}, target(id), { decider: owner });
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(drafts()).toBe(0);
    expect(notes(id)).toEqual([]);
    expect(approvedAcceptanceCases(id, PROJECT)?.cases.map((c) => c.title)).toEqual(
      decision === 'approved' ? ['Pay'] : undefined,
    );
  });

  const sql = (set: string) => (id: string) =>
    void getDb().prepare(`UPDATE sessions SET ${set} WHERE id = ?`).run(id);
  it.each<[string, (id: string) => void]>([
    ['Ask mode', sql('ask_mode = 1')],
    ['Consult', sql("session_mode = 'consult'")],
    ['Epic mode', sql("session_mode = 'scoping'")],
    ['Orchestrate', sql("session_mode = 'orchestrate'")],
    ['Design', sql("session_mode = 'design'")],
    ['a hidden session', sql('hidden = 1')],
    ['a guided setup', sql("name = '[QA Setup] Shop'")],
    ['a workflow project', () => void (project.mode = 'workflow')],
    ['a docs agent', () => void (project.agents[0]!.role = 'docs')],
    ['a reviewer', () => void (project.agents[0]!.role = 'reviewer')],
    ['a turn of the desktop app for a Hub session', (id) => setDesktopRunnerSystemPrompt(id, 'P')],
  ])('never holds %s', async (_name, prepare) => {
    const id = newSession();
    prepare(id);
    await send(id);
    expect(sessionCaseGate(getStmts(), id)?.status).not.toBe('holding');
    expect(queued(id)).toEqual([]);
    expect(drafts()).toBe(0);
    clearDesktopRunnerSystemPrompt(id);
  });

  it.each(['_finalizeInternal', '_autoContinuation', '_sessionPollerRun', '_backgroundShellWake'])(
    'never holds a turn with %s',
    async (flag) => {
      const id = newSession();
      await send(id, 'Fix this', { [flag]: true });
      expect(sessionCaseGate(getStmts(), id)?.status).not.toBe('holding');
      expect(drafts()).toBe(0);
    },
  );

  it('holds the first turn after a switch from Consult', async () => {
    const id = newSession();
    getStmts().updateSessionMode.run('consult', id);
    await send(id, 'How does this work?');
    await until(() => expect(builds()).toHaveLength(1));
    await until(() => expect(active.size).toBe(0));
    getStmts().updateSessionMode.run('chat', id);
    await heldForPerson(id);
    expect(builds()).toHaveLength(1);
    // The cases are for the build request, not for the earlier conversation.
    expect(draftPrompt()).toContain('Build the checkout');
    expect(draftPrompt()).not.toContain('How does this work?');
  });
});

describe('Approve myself', () => {
  it('drafts, asks once, holds the turn, and builds with its message when approved', async () => {
    const id = newSession();
    const card = newCard(id);
    await heldForPerson(id);
    expect(builds()).toEqual([]);
    expect(list(id)).toMatchObject({ state: 'draft', cases: [{ title: 'Pay' }] });
    expect(queued(id)).toEqual(['Build the checkout']);
    expect(notes(id).map((n) => n.content)).toEqual([
      expect.stringContaining('Approve the acceptance cases'),
    ]);
    expect(approvedAcceptanceCases(id, PROJECT)).toBeNull();
    // The regular sweep does not ask again or start anything.
    drainQueue(id);
    await reviewSessionCaseHold(id);
    expect(notes(id)).toHaveLength(1);

    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    expect(builds()[0]).toContain('Build the checkout');
    expect(builds()[0]).not.toContain('Approve the acceptance cases');
    const users = (getStmts().getMessages.all(id) as MessageRow[]).filter((m) => m.role === 'user');
    expect(users.map((m) => m.content)).toEqual(['Build the checkout']);
    expect(needs(id)).toBeNull();
    expect(drafts()).toBe(1);
    expect(approvedAcceptanceCases(id, PROJECT)).toMatchObject({ cardId: card, state: 'approved' });

    // Later turns are not held, whatever happens to the list.
    await until(() => expect(active.size).toBe(0));
    editAcceptanceCases({ broadcast }, target(id), { cases: [{ ...CASE, title: 'Other' }] });
    await send(id, 'And a receipt');
    await until(() => expect(builds()).toHaveLength(2));
    expect(drafts()).toBe(1);
  });

  it('uses the list as the person edited it', async () => {
    const id = newSession();
    await heldForPerson(id);
    editAcceptanceCases({ broadcast }, target(id), { cases: [{ ...CASE, title: 'Mine' }] });
    await reviewSessionCaseHold(id);
    expect(needs(id)).toBe('acceptance_cases');
    expect(builds()).toEqual([]);
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    expect(approvedAcceptanceCases(id, PROJECT)?.cases.map((c) => c.title)).toEqual(['Mine']);
  });

  it('asks to confirm that there is nothing to test', async () => {
    answers = ['nothing'];
    const id = newSession();
    await heldForPerson(id);
    expect(notes(id)[0]!.content).toContain('nothing to test');
    markAcceptanceCasesNotNeeded({ broadcast }, target(id), { decider: owner });
    await until(() => expect(builds()).toHaveLength(1));
  });

  it('waits after a failed draft until the person drafts again and approves', async () => {
    answers = ['fail', 'fail', 'cases'];
    const id = newSession();
    await heldForPerson(id);
    expect(notes(id)[0]!.content).toContain('could not be drafted');
    expect(list(id).draftError).toBeTruthy();
    expect(builds()).toEqual([]);
    // The agent is reminded once within the same draft.
    expect(drafts()).toBe(2);
    editAcceptanceCases({ broadcast }, target(id), { cases: [CASE] });
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
  });

  it('asks about the list of a person who took over while it was drafted', async () => {
    answers = ['never'];
    const id = newSession();
    await send(id);
    await until(() => expect(list(id).state).toBe('drafting'));
    expect(needs(id)).toBeNull();
    expect(computeSessionState(getStmts(), id)).toBe('working');
    editAcceptanceCases({ broadcast }, target(id), { cases: [{ ...CASE, title: 'Mine' }] });
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(list(id).cases.map((c) => c.title)).toEqual(['Mine']);
    expect(drafts()).toBe(1);
  });

  it('drafts a list again that was stale at the start', async () => {
    const id = newSession();
    const card = newCard(id);
    editAcceptanceCases({}, target(id), { cases: [{ ...CASE, title: 'Old' }] });
    approveAcceptanceCases({}, target(id), { approver: owner });
    getDb().prepare("UPDATE kanban_cards SET description = 'New' WHERE id = ?").run(card);
    expect(list(id).state).toBe('stale');
    await heldForPerson(id);
    expect(list(id)).toMatchObject({ state: 'draft', cases: [{ title: 'Pay' }] });
  });

  it('keeps a later message in the queue behind the held one, and out of its prompt', async () => {
    const id = newSession();
    await heldForPerson(id);
    await send(id, 'Use blue buttons');
    expect(queued(id)).toEqual(['Build the checkout', 'Use blue buttons']);
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await reviewSessionCaseHold(id);
    drainQueue(id);
    expect(queued(id)).toEqual(['Use blue buttons']);
    await until(() => expect(builds()).toHaveLength(2));
    expect(builds()[0]).not.toContain('Use blue buttons');
    expect(builds()[1]).toContain('Use blue buttons');
  });

  it('goes on by itself when switched to Auto approve, or when the setting is turned off', async () => {
    const [a, b] = [newSession(), newSession()];
    await heldForPerson(a);
    await heldForPerson(b);
    getStmts().updateSessionAcceptanceCaseApproval.run('auto', a);
    void reviewSessionCaseHold(a);
    await until(() => expect(builds()).toHaveLength(1));
    expect(list(a)).toMatchObject({ state: 'approved', decision: { by: 'auto' } });

    project.acceptanceCases = 'off';
    reviewHeldSessionsOfProject(PROJECT);
    await until(() => expect(builds()).toHaveLength(2));
    expect(list(b).state).toBe('draft');
  });
});

describe('Auto approve', () => {
  it('approves the draft and builds without asking', async () => {
    const id = newSession({ approval: 'auto' });
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(list(id)).toMatchObject({ state: 'approved', decision: { by: 'auto' } });
    expect(drafts()).toBe(1);
    expect(notes(id)).toEqual([]);
    expect(broadcasts.some((b) => b.needsInput === 'acceptance_cases')).toBe(false);
  });

  it('builds as soon as the checkout is set up, when that takes longer than the cases', async () => {
    const id = newSession({ approval: 'auto' });
    await send(id);
    expect(tryAcquireSessionWorktreeLock(id, 'workspace-setup')).toBe(true);
    await until(() => expect(list(id).state).toBe('approved'));
    await new Promise((r) => setTimeout(r, 30));
    expect(builds()).toEqual([]);
    releaseSessionWorktreeLock(id, 'workspace-setup');
    await until(() => expect(builds()).toHaveLength(1));
  });

  it('accepts that there is nothing to test', async () => {
    answers = ['nothing'];
    const id = newSession({ approval: 'auto' });
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(list(id)).toMatchObject({ state: 'not_needed', decision: { by: 'auto' } });
  });

  it('tries a failed draft once more', async () => {
    answers = ['fail', 'fail', 'cases'];
    const id = newSession({ approval: 'auto' });
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(list(id).state).toBe('approved');
    expect(notes(id)).toEqual([]);
  });

  it('builds without cases after two failures, and says so in the chat and on the card', async () => {
    answers = ['fail', 'fail', 'fail', 'fail', 'cases'];
    const id = newSession({ approval: 'auto' });
    const card = newCard(id);
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    expect(drafts()).toBe(4);
    expect(approvedAcceptanceCases(id, PROJECT)).toBeNull();
    expect(notes(id).map((n) => n.content)).toEqual([expect.stringContaining('without them')]);
    const comments = getStmts().getKanbanCardComments.all(card) as Array<{ content: string }>;
    expect(comments.map((c) => c.content)).toEqual([notes(id)[0]!.content]);
  });
});

describe('the approved cases in the prompt of the build', () => {
  const DONE = '## Acceptance cases: the definition of done';
  const REVISED = '## Acceptance cases: being revised';
  /** Send a turn and return the system prompt it ran with. */
  async function turn(sessionId: string, content: string, flags: object = {}): Promise<string> {
    await until(() => expect(active.size).toBe(0));
    const before = builds().length;
    await send(sessionId, content, flags);
    await until(() => expect(builds()).toHaveLength(before + 1));
    return systemPrompts().at(-1)!;
  }

  // What each way of starting a session sends besides the text.
  it.each([
    ['plain chat', {}],
    ['a kanban assignment', { hookSpecificOutput: { sessionTitle: 'Checkout' } }],
    ['autonomous dispatch', { _fromAutonomousDispatch: true }],
    ['a forwarded or seeded session', { _seedTurn: true }],
  ])('are there after an approval by a person or the Hub: %s', async (_path, flags) => {
    const byPerson = newSession();
    newCard(byPerson);
    await send(byPerson, 'Build the checkout', flags);
    await until(() => expect(needs(byPerson)).toBe('acceptance_cases'));
    approveAcceptanceCases({ broadcast }, target(byPerson), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    expect(systemPrompts()[0]).toContain(DONE);
    expect(systemPrompts()[0]).toContain('approved by a person before the build');
    for (const text of [CASE.title, CASE.steps, CASE.expected]) {
      expect(systemPrompts()[0]).toContain(text);
    }
    expect(systemPrompts()[0]).toContain('do not edit, approve or mark them as not needed');

    // Without a card, from the session's own list.
    const byHub = newSession({ approval: 'auto' });
    await send(byHub, 'Build the checkout', flags);
    await until(() => expect(builds()).toHaveLength(2));
    expect(systemPrompts()[1]).toContain('approved automatically by Agent Hub before the build');
  });

  it('are the ones the person edited, and are withdrawn when edited after the approval', async () => {
    const mine = { ...CASE, title: 'Pay with a card', expected: 'The card is charged once' };
    const id = newSession();
    await heldForPerson(id);
    const [drafted] = list(id).cases;
    editAcceptanceCases({ broadcast }, target(id), { cases: [{ ...mine, id: drafted!.id }] });
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    const built = systemPrompts()[0]!;
    expect(built).toContain(DONE);
    expect(built).toContain(`Case 1: ${mine.title}\n`);
    expect(built).toContain(mine.expected);
    expect(built).not.toContain(`Case 1: ${CASE.title}\n`);
    expect(built).not.toContain(CASE.expected);

    editAcceptanceCases({ broadcast }, target(id), {
      cases: [{ ...mine, id: drafted!.id, expected: 'The card is charged twice' }],
    });
    const next = await turn(id, 'Go on');
    expect(next).toContain(REVISED);
    expect(next).not.toContain(DONE);
    expect(next).not.toContain('approved by a person before the build');
    for (const text of [mine.title, mine.expected, 'charged twice']) {
      expect(next).not.toContain(text);
    }
  });

  it('stay for later turns and fix turns, and are withdrawn while the list is revised', async () => {
    const id = newSession({ approval: 'auto' });
    await send(id);
    await until(() => expect(builds()).toHaveLength(1));
    const fix = await turn(id, 'Finalize Code Changes: phase=qa, 1 of 1 QA case failed', {
      _finalizeInternal: true,
    });
    expect(fix).toContain(DONE);
    expect(fix).toContain(CASE.steps);

    editAcceptanceCases({ broadcast }, target(id), { cases: [{ ...CASE, title: 'Other' }] });
    const revised = await turn(id, 'Go on');
    expect(revised).toContain(REVISED);
    expect(revised).not.toContain(DONE);
    expect(revised).not.toContain(CASE.steps);

    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    expect(await turn(id, 'Go on')).toContain('Case 1: Other');
    markAcceptanceCasesNotNeeded({ broadcast }, target(id), { decider: owner });
    expect(await turn(id, 'Go on')).not.toContain('## Acceptance cases');
  });

  it('are not mentioned without a list, or in a session that writes no code', async () => {
    project.acceptanceCases = 'off';
    const id = newSession();
    expect(await turn(id, 'Hi')).not.toContain('## Acceptance cases');
    editAcceptanceCases({ broadcast }, target(id), { cases: [CASE] });
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    getDb().prepare('UPDATE sessions SET ask_mode = 1 WHERE id = ?').run(id);
    expect(await turn(id, 'What does it do?')).not.toContain('## Acceptance cases');
  });
});

describe('Stop, cancel and restart', () => {
  it('Stop while drafting ends the draft and keeps the message for the next turn', async () => {
    answers = ['never'];
    const id = newSession();
    await send(id);
    await until(() => expect(list(id).state).toBe('drafting'));
    stop(id);
    expect(list(id).state).toBe('none');
    expect(queued(id)).toEqual([]);
    expect(peekHeldQueuedMessages(id).map((m) => m.content)).toEqual(['Build the checkout']);
    await new Promise((r) => setTimeout(r, 50));
    expect(builds()).toEqual([]);
    expect(drafts()).toBe(1);

    await send(id, 'Go');
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(draftPrompt()).toContain('Build the checkout\n\nGo');
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    expect(builds()[0]).toContain('Build the checkout');
  });

  it('Stop while waiting for the person clears the question and starts nothing', async () => {
    const id = newSession();
    await heldForPerson(id);
    stop(id);
    expect(needs(id)).toBeNull();
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await reviewSessionCaseHold(id);
    expect(builds()).toEqual([]);
  });

  it('drafts anew when the held message was cancelled and another one is sent', async () => {
    const id = newSession();
    await heldForPerson(id);
    getStmts().clearSessionQueue.run(id);
    onSessionQueueChanged(id);
    expect(needs(id)).toBeNull();
    await send(id, 'Build the reports');
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(drafts()).toBe(2);
  });

  it('drafts for the next message when the held one is cancelled in front of it', async () => {
    const id = newSession();
    await heldForPerson(id);
    await send(id, 'Export the reports');
    const [first] = getStmts().getQueuedMessages.all(id) as Array<{ id: string }>;
    getStmts().dequeueMessage.run(first!.id);
    getStmts().deleteQueuedUserMessage.run(first!.id, id);
    onSessionQueueChanged(id);
    // The cases of the cancelled request can no longer be approved.
    expect(() => approveAcceptanceCases({ broadcast }, target(id), { approver: owner })).toThrow();
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(drafts()).toBe(2);
    expect(draftPrompt()).toContain('Export the reports');
    expect(draftPrompt()).not.toContain('Build the checkout');
    expect(builds()).toEqual([]);
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    expect(builds()[0]).toContain('Export the reports');
  });

  /** As `handleEditQueueItem` in index.ts; `hook` false leaves the gate unaware of it. */
  function editFront(id: string, content: string, hook = true): void {
    const [front] = getStmts().getQueuedMessages.all(id) as Array<{ id: string }>;
    expect(editQueuedMessage({ stmts: getStmts(), broadcast }, id, front!.id, content)).toBeNull();
    if (hook) onSessionQueueChanged(id);
  }

  it('drafts again when the held message is edited', async () => {
    const id = newSession();
    await heldForPerson(id);
    editFront(id, 'Build the reports');
    expect(() => approveAcceptanceCases({ broadcast }, target(id), { approver: owner })).toThrow();
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(drafts()).toBe(2);
    expect(draftPrompt()).toContain('Build the reports');
    expect(draftPrompt()).not.toContain('Build the checkout');
    expect(builds()).toEqual([]);
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(builds()).toHaveLength(1));
    expect(builds()[0]).toContain('Build the reports');
  });

  it('drafts again when the message is edited while its cases are drafted', async () => {
    answers = ['never', 'cases'];
    const id = newSession({ approval: 'auto' });
    await send(id);
    await until(() => expect(drafts()).toBe(1));
    editFront(id, 'Build the reports');
    await until(() => expect(builds()).toHaveLength(1));
    expect(draftPrompt()).toContain('Build the reports');
    expect(list(id)).toMatchObject({ state: 'approved' });
  });

  it('does not build on an approval that was for the message before its edit', async () => {
    const id = newSession();
    await heldForPerson(id);
    editFront(id, 'Build the reports', false);
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    await until(() => expect(drafts()).toBe(2));
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(builds()).toEqual([]);
    stop(id);
  });

  it.each(['approved', 'given up on'])(
    'checks the message once more at the start, when its cases are %s and it is edited late',
    async (how) => {
      if (how === 'given up on') answers = ['fail', 'fail', 'fail', 'fail', 'cases'];
      const id = newSession({ approval: 'auto' });
      await send(id);
      expect(tryAcquireSessionWorktreeLock(id, 'workspace-setup')).toBe(true);
      await until(() => expect(sessionCaseGate(getStmts(), id)?.status).toBe('released'));
      const before = drafts();
      editFront(id, 'Build the reports');
      releaseSessionWorktreeLock(id, 'workspace-setup');
      await until(() => expect(builds()).toHaveLength(1));
      expect(drafts()).toBe(before + 1);
      expect(draftPrompt()).toContain('Build the reports');
      expect(approvedAcceptanceCases(id, PROJECT)).not.toBeNull();
    },
  );

  it('keeps the list when an edit leaves the request as it was, and the cases of a described card', async () => {
    const [plain, onCard] = [newSession(), newSession()];
    newCard(onCard);
    await heldForPerson(plain);
    editFront(plain, 'Build the checkout ');
    await heldForPerson(onCard);
    editFront(onCard, 'Build it now');
    await reviewSessionCaseHold(onCard);
    expect(drafts()).toBe(2);
    expect([needs(plain), needs(onCard)]).toEqual(['acceptance_cases', 'acceptance_cases']);
    stop(plain);
    stop(onCard);
  });

  it('ties a list the person wrote to the request it was written for', async () => {
    answers = ['fail', 'fail', 'cases'];
    const id = newSession();
    await heldForPerson(id);
    editAcceptanceCases({ broadcast }, target(id), { cases: [{ ...CASE, title: 'Mine' }] });
    await reviewSessionCaseHold(id);
    editFront(id, 'Build the reports');
    await until(() => expect(list(id).cases.map((c) => c.title)).toEqual(['Pay']));
    stop(id);
  });

  it('drops a draft in progress when its request is cancelled', async () => {
    answers = ['never', 'cases'];
    const id = newSession();
    await send(id);
    await until(() => expect(list(id).state).toBe('drafting'));
    await send(id, 'Export the reports');
    const [first] = getStmts().getQueuedMessages.all(id) as Array<{ id: string }>;
    getStmts().dequeueMessage.run(first!.id);
    onSessionQueueChanged(id);
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    expect(draftPrompt()).toContain('Export the reports');
    stop(id);
  });

  it('drafts for a message that is moved ahead of the held one', async () => {
    const id = newSession();
    await heldForPerson(id);
    await send(id, 'Fix the login first', { interrupt: true });
    await until(() => expect(draftPrompt()).toContain('Fix the login first'));
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    stop(id);
  });

  it("keeps the card's cases when the held message is cancelled in front of another", async () => {
    const id = newSession();
    newCard(id);
    await heldForPerson(id);
    await send(id, 'Go on');
    const [first] = getStmts().getQueuedMessages.all(id) as Array<{ id: string }>;
    getStmts().dequeueMessage.run(first!.id);
    onSessionQueueChanged(id);
    await reviewSessionCaseHold(id);
    expect(drafts()).toBe(1);
    expect(notes(id)).toHaveLength(1);
    expect(needs(id)).toBe('acceptance_cases');
    stop(id);
  });

  it('picks a waiting session up after a restart, with its message', async () => {
    const id = newSession();
    await heldForPerson(id);
    configureSessionCaseGate(null);
    __resetNeedsInputForTests();
    // What the new process sees before anything ran.
    expect(needs(id)).toBe('acceptance_cases');
    boot();
    const sweep = () =>
      drainIdleQueuedSessions({ stmts: getStmts(), activeProcesses: active, drainQueue });
    broadcasts = [];
    sweep();
    await reviewSessionCaseHold(id);
    // The owner was notified before the restart.
    expect(
      broadcasts.filter((b) => b.type === 'session_needs_input' && b.sessionId === id),
    ).toEqual([]);
    expect(builds()).toEqual([]);
    expect(notes(id)).toHaveLength(1);
    // Approved while no process listened: the sweep notices.
    configureSessionCaseGate(null);
    approveAcceptanceCases({}, target(id), { approver: owner });
    boot();
    sweep();
    await until(() => expect(builds()).toHaveLength(1));
    expect(builds()[0]).toContain('Build the checkout');
  });

  it('drafts again when the restart interrupted the drafting', async () => {
    const id = newSession();
    editAcceptanceCases({}, target(id), { cases: [CASE] });
    getDb().prepare("UPDATE qa_plans SET case_state = 'drafting' WHERE session_id = ?").run(id);
    getDb().prepare('DELETE FROM qa_cases WHERE plan_id = ?').run(list(id).planId);
    closeInterruptedAcceptanceCaseDrafts();
    expect(acceptanceCaseDraftFinished(target(id))).toBeNull();
    await heldForPerson(id);
    expect(drafts()).toBe(1);
    expect(list(id).state).toBe('draft');
  });

  it('keeps an archived session held', async () => {
    const id = newSession({ approval: 'auto' });
    answers = ['never'];
    await send(id);
    await until(() => expect(list(id).state).toBe('drafting'));
    getStmts().softDeleteSession.run(id);
    await reviewSessionCaseHold(id);
    expect(builds()).toEqual([]);
    expect(queued(id)).toEqual(['Build the checkout']);
  });
});

describe('waiting on a person', () => {
  it('reads as needs input for the sidebar, the card and the notification', async () => {
    const id = newSession({ name: 'Checkout' });
    const card = newCard(id);
    await heldForPerson(id);
    expect(computeSessionState(getStmts(), id)).toBe('needs_input');
    const waiting = () =>
      loadAcceptanceCaseSummaries(getStmts(), [card]).get(card)?.acceptance_case_waiting;
    expect(waiting()).toBe(true);
    await until(() =>
      expect(broadcasts).toContainEqual(
        expect.objectContaining({ type: 'session_state', sessionId: id, state: 'needs_input' }),
      ),
    );
    const event = broadcasts.find((b) => b.needsInput === 'acceptance_cases')!;
    expect(mapBroadcastToNotification({ ...event, ownerUserId: 'u1' })).toMatchObject({
      title: 'Acceptance cases need you',
      body: '"Checkout" is waiting for you to approve its acceptance cases',
      recipients: { kind: 'users', userIds: ['u1'] },
    });
    approveAcceptanceCases({ broadcast }, target(id), { approver: owner });
    expect(waiting()).toBe(false);
    await until(() => expect(builds()).toHaveLength(1));
  });

  it('is work that waits on a person for the epic manager', async () => {
    const id = newSession();
    const card = newCard(id);
    getDb()
      .prepare(`INSERT INTO kanban_epics (id, board_id, name) VALUES (?, '${PROJECT}-b', 'Shop')`)
      .run(`${PROJECT}-e`);
    getDb().prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(`${PROJECT}-e`, card);
    const managerId = newSession({ name: 'Manager' });
    getStmts().updateSessionMode.run('orchestrate', managerId);
    getDb()
      .prepare('UPDATE kanban_epics SET manager_session_id = ? WHERE id = ?')
      .run(managerId, `${PROJECT}-e`);
    const epic = getStmts().getKanbanEpic.get(`${PROJECT}-e`);
    const manager = new EpicManager({ db: getDb(), stmts: getStmts() } as never);
    const waits = () =>
      (manager as unknown as { waitsOnlyOnPeople(e: unknown): boolean }).waitsOnlyOnPeople(epic);
    expect(waits()).toBe(false);
    await heldForPerson(id);
    expect(waits()).toBe(true);
    stop(id);
    expect((getStmts().getKanbanCard.get(card) as KanbanCardRow).session_id).toBe(id);
    expect(waits()).toBe(false);
  });
});

describe('what a held turn keeps', () => {
  it('knows it was dispatched by the Hub, without storing secrets', async () => {
    const id = newSession();
    await send(id, 'Build it', {
      _fromAutonomousDispatch: true,
      extraEnv: { DEV_HUB_API_KEY: 'secret' },
    });
    const gate = sessionCaseGate(getStmts(), id)!;
    expect(gate.held_flags).not.toContain('secret');
    expect(heldCaseTurnFlags(id, gate.held_message_id!)).toMatchObject({
      _fromAutonomousDispatch: true,
    });
    expect(heldCaseTurnFlags(id, 'another message')).toEqual({});
    await until(() => expect(needs(id)).toBe('acceptance_cases'));
    stop(id);
  });
});

describe('the approval a new session starts with', () => {
  const approval = (id: string) =>
    (getStmts().getSession.get(id) as SessionRow).acceptance_case_approval;

  it("is the project's, and later changes of the project leave it", () => {
    setCaseApprovalDefaultLookup((agentId) => findAgent(agentId)?.project);
    const before = newSession();
    project.acceptanceCasesApproval = 'auto';
    const after = newSession();
    project.acceptanceCasesApproval = 'person';
    expect([approval(before), approval(after)]).toEqual(['person', 'auto']);
    expect(approval(newSession({ agent: 'unknown' }))).toBe('person');
  });
});
