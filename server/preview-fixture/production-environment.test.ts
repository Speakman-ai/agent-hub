import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { readProductionEnvironment } from '../preview/production-environment.js';
import { PRODUCTION_STATES } from '../../shared/utils/productionEnvironment.js';
import { PRODUCTION_SEEDS, seedProductionEnvironment } from './production-environment.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'production-fixture-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

it('shows a production app in every state, and a second run changes nothing', () => {
  const read = () =>
    Object.keys(PRODUCTION_SEEDS).map((id) => {
      seedProductionEnvironment(id);
      return readProductionEnvironment(id);
    });
  const first = read();
  expect(new Set(first.map((r) => r.environment!.state))).toEqual(new Set(PRODUCTION_STATES));
  expect(first.find((r) => r.environment!.state === 'stopped')!.canRestart).toBe(true);
  expect(read()).toEqual(first);
  seedProductionEnvironment('ordinary-cursor');
  expect(readProductionEnvironment('ordinary-cursor').environment).toBeNull();
});
