/**
 * Tests for POST /api/sessions/:sessionId/forward
 *
 * Validates the "Forward to agent" feature — routing conversation context
 * from one agent's session to a new session under a different agent.
 */

import './setup.js';
import express from 'express';
import supertest from 'supertest';
import { describe, it, expect, beforeAll } from 'vitest';
import { getRequest, createProject, createAgent, createSession } from './helpers.js';
import type TestAgent from 'supertest/lib/agent.js';
import type { Request, Response, NextFunction } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import type { RouteDeps } from '../types.js';

let request: TestAgent;

// Shared fixtures — two agents under the same project
let project: Record<string, unknown>;
let agentA: Record<string, unknown>;
let agentB: Record<string, unknown>;

beforeAll(async () => {
  request = await getRequest();
  project = await createProject({ id: 'fwd-proj', name: 'Forward Project', cwd: '/tmp' });
  agentA = await createAgent({
    projectId: project.id as string,
    id: 'agent-a',
    name: 'Agent Alpha',
  });
  agentB = await createAgent({
    projectId: project.id as string,
    id: 'agent-b',
    name: 'Agent Beta',
  });
});

/**
 * Seed a session with messages via direct DB access (supertest can't send
 * WebSocket chat messages, and POST endpoints don't exist for raw messages).
 */
