import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from './db.js';
import { getOrCreateBoard } from './routes/board.js';
import {
  cancelQaRun,
  completeQaRunIfCovered,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from './qa-status.js';
import { fileQaFindingCards, QA_FINDING_LABEL } from './qa-findings.js';
import { launchQaRun } from './qa-run-launch.js';
import { recordContextTurn, recordReportedContext } from './session-context-usage.js';
import {
  __testResetReleaseSweeps,
  enforceReleaseSweepBudget,
  getReleaseSweep,
  initReleaseSweeps,
  listReleaseSweeps,
  noteReleaseSweepRunEnded,
  observeBroadcastForReleaseSweep,
  planReleaseSweepFeatures,
  reconcileReleaseSweepsOnBoot,
  releaseSweepDeploymentFor,
  startManualReleaseSweep,
  startReleaseSweep,
  updateReleaseSweepSettings,
  type ReleaseSweepDeps,
  type ReleaseSweepRow,
} from './qa-release-sweep.js';
import type { FeatureEntry } from '../shared/utils/featureMap.js';
import type { Agent, KanbanCardRow, Project, QaVerdict } from './types.js';

// The deploy trigger and the browser-driving QA session are both mocked: the
// launch stands in for the session by queueing the run and binding a session
// row, and no CLI or browser ever starts.
vi.mock('./qa-run-launch.js', () => ({
  launchQaRun: vi.fn(),
  isQaRunLaunchInFlight: () => false,
}));

const PROJECT = 'qa-sweep-proj';
const root = mkdtempSync(path.join(tmpdir(), 'ah-qa-sweep-cwd-'));
const project: Project = {
  id: PROJECT,
  name: 'QA Sweep',
  cwd: root,
  ahw: `${root}-ahw`,
  agents: [
    { id: 'qs-qa', name: 'QA', role: 'qa' } as Agent,
    { id: 'qs-dev', name: 'Dev', role: 'dev', engine: 'claude-code' } as Agent,
  ],
};

const FEATURES_YAML = `version: 1
features:
  - id: kanban-board
    name: Kanban board
    route: /board
    steps: [Open the board]
    proof: [Columns render]
  - id: settings
    name: Settings
    route: /settings
    steps: [Open settings]
    proof: [Settings page loads]
  - id: wiki
    name: Wiki
    route: /wiki
    steps: [Open the wiki]
    proof: [Pages list renders]
  - id: notes
    name: Notes
    route: /notes
    steps: [Open notes]
    proof: [Notes list renders]
`;

const broadcast = vi.fn();
const handleCancel = vi.fn();
let deps: ReleaseSweepDeps;

function feature(id: string, proof: string[] = ['It works']): FeatureEntry {
  return {
    id,
    name: id,
    aliases: [],
    description: null,
    route: `/${id}`,
    steps: ['Open it'],
    proof,
    paths: [],
  };
}

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-sweep-')));
  mkdirSync(path.join(root, '.agent-hub'), { recursive: true });
  writeFileSync(path.join(root, '.agent-hub', 'features.yaml'), FEATURES_YAML);
  deps = {
    stmts: getStmts(),
    config: { dataDir: '/tmp/qa-sweep-data', engineValidModels: {} },
    findProject: (id: string) => (id === PROJECT ? project : null),
    findAgent: (id: string) => {
      const agent = project.agents!.find((a) => a.id === id);
      return agent ? { agent, project } : null;
    },
    handleChat: vi.fn(async () => {}),
    handleCancel,
    broadcast,
  } as unknown as ReleaseSweepDeps;
  getOrCreateBoard(getStmts(), PROJECT);
});

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM qa_release_sweeps');
  db.exec('DELETE FROM qa_release_sweep_targets');
  db.exec('DELETE FROM qa_release_sweep_settings');
  db.exec('DELETE FROM qa_plans');
  db.exec('DELETE FROM kanban_card_comments');
  db.exec(`DELETE FROM kanban_cards WHERE labels = '${QA_FINDING_LABEL}'`);
  broadcast.mockClear();
  handleCancel.mockClear();
  vi.mocked(launchQaRun).mockReset();
  vi.mocked(launchQaRun).mockImplementation(async (_deps, plan, opts) => {
    const s = getStmts();
    const { run } = startQaRun(plan.id, { scope: opts.scope, startedBy: opts.startedBy });
    opts.onRunCreated?.(run);
    const sessionId = randomUUID();
    s.createSession.run(
      sessionId,
      'qs-qa',
      `[QA run] ${plan.title}`,
      'claude-code',
      'sonnet',
      0,
      0,
      1,
    );
    s.setQaRunSession.run(sessionId, run.id);
    markQaRunRunning(run.id);
    return {
      ok: true,
      plan: s.getQaPlan.get(plan.id)!,
      run: s.getQaRun.get(run.id)!,
      sessionId,
      agentId: 'qs-qa',
    };
  });
  updateReleaseSweepSettings(PROJECT, {
    targets: [{ environment: 'staging', enabled: true, targetUrl: 'https://staging.example.com' }],
  });
});

