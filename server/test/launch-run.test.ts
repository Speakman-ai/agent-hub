/**
 * The launch of a self-running project, step by step, on the real board, the real start
 * of epics with its approval, and real setup records. The planning agent and the setup
 * agents are scripts, and hosting is a simulated platform: no engine, container or
 * network is used. What the real platform answers is in `launch-run-platform.test.ts`.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRequest } from './helpers.js';
import { autonomy } from './autonomy.js';
import { __resetApprovalWaitersForTests, answerApprovalRequest } from '../approval-requests.js';
import { cancelOrphanedApprovalRequests, getApprovalRequest } from '../approvals-store.js';
import { getDb, getStmts, initDb } from '../db.js';
import { ensureMergeTrigger, mergeTriggerFor } from '../deploy/production-merge-trigger.js';
import { getEpicManager } from '../epic-manager.js';
import {
  epicStart,
  pendingEpicStartApproval,
  setPendingEpicStartApproval,
} from '../epic-plan-approval.js';
import { startEpicAsAgent } from '../epic-session-planning.js';
import { BILLING_ITEM_IDS } from '../billing/billing-check-store.js';
import { saveStripeConnection } from '../billing/stripe-connection-store.js';
import { STRIPE_REFUSAL_FORMAT } from '../billing/stripe-refusal-line.js';
import { outreachStanding } from '../outreach-baseline.js';
import { OUTREACH_ITEM_IDS } from '../outreach-site-store.js';
import { launchItemMark } from '../launch-plan-items.js';
import { LAUNCH_EPIC_LIMITS } from '../launch-plan-prompt.js';
import { LAUNCH_SETUP_HOLD } from '../launch-run-epic.js';
import { REPOSITORY_LIMIT_MS } from '../launch-run-steps.js';
import {
  PLANNING_IDLE_MS,
  PLANNING_LIMIT_MS,
  __resetPlanningIdle,
} from '../unattended-epic-plan.js';
import { createLaunchRun, getLaunchRun, getLaunchStep } from '../launch-run-store.js';
import { VERIFY_LIMIT_MS } from '../launch-run-live.js';
import type { LaunchPlatform } from '../launch-run-platform.js';
import type { LaunchRunDeps } from '../launch-run-types.js';
import {
  LAUNCH_RETRY_MS,
  LAUNCH_RUN_TICK_MS,
  LAUNCH_TELL_AFTER_MS,
  createLaunchRunner,
  launchRunWire,
  retryLaunchRun,
} from '../launch-run.js';
import { createSpendRecorder } from '../spend-ledger.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { automaticWorkRefusal, registerAutomaticWorkCheck } from '../project-autonomy.js';
import type { ChatMessage, DeploymentRow, Project, RouteDeps } from '../types.js';
import { endUnattendedTurn, isUnattendedSession } from '../unattended-turn.js';
import { createUser } from '../users-store.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import {
  LAUNCH_FAILURES,
  LAUNCH_STEPS,
  type LaunchRunWire,
  type LaunchStepId,
} from '../../shared/utils/launchRun.js';
import type { SetupKind, SetupStopReason } from '../../shared/utils/setupRecord.js';
import type { SetupStatusItem } from '../../shared/utils/setupStatus.js';

let request: supertest.Agent;
let routeDeps: RouteDeps;
let owner: string;
let clock = Date.now();

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

beforeAll(async () => {
  request = await getRequest();
  routeDeps = (await import('../index.js')).routeDeps as RouteDeps;
  owner = createUser({
    username: `launch-${randomUUID()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(owner, getActiveOrgId(), 'Owner');
}, 60_000);

beforeEach(() => {
  clock = Date.now();
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetApprovalWaitersForTests();
  __resetPlanningIdle();
  // A runner looks at every launch there is.
  getDb().prepare('DELETE FROM launch_runs').run();
});

const ROW: Record<SetupKind, string> = {
  finalize: 'finalize_checks',
  dev_server: 'dev_server',
  qa: 'qa_readiness',
  replay: 'session_replay',
};

const TICKET = (marks: string[] = []) =>
  `Build it in src/app.ts.\n\n## Acceptance criteria\n\n${['It works', ...marks].join('\n')}`;
const FIRST = TICKET(['runnable_app', 'deploy_config', ...OUTREACH_ITEM_IDS].map(launchItemMark));

interface Plan {
  phases: Array<Array<{ title: string; description?: string; assignee?: string }>>;
  spec?: boolean;
  description?: string;
}
const GOOD: Plan = {
  phases: [
    [{ title: 'Skeleton', description: FIRST }],
    [{ title: 'Lists' }, { title: 'Sharing' }],
    [{ title: 'Landing page' }],
  ],
};

/** A project that is being launched, and everything around it. */
class World {
  id = `launch-${randomUUID().slice(0, 8)}`;
  project!: Project;
  runner!: ReturnType<typeof createLaunchRunner>;
  busy = new Set<string>();
  /** What the planning agent does with its turns, in order. The last one repeats. */
  planner: Array<(sessionId: string) => Promise<void> | void> = [(s) => this.plan(s)];
  planned: string[] = [];
  /** The planning turn that was started last. */
  turn: Promise<void> = Promise.resolve();
  setups: SetupKind[] = [];
  rows: Partial<Record<SetupKind, SetupStatusItem['state']>> = {};
  deploys: string[] = [];
  /** What an open page that follows the events is shown. */
  shown: LaunchRunWire[] = [];
  notices: Array<{ title: string; body: string; to: string[] }> = [];
  hosting: string | null = null;
  database = { state: 'none' as 'none' | 'waiting' | 'ready' | 'failed', failures: 0 };
  databasesMade = 0;
  approval: string | null = null;
  queued = false;
  live: string | null = null;
  health: { state: string; detail: string | null } | null = null;
  hostHealthy = false;
  readonly cwd = mkdtempSync(path.join(tmpdir(), 'ah-launch-'));
  readonly deps: LaunchRunDeps;

  constructor() {
    const status = async () =>
      (['finalize', 'dev_server', 'qa'] as const).map((kind): SetupStatusItem => {
        const state = this.rows[kind] ?? 'missing';
        return {
          ...{ id: ROW[kind], label: kind, state, reason: `${kind} is ${state}` },
          ...{ checkedAt: '', lastRun: null, start: { path: '', unattended: true } },
        };
      });
    this.deps = {
      ...(routeDeps as RouteDeps & LaunchRunDeps),
      now: () => clock,
      broadcast: (event) => {
        if (event.type !== 'launch_run_updated') return;
        expect(event).toEqual({ type: 'launch_run_updated', projectId: this.id });
        this.shown.push(this.wire());
      },
      isSessionBusy: (id) => this.busy.has(id),
      willResume: () => false,
      projectViewers: () => [],
      notify: async (event) => {
        const e = event as { title: string; message: string; notifyUserIds: string[] };
        this.notices.push({ title: e.title, body: e.message, to: e.notifyUserIds });
        return { settled: e.notifyUserIds };
      },
      handleChat: (async (_ws: unknown, msg: ChatMessage) => {
        this.planned.push(msg.content as string);
        const act = this.planner[Math.min(this.planned.length, this.planner.length) - 1]!;
        this.turn = Promise.resolve(act(msg.sessionId));
        await this.turn;
      }) as never,
      startEpic: startEpicAsAgent,
      readSetupStatus: status,
      startSetup: async (_deps, { kind }) => {
        this.setups.push(kind);
        const sessionId = `${this.id}-${kind}-${this.setups.length}`;
        getDb()
          .prepare(
            `INSERT OR REPLACE INTO setup_records (project_id, kind, session_id, agent_id, status, started_at)
             VALUES (?, ?, ?, ?, 'running', ?)`,
          )
          .run(this.id, kind, sessionId, `${this.id}-dev`, clock);
        return { ok: true, sessionId, agentId: '', session: {} as never, draft: null };
      },
      platform: this.platform(),
    };
  }

