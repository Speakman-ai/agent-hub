/** The `pipeline` object of GET /api/projects/:projectId/stats/pipeline, from stored rows. */
import '../test/setup.js';
import type supertest from 'supertest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertApprovalRequest, settleApprovalRequest } from '../approvals-store.js';
import {
  approveAcceptanceCases,
  editAcceptanceCases,
  markAcceptanceCasesNotNeeded,
} from '../card-acceptance-cases.js';
import { generateJwtSecret, reloadAuthRecord, saveAuthRecord } from '../auth-store.js';
import config from '../config.js';
import { getDb } from '../db.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import {
  addPipelineChange,
  addPipelineDefect,
  type PipelineChange,
  type PipelineRun,
} from '../preview-fixture/pipeline-metrics.js';
import { buildPollerRunPrompt } from '../session-pollers/session-poller-scheduler.js';
import { getRequest } from '../test/helpers.js';
import { createUser } from '../users-store.js';
import type { RouteDeps } from '../types.js';
import type {
  PipelineItems,
  PipelineMetrics,
  PipelineStatsWithMetrics,
} from '../../shared/utils/pipelineMetrics.js';

const DAY = 24 * 60 * 60 * 1000;
const MARCH = 'since=2026-03-01&until=2026-04-01';
const march = (day: number, hour = 12) => Date.UTC(2026, 2, day, hour);

let request: supertest.Agent;
let deps: RouteDeps;
let projectId: string;
let agentId: string;
let number: number;

beforeAll(async () => {
  request = await getRequest();
  deps = (await import('../index.js')).routeDeps;
}, 60_000);

beforeEach(async () => {
  projectId = `pipeline-${randomUUID().slice(0, 8)}`;
  agentId = `${projectId}-dev`;
  number = 0;
  await request
    .post('/api/projects')
    .send({ id: projectId, name: projectId, cwd: '/tmp', color: '#3B82F6' })
    .expect(201);
  await addAgent('dev');
  await request.get(`/api/projects/${projectId}/board`).expect(200);
});

const addAgent = (key: string) =>
  request
    .post('/api/agents')
    .send({ id: `${projectId}-${key}`, projectId, name: key, engine: 'claude-code' })
    .expect(201);

/** One merged card per run list, in March 2026. */
function change(runs: PipelineRun[] = [{}], more: Partial<PipelineChange> = {}) {
  number += 1;
  return addPipelineChange({
    ...{ projectId, agentId, number, title: `Change ${number}`, mergedAt: march(10), runs },
    ...more,
  });
}
const times = (n: number, add: (i: number) => void) => Array.from({ length: n }, (_, i) => add(i));

async function stats(query = MARCH): Promise<PipelineStatsWithMetrics> {
  const res = await request
    .get(`/api/projects/${projectId}/stats/pipeline?months=24&${query}`)
    .expect(200);
  return res.body as PipelineStatsWithMetrics;
}
const pipeline = async (query?: string): Promise<PipelineMetrics> => (await stats(query)).pipeline;

describe('the fields from before', () => {
  it('stay as they were, whatever the window of the pipeline', async () => {
    const at = Date.now() - 1000;
    change([{ review: ['changes_requested', 'approved'] }], { mergedAt: at });
    change([{ review: ['approved'] }], { mergedAt: at });
    change([{ status: 'infra_error', failure: 'runner_lost' }], { mergedAt: null, endedAt: at });
    const before = {
      months: 24,
      since: expect.stringMatching(/^\d{4}-\d{2}-01$/),
      commits: {
        ...{ default_branch: null, history_available: false },
        ...{ total: 0, agent: 0, unmarked: 0, automation: 0 },
      },
      pull_requests: { merged: 2, closed_unmerged: 0 },
      review: {
        ...{ sessions: 2, first_round_approved: 1 },
        ...{ rounds: 3, changes_requested_rounds: 1 },
      },
      finalize: {
        ...{ runs: 3, infra_error: 1, timed_out: 0 },
        top_infra_reasons: [{ reason: 'runner_lost', count: 1 }],
      },
    };
    for (const query of ['', MARCH, 'bucket=day&since=2026-03-01&until=2026-03-05']) {
      const { pipeline: added, ...rest } = await stats(query);
      expect(rest).toEqual(before);
      expect(added).toBeDefined();
    }
  });
});