afterEach(() => {
  __testResetReleaseSweeps();
});

let deployCounter = 0;
function deployment(environment = 'staging') {
  deployCounter += 1;
  return {
    id: `dep-${deployCounter}-${randomUUID()}`,
    project_id: PROJECT,
    environment,
    ref: `abc${deployCounter}`,
    triggered_by: 'user-1',
  };
}

async function startedSweep(): Promise<ReleaseSweepRow> {
  const row = await startReleaseSweep(deps, deployment());
  expect(row?.error ?? null).toBeNull();
  expect(row?.status).toBe('running');
  return row!;
}

/** Record a verdict per feature id and let the run finish when covered. */
function record(sweep: ReleaseSweepRow, verdicts: Record<string, QaVerdict>) {
  const s = getStmts();
  for (const c of s.listQaCasesByPlan.all(sweep.plan_id!)) {
    const verdict = verdicts[c.feature_id!];
    if (!verdict) continue;
    recordQaResult(sweep.run_id!, c.id, { verdict, actual: `${c.feature_id} ${verdict}` });
  }
  return completeQaRunIfCovered(sweep.run_id!);
}

describe('planReleaseSweepFeatures', () => {
  it('keeps map order, skips features without proof, and caps the rest', () => {
    const plan = planReleaseSweepFeatures(
      [feature('a'), feature('b', []), feature('c'), feature('d')],
      2,
    );
    expect(plan.included.map((f) => f.id)).toEqual(['a', 'c']);
    expect(plan.skipped).toEqual([
      { featureId: 'b', name: 'b', reason: 'no_proof' },
      { featureId: 'd', name: 'd', reason: 'feature_cap' },
    ]);
  });
});

describe('releaseSweepDeploymentFor', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const base = {
    id: 'd1',
    project_id: PROJECT,
    environment: 'staging',
    ref: 'abc',
    triggered_by: null,
    status: 'success',
    completed_at: '2026-11-30 11:55:00',
  };

  it('reads a fresh successful deployment', () => {
    expect(
      releaseSweepDeploymentFor({ type: 'deployment_update', deployment: base }, now),
    ).toMatchObject({ id: 'd1', environment: 'staging', ref: 'abc' });
  });

  it('ignores other statuses, other events, and stale replays', () => {
    expect(
      releaseSweepDeploymentFor(
        { type: 'deployment_update', deployment: { ...base, status: 'running' } },
        now,
      ),
    ).toBeNull();
    expect(releaseSweepDeploymentFor({ type: 'kanban_update', deployment: base }, now)).toBeNull();
    expect(
      releaseSweepDeploymentFor(
        { type: 'deployment_update', deployment: { ...base, completed_at: '2026-11-30 09:00:00' } },
        now,
      ),
    ).toBeNull();
  });
});

