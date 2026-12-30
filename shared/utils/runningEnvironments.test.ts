import { describe, expect, it } from 'vitest';
import {
  durationWords,
  environmentSweepView,
  runningEnvironmentView,
  stopAllQaConfirm,
  stopEnvironmentConfirm,
  stoppableQaCount,
  type EnvironmentSweepWire,
  type RunningEnvironmentWire,
} from './runningEnvironments';

const MIN = 60_000;
const NOW = 1_800_000_000_000;

const env = (over: Partial<RunningEnvironmentWire> = {}): RunningEnvironmentWire => ({
  kind: 'qa',
  id: 'e1',
  project: { state: 'known', id: 'p', name: 'Shop' },
  purpose: 'finalize',
  runId: '0123456789',
  session: null,
  prNumber: null,
  commit: 'abc1234',
  runsOn: 'fleet',
  runner: 'i-1',
  status: 'ready',
  waitingReason: null,
  createdAt: NOW - 5 * MIN,
  deadlineAt: NOW + 90 * MIN,
  cleanup: null,
  canStop: true,
  ...over,
});
const cleanup = (over: object) => ({
  attempts: 0,
  since: NOW,
  nextAt: null,
  error: null,
  stuck: false,
  ...over,
});
const view = (over: Partial<RunningEnvironmentWire>) => runningEnvironmentView(env(over), NOW);

describe('runningEnvironmentView', () => {
  it('says what it is, where it runs, its age and its limit', () => {
    expect(view({})).toMatchObject({
      kindLabel: 'QA',
      project: 'Shop',
      source: 'Finalize run 01234567',
      state: 'In use',
      where: 'Runner fleet (i-1)',
      age: 'Created 5 minutes ago',
      limit: 'Time limit in 90 minutes',
      stopLabel: 'Stop',
    });
    expect(
      view({ kind: 'pr', runId: null, prNumber: 12, runsOn: 'hub', runner: null }),
    ).toMatchObject({
      kindLabel: 'PR',
      source: 'PR #12',
      state: 'Running',
      where: 'This Hub’s own machine',
    });
  });

  it.each([
    [{ status: 'pending' }, 'Waiting for a machine'],
    [{ status: 'starting' }, 'Starting'],
    [{ status: 'building' }, 'Starting'],
    [{ status: 'stopped', cleanup: cleanup({}) }, 'Cleaning up'],
    [
      { status: 'stopped', cleanup: cleanup({ attempts: 4, nextAt: NOW + 10 * MIN }) },
      'Cleanup failed 4 times, retrying in 10 minutes',
    ],
    [{ cleanup: cleanup({ attempts: 1, nextAt: NOW - 1 }) }, 'Cleanup failed 1 time, retrying'],
  ])('%j reads "%s"', (over, state) => {
    expect(view(over as Partial<RunningEnvironmentWire>).state).toBe(state);
  });

  it('shows what a waiting one waits for and when it gives up', () => {
    const waitingReason = 'Waiting for a QA environment slot: 5 of 5.';
    expect(view({ status: 'pending', waitingReason, deadlineAt: NOW + 20 * MIN })).toMatchObject({
      state: 'Waiting',
      note: waitingReason,
      limit: 'Gives up in 20 minutes',
    });
  });

  it('is an error only once it is stuck, and then says why', () => {
    const failing = { attempts: 2, error: 'docker is down' };
    expect(view({ cleanup: cleanup(failing) }).tone).toBe('busy');
    expect(view({ cleanup: cleanup({ ...failing, stuck: true }) })).toMatchObject({
      tone: 'error',
      note: 'docker is down',
      stopLabel: 'Retry cleanup',
    });
  });

  it('withholds a project the viewer cannot see', () => {
    expect(view({ project: { state: 'hidden' }, runId: null })).toMatchObject({
      project: 'Private or removed project',
      source: null,
    });
    expect(view({ deadlineAt: null }).limit).toBe('No time limit');
    expect(view({ deadlineAt: NOW }).limit).toBe('Past its time limit');
  });
});

describe('confirms', () => {
  it('say what will happen', () => {
    expect(stopEnvironmentConfirm(env()).message).toMatch(/not verified, not as a fault/);
    expect(stopEnvironmentConfirm(env({ kind: 'pr' })).message).toContain('preview link');
    expect(stopEnvironmentConfirm(env({ cleanup: cleanup({}) })).action).toBe('Retry cleanup');
    expect(stopAllQaConfirm(3)).toMatchObject({ title: 'Stop all 3 QA environments?' });
    expect(stopAllQaConfirm(3).message).toContain('PR environments keep running');
  });

  it('tells a readiness check from a Finalize run', () => {
    const readiness = env({ purpose: 'readiness', runId: null });
    expect(view(readiness).source).toBe('QA readiness check');
    expect(stopEnvironmentConfirm(readiness).message).toContain('ends without a result');
  });

  it('counts only the QA environments that still run', () => {
    expect(stoppableQaCount([env(), env({ kind: 'pr' }), env({ cleanup: cleanup({}) })])).toBe(1);
  });
});

describe('environmentSweepView', () => {
  const entry = (over: Partial<EnvironmentSweepWire>): EnvironmentSweepWire => ({
    outcome: 'removed',
    kind: 'local',
    owner: {
      kind: 'qa',
      project: { state: 'known', id: 'p', name: 'Shop' },
      prNumber: null,
      commit: 'abc1234',
      ref: 'qa-1',
    },
    reason: 'its QA environment had already ended',
    error: null,
    attempts: 1,
    at: NOW - 3 * 60 * MIN,
    ...over,
  });

  it('says what was removed, why and when', () => {
    expect(environmentSweepView(entry({}), NOW)).toMatchObject({
      outcome: 'Removed',
      what: 'QA environment · Shop · abc1234',
      reason: 'Because its QA environment had already ended',
      when: '3 hours ago',
    });
    expect(environmentSweepView(entry({ outcome: 'failed', attempts: 6 }), NOW).outcome).toBe(
      'Could not be removed, tried 6 times',
    );
    expect(environmentSweepView(entry({ owner: null }), NOW).what).toBe(
      'Environment of an unknown organization',
    );
  });
});

it('durationWords', () => {
  expect([10, MIN, 60 * MIN, 5 * 60 * MIN, 72 * 60 * MIN].map(durationWords)).toEqual([
    'less than a minute',
    '1 minute',
    '60 minutes',
    '5 hours',
    '3 days',
  ]);
});

it('shows a production app with its own states and no time limit', () => {
  const app = env({
    kind: 'production',
    purpose: null,
    runId: null,
    runsOn: 'production_host',
    status: 'unhealthy',
    waitingReason: 'It kept ending.',
    deadlineAt: null,
  });
  expect(runningEnvironmentView(app, NOW)).toMatchObject({
    kindLabel: 'Production',
    state: 'Unhealthy',
    tone: 'error',
    note: 'It kept ending.',
    limit: 'No time limit',
    where: 'Production host (i-1)',
    stopLabel: 'Stop',
  });
  expect(stopEnvironmentConfirm(app).title).toBe('Stop the production app?');
});