  platform(): LaunchPlatform {
    return {
      hostingProblem: () => this.hosting,
      publicUrl: () => `https://${this.id}.apps.example.com`,
      ensureDatabase: () => {
        this.databasesMade++;
        this.database = { state: 'waiting', failures: 0 };
        return { ok: true, database: {} as never };
      },
      readDatabase: () => ({ ...this.database, detail: 'It said no.' }),
      requestDeploy: (_project, commit) => {
        this.deploys.push(commit.sha);
        this.queued = true;
        return { ok: true };
      },
      deployQueued: () => this.queued,
      lastDeployment: () => this.lastRow(),
      deploymentAfter: (projectId, mark) =>
        (getDb()
          .prepare(
            'SELECT * FROM deployments WHERE project_id = ? AND rowid > ? ORDER BY rowid DESC LIMIT 1',
          )
          .get(projectId, mark) as DeploymentRow | undefined) ?? null,
      approvalOf: () => this.approval as never,
      healthOf: () => this.health,
      isLive: (_id, sha) => this.live === sha,
      hostSaysHealthy: () => this.hostHealthy,
      startMergeDeploys: this.deps?.platform?.startMergeDeploys ?? realStartMergeDeploys,
    };
  }

  lastRow = (): number =>
    getDb()
      .prepare('SELECT COALESCE(MAX(rowid), 0) FROM deployments WHERE project_id = ?')
      .pluck()
      .get(this.id) as number;

  async make(over: Partial<NonNullable<Project['autonomy']>> = {}): Promise<this> {
    const remote = mkdtempSync(path.join(tmpdir(), 'ah-launch-remote-'));
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    git(this.cwd, 'init', '-q', '-b', 'main');
    mkdirSync(path.join(this.cwd, '.agent-hub'));
    writeFileSync(path.join(this.cwd, 'README.md'), 'x');
    git(this.cwd, 'add', '-A');
    git(this.cwd, 'commit', '-q', '-m', 'first');
    git(this.cwd, 'remote', 'add', 'origin', remote);
    git(this.cwd, 'push', '-q', '-u', 'origin', 'main');
    git(this.cwd, 'remote', 'set-head', 'origin', 'main');
    await request
      .post('/api/projects')
      .send({ id: this.id, name: 'Allotments', cwd: this.cwd })
      .expect(201);
    this.project = routeDeps.findProject(this.id)!;
    this.project.githubRepo = 'acme/allotments';
    this.project.visibility = 'shared';
    this.project.autonomy = autonomy({ ownerUserId: owner, ...over });
    createLaunchRun(this.project, {
      description: 'Neighbours swap vegetables.',
      createdBy: owner,
      now: clock,
    });
    this.restart();
    return this;
  }

  /** The Hub is killed and comes back: nothing in memory survives. */
  restart(): void {
    __resetPlanningIdle();
    __resetApprovalWaitersForTests();
    if (this.epicId && pendingEpicStartApproval(this.epicId)) {
      setPendingEpicStartApproval(this.epicId, null);
      cancelOrphanedApprovalRequests();
    }
    this.runner = createLaunchRunner(this.deps);
  }

  get run() {
    return getLaunchRun(this.id)!;
  }
  get epicId(): string | null {
    return getLaunchRun(this.id)?.epic_id ?? null;
  }
  step = (id: LaunchStepId) => getLaunchStep(this.id, id);
  wire = (): LaunchRunWire =>
    launchRunWire(this.id, { mayRetry: true, publicUrl: this.deps.platform.publicUrl })!;
  tick = async (ms = 0): Promise<void> => {
    clock += ms;
    await this.runner.tick();
    await this.turn;
  };
  /** The Hub is up for this long, and looks as often as it does. */
  async pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= LAUNCH_RUN_TICK_MS) await this.tick(LAUNCH_RUN_TICK_MS);
  }
  /** Past any wait between two attempts. */
  tickLater = () => this.tick(3 * LAUNCH_RETRY_MS);

  epics = () => getStmts().getKanbanEpics.all(this.board) as Array<{ id: string; name: string }>;
  get board(): string {
    return (getStmts().getKanbanBoard.get(this.id) as { id: string }).id;
  }

  async plan(sessionId: string, plan: Plan = GOOD): Promise<void> {
    const as = { 'x-agent-hub-session-id': sessionId };
    const base = `/api/projects/${this.id}/board`;
    const linked = (getStmts().getSession.get(sessionId) as { linked_epic_id: string | null })
      .linked_epic_id;
    const epicId =
      linked ??
      (
        await request
          .post(`${base}/epics`)
          .set(as)
          .send({ name: 'First version', description: plan.description ?? 'What it does.' })
          .expect(200)
      ).body.id;
    for (const p of getStmts().getKanbanPhasesByEpic.all(epicId) as Array<{ id: string }>) {
      getDb().prepare('DELETE FROM kanban_cards WHERE phase_id = ?').run(p.id);
      getDb().prepare('DELETE FROM kanban_phases WHERE id = ?').run(p.id);
    }
    if (plan.spec !== false && !linked) {
      await request
        .post(`${base}/spec-items`)
        .set(as)
        .send({ epicId, tag: 'stack', title: 'Stack', decision: 'Node.', status: 'chosen' })
        .expect((r) => expect(r.status).toBeLessThan(300));
    }
    const { body } = await request.get(base).expect(200);
    const columnId = body.columns.find((c: { name: string }) => c.name === 'To Do').id;
    for (const [i, tickets] of plan.phases.entries()) {
      const phase = await request
        .post(`${base}/phases`)
        .set(as)
        .send({ epicId, name: `Phase ${i + 1}` })
        .expect(200);
      for (const t of tickets) {
        const card = await request
          .post(`${base}/cards`)
          .set(as)
          .send({
            ...{ title: t.title, columnId, epicId, phaseId: phase.body.id, sessionId: null },
            description: t.description ?? TICKET(),
          })
          .expect((r) => expect(r.status).toBeLessThan(300));
        if (t.assignee) {
          getDb()
            .prepare('UPDATE kanban_cards SET assignee = ? WHERE id = ?')
            .run(t.assignee, card.body.id);
        }
      }
    }
    await endUnattendedTurn({ sessionId, text: 'Planned.', asked: [], willResume: false }, null);
  }

  /** The tickets of these phases are merged, all when none are named. */
  finishPhases(...indexes: number[]): void {
    const phases = getStmts().getKanbanPhasesByEpic.all(this.epicId!) as Array<{ id: string }>;
    const done = getDb()
      .prepare(`SELECT id FROM kanban_columns WHERE board_id = ? AND name = 'Done'`)
      .pluck()
      .get(this.board);
    for (const [i, p] of phases.entries()) {
      if (indexes.length > 0 && !indexes.includes(i)) continue;
      getDb().prepare('UPDATE kanban_cards SET column_id = ? WHERE phase_id = ?').run(done, p.id);
    }
  }
  /** The scheduler noticed that every ticket is done. */
  closeEpic(): void {
    getDb()
      .prepare('UPDATE kanban_phases SET autonomous_running = 0 WHERE epic_id = ?')
      .run(this.epicId);
  }

  endSetup(kind: SetupKind, reason: SetupStopReason | null = null): void {
    if (!reason) this.rows[kind] = 'ready';
    getDb()
      .prepare(
        `UPDATE setup_records SET status = ?, reason = ?, finalize_status = 'not_needed', ended_at = ?
          WHERE project_id = ? AND kind = ?`,
      )
      .run(reason ? 'stopped' : 'complete', reason, clock, this.id, kind);
  }

  deployment(status: string, error: string | null = null): string {
    this.queued = false;
    const open = getDb()
      .prepare(
        `SELECT id FROM deployments WHERE project_id = ?
            AND status IN ('pending','awaiting_approval','running')`,
      )
      .pluck()
      .get(this.id) as string | undefined;
    const id = open ?? randomUUID();
    if (!open) {
      getDb()
        .prepare(
          `INSERT INTO deployments (id, project_id, environment, ref, "trigger", status)
           VALUES (?, ?, 'production', ?, 'push', 'pending')`,
        )
        .run(id, this.id, this.deploys.at(-1) ?? 'x');
    }
    getDb()
      .prepare('UPDATE deployments SET status = ?, error = ? WHERE id = ?')
      .run(status, error, id);
    if (status === 'success') this.live = this.deploys.at(-1) ?? null;
    return id;
  }

  /** Let the outside world answer what the launch waits for now, once. */
  async answer(): Promise<void> {
    switch (this.run.step) {
      case 'approve_plan': {
        const id = pendingEpicStartApproval(this.epicId!);
        if (!id) return;
        answerApprovalRequest(id, 'allow_once', owner);
        return void (await vi.waitFor(() => expect(epicStart(this.epicId!)).toBeTruthy()));
      }
      case 'first_phase':
        return this.finishPhases(0);
      case 'setup_checks':
        return this.endSetup('finalize');
      case 'setup_dev_server':
        return this.endSetup('dev_server');
      case 'setup_qa':
        return this.endSetup('qa');
      case 'build':
        this.finishPhases();
        return this.closeEpic();
      case 'production':
        this.database = { state: 'ready', failures: 0 };
        return;
      case 'deploy':
        this.deployment('success');
        this.health = { state: 'checking', detail: null };
        return;
      case 'verify':
        this.health = { state: 'verified', detail: null };
    }
  }

  /** Go on until the launch is at this step and waits there, or is over. */
  async goTo(step: LaunchStepId | 'done', each: (round: number) => void = () => {}): Promise<this> {
    for (let i = 0; i < 40; i++) {
      await this.tick(1000);
      if (step === 'done' ? this.run.state === 'done' : this.run.step === step) return this;
      expect(this.run.state, JSON.stringify(this.step(this.run.step))).not.toBe('failed');
      each(i);
      await this.answer();
    }
    throw new Error(`stuck at ${JSON.stringify(this.step(this.run.step))}`);
  }
}

