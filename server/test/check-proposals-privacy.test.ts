/** What a proposed check shows of a session to someone who may not read that session. */
import './setup.js';
import { randomUUID } from 'crypto';
import path from 'path';
import { rmSync } from 'fs';
import type supertest from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const model = vi.hoisted(() => ({ reply: '', prompts: [] as string[] }));
vi.mock('../one-shot-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../one-shot-spawn.js')>()),
  runOneShotPrompt: async ({ prompt }: { prompt: string }) => {
    model.prompts.push(prompt);
    return model.reply;
  },
}));
vi.mock('../per-user-cli-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../per-user-cli-spawn.js')>()),
  resolveSessionCliSpawnEnv: () => ({}),
}));
vi.mock('../engine-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-resolver.js')>()),
  resolveOneShotEngine: async () => ({ engine: 'claude-code', model: 'm', fallbackUsed: false }),
}));

import { generateJwtSecret, reloadAuthRecord, saveAuthRecord } from '../auth-store.js';
import { noteChatRule } from '../chat-rules.js';
import {
  approveCheckProposal,
  createCheckProposal,
  listCheckProposals,
  MAX_PROPOSAL_EVIDENCE,
} from '../check-proposals.js';
import config from '../config.js';
import { listCorrectionChecks } from '../correction-checks.js';
import { getStmts } from '../db.js';
import { runLearningTriggers } from '../learning-triggers.js';
import { recordReviewRound } from '../finalize/review-history.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { setSessionOwner } from '../session-ownership.js';
import type { Project, RouteDeps } from '../types.js';
import { createUser } from '../users-store.js';
import type { CheckProposal } from '../../shared/utils/checkProposals.js';
import { createAgent, createProject, getRequest } from './helpers.js';

const authPath = path.join(config.dataDir, 'auth.json');
const SAID = 'Never show the salary of Ana.';
const FOUND = 'The salary of Ana is in the page.';

let request: supertest.Agent;
let deps: RouteDeps;
let secret: string;

beforeAll(async () => {
  request = await getRequest();
  deps = (await import('../index.js')).routeDeps;
}, 60_000);
afterAll(() => {
  rmSync(authPath, { force: true });
  reloadAuthRecord();
});

function member(role: 'User' | 'Admin') {
  const username = `${role}-${randomUUID()}@example.com`;
  const { id } = createUser({ username, passwordHash: 'h', createdAt: '2026-01-01T00:00:00Z' });
  createMembership(id, getActiveOrgId(), role);
  return { id, username, role };
}

it('lets nobody publish what they may not read themselves', async () => {
  const project = { id: (await createProject()).id as string } as Project;
  const row = createCheckProposal(deps, project, {
    ...{ trigger: 'chat_correction', rootCause: 'x', now: 1 },
    draft: { checkKind: 'test', title: 'T', mistake: 'M', check: 'C' },
    evidence: [{ ref: 'r', at: 1, text: SAID, cardId: null, runId: null, sessionId: 's' }],
  })!;
  const decision = { project, id: row.id, userId: null, mayRead: () => false };
  expect(() => approveCheckProposal(deps, decision)).toThrow(/sessions you may not read/);
});

it('shows the model only what decides who may read its answer, past the evidence limit too', async () => {
  const projectId = (await createProject()).id as string;
  const agentId = (await createAgent({ projectId, role: 'dev' })).id as string;
  const project = findProject(projectId)!;
  project.reflector = { enabled: true };
  const session = (owner: string) => {
    const id = randomUUID();
    getStmts().createSession.run(id, agentId, 'S', 'claude-code', 'm', 0, 0, 1);
    setSessionOwner(id, owner);
    return id;
  };
  const oldest = session(member('User').id);
  const newer = session(member('User').id);
  const start = Date.now() - 60_000;
  const say = (sessionId: string, content: string, at: number) =>
    noteChatRule(project, { id: randomUUID(), sessionId, content }, at);
  // The same rule, but only the oldest message names someone.
  say(oldest, 'Never print the staff salary list, Zelda.', start);
  for (let i = 1; i <= MAX_PROPOSAL_EVIDENCE; i++) {
    say(newer, 'Never print the staff salary list.', start + i);
  }
  model.prompts = [];
  model.reply = JSON.stringify({
    proposal: {
      ...{ checkKind: 'test', title: 'No salary list', mistake: 'It is printed again.' },
      check: 'A test that looks for it.',
    },
  });
  await runLearningTriggers({ ...deps, mayRun: () => true }, projectId);
  expect(model.prompts).toHaveLength(1);
  expect(model.prompts[0]).toContain('Never print the staff salary list.');
  expect(model.prompts[0]).not.toContain('Zelda');
  const readBy = (sessionId: string) =>
    listCheckProposals(getStmts(), projectId, (id) => id === sessionId)[0]!;
  expect(readBy(newer).evidence).toHaveLength(MAX_PROPOSAL_EVIDENCE);
  expect(readBy(newer).draft).not.toBeNull();
  expect(readBy(oldest).draft).toBeNull();
});