async function createSessionWithMessages(
  agentId: string,
  messages: Array<{ role: string; content: string }>,
): Promise<{ session: Record<string, unknown>; messageIds: string[] }> {
  const session = await createSession({ agentId });

  const { stmts } = await import('../db.js');
  if (!stmts) throw new Error('stmts not initialized');
  const { v4: uuidv4 } = await import('uuid');

  const ids: string[] = [];
  for (const msg of messages) {
    const id = uuidv4();
    stmts.addMessage.run(
      id,
      session.id as string,
      msg.role,
      msg.content,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    ids.push(id);
  }

  return { session, messageIds: ids };
}

// ═══════════════════════════════════════════════════════════════════
// Forward to agent
// ═══════════════════════════════════════════════════════════════════

describe('POST /api/sessions/:sessionId/forward', () => {
  it('refuses to start a non-Dev worker from an Orchestrate chat', async () => {
    const docsAgent = await createAgent({
      projectId: project.id as string,
      id: 'agent-fwd-docs',
      name: 'Docs Agent',
      role: 'docs',
    });
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Seed the wiki' },
    ]);
    const { stmts } = await import('../db.js');
    stmts!.updateSessionMode.run('orchestrate', srcSession.id as string);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: docsAgent.id, autoStart: true })
      .expect(400);
    expect(res.body).toEqual({
      error: 'Agent "agent-fwd-docs" is not marked as Dev',
      code: 'no_session_agent',
    });

    const ok = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id })
      .expect(201);
    const worker = stmts!.getSession.get(ok.body.session.id) as {
      spawned_from_session_id: string | null;
    };
    expect(worker.spawned_from_session_id).toBe(srcSession.id);
  });

  it('forwards all messages to a new session on the target agent', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Hello from the user' },
      { role: 'assistant', content: 'Hi, I am Agent Alpha' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id })
      .expect(201);

    // Response shape
    expect(res.body).toHaveProperty('session');
    expect(res.body).toHaveProperty('forwardedMessageId');
    expect(res.body.session.agent_id).toBe(agentB.id);
    // No legacy "[Fwd] <agent>:" prefix; the name reflects the forked work
    // (here the source topic, since no forwarding prompt was given) with a
    // trailing "(fwd)" marker and is owned by the auto-title flow.
    expect(res.body.session.name).not.toContain('[Fwd]');
    expect(res.body.session.name).toMatch(/\(fwd\)$/);
    expect(res.body.session.name.toLowerCase()).toContain('test session');
    expect(res.body.session.title_source).toBe('auto');

    // The new session should contain the forwarded message
    const msgRes = await request.get(`/api/sessions/${res.body.session.id}/messages`).expect(200);

    expect(msgRes.body).toHaveLength(1);
    expect(msgRes.body[0].role).toBe('user');
    expect(msgRes.body[0].content).toContain('Forwarded from session with Agent Alpha');
    expect(msgRes.body[0].content).toContain('Hello from the user');
    expect(msgRes.body[0].content).toContain('Hi, I am Agent Alpha');
  });

  it('forwards only selected messages when messageIds is provided', async () => {
    const { session: srcSession, messageIds } = await createSessionWithMessages(
      agentA.id as string,
      [
        { role: 'user', content: 'First message' },
        { role: 'assistant', content: 'First reply' },
        { role: 'user', content: 'Second message' },
        { role: 'assistant', content: 'Second reply' },
      ],
    );

    // Forward only the second exchange
    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id, messageIds: [messageIds[2], messageIds[3]] })
      .expect(201);

    const msgRes = await request.get(`/api/sessions/${res.body.session.id}/messages`).expect(200);

    expect(msgRes.body[0].content).toContain('Second message');
    expect(msgRes.body[0].content).toContain('Second reply');
    expect(msgRes.body[0].content).not.toContain('First message');
  });

  it('prepends custom prompt when provided', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Some context' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({
        targetAgentId: agentB.id,
        prompt: 'Please review the following conversation and extract action items.',
      })
      .expect(201);

    const msgRes = await request.get(`/api/sessions/${res.body.session.id}/messages`).expect(200);

    // Prompt should appear before the forwarded context
    const content = msgRes.body[0].content as string;
    const promptIdx = content.indexOf('Please review the following');
    const forwardIdx = content.indexOf('Forwarded from session');
    expect(promptIdx).toBeLessThan(forwardIdx);
  });

  // autoStart

  it('does not pre-store message when autoStart is true', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Auto-start test' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id, autoStart: true })
      .expect(201);

    // forwardedMessageId should be null when autoStart is true
    // because handleChat stores the message itself
    expect(res.body.forwardedMessageId).toBeNull();

    // A new session should still be created
    expect(res.body.session).toBeDefined();
    expect(res.body.session.agent_id).toBe(agentB.id);
  });

  it('pre-stores message when autoStart is false', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'No auto-start test' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id, autoStart: false })
      .expect(201);

    // forwardedMessageId should be a valid UUID when not auto-starting
    expect(res.body.forwardedMessageId).toBeTruthy();

    // The message should be in the new session
    const msgRes = await request.get(`/api/sessions/${res.body.session.id}/messages`).expect(200);
    expect(msgRes.body).toHaveLength(1);
    expect(msgRes.body[0].id).toBe(res.body.forwardedMessageId);
  });

  // Model override

  it('applies a valid model override to the new session', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Pick a different model for the copy' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentA.id, model: 'claude-haiku-5-5' })
      .expect(201);

    // The forked session runs the requested model rather than the agent default.
    expect(res.body.session.model).toBe('claude-haiku-5-5');
  });

  it('returns 400 for a model that is not valid for the target engine', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Invalid model' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentA.id, model: 'gpt-6-sol' }) // codex model, not claude-code
      .expect(400);

    expect(res.body.error).toMatch(/not valid for engine/i);
  });

  it('forks onto an overridden engine + model (cross-engine forward)', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Fork this claude-code agent onto a Codex model' },
    ]);

    // agentA is claude-code, but the fork targets a Codex model via the engine
    // override. The gpt-6-sol model is now valid because the engine is codex-cli.
    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentA.id, engine: 'codex-cli', model: 'gpt-6-sol' })
      .expect(201);

    expect(res.body.session.engine).toBe('codex-cli');
    expect(res.body.session.model).toBe('gpt-6-sol');
  });

  it('returns 400 for an unknown engine override', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Invalid engine' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentA.id, engine: 'not-a-real-engine' })
      .expect(400);

    expect(res.body.error).toMatch(/not a valid engine/i);
  });

  it('rejects a model that does not belong to the overridden engine', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Mismatched engine/model' },
    ]);

    // codex-cli engine with a claude model → 400 against the resolved engine.
    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentA.id, engine: 'codex-cli', model: 'claude-opus-5' })
      .expect(400);

    expect(res.body.error).toMatch(/not valid for engine codex-cli/i);
  });

  // Validation

  it('returns 400 when targetAgentId is missing', async () => {
    const session = await createSession({ agentId: agentA.id as string });
    await request.post(`/api/sessions/${session.id}/forward`).send({}).expect(400);
  });

  it('returns 404 for non-existent source session', async () => {
    await request
      .post('/api/sessions/non-existent-session-id/forward')
      .send({ targetAgentId: agentB.id })
      .expect(404);
  });

  it('returns 404 for non-existent target agent', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'test' },
    ]);
    await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: 'no-such-agent' })
      .expect(404);
  });

  it('returns 400 when source session has no messages', async () => {
    const emptySession = await createSession({ agentId: agentA.id as string });
    await request
      .post(`/api/sessions/${emptySession.id}/forward`)
      .send({ targetAgentId: agentB.id })
      .expect(400);
  });

  it('returns 400 when none of the specified messageIds match', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'test' },
    ]);

    await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id, messageIds: ['bogus-id-1', 'bogus-id-2'] })
      .expect(400);
  });

  // Size / count guards

  it('returns 400 when forwarded content exceeds size limit', async () => {
    // Create a session with a single very large message (~600 KB > 500 KB limit)
    const largeContent = 'x'.repeat(600_000);
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: largeContent },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id })
      .expect(400);

    expect(res.body.error).toMatch(/too large/i);
  });

  it('returns 400 when prompt exceeds max length', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'test' },
    ]);

    await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentB.id, prompt: 'x'.repeat(50_001) })
      .expect(400);
  });

  // Edge cases

  it('can forward to the same agent (self-forward)', async () => {
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Self-forward test' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentA.id })
      .expect(201);

    // Should create a DIFFERENT session even though same agent
    expect(res.body.session.id).not.toBe(srcSession.id);
    expect(res.body.session.agent_id).toBe(agentA.id);
  });

  it('forwards to an agent in a different (shared) project', async () => {
    // Cross-project forwarding: the target agent lives in a separate project
    // from the source. The server has no same-project restriction; the only
    // gate is target-project visibility (covered separately below).
    const otherProject = await createProject({
      id: 'fwd-proj-other',
      name: 'Other Forward Project',
      cwd: '/tmp',
    });
    const agentC = await createAgent({
      projectId: otherProject.id as string,
      id: 'agent-c',
      name: 'Agent Gamma',
    });

    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Cross-project hello' },
      { role: 'assistant', content: 'Reply from Alpha' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({ targetAgentId: agentC.id })
      .expect(201);

    expect(res.body.session.agent_id).toBe(agentC.id);

    const msgRes = await request.get(`/api/sessions/${res.body.session.id}/messages`).expect(200);
    expect(msgRes.body).toHaveLength(1);
    expect(msgRes.body[0].content).toContain('Cross-project hello');
  });

  it('session name stays bounded regardless of source/agent name length', async () => {
    const longNameAgent = await createAgent({
      projectId: project.id as string,
      id: 'agent-long-name',
      name: 'A'.repeat(120),
    });
    const { session: srcSession } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'test' },
    ]);

    const res = await request
      .post(`/api/sessions/${srcSession.id}/forward`)
      .send({
        targetAgentId: longNameAgent.id,
        prompt: 'Please '.repeat(40) + 'refactor the parser',
      })
      .expect(201);

    // buildForwardedSessionTitle caps the whole name (base + marker) at 60.
    expect(res.body.session.name.length).toBeLessThanOrEqual(60);
    expect(res.body.session.name).toMatch(/\(fwd\)$/);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Cross-project visibility — the forward route is the real authorization