describe('startReleaseSweep', () => {
  it('generates an approved, hidden sweep plan from the feature map and launches it without a person', async () => {
    const sweep = await startedSweep();
    const s = getStmts();
    const plan = s.getQaPlan.get(sweep.plan_id!)!;
    expect(plan.kind).toBe('release_sweep');
    expect(plan.approved_at).not.toBeNull();
    expect(plan.approved_by).toBeNull();
    expect(plan.deploy_environment).toBe('staging');
    expect(plan.target_url).toBe('https://staging.example.com');
    expect(plan.auto_fix).toBe(0);
    expect(plan.auto_rerun).toBe(0);
    const cases = s.listQaCasesByPlan.all(plan.id);
    expect(cases.map((c) => c.feature_id)).toEqual(['kanban-board', 'settings', 'wiki', 'notes']);
    expect(cases[0]).toMatchObject({
      title: 'Kanban board',
      steps: '1. Open /board\n2. Open the board',
      expected: '- Columns render',
    });
    // Hidden from the human plan list.
    expect(s.listQaPlansByProject.all(PROJECT)).toEqual([]);

    const launch = vi.mocked(launchQaRun).mock.calls[0]!;
    expect(launch[2]).toMatchObject({ scope: 'full', startedBy: null, ownerUserId: 'user-1' });
    expect(launch[2].seedNote).toContain('release sweep');
    expect(launch[2].seedNote).toContain('screenshot per feature');
  });

  it('applies the feature cap and reports capped and unprovable features as skipped', async () => {
    updateReleaseSweepSettings(PROJECT, { featureCap: 2 });
    const sweep = await startedSweep();
    const view = getReleaseSweep(PROJECT, sweep.id)!;
    expect(view.featureTotal).toBe(4);
    expect(view.features.map((f) => f.featureId)).toEqual(['kanban-board', 'settings']);
    expect(view.skipped).toEqual([
      { featureId: 'wiki', name: 'Wiki', reason: 'feature_cap' },
      { featureId: 'notes', name: 'Notes', reason: 'feature_cap' },
    ]);
  });

  it('does nothing for an environment that is not opted in, and starts once per deployment', async () => {
    expect(await startReleaseSweep(deps, deployment('production'))).toBeNull();
    updateReleaseSweepSettings(PROJECT, {
      targets: [
        { environment: 'staging', enabled: false, targetUrl: 'https://staging.example.com' },
      ],
    });
    expect(await startReleaseSweep(deps, deployment())).toBeNull();
    updateReleaseSweepSettings(PROJECT, {
      targets: [
        { environment: 'staging', enabled: true, targetUrl: 'https://staging.example.com' },
      ],
    });
    const d = deployment();
    expect(await startReleaseSweep(deps, d)).not.toBeNull();
    expect(await startReleaseSweep(deps, d)).toBeNull();
    expect(listReleaseSweeps(PROJECT)).toHaveLength(1);
    expect(launchQaRun).toHaveBeenCalledTimes(1);
  });

  it('refuses to run on a QA engine that does not report per-step token usage', async () => {
    const qa = project.agents![0]!;
    qa.engine = 'cursor-agent';
    try {
      const row = await startReleaseSweep(deps, deployment());
      expect(row?.status).toBe('failed');
      expect(row?.error).toMatch(/cursor-agent.*token budget cannot be enforced/);
      expect(launchQaRun).not.toHaveBeenCalled();
    } finally {
      qa.engine = undefined as unknown as string;
    }
  });

  it('records a failed sweep when the run cannot launch', async () => {
    vi.mocked(launchQaRun).mockResolvedValueOnce({
      ok: false,
      status: 409,
      code: 'target_unreachable',
      error: 'target is down',
    });
    const row = await startReleaseSweep(deps, deployment());
    expect(row).toMatchObject({ status: 'failed', error: 'target is down' });
  });
});

describe('startManualReleaseSweep', () => {
  it('refuses a manual start while a sweep of that environment runs, so a sweep cannot start itself', async () => {
    const sweep = await startedSweep();
    // What a sweep's QA agent would hit by clicking "Run now" on the deployed app.
    await expect(startManualReleaseSweep(deps, PROJECT, 'staging', 'user-1')).rejects.toMatchObject(
      {
        status: 409,
        code: 'sweep_running',
      },
    );
    expect(launchQaRun).toHaveBeenCalledTimes(1);
    expect(listReleaseSweeps(PROJECT)).toHaveLength(1);

    record(sweep, { 'kanban-board': 'pass', settings: 'pass', wiki: 'pass', notes: 'pass' });
    noteReleaseSweepRunEnded(deps, sweep.run_id!);
    const next = await startManualReleaseSweep(deps, PROJECT, 'staging', 'user-1');
    expect(next.status).toBe('running');
    expect(next.deployment_id).toMatch(/^manual-/);
    expect(launchQaRun).toHaveBeenCalledTimes(2);
  });
});

