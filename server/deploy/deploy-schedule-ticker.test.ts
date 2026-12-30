/**
 * Deploy schedule ticker — the node-cron registration + firing path that turns
 * an enabled schedule row into a cron-driven deployment. Every collaborator is
 * injected (getSchedule, listEnabledSchedules, prepareCheckout, loadConfig,
 * triggerDeployment, isEnvironmentDeployable, scheduleFn) so these tests never
 * touch the DB, spawn git, run a real runner, or arm a wall-clock timer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'fs';
import { mkdtemp } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { ScheduledTask } from 'node-cron';
import type {
  AppConfig,
  DeploymentEnvironmentScheduleRow,
  DeploymentRow,
  Project,
} from '../types.js';
import { PAUSED, autonomy } from '../test/autonomy.js';
import type { DeployConfig } from './deploy-config.js';
import { DeployConfigError } from './deploy-config.js';
import { EnvironmentBusyError, type TriggerDeploymentInput } from './deploy-orchestrator.js';
import { getDb } from '../db.js';
import { wipeTables } from '../test/destructive-db.js';
import { DEPLOY_SCHEDULE_NOTICE_EVENT } from './deploy-schedule-notice.js';
import { createSchedule, getSchedule, updateSchedule } from './deployment-schedule-store.js';
import {
  CATCH_UP_GRACE_MS,
  getRegisteredScheduleIds,
  handleDueSlot,
  initDeploySchedules,
  RECONCILE_INTERVAL_MS,
  reconcileDeploySchedules,
  refreshScheduleRegistration,
  runScheduledDeployment,
  stopAllDeploySchedules,
  unregisterSchedule,
  type DeployScheduleTickerDeps,
} from './deploy-schedule-ticker.js';

const PROJECT = {
  id: 'proj-sched-test',
  githubRepo: 'owner/repo',
  gitHost: 'agenthub',
} as unknown as Project;

const APP_CONFIG = { personalOAuth: {} } as unknown as AppConfig;

function scheduleRow(
  overrides: Partial<DeploymentEnvironmentScheduleRow> = {},
): DeploymentEnvironmentScheduleRow {
  return {
    id: 'sch-1',
    project_id: PROJECT.id,
    environment_name: 'prod',
    ref: 'main',
    cron: '0 3 * * *',
    timezone: 'America/New_York',
    owner_user_id: 'user-42',
    enabled: 1,
    meta: null,
    handled_through_ms: null,
    last_slot_ms: null,
    last_slot_status: null,
    created_at: '2026-07-02T00:00:00Z',
    updated_at: '2026-07-02T00:00:00Z',
    ...overrides,
  };
}

function configWith(...envs: string[]): DeployConfig {
  return {
    version: 1,
    preview: null,
    environments: new Map(
      envs.map((name) => [
        name,
        {
          name,
          approval: false,
          runsOn: 'ubuntu-24.04',
          timeoutMinutes: 30,
          origin: null,
          readiness: null,
          steps: [],
        },
      ]),
    ),
  };
}

function mockTrigger(id: string) {
  return vi.fn(async (_input: TriggerDeploymentInput) => ({ id }) as DeploymentRow);
}

/** A prepareCheckout seam that materializes a REAL temp dir so cleanup is observable. */
function makeCheckoutTracker() {
  const created: string[] = [];
  const prepareCheckout = vi.fn(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dst-test-'));
    created.push(dir);
    return { worktreePath: dir, resolvedRef: 'resolved-sha-abc' };
  });
  return { created, prepareCheckout };
}

/** A node-cron scheduleFn seam that returns a fake task with a `stop` spy. */
function makeScheduleFn() {
  const calls: Array<{ cron: string; options: unknown; stop: ReturnType<typeof vi.fn> }> = [];
  const scheduleFn = vi.fn((cronExpr: string, _fn: unknown, options: unknown) => {
    const stop = vi.fn();
    calls.push({ cron: cronExpr, options, stop });
    return { stop } as unknown as ScheduledTask;
  }) as unknown as DeployScheduleTickerDeps['scheduleFn'];
  return { calls, scheduleFn };
}

beforeEach(() => {
  stopAllDeploySchedules();
});
afterEach(() => {
  stopAllDeploySchedules();
});

