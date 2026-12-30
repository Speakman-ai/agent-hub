import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { readProductionEnvironment } from '../preview/production-environment.js';
import { PRODUCTION_STATES } from '../../shared/utils/productionEnvironment.js';
import { readProductionDomain } from '../preview/production-domains.js';
import { PRODUCTION_DOMAIN_STATES, domainHasEnded } from '../../shared/utils/productionDomain.js';
import type { Project } from '../types.js';
import {
  DOMAIN_SEEDS,
  PRODUCTION_SEEDS,
  seedProductionDomain,
  seedProductionEnvironment,
} from './production-environment.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'production-fixture-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
});
afterEach(() => {
  vi.unstubAllEnvs();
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

it('shows web addresses, and domains in the states a person can meet', () => {
  vi.stubEnv('AGENT_HUB_PREVIEW_FIXTURE', '1');
  const read = () =>
    Object.keys(DOMAIN_SEEDS).map((id) => {
      seedProductionDomain(id);
      return readProductionDomain({ id, name: id } as Project, null, true);
    });
  const first = read();
  const states = first.map((r) => r.domains[0]!.state);
  expect([...states, 'gave_up'].sort()).toEqual([...PRODUCTION_DOMAIN_STATES].sort());
  expect(states.some(domainHasEnded)).toBe(true);
  expect(first[0]!.address).toEqual({
    url: 'https://self-running-paused.example-apps.com',
    redirectsTo: 'https://example.com',
  });
  expect(read()).toEqual(first);
});