const realStartMergeDeploys: LaunchPlatform['startMergeDeploys'] = (project, branch) =>
  ensureMergeTriggerForReal(project, branch);
let ensureMergeTriggerForReal: typeof import('../deploy/production-merge-trigger.js').ensureMergeTriggerFor;
beforeAll(async () => {
  ({ ensureMergeTriggerFor: ensureMergeTriggerForReal } =
    await import('../deploy/production-merge-trigger.js'));
});

const world = (over?: Partial<NonNullable<Project['autonomy']>>) => new World().make(over);

const states = (w: World) => Object.fromEntries(w.wire().steps.map((s) => [s.id, s.state]));
const allDone = Object.fromEntries(LAUNCH_STEPS.map((id) => [id, 'done']));

describe('from the description to the live app', () => {
  it('needs nobody on a self-running project', async () => {
    const w = await world();
    const raised = vi.spyOn(w.deps, 'startEpic');
    await w.goTo('done');
    expect(states(w)).toEqual({ ...allDone, approve_plan: 'skipped' });
    expect(raised).toHaveBeenCalledTimes(1);
    expect(epicStart(w.epicId!)).toMatchObject({ approved_by: null, agent_started: 1 });
    expect(
      getStmts()
        .getKanbanPhasesByEpic.all(w.epicId!)
        .every((p) => (p as never)['autonomous'] === 1),
    ).toBe(true);
    expect(w.setups).toEqual(['finalize', 'dev_server', 'qa']);
    expect(w.databasesMade).toBe(1);
    expect(w.deploys).toEqual([git(w.cwd, 'rev-parse', 'HEAD')]);
    expect(w.epics()).toHaveLength(1);
    expect(w.notices).toEqual([
      {
        title: 'Allotments is live',
        body: `Its first version answers at https://${w.id}.apps.example.com`,
        to: [owner],
      },
    ]);
    expect(w.wire()).toMatchObject({
      ...{ state: 'done', waitingOn: null, canRetry: false },
      liveUrl: `https://${w.id}.apps.example.com`,
    });
    await w.tick(60_000);
    expect(w.notices).toHaveLength(1);
  });

  it('asks a person to approve the plan of a supervised project, once', async () => {
    const w = await (await world({ level: 'supervised' })).goTo('approve_plan');
    expect(w.wire()).toMatchObject({
      state: 'waiting',
      waitingOn: { step: 'approve_plan', code: 'plan_approval', from: 'project_owner' },
    });
    const approval = pendingEpicStartApproval(w.epicId!)!;
    expect(getApprovalRequest(approval)).toMatchObject({ userId: owner, target: 'First version' });
    expect(w.wire().waitingOn!.approvalId).toBe(approval);
    await w.tick(DAY);
    expect(pendingEpicStartApproval(w.epicId!)).toBe(approval);
    expect(epicStart(w.epicId!)).toBeNull();
    await w.goTo('done');
    expect(states(w)).toEqual(allDone);
    expect(epicStart(w.epicId!)).toMatchObject({ approved_by: owner });
    expect(w.epics()).toHaveLength(1);
    const asked = getStmts() && requestsOf(w);
    expect(asked).toHaveLength(1);
  });

  it('tells open pages of every step as it changes', async () => {
    const w = await (await world({ level: 'supervised' })).goTo('approve_plan');
    const last = () => w.shown.at(-1)!;
    expect(last()).toEqual(w.wire());
    await w.goTo('done');
    expect(last()).toMatchObject({ state: 'done', liveUrl: expect.stringContaining('https://') });
    // Each step was the current one, or over, in what some page was shown.
    for (const [i, id] of LAUNCH_STEPS.entries()) {
      expect(
        w.shown.some((run) => run.steps[i]!.state !== 'pending' && run.state !== 'done'),
        id,
      ).toBe(true);
    }
  });

  it('tells the planning agent what the platform asks of the app', async () => {
    const w = await (await world()).goTo('first_phase');
    const [prompt] = w.planned as [string];
    for (const part of [
      'Neighbours swap vegetables.',
      '`privileged`',
      '`network_mode`',
      'No published host port',
      'Docker socket',
      'hosting: hub',
      'url: /healthz',
      'DATABASE_URL',
      'A migration must keep the version before it working',
      `at most ${LAUNCH_EPIC_LIMITS.phases} phases and ${LAUNCH_EPIC_LIMITS.tickets} tickets`,
      launchItemMark('runnable_app'),
    ]) {
      expect(prompt).toContain(part);
    }
  });
});

const DAY = 86_400_000;
const requestsOf = (w: World) =>
  LAUNCH_STEPS.length &&
  (getStmts().getKanbanEpics.all(w.board) as Array<{ name: string }>).flatMap((e) =>
    approvalsFor(w.id).filter((a) => a.target === e.name),
  );

function approvalsFor(projectId: string): Array<{ target: string; status: string }> {
  return orgsDb()
    .prepare('SELECT target, status FROM approval_requests WHERE project_id = ?')
    .all(projectId) as Array<{ target: string; status: string }>;
}
let orgsDb: typeof import('../orgs.js').getOrgsDb;
beforeAll(async () => {
  ({ getOrgsDb: orgsDb } = await import('../orgs.js'));
});