describe('the window', () => {
  it('covers the months of the page by default', async () => {
    const { since, pipeline: metrics } = await stats('');
    expect(metrics.window).toMatchObject({ bucket: 'month', min_sample: 5 });
    expect(metrics.window.since.slice(0, 10)).toBe(since);
    expect(metrics.series).toHaveLength(24);
  });

  it('refuses one it cannot read', async () => {
    for (const [query, error] of [
      ['since=soon', 'invalid_since'],
      ['bucket=hour', 'invalid_bucket'],
      ['since=2026-04-01&until=2026-03-01', 'empty_window'],
    ]) {
      const res = await request
        .get(`/api/projects/${projectId}/stats/pipeline?${query}`)
        .expect(400);
      expect(res.body).toEqual({ error });
    }
  });

  it('counts by the time of the merge, in total and per period', async () => {
    change([{ review: ['approved'] }], { mergedAt: march(1, 0) });
    times(5, (i) => change([{ review: [i ? 'approved' : 'rejected'] }], { mergedAt: march(9) }));
    change([{ review: ['approved'] }], { mergedAt: march(30) });
    // The window ends before this one.
    change([{ review: ['approved'] }], { mergedAt: march(32, 0) });
    const { overall, series } = await pipeline(`${MARCH}&bucket=week`);
    expect(overall.review_first_pass).toMatchObject({ numerator: 6, denominator: 7 });
    expect(series.map((p) => [p.start.slice(0, 10), p.merged_cards])).toEqual([
      ['2026-03-01', 1],
      ['2026-03-02', 0],
      ['2026-03-09', 5],
      ['2026-03-16', 0],
      ['2026-03-23', 0],
      ['2026-03-30', 1],
    ]);
    expect(series[2]!.review_first_pass).toMatchObject({ rate: 0.8, enough: true });
    expect(series[5]!.review_first_pass).toMatchObject({ rate: null, reason: 'not enough data' });
  });
});

