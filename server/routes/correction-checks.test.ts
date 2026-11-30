/**
 * "Turn into a check": the start route records each check, the merge observer
 * marks it shipped, and the check session can name its rule. Session dispatch
 * is mocked; no CLI is spawned.
 */
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { getDb, getStmts, initDb } from '../db.js';
import { setSessionOwner } from '../session-ownership.js';
import { recordReviewRound } from '../finalize/review-history.js';
import type { Project, RouteDeps, SessionRow, Stmts } from '../types.js';

const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock('../background-agent-session.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../background-agent-session.js')>();
  return { ...real, dispatchBackgroundAgentSession: mocks.dispatch };
});

const { default: createCorrectionCheckRoutes } = await import('./correction-checks.js');
const { observeBroadcastForCorrectionChecks, correctionCheckMergeProjectFor } =
  await import('../correction-checks.js');

const PROJECT = 'correction-checks-proj';
const project = {
  id: PROJECT,
  name: 'Proj',
  cwd: '/tmp/proj',
  gitHost: 'agenthub',
  ownerUserId: 'user-1',
  agents: [
    { id: 'proj-reviewer', name: 'Reviewer', role: 'reviewer' },
    { id: 'proj-dev', name: 'Dev', role: 'dev' },
  ],
} as unknown as Project;

let stmts: Stmts;
let startedSessionId: string;

function mount(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { authUserId: 'user-1', authUser: 'alice', authRole: 'User' });
    next();
  });
  app.use(
    createCorrectionCheckRoutes({
      stmts,
      findProject: (id: string) => (id === PROJECT ? project : null),
      findAgent: (agentId: string) => {
        const agent = project.agents.find((a) => a.id === agentId);
        return agent ? { project, agent } : null;
      },
    } as unknown as RouteDeps),
  );
  return app;
}

function chatSession(): SessionRow {
  const id = randomUUID();
  stmts.createSession.run(id, 'proj-dev', 'Chat', 'claude-code', 'sonnet', 1, 0, 1);
  setSessionOwner(id, 'user-1');
  return stmts.getSession.get(id) as SessionRow;
}

function message(sessionId: string, role: 'user' | 'assistant', content: string): string {
  const id = randomUUID();
  getDb()
    .prepare('INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, ?, ?)')
    .run(id, sessionId, role, content);
  return id;
}

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-correction-checks-')));
  stmts = getStmts();
});

beforeEach(() => {
  getDb().exec('DELETE FROM correction_checks');
  getDb().exec('DELETE FROM pull_requests');
  mocks.dispatch.mockReset();
  mocks.dispatch.mockImplementation(() => {
    const s = chatSession();
    startedSessionId = s.id;
    return { sessionId: s.id, agentId: 'proj-dev', mode: 'manual', skippedSkills: [] };
  });
});

