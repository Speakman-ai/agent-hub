import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { RouteDeps } from '../types.js';

const ownsMock = vi.hoisted(() => vi.fn());
vi.mock('../session-ownership.js', () => ({ userOwnsSession: ownsMock }));

import createPullIntentRoutes from './pull-intent.js';
import { INTENT_PROMPT_MAX_CHARS } from '../pull-intent.js';

const BRANCH = 'agent-hub/dev/session-aaaa1111';

interface FakeSession {
  id: string;
  agent: string;
  resolveHead?: string | null;
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

function buildApp(sessions: FakeSession[]) {
  const projectOf: Record<string, string> = { dev: 'proj', other: 'other-proj' };
  const userMsgs = (id: string) =>
    (sessions.find((s) => s.id === id)?.messages ?? []).filter((m) => m.role === 'user');
  const stmts = {
    getPullRequestByNumber: {
      get: (projectId: string, n: number) =>
        projectId === 'proj' && n === 7 ? { number: 7, head_branch: BRANCH } : undefined,
    },
    getSessionIdsByWorktreeBranch: {
      all: (branch: string) => (branch === BRANCH ? sessions.map((s) => ({ id: s.id })) : []),
    },
    getSession: {
      get: (id: string) => {
        const s = sessions.find((x) => x.id === id);
        return s
          ? {
              id: s.id,
              agent_id: s.agent,
              name: `Session ${s.id}`,
              created_at: '2026-12-01 09:00:00',
              resolve_pr_head_branch: s.resolveHead ?? null,
            }
          : undefined;
      },
    },
    getFirstUserMessage: {
      get: (id: string) => {
        const m = userMsgs(id)[0];
        return m ? { ...m, created_at: '2026-12-01 09:00:01' } : undefined;
      },
    },
    countUserMessages: { get: (id: string) => ({ count: userMsgs(id).length }) },
  };
  const deps = {
    stmts,
    findProject: (id: string) => (id === 'proj' ? { id: 'proj' } : null),
    findAgent: (agentId: string) =>
      projectOf[agentId]
        ? { project: { id: projectOf[agentId] }, agent: { id: agentId, name: 'Dev Agent' } }
        : null,
  } as unknown as RouteDeps;
  const app = express();
  app.use(createPullIntentRoutes(deps));
  return app;
}

const author: FakeSession = {
  id: 'sess-1',
  agent: 'dev',
  messages: [
    { role: 'user', content: 'Add an Intent panel to the PR page' },
    { role: 'assistant', content: 'On it' },
    { role: 'user', content: 'Also do mobile' },
  ],
};

describe('GET /api/projects/:projectId/pulls/:number/intent', () => {
  beforeEach(() => {
    ownsMock.mockReset();
    ownsMock.mockReturnValue(true);
  });

  it('returns the authoring session and its first prompt', async () => {
    const res = await request(buildApp([author])).get('/api/projects/proj/pulls/7/intent');
    expect(res.status).toBe(200);
    expect(res.body.intent).toMatchObject({
      sessionId: 'sess-1',
      agentId: 'dev',
      agentName: 'Dev Agent',
      promptVisible: true,
      prompt: 'Add an Intent panel to the PR page',
      promptTruncated: false,
      followUpCount: 1,
    });
  });

  it('skips the resolve-PR session that shares the head branch', async () => {
    const resolver: FakeSession = {
      id: 'sess-2',
      agent: 'dev',
      resolveHead: BRANCH,
      messages: [{ role: 'user', content: 'Resolve review comments' }],
    };
    const res = await request(buildApp([author, resolver])).get(
      '/api/projects/proj/pulls/7/intent',
    );
    expect(res.body.intent.sessionId).toBe('sess-1');
    expect(res.body.intent.prompt).toBe('Add an Intent panel to the PR page');
  });

  it('withholds the prompt from callers who cannot read the session', async () => {
    ownsMock.mockReturnValue(false);
    const res = await request(buildApp([author])).get('/api/projects/proj/pulls/7/intent');
    expect(res.body.intent).toMatchObject({
      sessionId: 'sess-1',
      agentName: 'Dev Agent',
      promptVisible: false,
      prompt: null,
      promptAt: null,
      followUpCount: 0,
    });
  });

  it('cuts very long prompts and flags them', async () => {
    const long: FakeSession = {
      id: 'sess-1',
      agent: 'dev',
      messages: [{ role: 'user', content: 'x'.repeat(INTENT_PROMPT_MAX_CHARS + 50) }],
    };
    const res = await request(buildApp([long])).get('/api/projects/proj/pulls/7/intent');
    expect(res.body.intent.prompt).toHaveLength(INTENT_PROMPT_MAX_CHARS);
    expect(res.body.intent.promptTruncated).toBe(true);
  });

  it('returns null when no session, or more than one author, owns the branch', async () => {
    const none = await request(buildApp([])).get('/api/projects/proj/pulls/7/intent');
    expect(none.body).toEqual({ intent: null });
    const twoAuthors = await request(
      buildApp([author, { id: 'sess-3', agent: 'dev', messages: [] }]),
    ).get('/api/projects/proj/pulls/7/intent');
    expect(twoAuthors.body).toEqual({ intent: null });
    const otherProject = await request(buildApp([{ ...author, agent: 'other' }])).get(
      '/api/projects/proj/pulls/7/intent',
    );
    expect(otherProject.body).toEqual({ intent: null });
  });

  it('404s an unknown PR and 400s a bad number', async () => {
    const app = buildApp([author]);
    expect((await request(app).get('/api/projects/proj/pulls/9/intent')).status).toBe(404);
    expect((await request(app).get('/api/projects/proj/pulls/abc/intent')).status).toBe(400);
  });
});