describe('first-pass rates', () => {
  it('has no rate below five merged changes, and one from there on', async () => {
    times(4, () => change([{ review: ['approved'], checks: [{ lint: 'passed' }] }]));
    const few = (await pipeline()).overall;
    for (const figure of [few.review_first_pass, few.ci_first_pass]) {
      expect(figure).toMatchObject({
        ...{ rate: null, numerator: 4, denominator: 4 },
        ...{ enough: false, reason: 'not enough data' },
      });
    }
    change([{ review: ['changes_requested', 'approved'], checks: [{ lint: 'passed' }] }]);
    const enough = (await pipeline()).overall;
    expect(enough.review_first_pass).toMatchObject({ rate: 0.8, enough: true, reason: null });
    expect(enough.ci_first_pass).toMatchObject({ rate: 1, denominator: 5 });
  });

  it('takes the first review round over every run of the change', async () => {
    times(4, () => change([{ review: ['approved'] }]));
    // Rejected, fixed by hand, and finalized again: no link between the runs.
    change([{ status: 'failed', review: ['changes_requested'] }, { review: ['approved'] }]);
    change([{}]);
    const { overall } = await pipeline();
    expect(overall.review_first_pass).toMatchObject({
      ...{ rate: 0.8, numerator: 4, denominator: 5 },
      excluded: { not_reviewed: 1 },
    });
    expect(overall.unmerged_runs).toBe(0);
  });

  it('counts a check that failed, unless the change was not at fault', async () => {
    const [ok, bad] = [
      { lint: 'passed', tests: 'passed' },
      { lint: 'passed', tests: 'failed' },
    ] as const;
    change([{ checks: [ok] }]);
    // Passed on the same commit, on a recovered flake, and red on the default branch.
    change([{ checks: [bad, ok], commits: [1, 1] }]);
    change([{ checks: [bad, ok], flakes: ['tests'] }]);
    change([{ checks: [bad], inherited: ['tests'] }]);
    // Real failures: fixed in the run, and in a run started by hand.
    change([{ checks: [bad, ok] }]);
    change([{ status: 'failed', checks: [bad] }, { checks: [ok] }]);
    // A flake elsewhere excuses nothing.
    change([{ checks: [bad, ok], flakes: ['lint'] }]);
    // Without a history per round, the steps say it.
    change([{ steps: ['passed', 'passed'] }]);
    change([{ status: 'failed', steps: ['passed', 'failed'] }, { steps: ['passed'] }]);
    change([{ status: 'cancelled', steps: ['passed', 'failed'] }, { steps: ['passed'] }]);
    change([{ review: ['approved'] }]);
    const { ci_first_pass: ci } = (await pipeline()).overall;
    expect(ci).toMatchObject({
      ...{ rate: 0.6, numerator: 6, denominator: 10 },
      excluded: { infra_error: 0, no_checks: 1 },
    });
  });

  it('counts a failure that was fixed, although the job failed again without a reason', async () => {
    const [ok, bad] = [{ tests: 'passed' }, { tests: 'failed' }] as const;
    times(3, () => change([{ checks: [ok] }]));
    // Failed on the first commit, fixed in the second, where it was a flake once.
    change([{ checks: [bad, bad, ok], commits: [1, 2, 2], flakes: ['tests'] }]);
    change([{ checks: [bad, bad, ok], flakes: ['tests'] }]);
    // Fixed, and then broken by the default branch.
    change([{ checks: [bad, ok, bad], inherited: ['tests'] }]);
    // One flake over two rounds of the same commit.
    change([{ checks: [bad, bad, ok], commits: [1, 1, 2], flakes: ['tests'] }]);
    expect((await pipeline()).overall.ci_first_pass).toMatchObject({
      ...{ numerator: 4, denominator: 7 },
    });
  });

  it('leaves out changes whose checks the infrastructure ended', async () => {
    times(5, () => change([{ checks: [{ lint: 'passed' }] }]));
    const lost = { status: 'infra_error', failure: 'container_unavailable' };
    change([
      { ...lost, checks: [{ lint: 'failed' }] },
      { retry: true, checks: [{ lint: 'passed' }] },
    ]);
    // The disk was full before the first step.
    change([
      { ...lost, phase: 'tasks' },
      { retry: true, checks: [{ lint: 'passed' }] },
    ]);
    // Never got to the checks, so the retry is the first time they ran.
    change([
      { ...lost, phase: 'review' },
      { retry: true, checks: [{ lint: 'passed' }] },
    ]);
    expect((await pipeline()).overall.ci_first_pass).toMatchObject({
      ...{ rate: 1, numerator: 6, denominator: 6 },
      excluded: { infra_error: 2, no_checks: 0 },
    });
  });

  it('takes the first QA round, and leaves out changes QA did not judge', async () => {
    times(3, () => change([{ qa: [{ status: 'passed' }] }]));
    change([{ qa: [{ status: 'failed' }, { status: 'passed', fixRounds: 1 }] }]);
    // From before rounds were kept.
    change([{ qa: [{ status: 'passed', fixRounds: 1 }], newestQaUnsaved: true }]);
    change([{ qa: [{ status: 'nothing_to_test' }] }]);
    change([{ qa: [{ status: 'not_verified', reasonCode: 'timeout' }] }]);
    change([{ qa: [{ status: 'skipped', reasonCode: 'no_environment' }] }]);
    change([{}]);
    expect((await pipeline()).overall.qa_first_pass).toMatchObject({
      ...{ rate: 0.6, numerator: 3, denominator: 5 },
      excluded: { qa_off: 2, nothing_to_test: 1, not_verified: 1 },
    });
  });

  it('remembers a failed QA round when the next one was cut short', async () => {
    times(4, () => change([{ qa: [{ status: 'passed' }] }]));
    // The Hub restarted in the second round, and the retry passed.
    change([
      {
        ...{ status: 'infra_error', newestQaUnsaved: true },
        qa: [{ status: 'failed' }, { status: 'not_verified', reasonCode: 'in_progress' }],
      },
      { retry: true, qa: [{ status: 'passed' }] },
    ]);
    expect((await pipeline()).overall.qa_first_pass).toMatchObject({
      ...{ rate: 0.8, numerator: 4, denominator: 5 },
    });
  });

  it('counts runs that never merged apart, a run and its retries as one', async () => {
    times(5, () => change([{ review: ['approved'] }]));
    const never = { mergedAt: null, endedAt: march(12) };
    const rejected = { status: 'failed', review: ['changes_requested'] };
    change([rejected], never);
    change([{ status: 'infra_error' }, { ...rejected, retry: true }], never);
    change([rejected], { mergedAt: null, endedAt: march(40) });
    // Checks the default branch.
    change([{ status: 'failed', trigger: 'git_push' }], never);
    // Still open.
    change([{ status: 'ready_to_push' }], never);
    const { overall } = await pipeline();
    expect(overall).toMatchObject({ merged_cards: 5, merged_changes: 5, unmerged_runs: 2 });
    expect(overall.review_first_pass).toMatchObject({ rate: 1, denominator: 5 });
  });

  it('gives each merge of a card its own runs', async () => {
    const first = change([{ review: ['changes_requested'] }], { mergedAt: march(5) });
    change([{ review: ['approved'] }], { ...first, mergedAt: march(20) });
    const { overall } = await pipeline();
    expect(overall).toMatchObject({ merged_cards: 1, merged_changes: 2 });
    expect(overall.review_first_pass).toMatchObject({ numerator: 1, denominator: 2 });
  });
});

