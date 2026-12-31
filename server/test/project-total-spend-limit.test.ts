/** The monthly total cap through the real app: the setting, the gate, the notices, the route. */
import type supertest from 'supertest';
import { randomUUID } from 'crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgent, createProject, getRequest } from './helpers.js';
import config from '../config.js';
import { getDb } from '../db.js';
import { getInfraDb, isInfraDbInitialized } from '../infra/infra-db.js';
import { parseProductionCostPage } from '../infra/cost-explorer-sync.js';
import { replaceProductionCosts } from '../infra/production-cost-store.js';
import { createMembership } from '../memberships-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { listNotifications } from '../notifications-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import {
  AutonomyPatchSchema,
  __resetAutomaticWorkLog,
  automaticWorkRefusal,
  automaticWorkStop,
  patchMayLoosen,
} from '../project-autonomy.js';
import { recordPlacements } from '../preview/production-placements.js';
import { findProject, getProjects } from '../project-model.js';
import { createSpendLimitNotices } from '../spend-limit-notices.js';
import { createUser } from '../users-store.js';
import type { Project } from '../types.js';

const NOON = new Date('2026-05-20T12:00:00Z');
let request: supertest.Agent;
beforeAll(async () => {
  request = await getRequest();
}, 60_000);
beforeEach(() => {
  __resetAutomaticWorkLog();
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
});
afterEach(() => {
  getOrgsDb().prepare('DELETE FROM production_pool_reservations').run();
  getOrgsDb().prepare('DELETE FROM production_pool_placements').run();
  config.productionCostProjectId = null;
  if (isInfraDbInitialized()) getInfraDb().prepare('DELETE FROM production_cost_daily').run();
  vi.useRealTimers();
});