// boundary. The shared test app above runs under no-auth bypass (every
// project visible). To exercise the private-project block we mount the
// sessions router behind a middleware that stamps a *concrete* non-Owner
// user, so the visibility resolver does NOT collapse to localBypass.
// ═══════════════════════════════════════════════════════════════════

describe('POST /api/sessions/:sessionId/forward — cross-project visibility', () => {
  it('404s a private-project target the caller cannot view, but allows a shared one', async () => {
    const createSessionRoutes = (await import('../routes/sessions.js')).default;
    const { getStmts } = await import('../db.js');
    const { findAgent, findProject, getEnrichedAgent } = await import('../project-model.js');

    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const r = req as AuthenticatedRequest;
      r.authUserId = 'fwd-visibility-user';
      r.authUser = 'fwd-visibility-user';
      r.authRole = 'User';
      next();
    });
    app.use(
      createSessionRoutes({
        stmts: getStmts(),
        findAgent,
        findProject,
        getEnrichedAgent,
        handleChat: () => Promise.resolve(),
        broadcast: () => {},
        activeProcesses: new Map(),
        config: { engineValidModels: {}, engineDefaultModels: {} },
      } as unknown as RouteDeps),
    );
    const scopedRequest = supertest(app);

    // Private target project (null owner under bypass create) — a concrete
    // non-owner User cannot view it.
    const privProj = await createProject({
      id: 'fwd-priv-proj',
      name: 'Private Fwd',
      cwd: '/tmp',
      visibility: 'private',
    });
    const privAgent = await createAgent({
      projectId: privProj.id as string,
      id: 'agent-priv',
      name: 'Agent Private',
    });

    // Shared target project in a different project — viewable by everyone.
    const sharedProj = await createProject({
      id: 'fwd-shared-proj',
      name: 'Shared Fwd',
      cwd: '/tmp',
    });
    const sharedAgent = await createAgent({
      projectId: sharedProj.id as string,
      id: 'agent-shared-x',
      name: 'Agent Shared X',
    });

    // Empty source session: the only difference between the two targets is
    // project visibility. A viewable target passes the visibility gate and
    // proceeds to the "no messages to forward" 400; an unviewable one 404s
    // before that. The 400-vs-404 split is what proves the gate fired.
    const src = await createSession({ agentId: agentA.id as string });

    await scopedRequest
      .post(`/api/sessions/${src.id}/forward`)
      .send({ targetAgentId: privAgent.id })
      .expect(404);

    await scopedRequest
      .post(`/api/sessions/${src.id}/forward`)
      .send({ targetAgentId: sharedAgent.id })
      .expect(400);
  });
});