describe('a Hub that is killed', () => {
  it.each(['supervised', 'self_running'] as const)(
    'goes on after a restart between any two looks (%s)',
    async (level) => {
      const w = await world({ level });
      // Every other time, so that a request that was withdrawn can be made again and answered.
      await w.goTo('done', (i) => (level === 'supervised' && i % 2 ? undefined : w.restart()));
      expect(w.epics()).toHaveLength(1);
      expect(w.planned).toHaveLength(1);
      expect(w.setups).toEqual(['finalize', 'dev_server', 'qa']);
      expect(w.databasesMade).toBe(1);
      expect(w.deploys).toHaveLength(1);
      expect(w.notices.map((n) => n.title)).toEqual(['Allotments is live']);
    },
  );

  /** Runs `from` for real and then never comes back, as if the process ended there. */
  const dieAfter = <A extends unknown[], R>(from: (...args: A) => R) =>
    vi.fn(async (...args: A) => {
      await from(...args);
      return new Promise<never>(() => {});
    });

  const dieIn = async (w: World) => {
    void w.runner.tick();
    await new Promise((resolve) => setTimeout(resolve, 300));
    w.restart();
  };

  it('finds the epic it had just started', async () => {
    const w = await world();
    const real = w.deps.startEpic;
    w.deps.startEpic = dieAfter(real) as never;
    w.restart();
    await w.tick();
    await dieIn(w);
    expect(epicStart(w.epicId!)).toBeTruthy();
    const again = vi.fn(real);
    w.deps.startEpic = again as never;
    w.restart();
    await w.goTo('first_phase');
    expect(again).not.toHaveBeenCalled();
  });

  it('finds the setup it had just started', async () => {
    const w = await (await world()).goTo('first_phase');
    w.finishPhases(0);
    const real = w.deps.startSetup;
    w.deps.startSetup = dieAfter(real) as never;
    w.restart();
    await dieIn(w);
    w.deps.startSetup = real;
    w.restart();
    await w.tick();
    expect(w.setups).toEqual(['finalize']);
    expect(w.wire().waitingOn).toMatchObject({
      code: 'setup_running',
      links: { sessionId: `${w.id}-finalize-1` },
    });
  });

  it('asks for the deploy again only when it was not recorded', async () => {
    const w = await (await world()).goTo('deploy');
    // Died after the mark was stored and before the deploy was queued.
    w.queued = false;
    w.restart();
    await w.tick();
    expect(w.deploys).toHaveLength(2);
    w.restart();
    await w.tick();
    const id = w.deployment('running');
    w.restart();
    await w.tick();
    expect(w.deploys).toHaveLength(2);
    expect(w.wire().waitingOn).toMatchObject({ code: 'deploying', links: { deploymentId: id } });
  });
});

describe('the outreach baseline in the plan', () => {
  const REASON = 'Vegetables are swapped in a closed list, so nobody makes a page others can open.';
  const judged = async (description: string, marks: string[]) => {
    const w = await world();
    const phases = [[{ title: 'Skeleton', description: TICKET(marks.map(launchItemMark)) }]];
    w.planner = [(s) => w.plan(s, { phases, description })];
    await w.tick();
    await w.tick();
    return w;
  };
  const base = ['runnable_app', 'deploy_config'];
  const all = [...base, ...OUTREACH_ITEM_IDS];
  const without = all.filter((id) => id !== 'made_with_link');

  it('has a ticket for each item that fits, and the reason for one that does not', async () => {
    const w = await judged(`What it does.\n\n- skip:made_with_link: ${REASON}`, without);
    expect(w.step('plan').state).toBe('done');
    const rows = outreachStanding(getDb(), w.id);
    expect(rows.find((r) => r.id === 'made_with_link')).toMatchObject({
      state: 'not_needed',
      reason: expect.stringContaining(REASON),
    });
    expect(w.planned[0]).toContain('launch:landing_page');
    expect(w.planned[0]).toContain('skip:made_with_link: the reason');
    expect(w.planned[0]).not.toContain('skip:runnable_app');
  });

  it('is not taken when it leaves one out silently, without a reason, or both ways', async () => {
    const detail = async (description: string, marks: string[]) =>
      (await judged(description, marks)).step('plan').detail!;
    expect(await detail('What it does.', without)).toMatch(
      /launch:made_with_link[^]*skip:made_with/,
    );
    const empty = 'What it does.\n- skip:made_with_link:\n- Payments come later than that.';
    expect(await detail(empty, without)).toContain('launch:made_with_link');
    expect(await detail(`skip:made_with_link: ${REASON}`, all)).toContain('have a ticket as well');
    // What the platform itself needs is never left out.
    const needed = all.filter((id) => id !== 'deploy_config');
    expect(await detail(`skip:deploy_config: ${REASON}`, needed)).toContain('launch:deploy_config');
  });
});

describe('the billing baseline in the plan', () => {
  const base = ['runnable_app', 'deploy_config', ...OUTREACH_ITEM_IDS];
  const planned = async (marks: string[], connected: boolean) => {
    const w = await world();
    if (connected) {
      const at = Date.now();
      saveStripeConnection({
        ...{ orgId: getActiveOrgId(), projectId: w.id, mode: 'live' },
        ...{ accountId: `acct_${w.id}`, accountFrom: 'stripe', webhookSecret: null },
        ...{ hubKey: 'rk_live_hub_ok_a', appKey: 'rk_live_app_ok_a', connectedBy: null },
        ...{ managedExpected: true, managedState: 'active', managedFrom: 'person' },
        ...{ managedAt: at, now: at, nextCheckAt: at + 1 },
      });
    }
    const phases = [[{ title: 'Skeleton', description: TICKET(marks.map(launchItemMark)) }]];
    w.planner = [(s) => w.plan(s, { phases, description: 'What it does.' })];
    await w.tick();
    await w.tick();
    return w;
  };
  const described = (w: World) =>
    (getStmts().getKanbanEpic.get(w.epicId!) as { description: string }).description;

  it('is asked for and has to be there once a Stripe account is connected', async () => {
    const w = await planned([...base, ...BILLING_ITEM_IDS], true);
    expect(w.step('plan').state).toBe('done');
    for (const id of BILLING_ITEM_IDS) expect(w.planned[0]).toContain(`launch:${id}`);
    expect(w.planned[0]).toContain(STRIPE_REFUSAL_FORMAT);
    expect(described(w)).not.toContain('Billing is left out');

    const silent = await planned([...base, ...BILLING_ITEM_IDS.slice(1)], true);
    expect(silent.step('plan')).toMatchObject({ reason: 'retry' });
    expect(silent.step('plan').detail).toContain('launch:pricing_page');
  });

  it('is left out with the reason without one, and tickets for it are not taken', async () => {
    const w = await planned(base, false);
    expect(w.step('plan').state).toBe('done');
    expect(w.planned[0]).not.toMatch(/launch:(?:pricing_page|stripe_checkout|paywall)/);
    expect(w.planned[0]).toContain('No Stripe account is connected');
    expect(described(w)).toMatch(/^What it does\.[^]*No Stripe account is connected/);

    const billing = await planned([...base, 'paywall'], false);
    expect(billing.step('plan').detail).toContain('nothing to charge with');
  });
});