describe('reconcileReleaseSweepsOnBoot', () => {
  /** A sweep row as a process that died mid-launch left it: running, no run. */
  function abandonedLaunch(environment: string): string {
    const id = randomUUID();
    getDb()
      .prepare(
        `INSERT INTO qa_release_sweeps
           (id, project_id, environment, deployment_id, target_url, feature_cap, token_budget)
         VALUES (?, ?, ?, ?, 'https://staging.example.com', 20, 3000000)`,
      )
      .run(id, PROJECT, environment, `dep-${id}`);
    return id;
  }

  it('fails a sweep the previous process left running with no run, so Run now works again', async () => {
    const id = abandonedLaunch('staging');
    await expect(startManualReleaseSweep(deps, PROJECT, 'staging', null)).rejects.toMatchObject({
      code: 'sweep_running',
    });

    expect(reconcileReleaseSweepsOnBoot(deps)).toEqual([
      { sweepId: id, outcome: 'launch_abandoned' },
    ]);
    expect(getReleaseSweep(PROJECT, id)).toMatchObject({
      status: 'failed',
      error: "The server restarted before the sweep's QA run launched.",
    });
    expect((await startManualReleaseSweep(deps, PROJECT, 'staging', null)).status).toBe('running');
  });

  it('finishes a running run, closes an ended one, and cancels a queued one', async () => {
    const running = await startedSweep();
    recordQaResult(running.run_id!, getStmts().listQaCasesByPlan.all(running.plan_id!)[0]!.id, {
      verdict: 'fail',
      actual: 'broken',
    });

    const ended = await startedSweep();
    record(ended, { 'kanban-board': 'pass', settings: 'pass', wiki: 'pass', notes: 'pass' });

    const queued = await startedSweep();
    getDb().prepare(`UPDATE qa_runs SET status = 'queued' WHERE id = ?`).run(queued.run_id);

    const outcomes = new Map(reconcileReleaseSweepsOnBoot(deps).map((o) => [o.sweepId, o.outcome]));
    expect(outcomes.get(running.id)).toBe('run_finished');
    expect(outcomes.get(ended.id)).toBe('run_ended');
    expect(outcomes.get(queued.id)).toBe('run_cancelled');

    const r = getReleaseSweep(PROJECT, running.id)!;
    expect(r.status).toBe('finished');
    expect(getStmts().getQaRun.get(running.run_id!)!.status).toBe('failed');
    expect(r.counts).toMatchObject({ checked: 1, failed: 1, skipped: 3 });
    expect(r.skipped.map((x) => x.reason)).toEqual(['not_reached', 'not_reached', 'not_reached']);
    expect(getReleaseSweep(PROJECT, ended.id)!.status).toBe('finished');
    expect(getReleaseSweep(PROJECT, queued.id)!.status).toBe('cancelled');
    expect(reconcileReleaseSweepsOnBoot(deps)).toEqual([]);
  });
});

describe('deploy trigger', () => {
  it('starts a sweep when a successful deploy to an opted-in environment is broadcast', async () => {
    initReleaseSweeps(deps);
    const d = deployment();
    const deploymentRow = { ...d, status: 'success', completed_at: new Date().toISOString() };
    observeBroadcastForReleaseSweep({
      type: 'deployment_update',
      projectId: PROJECT,
      deployment: { ...deploymentRow, status: 'running' },
    });
    observeBroadcastForReleaseSweep({
      type: 'deployment_update',
      projectId: PROJECT,
      deployment: deploymentRow,
    });
    await vi.waitFor(() => expect(listReleaseSweeps(PROJECT)[0]?.runId).toBeTruthy());
    const [sweep] = listReleaseSweeps(PROJECT);
    expect(sweep).toMatchObject({ deploymentId: d.id, environment: 'staging', status: 'running' });
  });
});

