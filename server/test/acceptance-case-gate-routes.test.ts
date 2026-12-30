/**
 * The acceptance case gate as clients meet it: sessions are started and decided
 * over REST on the app that index.ts wires. The build CLI is a script that notes
 * its start, and the drafting QA agent is played by the test; no engine runs.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Gets the request of each draft as it starts. */
const draft = vi.hoisted(() => vi.fn<(content: string) => void>());

vi.mock('../per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('../per-user-cli-spawn.js')>()),
  assertEngineCredsOrThrow: vi.fn(),
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));
vi.mock('../qa-session-context.js', async (original) => ({
  ...(await original<typeof import('../qa-session-context.js')>()),
  openQaDraftingSession: async (
    _deps: unknown,
    args: { sessionId: string; agent: { id: string }; content: string },
  ) => {
    draft(args.content);
    const { getStmts } = await import('../db.js');
    const { notifyFinalizeSessionTurnEnd } = await import('../finalize/turn-end.js');
    const s = getStmts();
    s.createSession.run(args.sessionId, args.agent.id, 'Draft', 'claude-code', 'auto', 0, 0, 1);
    const cases = [
      { title: 'Pay', steps: 'Open /checkout and pay', expected: 'Paid', covers: 'Paying' },
    ];
    const answer = `<agenthub:qa-cases>${JSON.stringify({ cases })}</agenthub:qa-cases>`;
    s.addMessage.run(
      ...[`${args.sessionId}-a`, args.sessionId, 'assistant', answer, null, null],
      ...[null, null, null, null, null],
    );
    notifyFinalizeSessionTurnEnd(args.sessionId);
  },
}));

import type supertest from 'supertest';
import config from '../config.js';
import { computeSessionNeedsInput } from '../session-needs-input.js';
import { getStmts } from '../db.js';
import { fileSignalCard } from '../signals/signal-cards.js';
import { createAgent, createCard, createProject, getRequest } from './helpers.js';

let request: supertest.Agent;
const root = mkdtempSync(path.join(tmpdir(), 'case-gate-routes-'));
const started = path.join(root, 'started');
const cwd = path.join(root, 'shop');

beforeAll(async () => {
  mkdirSync(cwd);
  const bin = path.join(root, 'fake-cli.sh');
  writeFileSync(
    bin,
    `#!/bin/sh\nfor a in "$@"; do last="$a"; done\ncase "$last" in --version) exit 0;; esac\nprintf '%s\\000' "$last" >> "${started}/$AGENT_HUB_SESSION_ID"\ncat >/dev/null 2>&1\nexit 0\n`,
    { mode: 0o755 },
  );
  // index.ts takes the path over when it is first imported, which is here.
  config.claudeBin = bin;
  request = await getRequest();
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  draft.mockReset();
  rmSync(started, { recursive: true, force: true });
  mkdirSync(started);
});

/** The prompts the build CLI was started with for a session. */
function builds(sessionId: string): string[] {
  if (!readdirSync(started).includes(sessionId)) return [];
  return readFileSync(path.join(started, sessionId), 'utf8').split('\u0000').slice(0, -1);
}
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000, interval: 25 });

async function shop(approval: 'person' | 'auto') {
  const projectId = (await createProject({ cwd })).id as string;
  const agentId = (await createAgent({ projectId, role: 'dev' })).id as string;
  await createAgent({ projectId, role: 'qa' });
  await request
    .patch(`/api/projects/${projectId}`)
    .send({ acceptanceCases: 'on', acceptanceCasesApproval: approval })
    .expect(200);
  return { projectId, agentId };
}

/** A new chat whose first message starts its turn; with a key it comes from the queue. */
async function chat(agentId: string, idempotencyKey?: string): Promise<string> {
  const call = request.post(`/api/agents/${agentId}/sessions`);
  if (idempotencyKey) call.set('Idempotency-Key', idempotencyKey);
  const res = await call.send({
    name: 'Checkout',
    seedMessage: 'Build the checkout',
    autoStart: true,
  });
  expect(res.status).toBeLessThan(300);
  return (res.body as { id: string }).id;
}

async function assignedCard({ projectId, agentId }: { projectId: string; agentId: string }) {
  const card = await createCard(projectId, { title: 'Checkout', description: 'Users can pay' });
  const url = `/api/projects/${projectId}/board/cards/${card.id as string}`;
  const res = await request.post(`${url}/assign`).send({ agentId }).expect(200);
  return { sessionId: (res.body as { sessionId: string }).sessionId, cases: url };
}