describe('a plan that cannot be used', () => {
  const problem = async (plan: Plan): Promise<string> => {
    const w = await world();
    w.planner = [(s) => w.plan(s, plan)];
    await w.tick();
    await w.tick();
    expect(w.step('plan')).toMatchObject({ reason: 'retry', attempts: 1 });
    return w.step('plan').detail!;
  };
  const only = (title: string, more: object = {}) => [{ title, description: FIRST, ...more }];

  it('is not taken, with the reason', async () => {
    expect(await problem({ phases: [only('A')], spec: false })).toContain('No spec decision');
    expect(await problem({ phases: [only('A'), []] })).toContain(
      'Phases have no ticket: "Phase 2"',
    );
    expect(await problem({ phases: [only('A', { assignee: 'Dev' })] })).toContain(
      'an assignee: "A"',
    );
    expect(await problem({ phases: [only('A', { description: 'Do it' })] })).toContain(
      'no section "Acceptance criteria": "A"',
    );
    expect(await problem({ phases: [[{ title: 'A' }]] })).toContain(
      launchItemMark('deploy_config'),
    );
    expect(await problem({ phases: Array.from({ length: 5 }, () => only('A')) })).toContain(
      '5 phases, and at most 4',
    );
  });

  it('is finished in the same epic by the next attempt, which is told why', async () => {
    const w = await world();
    w.planner = [(s) => w.plan(s, { phases: [[{ title: 'A' }]] }), (s) => w.plan(s)];
    await w.tick();
    await w.tick();
    const first = w.step('plan').session_id!;
    // Not before its time.
    await w.tick(1000);
    expect(w.planned).toHaveLength(1);
    await w.tickLater();
    expect(w.planned[1]).toContain('The last attempt was not accepted');
    expect(w.planned[1]).toContain(w.epicId!);
    expect(w.step('plan').session_id).not.toBe(first);
    await w.goTo('first_phase');
    expect(w.epics()).toHaveLength(1);
  });

  it('cannot be a second epic', async () => {
    const w = await world();
    let second: supertest.Response;
    w.planner = [
      async (s) => {
        const create = () =>
          request
            .post(`/api/projects/${w.id}/board/epics`)
            .set({ 'x-agent-hub-session-id': s })
            .send({ name: 'E' });
        await create().expect(200);
        second = await create();
      },
    ];
    await w.tick();
    await vi.waitFor(() => expect(second.status).toBe(409));
    expect(second!.body.code).toBe('launch_has_epic');
    expect(w.epics()).toHaveLength(1);
  });

  it('is none when the agent asks a person, also in a plan that is complete', async () => {
    const w = await world();
    const asks = async (s: string) => {
      expect(isUnattendedSession(s)).toBe(true);
      const turn = { sessionId: s, text: '', asked: ['Which colour?'], willResume: false };
      await endUnattendedTurn(turn, null);
    };
    w.planner = [asks];
    await w.tick();
    await w.tick();
    expect(w.step('plan').detail).toBe(`${LAUNCH_FAILURES.plan_asked} Which colour?`);
    for (let i = 0; i < 4; i++) await w.tickLater();
    expect(w.planned).toHaveLength(3);
    expect(w.wire()).toMatchObject({ state: 'failed', canRetry: true, waitingOn: null });
    expect(w.wire().steps[0]).toMatchObject({
      ...{ state: 'failed', failedAttempts: 3 },
      reason: { code: 'plan_asked', detail: 'Which colour?' },
    });
  });

  it('is judged by the board when the session went quiet without an end', async () => {
    const w = await world();
    w.planner = [
      async (s) => {
        w.busy.add(s);
        await w.plan(s);
        getDb().prepare(`UPDATE launch_run_steps SET data = '{}' WHERE project_id = ?`).run(w.id);
      },
    ];
    await w.tick();
    await vi.waitFor(() => expect(w.epics()).toHaveLength(1));
    await vi.waitFor(() => expect(w.step('plan').data).toBe('{}'));
    await w.tick(PLANNING_IDLE_MS);
    expect(w.run.step).toBe('plan');
    w.busy.clear();
    await w.tick();
    await w.pass(PLANNING_IDLE_MS - LAUNCH_RUN_TICK_MS);
    expect(w.run.step).toBe('plan');
    await w.pass(LAUNCH_RUN_TICK_MS);
    expect(w.run.step).toBe('first_phase');
  });
});

describe('a step that fails', () => {
  it('stops the launch after three attempts, tells the owner why once, and can be retried', async () => {
    const w = await (await world()).goTo('setup_dev_server');
    for (let i = 0; i < 3; i++) {
      expect(w.run.state).toBe('running');
      w.endSetup('dev_server', 'app_does_not_boot');
      await w.tick();
      if (i < 2) await w.tickLater();
    }
    expect(w.setups.filter((k) => k === 'dev_server')).toHaveLength(3);
    expect(w.wire()).toMatchObject({ state: 'failed', canRetry: true });
    expect(w.step('setup_dev_server')).toMatchObject({ state: 'failed', reason: 'setup_stopped' });
    expect(w.notices).toHaveLength(1);
    expect(w.notices[0]).toMatchObject({ title: 'The launch of Allotments stopped', to: [owner] });
    expect(w.notices[0]!.body).toContain('The app does not start, or does not render.');
    await w.tick(DAY);
    expect(w.setups).toHaveLength(4);
    expect(w.notices).toHaveLength(1);
    // The tickets that are left stay held: nothing is built without checks meanwhile.
    expect(refusalOfEpic(w)).toBe(LAUNCH_SETUP_HOLD);

    expect(retryLaunchRun(w.id, clock)).toEqual({ ok: true });
    await w.tick();
    expect(w.setups.at(-1)).toBe('dev_server');
    await w.goTo('done');
    expect(w.epics()).toHaveLength(1);
    expect(w.setups.filter((k) => k === 'finalize')).toHaveLength(1);
  });

  it('sends a notice again until it is in the inbox', async () => {
    const w = await (await world()).goTo('build');
    getDb().prepare('DELETE FROM kanban_epics WHERE id = ?').run(w.epicId);
    const { notify } = w.deps;
    w.deps.notify = async () => ({ settled: [] });
    w.restart();
    await w.tick();
    expect(w.run).toMatchObject({ state: 'failed', step: 'build' });
    expect(w.step('build').reason).toBe('epic_gone');
    expect(w.run.notice).not.toBeNull();
    w.deps.notify = notify;
    w.restart();
    await w.tick();
    expect(w.notices).toHaveLength(1);
    expect(w.run.notice).toBeNull();
  });

  it('counts an unexpected error as an attempt', async () => {
    const w = await world();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    w.deps.startEpic = async () => {
      throw new Error('boom');
    };
    w.restart();
    await w.tick();
    for (let i = 0; i < 3; i++) await w.tickLater();
    expect(w.step('start_epic')).toMatchObject({
      ...{ state: 'failed', attempts: 3 },
      ...{ reason: 'internal_error', detail: 'boom' },
    });
  });

  it('is one without a repository', async () => {
    const w = await world();
    w.project.githubRepo = undefined as never;
    await w.tick();
    expect(w.wire().waitingOn).toMatchObject({ code: 'creating_repository' });
    await w.pass(REPOSITORY_LIMIT_MS - 60_000);
    expect(w.run.state).toBe('running');
    await w.pass(60_000);
    expect(w.step('plan')).toMatchObject({ state: 'failed', reason: 'no_repository' });
    expect(w.planned).toHaveLength(0);
    expect(w.notices.map((n) => n.title)).toEqual(['The launch of Allotments stopped']);
    // A retry has the whole time again.
    retryLaunchRun(w.id, clock);
    await w.pass(REPOSITORY_LIMIT_MS - 60_000);
    expect(w.run.state).toBe('running');
  });
});

