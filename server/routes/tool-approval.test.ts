import '../test/setup.js';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let TMP_DIR = '';
vi.mock('../config.js', async (orig) => {
  const actual = (await orig()) as { default: Record<string, unknown> };
  return {
    ...actual,
    default: new Proxy(actual.default, {
      get(target, prop) {
        if (prop === 'dataDir') return TMP_DIR;
        if (prop === 'apiKey') return null;
        return Reflect.get(target, prop);
      },
    }),
  };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { __resetSecretCryptoForTests } = await import('../secret-crypto.js');
const ap = await import('../approval-requests.js');
const store = await import('../approvals-store.js');
const { default: createToolApprovalRoutes } = await import('./tool-approval.js');

const SESSION = 'sess-abc';
let owner: string;
let project: Record<string, unknown>;
let session: Record<string, unknown>;
let events: Record<string, unknown>[];

function makeApp(timeoutMs = 60_000) {
  const app = express();
  app.use(express.json());
  app.use(
    createToolApprovalRoutes(
      {
        stmts: {
          getSession: { get: (id: string) => (id === SESSION ? session : undefined) },
        } as never,
        findAgent: (id: string) =>
          id === 'agent-a' ? ({ project, agent: { id: 'agent-a', name: 'Dev' } } as never) : null,
        broadcast: (d: Record<string, unknown>) => events.push(d),
      },
      { timeoutMs },
    ),
  );
  return app;
}

const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
const decisionOf = (body: unknown) =>
  (body as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
    .permissionDecision;

async function untilRequested(): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const ev = events.find((e) => e.type === ap.APPROVAL_REQUESTED_EVENT);
    if (ev) return (ev.approval as { id: string }).id;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('no approval was requested');
}

beforeEach(() => {
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'tool-approval-'));
  __resetSecretCryptoForTests();
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  initOrgsDb();
  owner = createUser({ username: 'owner', passwordHash: 'x' }).id;
  project = { id: 'notes', cwd: '/Users/me/notes', workInPlace: true, askBeforeCommands: true };
  session = {
    id: SESSION,
    agent_id: 'agent-a',
    name: 'S',
    use_worktree: 0,
    worktree_path: null,
    owner_user_id: owner,
  };
  events = [];
});

afterEach(() => {
  ap.__resetApprovalWaitersForTests();
  vi.unstubAllEnvs();
});

describe('POST /api/sessions/:sessionId/tool-approval', () => {
  it('allows reads inside the folder without a card', async () => {
    const res = await request(makeApp())
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send({ tool_name: 'Read', tool_input: { file_path: 'a.md' } })
      .expect(200);
    expect(decisionOf(res.body)).toBe('allow');
    expect(events).toHaveLength(0);
  });

  it('allows everything once the project stops asking', async () => {
    project.askBeforeCommands = false;
    const res = await request(makeApp())
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('rm -rf build'))
      .expect(200);
    expect(decisionOf(res.body)).toBe('allow');
  });

  it('rejects bad input and unknown sessions (the hook then blocks)', async () => {
    await request(makeApp()).post(`/api/sessions/${SESSION}/tool-approval`).send({}).expect(400);
    await request(makeApp()).post('/api/sessions/nope/tool-approval').send(bash('ls')).expect(404);
  });

  it('raises a card and allows once on Allow once', async () => {
    const pending = request(makeApp())
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('npm test'));
    const done = pending.then((r) => r);
    const id = await untilRequested();
    const raised = store.getApprovalRequest(id)!;
    expect(raised).toMatchObject({
      action: 'run_command',
      target: 'npm test',
      commandTool: 'Bash',
      commandKey: 'npm test',
      userId: owner,
    });
    expect(ap.serializeApproval(raised).canRemember).toBe(true);
    expect(ap.answerApprovalRequest(id, 'allow_once', owner).ok).toBe(true);
    const res = await done;
    expect(decisionOf(res.body)).toBe('allow');
  });

  it('denies on Deny', async () => {
    const done = request(makeApp())
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('git push'))
      .then((r) => r);
    const id = await untilRequested();
    ap.answerApprovalRequest(id, 'deny', owner);
    const res = await done;
    expect(decisionOf(res.body)).toBe('deny');
    expect(res.body.hookSpecificOutput.permissionDecisionReason).toMatch(/denied/);
  });

  it('denies when nobody answers in time', async () => {
    const res = await request(makeApp(30))
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('git push'))
      .expect(200);
    expect(decisionOf(res.body)).toBe('deny');
    expect(res.body.hookSpecificOutput.permissionDecisionReason).toMatch(/Nobody answered/);
  });

  it('denies when the turn is stopped', async () => {
    const done = request(makeApp())
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('git push'))
      .then((r) => r);
    const id = await untilRequested();
    ap.abortApprovalsForSession(SESSION, 'stopped');
    const res = await done;
    expect(decisionOf(res.body)).toBe('deny');
    expect(store.getApprovalRequest(id)!.status).toBe('cancelled');
  });

  it('Always allow saves a command rule that covers the next matching call only', async () => {
    const app = makeApp();
    const done = request(app)
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('npm test'))
      .then((r) => r);
    const id = await untilRequested();
    const answered = ap.answerApprovalRequest(id, 'always_allow', owner);
    expect(answered.ok).toBe(true);
    expect(decisionOf((await done).body)).toBe('allow');
    expect(store.listCommandApprovalRulesForUser(owner)).toMatchObject([
      { projectId: 'notes', tool: 'Bash', ruleKey: 'npm test' },
    ]);

    events = [];
    const again = await request(app)
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('npm test -- --watch=false'))
      .expect(200);
    expect(decisionOf(again.body)).toBe('allow');
    expect(events).toHaveLength(0);

    // A different command still asks.
    const other = request(app)
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('npm publish'))
      .then((r) => r);
    const otherId = await untilRequested();
    ap.answerApprovalRequest(otherId, 'deny', owner);
    expect(decisionOf((await other).body)).toBe('deny');
  });

  it('a compound command cannot be remembered', async () => {
    const done = request(makeApp())
      .post(`/api/sessions/${SESSION}/tool-approval`)
      .send(bash('npm test && rm -rf ~'))
      .then((r) => r);
    const id = await untilRequested();
    expect(ap.serializeApproval(store.getApprovalRequest(id)!).canRemember).toBe(false);
    ap.answerApprovalRequest(id, 'always_allow', owner);
    expect(decisionOf((await done).body)).toBe('allow');
    expect(store.listCommandApprovalRulesForUser(owner)).toHaveLength(0);
  });

  it('cancels the card when the hook disconnects', async () => {
    const server = makeApp().listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const req = http.request({
        port,
        method: 'POST',
        path: `/api/sessions/${SESSION}/tool-approval`,
        headers: { 'content-type': 'application/json' },
      });
      req.on('error', () => {});
      req.end(JSON.stringify(bash('git push')));
      const id = await untilRequested();
      req.destroy();
      for (let i = 0; i < 200 && store.getApprovalRequest(id)!.status === 'pending'; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(store.getApprovalRequest(id)!.status).toBe('cancelled');
      expect(ap.hasPendingApprovalForSession(SESSION)).toBe(false);
    } finally {
      server.close();
    }
  });
});