it('keeps the words of a session from a member who may not open it, also on the card', async () => {
  const projectId = (await createProject({ visibility: 'shared' })).id as string;
  const agentId = (await createAgent({ projectId, role: 'dev' })).id as string;
  const project = findProject(projectId)!;
  project.reflector = { enabled: true };
  const [owner, other, admin] = [member('User'), member('User'), member('Admin')];
  const sessions = [0, 1, 2].map(() => {
    const id = randomUUID();
    getStmts().createSession.run(id, agentId, 'S', 'claude-code', 'm', 0, 0, 1);
    setSessionOwner(id, owner.id);
    return id;
  });
  const say = () =>
    noteChatRule(project, { id: randomUUID(), sessionId: sessions[0]!, content: SAID });
  say();
  say();
  for (const [i, sessionId] of sessions.entries()) {
    recordReviewRound(getStmts(), {
      ...{ runId: randomUUID(), projectId, cardId: `card-${i}`, sessionId, loopRound: 1 },
      verdict: 'changes_requested',
      findings: [
        { file_path: 'src/a/b.ts', line_start: 1, line_end: 1, body: FOUND, category: 'security' },
      ],
    });
  }
  // A model that repeats a short private sentence, which no filter would notice.
  model.reply = JSON.stringify({
    proposal: {
      ...{ checkKind: 'test', title: SAID, mistake: `A person says: ${SAID}` },
      check: `A test for this rule: ${SAID}`,
    },
  });
  const pass = () => runLearningTriggers({ ...deps, mayRun: () => true }, projectId);
  await pass();
  say();
  await pass();

  secret = generateJwtSecret();
  saveAuthRecord({
    ...{ username: owner.username, passwordHash: 'h', jwtSecret: secret, role: 'User' },
    createdAt: '2026-01-01T00:00:00Z',
  });
  reloadAuthRecord();
  const tokenOf = (as: ReturnType<typeof member>) =>
    signJwt(as.username, secret, {
      ...{ expiresInSec: 600, claims: { role: as.role, uid: as.id } },
    });
  const read = async (as: ReturnType<typeof member>, url: string) =>
    (
      await request
        .get(url)
        .set('Authorization', `Bearer ${tokenOf(as)}`)
        .expect(200)
    ).body;
  const list = async (as: ReturnType<typeof member>) =>
    (await read(as, `/api/projects/${projectId}/check-proposals`)).proposals as CheckProposal[];

  for (const reader of [owner, admin]) {
    for (const { draft } of await list(reader)) expect(draft?.title).toBe(SAID);
    const texts = (await list(reader)).flatMap((p) => p.evidence.map((e) => e.text));
    expect(texts.sort()).toEqual(
      [SAID, SAID, SAID, FOUND, FOUND, FOUND]
        .map((t) => (t === FOUND ? `src/a/b.ts: ${FOUND}` : t))
        .sort(),
    );
  }
  const hidden = await list(other);
  expect(hidden.map((p) => p.draft)).toEqual([null, null]);
  expect(hidden).toHaveLength(2);
  expect(hidden.flatMap((p) => p.evidence)).toHaveLength(6);
  expect(hidden.flatMap((p) => p.evidence)).toEqual(
    Array(6).fill(expect.objectContaining({ text: null, sessionId: null, agentId: null })),
  );
  expect(JSON.stringify(hidden)).not.toMatch(/salary|ana\b/i);

  // The board is read by the whole project.
  const onBoard = (cardId: string) =>
    JSON.stringify([
      getStmts().getKanbanCard.get(cardId),
      getStmts().getKanbanCardComments.all(cardId),
    ]);
  for (const { card } of hidden) expect(onBoard(card!.id)).not.toMatch(/salary/i);

  const decide = (as: ReturnType<typeof member>, id: string, action: string) =>
    request
      .post(`/api/projects/${projectId}/check-proposals/${id}/${action}`)
      .set('Authorization', `Bearer ${tokenOf(as)}`);
  const [approved, dismissed] = hidden as [CheckProposal, CheckProposal];
  await decide(other, approved.id, 'approve').expect(403);
  await decide(admin, approved.id, 'approve').expect(200);
  await decide(admin, dismissed.id, 'dismiss').expect(200);

  // Someone who read it published it. The quotes stay private, and so does the dismissed one.
  const after = (await read(other, `/api/projects/${projectId}/check-proposals?status=all`))
    .proposals as CheckProposal[];
  expect(after.find((p) => p.id === approved.id)?.draft?.title).toBe(SAID);
  expect(after.find((p) => p.id === dismissed.id)?.draft).toBeNull();
  expect(after.flatMap((p) => p.evidence.map((e) => e.text))).toEqual(Array(6).fill(null));
  expect(onBoard(approved.card!.id)).toContain(SAID);
  expect(onBoard(dismissed.card!.id)).not.toMatch(/salary/i);
  expect(JSON.stringify(listCorrectionChecks(projectId))).not.toMatch(/salar/i);
});
