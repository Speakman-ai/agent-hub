import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { closeInfraDb, getInfraDb, initInfraDb } from './infra-db.js';
import {
  productionCostFigures,
  replaceProductionCosts,
  type AwsCostStatus,
} from './production-cost-store.js';

const DAY = '2026-06-01';
const WINDOW = { startDay: DAY, endDay: '2026-06-02' };
const SETTLES_AT = Date.parse('2026-06-04T00:00:00Z');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'production-costs-'));
  initInfraDb(dir);
});
afterEach(() => {
  closeInfraDb();
  rmSync(dir, { recursive: true, force: true });
});

const store = (
  amounts: Array<[usd: number, status: AwsCostStatus]>,
  { at = SETTLES_AT, source = 'aws' } = {},
) =>
  replaceProductionCosts(
    source,
    WINDOW,
    amounts.map(([amountUsd, awsStatus]) => ({
      ...{ day: DAY, part: 'hosting' as const, amountUsd, awsStatus },
    })),
    at,
  );
const read = (source = 'aws') =>
  productionCostFigures(source, WINDOW.startDay, WINDOW.endDay).map((f) => [
    f.amountUsd,
    f.settled,
  ]);

it('needs both the word of AWS and the age', () => {
  store([[1, 'final']], { at: SETTLES_AT - 1 });
  expect(read()).toEqual([]);
  // Nothing had settled, so this takes its place.
  store([[2, 'estimated']], { at: SETTLES_AT + 90 * 86_400_000 });
  expect(read()).toEqual([[2, false]]);
  store([[3, 'final']]);
  expect(read()).toEqual([[3, true]]);
  store([[4, 'final']], { at: SETTLES_AT - 1 });
  expect(read()).toEqual([[3, true]]);
});

it('takes a sum for as certain as its least certain amount', () => {
  store([
    [1, 'final'],
    [2, 'unknown'],
  ]);
  expect(read()).toEqual([[3, false]]);
  store([
    [1, 'final'],
    [2, 'final'],
  ]);
  expect(read()).toEqual([[3, true]]);
});

it('lets another source project start over', () => {
  store([[3, 'final']]);
  store([[5, 'estimated']], { source: 'other' });
  expect(read()).toEqual([]);
  expect(read('other')).toEqual([[5, false]]);
});

it('does not take figures stored before the status was kept for settled', () => {
  store([[0, 'final']]);
  getInfraDb().exec('ALTER TABLE production_cost_daily DROP COLUMN aws_status');
  closeInfraDb();
  initInfraDb(dir);
  expect(read()).toEqual([[0, false]]);
  store([[0, 'final']]);
  expect(read()).toEqual([[0, true]]);
});