async function waitsForPerson(sessionId: string): Promise<void> {
  await until(() =>
    expect(computeSessionNeedsInput(getStmts(), sessionId)).toBe('acceptance_cases'),
  );
  expect(draft).toHaveBeenCalledTimes(1);
  expect(builds(sessionId)).toEqual([]);
}

describe('a new session in an Approve myself project', { timeout: 60_000 }, () => {
  it.each(['approve', 'not-needed'])('drafts first, and builds after %s by session', async (by) => {
    const { agentId } = await shop('person');
    const sessionId = await chat(agentId);
    await waitsForPerson(sessionId);
    expect(draft.mock.calls[0]![0]).toContain('Build the checkout');

    await request.post(`/api/sessions/${sessionId}/acceptance-cases/${by}`).send({}).expect(200);
    await until(() => expect(builds(sessionId)).toHaveLength(1));
    expect(builds(sessionId)[0]).toContain('Build the checkout');
  });

  it.each(['approve', 'not-needed'])('drafts first, and builds after %s by card', async (by) => {
    const { sessionId, cases } = await assignedCard(await shop('person'));
    await waitsForPerson(sessionId);
    expect(draft.mock.calls[0]![0]).toContain('Users can pay');

    await request.post(`${cases}/acceptance-cases/${by}`).send({}).expect(200);
    await until(() => expect(builds(sessionId)).toHaveLength(1));
  });

  it('holds the session of a card filed from a production signal', async () => {
    const { projectId, agentId } = await shop('person');
    const { routeDeps } = await import('../index.js');
    const sessions = { fileCards: true, autoCreateSessions: true, buildLevel: 'manual' };
    await request
      .patch(`/api/projects/${projectId}`)
      .send({ signals: { sources: { logIssues: sessions }, sessionOwnerUserId: 'local' } })
      .expect(200);
    const filed = await fileSignalCard(routeDeps, {
      ...{ projectId, source: 'log_issue', sourceId: 'issue-1', title: 'Checkout fails' },
      evidence: { whatHappened: 'Payment answered 500' },
    });
    const sessionId = filed.sessionId!;
    expect(getStmts().getSession.get(sessionId)).toMatchObject({
      agent_id: agentId,
      finalize_automation: 'manual',
      acceptance_case_approval: 'person',
    });
    await waitsForPerson(sessionId);
    expect(draft.mock.calls[0]![0]).toContain('Payment answered 500');
    await request.post(`/api/sessions/${sessionId}/acceptance-cases/approve`).send({}).expect(200);
    await until(() => expect(builds(sessionId)).toHaveLength(1));
    expect(builds(sessionId)[0]).toContain('Payment answered 500');
  });

  it('holds a first message that comes from the queue', async () => {
    const { agentId } = await shop('person');
    const sessionId = await chat(agentId, `key-${agentId}`);
    await waitsForPerson(sessionId);
    await request.post(`/api/sessions/${sessionId}/acceptance-cases/approve`).send({}).expect(200);
    await until(() => expect(builds(sessionId)).toHaveLength(1));
  });

  it('builds when the waiting session is switched to Auto approve', async () => {
    const { agentId } = await shop('person');
    const sessionId = await chat(agentId);
    await waitsForPerson(sessionId);
    await request
      .patch(`/api/sessions/${sessionId}`)
      .send({ acceptance_case_approval: 'auto' })
      .expect(200);
    await until(() => expect(builds(sessionId)).toHaveLength(1));
  });
});

describe('a new session in an Auto approve project', { timeout: 60_000 }, () => {
  it.each(['chat', 'assigned card'])('drafts, then builds without a person: %s', async (how) => {
    const project = await shop('auto');
    // Any session's build: the draft may start before the request above it returns.
    const buildsAtDraft: string[][] = [];
    draft.mockImplementation(() => void buildsAtDraft.push(readdirSync(started)));
    const sessionId =
      how === 'chat' ? await chat(project.agentId) : (await assignedCard(project)).sessionId;
    await until(() => expect(builds(sessionId)).toHaveLength(1));
    expect(buildsAtDraft).toEqual([[]]);
    const list = await request.get(`/api/sessions/${sessionId}/acceptance-cases`).expect(200);
    expect(list.body).toMatchObject({ state: 'approved', decision: { by: 'auto' } });
  });
});
