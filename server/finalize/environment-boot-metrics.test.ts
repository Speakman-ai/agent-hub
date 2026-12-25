import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DbHandle } from '../db.js';
import { saveEnvironmentBoot, type EnvironmentBootEvent } from './environment-boot-metrics.js';
import { parseEnvironmentBoot } from './environment-boot.js';

const EVENT: EnvironmentBootEvent = {
  orgId: 'o2',
  projectId: 'p1',
  label: 'pr-7',
  backend: 'remote',
  outcome: 'failed',
  boot: { layerCache: 'miss', phases: { build: 90_000 } },
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('stores the boot in the database of the org the environment belongs to', () => {
  const run = vi.fn();
  const handleOf = vi.fn(
    () => ({ stmts: { insertFinalizeMetric: { run } } }) as unknown as DbHandle,
  );
  saveEnvironmentBoot(EVENT, handleOf);
  expect(handleOf).toHaveBeenCalledWith('o2');
  const [project, name, labels, value] = run.mock.calls[0];
  expect([project, name, value]).toEqual(['p1', 'finalize_environment_boot_seconds', 90]);
  expect(JSON.parse(labels)).toEqual({
    phase: 'build',
    environment: 'pr',
    backend: 'remote',
    outcome: 'failed',
    layer_cache: 'miss',
  });
});

it('never throws, so a report from a runner is still answered', () => {
  expect(() =>
    saveEnvironmentBoot(EVENT, () => {
      throw new Error('locked');
    }),
  ).not.toThrow();
  expect(() => saveEnvironmentBoot(EVENT, () => null)).not.toThrow();
});

it('takes only known phases with sane durations from an agent', () => {
  expect(parseEnvironmentBoot(undefined)).toBeNull();
  expect(parseEnvironmentBoot({ phases: { build: '9', other: 1 } })).toBeNull();
  expect(parseEnvironmentBoot({ layerCache: 'x', phases: { build: 9.6, health: 1e12 } })).toEqual({
    layerCache: 'off',
    phases: { build: 10 },
  });
});