describe('sweep summary and findings', () => {
  it('summarizes checked, passed, failed, and skipped once the run finishes', async () => {
    const sweep = await startedSweep();
    const finished = record(sweep, {
      'kanban-board': 'pass',
      settings: 'fail',
      wiki: 'blocked',
      notes: 'pass',
    });
    expect(finished?.status).toBe('failed');
    noteReleaseSweepRunEnded(deps, sweep.run_id!);
    const view = getReleaseSweep(PROJECT, sweep.id)!;
    expect(view.status).toBe('finished');
    expect(view.counts).toEqual({ checked: 3, passed: 2, failed: 1, skipped: 1 });
    expect(view.skipped).toEqual([
      { featureId: 'wiki', name: 'Wiki', reason: 'blocked', detail: 'wiki blocked' },
    ]);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qa_update', action: 'sweep_finished', sweepId: sweep.id }),
    );
  });

  it('files one card per failing feature and comments on it, not a duplicate, when the next sweep fails it again', async () => {
    const first = await startedSweep();
    record(first, { 'kanban-board': 'pass', settings: 'fail', wiki: 'pass', notes: 'pass' });
    const filed = await fileQaFindingCards(deps, first.run_id!);
    expect(filed).toEqual([expect.objectContaining({ action: 'filed', sessionId: null })]);
    const cardId = (filed[0] as { cardId: string }).cardId;
    const card = getStmts().getKanbanCard.get(cardId) as KanbanCardRow;
    expect(card.title).toBe('QA: Settings (staging)');
    expect(card.labels).toBe(QA_FINDING_LABEL);
    expect(card.description).toContain('release sweep after a deploy to **staging**');
    expect(card.description).toContain('## Steps');
    // Auto-fix is off by default: nothing was assigned.
    expect(card.assignee).toBeNull();
    noteReleaseSweepRunEnded(deps, first.run_id!);

    const second = await startedSweep();
    record(second, {
      'kanban-board': 'pass',
      settings: 'needs_change',
      wiki: 'pass',
      notes: 'pass',
    });
    const again = await fileQaFindingCards(deps, second.run_id!);
    expect(again).toEqual([expect.objectContaining({ action: 'commented', cardId })]);
    const comments = getStmts().getKanbanCardComments.all(cardId) as Array<{ content: string }>;
    expect(comments.at(-1)!.content).toContain('latest deploy to staging');
    expect(comments.at(-1)!.content).toContain('**Screenshots:**');
  });

  it('does not reuse a card filed for the same feature on another environment', async () => {
    const first = await startedSweep();
    record(first, { 'kanban-board': 'pass', settings: 'fail', wiki: 'pass', notes: 'pass' });
    await fileQaFindingCards(deps, first.run_id!);
    updateReleaseSweepSettings(PROJECT, {
      targets: [{ environment: 'production', enabled: true, targetUrl: 'https://example.com' }],
    });
    const prod = (await startReleaseSweep(deps, deployment('production')))!;
    record(prod, { 'kanban-board': 'pass', settings: 'fail', wiki: 'pass', notes: 'pass' });
    const filed = await fileQaFindingCards(deps, prod.run_id!);
    expect(filed).toEqual([expect.objectContaining({ action: 'filed' })]);
  });

  it('copies the project auto-fix toggle onto the sweep plan', async () => {
    updateReleaseSweepSettings(PROJECT, { autoFix: true });
    const sweep = await startedSweep();
    expect(getStmts().getQaPlan.get(sweep.plan_id!)!.auto_fix).toBe(1);
  });
});

describe('token budget', () => {
  it('stops the run once the session spends the budget and reports unreached features', async () => {
    updateReleaseSweepSettings(PROJECT, { tokenBudget: 100_000 });
    const sweep = await startedSweep();
    const run = getStmts().getQaRun.get(sweep.run_id!)!;
    const cases = getStmts().listQaCasesByPlan.all(sweep.plan_id!);
    recordQaResult(run.id, cases[0]!.id, { verdict: 'pass', actual: 'ok' });

    recordContextTurn(getDb(), run.session_id!, {
      engine: 'claude-code',
      model: null,
      systemPrompt: '',
      userTurn: 'seed',
      freshEngineSession: true,
    });
    recordReportedContext(getDb(), run.session_id!, 40_000);
    expect(enforceReleaseSweepBudget(deps, run.id)).toBe(false);
    recordReportedContext(getDb(), run.session_id!, 70_000);
    expect(enforceReleaseSweepBudget(deps, run.id)).toBe(true);

    expect(handleCancel).toHaveBeenCalledWith(run.session_id);
    const view = getReleaseSweep(PROJECT, sweep.id)!;
    expect(view.status).toBe('finished');
    expect(view.budgetExhausted).toBe(true);
    expect(view.tokensUsed).toBe(110_000);
    expect(view.counts).toMatchObject({ checked: 1, passed: 1, skipped: 3 });
    expect(view.skipped.map((x) => [x.featureId, x.reason])).toEqual([
      ['settings', 'token_budget'],
      ['wiki', 'token_budget'],
      ['notes', 'token_budget'],
    ]);
  });
});

