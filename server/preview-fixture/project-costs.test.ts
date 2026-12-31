import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import config from '../config.js';
import { getDb, initDb } from '../db.js';
import { closeInfraDb, initInfraDb } from '../infra/infra-db.js';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { projectCosts } from '../project-costs.js';
import { autonomy } from '../test/autonomy.js';
import type { Project } from '../types.js';
import {
  COST_EPICS,
  SEEDED_TOTAL_CAP_USD,
  seedProjectCosts,
  type SeedCosts,
} from './project-costs.js';

const NOW = Date.UTC(2026, 5, 25, 12);
const project = (id: string) =>
  ({
    id,
    name: id,
    autonomy: autonomy({ totalSpend: { monthlyUsd: SEEDED_TOTAL_CAP_USD } }),
  }) as Project;
vi.mock('../project-model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../project-model.js')>()),
  findProject: (id: string) => project(id),
}));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'costs-fixture-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  initInfraDb(dir);
});
afterEach(() => {
  config.productionCostProjectId = null;
  closeInfraDb();
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

it('shows what the feature map says, and a second run changes nothing', () => {
  const db = getDb();
  db.exec("INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', 'month', 'Board')");
  for (const name of Object.values(COST_EPICS)) {
    db.prepare("INSERT INTO kanban_epics (id, board_id, name) VALUES (?, 'b', ?)").run(name, name);
  }
  const read = (kind: SeedCosts) => {
    seedProjectCosts(kind, 'owner', kind, NOW);
    return projectCosts(project(kind), new Date(NOW + 1000));
  };
  const month = read('month');
  expect(month.epics.map((e) => [e.name, !!e.startedBy?.person, !!e.startedBy?.agent])).toEqual([
    [COST_EPICS.person, true, false],
    [COST_EPICS.agent, false, true],
  ]);
  expect(month.hosting.billedDays).toBeGreaterThan(0);
  expect(month.hosting.rateDays).toBeGreaterThan(0);
  expect(month.monthToDate.databaseUsd).toBeGreaterThan(0);
  const billedAt = month.days.filter((d) => d.hostingBasis === 'aws_bill').map((d) => d.hostingUsd);
  expect(billedAt.filter((usd) => usd === 0)).toHaveLength(1);
  expect(billedAt.filter((usd) => usd < 0)).toHaveLength(1);
  expect(month.hosting.provisionalDays).toBe(1);
  expect(month.days.find((d) => d.hostingBasis === 'aws_estimate')).toMatchObject({
    ...{ day: '2026-06-21', hostingUsd: 0 },
  });
  expect(month.model.estimatedRuns).toBe(1);
  expect(month.deploys).toHaveLength(2);
  expect(read('month')).toEqual(month);
  expect(read('warned')).toMatchObject({ capReached: false, monthToDate: { totalUsd: 41 } });
  expect(read('capped')).toMatchObject({ capReached: true });
  const zero = { monthToDate: { totalUsd: 12 } };
  expect(read('corrected')).toMatchObject({ capReached: false, ...zero });
  expect(read('provisional')).toMatchObject({ capReached: true, ...zero });
});

it('keeps both kinds of stop as they are in the first days of a month', () => {
  const second = Date.UTC(2026, 5, 2, 12);
  for (const [kind, capReached] of [
    ['corrected', false],
    ['provisional', true],
  ] as const) {
    seedProjectCosts(kind, 'owner', kind, second);
    expect(projectCosts(project(kind), new Date(second + 1000))).toMatchObject({ capReached });
  }
});