const refusalOfEpic = (w: World) =>
  automaticWorkRefusal(w.project, 'epic', '', { epicId: w.epicId! });

describe('a plan that is waiting for approval', () => {
  it('stops the launch when it is denied, and is asked for again on a retry', async () => {
    const w = await (await world({ level: 'supervised' })).goTo('approve_plan');
    const id = pendingEpicStartApproval(w.epicId!)!;
    answerApprovalRequest(id, 'deny', owner);
    await vi.waitFor(() => expect(pendingEpicStartApproval(w.epicId!)).toBeNull());
    await w.tick();
    expect(w.step('approve_plan')).toMatchObject({ state: 'failed', reason: 'plan_denied' });
    retryLaunchRun(w.id, clock);
    await w.tick();
    expect(pendingEpicStartApproval(w.epicId!)).not.toBe(id);
    await w.goTo('first_phase');
  });

  it('is asked for again when nobody answered, and never counts as failed', async () => {
    const w = await (await world({ level: 'supervised' })).goTo('approve_plan');
    for (let i = 0; i < 5; i++) {
      w.restart();
      await w.tick(DAY);
      expect(pendingEpicStartApproval(w.epicId!)).toBeTruthy();
    }
    expect(w.step('approve_plan')).toMatchObject({ state: 'waiting', attempts: 0 });
  });

  it('starts without it once the project is self-running, and withdraws the request', async () => {
    const w = await (await world({ level: 'supervised' })).goTo('approve_plan');
    const id = pendingEpicStartApproval(w.epicId!)!;
    w.project.autonomy!.level = 'self_running';
    await w.tick();
    expect(w.run.step).toBe('first_phase');
    expect(getApprovalRequest(id)!.status).toBe('cancelled');
  });
});

describe('waiting', () => {
  it('holds at every step while the project is paused, and goes on by itself', async () => {
    const w = await (await world()).goTo('first_phase');
    w.finishPhases(0);
    Object.assign(w.project.autonomy!, { paused: true, pausedReason: 'Holiday' });
    await w.tick();
    await w.tick(DAY);
    expect(w.setups).toHaveLength(0);
    expect(w.wire()).toMatchObject({
      state: 'waiting',
      waitingOn: { step: 'setup_checks', code: 'held', detail: 'The project is paused: Holiday' },
    });
    expect(w.step('setup_checks').attempts).toBe(0);
    expect(w.notices).toHaveLength(0);
    w.project.autonomy!.paused = false;
    await w.tick();
    expect(w.setups).toEqual(['finalize']);
  });

  it('counts no planning that ended without a plan because the project was paused', async () => {
    const w = await world();
    w.planner = [
      async (s) => {
        w.project.autonomy!.paused = true;
        const res = await request
          .post(`/api/projects/${w.id}/board/epics`)
          .set({ 'x-agent-hub-session-id': s })
          .send({ name: 'E' });
        expect(res.body.code).toBe('project_paused');
        await endUnattendedTurn({ sessionId: s, text: '', asked: [], willResume: false }, null);
      },
      (s) => w.plan(s),
    ];
    await w.tick();
    for (let i = 0; i < 3; i++) await w.tick(DAY);
    expect(w.planned).toHaveLength(1);
    expect(w.step('plan')).toMatchObject({ attempts: 0, reason: 'held' });
    w.project.autonomy!.paused = false;
    await w.goTo('first_phase');
    expect(w.planned).toHaveLength(2);
    expect(w.epics()).toHaveLength(1);
  });

  it('starts no epic while the project is paused', async () => {
    const w = await world();
    await w.tick();
    w.project.autonomy!.paused = true;
    for (let i = 0; i < 3; i++) await w.tick(DAY);
    expect(w.run.step).toBe('start_epic');
    expect(epicStart(w.epicId!)).toBeNull();
    w.project.autonomy!.paused = false;
    await w.tick();
    expect(w.run.step).toBe('first_phase');
    expect(w.epics()).toHaveLength(1);
  });

  it('holds while the option is off', async () => {
    const w = await world();
    w.project.autonomy!.enabled = false;
    await w.tick();
    expect(w.planned).toHaveLength(0);
    expect(w.wire().waitingOn).toMatchObject({ code: 'autonomy_off' });
  });

  it('says what a stalled epic waits for, and tells the owner once', async () => {
    const w = await (await world()).goTo('first_phase');
    expect(w.wire().waitingOn).toMatchObject({ code: 'epic_building', from: 'agent' });
    w.closeEpic();
    await w.tick();
    expect(w.wire().waitingOn).toMatchObject({ code: 'epic_stopped', from: 'project_owner' });
    expect(w.notices).toHaveLength(0);
    for (let i = 0; i < 3; i++) await w.tick(LAUNCH_TELL_AFTER_MS);
    expect(w.notices.map((n) => n.title)).toEqual(['The launch of Allotments is waiting']);
    expect(w.step('first_phase').attempts).toBe(0);
  });

  it('names the session of the epic that needs a person', async () => {
    const w = await (await world()).goTo('first_phase');
    const sessionId = randomUUID();
    getStmts().createSession.run(sessionId, `${w.id}-dev`, 'worker', 'claude-code', 'm', 0, 0, 1);
    const ask =
      '```agenthub:ask\n[{"question":"A?","header":"A","options":[{"label":"x"},{"label":"y"}]}]\n```';
    getStmts().addMessage.run(randomUUID(), sessionId, 'assistant', ask, ...Array(7).fill(null));
    getDb()
      .prepare('UPDATE kanban_cards SET session_id = ? WHERE title = ?')
      .run(sessionId, 'Skeleton');
    await w.tick();
    expect(w.wire().waitingOn).toMatchObject({
      ...{ code: 'session_needs_person', links: { sessionId } },
      detail: 'The session for the ticket "Skeleton" waits: question.',
    });
  });

  it('waits for the operator of a Hub that hosts nothing', async () => {
    const w = new World();
    w.hosting = 'Production hosting is turned off on this Hub.';
    await w.make();
    await w.goTo('production');
    for (let i = 0; i < 3; i++) await w.tick(DAY);
    expect(w.wire().waitingOn).toMatchObject({ code: 'hosting_off', from: 'hub_operator' });
    expect(w.notices).toHaveLength(1);
    expect(w.databasesMade).toBe(0);
    w.hosting = null;
    await w.goTo('done');
  });
});

