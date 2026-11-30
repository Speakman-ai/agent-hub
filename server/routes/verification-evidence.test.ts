import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { RouteDeps } from '../types.js';

const gateMock = vi.hoisted(() => vi.fn());
const getBufferMock = vi.hoisted(() => vi.fn());

vi.mock('../verification-evidence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../verification-evidence.js')>();
  return { ...actual, getSessionVerificationGate: gateMock };
});
vi.mock('../artifacts/artifact-store.js', () => ({
  ArtifactStoreUnavailableError: class extends Error {},
  getArtifactStoreForLocation: () => ({ getBuffer: getBufferMock }),
}));

import createVerificationEvidenceRoutes from './verification-evidence.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const BRANCH = 'agent-hub/agent-hub-dev/session-aaaa1111';

function evidence(artifactId: string | null) {
  return {
    id: 'ev-1',
    session_id: 'sess-1',
    artifact_id: artifactId,
    feature_id: 'finalize',
    feature_name: 'Finalize',
    proof: '["Strip shows checks"]',
    result: 'pass',
    commit_sha: 'abc',
    fingerprint: 'fp',
    note: null,
    created_by: null,
    created_at: '2026-11-30 10:00:00',
  };
}

function buildApp(opts: { sessionsOnBranch?: Array<{ id: string; agent: string }> } = {}) {
  const sessions = opts.sessionsOnBranch ?? [{ id: 'sess-1', agent: 'dev' }];
  const agents: Record<string, string> = { dev: 'proj', other: 'other-proj' };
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
        return s ? { id: s.id, agent_id: s.agent } : undefined;
      },
    },
    getVerificationEvidenceBySession: {
      all: (id: string) => (id === 'sess-1' ? [evidence('art-1')] : []),
    },
    getArtifact: {
      get: (id: string) =>
        ({
          'art-1': {
            id: 'art-1',
            session_id: 'sess-1',
            content_type: 'image/png',
            filename: 'a.png',
          },
          'art-other': {
            id: 'art-other',
            session_id: 'sess-1',
            content_type: 'image/png',
            filename: 'b.png',
          },
        })[id],
    },
  };
  const deps = {
    stmts,
    config: {},
    findProject: (id: string) => (id === 'proj' ? { id: 'proj' } : null),
    findAgent: (agentId: string) =>
      agents[agentId] ? { project: { id: agents[agentId] }, agent: { id: agentId } } : null,
  } as unknown as RouteDeps;
  const app = express();
  app.use(createVerificationEvidenceRoutes(deps));
  return app;
}

describe('GET /api/projects/:projectId/pulls/:number/verification', () => {
  beforeEach(() => {
    gateMock.mockReset();
    getBufferMock.mockReset();
  });

  it('resolves the head branch to its session and points screenshots at the PR route', async () => {
    const ev = {
      id: 'ev-1',
      artifactId: 'art-1',
      artifactUrl: '/api/sessions/sess-1/artifacts/art-1/content',
    };
    gateMock.mockResolvedValue({
      status: 'passed',
      skipReason: null,
      message: 'ok',
      headSha: 'abc',
      features: [{ featureId: 'finalize', latest: ev }],
      evidence: [ev],
    });
    const res = await request(buildApp()).get('/api/projects/proj/pulls/7/verification');
    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe('sess-1');
    expect(gateMock.mock.calls[0][1]).toBe('sess-1');
    const url = '/api/projects/proj/pulls/7/verification/artifacts/art-1';
    expect(res.body.gate.evidence[0].artifactUrl).toBe(url);
    expect(res.body.gate.features[0].latest.artifactUrl).toBe(url);
  });

  it('returns nulls when no session in the project owns the head branch', async () => {
    const res = await request(
      buildApp({ sessionsOnBranch: [{ id: 'sess-x', agent: 'other' }] }),
    ).get('/api/projects/proj/pulls/7/verification');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sessionId: null, gate: null });
    expect(gateMock).not.toHaveBeenCalled();
  });

  it('returns nulls when two sessions claim the branch', async () => {
    const res = await request(
      buildApp({
        sessionsOnBranch: [
          { id: 'sess-1', agent: 'dev' },
          { id: 'sess-2', agent: 'dev' },
        ],
      }),
    ).get('/api/projects/proj/pulls/7/verification');
    expect(res.body).toEqual({ sessionId: null, gate: null });
  });

  it('404s an unknown PR', async () => {
    const res = await request(buildApp()).get('/api/projects/proj/pulls/8/verification');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/projects/:projectId/pulls/:number/verification/artifacts/:artifactId', () => {
  beforeEach(() => getBufferMock.mockReset());

  it('serves a screenshot referenced by the evidence', async () => {
    getBufferMock.mockResolvedValue(PNG);
    const res = await request(buildApp()).get(
      '/api/projects/proj/pulls/7/verification/artifacts/art-1',
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('refuses a session artifact that no evidence references', async () => {
    getBufferMock.mockResolvedValue(PNG);
    const res = await request(buildApp()).get(
      '/api/projects/proj/pulls/7/verification/artifacts/art-other',
    );
    expect(res.status).toBe(404);
    expect(getBufferMock).not.toHaveBeenCalled();
  });

  it('refuses bytes that are not a raster image', async () => {
    getBufferMock.mockResolvedValue(Buffer.from('<svg onload="x()"></svg>'));
    const res = await request(buildApp()).get(
      '/api/projects/proj/pulls/7/verification/artifacts/art-1',
    );
    expect(res.status).toBe(404);
  });
});