describe('POST /api/correction-checks', () => {
  it('starts a skill session from a user message and records the check', async () => {
    const chat = chatSession();
    const msgId = message(chat.id, 'user', 'Stop calling setTimeout(fn, 0) to wait for state.');

    const res = await request(mount())
      .post('/api/correction-checks')
      .send({ sourceType: 'message', sourceId: msgId })
      .expect(201);

    const [proj, cfg] = mocks.dispatch.mock.calls[0]!;
    expect(proj).toBe(project);
    expect(cfg).toMatchObject({
      ownerUserId: 'user-1',
      sessionAgentId: 'proj-dev',
      skills: ['correction-to-check'],
      runAsSession: true,
    });
    expect(cfg.prompt).toContain(
      '"correction": "Stop calling setTimeout(fn, 0) to wait for state."',
    );
    expect(cfg.prompt).toContain('/correction-check');

    const row = getDb()
      .prepare('SELECT * FROM correction_checks WHERE session_id = ?')
      .get(startedSessionId) as Record<string, unknown>;
    expect(row).toMatchObject({
      project_id: PROJECT,
      source_type: 'message',
      source_id: msgId,
      finding_key: null,
      status: 'started',
      rule_name: null,
      created_by: 'user-1',
    });
    expect(typeof row.created_at).toBe('number');
    expect(res.body.check.id).toBe(row.id);
    expect(res.body.session).toMatchObject({ sessionId: startedSessionId, agentId: 'proj-dev' });
  });

  it('reuses the first session when the same message is pressed twice', async () => {
    const chat = chatSession();
    const msgId = message(chat.id, 'user', 'Never hardcode the port.');
    const app = mount();
    const first = await request(app)
      .post('/api/correction-checks')
      .send({ sourceType: 'message', sourceId: msgId })
      .expect(201);
    const second = await request(app)
      .post('/api/correction-checks')
      .send({ sourceType: 'message', sourceId: msgId })
      .expect(200);
    expect(second.body.check.id).toBe(first.body.check.id);
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    const { n } = getDb().prepare('SELECT COUNT(*) AS n FROM correction_checks').get() as {
      n: number;
    };
    expect(n).toBe(1);
  });

  it('refuses an assistant message', async () => {
    const chat = chatSession();
    const msgId = message(chat.id, 'assistant', 'Done.');
    const res = await request(mount())
      .post('/api/correction-checks')
      .send({ sourceType: 'message', sourceId: msgId })
      .expect(400);
    expect(res.body.code).toBe('source_not_user_message');
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('starts from a reviewer thread id with the finding file, line and category', async () => {
    const threadId = randomUUID();
    recordReviewRound(stmts, {
      runId: `run-${randomUUID()}`,
      projectId: PROJECT,
      cardId: null,
      sessionId: null,
      verdict: 'changes_requested',
      loopRound: 1,
      findings: [
        {
          file_path: 'client/src/Composer.tsx',
          line_start: 118,
          line_end: 120,
          body: 'Waits for state with setTimeout(fn, 0).',
          category: 'correctness',
          thread_id: threadId,
        },
      ],
    });
    const finding = getDb()
      .prepare('SELECT * FROM finalize_review_findings WHERE thread_id = ?')
      .get(threadId) as { id: string; fingerprint: string };

    const res = await request(mount())
      .post('/api/correction-checks')
      .send({ sourceType: 'finding', sourceId: threadId })
      .expect(201);

    const cfg = mocks.dispatch.mock.calls[0]![1];
    expect(cfg.prompt).toContain('"file": "client/src/Composer.tsx"');
    expect(cfg.prompt).toContain('"line": 118');
    expect(cfg.prompt).toContain('"category": "correctness"');
    expect(res.body.check).toMatchObject({
      source_type: 'finding',
      source_id: finding.id,
      finding_key: finding.fingerprint,
      status: 'started',
    });
  });

  describe('findings recorded before thread_id was kept', () => {
    function legacyFinding(runId: string): { id: string; fingerprint: string } {
      recordReviewRound(stmts, {
        runId,
        projectId: PROJECT,
        cardId: null,
        sessionId: null,
        verdict: 'changes_requested',
        loopRound: 1,
        findings: [
          {
            file_path: 'server/a.ts',
            line_start: 12,
            line_end: 14,
            body: 'Raw curl against the board API.',
            category: 'conventions',
          },
        ],
      });
      return getDb()
        .prepare('SELECT id, fingerprint, thread_id FROM finalize_review_findings WHERE run_id = ?')
        .get(runId) as { id: string; fingerprint: string };
    }

    it('resolves a thread id from the review-round timeline message', async () => {
      const runId = `run-${randomUUID()}`;
      const finding = legacyFinding(runId);
      const threadId = randomUUID();
      const chat = chatSession();
      getDb()
        .prepare(
          `INSERT INTO messages (id, session_id, role, content, metadata) VALUES (?, ?, 'system', ?, ?)`,
        )
        .run(
          randomUUID(),
          chat.id,
          'Review · round 1 · changes requested',
          JSON.stringify({
            kind: 'finalize_review_round',
            runId,
            round: 1,
            verdict: 'changes_requested',
            threads: [
              {
                id: threadId,
                file_path: 'server/a.ts',
                line_start: 12,
                line_end: 14,
                body: 'Raw curl against the board API.',
              },
            ],
          }),
        );

      const res = await request(mount())
        .post('/api/correction-checks')
        .send({ sourceType: 'finding', sourceId: threadId })
        .expect(201);
      expect(res.body.check).toMatchObject({
        source_type: 'finding',
        source_id: finding.id,
        finding_key: finding.fingerprint,
      });
      expect(mocks.dispatch.mock.calls[0]![1].prompt).toContain('"file": "server/a.ts"');
      // Linked for next time.
      const linked = getDb()
        .prepare('SELECT thread_id FROM finalize_review_findings WHERE id = ?')
        .get(finding.id) as { thread_id: string };
      expect(linked.thread_id).toBe(threadId);
    });

    it('resolves a thread id from the live reviewer_threads row', async () => {
      const runId = `run-${randomUUID()}`;
      const finding = legacyFinding(runId);
      const threadId = randomUUID();
      const db = getDb();
      db.pragma('foreign_keys = OFF');
      try {
        db.prepare(
          `INSERT INTO reviewer_threads (id, run_id, file_path, line_start, line_end, body, author, created_at)
           VALUES (?, ?, 'server/a.ts', 12, 14, 'Raw curl against the board API.', 'reviewer-agent', ?)`,
        ).run(threadId, runId, Date.now());
      } finally {
        db.pragma('foreign_keys = ON');
      }
      const res = await request(mount())
        .post('/api/correction-checks')
        .send({ sourceType: 'finding', sourceId: threadId })
        .expect(201);
      expect(res.body.check.source_id).toBe(finding.id);
    });
  });

  it('404s an unknown finding', async () => {
    await request(mount())
      .post('/api/correction-checks')
      .send({ sourceType: 'finding', sourceId: 'nope' })
      .expect(404);
  });
});

describe('shipping and rule names', () => {
  async function startCheck(): Promise<string> {
    const chat = chatSession();
    const msgId = message(chat.id, 'user', 'Use the wrapper, not raw curl.');
    const res = await request(mount())
      .post('/api/correction-checks')
      .send({ sourceType: 'message', sourceId: msgId })
      .expect(201);
    return res.body.session.sessionId as string;
  }

  it('lets the check session record its rule name', async () => {
    const sessionId = await startCheck();
    const res = await request(mount())
      .patch(`/api/sessions/${sessionId}/correction-check`)
      .send({ ruleName: 'agent-hub/no-raw-curl' })
      .expect(200);
    expect(res.body.check).toMatchObject({ rule_name: 'agent-hub/no-raw-curl' });
  });

  it('404s the rule route for a session that is not a check', async () => {
    const other = chatSession();
    await request(mount())
      .patch(`/api/sessions/${other.id}/correction-check`)
      .send({ ruleName: 'x' })
      .expect(404);
  });

  it('marks the check shipped when its session branch merges', async () => {
    const sessionId = await startCheck();
    const branch = `agent-hub/proj-dev/session-${sessionId.slice(0, 8)}`;
    getDb().prepare('UPDATE sessions SET worktree_branch = ? WHERE id = ?').run(branch, sessionId);
    const deps = {
      findProject: (id: string) => (id === PROJECT ? project : null),
      getSession: (id: string) => stmts.getSession.get(id) as SessionRow | undefined,
    };
    const mergeEvent = { type: 'native_pr_update', action: 'merged', projectId: PROJECT };

    expect(observeBroadcastForCorrectionChecks(mergeEvent, deps)).toEqual([]);

    const mergedAt = Date.now();
    getDb()
      .prepare(
        `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch, head_sha,
           status, author, created_at, updated_at, merged_at)
         VALUES (?, ?, 7, 'PR', ?, 'main', 'abc', 'merged', 'dev', ?, ?, ?)`,
      )
      .run(randomUUID(), PROJECT, branch, mergedAt, mergedAt, mergedAt);

    const shipped = observeBroadcastForCorrectionChecks(mergeEvent, deps);
    expect(shipped).toHaveLength(1);
    const list = await request(mount())
      .get(`/api/projects/${PROJECT}/correction-checks`)
      .expect(200);
    expect(list.body.checks[0]).toMatchObject({
      session_id: sessionId,
      status: 'shipped',
      shipped_at: mergedAt,
    });
  });

  it('only reacts to merge broadcasts', () => {
    expect(correctionCheckMergeProjectFor({ type: 'webhook_pr_merged', projectId: 'p' })).toBe('p');
    expect(
      correctionCheckMergeProjectFor({
        type: 'native_pr_update',
        action: 'opened',
        projectId: 'p',
      }),
    ).toBeNull();
  });
});
