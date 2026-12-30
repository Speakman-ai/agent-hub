/** Drafting acceptance cases before the build, with the agent's turns played by the test. */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  beginAcceptanceCaseDraft,
  editAcceptanceCases,
  getAcceptanceCases,
  type AcceptanceCaseTarget,
} from './card-acceptance-cases.js';
import {
  acceptanceCaseDraftFinished,
  closeInterruptedAcceptanceCaseDrafts,
  startAcceptanceCaseDraft,
  type AcceptanceCaseDraftingDeps,
} from './card-case-drafting.js';
import { getDb, getStmts, initDb } from './db.js';
import {
  notifyFinalizeSessionSpawnFailed,
  notifyFinalizeSessionTurnEnd,
} from './finalize/turn-end.js';
import { __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';
import type { Agent, ChatMessage, Project, SessionRow } from './types.js';

vi.mock('./effective-model.js', () => ({
  resolveAgentSpawnEngineAndModel: () => ({ engine: 'claude-code', model: 'sonnet' }),
}));

const PROJECT = 'proj';
const PAY = {
  title: 'Pay',
  steps: '1. Open /checkout\n2. Press Pay',
  expected: 'A receipt shows',
  covers: 'Users can pay',
};
const KEPT = { title: 'Kept', steps: 'Open /', expected: 'Shown' };
const timing = { pollMs: 2, idleMs: 20, timeoutMs: 3_000 };

let orgA: string;
let orgB: string;
let project: Project;
/** What the agent does with each message it is sent. */
let agentTurn: (sessionId: string, content: string) => void;

const say = (sessionId: string, role: 'user' | 'assistant', content: string) =>
  getStmts().addMessage.run(
    ...[randomUUID(), sessionId, role, content, null, null],
    ...[null, null, null, null, null],
  );
const answer = (body: unknown) =>
  `Done.\n<agenthub:qa-cases>${JSON.stringify(body)}</agenthub:qa-cases>`;
function reply(sessionId: string, content: string): void {
  setTimeout(() => {
    say(sessionId, 'assistant', content);
    notifyFinalizeSessionTurnEnd(sessionId);
  }, 0);
}

const handleChat = vi.fn(async (_ws: unknown, msg: ChatMessage) => {
  const accepted = msg._acceptTurn?.({ busy: false }) ?? true;
  if (accepted) say(msg.sessionId!, 'user', msg.content as string);
  msg._onUserMessagePersisted?.(accepted);
  if (accepted) agentTurn(msg.sessionId!, msg.content as string);
});
const handleCancel = vi.fn();
const broadcast = vi.fn();
const deps = {
  broadcast,
  config: {},
  handleChat,
  handleCancel,
  findProject: (id: string) => (id === PROJECT ? project : undefined),
} as unknown as AcceptanceCaseDraftingDeps;

const seed = () => handleChat.mock.calls[0]![1].content as string;
const start = (target: AcceptanceCaseTarget, options = {}) =>
  startAcceptanceCaseDraft(deps, target, { userId: 'owner', timing, ...options });
const draftSessions = () =>
  getDb().prepare(`SELECT * FROM sessions WHERE agent_id = 'proj-qa'`).all() as SessionRow[];

function newSession(request?: string): string {
  const id = randomUUID();
  getStmts().createSession.run(id, 'proj-dev', 'Work', 'claude-code', 'sonnet', 0, 0, 1);
  if (request) say(id, 'user', request);
  return id;
}
function newCard(over: { description?: string; epicId?: string; sessionId?: string } = {}) {
  const id = randomUUID();
  getStmts().createKanbanCard.run(
    ...[id, 'todo', 'b', 'Checkout', over.description ?? 'Users can pay', 'medium', null, null],
    ...[over.sessionId ?? null, null, null, null, 0],
  );
  if (over.epicId) {
    getDb().prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(over.epicId, id);
  }
  return { projectId: PROJECT, cardId: id };
}
function approvedCard() {
  const target = newCard();
  editAcceptanceCases({}, target, { cases: [KEPT] });
  approveAcceptanceCases({}, target, { approver: { by: 'user', userId: 'u1' } });
  return target;
}

beforeAll(() => {
  orgA = mkdtempSync(path.join(tmpdir(), 'ah-case-draft-a-'));
  orgB = mkdtempSync(path.join(tmpdir(), 'ah-case-draft-b-'));
  __setSecretCryptoKeyFilePathForTests(path.join(orgA, 'key'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-case-draft-repo-'));
  mkdirSync(path.join(cwd, '.agent-hub'));
  writeFileSync(
    path.join(cwd, '.agent-hub/features.yaml'),
    `version: 1
features:
  - { id: checkout, name: Checkout, route: /checkout, steps: [Open the cart], proof: [A receipt] }
  - { id: reports, name: Reports, route: /reports, steps: [Open Reports], proof: [A table] }
`,
  );
  project = {
    id: PROJECT,
    name: 'Proj',
    cwd,
    agents: [
      { id: 'proj-dev', name: 'Dev', role: 'dev' } as Agent,
      { id: 'proj-qa', name: 'QA', role: 'qa' } as Agent,
    ],
  } as Project;
  initDb(orgA);
  getDb().exec(`
    INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', '${PROJECT}', 'B');
    INSERT INTO kanban_columns (id, board_id, name, position) VALUES ('todo', 'b', 'To Do', 0);
    INSERT INTO kanban_epics (id, board_id, name) VALUES ('e', 'b', 'Shop');
    INSERT INTO kanban_epic_spec_items (id, epic_id, board_id, tag, title, decision, status, position)
      VALUES ('s1', 'e', 'b', 'PAY', 'How to pay?', 'By card only.', 'chosen', 0),
             ('s2', 'e', 'b', 'LATER', 'Vouchers?', 'Undecided idea.', 'open', 1);
  `);
});

beforeEach(() => {
  initDb(orgA);
  getDb().exec('DELETE FROM qa_plans; DELETE FROM kanban_cards; DELETE FROM sessions');
  vi.clearAllMocks();
  delete project.finalizeQa;
  agentTurn = (id) => reply(id, answer({ cases: [PAY] }));
});
afterEach(() => initDb(orgA));

describe('a draft', () => {
  it('is written from the card, the epic decisions and the feature map', async () => {
    agentTurn = (id) =>
      reply(id, answer({ cases: [{ ...PAY, steps: 'Press Pay', featureId: 'checkout' }, PAY] }));
    const target = newCard({ epicId: 'e' });
    const { list, finished } = start(target);
    expect(list).toMatchObject({ state: 'drafting', cardId: target.cardId });
    expect(acceptanceCaseDraftFinished(target)).toBe(finished);

    expect(await finished).toMatchObject({ kind: 'cases', list: { state: 'draft' } });
    expect(acceptanceCaseDraftFinished(target)).toBeNull();
    const [session] = draftSessions();
    expect(getAcceptanceCases(target)).toMatchObject({
      state: 'draft',
      sessionId: session!.id,
      decision: null,
      draftError: null,
      cases: [
        { featureId: 'checkout', covers: 'Users can pay' },
        { ...PAY, featureId: null },
      ],
    });
    expect(session).toMatchObject({ hidden: 1, session_mode: 'qa', owner_user_id: 'owner' });
    expect(session!.deleted_at).not.toBeNull();

    expect(seed()).toContain('Checkout\n\nUsers can pay');
    expect(seed()).toContain('By card only.');
    expect(seed()).not.toContain('Undecided idea.');
    expect(seed()).toContain('reports: Reports (/reports)');
    expect(seed()).toContain('### Checkout (`checkout`)');
    expect(broadcast).toHaveBeenCalledWith({ type: 'kanban_update', projectId: PROJECT });
  });

  it('is written from the first request of a session without a card', async () => {
    const session = newSession('Add a dark mode');
    say(session, 'user', 'And hurry');
    const target = acceptanceCaseTargetForSession(session, PROJECT);
    expect(await start(target).finished).toMatchObject({ kind: 'cases' });
    expect(seed()).toContain('Add a dark mode');
    expect(seed()).not.toContain('And hurry');
    expect(getAcceptanceCases(target)).toMatchObject({ state: 'draft', sessionId: session });
    expect(broadcast).toHaveBeenCalledWith({
      type: 'session-updated',
      session: expect.objectContaining({ id: session, acceptance_case_state: 'draft' }),
    });
  });

  it('can say that there is nothing to test', async () => {
    agentTurn = (id) => reply(id, answer({ nothingToTest: 'Only a rename' }));
    const target = newCard();
    expect(await start(target).finished).toMatchObject({
      kind: 'nothing_to_test',
      reason: 'Only a rename',
    });
    expect(getAcceptanceCases(target)).toMatchObject({
      state: 'draft',
      cases: [],
      noCasesReason: 'Only a rename',
    });
  });

  it('has at most the number of cases the project allows', async () => {
    project.finalizeQa = { maxCases: 2 };
    agentTurn = (id) => reply(id, answer({ cases: [PAY, PAY, PAY] }));
    const target = newCard();
    await start(target).finished;
    expect(getAcceptanceCases(target).cases).toHaveLength(2);
    expect(seed()).toContain('at most **2** case(s)');
  });

  it('is asked for once more when a case does not say how a user gets there', async () => {
    agentTurn = (id, content) =>
      reply(
        id,
        answer({
          cases: [
            content.startsWith('Your answer')
              ? PAY
              : { ...PAY, steps: 'Press Pay and/or wait', featureId: 'made-up' },
          ],
        }),
      );
    expect(await start(newCard()).finished).toMatchObject({ kind: 'cases' });
    expect(handleChat).toHaveBeenCalledTimes(2);
    expect(handleChat.mock.calls[1]![1].content).toContain('"made-up", which is not in the');
  });
});

describe('a draft that fails', () => {
  it.each([
    ['an empty answer', (id: string) => reply(id, answer({ cases: [] })), /usable cases/],
    ['no answer', (id: string) => reply(id, 'All done!'), /usable cases/],
    [
      'a failed turn',
      (id: string) => void setTimeout(() => notifyFinalizeSessionSpawnFailed(id)),
      /stopped with an error/,
    ],
    ['a turn without end', () => {}, /in time/],
  ])('leaves no list and says why: %s', async (_name, turn, error) => {
    agentTurn = turn;
    const target = newCard();
    const outcome = await start(target, { timing: { ...timing, timeoutMs: 300 } }).finished;
    expect(outcome).toMatchObject({ kind: 'failed', error: expect.stringMatching(error) });
    expect(getAcceptanceCases(target)).toMatchObject({
      state: 'none',
      planId: null,
      draftError: expect.stringMatching(error),
    });
    const [session] = draftSessions();
    expect(session!.deleted_at).not.toBeNull();
    expect(handleCancel).toHaveBeenCalledWith(session!.id);

    agentTurn = (id) => reply(id, answer({ cases: [PAY] }));
    await start(target).finished;
    expect(getAcceptanceCases(target)).toMatchObject({ state: 'draft', draftError: null });
  });

  it('does so without a QA agent, and without a request', async () => {
    const noRequest = acceptanceCaseTargetForSession(newSession(), PROJECT);
    expect(await start(noRequest).finished).toMatchObject({
      error: expect.stringContaining('no request'),
    });
    const { agents } = project;
    project.agents = [];
    const target = newCard();
    await start(target).finished;
    project.agents = agents;
    expect(getAcceptanceCases(target).draftError).toContain('no QA agent');
    expect(handleChat).not.toHaveBeenCalled();
  });
});

describe('a list that is there already', () => {
  it('is drafted once at a time', async () => {
    const target = newCard();
    const { finished } = start(target);
    expect(() => start(target)).toThrow(expect.objectContaining({ code: 'already_drafting' }));
    await finished;
    expect(handleChat).toHaveBeenCalledTimes(1);
  });

  it('is replaced when it is approved only after confirmation, and only by a draft', async () => {
    const target = approvedCard();
    expect(() => start(target)).toThrow(
      expect.objectContaining({ code: 'approved_needs_confirmation' }),
    );
    agentTurn = (id) => reply(id, answer({ cases: [] }));
    const { list, finished } = start(target, { replaceApproved: true });
    expect(list).toMatchObject({ state: 'drafting', cases: [KEPT], decision: { by: 'user' } });
    expect(await finished).toMatchObject({ kind: 'failed' });
    expect(getAcceptanceCases(target)).toMatchObject({
      state: 'approved',
      cases: [KEPT],
      decision: { by: 'user', userId: 'u1' },
      draftError: expect.any(String),
    });
    agentTurn = (id) => reply(id, answer({ cases: [PAY] }));
    await start(target, { replaceApproved: true }).finished;
    expect(getAcceptanceCases(target)).toMatchObject({
      state: 'draft',
      cases: [PAY],
      decision: null,
      draftError: null,
    });
  });

  it('keeps what a person wrote meanwhile, and the agent is stopped', async () => {
    agentTurn = () => {};
    const target = newCard();
    const { finished } = start(target);
    await vi.waitFor(() => expect(handleChat).toHaveBeenCalled());
    editAcceptanceCases({}, target, { cases: [KEPT] });
    expect(await finished).toEqual({ kind: 'superseded' });
    expect(getAcceptanceCases(target)).toMatchObject({ state: 'draft', cases: [KEPT] });
    expect(handleCancel).toHaveBeenCalledWith(draftSessions()[0]!.id);
  });

  it('ends quietly when its card is deleted', async () => {
    agentTurn = () => {};
    const target = newCard();
    const { finished } = start(target);
    await vi.waitFor(() => expect(handleChat).toHaveBeenCalled());
    getDb().prepare('DELETE FROM kanban_cards WHERE id = ?').run(target.cardId);
    expect(await finished).toEqual({ kind: 'superseded' });
  });

  it('is written to the organization it was started in', async () => {
    agentTurn = () => {};
    const target = newCard();
    const { finished } = start(target);
    await vi.waitFor(() => expect(handleChat).toHaveBeenCalled());
    const [session] = draftSessions();
    say(session!.id, 'assistant', answer({ cases: [PAY] }));
    notifyFinalizeSessionTurnEnd(session!.id);
    initDb(orgB);
    expect(await finished).toMatchObject({ kind: 'cases' });
    initDb(orgA);
    expect(getAcceptanceCases(target)).toMatchObject({ state: 'draft', cases: [PAY] });
  });
});

describe('after a restart', () => {
  /** What a Hub that stopped while drafting leaves behind. */
  function interrupted(target: AcceptanceCaseTarget): string {
    const sessionId = randomUUID();
    getStmts().createSession.run(sessionId, 'proj-qa', 'Q', 'claude-code', 'sonnet', 0, 0, 1);
    beginAcceptanceCaseDraft({}, target, { sessionId, replaceApproved: true });
    return sessionId;
  }

  it('puts lists back as they were, and leaves a running drafting alone', async () => {
    const [none, approved, running] = [newCard(), approvedCard(), newCard()];
    const own = acceptanceCaseTargetForSession(newSession('Dark mode'), PROJECT);
    const session = interrupted(none);
    interrupted(approved);
    interrupted(own);
    const { finished } = start(running);

    closeInterruptedAcceptanceCaseDrafts(broadcast);
    const draftError = expect.stringContaining('restarted');
    expect(getAcceptanceCases(none)).toMatchObject({ state: 'none', draftError });
    expect(getAcceptanceCases(own)).toMatchObject({ state: 'none', draftError });
    expect(getAcceptanceCases(approved)).toMatchObject({
      state: 'approved',
      decision: { by: 'user' },
      draftError,
    });
    expect((getStmts().getSession.get(session) as SessionRow).deleted_at).not.toBeNull();
    expect(await finished).toMatchObject({ kind: 'cases' });
  });

  it('can draft again without waiting for the recovery', async () => {
    const target = newCard();
    interrupted(target);
    expect(acceptanceCaseDraftFinished(target)).toBeNull();
    expect(await start(target).finished).toMatchObject({ kind: 'cases' });
  });
});
