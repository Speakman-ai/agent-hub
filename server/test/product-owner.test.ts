/**
 * The product owner of a self-running project on the real board, the real start of epics
 * with its approval, and a real goals file. Its planning agent is a script: no engine or
 * network is used.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRequest } from './helpers.js';
import { autonomy, withEverythingRefused } from './autonomy.js';
import { agentAcceptsAutonomousTickets } from '../agent-autonomy.js';
import { __resetApprovalWaitersForTests, answerApprovalRequest } from '../approval-requests.js';
import { getApprovalRequest } from '../approvals-store.js';
import { assignKanbanCard } from '../kanban-assign.js';
import { getDb, getStmts } from '../db.js';
import { getEpicManager } from '../epic-manager.js';
import { epicStart, pendingEpicStartApproval, recordEpicStart } from '../epic-plan-approval.js';
import { startEpicAsAgent } from '../epic-session-planning.js';
import { epicIsRunning } from '../epic-worker-manager.js';
import { hubJobRefusal } from '../hub-jobs.js';
import { createLaunchRun, patchLaunchRun } from '../launch-run-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import {
  COMPLETION_SETTLE_MS,
  PRODUCT_MAX_ATTEMPTS,
  PRODUCT_OWNER_TICK_MS,
  createProductOwner,
  productOwnerWire,
  type ProductOwnerDeps,
} from '../product-owner.js';
import { findProductAgent } from '../product-owner-agent.js';
import { listProductRuns } from '../product-owner-store.js';
import { registerAutomaticWorkCheck } from '../project-autonomy.js';
import { goalsFileContent } from '../project-goals-file.js';
import { recordGoalGap, recordGoalValue } from '../project-goals-store.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { pickMainDevAgent } from '../routing.js';
import type { ChatMessage, KanbanCardRow, KanbanEpicRow, Project, RouteDeps } from '../types.js';
import { __resetPlanningIdle } from '../unattended-epic-plan.js';
import { endUnattendedTurn, isUnattendedSession } from '../unattended-turn.js';
import { createUser } from '../users-store.js';
import type { ProductOwnerSettings, ProductRunWire } from '../../shared/utils/productOwner.js';
import type { SetupStatusItem } from '../../shared/utils/setupStatus.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let request: supertest.Agent;
let routeDeps: RouteDeps;
let owner: string;
let clock = Date.now();
const worlds: World[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

beforeAll(async () => {
  request = await getRequest();
  routeDeps = (await import('../index.js')).routeDeps as RouteDeps;
  owner = createUser({
    username: `product-${randomUUID()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(owner, getActiveOrgId(), 'Owner');
}, 60_000);

beforeEach(() => {
  vi.useRealTimers();
  clock = Date.now();
  // What starts an epic takes the time itself.
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetApprovalWaitersForTests();
  __resetPlanningIdle();
});

interface Ticket {
  title: string;
  labels?: string;
  description?: string;
  /** Move this card into the epic instead of making one. */
  card?: string;
}
interface Plan {
  phases: Ticket[][];
  case?: Record<string, unknown> | null;
  leftOut?: Array<{ id: string; reason: string }>;
  nothing?: string;
}
const TICKET = 'In src/app.ts.\n\n## Acceptance criteria\n\n- It works';
const CASE = {
  goal: 'Traders find an order in a minute',
  measureId: 'traders',
  direction: 'up',
  why: 'Most of them ask for a search.',
  alternatives: 'Reminders, which fewer asked for.',
  notDoing: 'No map.',
  boundary: 'It is still no till: nothing here takes money.',
};
const FEATURE: Plan = { phases: [[{ title: 'Search' }]] };

class World {
  id = `product-${randomUUID().slice(0, 8)}`;
  project!: Project;
  runner!: ReturnType<typeof createProductOwner>;
  busy = new Set<string>();
  /** What the planning agent does with its turns, in order. The last one repeats. */
  planner: Array<(sessionId: string) => Promise<void> | void> = [(s) => this.plan(s)];
  prompts: string[] = [];
  sessions: string[] = [];
  answers: Array<{ status: number; body: { problems?: string[]; code?: string } }> = [];
  turn: Promise<void> = Promise.resolve();
  rows: SetupStatusItem[] = [];
  notices: Array<{ title: string; body: string; to: string[] }> = [];
  readonly cwd = mkdtempSync(path.join(tmpdir(), 'ah-product-'));
  readonly deps: ProductOwnerDeps;

  constructor() {
    this.deps = {
      ...(routeDeps as RouteDeps & ProductOwnerDeps),
      now: () => clock,
      getProjects: () => [this.project],
      isSessionBusy: (id) => this.busy.has(id),
      willResume: () => false,
      projectViewers: () => [],
      notify: async (event) => {
        const e = event as { title: string; message: string; notifyUserIds: string[] };
        this.notices.push({ title: e.title, body: e.message, to: e.notifyUserIds });
        return { settled: e.notifyUserIds };
      },
      handleChat: (async (_ws: unknown, msg: ChatMessage) => {
        this.prompts.push(msg.content as string);
        this.sessions.push(msg.sessionId);
        const act = this.planner[Math.min(this.prompts.length, this.planner.length) - 1]!;
        this.turn = Promise.resolve(act(msg.sessionId));
        await this.turn;
      }) as never,
      startEpic: vi.fn(startEpicAsAgent) as never,
      readSetupStatus: async () => this.rows,
      defaultBranchCommit: async () =>
        ({ headSha: 'x', repoPath: this.cwd, branch: 'main' }) as never,
    };
    worlds.push(this);
  }