describe('human touches', () => {
  const poll = buildPollerRunPrompt(
    {
      ...{ task: 'Check dev', intervalMinutes: 30, durationMinutes: 0, runCount: 1, endsAt: null },
    } as Parameters<typeof buildPollerRunPrompt>[0],
    new Date(),
  );

  it('counts what people wrote after the request, and not what the Hub wrote', async () => {
    times(3, () => change([{}], { messages: ['Build it.'] }));
    change([{}], { messages: ['Build it.', 'Bigger.', poll, 'Blue.', 'And round.'] });
    const wake =
      'A background shell you started has finished. Agent Hub woke this session to hand you the results';
    const manager = '**Message from the epic manager** (epic "Shop"):\n\nGo on.';
    change([{}], { messages: ['Build it.', wake, manager, 'Thanks, one more thing.'] });
    expect((await pipeline()).overall.human_touches).toEqual({
      ...{ rate: 0.8, numerator: 4, denominator: 5, enough: true, reason: null },
      ...{ messages: 4, approvals: 0, median: 0, zero_touch_cards: 3, zero_touch_share: 0.6 },
      excluded: { no_session: 0, session_deleted: 0 },
    });
  });

  it('counts only marked messages where the project marks them', async () => {
    change([{}], {
      messages: [
        ...['Build it.', 'An agent wrote this.'],
        { content: 'A person wrote this.', metadata: '{"sentByPerson":true}' },
      ],
    });
    expect((await pipeline()).overall.human_touches.messages).toBe(2);
    const project = deps.findProject(projectId)!;
    project.autonomy = {} as NonNullable<typeof project.autonomy>;
    expect((await pipeline()).overall.human_touches.messages).toBe(1);
  });

  it('counts approvals of a person', async () => {
    const user = { by: 'user', userId: null } as const;
    const one = { title: 'It works', steps: 'Open it.', expected: 'It shows.', featureId: null };
    const target = (cardId: string) => ({ projectId, cardId });
    const approved = change();
    editAcceptanceCases({}, target(approved.cardId), { cases: [one] });
    approveAcceptanceCases({}, target(approved.cardId), { approver: user });
    const auto = change();
    editAcceptanceCases({}, target(auto.cardId), { cases: [one] });
    approveAcceptanceCases({}, target(auto.cardId), { approver: { by: 'auto' } });
    markAcceptanceCasesNotNeeded({}, target(change().cardId), {
      ...{ decider: user, reason: 'Only a text.' },
    });

    const asked = change();
    for (const [status, resolution] of [
      ['allowed', 'allow_once'],
      ['denied', 'deny'],
      ['allowed', 'auto_allowed'],
      ['denied', 'timeout'],
    ] as const) {
      const { id } = insertApprovalRequest({
        ...{ sessionId: asked.sessionId, userId: null, agentId, projectId, action: 'send' },
        ...{
          target: 'https://example.com',
          details: '',
          requestedAt: Date.now(),
          expiresAt: Date.now() + DAY,
        },
      } as Parameters<typeof insertApprovalRequest>[0]);
      settleApprovalRequest(id, { status, resolution });
    }

    const reviewed = change();
    const username = `ana-${projectId}`;
    getOrgsDb()
      .prepare(`INSERT INTO users (id, username, password_hash) VALUES (?, ?, 'x')`)
      .run(username, username);
    for (const [reviewer, state] of [
      [username, 'approved'],
      [username, 'commented'],
      ['Reviewer', 'approved'],
    ]) {
      getDb()
        .prepare(
          `INSERT INTO pull_request_reviews (id, project_id, pr_number, reviewer, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), projectId, number, reviewer, state, march(10));
    }
    expect(reviewed.prUrl).toMatch(new RegExp(`/${number}$`));
    expect((await pipeline()).overall.human_touches).toMatchObject({
      ...{ rate: 1, messages: 0, approvals: 5, median: 1, zero_touch_cards: 1 },
    });
  });

  describe('reviews sent to the review route', () => {
    const authFile = path.join(config.dataDir, 'auth.json');
    const signIn = (record: Parameters<typeof saveAuthRecord>[0] | null) => {
      if (record) saveAuthRecord(record);
      else rmSync(authFile, { force: true });
      reloadAuthRecord();
    };
    let before: string | null;
    beforeEach(() => {
      before = existsSync(authFile) ? readFileSync(authFile, 'utf8') : null;
      signIn(null);
    });
    afterEach(() => {
      rmSync(gitHostRepoPath(projectId), { recursive: true, force: true });
      signIn(null);
      if (before !== null) writeFileSync(authFile, before, { mode: 0o600 });
      reloadAuthRecord();
    });

    it('counts the approval of a person without an account', async () => {
      deps.findProject(projectId)!.gitHost = 'agenthub';
      execFileSync('git', ['init', '-q', '--bare', gitHostRepoPath(projectId)]);
      change();
      const url = `/api/projects/${projectId}/pulls/${number}/reviews`;
      const setStatus = getDb().prepare(
        'UPDATE pull_requests SET status = ? WHERE project_id = ? AND number = ?',
      );
      setStatus.run('open', projectId, number);
      await request.post(url).send({ state: 'approved' }).expect(201);
      await request.post(url).send({ state: 'approved', reviewer: 'Shop Reviewer' }).expect(201);
      setStatus.run('merged', projectId, number);
      expect((await pipeline()).overall.human_touches).toMatchObject({
        ...{ approvals: 1, zero_touch_cards: 0 },
      });

      // With accounts the same name is that of the global API key.
      const jwtSecret = generateJwtSecret();
      const owner = createUser({ username: `owner-${projectId}`, passwordHash: 'x' });
      createMembership(owner.id, getActiveOrgId(), 'Owner');
      signIn({ username: owner.username, passwordHash: 'x', jwtSecret, role: 'Owner' });
      const token = signJwt(owner.username, jwtSecret, {
        ...{ expiresInSec: 600, claims: { role: 'Owner', uid: owner.id } },
      });
      const res = await request
        .get(`/api/projects/${projectId}/stats/pipeline?${MARCH}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(res.body.pipeline.overall.human_touches.approvals).toBe(0);
    });
  });

  it('leaves out cards whose messages are gone', async () => {
    const gone = change([{}], { messages: ['Build it.', 'Bigger.'] });
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(gone.sessionId);
    change([{}], { messages: ['Build it.', 'Bigger.'] });
    expect((await pipeline()).overall.human_touches).toMatchObject({
      ...{ numerator: 1, denominator: 1, excluded: { no_session: 0, session_deleted: 1 } },
    });
  });
});

