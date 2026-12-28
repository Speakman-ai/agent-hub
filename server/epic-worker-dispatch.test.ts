/**
 * A forward card an epic manager posts starts that card's worker, through the
 * same dispatch path a press or Auto start uses. The card id comes from the
 * manager's own message, never from the request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from './db.js';
import { clearHubGatewayAgents, setHubGatewayAgentsForTest } from './hub-gateway.js';
import { getOrCreateBoard } from './routes/board.js';
import type { Project, SessionRow } from './types.js';
import { sessionForwardDispatchKey } from '../shared/utils/sessionForwardDispatchKey.js';
import { extractForwardBlocks } from '../shared/utils/extractForwardBlocks.js';

const mocks = vi.hoisted(() => ({ background: vi.fn() }));
vi.mock('./background-agent-session.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./background-agent-session.js')>();
  return { ...real, dispatchBackgroundAgentSession: mocks.background };
});

const { dispatchProjectSession } = await import('./routes/session-dispatch.js');
const { postedForwardRefusal } = await import('./session-forward-check.js');
const { setEpicCardReadiness, setEpicWorkerStarter, resolveEpicForwardTarget } =
  await import('./epic-worker-dispatch.js');

const OWNER = 'owner-1';
const project = {
  id: 'shop',
  name: 'Shop',
  agents: [{ id: 'dev-1', name: 'Dev', role: 'dev', engine: 'claude-code' }],
} as unknown as Project;

function forwardBlock(fields: Record<string, string>): string {
  return ['Starting the ready card.', '```agenthub:forward', JSON.stringify(fields), '```'].join(
    '\n',
  );
}

function seed(opts: { managed?: boolean; cardId?: 'own' | 'foreign' | 'none' } = {}) {
  const stmts = getStmts();
  const db = getDb();
  const projectId = project.id;
  const { board } = getOrCreateBoard(stmts, projectId);
  const todo = (stmts.getKanbanColumns.all(board.id) as Array<{ id: string; name: string }>).find(
    (c) => c.name === 'To Do',
  )!;
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, board.id, 'Checkout', null, '#123456', 0, null);
  const card = (epic: string | null) => {
    const id = uuidv4();
    stmts.createKanbanCard.run(
      id,
      todo.id,
      board.id,
      'Pay',
      null,
      'medium',
      null,
      null,
      null,
      null,
      null,
      null,
      0,
    );
    db.prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(epic, id);
    return id;
  };
  const ownCard = card(epicId);
  const foreignCard = card(null);
  const managerId = uuidv4();
  stmts.createSession.run(managerId, 'dev-1', 'Epic: Checkout', 'claude-code', 'm', 0, 0, 1);
  stmts.updateSessionMode.run('orchestrate', managerId);
  db.prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(OWNER, managerId);
  if (opts.managed !== false) stmts.setEpicManagerSession.run(managerId, epicId);
  const which = opts.cardId ?? 'own';
  const fields: Record<string, string> = {
    projectId: 'shop',
    agentId: 'dev-1',
    name: 'Pay',
    prompt: 'Build the payment form.',
    mode: 'merge',
  };
  if (which === 'own') fields.cardId = ownCard;
  if (which === 'foreign') fields.cardId = foreignCard;
  const messageId = uuidv4();
  const content = forwardBlock(fields);
  stmts.addMessage.run(
    messageId,
    managerId,
    'assistant',
    content,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  const forward = extractForwardBlocks(content).forwards[0];
  const key = sessionForwardDispatchKey({
    sessionId: managerId,
    messageId,
    forwardId: forward.forwardId,
    occurrence: 0,
  })!;
  const manager = stmts.getSession.get(managerId) as SessionRow;
  return { stmts, manager, key, ownCard, epicId, messageId, forward };
}

const starter = vi.fn();

beforeEach(() => {
  starter.mockReset();
  mocks.background.mockReset();
  setEpicWorkerStarter(starter);
  setEpicCardReadiness(null);
});

describe('epic manager forward → worker', () => {
  it('extracts cardId from a forward block', () => {
    const block = forwardBlock({ projectId: 'p', agentId: 'a', prompt: 'x', cardId: 'card-9' });
    expect(extractForwardBlocks(block).forwards[0].cardId).toBe('card-9');
    const bad = forwardBlock({ projectId: 'p', agentId: 'a', prompt: 'x', cardId: 'no spaces!' });
    expect(extractForwardBlocks(bad).forwards[0].cardId).toBeUndefined();
  });

  it('starts the card the manager named, parented to the manager, once per key', () => {
    const { stmts, manager, key, ownCard } = seed();
    starter.mockReturnValue({
      status: 'started',
      sessionId: 'worker-1',
      agentId: 'dev-1',
      name: 'Pay',
      mode: 'merge',
      turn: Promise.resolve(),
    });
    const body = { prompt: 'Build the payment form.', agentId: 'dev-1', idempotencyKey: key };
    const first = dispatchProjectSession(
      { stmts },
      { project, body, ownerUserId: OWNER, callingSession: manager },
    );

    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ sessionId: 'worker-1', mode: 'merge' });
    expect(starter).toHaveBeenCalledWith({
      projectId: 'shop',
      cardId: ownCard,
      agentId: 'dev-1',
      prompt: 'Build the payment form.',
      ownerUserId: OWNER,
      parentSessionId: manager.id,
      finalizeLevel: null,
    });
    expect(mocks.background).not.toHaveBeenCalled();

    // A press racing the countdown gets the same worker, not a second one.
    const again = dispatchProjectSession(
      { stmts },
      { project, body, ownerUserId: OWNER, callingSession: manager },
    );
    expect(again.status).toBe(200);
    expect(again.body.sessionId).toBe('worker-1');
    expect(starter).toHaveBeenCalledTimes(1);
  });

  it("ignores the chat's Default build so the worker takes the epic's level", () => {
    const { stmts, manager, key } = seed();
    starter.mockReturnValue({
      status: 'started',
      sessionId: 'worker-1',
      agentId: 'dev-1',
      name: 'Pay',
      mode: 'merge',
      turn: Promise.resolve(),
    });
    // What Auto start and an unchanged card send: the chat's Default build.
    const body = {
      prompt: 'Build the payment form.',
      agentId: 'dev-1',
      mode: 'manual' as const,
      idempotencyKey: key,
    };
    const res = dispatchProjectSession(
      { stmts },
      { project, body, ownerUserId: OWNER, callingSession: manager },
    );
    expect(res.body).toMatchObject({ mode: 'merge' });
    expect(starter.mock.calls[0][0].finalizeLevel).toBeNull();
  });

  it('passes a level picked on the card to the worker', () => {
    const { stmts, manager, key } = seed();
    starter.mockReturnValue({
      status: 'started',
      sessionId: 'worker-1',
      agentId: 'dev-1',
      name: 'Pay',
      mode: 'review',
      turn: Promise.resolve(),
    });
    const body = {
      prompt: 'Build the payment form.',
      agentId: 'dev-1',
      mode: 'review' as const,
      modeChosen: true,
      idempotencyKey: key,
    };
    dispatchProjectSession(
      { stmts },
      { project, body, ownerUserId: OWNER, callingSession: manager },
    );
    expect(starter.mock.calls[0][0].finalizeLevel).toBe('review');
  });

  it('a refused start answers 409 and frees the key for a later retry', () => {
    const { stmts, manager, key } = seed();
    starter.mockReturnValueOnce({ status: 'refused', code: 'cap', error: 'at cap' });
    const body = { prompt: 'Build the payment form.', agentId: 'dev-1', idempotencyKey: key };
    const refused = dispatchProjectSession(
      { stmts },
      { project, body, ownerUserId: OWNER, callingSession: manager },
    );
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('epic_card_cap');
    expect(stmts.getSessionDispatchKey.get(OWNER, key)).toBeUndefined();
  });

  it('refuses a manager forward whose cardId is not on its epic, without a generic dispatch', () => {
    const { stmts, manager, key } = seed({ cardId: 'foreign' });
    expect(resolveEpicForwardTarget(stmts, manager, key).kind).toBe('invalid');
    const result = dispatchProjectSession(
      { stmts },
      {
        project,
        body: { prompt: 'Build the payment form.', agentId: 'dev-1', idempotencyKey: key },
        ownerUserId: OWNER,
        callingSession: manager,
      },
    );
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('epic_forward_invalid');
    expect(mocks.background).not.toHaveBeenCalled();
    expect(starter).not.toHaveBeenCalled();
    expect(stmts.getSessionDispatchKey.get(OWNER, key)).toBeUndefined();
  });

  it('refuses a manager forward that names no card', () => {
    const { stmts, manager, key } = seed({ cardId: 'none' });
    const result = dispatchProjectSession(
      { stmts },
      {
        project,
        body: { prompt: 'Build the payment form.', agentId: 'dev-1', idempotencyKey: key },
        ownerUserId: OWNER,
        callingSession: manager,
      },
    );
    expect(result).toMatchObject({ status: 409, body: { code: 'epic_forward_invalid' } });
    expect(mocks.background).not.toHaveBeenCalled();
  });

  it.each(['own', 'foreign', 'none'] as const)(
    'the check on posting agrees with the press (%s card)',
    (cardId) => {
      const { stmts, manager, key, forward } = seed({ cardId });
      const posted = postedForwardRefusal(
        {
          stmts,
          getProjects: () => [project],
          canUseProject: () => true,
        },
        { forward, callingSession: manager, chatProject: project },
      );
      expect(starter).not.toHaveBeenCalled();
      expect(stmts.getSessionDispatchKey.get(OWNER, key)).toBeUndefined();

      starter.mockReturnValue({
        status: 'started',
        sessionId: 'worker-1',
        agentId: 'dev-1',
        name: 'Pay',
        mode: 'merge',
        turn: Promise.resolve(),
      });
      const pressed = dispatchProjectSession(
        { stmts },
        {
          project,
          body: { prompt: forward.prompt, agentId: 'dev-1', idempotencyKey: key },
          ownerUserId: OWNER,
          callingSession: manager,
        },
      );
      if (cardId === 'own') {
        expect(posted).toBeNull();
        expect(pressed.status).toBe(201);
      } else {
        expect(posted).toMatchObject({ status: pressed.status, ...pressed.body });
      }
    },
  );

  it('refuses a posted card whose worker is not ready to start', () => {
    const { stmts, manager, forward, ownCard } = seed();
    const ready = vi.fn(() => ({ code: 'paused', error: 'Epic "Checkout" is not running' }));
    setEpicCardReadiness(ready);
    const posted = postedForwardRefusal(
      {
        stmts,
        getProjects: () => [project],
        canUseProject: () => true,
      },
      { forward, callingSession: manager, chatProject: project },
    );
    expect(ready).toHaveBeenCalledWith(
      expect.objectContaining({ card: expect.objectContaining({ id: ownCard }) }),
    );
    expect(posted).toEqual({
      status: 409,
      error: 'Epic "Checkout" is not running',
      code: 'epic_card_paused',
    });
  });

  describe('a card in a desktop project linked to a Hub', () => {
    const link = { hubUrl: 'https://hub.test', projectId: 'hub-shop', gateway: true };
    const agent = (id: string, role: string) => ({ id, name: id, role, engine: 'claude-code' });
    const linked = {
      ...project,
      agents: [agent('shop-local', 'dev'), agent('shop-docs', 'docs')],
      remoteLink: link,
    } as unknown as Project;
    let prevMode: string | undefined;

    beforeEach(() => {
      prevMode = process.env.AGENT_HUB_MODE;
      process.env.AGENT_HUB_MODE = 'local';
      clearHubGatewayAgents();
    });
    afterEach(() => {
      if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
      else process.env.AGENT_HUB_MODE = prevMode;
      clearHubGatewayAgents();
    });

    function check(
      fields: { agentId: string; projectId?: string },
      opts: { runsForHub?: { sessionMode: string | null }; orchestrate?: boolean } = {},
    ) {
      const { stmts, manager, forward } = seed({ managed: false });
      return postedForwardRefusal(
        {
          stmts,
          getProjects: () => [linked],
          canUseProject: () => true,
          runsForHub: opts.runsForHub,
        },
        {
          forward: { ...forward, projectId: 'hub-shop', ...fields },
          callingSession: opts.orchestrate ? manager : { ...manager, session_mode: 'chat' },
          chatProject: linked,
        },
      );
    }
    const hubAgents = () =>
      setHubGatewayAgentsForTest(link, [
        agent('hub-dev', 'dev'),
        agent('hub-ops', 'custom'),
        agent('hub-docs', 'docs'),
      ]);

    it('refuses an agent that is in neither place', () => {
      hubAgents();
      expect(check({ agentId: 'nobody' })).toEqual({
        status: 400,
        error: 'Agent "nobody" is not on Shop',
        code: 'no_session_agent',
      });
    });

    it('refuses an agent that cannot host a session, on either side', () => {
      hubAgents();
      expect(check({ agentId: 'hub-docs' })?.error).toContain('cannot host');
      expect(check({ agentId: 'shop-docs' })?.error).toContain('cannot host');
    });

    it('refuses a project neither side has', () => {
      hubAgents();
      expect(check({ agentId: 'hub-dev', projectId: 'elsewhere' })).toMatchObject({
        code: 'project_not_found',
      });
    });

    it('accepts a card either place can start, by the id either side uses', () => {
      hubAgents();
      expect(check({ agentId: 'hub-dev' })).toBeNull();
      expect(check({ agentId: 'hub-ops' })).toBeNull();
      expect(check({ agentId: 'shop-local', projectId: 'shop' })).toBeNull();
    });

    it("applies Orchestrate's Dev rule to a card only this computer can start", () => {
      hubAgents();
      expect(check({ agentId: 'shop-docs' }, { orchestrate: true })?.error).toContain(
        'not marked as Dev',
      );
      expect(check({ agentId: 'shop-local' }, { orchestrate: true })).toBeNull();
    });

    it('judges a Hub session run on this computer by the Hub alone', () => {
      hubAgents();
      expect(check({ agentId: 'hub-dev' }, { runsForHub: { sessionMode: 'chat' } })).toBeNull();
      expect(
        check({ agentId: 'shop-docs' }, { runsForHub: { sessionMode: 'chat' } })?.error,
      ).toContain('is not on');
    });

    it("applies Orchestrate's Dev rule on the Hub, by the Hub's own Dev mark", () => {
      setHubGatewayAgentsForTest(link, [
        agent('hub-dev', 'dev'),
        { ...agent('hub-ops', 'custom'), isDev: false },
        { ...agent('hub-extra', 'custom'), isDev: true },
      ]);
      const orchestrate = { runsForHub: { sessionMode: 'orchestrate' } };
      expect(check({ agentId: 'hub-ops' }, orchestrate)).toEqual({
        status: 400,
        error: 'Agent "hub-ops" is not marked as Dev',
        code: 'no_session_agent',
      });
      expect(check({ agentId: 'hub-extra' }, orchestrate)).toBeNull();
      expect(check({ agentId: 'hub-dev' }, orchestrate)).toBeNull();
      // A Local Orchestrate chat has no parent on the Hub.
      expect(check({ agentId: 'hub-ops' }, { orchestrate: true })).toBeNull();
    });

    it('leaves a Hub agent to the press until the Hub has listed its agents', () => {
      expect(check({ agentId: 'hub-dev' })).toBeNull();
      expect(check({ agentId: 'shop-docs' })?.error).toContain('cannot host');
    });
  });

  it('finds the card when the pressed key numbers it differently from the server', () => {
    const { stmts, manager, messageId, forward, ownCard } = seed();
    // The client's key names the right message and card but another occurrence.
    const offKey = sessionForwardDispatchKey({
      sessionId: manager.id,
      messageId,
      forwardId: forward.forwardId,
      occurrence: 1,
    })!;
    const result = resolveEpicForwardTarget(stmts, manager, offKey);
    expect(result).toMatchObject({ kind: 'card', card: { id: ownCard } });
  });

  it("finds the card by the request's prompt when the key's forwardId is unknown", () => {
    const { stmts, manager, messageId, ownCard } = seed();
    const offKey = sessionForwardDispatchKey({
      sessionId: manager.id,
      messageId,
      forwardId: 'fwd-stale',
      occurrence: 0,
    })!;
    expect(resolveEpicForwardTarget(stmts, manager, offKey)).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('does not match any card'),
    });
    const matched = resolveEpicForwardTarget(stmts, manager, offKey, {
      agentId: 'dev-1',
      prompt: 'Build the payment form.',
    });
    expect(matched).toMatchObject({ kind: 'card', card: { id: ownCard } });
    // A different prompt is not this card.
    expect(
      resolveEpicForwardTarget(stmts, manager, offKey, { agentId: 'dev-1', prompt: 'Other.' }),
    ).toMatchObject({ kind: 'invalid' });
  });

  it('reads the card from its stored session_forward event when the text no longer holds it', () => {
    const { stmts, manager, ownCard } = seed();
    // The parser lifts the block out of the reply, so the stored text is prose only.
    const messageId = uuidv4();
    stmts.addMessage.run(
      messageId,
      manager.id,
      'assistant',
      'Starting E6.',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    const event = {
      type: 'session_forward',
      forwardId: 'fwd-abc',
      projectId: 'shop',
      agentId: 'dev-1',
      name: 'Pay',
      summary: 'Build it.',
      prompt: 'Build it.',
      mode: 'merge',
      cardId: ownCard,
    };
    stmts.addSessionEvent.run('message', messageId, 3, 'session_forward', JSON.stringify(event));
    const key = sessionForwardDispatchKey({
      sessionId: manager.id,
      messageId,
      forwardId: 'fwd-abc',
      occurrence: 0,
    });
    expect(resolveEpicForwardTarget(stmts, manager, key)).toMatchObject({
      kind: 'card',
      card: { id: ownCard },
    });
  });

  it('refuses a plain dispatch from an epic manager (no forward key)', () => {
    const { stmts, manager } = seed();
    const result = dispatchProjectSession(
      { stmts },
      {
        project,
        body: { prompt: 'Do something else.', agentId: 'dev-1' },
        ownerUserId: OWNER,
        callingSession: manager,
      },
    );
    expect(result).toMatchObject({ status: 409, body: { code: 'epic_forward_invalid' } });
    expect(mocks.background).not.toHaveBeenCalled();
  });

  it('is an ordinary Orchestrate forward when the chat manages no epic', () => {
    const { stmts, manager, key } = seed({ managed: false });
    expect(resolveEpicForwardTarget(stmts, manager, key).kind).toBe('none');
    mocks.background.mockReturnValue({
      sessionId: 'plain',
      agentId: 'dev-1',
      mode: 'merge',
      skippedSkills: [],
    });
    const result = dispatchProjectSession(
      { stmts },
      {
        project,
        body: { prompt: 'Build the payment form.', agentId: 'dev-1', idempotencyKey: key },
        ownerUserId: OWNER,
        callingSession: manager,
      },
    );
    expect(result.status).toBe(201);
    expect(starter).not.toHaveBeenCalled();
  });
});