  async make(
    over: Partial<NonNullable<Project['autonomy']>> | null = {},
    settings: Partial<ProductOwnerSettings> = {},
  ): Promise<this> {
    const remote = mkdtempSync(path.join(tmpdir(), 'ah-product-remote-'));
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    git(this.cwd, 'init', '-q', '-b', 'main');
    mkdirSync(path.join(this.cwd, '.agent-hub'));
    writeFileSync(
      path.join(this.cwd, '.agent-hub/goals.md'),
      goalsFileContent({
        audience: 'Market traders',
        must: 'Show tomorrow’s orders.',
        mustNot: 'A till or an accounting program.',
        measures: [{ id: 'traders', name: 'Traders', source: 'entered_number', unit: 'traders' }],
        notes: '',
      }),
    );
    git(this.cwd, 'add', '-A');
    git(this.cwd, 'commit', '-q', '-m', 'first');
    git(this.cwd, 'remote', 'add', 'origin', remote);
    git(this.cwd, 'push', '-q', '-u', 'origin', 'main');
    git(this.cwd, 'remote', 'set-head', 'origin', 'main');
    await request
      .post('/api/projects')
      .send({ id: this.id, name: 'Orders', cwd: this.cwd })
      .expect(201);
    await request
      .post('/api/agents')
      .send({ id: `${this.id}-dev`, projectId: this.id, name: 'Dev', role: 'dev' })
      .expect(201);
    this.project = routeDeps.findProject(this.id)!;
    this.project.githubRepo = 'acme/orders';
    this.project.visibility = 'shared';
    if (over) {
      this.project.autonomy = autonomy({
        ...{ ownerUserId: owner, productOwner: settings },
        ...over,
      });
    }
    this.measure(10);
    this.restart();
    return this;
  }

  restart(): void {
    __resetPlanningIdle();
    this.runner = createProductOwner(this.deps);
  }

  measure(value: number, at = clock): void {
    recordGoalValue(getDb(), this.id, 'entered_number:traders', value, new Date(at), owner);
  }

  tick = async (ms = PRODUCT_OWNER_TICK_MS): Promise<void> => {
    clock += ms;
    vi.setSystemTime(clock);
    await this.runner.tick();
    await this.turn;
  };
  /** Past the wait after a completion, and through planning and the start. */
  async go(): Promise<void> {
    await this.tick(0);
    await this.tick(COMPLETION_SETTLE_MS);
    for (let i = 0; i < 3; i++) await this.tick();
  }

  get board(): { board: { id: string }; columns: Array<{ id: string; name: string }> } {
    const board = getStmts().getKanbanBoard.get(this.id) as { id: string };
    return { board, columns: getStmts().getKanbanColumns.all(board.id) as never };
  }
  column = (name: string) => this.board.columns.find((c) => c.name === name)!.id;
  epics = () => getStmts().getKanbanEpics.all(this.board.board.id) as KanbanEpicRow[];
  epic = (name: string) => this.epics().find((e) => e.name === name)!;
  cards = (epicId: string) => getStmts().getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
  phases = (epicId: string) =>
    getStmts().getKanbanPhasesByEpic.all(epicId) as Array<{ id: string; name: string }>;
  runs = () => listProductRuns(this.id);
  wire = () =>
    productOwnerWire(this.project, { canChange: true, isSessionBusy: () => false, now: clock })!;
  last = (): ProductRunWire => this.wire().runs[0]!;