describe('escaped defects', () => {
  it('counts a defect once, by the merge of the card that caused it', async () => {
    const cards = Array.from({ length: 5 }, () => change());
    const later = change([{}], { mergedAt: march(35) });
    const link = { projectId, agentId, mergedAt: march(10), seenAt: march(12) };
    const defectId = addPipelineDefect({ ...link, cause: cards[0]! });
    addPipelineDefect({ ...link, cause: cards[1]!, defectId, confidence: 'high' });
    // Seen in April: still a defect of March.
    addPipelineDefect({ ...link, cause: cards[2]!, seenAt: march(33) });
    // A person was sure of this one.
    addPipelineDefect({ ...link, cause: cards[2]!, confidence: 'low', state: 'confirmed' });
    addPipelineDefect({ ...link, cause: cards[3]!, confidence: 'medium' });
    addPipelineDefect({ ...link, cause: cards[3]!, state: 'removed' });
    addPipelineDefect({ ...link, cause: cards[4]!, mergedAt: null });
    addPipelineDefect({ ...link, cause: later, mergedAt: march(35), seenAt: march(36) });
    const { overall, window } = await pipeline();
    expect(overall.escaped_defects).toEqual({
      ...{ rate: 0.6, numerator: 3, denominator: 5, enough: true, reason: null },
      ...{ cards_with_defects: 3, provisional: false },
    });
    expect(Date.parse(window.maturing_since)).toBeGreaterThan(march(32));
  });

  it('is provisional while merges are younger than 14 days', async () => {
    const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
    const { overall, series } = await pipeline(`since=${day(20)}&bucket=day`);
    expect(overall.escaped_defects.provisional).toBe(true);
    expect(series[0]!.escaped_defects.provisional).toBe(false);
    expect(series.at(-1)!.escaped_defects.provisional).toBe(true);
    const old = await pipeline(`since=${day(40)}&until=${day(16)}`);
    expect(old.overall.escaped_defects.provisional).toBe(false);
  });
});