describe('a step that may only take so long', () => {
  const MINUTE = 60_000;
  type Hold = [name: string, on: (w: World) => () => void, detail: string];
  const HOLDS: Hold[] = [
    [
      'a pause',
      (w) => {
        Object.assign(w.project.autonomy!, { paused: true, pausedReason: 'Holiday' });
        return () => void (w.project.autonomy!.paused = false);
      },
      'The project is paused: Holiday',
    ],
    [
      'the model spend cap',
      (w) => {
        w.project.autonomy!.modelSpend = { dailyUsd: 5, monthlyUsd: null };
        // On the day of the clock the cap uses, which is the real one.
        createSpendRecorder(getDb(), {
          ...{ turnId: randomUUID(), projectId: w.id, sessionId: 's', agentId: `${w.id}-dev` },
          ...{ engine: 'claude-code', model: null },
        }).onEvent({
          ...{ type: 'result', text: '', durationMs: null, costUsd: 5, numTurns: 1 },
          isError: false,
        });
        return () => void (w.project.autonomy!.modelSpend = { dailyUsd: 50, monthlyUsd: null });
      },
      'model spend cap',
    ],
    [
      'an owner who is gone',
      (w) => {
        w.project.autonomy!.ownerUserId = 'removed-account';
        return () => void (w.project.autonomy!.ownerUserId = owner);
      },
      'account',
    ],
  ];

  it.each(HOLDS)('waits for its repository through %s', async (_name, hold, detail) => {
    const w = await world();
    w.project.githubRepo = undefined as never;
    await w.pass(3 * MINUTE);
    const lift = hold(w);
    await w.pass(REPOSITORY_LIMIT_MS + 5 * MINUTE);
    expect(w.wire()).toMatchObject({
      ...{ state: 'waiting', canRetry: false },
      waitingOn: { step: 'plan', code: 'held', detail: expect.stringContaining(detail) },
    });
    lift();
    await w.pass(MINUTE);
    expect(w.wire()).toMatchObject({
      state: 'running',
      waitingOn: { code: 'creating_repository' },
    });
    expect(w.step('plan').attempts).toBe(0);
    w.project.githubRepo = 'acme/allotments';
    await w.goTo('first_phase');
    expect(w.notices).toEqual([]);
  });

  it('still fails, and says so once, when the rest of its time runs out after a pause', async () => {
    const w = await world();
    w.project.githubRepo = undefined as never;
    await w.pass(10 * MINUTE);
    w.project.autonomy!.paused = true;
    await w.pass(REPOSITORY_LIMIT_MS);
    w.project.autonomy!.paused = false;
    await w.pass(4 * MINUTE);
    expect(w.run.state).toBe('running');
    await w.pass(2 * MINUTE);
    expect(w.step('plan')).toMatchObject({ state: 'failed', reason: 'no_repository' });
    expect(w.notices).toHaveLength(1);
  });

  it('is not over because the Hub was down, or the option off', async () => {
    const w = await world();
    w.project.githubRepo = undefined as never;
    await w.pass(3 * MINUTE);
    clock += DAY;
    w.restart();
    await w.pass(MINUTE);
    expect(w.wire().waitingOn).toMatchObject({ code: 'creating_repository' });
    w.project.autonomy!.enabled = false;
    await w.pass(REPOSITORY_LIMIT_MS);
    w.project.autonomy!.enabled = true;
    await w.pass(MINUTE);
    expect(w.run.state).toBe('running');
    // What was used before the Hub went down is still used.
    await w.pass(REPOSITORY_LIMIT_MS - 4 * MINUTE);
    expect(w.step('plan')).toMatchObject({ state: 'failed', reason: 'no_repository' });
  });

  it.each([
    ['a short outage', 45_000, true],
    ['a long outage', DAY, true],
    // Another organization was active, and the Hub stayed up.
    ['a long time without a look', DAY, false],
  ])('keeps the last seconds it has left over %s', async (_name, gap, restarts) => {
    const w = await world();
    w.project.githubRepo = undefined as never;
    await w.tick();
    await w.pass(REPOSITORY_LIMIT_MS - 30_000);
    clock += gap;
    if (restarts) w.restart();
    await w.tick();
    await w.tick(LAUNCH_RUN_TICK_MS);
    expect(w.run.state).toBe('running');
    await w.tick(LAUNCH_RUN_TICK_MS);
    expect(w.step('plan')).toMatchObject({ state: 'failed', reason: 'no_repository' });
  });

  it('lets a planning session go on through a pause, and gives it up after its own time', async () => {
    const w = await world();
    const cancel = vi.fn();
    w.deps.handleCancel = cancel as never;
    w.planner = [(s) => void w.busy.add(s)];
    w.restart();
    await w.pass(MINUTE);
    w.project.autonomy!.paused = true;
    await w.pass(PLANNING_LIMIT_MS + MINUTE);
    expect(w.wire().waitingOn).toMatchObject({ code: 'planning' });
    w.project.autonomy!.paused = false;
    await w.pass(PLANNING_LIMIT_MS - 5 * MINUTE);
    expect(cancel).not.toHaveBeenCalled();
    expect(w.step('plan').attempts).toBe(0);
    await w.pass(5 * MINUTE);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(w.step('plan')).toMatchObject({ attempts: 1, detail: expect.stringContaining('long') });
  });

  it('checks the live app through a pause, and only then finds that it could not', async () => {
    const w = await (await world()).goTo('deploy');
    w.deployment('success');
    await w.pass(MINUTE);
    expect(w.wire().waitingOn).toMatchObject({ step: 'verify', code: 'verifying' });
    w.project.autonomy!.paused = true;
    await w.pass(VERIFY_LIMIT_MS + MINUTE);
    w.project.autonomy!.paused = false;
    await w.pass(MINUTE);
    expect(w.step('verify')).toMatchObject({ state: 'running', attempts: 0 });
    await w.pass(VERIFY_LIMIT_MS);
    expect(w.step('verify')).toMatchObject({ attempts: 1 });
  });

  it('records what did go wrong also while the project is paused', async () => {
    const w = await (await world()).goTo('deploy');
    w.project.autonomy!.paused = true;
    w.deployment('error', 'The build failed.');
    await w.tick();
    expect(w.step('deploy')).toMatchObject({ attempts: 1, reason: 'retry' });
    await w.pass(DAY / 24);
    expect(w.step('deploy')).toMatchObject({ attempts: 1, reason: 'held' });
    expect(w.deploys).toHaveLength(1);
    w.project.autonomy!.paused = false;
    await w.goTo('done');
    expect(w.deploys).toHaveLength(2);
  });
});

describe('the setups', () => {
  it('run between the first phase and the rest of the epic, which waits for them', async () => {
    const w = await (await world()).goTo('first_phase');
    expect(refusalOfEpic(w)).toBeNull();
    // At once, not when the launch looks next.
    w.finishPhases(0);
    expect(refusalOfEpic(w)).toBe(LAUNCH_SETUP_HOLD);
    await w.goTo('setup_qa');
    expect(refusalOfEpic(w)).toBe(LAUNCH_SETUP_HOLD);
    expect(automaticWorkRefusal(w.project, 'epic', '', { epicId: 'another' })).toBeNull();
    await w.goTo('build');
    expect(refusalOfEpic(w)).toBeNull();
  });

  it('are tried again after the next phase when the app lacks something', async () => {
    const w = await (await world()).goTo('setup_checks');
    w.endSetup('finalize', 'no_test_command');
    await w.tick();
    expect(w.wire().waitingOn).toMatchObject({ code: 'setup_needs_more' });
    expect(w.step('setup_checks').attempts).toBe(0);
    expect(refusalOfEpic(w)).toBeNull();
    await w.tick(DAY);
    expect(w.setups).toHaveLength(1);
    w.finishPhases(1);
    expect(refusalOfEpic(w)).toBe(LAUNCH_SETUP_HOLD);
    await w.tick();
    expect(w.setups).toHaveLength(2);
    // No phase is left that could bring it.
    w.finishPhases(2);
    w.endSetup('finalize', 'no_test_command');
    await w.tick();
    expect(w.step('setup_checks').attempts).toBe(1);
  });

  it('are left out where they are set up already', async () => {
    const w = await world();
    w.rows = { finalize: 'ready', qa: 'not_needed' };
    await w.goTo('build');
    expect(w.setups).toEqual(['dev_server']);
  });

  it('count as failed when they say done and nothing is set up', async () => {
    const w = await (await world()).goTo('setup_checks');
    w.endSetup('finalize');
    w.rows.finalize = 'missing';
    await w.tick();
    expect(w.step('setup_checks')).toMatchObject({ attempts: 1, reason: 'retry' });
  });
});

