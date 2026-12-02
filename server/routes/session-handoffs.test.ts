/**
 * POST /api/projects/:projectId/handoffs: a pushed local branch becomes a
 * cloud session that checks the branch out and starts Finalize. Live app and
 * real hosted bare repos; the Finalize kickoff itself is mocked.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { saveAuthRecord, generateJwtSecret, reloadAuthRecord } from '../auth-store.js';
import { signJwt } from '../jwt.js';
import { createUser } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { createApiKey } from '../api-keys-store.js';
import { addProjectMember } from '../project-members-store.js';
import config from '../config.js';
import type { MessageRow, SessionRow } from '../types.js';

const startFinalizeMock = vi.hoisted(() => vi.fn());
vi.mock('../finalize/trigger-run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../finalize/trigger-run.js')>()),
  startFinalizeRunBackground: startFinalizeMock,
}));

let request: supertest.Agent;
let gitHostRepoPath: typeof import('../git-host/repo-store.js').gitHostRepoPath;
let member: { id: string; jwt: string; apiKey: string };
let outsider: { id: string; apiKey: string };
let authPath = '';
let priorAuthJson: string | null = null;

beforeAll(async () => {
  request = await getRequest();
  authPath = path.join(config.dataDir, 'auth.json');
  priorAuthJson = existsSync(authPath) ? readFileSync(authPath, 'utf-8') : null;
  const jwtSecret = generateJwtSecret();
  saveAuthRecord({
    username: 'handoff-owner',
    passwordHash: 'scrypt$ignored',
    jwtSecret,
    role: 'Owner',
  });
  reloadAuthRecord();
  const orgId = getActiveOrgId();
  const m = createUser({ username: `handoff-member-${Date.now()}`, passwordHash: 'h' });
  createMembership(m.id, orgId, 'Admin');
  member = {
    id: m.id,
    jwt: signJwt(m.username, jwtSecret, {
      expiresInSec: 3600,
      claims: { role: 'Admin', uid: m.id },
    }),
    apiKey: createApiKey(m.id, 'desktop').token,
  };
  const o = createUser({ username: `handoff-outsider-${Date.now()}`, passwordHash: 'h' });
  createMembership(o.id, orgId, 'User');
  outsider = { id: o.id, apiKey: createApiKey(o.id, 'desktop').token };
  ({ gitHostRepoPath } = await import('../git-host/repo-store.js'));
});

afterAll(() => {
  if (priorAuthJson !== null) writeFileSync(authPath, priorAuthJson, { mode: 0o600 });
  else if (authPath && existsSync(authPath)) unlinkSync(authPath);
  reloadAuthRecord();
});

beforeEach(() => {
  startFinalizeMock.mockReset();
  startFinalizeMock.mockResolvedValue({ ok: true, runId: 'run-handoff-1', status: 'queued' });
});

function git(cwd: string, cmd: string): string {
  return execSync(`git ${cmd}`, { cwd, stdio: 'pipe' }).toString().trim();
}

const asMember = (r: supertest.Test) => r.set('Authorization', `Bearer ${member.apiKey}`);

async function hostedProjectWithBranch(): Promise<{
  id: string;
  branch: string;
  headSha: string;
  mainSha: string;
  work: string;
}> {
  const id = `handoff-${uuidv4().slice(0, 8)}`;
  const jwt = { Authorization: `Bearer ${member.jwt}` };
  // The project checkout doubles as the local clone that pushes the branch.
  const work = path.join(os.tmpdir(), `handoff-work-${uuidv4().slice(0, 8)}`);
  mkdirSync(work, { recursive: true });
  await request
    .post('/api/projects')
    .set(jwt)
    .send({ id, name: id, cwd: work, color: '#3B82F6' })
    .expect(201);
  await request
    .post(`/api/projects/${id}/git-host/enable`)
    .set(jwt)
    .send({ importFrom: 'empty' })
    .expect(202);
  await vi.waitFor(
    async () => {
      const res = await request.get(`/api/projects/${id}/git-host`).set(jwt).expect(200);
      expect(res.body.importState?.status).toBe('ready');
    },
    { timeout: 10_000 },
  );
  await request
    .post('/api/agents')
    .set(jwt)
    .send({ id: `${id}-dev`, projectId: id, name: 'Dev', engine: 'claude-code', role: 'dev' })
    .expect((r) => expect(r.status).toBeLessThan(300));
  const bare = gitHostRepoPath(id);
  execSync('git init --initial-branch=main', { cwd: work, stdio: 'pipe' });
  git(work, 'config user.email "t@example.com"');
  git(work, 'config user.name "T"');
  writeFileSync(path.join(work, 'a.txt'), 'a\n');
  git(work, 'add a.txt');
  git(work, 'commit -m base');
  git(work, `remote add origin "${bare}"`);
  git(work, 'push -u origin main');
  const mainSha = git(work, 'rev-parse HEAD');
  const branch = 'local/feature-b';
  git(work, `checkout -b ${branch}`);
  writeFileSync(path.join(work, 'b.txt'), 'b\n');
  git(work, 'add b.txt');
  git(work, 'commit -m "add b"');
  git(work, `push -u origin ${branch}`);
  return { id, branch, headSha: git(work, 'rev-parse HEAD'), mainSha, work };
}

async function getSession(id: string): Promise<SessionRow> {
  const { getDb } = await import('../db.js');
  return getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow;
}

async function getMessages(sessionId: string): Promise<MessageRow[]> {
  const { getDb } = await import('../db.js');
  return getDb()
    .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
    .all(sessionId) as MessageRow[];
}

describe('POST /api/projects/:projectId/handoffs', () => {
  it('creates a session on the pushed branch, imports the transcript and starts Finalize', async () => {
    const { id, branch, headSha } = await hostedProjectWithBranch();
    const { awaitHandoffSetup } = await import('../session-handoff.js');

    const res = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({
        branch,
        headSha,
        sourceHost: 'ryans-laptop',
        title: 'Add b',
        transcript: [
          { role: 'user', content: 'Please add b.txt', created_at: '2026-12-01T10:00:00Z' },
          { role: 'assistant', content: 'Added b.txt and committed.' },
        ],
      })
      .expect(201);
    expect(res.body).toMatchObject({
      created: true,
      status: 'provisioning',
      finalizeRunId: null,
      ignoredCardIds: [],
    });
    const { handoffId, sessionId } = res.body as { handoffId: string; sessionId: string };

    await awaitHandoffSetup(handoffId);

    const session = await getSession(sessionId);
    expect(session.owner_user_id).toBe(member.id);
    expect(session.name).toBe('Add b');
    expect(session.finalize_automation).toBe('merge');
    expect(session.worktree_checkout_branch).toBe(branch);
    expect(session.worktree_branch).toBe(branch);
    expect(git(session.worktree_path!, 'rev-parse HEAD')).toBe(headSha);

    expect(startFinalizeMock).toHaveBeenCalledTimes(1);
    expect(startFinalizeMock.mock.calls[0][1]).toMatchObject({
      triggerSource: 'ui_button',
      triggeredByUserId: member.id,
      allowPushedHead: true,
      session: expect.objectContaining({ id: sessionId }),
    });

    // A fresh checkout of a pushed branch has nothing "unpushed", so the
    // default gate refuses it; the pushed-head gate sees the real diff.
    const { sessionWorktreeIoFor } = await import('../session-worktree-io.js');
    const { getSessionCommittableChanges } = await import('../finalize/worktree-changes.js');
    const io = await sessionWorktreeIoFor(sessionId, session.worktree_path!);
    expect((await getSessionCommittableChanges(io)).ok).toBe(false);
    expect((await getSessionCommittableChanges(io, { requirePushableHead: true })).ok).toBe(true);

    const polled = await asMember(request.get(`/api/projects/${id}/handoffs/${handoffId}`)).expect(
      200,
    );
    // The desktop app polls the session with the same personal key.
    await asMember(request.get(`/api/sessions/${sessionId}`)).expect(200);
    await request
      .get(`/api/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${outsider.apiKey}`)
      .expect(404);
    expect(polled.body).toMatchObject({
      status: 'finalize_started',
      finalizeRunId: 'run-handoff-1',
    });

    const messages = await getMessages(sessionId);
    expect(messages.map((m) => m.content)).toEqual([
      'Please add b.txt',
      'Added b.txt and committed.',
      expect.stringContaining('Handed off from a local session on ryans-laptop'),
    ]);
    const { isHandoffImportedMessage, historyForBootstrap } =
      await import('../session-handoff-messages.js');
    expect(messages.map((m) => isHandoffImportedMessage(m))).toEqual([true, true, false]);
    expect(messages[0].created_at).toBe('2026-12-01 10:00:00');
    const replayed = historyForBootstrap(messages);
    expect(replayed).toHaveLength(1);
    expect(replayed[0].content).toContain('Please add b.txt');
  });

  it('returns the first handoff when the same push is handed off again', async () => {
    const { id, branch, headSha } = await hostedProjectWithBranch();
    const { awaitHandoffSetup } = await import('../session-handoff.js');
    const first = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({ branch, headSha })
      .expect(201);
    await awaitHandoffSetup(first.body.handoffId);
    const again = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({ branch, headSha, transcript: [{ role: 'user', content: 'dup' }] })
      .expect(200);
    expect(again.body).toMatchObject({
      created: false,
      handoffId: first.body.handoffId,
      sessionId: first.body.sessionId,
      finalizeRunId: 'run-handoff-1',
    });
    expect(startFinalizeMock).toHaveBeenCalledTimes(1);
  });

  it('resumes a handoff a restart left in provisioning when the push is retried', async () => {
    const { id, branch, headSha } = await hostedProjectWithBranch();
    const { awaitHandoffSetup } = await import('../session-handoff.js');
    const first = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({ branch, headSha })
      .expect(201);
    await awaitHandoffSetup(first.body.handoffId);
    // A restart mid-clone: the row says provisioning, nothing is running.
    const { getDb } = await import('../db.js');
    getDb()
      .prepare(
        "UPDATE session_handoffs SET status = 'provisioning', finalize_run_id = NULL WHERE id = ?",
      )
      .run(first.body.handoffId);
    startFinalizeMock.mockResolvedValue({ ok: true, runId: 'run-after-restart', status: 'queued' });

    const retried = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({ branch, headSha })
      .expect(200);
    expect(retried.body).toMatchObject({ created: false, sessionId: first.body.sessionId });
    await awaitHandoffSetup(first.body.handoffId);

    expect(startFinalizeMock).toHaveBeenCalledTimes(2);
    const polled = await asMember(
      request.get(`/api/projects/${id}/handoffs/${first.body.handoffId}`),
    ).expect(200);
    expect(polled.body).toMatchObject({
      status: 'finalize_started',
      finalizeRunId: 'run-after-restart',
    });
  });

  it('resumes stranded handoffs at boot without waiting for a retry', async () => {
    const { id, branch, headSha } = await hostedProjectWithBranch();
    const { awaitHandoffSetup } = await import('../session-handoff.js');
    const first = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({ branch, headSha })
      .expect(201);
    await awaitHandoffSetup(first.body.handoffId);
    const { getDb } = await import('../db.js');
    getDb()
      .prepare(
        "UPDATE session_handoffs SET status = 'provisioning', finalize_run_id = NULL WHERE id = ?",
      )
      .run(first.body.handoffId);
    startFinalizeMock.mockResolvedValue({ ok: true, runId: 'run-at-boot', status: 'queued' });

    const { routeDeps } = await import('../index.js');
    const { resumeStrandedHandoffs } = await import('./session-handoffs.js');
    expect(resumeStrandedHandoffs(routeDeps, startFinalizeMock)).toContain(first.body.handoffId);
    await awaitHandoffSetup(first.body.handoffId);

    const polled = await asMember(
      request.get(`/api/projects/${id}/handoffs/${first.body.handoffId}`),
    ).expect(200);
    expect(polled.body).toMatchObject({ status: 'finalize_started', finalizeRunId: 'run-at-boot' });
  });

  it('stores the requested automation level and links cards on this project only', async () => {
    const { id, branch, headSha } = await hostedProjectWithBranch();
    const other = await hostedProjectWithBranch();
    const board = await asMember(request.get(`/api/projects/${id}/board`)).expect(200);
    const todo = (board.body.columns as Array<{ id: string; name: string }>).find(
      (c) => c.name === 'To Do',
    )!;
    const card = await asMember(request.post(`/api/projects/${id}/board/cards`))
      .send({ title: 'Ship b', columnId: todo.id })
      .expect(200);
    const otherBoard = await asMember(request.get(`/api/projects/${other.id}/board`)).expect(200);
    const otherCard = await asMember(request.post(`/api/projects/${other.id}/board/cards`))
      .send({ title: 'Elsewhere', columnId: otherBoard.body.columns[0].id })
      .expect(200);

    const res = await asMember(request.post(`/api/projects/${id}/handoffs`))
      .send({
        branch,
        headSha,
        automation: 'review',
        cardIds: [card.body.id, otherCard.body.id, 'no-such-card'],
      })
      .expect(201);
    expect(res.body.ignoredCardIds).toEqual([otherCard.body.id, 'no-such-card']);
    const { awaitHandoffSetup } = await import('../session-handoff.js');
    await awaitHandoffSetup(res.body.handoffId);

    expect((await getSession(res.body.sessionId)).finalize_automation).toBe('review');
    const after = await asMember(request.get(`/api/projects/${id}/board`)).expect(200);
    const linked = (after.body.cards as Array<Record<string, unknown>>).find(
      (c) => c.id === card.body.id,
    )!;
    const inProgress = (after.body.columns as Array<{ id: string; name: string }>).find(
      (c) => c.name === 'In Progress',
    )!;
    expect(linked.session_id).toBe(res.body.sessionId);
    expect(linked.column_id).toBe(inProgress.id);
    // Finalize runs against the linked card rather than a new one.
    expect(startFinalizeMock.mock.calls[0][1].card.id).toBe(card.body.id);
    const untouched = await asMember(request.get(`/api/projects/${other.id}/board`)).expect(200);
    expect(
      (untouched.body.cards as Array<Record<string, unknown>>).find(
        (c) => c.id === otherCard.body.id,
      )!.session_id,
    ).toBeNull();
  });

  it('refuses the identity-less global key and callers outside the project', async () => {
    const { id, branch, headSha } = await hostedProjectWithBranch();
    const priorApiKey = config.apiKey;
    config.apiKey = 'handoff-break-glass';
    try {
      const res = await request
        .post(`/api/projects/${id}/handoffs`)
        .set('x-api-key', 'handoff-break-glass')
        .send({ branch, headSha })
        .expect(401);
      expect(res.body.error).toMatch(/Authentication required/);
    } finally {
      config.apiKey = priorApiKey;
    }

    // Restricting the project to the member hides it from everyone else. The
    // project gate masks it as 404 before the route's own 403 is reached.
    addProjectMember(id, member.id, member.id);
    const denied = await request
      .post(`/api/projects/${id}/handoffs`)
      .set('Authorization', `Bearer ${outsider.apiKey}`)
      .send({ branch, headSha });
    expect([403, 404]).toContain(denied.status);
    expect(startFinalizeMock).not.toHaveBeenCalled();
  });

  it('validates the branch against origin', async () => {
    const { id, branch, headSha, mainSha, work } = await hostedProjectWithBranch();
    const post = (body: Record<string, unknown>) =>
      asMember(request.post(`/api/projects/${id}/handoffs`)).send(body);

    expect((await post({ branch: 'never-pushed', headSha })).status).toBe(404);
    const stale = await post({ branch, headSha: mainSha });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('head_mismatch');
    const onDefault = await post({ branch: 'main', headSha: mainSha });
    expect(onDefault.status).toBe(422);
    expect(onDefault.body.error).toBe('default_branch');

    git(work, 'checkout main');
    git(work, 'checkout -b local/empty');
    git(work, 'push -u origin local/empty');
    const empty = await post({ branch: 'local/empty', headSha: mainSha });
    expect(empty.status).toBe(422);
    expect(empty.body.error).toBe('empty_branch');
    expect((await post({ branch, headSha: 'not-a-sha' })).status).toBe(400);
    expect(startFinalizeMock).not.toHaveBeenCalled();
  });
});