describe('cost per card', () => {
  it('says why there is none', async () => {
    times(5, () => change());
    expect((await pipeline()).overall.cost_per_card).toEqual({
      ...{ rate: null, numerator: null, denominator: 0, enough: false, complete: false },
      ...{ reason: 'no cost data recorded', excluded: { no_cost_data: 5 } },
    });
  });

  it('is the mean over cards with a known cost', async () => {
    times(4, () => change([{}], { usd: [1, 2] }));
    const shared = change([{}], { usd: [3] });
    change([{}], { sessionId: shared.sessionId });
    change();
    const { cost_per_card: cost } = (await pipeline()).overall;
    // Two cards of one session: 4 x 3 + 3, over 6 cards.
    expect(cost).toMatchObject({ rate: 2.5, numerator: 15, denominator: 6, complete: true });
    expect(cost.excluded).toEqual({ no_cost_data: 1 });
    change([{}], { usd: [5, null] });
    expect((await pipeline()).overall.cost_per_card).toMatchObject({
      ...{ numerator: 20, denominator: 7, complete: false },
    });
  });
});

describe('per agent', () => {
  it('groups by the agent that built the change', async () => {
    await addAgent('web');
    const web = `${projectId}-web`;
    times(5, (i) =>
      change([{ review: [i ? 'approved' : 'changes_requested'] }], {
        ...{ messages: ['Build it.', 'Bigger.'], usd: [2] },
      }),
    );
    const slow = change([{ review: ['approved'] }], { agentId: web, usd: [9] });
    change([{ status: 'failed' }], { agentId: web, mergedAt: null, endedAt: march(9) });
    addPipelineDefect({
      ...{ projectId, agentId: web, cause: slow, mergedAt: march(10), seenAt: march(11) },
    });
    const { by_agent, overall } = await pipeline();
    expect(overall.merged_cards).toBe(6);
    expect(by_agent.map((a) => a.agent_id)).toEqual([agentId, web]);
    expect(by_agent[0]).toMatchObject({
      ...{ merged_cards: 5, unmerged_runs: 0, review_first_pass: { rate: 0.8 } },
      ...{ human_touches: { rate: 1 }, cost_per_card: { rate: 2 } },
      escaped_defects: { rate: 0, numerator: 0 },
    });
    expect(by_agent[1]).toMatchObject({
      ...{ merged_cards: 1, unmerged_runs: 1 },
      review_first_pass: { rate: null, numerator: 1, denominator: 1, enough: false },
      cost_per_card: { rate: null, numerator: 9 },
      escaped_defects: { rate: null, numerator: 1 },
    });
  });
});