  async card(title: string, more: Record<string, unknown> = {}): Promise<string> {
    await request.get(`/api/projects/${this.id}/board`).expect(200);
    const res = await request.post(`/api/projects/${this.id}/board/cards`).send({
      title,
      columnId: this.column('To Do'),
      sessionId: null,
      description: TICKET,
      ...more,
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    return res.body.id;
  }
  /** A card the Hub filed from production, known by its source. */
  async signal(title: string, source = 'signal'): Promise<string> {
    const id = await this.card(title);
    getStmts().setKanbanCardProvenance.run(source, `src-${id}`, '{"source":"log_issue"}', id);
    return id;
  }

  /** An epic with one ticket, started by an agent unless a person did. */
  async running(name: string, by: 'agent' | 'person' = 'agent'): Promise<string> {
    const base = `/api/projects/${this.id}/board`;
    await request.get(base).expect(200);
    const { body: epic } = await request.post(`${base}/epics`).send({ name }).expect(200);
    const { body: phase } = await request
      .post(`${base}/phases`)
      .send({ epicId: epic.id, name: 'Build' })
      .expect(200);
    await this.card(`Ticket of ${name}`, { epicId: epic.id, phaseId: phase.id });
    recordEpicStart(
      this.project,
      epic.id,
      by === 'agent'
        ? { agent: { agentId: `${this.id}-dev`, sessionId: null } }
        : { approvedBy: owner, agent: null },
    );
    getDb().prepare('UPDATE kanban_phases SET autonomous_running = 1 WHERE id = ?').run(phase.id);
    return epic.id;
  }
  /** Every ticket is done, and the scheduler noticed. */
  finish(epicId: string): void {
    getDb()
      .prepare('UPDATE kanban_cards SET column_id = ? WHERE epic_id = ?')
      .run(this.column('Done'), epicId);
    getDb()
      .prepare('UPDATE kanban_phases SET autonomous_running = 0, autonomous = 0 WHERE epic_id = ?')
      .run(epicId);
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(epicId);
  }
  async completed(name = 'First version'): Promise<string> {
    const id = await this.running(name);
    this.finish(id);
    return id;
  }

  async handIn(sessionId: string, body: Record<string, unknown>): Promise<void> {
    const res = await request
      .put(`/api/projects/${this.id}/product-owner/plan`)
      .set('x-agent-hub-session-id', sessionId)
      .send(body);
    this.answers.push({ status: res.status, body: res.body });
  }
  end = (sessionId: string, asked: string[] = []) =>
    endUnattendedTurn({ sessionId, text: 'Done.', asked, willResume: false }, null);

  /** The planning agent: writes the plan on the board through the API and hands in its case. */
  async plan(sessionId: string, plan: Plan = FEATURE, name = 'Find an order'): Promise<void> {
    const as = { 'x-agent-hub-session-id': sessionId };
    const base = `/api/projects/${this.id}/board`;
    if (plan.nothing) {
      await this.handIn(sessionId, { nothing: plan.nothing, leftOut: plan.leftOut ?? [] });
      return this.end(sessionId);
    }
    const linked = (getStmts().getSession.get(sessionId) as { linked_epic_id: string | null })
      .linked_epic_id;
    let epicId = linked;
    if (!epicId) {
      const made = await request
        .post(`${base}/epics`)
        .set(as)
        .send({ name, description: 'What it does.' });
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      epicId = made.body.id as string;
      await request
        .post(`${base}/spec-items`)
        .set(as)
        .send({ epicId, tag: 'data', title: 'Index', decision: 'None.', status: 'chosen' })
        .expect((r) => expect(r.status).toBeLessThan(300));
    }
    for (const p of this.phases(epicId)) {
      getDb()
        .prepare('DELETE FROM kanban_cards WHERE phase_id = ? AND source_type IS NULL')
        .run(p.id);
      getDb().prepare('DELETE FROM kanban_phases WHERE id = ?').run(p.id);
    }
    for (const [i, tickets] of plan.phases.entries()) {
      const { body: phase } = await request
        .post(`${base}/phases`)
        .set(as)
        .send({ epicId, name: `Phase ${i + 1}` })
        .expect(200);
      for (const t of tickets) {
        if (t.card) {
          getDb()
            .prepare('UPDATE kanban_cards SET epic_id = ?, phase_id = ? WHERE id = ?')
            .run(epicId, phase.id, t.card);
          continue;
        }
        const same = (getStmts().getKanbanCards.all(this.board.board.id) as KanbanCardRow[]).filter(
          (c) => c.title.startsWith(t.title),
        ).length;
        await this.card(same ? `${t.title} ${same + 1}` : t.title, {
          ...{ epicId, phaseId: phase.id, description: t.description ?? TICKET },
          ...(t.labels && { labels: t.labels }),
        });
      }
    }
    if (plan.case !== null) {
      await this.handIn(sessionId, { ...CASE, ...plan.case, leftOut: plan.leftOut ?? [] });
    }
    return this.end(sessionId);
  }
}

const world = (
  over?: Partial<NonNullable<Project['autonomy']>> | null,
  settings?: Partial<ProductOwnerSettings>,
) => new World().make(over, settings);

const input = (prompt: string, title: string): string =>
  prompt.split(`### ${title}\n`)[1]!.split('\n### ')[0]!.split('\n## ')[0]!.trim();

describe('after an epic an agent started', () => {
  it('plans the next one with a written case, and starts it', async () => {
    const w = await world();
    await w.completed();
    await w.go();
    const epic = w.epic('Find an order');
    expect(w.epics()).toHaveLength(2);
    expect(w.answers).toEqual([{ status: 200, body: { accepted: true } }]);
    expect(epicStart(epic.id)).toMatchObject({
      ...{ agent_started: 1, approved_by: null, agent_id: `${w.id}-product` },
    });
    expect(epicIsRunning(getStmts(), epic)).toBe(true);
    expect(w.last()).toMatchObject({
      ...{ trigger: 'epic_completed', state: 'started', epicId: epic.id },
      case: { ...CASE, measureName: 'Traders', reviews: [], leftOut: [] },
    });
    // Readable with the epic, for people and for the agents that build it.
    expect(epic.description).toMatch(/^What it does\.\n\n## Why this epic\n\nGoal: Traders/);
    expect(epic.description).toContain('Not doing: No map.');
    const session = getStmts().getSession.get(w.sessions[0]!) as Record<string, unknown>;
    expect(session).toMatchObject({ agent_id: `${w.id}-product`, owner_user_id: owner });
    expect(w.deps.startEpic).toHaveBeenCalledTimes(1);
  });

  it('hands the planner every input, the boundary and the platform rules', async () => {
    const w = await world();
    getDb()
      .prepare(
        `INSERT INTO support_tickets (id, project_id, type, subject, body, reporter_email)
         VALUES (?, ?, 'feature_request', ?, 'My private story', 'ann@example.com')`,
      )
      .run(randomUUID(), w.id, 'Export for ann@example.com, call +49 170 1234567');
    await w.card('Dark theme', { labels: 'feature' });
    await w.completed();
    await w.go();
    const prompt = w.prompts[0]!;
    expect(prompt).toContain('> A till or an accounting program.');
    expect(input(prompt, 'Open problems in production')).toMatch(/^None/);
    expect(input(prompt, 'Setup of the project')).toContain('`finalize_checks` is missing');
    expect(input(prompt, 'Goals and their measures')).toContain('`traders` Traders');
    expect(input(prompt, 'Goals and their measures')).toContain('10 traders');
    expect(input(prompt, 'Support tickets and votes')).toContain('feature request, medium: 1 open');
    expect(input(prompt, 'Support tickets and votes')).toContain('Export for [redacted]');
    expect(input(prompt, 'Use of the live app')).toContain('No visit was ever recorded');
    expect(input(prompt, 'How changes went in the last 30 days')).toBe('Nothing was merged.');
    expect(input(prompt, 'Open backlog')).toContain('feature): Dark theme');
    expect(input(prompt, 'Costs and caps')).toContain('this month so far');
    expect(input(prompt, 'What you planned before')).toContain('first plan');
    for (const secret of ['private story', 'ann@example', '1234567']) {
      expect(prompt).not.toContain(secret);
    }
    expect(prompt).toContain('10 tickets');
    expect(prompt).toContain('compose file');
    // Of the launch only.
    expect(prompt).not.toContain('launch:deploy_config');
    expect(isUnattendedSession(w.sessions[0]!)).toBe(false);
  });

  it('goes on without an input that cannot be read', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const remove = registerProductInput({
      ...{ key: 'test_broken', title: 'Broken input', order: 1 },
      read: () => Promise.reject(new Error('no')),
      render: () => '',
    });
    try {
      const w = await world();
      await w.completed();
      await w.go();
      expect(input(w.prompts[0]!, 'Broken input')).toContain('could not read this');
      expect(w.last().state).toBe('started');
      expect(quiet).toHaveBeenCalled();
    } finally {
      remove();
    }
  });

  it('waits on a supervised project until a person allows it', async () => {
    const w = await world({ level: 'supervised' });
    await w.completed();
    await w.go();
    const epic = w.epic('Find an order');
    const approval = pendingEpicStartApproval(epic.id)!;
    expect(getApprovalRequest(approval)).toMatchObject({ userId: owner, target: 'Find an order' });
    expect(w.last()).toMatchObject({ state: 'waiting', approvalId: approval });
    await w.tick(HOUR);
    expect(epicStart(epic.id)).toBeNull();
    expect(epicIsRunning(getStmts(), epic)).toBe(false);
    answerApprovalRequest(approval, 'allow_once', owner);
    await vi.waitFor(() => expect(epicStart(epic.id)).toBeTruthy());
    await w.tick();
    expect(w.last()).toMatchObject({ state: 'started', approvalId: null });
    expect(epicStart(epic.id)).toMatchObject({ approved_by: owner, agent_started: 1 });
    expect(w.epics()).toHaveLength(2);
  });

  it('leaves an epic whose start was denied, and does not ask again', async () => {
    const w = await world({ level: 'supervised' });
    await w.completed();
    await w.go();
    answerApprovalRequest(pendingEpicStartApproval(w.epic('Find an order').id)!, 'deny', owner);
    await vi.waitFor(() => expect(pendingEpicStartApproval(w.epic('Find an order').id)).toBeNull());
    await w.tick();
    expect(w.last().state).toBe('denied');
    await w.tick(DAY);
    expect(w.prompts).toHaveLength(1);
    await w.tick(7 * DAY);
    await w.tick();
    expect(w.prompts).toHaveLength(2);
    expect(input(w.prompts[1]!, 'What you planned before')).toContain('denied its start');
  });

  it('asks nobody any more when the level becomes self-running', async () => {
    const w = await world({ level: 'supervised' });
    await w.completed();
    await w.go();
    const { id } = w.epic('Find an order');
    const approval = pendingEpicStartApproval(id)!;
    w.project.autonomy = { ...w.project.autonomy!, level: 'self_running' };
    await w.tick();
    await w.tick();
    await w.tick();
    expect(getApprovalRequest(approval)!.status).toBe('cancelled');
    expect(w.last().state).toBe('started');
  });

  it('acts on a completion the Hub was down for', async () => {
    const w = await world();
    const id = await w.running('First version');
    await w.tick();
    w.finish(id);
    clock += DAY;
    w.restart();
    await w.go();
    expect(w.last().state).toBe('started');
  });

  it('waits until the manager of the finished epic is done with it', async () => {
    const w = await world();
    const id = await w.completed();
    const manager = randomUUID();
    getStmts().createSession.run(manager, `${w.id}-dev`, 'm', 'claude-code', 'm', 0, 0, 1);
    getStmts().updateSessionMode.run('scoping', manager);
    getStmts().setSessionEpicPlanning.run(0, manager);
    getStmts().setEpicManagerSession.run(manager, id);
    w.busy.add(manager);
    await w.go();
    expect(w.prompts).toHaveLength(0);
    w.busy.clear();
    await w.go();
    expect(w.prompts).toHaveLength(1);
  });
});

describe('when it does not plan', () => {
  it('never beside an epic that is running, its own or a person’s', async () => {
    const w = await world({}, { minHoursBetweenEpics: 1 });
    await w.completed();
    await w.go();
    const own = w.last().epicId!;
    await w.completed('Another agent epic');
    await w.go();
    await w.tick(3 * DAY);
    expect(w.prompts).toHaveLength(1);
    expect(w.wire().hold!.code).toBe('epic_running');
    const person = await w.running('Of a person', 'person');
    w.finish(own);
    await w.go();
    expect(w.prompts).toHaveLength(1);
    w.finish(person);
    await w.go();
    expect(w.prompts).toHaveLength(2);
  });

  it('nor while the last one was stopped with open tickets', async () => {
    const w = await world({}, { minHoursBetweenEpics: 1 });
    await w.completed();
    await w.go();
    getDb()
      .prepare('UPDATE kanban_phases SET autonomous_running = 0, autonomous = 0 WHERE epic_id = ?')
      .run(w.last().epicId);
    await w.tick(8 * DAY);
    expect(w.wire().hold!.code).toBe('epic_unfinished');
    expect(w.prompts).toHaveLength(1);
  });

  it('after an epic a person started, until its schedule is up', async () => {
    const w = await world({}, { planEveryDays: 5 });
    w.finish(await w.running('Of a person', 'person'));
    await w.go();
    expect(w.prompts).toHaveLength(0);
    expect(w.wire()).toMatchObject({ hold: { code: 'not_due' } });
    await w.tick(5 * DAY);
    await w.go();
    expect(w.last()).toMatchObject({ trigger: 'schedule', state: 'started' });
  });

  it('nor by the schedule when that is off', async () => {
    const w = await world({}, { planEveryDays: 0 });
    await w.tick();
    await w.tick(80 * DAY);
    expect(w.prompts).toHaveLength(0);
    expect(w.wire().nextLookAt).toBeNull();
  });

  it('before the launch is over, although its epic is complete', async () => {
    const w = await world();
    createLaunchRun(w.project, { description: 'Orders.', createdBy: owner, now: clock });
    const epicId = await w.completed();
    patchLaunchRun(w.id, { epic_id: epicId, step: 'deploy' });
    await w.go();
    await w.tick(20 * DAY);
    expect(w.prompts).toHaveLength(0);
    expect(w.wire().hold!.code).toBe('launch');
    patchLaunchRun(w.id, { state: 'done', step: 'verify', ended_at: clock });
    await w.go();
    expect(w.last()).toMatchObject({ trigger: 'epic_completed', state: 'started' });
    getDb().prepare('DELETE FROM launch_runs').run();
  });

  it.each([
    ['paused', { paused: true }],
    ['turned off', { enabled: false }],
    ['without its owner', { ownerUserId: 'gone' }],
  ])('on a project that is %s', async (_name, over) => {
    const w = await world(over);
    await w.completed();
    await w.go();
    expect(w.prompts).toHaveLength(0);
    expect(w.runs()).toHaveLength(0);
    w.project.autonomy = autonomy({ ownerUserId: owner });
    await w.go();
    expect(w.last().state).toBe('started');
  });

  it('asks the gate before it plans and before it starts', async () => {
    const w = await world();
    const asked: string[] = [];
    let refuse = true;
    const remove = registerAutomaticWorkCheck('test_cap', (project, kind) => {
      if (project.id === w.id) asked.push(kind);
      return project.id === w.id && refuse ? 'test_cap' : null;
    });
    try {
      await w.completed();
      await w.go();
      expect(asked).toContain('product_owner');
      expect(w.prompts).toHaveLength(0);
      expect(w.wire().hold!.code).toBe('project_held');
      refuse = false;
      // The cap is reached while it plans.
      w.planner = [
        async (s) => {
          await w.plan(s);
          refuse = true;
        },
      ];
      await w.go();
      expect(w.last()).toMatchObject({ state: 'starting' });
      expect(w.deps.startEpic).not.toHaveBeenCalled();
      refuse = false;
      await w.go();
      expect(w.last().state).toBe('started');
    } finally {
      remove();
    }
  });

  it('more often than its settings allow', async () => {
    const w = await world({}, { minHoursBetweenEpics: 10, maxEpicsPerWeek: 2 });
    await w.completed();
    await w.go();
    w.finish(w.last().epicId!);
    await w.go();
    expect(w.wire().hold!.code).toBe('min_interval');
    expect(w.prompts).toHaveLength(1);
    await w.tick(10 * HOUR);
    await w.go();
    expect(w.prompts).toHaveLength(2);
    w.finish(w.last().epicId!);
    await w.tick(2 * DAY);
    await w.go();
    expect(w.wire().hold!.code).toBe('week_limit');
    expect(w.prompts).toHaveLength(2);
    expect(Date.parse(w.wire().nextLookAt!)).toBeGreaterThan(clock);
    await w.tick(6 * DAY);
    await w.go();
    expect(w.prompts).toHaveLength(3);
  });

  it('tighter than its settings allow by the time the plan is ready', async () => {
    const w = await world({}, { minHoursBetweenEpics: 1 });
    await w.completed();
    await w.go();
    w.finish(w.last().epicId!);
    w.planner = [
      async (s) => {
        await w.plan(s, FEATURE, 'Second');
        w.project.autonomy!.productOwner = { minHoursBetweenEpics: 24 };
      },
    ];
    await w.tick(HOUR);
    await w.go();
    expect(w.last()).toMatchObject({ state: 'starting', epicName: 'Second' });
    expect(w.wire().hold!.code).toBe('min_interval');
    expect(w.deps.startEpic).toHaveBeenCalledTimes(1);
    await w.tick(DAY);
    await w.go();
    expect(w.last()).toMatchObject({ state: 'started', epicName: 'Second' });
  });

  it('a plan that became too large while a cap held it, before it is planned again', async () => {
    const w = await world({}, { maxTickets: 3 });
    const tickets = (n: number): Plan => ({
      phases: [Array.from({ length: n }, (_, i) => ({ title: `Part ${i}` }))],
    });
    let held = false;
    const remove = registerAutomaticWorkCheck('test_cap', (project) =>
      project.id === w.id && held ? 'test_cap' : null,
    );
    try {
      w.planner = [
        async (s) => {
          await w.plan(s, tickets(3));
          held = true;
        },
        (s) => w.plan(s, tickets(2)),
      ];
      await w.completed();
      await w.go();
      expect(w.last().state).toBe('starting');
      w.project.autonomy!.productOwner = { maxTickets: 2 };
      held = false;
      await w.go();
      expect(w.prompts[1]).toContain('lowered the limit to 2 tickets');
      expect(w.last().state).toBe('started');
      expect(w.cards(w.last().epicId!)).toHaveLength(2);
      expect(w.epics()).toHaveLength(2);
      expect(w.deps.startEpic).toHaveBeenCalledTimes(1);
    } finally {
      remove();
    }
  });

  it('in a second Hub with a copy of the data', () => {
    const role = { secondary: 'a test', copiedData: () => true };
    expect(hubJobRefusal('product-owner', role)).toContain("a copy of another Hub's");
  });
});

describe('what comes first', () => {
  it('takes production cards before a feature, and names what is left out', async () => {
    const w = await world();
    const logs = await w.signal('Checkout fails');
    const deploy = await w.signal('A deploy was rolled back', 'deploy_health');
    const minor = await w.signal('Slow image');
    const plans: Plan[] = [
      FEATURE,
      { phases: [[{ title: '', card: logs }, { title: 'Search' }], [{ title: '', card: deploy }]] },
      {
        phases: [
          [
            { title: '', card: logs },
            { title: '', card: deploy },
          ],
          [{ title: 'Search' }],
        ],
        leftOut: [{ id: minor, reason: 'Seen once, and nobody was held up.' }],
      },
    ];
    w.planner = plans.map((p) => (s) => w.plan(s, p));
    await w.completed();
    await w.go();
    expect(input(w.prompts[0]!, 'Open problems in production')).toContain(logs);
    expect(w.answers[0]!).toMatchObject({ status: 422, body: { code: 'plan_refused' } });
    const first = w.answers[0]!.body.problems!.join('\n');
    for (const id of [logs, deploy, minor]) expect(first).toContain(id);
    await w.tick(HOUR);
    await w.tick();
    expect(w.answers[1]!.body.problems!.join('\n')).toContain('come before features');
    // The next session is told, and goes on with the same epic.
    expect(w.prompts[1]).toContain('The last attempt was not accepted');
    await w.tick(HOUR);
    await w.go();
    expect(w.answers[2]).toMatchObject({ status: 200 });
    expect(w.epics()).toHaveLength(2);
    const { id: epicId } = w.epic('Find an order');
    const [one, two] = w.phases(epicId);
    const inPhase = (p?: { id: string }) =>
      w
        .cards(epicId)
        .filter((c) => c.phase_id === p!.id)
        .map((c) => c.title);
    expect(inPhase(one).sort()).toEqual(['A deploy was rolled back', 'Checkout fails']);
    expect(inPhase(two)).toEqual(['Search']);
    expect(w.epic('Find an order').description).toContain('Seen once');
  });

  it('does not ask for a production card somebody works on', async () => {
    const w = await world();
    const id = await w.signal('Being fixed');
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(randomUUID(), id);
    await w.completed();
    await w.go();
    expect(w.last().state).toBe('started');
  });

  it('takes failing setup and bugs before features too', async () => {
    const w = await world();
    w.rows = [
      { id: 'qa_readiness', label: 'QA', state: 'failing', reason: 'x' } as SetupStatusItem,
      // Only a person can change a key or a Stripe setting, so no ticket has to.
      { id: 'stripe_account', label: 'Stripe', state: 'failing', reason: 'x' } as SetupStatusItem,
    ];
    const fix = { title: 'Repair QA', description: `${TICKET}\n- setup:qa_readiness` };
    const bug = { title: 'Wrong total', labels: 'bug' };
    w.planner = [
      (s) => w.plan(s, { phases: [[bug, { title: 'Search' }]] }),
      (s) => w.plan(s, { phases: [[fix, bug], [{ title: 'Search' }]] }),
    ];
    await w.completed();
    await w.go();
    const problems = w.answers[0]!.body.problems!.join('\n');
    expect(problems).toContain('setup:qa_readiness');
    expect(problems).not.toContain('stripe_account');
    expect(problems).toContain('"Search"');
    await w.tick(HOUR);
    await w.go();
    expect(w.last().state).toBe('started');
  });
});

describe('a plan that is not taken', () => {
  it.each<[string, Plan, RegExp]>([
    [
      'too many tickets',
      { phases: [Array.from({ length: 4 }, (_, i) => ({ title: `T${i}` }))] },
      /at most 3/,
    ],
    [
      'a ticket without criteria',
      { phases: [[{ title: 'T', description: 'x' }]] },
      /Acceptance criteria/,
    ],
    ['an unknown measure', { ...FEATURE, case: { measureId: 'made_up' } }, /traders \(Traders\)/],
    ['no case', { ...FEATURE, case: null }, /No written case was accepted/],
  ])('has %s', async (_name, plan, problem) => {
    const w = await world({}, { maxTickets: 3 });
    w.planner = [(s) => w.plan(s, plan)];
    await w.completed();
    await w.go();
    expect(w.last().reason ?? '').toMatch(problem);
    for (let i = 0; i < PRODUCT_MAX_ATTEMPTS + 2; i++) await w.tick(HOUR);
    expect(w.prompts).toHaveLength(PRODUCT_MAX_ATTEMPTS);
    expect(w.last()).toMatchObject({ state: 'failed', case: null });
    expect(w.epics()).toHaveLength(2);
    expect(w.notices).toHaveLength(1);
    expect(w.notices[0]).toMatchObject({ to: [owner] });
    expect(w.deps.startEpic).not.toHaveBeenCalled();
  });

  it('asked a person something', async () => {
    const w = await world();
    w.planner = [(s) => w.end(s, ['Should it have a map?']), (s) => w.plan(s)];
    await w.completed();
    await w.go();
    expect(w.last().reason).toContain('Should it have a map?');
    await w.tick(HOUR);
    await w.go();
    expect(w.last().state).toBe('started');
  });

  it.each(['before the run', 'while it plans'])(
    'is an epic somebody else made %s, also on a retry',
    async (when) => {
      const w = await world();
      const make = async () => {
        const id = await w.running('Of a person', 'person');
        getDb().prepare('DELETE FROM epic_plan_approvals WHERE epic_id = ?').run(id);
        getDb()
          .prepare('UPDATE kanban_phases SET autonomous_running = 0 WHERE epic_id = ?')
          .run(id);
        return id;
      };
      let theirs = when === 'before the run' ? await make() : '';
      const adopt = async (s: string) => {
        theirs ||= await make();
        getStmts().updateSessionLinkedEpic.run(theirs, s);
        await w.handIn(s, CASE);
        await w.end(s);
      };
      w.planner = [adopt, adopt, (s) => w.plan(s)];
      await w.completed();
      await w.go();
      await w.tick(HOUR);
      await w.tick();
      expect(w.answers).toHaveLength(2);
      for (const { body } of w.answers) {
        expect(body.problems).toEqual([expect.stringContaining('created no epic')]);
      }
      expect(w.prompts[1]).not.toContain(theirs);
      await w.tick(HOUR);
      await w.go();
      expect(w.last()).toMatchObject({ state: 'started', epicName: 'Find an order' });
      expect(epicStart(theirs)).toBeNull();
    },
  );

  it('does not keep a session that looked at another epic from starting its own', async () => {
    const w = await world();
    const other = await w.completed();
    w.planner = [
      async (s) => {
        await w.plan(s);
        getStmts().updateSessionLinkedEpic.run(other, s);
      },
    ];
    await w.go();
    expect(w.last()).toMatchObject({ state: 'started', epicName: 'Find an order' });
  });

  it('makes a second epic, which the board refuses', async () => {
    const w = await world();
    const second = vi.fn();
    w.planner = [
      async (s) => {
        const send = (name: string) =>
          request
            .post(`/api/projects/${w.id}/board/epics`)
            .set('x-agent-hub-session-id', s)
            .send({ name });
        await send('One').expect(200);
        second((await send('Two')).body.code);
        await w.end(s);
      },
    ];
    await w.completed();
    await w.go();
    expect(second).toHaveBeenCalledWith('run_has_epic');
  });
});

describe('nothing worth building', () => {
  it('is an answer: it starts nothing and looks again on its schedule', async () => {
    const w = await world({}, { planEveryDays: 4 });
    w.planner = [
      (s) => w.plan(s, { phases: [], nothing: 'Nobody uses it yet.' }),
      (s) => w.plan(s),
    ];
    await w.completed();
    await w.go();
    expect(w.last()).toMatchObject({
      ...{ state: 'nothing_to_do', reason: 'Nobody uses it yet.', epicId: null, case: null },
    });
    expect(w.epics()).toHaveLength(1);
    await w.tick(3 * DAY);
    expect(w.prompts).toHaveLength(1);
    await w.tick(DAY);
    await w.go();
    expect(w.last()).toMatchObject({ trigger: 'schedule', state: 'started' });
    expect(input(w.prompts[1]!, 'What you planned before')).toContain('Nobody uses it yet.');
  });

  it('is not one while something in production is broken, without a reason', async () => {
    const w = await world();
    const id = await w.signal('Checkout fails');
    w.planner = [
      (s) => w.plan(s, { phases: [], nothing: 'All good.' }),
      (s) =>
        w.plan(s, {
          ...{ phases: [], nothing: 'All good.' },
          leftOut: [{ id, reason: 'It is a test account.' }],
        }),
    ];
    await w.completed();
    await w.go();
    expect(w.answers[0]!).toMatchObject({ status: 422 });
    await w.tick(HOUR);
    await w.go();
    expect(w.last()).toMatchObject({
      ...{ state: 'nothing_to_do', reason: 'All good.' },
      leftOut: [{ id, reason: 'It is a test account.' }],
    });
    w.planner = [(s) => w.plan(s, { phases: [], nothing: 'All good.' })];
    await w.tick(7 * DAY);
    await w.go();
    expect(input(w.prompts.at(-1)!, 'What you planned before')).toContain('It is a test account.');
  });
});

describe('what an epic did to its measure', () => {
  const settings = { measureDays: 3, minHoursBetweenEpics: 1, planEveryDays: 5 };
  async function shipped(value: number | null, badPlans = 0): Promise<World> {
    const w = await world({}, settings);
    await w.completed();
    await w.go();
    w.finish(w.last().epicId!);
    // The plan right after it: too early to judge.
    w.planner = [
      (s) => w.plan(s, { phases: [], nothing: 'Wait for the numbers.' }),
      ...Array.from({ length: badPlans }, () => (s: string) => w.end(s)),
      (s) => w.plan(s, FEATURE, 'Second'),
    ];
    w.prompts.length = 0;
    await w.tick(HOUR);
    await w.go();
    expect(w.last().state).toBe('nothing_to_do');
    expect(input(w.prompts[0]!, 'What you planned before')).toContain('too early to say');
    if (value !== null) w.measure(value, clock + DAY);
    await w.tick(5 * DAY);
    await w.go();
    return w;
  }

  it('takes the measure from the moment the epic started, however late that is noticed', async () => {
    const w = await world({ level: 'supervised' }, settings);
    await w.completed();
    await w.go();
    const { id } = w.epic('Find an order');
    const startedAt = clock;
    answerApprovalRequest(pendingEpicStartApproval(id)!, 'allow_once', owner);
    await vi.waitFor(() => expect(epicStart(id)).toBeTruthy());
    // The Hub shows another organization for two days, and the epic helps meanwhile.
    clock += 2 * DAY;
    w.measure(25);
    w.restart();
    await w.tick();
    expect(w.runs()[0]).toMatchObject({
      ...{ state: 'started', measure_before: 10 },
    });
    // Waiting for the start moves the clock a little.
    expect(w.runs()[0]!.epic_started_at! - startedAt).toBeLessThan(HOUR);
    w.finish(id);
    w.planner = [(s) => w.plan(s, { phases: [], nothing: 'Wait.' })];
    await w.go();
    w.measure(26, clock + DAY);
    await w.tick(6 * DAY);
    await w.go();
    expect(w.wire().runs.at(-1)!.result).toMatchObject({ result: 'moved', before: 10, after: 26 });
  });

  it.each([
    ['before anything followed it', false],
    ['after a run followed it', true],
  ])('counts from the last completion when tickets were added %s', async (_when, followed) => {
    const w = await world({}, settings);
    await w.completed();
    await w.go();
    const own = w.last().epicId!;
    const shippedAt = () => w.runs().find((r) => r.epic_id === own)!.epic_shipped_at;
    w.planner = [(s) => w.plan(s, { phases: [], nothing: 'Wait.' })];
    w.finish(own);
    await w.tick();
    expect(shippedAt()).toBe(clock);
    if (followed) {
      await w.tick(HOUR);
      await w.go();
      expect(w.last().state).toBe('nothing_to_do');
    }
    // The manager files what it found missing in its wrap-up.
    await w.card('Follow-up', { epicId: own, phaseId: w.phases(own)[0]!.id });
    await w.tick();
    expect(shippedAt()).toBeNull();
    w.measure(10, clock + DAY);
    await w.tick(4 * DAY);
    await w.go();
    w.finish(own);
    await w.tick();
    expect(shippedAt()).toBe(clock);
    w.measure(30, clock + DAY);
    await w.tick(6 * DAY);
    await w.go();
    const result = w.wire().runs.find((r) => r.epicId === own)!.result;
    expect(result).toMatchObject({ result: 'moved', before: 10, after: 30 });
  });

  it('names one whose measure did not move in the next plan', async () => {
    const w = await shipped(10);
    expect(w.prompts[1]).toContain('"Find an order": its measure Traders did not move');
    const { case: written, state } = w.last();
    expect(state).toBe('started');
    expect(written!.reviews).toMatchObject([
      { epicName: 'Find an order', result: 'not_moved', before: 10, after: 10 },
    ]);
    // Written by the Hub, whatever the agent wrote.
    expect(w.epic('Second').description).toContain('its measure Traders did not move');
    expect(w.wire().runs.at(-1)!.result).toMatchObject({ result: 'not_moved' });
  });

  it('names it also when the first plan after it was not taken', async () => {
    const w = await shipped(10, 2);
    expect(w.last()).toMatchObject({ state: 'planning' });
    for (let i = 0; i < 2; i++) {
      await w.tick(HOUR);
      await w.go();
    }
    expect(w.prompts).toHaveLength(4);
    for (const prompt of w.prompts.slice(1)) expect(prompt).toContain('Traders did not move');
    expect(w.last()).toMatchObject({
      state: 'started',
      case: { reviews: [{ epicName: 'Find an order', result: 'not_moved' }] },
    });
    expect(w.epic('Second').description).toContain('its measure Traders did not move');
    // Once it was named, the plan after that is not told again.
    w.finish(w.last().epicId!);
    await w.tick(HOUR);
    await w.go();
    expect(w.last().id).not.toBe(w.runs()[1]!.id);
    expect(w.prompts.at(-1)).not.toContain('## What became of earlier epics');
  });

  it.each(['before', 'after'] as const)(
    'is unknown when the measure could not be read %s it',
    async (side) => {
      const w = await world({}, settings);
      await w.completed();
      const gap = (at: number) =>
        recordGoalGap(getDb(), w.id, 'entered_number:traders', 'Nobody measured.', new Date(at));
      // The value of the day before stays in the history and must not stand in.
      w.measure(10, clock - DAY);
      if (side === 'before') gap(clock);
      await w.go();
      w.finish(w.last().epicId!);
      w.planner = [
        (s) => w.plan(s, { phases: [], nothing: 'Wait for the numbers.' }),
        (s) => w.plan(s, FEATURE, 'Second'),
      ];
      w.prompts.length = 0;
      await w.tick(HOUR);
      await w.go();
      w.measure(20, clock + DAY);
      if (side === 'after') gap(clock + 2 * DAY);
      await w.tick(5 * DAY);
      await w.go();
      expect(w.last().case!.reviews).toMatchObject([
        { result: 'unknown', reason: expect.stringContaining('Nobody measured.') },
      ]);
      expect(w.prompts[1]).toContain('whether its measure moved is not known. The measure could');
      expect(w.prompts[1]).not.toContain('did not move');
    },
  );

  it.each([
    [14, 'moved'],
    [4, 'not_moved'],
    [null, 'unknown'],
  ] as const)('judges %s as %s', async (value, result) => {
    const w = await shipped(value);
    expect(w.last().case!.reviews).toMatchObject([{ result }]);
  });
});

describe('what the Hub refuses the product owner', () => {
  it('gets no ticket and no work outside planning', async () => {
    const w = await world();
    await w.completed();
    await w.go();
    const agent = findProductAgent(w.project)!;
    expect(w.project.agents.filter((a) => a.role === 'product')).toEqual([agent]);
    expect(agentAcceptsAutonomousTickets(agent)).toBe(false);
    expect(agentAcceptsAutonomousTickets({ ...agent, isDev: true })).toBe(false);
    expect(pickMainDevAgent({ ...w.project, agents: [agent] })).toBeNull();
    const card = getStmts().getKanbanCard.get(await w.card('A ticket')) as KanbanCardRow;
    const assigned = await assignKanbanCard(routeDeps, {
      ...{ card, projectId: w.id, agentId: agent.id, ownerUserId: owner },
    });
    expect(assigned).toMatchObject({ ok: false, body: { code: 'product_agent_no_tickets' } });
    await request.patch(`/api/agents/${agent.id}`).send({ isDev: true }).expect(400);
    await request.patch(`/api/agents/${agent.id}`).send({ role: 'dev' }).expect(400);
    await request
      .post('/api/agents')
      .send({ id: `${w.id}-two`, projectId: w.id, name: 'Two', role: 'product' })
      .expect(400);
    const sessions = `/api/agents/${agent.id}/sessions`;
    await request.post(sessions).send({ name: 'x', session_mode: 'chat' }).expect(400);
    const talk = await request.post(sessions).send({ name: 'Why this?' });
    expect(talk.status).toBeLessThan(300);
    expect(talk.body.session_mode).toBe('consult');
  });

  it('cannot change goals, caps, the list of actions, its limits or a pause', async () => {
    const w = await world();
    let refused: number[] = [];
    w.planner = [
      async (s) => {
        const as = { 'x-agent-hub-session-id': s };
        const base = `/api/projects/${w.id}`;
        const patch = (value: unknown) => request.patch(base).set(as).send({ autonomy: value });
        const answers = [
          await patch({ modelSpend: { dailyUsd: 999 } }),
          await patch({ alwaysAsk: [] }),
          await patch({ productOwner: { maxTickets: 30 } }),
          await patch({ level: 'self_running' }),
          await request.post(`${base}/autonomy/resume`).set(as).send({}),
          await request.put(`${base}/goals`).set(as).send({ version: null, content: 'x' }),
        ];
        refused = answers.map((r) => r.status);
        await w.plan(s);
      },
    ];
    await w.completed();
    await w.go();
    expect(refused).toEqual([403, 403, 403, 403, 403, 403]);
    expect(w.project.autonomy!.productOwner).toEqual({});
  });

  it('hears of its plan only from the session that plans', async () => {
    const w = await world();
    await w.completed();
    await w.go();
    const url = `/api/projects/${w.id}/product-owner/plan`;
    await request.put(url).send(CASE).expect(403);
    // The same session once its run is over, now as the manager of the epic.
    const late = await request.put(url).set('x-agent-hub-session-id', w.sessions[0]!).send(CASE);
    expect(late.body.code).toBe('not_planning');
    await request.put(url).send({ goal: 'x' }).expect(400);
  });
});

describe('a project created without the option', () => {
  it('has no product owner, and nothing follows its epics', async () => {
    const w = await world(null);
    await withEverythingRefused(async () => {
      w.finish(await w.running('Of a person', 'person'));
      getDb()
        .prepare(
          `INSERT INTO epic_plan_approvals (epic_id, agent_started) VALUES (?, 1)
           ON CONFLICT DO NOTHING`,
        )
        .run(w.epic('Of a person').id);
      await w.go();
      await w.tick(60 * DAY);
    });
    expect(w.prompts).toEqual([]);
    expect(w.epics()).toHaveLength(1);
    expect(w.project.agents.map((a) => a.role)).not.toContain('product');
    for (const table of ['runs', 'epics', 'projects']) {
      const count = getDb().prepare(
        `SELECT COUNT(*) FROM product_owner_${table} WHERE project_id = ?`,
      );
      expect(count.pluck().get(w.id)).toBe(0);
    }
    const res = await request.get(`/api/projects/${w.id}/product-owner`).expect(404);
    expect(res.body.code).toBe('autonomy_only_at_creation');
    await request.put(`/api/projects/${w.id}/product-owner/plan`).send(CASE).expect(404);
  });
});

it('forgets a deleted project', async () => {
  const w = await world();
  await w.completed();
  await w.go();
  expect(w.runs()).toHaveLength(1);
  deleteProjectScopedRows(getStmts(), w.project);
  expect(w.runs()).toHaveLength(0);
});