describe('POST /api/sessions/:sessionId/forward — to another user', () => {
  async function scopedApp(senderId: string, orgId: string, events: Record<string, unknown>[]) {
    const createSessionRoutes = (await import('../routes/sessions.js')).default;
    const { getStmts } = await import('../db.js');
    const { findAgent, findProject, getEnrichedAgent } = await import('../project-model.js');
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const r = req as AuthenticatedRequest;
      r.authUserId = senderId;
      r.authUser = senderId;
      r.authRole = 'User';
      r.authOrgId = orgId;
      next();
    });
    app.use(
      createSessionRoutes({
        stmts: getStmts(),
        findAgent,
        findProject,
        getEnrichedAgent,
        handleChat: () => Promise.resolve(),
        broadcast: (e: Record<string, unknown>) => events.push(e),
        activeProcesses: new Map(),
        config: { engineValidModels: {}, engineDefaultModels: {} },
      } as unknown as RouteDeps),
    );
    return supertest(app);
  }

  async function fixture() {
    const { createUser } = await import('../users-store.js');
    const { createMembership } = await import('../memberships-store.js');
    const { getActiveOrgId } = await import('../orgs.js');
    const { setSessionOwner } = await import('../session-ownership.js');
    const orgId = getActiveOrgId();
    const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const sender = createUser({ username: `sender-${stamp}`, passwordHash: 'scrypt$dead' });
    const recipient = createUser({ username: `recipient-${stamp}`, passwordHash: 'scrypt$dead' });
    const outsider = createUser({ username: `outsider-${stamp}`, passwordHash: 'scrypt$dead' });
    createMembership(sender.id, orgId, 'User');
    createMembership(recipient.id, orgId, 'User');
    const { session } = await createSessionWithMessages(agentA.id as string, [
      { role: 'user', content: 'Please take this over' },
      { role: 'assistant', content: 'Context so far' },
    ]);
    setSessionOwner(session.id as string, sender.id);
    const events: Record<string, unknown>[] = [];
    const req = await scopedApp(sender.id, orgId, events);
    return { sender, recipient, outsider, session, events, req };
  }

  it('creates the session owned by the recipient and tells them', async () => {
    const { sender, recipient, session, events, req } = await fixture();
    const res = await req
      .post(`/api/sessions/${session.id}/forward`)
      .send({ targetAgentId: agentB.id, targetUserId: recipient.id })
      .expect(201);

    expect(res.body.forwardedTo).toEqual({ userId: recipient.id, username: recipient.username });
    const { getSessionOwner } = await import('../session-ownership.js');
    expect(getSessionOwner(res.body.session.id)).toBe(recipient.id);
    // The source stays with the sender.
    expect(getSessionOwner(session.id as string)).toBe(sender.id);

    const msgs = await request.get(`/api/sessions/${res.body.session.id}/messages`).expect(200);
    const first = (Array.isArray(msgs.body) ? msgs.body : msgs.body.messages)[0];
    expect(first.content).toContain(`Forwarded by ${sender.username} from session with`);

    const evt = events.find((e) => e.type === 'session_forwarded');
    expect(evt).toMatchObject({
      forwardedToUserId: recipient.id,
      ownerUserId: recipient.id,
      forwardedByName: sender.username,
      projectId: project.id,
    });
  });

  it('404s a recipient outside the organization', async () => {
    const { outsider, session, req } = await fixture();
    const res = await req
      .post(`/api/sessions/${session.id}/forward`)
      .send({ targetAgentId: agentB.id, targetUserId: outsider.id })
      .expect(404);
    expect(res.body.code).toBe('recipient_not_found');
  });

  it('refuses autoStart for another user', async () => {
    const { recipient, session, req } = await fixture();
    const res = await req
      .post(`/api/sessions/${session.id}/forward`)
      .send({ targetAgentId: agentB.id, targetUserId: recipient.id, autoStart: true })
      .expect(400);
    expect(res.body.code).toBe('recipient_auto_start');
  });

  it('naming yourself as recipient is a normal forward', async () => {
    const { sender, session, events, req } = await fixture();
    const res = await req
      .post(`/api/sessions/${session.id}/forward`)
      .send({ targetAgentId: agentB.id, targetUserId: sender.id })
      .expect(201);
    expect(res.body.forwardedTo).toBeUndefined();
    const evt = events.find((e) => e.type === 'session_forwarded');
    expect(evt?.forwardedToUserId).toBeUndefined();
  });
});