describe('a run that settles before its launcher returns', () => {
  it('links the run before dispatch and applies the budget the agent already spent', async () => {
    updateReleaseSweepSettings(PROJECT, { tokenBudget: 100_000 });
    vi.mocked(launchQaRun).mockImplementationOnce(async (_deps, plan, opts) => {
      const s = getStmts();
      const { run } = startQaRun(plan.id, { scope: opts.scope, startedBy: opts.startedBy });
      opts.onRunCreated?.(run);
      // The agent runs (and spends past the budget) while the launcher settles.
      const linked = getDb()
        .prepare('SELECT id FROM qa_release_sweeps WHERE run_id = ?')
        .get(run.id);
      expect(linked).toBeTruthy();
      const sessionId = randomUUID();
      s.createSession.run(sessionId, 'qs-qa', 'x', 'claude-code', 'sonnet', 0, 0, 1);
      s.setQaRunSession.run(sessionId, run.id);
      markQaRunRunning(run.id);
      recordContextTurn(getDb(), sessionId, {
        engine: 'claude-code',
        model: null,
        systemPrompt: '',
        userTurn: 'seed',
        freshEngineSession: true,
      });
      recordReportedContext(getDb(), sessionId, 150_000);
      return {
        ok: true,
        plan: s.getQaPlan.get(plan.id)!,
        run: s.getQaRun.get(run.id)!,
        sessionId,
        agentId: 'qs-qa',
      };
    });
    const row = await startReleaseSweep(deps, deployment());
    const view = getReleaseSweep(PROJECT, row!.id)!;
    expect(view).toMatchObject({ status: 'finished', budgetExhausted: true, tokensUsed: 150_000 });
    expect(handleCancel).toHaveBeenCalled();
  });

  it('closes the sweep when the run ended before the launcher returned', async () => {
    vi.mocked(launchQaRun).mockImplementationOnce(async (_deps, plan, opts) => {
      const s = getStmts();
      const { run } = startQaRun(plan.id, { scope: opts.scope, startedBy: opts.startedBy });
      opts.onRunCreated?.(run);
      const sessionId = randomUUID();
      s.createSession.run(sessionId, 'qs-qa', 'x', 'claude-code', 'sonnet', 0, 0, 1);
      s.setQaRunSession.run(sessionId, run.id);
      markQaRunRunning(run.id);
      cancelQaRun(run.id);
      return {
        ok: true,
        plan: s.getQaPlan.get(plan.id)!,
        run: s.getQaRun.get(run.id)!,
        sessionId,
        agentId: 'qs-qa',
      };
    });
    const row = await startReleaseSweep(deps, deployment());
    expect(row?.status).toBe('cancelled');
    // Run now is not blocked by a sweep left running.
    await startedSweep();
  });
});

describe('token budget while the agent works', () => {
  it('stops the run on a model step that spends the budget, before any result or turn end', async () => {
    initReleaseSweeps(deps);
    updateReleaseSweepSettings(PROJECT, { tokenBudget: 100_000 });
    const sweep = await startedSweep();
    const run = getStmts().getQaRun.get(sweep.run_id!)!;
    recordContextTurn(getDb(), run.session_id!, {
      engine: 'claude-code',
      model: null,
      systemPrompt: '',
      userTurn: 'seed',
      freshEngineSession: true,
    });
    // Navigation steps on the first feature: equal sizes, distinct requests.
    for (const id of ['msg_1', 'msg_2', 'msg_3']) {
      recordReportedContext(getDb(), run.session_id!, 30_000, new Date(), id);
    }
    await new Promise((r) => setImmediate(r));
    expect(getStmts().getQaRun.get(run.id)!.status).toBe('running');

    recordReportedContext(getDb(), run.session_id!, 30_000, new Date(), 'msg_4');
    await vi.waitFor(() => expect(getStmts().getQaRun.get(run.id)!.status).toBe('failed'));
    expect(handleCancel).toHaveBeenCalledWith(run.session_id);
    const view = getReleaseSweep(PROJECT, sweep.id)!;
    expect(view).toMatchObject({ status: 'finished', budgetExhausted: true, tokensUsed: 120_000 });
    expect(view.counts).toMatchObject({ checked: 0, skipped: 4 });
    expect(view.skipped.every((x) => x.reason === 'token_budget')).toBe(true);
  });
});

describe('updateReleaseSweepSettings', () => {
  it('defaults auto-fix off and refuses enabling an environment without a URL', () => {
    getDb().exec('DELETE FROM qa_release_sweep_settings');
    expect(updateReleaseSweepSettings(PROJECT, {}).autoFix).toBe(false);
    expect(() =>
      updateReleaseSweepSettings(PROJECT, {
        targets: [{ environment: 'dev', enabled: true, targetUrl: '' }],
      }),
    ).toThrow(/target URL/);
    expect(() => updateReleaseSweepSettings(PROJECT, { featureCap: 0 })).toThrow(/featureCap/);
  });
});