describe('the first deploy', () => {
  it('waits for a person who has to allow it, and is asked for again after a day', async () => {
    const w = await (await world()).goTo('deploy');
    const first = w.deployment('awaiting_approval');
    await w.tick(DAY);
    expect(w.wire().waitingOn).toMatchObject({
      ...{ code: 'deploy_approval', from: 'project_owner', links: { deploymentId: first } },
    });
    w.approval = 'timeout';
    w.deployment('cancelled');
    await w.tick();
    expect(w.deploys).toHaveLength(2);
    expect(w.step('deploy').attempts).toBe(0);
    w.approval = 'deny';
    w.deployment('cancelled');
    await w.tick();
    expect(w.step('deploy')).toMatchObject({ state: 'failed', reason: 'deploy_denied' });
    retryLaunchRun(w.id, clock);
    await w.tick();
    expect(w.deploys).toHaveLength(3);
  });

  it('is made again when it fails or the app does not stay healthy, three times at most', async () => {
    const w = await (await world()).goTo('deploy');
    w.deployment('error', 'The build failed.');
    await w.tick();
    expect(w.step('deploy')).toMatchObject({ attempts: 1, reason: 'retry' });
    await w.tickLater();
    expect(w.deploys).toHaveLength(2);
    for (let i = 0; i < 3; i++) {
      w.deployment('success');
      w.health = { state: 'unhealthy', detail: 'It answered 500.' };
      w.live = null;
      await w.tick();
      if (i < 2) await w.tickLater();
    }
    expect(w.deploys).toHaveLength(4);
    expect(w.step('verify')).toMatchObject({ state: 'failed', reason: 'app_unhealthy' });
    expect(w.notices.at(-1)!.body).toContain('It answered 500.');
    retryLaunchRun(w.id, clock);
    expect(w.run.step).toBe('deploy');
    await w.goTo('done');
  });

  it('is not repeated for a version that failed its check and still runs', async () => {
    const w = await (await world()).goTo('deploy');
    w.deployment('success');
    w.health = { state: 'unhealthy', detail: null };
    w.hostHealthy = true;
    await w.tick();
    await w.tickLater();
    expect(w.step('deploy')).toMatchObject({ state: 'failed', reason: 'app_unhealthy' });
    retryLaunchRun(w.id, clock);
    await w.tick();
    expect(w.run.state).toBe('failed');
    writeFileSync(path.join(w.cwd, 'fix'), 'x');
    git(w.cwd, 'add', '-A');
    git(w.cwd, 'commit', '-q', '-m', 'fix');
    git(w.cwd, 'push', '-q', 'origin', 'main');
    retryLaunchRun(w.id, clock);
    await w.goTo('done');
    expect(w.deploys).toHaveLength(2);
  });

  it('is not needed for an app a person started by hand', async () => {
    const w = await (await world()).goTo('production');
    w.live = git(w.cwd, 'rev-parse', 'HEAD');
    w.hostHealthy = true;
    await w.goTo('done');
    expect(w.deploys).toHaveLength(0);
  });

  it('comes with the trigger for merges, which there is none of before', async () => {
    const w = await (await world()).goTo('build');
    await ensureMergeTrigger(w.project);
    expect(mergeTriggerFor(w.id, 'main')).toBeNull();
    await w.goTo('verify');
    await ensureMergeTrigger(w.project);
    expect(mergeTriggerFor(w.id, 'main')).toBeNull();
    await w.goTo('done');
    expect(mergeTriggerFor(w.id, 'main')).toMatchObject({ enabled: 1, event: 'merge' });
  });
});

describe('a database that cannot be made', () => {
  it.each([[[3]], [[2, 3]], [[1, 2, 3]], [[5]]])(
    'stops the launch after three failures, seen as %j',
    async (seen) => {
      const w = await (await world()).goTo('production');
      for (const failures of seen) {
        expect(w.run.state).toBe('running');
        w.database = { state: 'failed', failures };
        await w.tick();
        expect(w.step('production').attempts).toBe(failures);
        // The same failure again is no other attempt.
        if (failures < 3) await w.tickLater();
      }
      expect(w.step('production')).toMatchObject({ state: 'failed', reason: 'database_failed' });
    },
  );

  it('counts only what fails after a retry', async () => {
    const w = await (await world()).goTo('production');
    w.database = { state: 'failed', failures: 3 };
    await w.tick();
    // The supervisor went on trying while the launch was stopped.
    w.database.failures = 9;
    retryLaunchRun(w.id, clock, w.deps.platform);
    await w.tick();
    expect(w.wire().waitingOn).toMatchObject({ code: 'creating_database' });
    w.database.failures = 11;
    await w.tick();
    expect(w.step('production')).toMatchObject({ attempts: 2, reason: 'retry' });
    w.database.failures = 12;
    await w.tick();
    expect(w.run.state).toBe('failed');
  });
});

describe('another organization that becomes active while a step waits', () => {
  const steps = ['plan', 'start_epic', 'setup_checks', 'deploy'] as const;

  it.each(steps)('gets nothing of the step %s, which goes on once its own is back', async (at) => {
    const w = await world();
    if (at === 'plan') {
      // Its first look; nothing was started.
    } else if (at === 'start_epic') {
      w.project.autonomy!.level = 'supervised';
      await w.goTo('approve_plan');
      setPendingEpicStartApproval(w.epicId!, null);
      w.project.autonomy!.level = 'self_running';
    } else {
      // Up to the step before, whose end is what the next look finds.
      await w.goTo(at === 'deploy' ? 'production' : 'first_phase');
      await w.answer();
    }
    const home = path.dirname(getDb().name);
    const count = () => ({
      planned: w.planned.length,
      setups: w.setups.length,
      deploys: w.deploys.length,
      started: w.epicId ? epicStart(w.epicId) !== null : false,
    });
    const before = count();
    let switched = false;
    // The last question before the step starts something. The switch comes in the wait after it.
    const remove = registerAutomaticWorkCheck('test_switches', (_project, kind, _context) => {
      if (kind !== 'launch' || switched) return null;
      switched = true;
      queueMicrotask(() => initDb(mkdtempSync(path.join(tmpdir(), 'ah-launch-org-'))));
      return null;
    });
    try {
      // As the other one has a project with this id and a launch of its own.
      const seeded = vi.fn(() => {
        createLaunchRun(w.project, { description: 'Another app', createdBy: null });
      });
      const ticking = w.runner.tick();
      await vi.waitFor(() => expect(path.dirname(getDb().name)).not.toBe(home), { interval: 1 });
      seeded();
      const others = () => ({
        run: getLaunchRun(w.id),
        steps: LAUNCH_STEPS.map((id) => getLaunchStep(w.id, id)),
        sessions: getDb().prepare('SELECT COUNT(*) FROM sessions').pluck().get(),
        setups: getDb().prepare('SELECT COUNT(*) FROM setup_records').pluck().get(),
      });
      const untouched = others();
      await ticking;
      await w.turn;
      expect(others()).toEqual(untouched);
      expect(untouched.sessions).toBe(0);
    } finally {
      remove();
      initDb(home);
    }
    expect(switched).toBe(true);
    if (at === 'plan' || at === 'deploy') expect(count()).toEqual(before);
    await w.goTo('done');
    expect(w.planned).toHaveLength(1);
    expect(w.epics()).toHaveLength(1);
    expect(w.setups).toEqual(['finalize', 'dev_server', 'qa']);
    expect(w.deploys).toHaveLength(1);
  });
});

it('is one per project for good, and gone with the project', async () => {
  const w = await (await world()).goTo('done');
  const { id } = w.run;
  expect(createLaunchRun(w.project, { description: 'Again', createdBy: owner })).toBe(false);
  expect(w.run.id).toBe(id);
  deleteProjectScopedRows(getStmts(), w.project);
  expect(getLaunchRun(w.id)).toBeNull();
});