describe('runScheduledDeployment', () => {
  const baseDeps = (over: Partial<DeployScheduleTickerDeps> = {}): DeployScheduleTickerDeps => ({
    broadcast: vi.fn(),
    config: APP_CONFIG,
    findProject: () => PROJECT,
    log: vi.fn(),
    ...over,
  });

  it('enqueues a deployment (trigger=schedule, triggeredBy=owner) for a deployable env', async () => {
    const { created, prepareCheckout } = makeCheckoutTracker();
    const row = scheduleRow();
    const triggerDeployment = mockTrigger('dep-1');

    await runScheduledDeployment(
      row,
      baseDeps({
        prepareCheckout,
        loadConfig: async () => configWith('prod'),
        isEnvironmentDeployable: () => true,
        getSchedule: () => row,
        triggerDeployment,
      }),
    );

    expect(triggerDeployment).toHaveBeenCalledTimes(1);
    const [input] = triggerDeployment.mock.calls[0]!;
    expect(input).toMatchObject({
      projectId: PROJECT.id,
      environment: 'prod',
      ref: 'resolved-sha-abc',
      trigger: 'schedule',
      triggeredBy: 'user-42',
      deferRun: true,
      cleanupWorktreeOnTerminal: true,
      meta: { triggeredBySchedule: 'sch-1', cron: '0 3 * * *' },
    });
    expect(input.worktreePath).toBe(created[0]);
    // Success ⇒ ownership transferred; the ticker must NOT clean the worktree.
    expect(existsSync(created[0]!)).toBe(true);
  });

  it('passes triggeredBy=null for a system-owned schedule', async () => {
    const { prepareCheckout } = makeCheckoutTracker();
    const row = scheduleRow({ owner_user_id: null });
    const triggerDeployment = mockTrigger('dep-sys');

    await runScheduledDeployment(
      row,
      baseDeps({
        prepareCheckout,
        loadConfig: async () => configWith('prod'),
        isEnvironmentDeployable: () => true,
        getSchedule: () => row,
        triggerDeployment,
      }),
    );

    expect(triggerDeployment.mock.calls[0]![0]).toMatchObject({ triggeredBy: null });
  });

  it('re-reads the row and does nothing when the schedule was disabled mid-flight', async () => {
    const { created, prepareCheckout } = makeCheckoutTracker();
    const staleRow = scheduleRow();
    const triggerDeployment = vi.fn();

    await runScheduledDeployment(
      staleRow,
      baseDeps({
        prepareCheckout,
        triggerDeployment,
        // DB now reports the schedule as paused.
        getSchedule: () => scheduleRow({ enabled: 0 }),
      }),
    );

    expect(prepareCheckout).not.toHaveBeenCalled();
    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('does nothing when the schedule was deleted mid-flight', async () => {
    const { prepareCheckout } = makeCheckoutTracker();
    const triggerDeployment = vi.fn();

    await runScheduledDeployment(
      scheduleRow(),
      baseDeps({ prepareCheckout, triggerDeployment, getSchedule: () => null }),
    );

    expect(prepareCheckout).not.toHaveBeenCalled();
    expect(triggerDeployment).not.toHaveBeenCalled();
  });

  it('skips (and cleans up) when the environment is not deployable', async () => {
    const { created, prepareCheckout } = makeCheckoutTracker();
    const row = scheduleRow();
    const triggerDeployment = vi.fn();

    await runScheduledDeployment(
      row,
      baseDeps({
        prepareCheckout,
        loadConfig: async () => configWith('prod'),
        isEnvironmentDeployable: () => false,
        getSchedule: () => row,
        triggerDeployment,
      }),
    );

    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
    expect(existsSync(created[0]!)).toBe(false);
  });

  it('swallows an EnvironmentBusyError and cleans up the checkout', async () => {
    const { created, prepareCheckout } = makeCheckoutTracker();
    const row = scheduleRow();
    const log = vi.fn();
    const triggerDeployment = vi.fn(async () => {
      throw new EnvironmentBusyError('other-dep');
    });

    await expect(
      runScheduledDeployment(
        row,
        baseDeps({
          prepareCheckout,
          loadConfig: async () => configWith('prod'),
          isEnvironmentDeployable: () => true,
          getSchedule: () => row,
          triggerDeployment,
          log,
        }),
      ),
    ).resolves.toMatchObject({ status: 'busy' });

    expect(triggerDeployment).toHaveBeenCalledTimes(1);
    expect(existsSync(created[0]!)).toBe(false);
    expect(log.mock.calls.some(([m]) => String(m).includes('busy'))).toBe(true);
  });

  it('skips (and cleans up) when the ref has no deploy.yaml', async () => {
    const { created, prepareCheckout } = makeCheckoutTracker();
    const row = scheduleRow();
    const triggerDeployment = vi.fn();

    await runScheduledDeployment(
      row,
      baseDeps({
        prepareCheckout,
        loadConfig: async () => {
          throw new DeployConfigError('not_found', 'deploy.yaml not found');
        },
        getSchedule: () => row,
        triggerDeployment,
      }),
    );

    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(existsSync(created[0]!)).toBe(false);
  });

  it('does nothing when the project is not found', async () => {
    const { prepareCheckout } = makeCheckoutTracker();
    const row = scheduleRow();
    const triggerDeployment = vi.fn();

    await runScheduledDeployment(
      row,
      baseDeps({
        findProject: () => null,
        prepareCheckout,
        getSchedule: () => row,
        triggerDeployment,
      }),
    );

    expect(prepareCheckout).not.toHaveBeenCalled();
    expect(triggerDeployment).not.toHaveBeenCalled();
  });
});

describe('registration', () => {
  it('registers only enabled schedules at boot, keyed by id, with cron + timezone', () => {
    const { calls, scheduleFn } = makeScheduleFn();
    const enabled = scheduleRow({ id: 'sch-on', cron: '0 3 * * *', timezone: 'America/New_York' });

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [enabled],
      log: vi.fn(),
    });

    expect(getRegisteredScheduleIds()).toEqual(['sch-on']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cron).toBe('0 3 * * *');
    expect((calls[0]!.options as { timezone?: string }).timezone).toBe('America/New_York');
  });

  it('refreshScheduleRegistration arms a newly-created schedule', () => {
    const { scheduleFn } = makeScheduleFn();
    const row = scheduleRow({ id: 'sch-new' });

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [],
      getSchedule: () => row,
      log: vi.fn(),
    });

    expect(getRegisteredScheduleIds()).toEqual([]);
    refreshScheduleRegistration(PROJECT.id, 'sch-new');
    expect(getRegisteredScheduleIds()).toEqual(['sch-new']);
  });

  it('refreshScheduleRegistration stops a task when the schedule flips to disabled', () => {
    const { calls, scheduleFn } = makeScheduleFn();
    let row = scheduleRow({ id: 'sch-toggle', enabled: 1 });

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [row],
      getSchedule: () => row,
      log: vi.fn(),
    });
    expect(getRegisteredScheduleIds()).toEqual(['sch-toggle']);

    row = scheduleRow({ id: 'sch-toggle', enabled: 0 });
    refreshScheduleRegistration(PROJECT.id, 'sch-toggle');

    expect(getRegisteredScheduleIds()).toEqual([]);
    expect(calls[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it('refreshScheduleRegistration re-arms an edited schedule with the new cron (old task stopped)', () => {
    const { calls, scheduleFn } = makeScheduleFn();
    let row = scheduleRow({ id: 'sch-edit', cron: '0 3 * * *' });

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [row],
      getSchedule: () => row,
      log: vi.fn(),
    });

    row = scheduleRow({ id: 'sch-edit', cron: '30 4 * * *' });
    refreshScheduleRegistration(PROJECT.id, 'sch-edit');

    expect(getRegisteredScheduleIds()).toEqual(['sch-edit']);
    expect(calls[0]!.stop).toHaveBeenCalledTimes(1); // old task stopped
    expect(calls).toHaveLength(2);
    expect(calls[1]!.cron).toBe('30 4 * * *');
  });

  it('refreshScheduleRegistration stops a task when the schedule was deleted', () => {
    const { calls, scheduleFn } = makeScheduleFn();
    const row = scheduleRow({ id: 'sch-del' });
    let exists = true;

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [row],
      getSchedule: () => (exists ? row : null),
      log: vi.fn(),
    });

    exists = false;
    refreshScheduleRegistration(PROJECT.id, 'sch-del');
    expect(getRegisteredScheduleIds()).toEqual([]);
    expect(calls[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it('unregisterSchedule stops and drops a running task', () => {
    const { calls, scheduleFn } = makeScheduleFn();
    const row = scheduleRow({ id: 'sch-unreg' });

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [row],
      log: vi.fn(),
    });
    expect(getRegisteredScheduleIds()).toEqual(['sch-unreg']);

    unregisterSchedule('sch-unreg');
    expect(getRegisteredScheduleIds()).toEqual([]);
    expect(calls[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it('refreshScheduleRegistration is a no-op before initDeploySchedules', () => {
    // stopAllDeploySchedules() in beforeEach cleared injected deps.
    expect(() => refreshScheduleRegistration(PROJECT.id, 'whatever')).not.toThrow();
    expect(getRegisteredScheduleIds()).toEqual([]);
  });

  it('re-initializing re-syncs cleanly (old tasks stopped)', () => {
    const { calls, scheduleFn } = makeScheduleFn();
    const first = scheduleRow({ id: 'sch-a' });

    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [first],
      log: vi.fn(),
    });
    expect(getRegisteredScheduleIds()).toEqual(['sch-a']);

    const second = scheduleRow({ id: 'sch-b' });
    initDeploySchedules({
      broadcast: vi.fn(),
      config: APP_CONFIG,
      findProject: () => PROJECT,
      scheduleFn,
      listEnabledSchedules: () => [second],
      log: vi.fn(),
    });

    expect(getRegisteredScheduleIds()).toEqual(['sch-b']);
    expect(calls[0]!.stop).toHaveBeenCalledTimes(1); // sch-a task stopped
  });
});