describe('what is behind a figure', () => {
  const GREEN = { tests: 'passed' } as const;
  const RED = { tests: 'failed' } as const;
  async function items(figure: string, query = MARCH): Promise<PipelineItems> {
    const res = await request
      .get(`/api/projects/${projectId}/stats/pipeline/items?figure=${figure}&${query}`)
      .expect(200);
    return res.body as PipelineItems;
  }
  const cardIds = (list: PipelineItems) => list.items.map((item) => item.card.id);

  it('lists the changes that were not a first pass of the stage, with the run to blame', async () => {
    const rejected = change([{ review: ['changes_requested', 'approved'], checks: [GREEN] }]);
    const red = change(
      [
        { review: ['approved'], status: 'failed', checks: [GREEN], qa: [{ status: 'passed' }] },
        { review: ['approved'], checks: [RED, GREEN], qa: [{ status: 'passed' }] },
        { review: ['approved'], checks: [GREEN], qa: [{ status: 'passed' }] },
      ],
      { mergedAt: march(12) },
    );
    const bug = change([
      { status: 'infra_error', phase: 'review', qa: [{ status: 'skipped' }] },
      { qa: [{ status: 'failed' }, { status: 'passed', fixRounds: 1 }] },
    ]);
    change([{ review: ['changes_requested'] }], { mergedAt: march(40) });
    const { overall } = await pipeline();
    for (const [figure, expected, run] of [
      ['review_first_pass', rejected, 0],
      ['ci_first_pass', red, 1],
      ['qa_first_pass', bug, 1],
    ] as const) {
      const list = await items(figure);
      expect(list.total).toBe(overall[figure].denominator - overall[figure].numerator);
      expect(list.items).toEqual([
        expect.objectContaining({
          card: expect.objectContaining({ id: expected.cardId }),
          ...{ run_id: expected.runIds[run], pr_url: expected.prUrl, agent_id: agentId },
          session: { id: expected.sessionId, agent_id: agentId },
        }),
      ]);
    }
  });

  it('lists the cards with the most touches and the highest cost first', async () => {
    const few = change([{}], { messages: ['Build it.', 'Bigger.'], usd: [5] });
    const many = change([{}], { messages: ['Build it.', 'Bigger.', 'No, smaller.'], usd: [1, 2] });
    change([{}], { messages: ['Build it.'] });
    const touched = await items('human_touches');
    expect(cardIds(touched)).toEqual([many.cardId, few.cardId]);
    expect(touched.items[0]!.touches).toEqual({ messages: 2, approvals: 0 });
    const paid = await items('cost_per_card');
    expect(cardIds(paid)).toEqual([few.cardId, many.cardId]);
    expect(paid.items.map((item) => item.cost_usd)).toEqual([5, 3]);
    const first = await items('human_touches', `${MARCH}&limit=1`);
    expect(first).toMatchObject({ total: 2, items: [{ card: { id: many.cardId } }] });
  });

  it('has no session for a change whose session was deleted', async () => {
    const gone = change([{ review: ['changes_requested'] }]);
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(gone.sessionId);
    expect((await items('review_first_pass')).items).toMatchObject([
      { card: { id: gone.cardId }, session: null },
    ]);
  });

  it('lists the defects the figure counts, by the merge of their cause', async () => {
    const [one, two] = [change(), change()];
    const link = { projectId, agentId, mergedAt: march(10), seenAt: march(12) };
    const defectId = addPipelineDefect({ ...link, cause: one, title: 'Take it back' });
    addPipelineDefect({ ...link, cause: two, defectId, title: 'Take it back' });
    // Seen in April, merged in March.
    addPipelineDefect({ ...link, cause: two, seenAt: march(33), title: 'Seen late' });
    addPipelineDefect({ ...link, cause: two, confidence: 'medium' });
    addPipelineDefect({ ...link, cause: two, state: 'removed' });
    const list = await items('escaped_defects');
    expect(list.total).toBe((await pipeline()).overall.escaped_defects.numerator);
    expect(list.defects.map((d) => d.defect.title)).toEqual([
      ...['Seen late', 'Take it back', 'Take it back'],
    ]);
    expect(new Set(list.defects.map((d) => d.cause.cardId))).toEqual(
      new Set([one.cardId, two.cardId]),
    );
    const limited = await items('escaped_defects', `${MARCH}&limit=1`);
    expect(limited).toMatchObject({ total: 2, defects: [{ defect: { title: 'Seen late' } }] });
    expect((await items('escaped_defects', 'since=2026-04-01')).defects).toEqual([]);
  });

  it('can be cut to one agent, also an unknown one', async () => {
    await addAgent('web');
    const web = `${projectId}-web`;
    const rejected = { runs: [{ review: ['changes_requested'] }] };
    change(rejected.runs);
    const other = change(rejected.runs, { agentId: web });
    addPipelineDefect({
      ...{ projectId, agentId: web, cause: other, mergedAt: march(10), seenAt: march(11) },
    });
    expect(cardIds(await items('review_first_pass', `${MARCH}&agentId=${web}`))).toEqual([
      other.cardId,
    ]);
    expect((await items('review_first_pass')).total).toBe(2);
    expect((await items('review_first_pass', `${MARCH}&agentId=`)).total).toBe(0);
    expect((await items('escaped_defects', `${MARCH}&agentId=${web}`)).total).toBe(1);
    expect((await items('escaped_defects', `${MARCH}&agentId=${agentId}`)).total).toBe(0);
  });

  it('refuses what it cannot read', async () => {
    for (const [query, error] of [
      ['', 'invalid_figure'],
      ['figure=speed', 'invalid_figure'],
      ['figure=human_touches&limit=0', 'invalid_limit'],
      ['figure=human_touches&since=soon', 'invalid_since'],
    ]) {
      const res = await request
        .get(`/api/projects/${projectId}/stats/pipeline/items?${query}`)
        .expect(400);
      expect(res.body.error).toBe(error);
    }
    await request.get('/api/projects/nope/stats/pipeline/items?figure=human_touches').expect(404);
  });
});
