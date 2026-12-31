/** The split of the shared machines and database, and the month a project sees. No AWS. */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from './config.js';
import { getDb, initDb } from './db.js';
import { closeInfraDb, initInfraDb } from './infra/infra-db.js';
import {
  replaceProductionCosts,
  type AwsCostStatus,
  type ProductionCostRow,
} from './infra/production-cost-store.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from './orgs.js';
import { recordEpicStart } from './epic-plan-approval.js';
import { PRODUCTION_APP_SIZES, type ProductionAppSize } from './preview/production-app-size.js';
import { recordPlacements } from './preview/production-placements.js';
import { insertDatabase, patchDatabase } from './preview/production-database-store.js';
import { DAY_MS, HOUR_MS, utcDay } from './production-costs.js';
import {
  forgetProjectCosts,
  projectCostDays,
  projectCosts,
  projectCostTotal,
} from './project-costs.js';
import { UNREPORTED_RUN_USD, countedModelSpend } from './project-spend-limit.js';
import { autonomy } from './test/autonomy.js';
import type { Project } from './types.js';
import {
  costBars,
  databaseEstimateText,
  hostingEstimateText,
} from '../shared/utils/projectCosts.js';

const JUNE = Date.UTC(2026, 5, 1);
const JULY = Date.UTC(2026, 6, 1);
const day = (n: number) => JUNE + (n - 1) * DAY_MS;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'project-costs-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  initInfraDb(dir);
});
afterEach(() => {
  config.productionCostProjectId = null;
  vi.useRealTimers();
  closeInfraDb();
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function place(
  projectId: string,
  from: number,
  to: number | null = null,
  { size = 'small' as ProductionAppSize, host = 'h1', orgId = getActiveOrgId() } = {},
) {
  const { cpus, memoryMib, diskGib } = PRODUCTION_APP_SIZES[size];
  getOrgsDb()
    .prepare(
      `INSERT INTO production_pool_reservations
         (id, org_id, project_id, slot, size, cpus, memory_mib, disk_gib, host_id, reserved_at, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...[randomUUID(), orgId, projectId, randomUUID(), size, cpus, memoryMib, diskGib],
      ...[host, from, to],
    );
  recordPlacements(from);
}

function database(projectId: string, from: number, gib: number | null, to: number | null = null) {
  const id = randomUUID();
  insertDatabase({
    ...{ id, orgId: getActiveOrgId(), projectId, name: `d_${id}`, password: 'p', now: from },
    limitBytes: 5 * 1024 ** 3,
  });
  patchDatabase(id, {
    ...{ state: 'ready', readyAt: from, removalRequestedAt: to, removedAt: to },
    storedBytes: gib === null ? null : gib * 1024 ** 3,
  });
}

/** What AWS reported for each day from `first` to `last`, fetched at `fetchedAt`. */
function bill(
  first: number,
  last: number,
  usd: Partial<Record<'hosting' | 'database', number>>,
  fetchedAt: number,
  awsStatus: AwsCostStatus = 'final',
) {
  const rows: ProductionCostRow[] = [];
  for (let n = first; n <= last; n++) {
    for (const [part, amountUsd] of Object.entries(usd)) {
      rows.push({ day: utcDay(day(n)), part: part as 'hosting', amountUsd, awsStatus });
    }
  }
  config.productionCostProjectId = 'aws';
  replaceProductionCosts(
    'aws',
    { startDay: utcDay(day(first)), endDay: utcDay(day(last + 1)) },
    rows,
    fetchedAt,
  );
}

function spend(projectId: string, usd: number | null, at: string, epicId: string | null = null) {
  getDb()
    .prepare(
      `INSERT INTO model_spend_turns
         (turn_id, project_id, epic_id, session_id, agent_id, engine, cost_usd, recorded_at)
       VALUES (?, ?, ?, 's', 'dev', 'any', ?, ?)`,
    )
    .run(randomUUID(), projectId, epicId, usd, at);
}

const june = (projectId: string, now = JULY + 5 * DAY_MS) =>
  projectCostTotal(projectId, JUNE, JULY, now);
const project = (id: string, over = {}): Project =>
  ({ id, name: id, autonomy: autonomy(over) }) as Project;

describe('hosting', () => {
  it('of all apps adds up to what the machines cost, idle room included', () => {
    place('a', JUNE);
    place('b', day(4) + 5 * HOUR_MS, day(20), { size: 'large', host: 'h2' });
    place('c', day(10), day(10) + HOUR_MS, { size: 'medium' });
    place('d', day(12), null, { orgId: 'another-org' });
    bill(1, 30, { hosting: 9.7 }, JULY + 5 * DAY_MS);
    const own = ['a', 'b', 'c'].map((id) => june(id).hostingUsd);
    const hosting = own.reduce((sum, usd) => sum + usd, 0);
    expect(own.every((usd) => usd > 0)).toBe(true);
    // The app of the other organization carries the rest.
    const other = getOrgsDb();
    other
      .prepare('UPDATE production_pool_reservations SET org_id = ? WHERE org_id = ?')
      .run(getActiveOrgId(), 'another-org');
    expect(hosting + june('d').hostingUsd).toBeCloseTo(30 * 9.7, 6);
  });

  it('charges an app that ran half the month half, at a rate and from the bill', () => {
    const whole = 30 * 24 * config.productionHostUsdPerHour;
    place('half', JUNE, day(16));
    expect(june('half').hostingUsd).toBeCloseTo(whole / 2, 6);
    bill(1, 30, { hosting: 6 }, JULY + 5 * DAY_MS);
    expect(june('half').hostingUsd).toBeCloseTo((30 * 6) / 2, 6);
    // Beside an app of the same size that stayed: half of what that one's place cost.
    place('beside', JUNE, day(16), { host: 'h2' });
    place('stayed', JUNE, day(16), { host: 'h2' });
    expect(june('beside').hostingUsd).toBeCloseTo(june('stayed').hostingUsd, 6);
  });

  it('counts a machine once, however many apps share it', () => {
    place('a', JUNE, day(2));
    place('b', JUNE, day(2), { size: 'medium' });
    const machineDay = 24 * config.productionHostUsdPerHour;
    expect(june('a').hostingUsd).toBeCloseTo(machineDay / 3, 6);
    expect(june('b').hostingUsd).toBeCloseTo((machineDay * 2) / 3, 6);
  });

  it('leaves days without an app to nobody', () => {
    place('a', day(3), day(4));
    bill(1, 30, { hosting: 6 }, JULY + 5 * DAY_MS);
    expect(june('a').hostingUsd).toBeCloseTo(6, 6);
  });
});

describe('the database', () => {
  it('is split by storage and hours, and adds up to what the service cost', () => {
    database('a', JUNE, 3);
    database('b', day(16), 1);
    database('new', day(30), null);
    bill(1, 30, { database: 4 }, JULY + 5 * DAY_MS);
    const [a, b, fresh] = ['a', 'b', 'new'].map((id) => june(id).databaseUsd) as [
      number,
      number,
      number,
    ];
    expect(a + b + fresh).toBeCloseTo(30 * 4, 6);
    expect(b).toBeCloseTo(15 * 4 * 0.25, 1);
    expect(fresh).toBeGreaterThan(0);
  });
});

describe('what a day is estimated from', () => {
  const now = day(10) + 12 * HOUR_MS;

  it('is the configured rate without AWS figures, and the page says so', () => {
    place('a', JUNE);
    database('a', JUNE, 1);
    const costs = projectCosts(project('a'), new Date(now));
    expect(costs.days).toHaveLength(10);
    expect(new Set(costs.days.map((d) => d.hostingBasis))).toEqual(new Set(['configured_rate']));
    expect(costs.monthToDate.hostingUsd).toBeCloseTo(9.5 * 24 * 0.21, 6);
    expect(costs.monthToDate.databaseUsd).toBeCloseTo(9.5 * 24 * 0.15, 6);
    expect(hostingEstimateText(costs)).toBe(
      'Hosting is an estimate: from the configured rate of $0.21 per machine and hour for 10 days. This app has 100% of the size reserved on the machines now.',
    );
    expect(databaseEstimateText(costs)).toContain('the configured rate of $0.15 per hour');
  });

  it('is the bill once a day settled, and the rate of those days for the newest', () => {
    place('a', JUNE);
    // The figures of days 8 and 9 are still too low: AWS adds to them.
    bill(1, 7, { hosting: 12 }, now);
    bill(8, 9, { hosting: 0.5 }, now);
    const costs = projectCosts(project('a'), new Date(now));
    expect(costs.days.map((d) => d.hostingBasis)).toEqual([
      ...Array<string>(7).fill('aws_bill'),
      ...Array<string>(3).fill('recent_aws_rate'),
    ]);
    expect(costs.days[8]!.hostingUsd).toBeCloseTo(12, 6);
    expect(costs.monthToDate.hostingUsd).toBeCloseTo(9.5 * 12, 6);
    expect(costs.hosting).toMatchObject({ billedDays: 7, rateDays: 3, usdPerHour: 0.5 });
    expect(hostingEstimateText(costs)).toContain(
      'from the AWS bill for 7 days and from the rate on recent AWS bills, $0.50 per machine and hour for 3 days',
    );
  });
});

it('shows a figure AWS has not called final apart from the bill, and uses it for the rate', () => {
  const now = day(10) + 12 * HOUR_MS;
  place('a', JUNE);
  bill(1, 4, { hosting: 12 }, now);
  bill(5, 6, { hosting: 12 }, now, 'estimated');
  bill(7, 7, { hosting: 12 }, now, 'unknown');
  const costs = projectCosts(project('a'), new Date(now));
  expect(costs.days.map((d) => d.hostingBasis)).toEqual([
    ...Array<string>(4).fill('aws_bill'),
    ...Array<string>(3).fill('aws_estimate'),
    ...Array<string>(3).fill('recent_aws_rate'),
  ]);
  expect(costs.hosting).toMatchObject({ billedDays: 4, provisionalDays: 3, rateDays: 3 });
  expect(costs.monthToDate.hostingUsd).toBeCloseTo(9.5 * 12, 6);
  expect(hostingEstimateText(costs)).toContain(
    'from the AWS bill for 4 days, from AWS figures that can still change for 3 days and from the rate on recent AWS bills, $0.50',
  );
});

describe('a bill of zero or less', () => {
  const now = day(10) + 12 * HOUR_MS;

  it('of zero makes the day free, for the machines and the database', () => {
    place('a', JUNE);
    place('b', JUNE, null, { size: 'large' });
    database('a', JUNE, 1);
    bill(1, 7, { hosting: 12, database: 4 }, now);
    bill(3, 3, { hosting: 0, database: 0 }, now);
    const costs = projectCosts(project('a'), new Date(now));
    expect(costs.days[2]).toMatchObject({
      ...{ hostingUsd: 0, databaseUsd: 0, totalUsd: 0 },
      ...{ hostingBasis: 'aws_bill', databaseBasis: 'aws_bill' },
    });
    expect(costs.hosting).toMatchObject({ billedDays: 7, rateDays: 3 });
    const settled = ['a', 'b'].map((id) => projectCostTotal(id, JUNE, day(8), now).hostingUsd);
    expect(settled[0]! + settled[1]!).toBeCloseTo(6 * 12, 6);
    // Free days do not make the days AWS has not billed yet cheaper.
    expect(costs.hosting.usdPerHour).toBeCloseTo(0.5, 6);
  });

  it("that is negative is split like a cost, and is the operator's on a day without apps", () => {
    place('a', day(2));
    place('b', day(2), null, { size: 'medium' });
    bill(1, 1, { hosting: -30 }, now);
    bill(2, 3, { hosting: 6 }, now);
    bill(4, 4, { hosting: -21 }, now);
    const total = (id: string) => projectCostTotal(id, JUNE, day(5), now).hostingUsd;
    expect(projectCostDays('a', day(4), day(5), now)[0]!.hostingUsd).toBeCloseTo(-7, 6);
    expect(total('a')).toBeCloseTo((6 + 6 - 21) / 3, 6);
    expect(total('a') + total('b')).toBeCloseTo(6 + 6 - 21, 6);
  });

  it('replaces the estimate, and no figure is not a zero', () => {
    place('a', JUNE);
    const third = () => projectCostDays('a', day(3), day(4), now)[0]!;
    const byRate = { hostingBasis: 'configured_rate', hostingUsd: expect.closeTo(24 * 0.21, 6) };
    // Fetched while the day was still growing.
    bill(3, 3, { hosting: 0 }, day(4) + HOUR_MS);
    expect(third()).toMatchObject(byRate);
    bill(3, 3, {}, now);
    expect(third()).toMatchObject(byRate);
    bill(3, 3, { hosting: 0 }, now);
    expect(third()).toMatchObject({ hostingBasis: 'aws_bill', hostingUsd: 0 });
  });

  it('on every recent day leaves the configured rate for the days after', () => {
    place('a', JUNE);
    bill(1, 7, { hosting: -1 }, now);
    const costs = projectCosts(project('a'), new Date(now));
    expect(costs.hosting).toMatchObject({ rateBasis: 'configured_rate', usdPerHour: 0.21 });
    expect(costs.monthToDate.hostingUsd).toBeCloseTo(-7 + 2.5 * 24 * 0.21, 6);
  });
});

describe('when the AWS source is changed', () => {
  it('uses nothing the old one read: only the configured rate without one', () => {
    const now = new Date(day(10) + 12 * HOUR_MS);
    place('a', JUNE);
    bill(1, 7, { hosting: 12 }, now.getTime());
    expect(projectCosts(project('a'), now).hosting).toMatchObject({ billedDays: 7 });
    for (const source of [null, 'another-project']) {
      config.productionCostProjectId = source;
      const costs = projectCosts(project('a'), now);
      expect(costs.hosting).toMatchObject({
        ...{ billedDays: 0, rateDays: 10, rateBasis: 'configured_rate', usdPerHour: 0.21 },
      });
      expect(costs.monthToDate.hostingUsd).toBeCloseTo(9.5 * 24 * 0.21, 6);
      expect(june('a').hostingUsd).toBeCloseTo(30 * 24 * 0.21, 6);
    }
    config.productionCostProjectId = 'aws';
    expect(projectCosts(project('a'), now).hosting.billedDays).toBe(7);
  });
});

describe('the month of a project', () => {
  const now = new Date(day(10) + 12 * HOUR_MS);

  it('adds up per day, per epic and in total, runs without a cost included', () => {
    place('a', day(5));
    const p = project('a', { totalSpend: { monthlyUsd: 100 } });
    spend('a', 99, '2026-05-31 23:59:59');
    spend('a', 3, '2026-06-02 10:00:00', 'gone-epic');
    spend('a', 4, '2026-06-09 10:00:00', 'agent-epic');
    spend('a', null, '2026-06-10 10:00:00');
    getDb().exec(
      `INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', 'a', 'Board');
       INSERT INTO kanban_epics (id, board_id, name) VALUES ('agent-epic', 'b', 'Checkout')`,
    );
    recordEpicStart(p, 'agent-epic', { agent: { agentId: 'x', sessionId: null } });
    const costs = projectCosts(p, now);
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    expect(costs.monthToDate.modelUsd).toBeCloseTo(7 + UNREPORTED_RUN_USD, 6);
    expect(costs.monthToDate.modelUsd).toBe(
      countedModelSpend(getDb(), 'a', '2026-06-01 00:00:00').usd,
    );
    for (const key of ['modelUsd', 'hostingUsd', 'databaseUsd', 'totalUsd'] as const) {
      expect(sum(costs.days.map((d) => d[key]))).toBeCloseTo(costs.monthToDate[key], 6);
    }
    expect(costs.epics).toEqual([
      {
        ...{ epicId: 'agent-epic', name: 'Checkout', modelUsd: 4 },
        startedBy: { agent: { id: 'x', name: null }, person: null },
      },
      { epicId: 'gone-epic', name: null, modelUsd: 3, startedBy: null },
    ]);
    expect(sum(costs.epics.map((e) => e.modelUsd)) + costs.outsideEpicsUsd).toBeCloseTo(
      costs.monthToDate.modelUsd,
      6,
    );
    expect(costs.model).toEqual({ estimatedUsd: UNREPORTED_RUN_USD, estimatedRuns: 1 });
    expect(costs).toMatchObject({ month: '2026-06', capUsd: 100, capReached: false });
    expect(costBars(costs.days).maxUsd).toBe(Math.max(...costs.days.map((d) => d.totalUsd)));
  });

  it('forecasts the current daily cost to the end, and the model spend of the last week', () => {
    place('a', day(5));
    spend('a', 50, '2026-05-01 10:00:00');
    spend('a', 14, '2026-06-08 10:00:00');
    const { forecast, monthToDate } = projectCosts(project('a'), now);
    expect(forecast.hostingUsd).toBeCloseTo(monthToDate.hostingUsd + 20.5 * 24 * 0.21, 4);
    expect(forecast.modelUsd).toBeCloseTo(14 + 20.5 * 2, 6);
    expect(forecast.totalUsd).toBeCloseTo(forecast.hostingUsd + forecast.modelUsd, 6);
  });

  it('shows model spend around the last deploys', () => {
    const deploy = getDb().prepare(
      `INSERT INTO deployments (id, project_id, environment, ref, status, completed_at)
       VALUES (?, 'a', 'production', 'main', ?, ?)`,
    );
    deploy.run('old', 'success', '2026-06-05 12:00:00');
    deploy.run('failed', 'error', '2026-06-07 12:00:00');
    deploy.run('new', 'success', '2026-06-10 06:00:00');
    spend('a', 1, '2026-06-04 13:00:00');
    spend('a', 2, '2026-06-05 12:00:00');
    spend('a', 8, '2026-06-06 12:00:00');
    expect(projectCosts(project('a'), now).deploys).toMatchObject([
      { id: 'new', before24hUsd: 0, after24hUsd: 0, afterOpen: true },
      { id: 'old', before24hUsd: 1, after24hUsd: 2, afterOpen: false },
    ]);
  });

  it('starts from zero for a new project with the id of a deleted one', () => {
    place('a', JUNE, day(5));
    place('other', JUNE, null, { host: 'h2' });
    database('a', JUNE, 1, day(5));
    const others = () => june('other').hostingUsd;
    const before = others();
    forgetProjectCosts('a', day(5));
    expect(june('a')).toMatchObject({ hostingUsd: 0, databaseUsd: 0 });
    place('a', day(6), day(7));
    expect(projectCostDays('a', JUNE, JULY).filter((d) => d.hostingUsd > 0)).toHaveLength(1);
    // What the deleted one used is not put on the others.
    expect(others()).toBeLessThanOrEqual(before);
  });
});
