import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { __resetLandingTurnsForTests } from '../finalize/landing-turn.js';
import { getRequest } from '../test/helpers.js';
import { getDb, getStmts } from '../db.js';
import { disputedRunHoldingAutomation } from '../finalize/dispute-hold.js';
import { readDisputedFindings } from '../finalize/dispute-ruling.js';
import { computeSessionNeedsInput } from '../session-needs-input.js';
import {
  describeFinalizeRebaseReloop,
  parseFinalizeRebaseMetadata,
} from '../../shared/utils/finalizeTimeline.js';
import { seedFixtureDisputedReview } from './disputed-review.js';
import { DISPUTED_REVIEW_SESSION_NAME } from './fixture.js';
import { seedFixtureLandingRuns } from './landing-runs.js';
import { fixtureAgentId, seedPreviewFixture, type HubRequest } from './seed.js';

let api: supertest.Agent;
const request: HubRequest = async (method, path, body) => {
  let req = api[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](path);
  if (body && 'json' in body) req = req.send(body.json as object);
  else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
  const res = await req;
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  api = await getRequest();
}, 60_000);
afterAll(() => __resetLandingTurnsForTests());

describe('the sample disputed review', () => {
  it('waits for a decision, with the notice that offers it', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'disputed-fixture-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const projectId = `preview-disputed-${Date.now()}`;
    try {
      await seedPreviewFixture({ request, cwd: '/tmp', projectId });
      const { id } = getDb()
        .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
        .get(fixtureAgentId(projectId, 'dev'), DISPUTED_REVIEW_SESSION_NAME) as { id: string };
      const inWorktree: HubRequest = async () => {
        getStmts().updateSessionWorktreePath.run(root, 'main', id);
        return { status: 200, body: {} };
      };
      expect(await seedFixtureDisputedReview({ request: inWorktree, projectId })).toBe(true);
      expect(await seedFixtureDisputedReview({ request: inWorktree, projectId })).toBe(false);
      expect(computeSessionNeedsInput(getStmts(), id)).toBe('review_disputed');
      const run = getStmts().getLatestFinalizeRunForSession.get(id) as { id: string };
      expect(readDisputedFindings(getDb(), id, run.id)).toHaveLength(1);
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
      const holds = (readHead: string) =>
        disputedRunHoldingAutomation(getStmts(), id, {
          hasRuling: async () => false,
          readHead: async () => readHead,
        });
      expect(await holds(head)).toMatchObject({ id: run.id });
      expect(await holds('0'.repeat(40))).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('the samples of test data for QA', () => {
  it('has a round that kept results, and a request while the checks still run', async () => {
    const projectId = `preview-test-data-${Date.now()}`;
    await seedPreviewFixture({ request, cwd: '/tmp', projectId });
    // A second boot starts the run over and repeats no message.
    await seedFixtureLandingRuns({ request, projectId });
    await seedFixtureLandingRuns({ request, projectId });
    const messages = (name: string) =>
      getDb()
        .prepare(
          `SELECT m.content, m.metadata FROM messages m JOIN sessions s ON s.id = m.session_id
            WHERE s.agent_id = ? AND s.name = ? AND m.role = 'system'`,
        )
        .all(fixtureAgentId(projectId, 'dev'), name) as Array<{
        content: string;
        metadata: string;
      }>;

    const notes = messages('Group reminders by day').map((m) =>
      describeFinalizeRebaseReloop(parseFinalizeRebaseMetadata(m.metadata)),
    );
    expect(notes.filter(Boolean)).toEqual([
      expect.stringContaining('build, test keep their passing result'),
    ]);

    const requests = messages('Show who archived a card');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.content).toContain('CI is still running');
    const { id } = getDb()
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), 'Show who archived a card') as { id: string };
    const session = await api.get(`/api/sessions/${id}`).expect(200);
    expect(session.body).toMatchObject({ finalize_status: 'running', finalize_phase: 'tasks' });
  }, 60_000);
});

describe('the sample landing line', () => {
  it('waits to land straight from QA, with one entry that names the sessions ahead', async () => {
    const projectId = `preview-landing-${Date.now()}`;
    await seedPreviewFixture({ request, cwd: '/tmp', projectId });
    await seedFixtureLandingRuns({ request, projectId });

    const { id } = getDb()
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), 'Fit two more cards per column') as { id: string };
    const session = await api.get(`/api/sessions/${id}`).expect(200);
    expect(session.body).toMatchObject({
      state: 'waiting_to_land',
      finalize_status: 'running',
      finalize_phase: 'waiting_to_land',
    });

    const entries = getDb()
      .prepare(
        `SELECT id FROM messages WHERE session_id = ? AND metadata LIKE '%"finalize_landing_wait"%'`,
      )
      .all(id) as Array<{ id: string }>;
    expect(entries).toHaveLength(1);
    const ahead = await api
      .get(`/api/sessions/${id}/finalize/landing-waits/${entries[0].id}`)
      .expect(200);
    expect(ahead.body.hidden).toBe(0);
    expect(ahead.body.runs.map((r: { name: string }) => r.name)).toEqual([
      'Raise the card limit per column',
      'Fit one more card per column',
    ]);

    // The same from an Orchestrate chat, whose rail lists the sessions it started.
    const chat = getDb()
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), 'Coordinate the title limits') as { id: string };
    expect((await api.get(`/api/sessions/${chat.id}`).expect(200)).body.session_mode).toBe(
      'orchestrate',
    );
    const spawned = await api.get(`/api/sessions/${chat.id}/spawned`).expect(200);
    const states = Object.fromEntries(
      spawned.body.sessions.map((s: { name: string; state: string }) => [s.name, s.state]),
    );
    expect(states).toEqual({
      'Limit card titles to 60 characters': 'running_tests',
      'Limit epic names to 60 characters': 'waiting_to_land',
    });
  }, 60_000);
});