function member(): string {
  const { id } = createUser({
    username: `total-${randomUUID()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  createMembership(id, getActiveOrgId(), 'Admin');
  return id;
}

const capped = async (monthlyUsd: number | null = 100): Promise<Project> => {
  const { id } = await createProject({
    autonomy: {
      level: 'self_running',
      modelSpend: { monthlyUsd: 1000 },
      ...(monthlyUsd !== null && { totalSpend: { monthlyUsd } }),
    },
  });
  const project = findProject(id as string)!;
  project.autonomy!.ownerUserId = member();
  return project;
};

function spend(projectId: string, usd: number | null, at = '2026-05-20 09:00:00') {
  getDb()
    .prepare(
      `INSERT INTO model_spend_turns
         (turn_id, project_id, session_id, agent_id, engine, cost_usd, recorded_at)
       VALUES (?, ?, 's', 'dev', 'any', ?, ?)`,
    )
    .run(randomUUID(), projectId, usd, at);
}

/** A place on a machine of its own, which costs $5.04 a day at the default rate. */
function hosted(projectId: string, since: string, cpus = 0.5) {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_pool_reservations
         (id, org_id, project_id, slot, size, cpus, memory_mib, disk_gib, host_id, reserved_at)
       VALUES (?, ?, ?, 'live', 'small', ?, 1024, 10, 'h', ?)`,
    )
    .run(randomUUID(), getActiveOrgId(), projectId, cpus, Date.parse(since));
  recordPlacements(Date.now());
}

/**
 * What AWS answers now for the machines, on each day from `first` to `last` of May.
 * `estimated`: its flag, null for an answer without one.
 */
function billed(first: number, last: number, usd: number, estimated: boolean | null = false) {
  config.productionCostProjectId = 'aws';
  const day = (n: number) => `2026-05-${String(n).padStart(2, '0')}`;
  const days = Array.from({ length: last - first + 1 }, (_, i) => day(first + i));
  replaceProductionCosts(
    'aws',
    { startDay: day(first), endDay: day(last + 1) },
    parseProductionCostPage({
      $metadata: {},
      ResultsByTime: days.map((d) => ({
        TimePeriod: { Start: d, End: d },
        ...(estimated !== null && { Estimated: estimated }),
        Groups: [
          {
            Keys: ['AgentHubCost$production-pool'],
            Metrics: { UnblendedCost: { Amount: String(usd), Unit: 'USD' } },
          },
        ],
      })),
    }),
    Date.now(),
  );
}

const check = (project: Project) =>
  createSpendLimitNotices({
    projects: () => getProjects().filter((p) => p.id === project.id),
    notify: (event) => handleBroadcastForNotifications(event, {}),
    projectViewers: () => [],
  }).check();
const titles = (project: Project) =>
  listNotifications(project.autonomy!.ownerUserId!)
    .items.map((n) => n.title)
    .sort();

describe('the monthly total cap', () => {
  it('counts hosting AWS has not reported yet, stops automatic work and tells the owner once', async () => {
    const project = await capped();
    // 19.5 days: $98.28.
    hosted(project.id, '2026-05-01T00:00:00Z');
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    for (let i = 0; i < 2; i++) await check(project);
    expect(titles(project)).toEqual([
      `${project.name} has used 80% of its monthly total spend cap`,
    ]);

    spend(project.id, null);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    expect(automaticWorkStop(project)).toMatchObject({
      reason: 'total_spend_cap',
      detail: expect.stringMatching(
        /\$100\.28 of \$100\.00 is used, of which \$100\.28 is an estimate for hosting, the database and 1 run that reported no cost\..*The live app keeps running\.$/,
      ),
    });
    for (let i = 0; i < 3; i++) await check(project);
    expect(titles(project)).toEqual([
      `${project.name} has used 80% of its monthly total spend cap`,
      `${project.name} reached its monthly total spend cap`,
    ]);
    // The option is not paused, so no Resume is offered, and a person still can work.
    expect(project.autonomy!.paused).toBe(false);
    const agent = await createAgent({ projectId: project.id, role: 'dev' });
    await request.post(`/api/agents/${agent.id}/sessions`).send({ name: 'By hand' }).expect(200);

    await request
      .patch(`/api/projects/${project.id}`)
      .send({ autonomy: { totalSpend: { monthlyUsd: 200 } } })
      .expect(200);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    expect(project.autonomy!.modelSpend).toEqual({ dailyUsd: null, monthlyUsd: 1000 });
  });

  it('is told after the month ended when it was reached after the last check', async () => {
    const project = await capped(10);
    vi.setSystemTime(new Date('2026-05-31T23:59:00Z'));
    await check(project);
    expect(titles(project)).toEqual([]);
    spend(project.id, 10, '2026-05-31 23:59:30');
    vi.setSystemTime(new Date('2026-06-01T00:00:10Z'));
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    for (let i = 0; i < 2; i++) await check(project);
    expect(titles(project)).toEqual([
      `${project.name} reached its monthly total spend cap in 2026-05`,
      `${project.name} used 80% of its monthly total spend cap in 2026-05`,
    ]);
  });

  it('stays reached when a larger app takes over part of the cost, until a higher cap or the next month', async () => {
    const project = await capped(2);
    hosted(project.id, '2026-05-20T00:00:00Z');
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    await check(project);
    hosted('larger-app', '2026-05-20T12:00:00Z', 2);
    vi.setSystemTime(new Date('2026-05-20T14:00:00Z'));

    const { body } = await request.get(`/api/projects/${project.id}/costs`).expect(200);
    expect(body.monthToDate.totalUsd).toBeCloseTo((2.94 * 7) / 11, 4);
    expect(body.capReached).toBe(true);
    expect(automaticWorkStop(project)).toMatchObject({
      reason: 'total_spend_cap',
      detail: expect.stringContaining('The cap was reached earlier this month'),
    });
    await check(project);
    expect(titles(project)).toHaveLength(2);

    const cap = (monthlyUsd: number) =>
      request
        .patch(`/api/projects/${project.id}`)
        .send({ autonomy: { totalSpend: { monthlyUsd } } })
        .expect(200);
    // A lower cap is no reason to go on.
    await cap(1.9);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    await cap(3);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    await cap(2);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    vi.setSystemTime(new Date('2026-06-01T00:00:10Z'));
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
  });

  it('is not reached by days AWS billed at zero', async () => {
    const project = await capped(20);
    billed(1, 17, 0);
    // 2.5 days at the rate: $12.60. All 19.5 would be $98.28.
    hosted(project.id, '2026-05-01T00:00:00Z');
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    const { body } = await request.get(`/api/projects/${project.id}/costs`).expect(200);
    expect(body).toMatchObject({ capReached: false, hosting: { billedDays: 17, rateDays: 3 } });
    expect(body.monthToDate.hostingUsd).toBeCloseTo(12.6, 6);
  });

  it('lets go when AWS billed less than estimated, and says so once', async () => {
    const project = await capped(50);
    hosted(project.id, '2026-05-01T00:00:00Z');
    await check(project);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');

    // A little less is not enough: $4 for 17 days and 2.5 days at what they cost before.
    billed(1, 17, 4);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    billed(1, 17, 0);
    billed(5, 5, -3);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    for (let i = 0; i < 3; i++) await check(project);
    const below = `${project.name} is below its monthly total spend cap again`;
    const all = [
      `${project.name} has used 80% of its monthly total spend cap`,
      below,
      `${project.name} reached its monthly total spend cap`,
    ];
    expect(titles(project)).toEqual(all);
    const notice = listNotifications(project.autonomy!.ownerUserId!).items.find(
      (n) => n.title === below,
    );
    expect(notice?.body).toContain('$9.60 of $50.00 is used');

    // Reached again in the same month: stopped, without a second notice.
    spend(project.id, 45);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    for (let i = 0; i < 2; i++) await check(project);
    expect(titles(project)).toEqual(all);
  });

  it.each([
    ['AWS still calls estimated', () => billed(1, 17, 0, true)],
    ['AWS gave no status for', () => billed(1, 17, 0, null)],
    [
      'stored before the status was kept',
      () => {
        billed(1, 17, 0);
        // As the column's default leaves them.
        getInfraDb().prepare("UPDATE production_cost_daily SET aws_status = 'unknown'").run();
      },
    ],
  ])('does not let go for older days at zero that %s, only once they settled', async (_, zero) => {
    const project = await capped(50);
    hosted(project.id, '2026-05-01T00:00:00Z');
    await check(project);
    const below = `${project.name} is below its monthly total spend cap again`;

    zero();
    for (let i = 0; i < 2; i++) {
      expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
      await check(project);
    }
    const { body } = await request.get(`/api/projects/${project.id}/costs`).expect(200);
    expect(body).toMatchObject({
      capReached: true,
      hosting: { billedDays: 0, provisionalDays: 17, rateDays: 3 },
    });
    expect(body.monthToDate.totalUsd).toBeCloseTo(12.6, 6);
    expect(titles(project)).not.toContain(below);

    billed(1, 17, 0);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    for (let i = 0; i < 2; i++) await check(project);
    // AWS calls them estimated again, and higher: what settled stays, and nothing starts over.
    billed(1, 17, 5, true);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    await check(project);
    expect(titles(project)).toEqual([
      `${project.name} has used 80% of its monthly total spend cap`,
      below,
      `${project.name} reached its monthly total spend cap`,
    ]);

    // A settled correction upwards counts, without a second notice.
    billed(1, 17, 5);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    await check(project);
    expect(titles(project)).toHaveLength(3);
  });

  it('says that AWS billed less although the cap was reached again before the check', async () => {
    const project = await capped(50);
    hosted(project.id, '2026-05-01T00:00:00Z');
    await check(project);
    billed(1, 17, 0);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    spend(project.id, 45);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    for (let i = 0; i < 2; i++) await check(project);
    const again = `${project.name} reached its monthly total spend cap again`;
    expect(titles(project).filter((t) => t === again)).toHaveLength(1);
    expect(titles(project)).toHaveLength(3);
    const notice = listNotifications(project.autonomy!.ownerUserId!).items.find(
      (n) => n.title === again,
    );
    expect(notice?.body).toMatch(/AWS billed less than.*\$57\.60 of \$50\.00.*No automatic work/);
  });

  it('is not let go when another app gets its first machine for a day already billed', async () => {
    const project = await capped(2);
    hosted(project.id, '2026-05-20T00:00:00Z');
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    // Takes over part of the day, and has no machine yet.
    getOrgsDb()
      .prepare(
        `INSERT INTO production_pool_reservations
           (id, org_id, project_id, slot, size, cpus, memory_mib, disk_gib, host_id, reserved_at)
         VALUES ('waiting', ?, 'waiting', 'live', 'medium', 2, 4096, 20, NULL, ?)`,
      )
      .run(getActiveOrgId(), Date.now());
    getOrgsDb()
      .prepare('UPDATE production_pool_reservations SET released_at = ?')
      .run(Date.parse('2026-05-21T00:00:00Z'));
    recordPlacements(Date.now());
    vi.setSystemTime(new Date('2026-05-23T01:00:00Z'));
    billed(20, 20, 4.8);
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    getOrgsDb()
      .prepare("UPDATE production_pool_reservations SET host_id = 'h2' WHERE id = 'waiting'")
      .run();
    recordPlacements(Date.now());
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
  });

  it('is not let go by a bill for another day while a larger app takes over the cost', async () => {
    const project = await capped(2);
    hosted(project.id, '2026-05-20T00:00:00Z');
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    hosted('larger-app', '2026-05-20T12:00:00Z', 2);
    billed(1, 17, 0);
    vi.setSystemTime(new Date('2026-05-20T14:00:00Z'));
    expect(automaticWorkRefusal(project, 'epic')).toBe('total_spend_cap');
    // Once AWS billed the day itself, its figure counts.
    vi.setSystemTime(new Date('2026-05-23T01:00:00Z'));
    billed(20, 20, 0);
    billed(21, 22, 0.1);
    getOrgsDb()
      .prepare('UPDATE production_pool_reservations SET released_at = ?')
      .run(Date.parse('2026-05-21T00:00:00Z'));
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
  });

  it('is optional: without one nothing is held, whatever it costs', async () => {
    const project = await capped(null);
    hosted(project.id, '2026-01-01T00:00:00Z');
    spend(project.id, 900);
    expect(automaticWorkRefusal(project, 'epic')).toBeNull();
    const { body } = await request.get(`/api/projects/${project.id}/autonomy`).expect(200);
    expect(body.limits).toMatchObject([
      { limit: 'model_spend', window: 'day' },
      { limit: 'model_spend', window: 'month' },
      { limit: 'total_spend', window: 'month', capUsd: null, reached: false },
    ]);
  });

  it('is raised only by a person, and does not replace the model spend cap', async () => {
    const project = await capped(10);
    expect(patchMayLoosen(AutonomyPatchSchema.parse({ totalSpend: { monthlyUsd: 20 } }))).toBe(
      true,
    );
    const patch = (autonomy: object) =>
      request.patch(`/api/projects/${project.id}`).send({ autonomy });
    await patch({ totalSpend: { monthlyUsd: 20 } })
      .set('X-Agent-Hub-Session-Id', 'some-session')
      .expect(403);
    await patch({ totalSpend: { monthlyUsd: 0 } }).expect(400);
    expect(project.autonomy!.totalSpend).toEqual({ monthlyUsd: 10 });
    const refused = await patch({ modelSpend: { monthlyUsd: null } }).expect(400);
    expect(refused.body.code).toBe('autonomy_model_spend_cap_required');
    await patch({ totalSpend: null }).expect(200);
    expect(project.autonomy!.totalSpend).toEqual({ monthlyUsd: null });
  });
});

describe('GET /api/projects/:projectId/costs', () => {
  it('gives the figures the cap goes by', async () => {
    const project = await capped();
    hosted(project.id, '2026-05-20T00:00:00Z');
    spend(project.id, 7);
    const { body } = await request.get(`/api/projects/${project.id}/costs`).expect(200);
    const { body: state } = await request.get(`/api/projects/${project.id}/autonomy`).expect(200);
    expect(body).toMatchObject({ month: '2026-05', capUsd: 100, capActive: true });
    expect(body.monthToDate).toMatchObject({ modelUsd: 7, databaseUsd: 0 });
    expect(body.monthToDate.hostingUsd).toBeCloseTo(12 * 0.21, 6);
    const total = state.limits.find((l: { limit: string }) => l.limit === 'total_spend');
    expect(body.monthToDate.totalUsd).toBeCloseTo(total.spentUsd, 9);
  });

  it('does not exist for a project created without the option, which is never held or told', async () => {
    const plain = findProject((await createProject()).id as string)!;
    hosted(plain.id, '2026-05-01T00:00:00Z');
    spend(plain.id, 5000);
    await request.get(`/api/projects/${plain.id}/costs`).expect(404);
    await request.get('/api/projects/no-such-project/costs').expect(404);
    const refused = await request
      .patch(`/api/projects/${plain.id}`)
      .send({ autonomy: { totalSpend: { monthlyUsd: 5 } } })
      .expect(409);
    expect(refused.body.code).toBe('autonomy_only_at_creation');
    expect(automaticWorkRefusal(plain, 'epic')).toBeNull();
    const notify = vi.fn();
    await createSpendLimitNotices({
      projects: () => [plain],
      notify,
      projectViewers: () => ['someone'],
    }).check();
    expect(notify).not.toHaveBeenCalled();
  });
});