describe('missed slot recovery', () => {
  const SLOT = Date.parse('2026-12-22T04:35:00Z');
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const DAY = 24 * 60 * MINUTE;

  let broadcast: ReturnType<typeof vi.fn>;
  let log: ReturnType<typeof vi.fn>;
  let triggerDeployment: ReturnType<typeof mockTrigger>;

  beforeEach(() => {
    wipeTables(getDb(), ['deployment_env_schedule']);
    vi.useFakeTimers();
    broadcast = vi.fn();
    log = vi.fn();
    triggerDeployment = mockTrigger('dep-1');
  });
  afterEach(() => {
    stopAllDeploySchedules();
    vi.useRealTimers();
  });

  const deps = (over: Partial<DeployScheduleTickerDeps> = {}): DeployScheduleTickerDeps => ({
    broadcast: broadcast as unknown as DeployScheduleTickerDeps['broadcast'],
    config: APP_CONFIG,
    findProject: () => PROJECT,
    prepareCheckout: async () => ({ worktreePath: '/nonexistent/dst', resolvedRef: 'sha' }),
    loadConfig: async () => configWith('prod'),
    isEnvironmentDeployable: (_p, env, declared) => [...declared].includes(env),
    triggerDeployment,
    log: log as unknown as DeployScheduleTickerDeps['log'],
    ...over,
  });

  /** A nightly 23:35 New York schedule created at `createdAt`. */
  function nightly(
    createdAt: number,
    over: { cron?: string; enabled?: boolean } = {},
  ): DeploymentEnvironmentScheduleRow {
    vi.setSystemTime(createdAt);
    return createSchedule({
      projectId: PROJECT.id,
      environmentName: 'prod',
      ref: 'main',
      cron: '35 23 * * *',
      timezone: 'America/New_York',
      ownerUserId: 'user-42',
      ...over,
    });
  }
  const read = (row: DeploymentEnvironmentScheduleRow) => getSchedule(PROJECT.id, row.id)!;
  const notices = () =>
    broadcast.mock.calls
      .map(([e]) => e as Record<string, unknown>)
      .filter((e) => e.type === DEPLOY_SCHEDULE_NOTICE_EVENT);

  it('recovers a slot whose node-cron heartbeat arrives late, the first after a restart', async () => {
    nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT - 20 * SECOND);
    initDeploySchedules(deps());
    // The clock moves while no timer runs: a stalled event loop.
    vi.setSystemTime(SLOT + 9 * SECOND);
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS + SECOND);

    expect(triggerDeployment).toHaveBeenCalledTimes(1);
    expect(triggerDeployment.mock.calls[0]![0]).toMatchObject({
      trigger: 'schedule',
      triggeredBy: 'user-42',
    });
    expect(notices()).toMatchObject([
      {
        kind: 'late',
        slotMs: SLOT,
        ownerUserId: 'user-42',
        projectMissing: false,
        deploymentId: 'dep-1',
      },
    ]);

    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it('fires once and quietly when the heartbeat is on time', async () => {
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT - 20 * SECOND);
    initDeploySchedules(deps());
    await vi.advanceTimersByTimeAsync(5 * MINUTE);

    expect(triggerDeployment).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual([]);
    expect(read(row)).toMatchObject({
      handled_through_ms: SLOT,
      last_slot_ms: SLOT,
      last_slot_status: 'deployed',
    });
  });

  it('recovers at boot when the Hub was down across the slot', async () => {
    nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT + 4 * MINUTE);
    initDeploySchedules(deps());
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
    expect(notices()).toMatchObject([{ kind: 'late', slotMs: SLOT }]);

    initDeploySchedules(deps());
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it('fires once when the tick and the recovery race, even from stale rows', async () => {
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT + 10 * SECOND);
    await Promise.all([
      handleDueSlot(row, deps(), 'tick'),
      reconcileDeploySchedules(deps()),
      handleDueSlot(row, deps({ getSchedule: () => row }), 'reconcile'),
    ]);
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it('leaves a slot that just came due to the cron tick', async () => {
    nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT + SECOND);
    await reconcileDeploySchedules(deps());
    expect(triggerDeployment).not.toHaveBeenCalled();
  });

  it('starts a slot at the edge of the grace window', async () => {
    nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT + CATCH_UP_GRACE_MS);
    await reconcileDeploySchedules(deps());
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it('reports a slot past the grace window once and never deploys it', async () => {
    const row = nightly(SLOT - 3 * DAY + MINUTE);
    vi.setSystemTime(SLOT + CATCH_UP_GRACE_MS + SECOND);
    await reconcileDeploySchedules(deps());
    await reconcileDeploySchedules(deps());

    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ kind: 'missed', slotMs: SLOT });
    expect(notices()[0]!.message).toContain('Earlier runs were missed too');
    expect(log.mock.calls.some(([m]) => String(m).includes('missed'))).toBe(true);
    expect(read(row).last_slot_status).toBe('missed');
  });

  it('reports an earlier missed slot when a later one runs', async () => {
    const row = nightly(SLOT - 30 * SECOND, { cron: '*/5 * * * *' });
    vi.setSystemTime(SLOT + 5 * MINUTE);
    await handleDueSlot(row, deps(), 'tick');
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
    expect(notices()).toMatchObject([{ kind: 'missed', slotMs: SLOT }]);
  });

  it('does not report missed slots of a paused environment', async () => {
    nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT + DAY / 2);
    await reconcileDeploySchedules(deps({ isEnvironmentDeployable: () => false }));
    expect(notices()).toEqual([]);
  });

  it('skips the slots of a paused project quietly, and runs the next one after resume', async () => {
    const project: Project = { ...PROJECT, autonomy: PAUSED };
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT);
    await handleDueSlot(row, deps({ findProject: () => project }), 'tick');
    expect(read(row).last_slot_status).toBe('paused');
    vi.setSystemTime(SLOT + DAY + CATCH_UP_GRACE_MS + MINUTE);
    await reconcileDeploySchedules(deps({ findProject: () => project }));
    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);

    project.autonomy = autonomy();
    vi.setSystemTime(SLOT + 2 * DAY);
    await handleDueSlot(row, deps({ findProject: () => project }), 'tick');
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'the project owner on a self-running project',
      autonomy({ ownerUserId: 'creator' }),
      'creator',
    ],
    ['the schedule owner without the option', undefined, 'user-42'],
    [
      'the schedule owner with it off',
      autonomy({ enabled: false, ownerUserId: 'creator' }),
      'user-42',
    ],
  ])('deploys as %s', async (_name, option, expected) => {
    const project: Project = { ...PROJECT, ...(option ? { autonomy: option } : {}) };
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT);
    await handleDueSlot(row, deps({ findProject: () => project }), 'tick');
    expect(triggerDeployment.mock.calls[0]![0]).toMatchObject({ triggeredBy: expected });
  });

  it('does not fire a past slot for a new, re-enabled or re-timed schedule', async () => {
    nightly(SLOT + MINUTE);

    const reenabled = nightly(SLOT - DAY, { cron: '35 23 * * 0-6', enabled: false });
    vi.setSystemTime(SLOT + MINUTE);
    updateSchedule(PROJECT.id, reenabled.id, { enabled: true });

    const retimed = nightly(SLOT - DAY, { cron: '0 12 * * *' });
    vi.setSystemTime(SLOT + MINUTE);
    updateSchedule(PROJECT.id, retimed.id, { cron: '35 23 * * 1-5' });

    const rezoned = nightly(SLOT - DAY, { cron: '35 4 * * *' });
    vi.setSystemTime(SLOT + MINUTE);
    updateSchedule(PROJECT.id, rezoned.id, { timezone: 'UTC' });

    vi.setSystemTime(SLOT + 2 * MINUTE);
    await reconcileDeploySchedules(deps());
    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);

    vi.setSystemTime(SLOT + DAY + MINUTE);
    await reconcileDeploySchedules(deps());
    expect(triggerDeployment).toHaveBeenCalledTimes(4);
  });

  it('still recovers a missed slot after an edit that does not change its time', async () => {
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT + 30 * SECOND);
    updateSchedule(PROJECT.id, row.id, { ref: 'release', enabled: true });
    await reconcileDeploySchedules(deps());
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it('does not refire a handled slot when the schedule is toggled', async () => {
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT);
    await handleDueSlot(row, deps(), 'tick');
    vi.setSystemTime(SLOT + 20 * SECOND);
    updateSchedule(PROJECT.id, row.id, { enabled: false });
    updateSchedule(PROJECT.id, row.id, { enabled: true });
    vi.setSystemTime(SLOT + MINUTE);
    await reconcileDeploySchedules(deps());
    expect(triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'checkout error',
      {
        prepareCheckout: async () => {
          throw new Error('clone failed');
        },
      },
      'failed',
      'clone failed',
    ],
    [
      'missing deploy.yaml',
      {
        loadConfig: async () => {
          throw new DeployConfigError('not_found', 'nope');
        },
      },
      'not_configured',
      'no deploy.yaml',
    ],
    [
      'undeclared environment',
      { loadConfig: async () => configWith('staging') },
      'not_configured',
      'not declared',
    ],
    [
      'busy environment',
      {
        triggerDeployment: async () => {
          throw new EnvironmentBusyError('other');
        },
      },
      'busy',
      'already running',
    ],
    ['missing project', { findProject: () => null }, 'failed', 'no longer exists'],
  ] as Array<[string, Partial<DeployScheduleTickerDeps>, string, string]>)(
    'notifies the owner when a run ends before a deployment exists: %s',
    async (_name, over, status, text) => {
      const row = nightly(SLOT - DAY + MINUTE);
      vi.setSystemTime(SLOT);
      await handleDueSlot(row, deps(over), 'tick');
      expect(notices()).toMatchObject([{ kind: 'not_started', slotMs: SLOT }]);
      expect(notices()[0]!.message).toContain(text);
      expect(notices()[0]!.projectMissing).toBe(!!over.findProject);
      expect(read(row).last_slot_status).toBe(status);
    },
  );

  it('notifies once for a fast schedule that keeps failing the same way', async () => {
    const row = nightly(SLOT - SECOND, { cron: '*/5 * * * *' });
    const busy = deps({
      triggerDeployment: async () => {
        throw new EnvironmentBusyError('other');
      },
    });
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(SLOT + i * 5 * MINUTE);
      await handleDueSlot(row, busy, 'tick');
    }
    expect(notices()).toHaveLength(1);
  });

  it('reports, but does not retry, a slot interrupted by a restart', async () => {
    const row = nightly(SLOT - DAY + MINUTE);
    vi.setSystemTime(SLOT);
    void handleDueSlot(row, deps({ prepareCheckout: () => new Promise(() => {}) }), 'tick');
    expect(read(row).last_slot_status).toBe('pending');

    vi.setSystemTime(SLOT + MINUTE);
    initDeploySchedules(deps());
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(notices()).toMatchObject([{ kind: 'not_started', slotMs: SLOT }]);
    expect(read(row).last_slot_status).toBe('interrupted');
  });
});
