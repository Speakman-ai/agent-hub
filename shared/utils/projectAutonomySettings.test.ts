import { describe, expect, it } from 'vitest';
import {
  alwaysAskAfter,
  autonomyOwnerLabel,
  autonomyStatus,
  limitUseText,
  parseCap,
  parseCaps,
  type AutonomyLimitWire,
  type AutonomyStateWire,
} from './projectAutonomySettings.js';

const limit = (over: Partial<AutonomyLimitWire> = {}): AutonomyLimitWire => ({
  limit: 'model_spend',
  window: 'day',
  capUsd: 5,
  spentUsd: 1,
  estimatedUsd: 0,
  estimatedRuns: 0,
  reached: false,
  windowStart: '2026-12-30T00:00:00.000Z',
  resetsAt: '2026-12-31T00:00:00.000Z',
  ...over,
});

function state(over: Partial<AutonomyStateWire> = {}, autonomy = {}): AutonomyStateWire {
  return {
    projectId: 'p1',
    autonomy: {
      enabled: true,
      level: 'self_running',
      ownerUserId: 'u1',
      paused: false,
      pausedReason: null,
      pausedAt: null,
      ...autonomy,
    },
    ownerName: 'ana',
    canChange: true,
    stop: null,
    limits: [limit()],
    ...over,
  };
}

describe('autonomyStatus', () => {
  describe('when the owner is gone', () => {
    const missing = {
      ownerName: null,
      ownerProblem: 'autonomy_owner_missing',
      stop: { reason: 'autonomy_owner_missing', detail: 'server text' },
    } as const;

    it('says why, and what taking over means to whoever can', () => {
      expect(autonomyStatus(state({ ...missing, canTakeOver: true }))).toEqual({
        kind: 'owner',
        text: 'Automatic work is held: the account it ran as was removed. If you take over, automatic work runs with your sign-ins, and approvals and reports go to you.',
      });
      expect(autonomyStatus(state(missing, { ownerUserId: null }))!).toMatchObject({
        text: expect.stringContaining('it has no account to run as'),
      });
    });

    it('names a person who lost access, to someone who cannot take over', () => {
      const lost = { ownerName: 'ana', ownerProblem: 'autonomy_owner_no_access' } as const;
      const stop = { reason: 'autonomy_owner_no_access', detail: null };
      expect(autonomyStatus(state({ ...lost, stop }))).toEqual({
        kind: 'owner',
        text: 'Automatic work is held: it runs as ana, who can no longer open this project. An Admin or Owner of this Hub can take over.',
      });
    });

    it('is told next to a pause and a reached cap', () => {
      const limits = [limit({ spentUsd: 5, reached: true })];
      const stop = { reason: 'project_paused', detail: null };
      expect(autonomyStatus(state({ ...missing, stop, limits }, { paused: true }))).toEqual({
        kind: 'paused',
        text: expect.stringMatching(
          /^Paused by a person\. The daily model spend cap is reached too\. Automatic work is held/,
        ),
      });
      expect(
        autonomyStatus(
          state({ ...missing, limits, stop: { reason: 'model_spend_cap', detail: null } }),
        ),
      ).toMatchObject({ kind: 'owner', text: expect.stringMatching(/cap is reached too\.$/) });
    });
  });

  it('is nothing without the option or with it off, and running when nothing stops it', () => {
    expect(autonomyStatus(null)).toBeNull();
    expect(autonomyStatus(state({}, { enabled: false, paused: true }))).toBeNull();
    expect(autonomyStatus(state())).toEqual({ kind: 'running' });
  });

  it('says when the Hub itself paused it after a bad deploy', () => {
    const stop = { reason: 'project_paused', detail: null };
    const status = autonomyStatus(
      state({ stop }, { paused: true, pausedReason: 'deploy_unhealthy' }),
    );
    expect(status).toEqual({
      kind: 'paused',
      text: expect.stringMatching(/^Paused by Agent Hub: a deploy failed its health check/),
    });
  });

  it('names a person’s pause with its reason, and a cap that would still hold after it', () => {
    const stop = { reason: 'project_paused', detail: null };
    expect(autonomyStatus(state({ stop }, { paused: true }))).toEqual({
      kind: 'paused',
      text: 'Paused by a person.',
    });
    expect(
      autonomyStatus(
        state(
          { stop, limits: [limit({ spentUsd: 5, reached: true })] },
          { paused: true, pausedReason: 'On holiday' },
        ),
      ),
    ).toEqual({
      kind: 'paused',
      text: 'Paused by a person: On holiday. The daily model spend cap is reached too.',
    });
  });

  it('names the reached cap that holds longest, with the figure', () => {
    const status = autonomyStatus(
      state({
        stop: { reason: 'model_spend_cap', detail: 'server text' },
        limits: [
          limit({ spentUsd: 6, reached: true }),
          limit({
            window: 'month',
            capUsd: 60,
            spentUsd: 61.5,
            reached: true,
            resetsAt: '2027-01-01T00:00:00.000Z',
          }),
        ],
      }),
    );
    expect(status).toEqual({
      kind: 'stopped',
      text: 'Stopped at the monthly model spend cap: $61.50 of $60.00 used. Work starts again at 2027-01-01 00:00 UTC.',
      atCap: true,
    });
  });

  it('names the total cap when that is what stops it, with what was estimated', () => {
    const total = limit({
      ...{ limit: 'total_spend', window: 'month', capUsd: 50, spentUsd: 51, estimatedUsd: 12 },
      ...{ reached: true, resetsAt: '2027-01-01T00:00:00.000Z' },
    });
    const model = limit({ window: 'month', capUsd: 60, spentUsd: 39 });
    expect(
      autonomyStatus(
        state({ stop: { reason: 'total_spend_cap', detail: null }, limits: [model, total] }),
      ),
    ).toEqual({
      kind: 'stopped',
      text: 'Stopped at the monthly total spend cap: $51.00 of $50.00 used, including an estimated $12.00 for hosting and the database. Work starts again at 2027-01-01 00:00 UTC. The live app keeps running.',
      atCap: true,
    });
    expect(limitUseText({ ...total, estimatedRuns: 2 })).toContain(
      'for hosting, the database and 2 runs with no reported cost',
    );
  });

  it('shows the server’s words for a limit this client does not know', () => {
    const of = (detail: string | null) =>
      autonomyStatus(state({ stop: { reason: 'total_cost_cap', detail } }));
    expect(of('The project costs too much.')).toEqual({
      kind: 'stopped',
      text: 'Automatic work is stopped: The project costs too much.',
      atCap: false,
    });
    expect(of(null)).toMatchObject({ text: 'Automatic work is stopped: total cost cap' });
  });
});

describe('limitUseText', () => {
  it('says when part of the amount is an estimate', () => {
    expect(limitUseText(limit())).toBe('$1.00 of $5.00 used');
    expect(limitUseText(limit({ capUsd: null }))).toBe('$1.00 used, no cap');
    expect(limitUseText(limit({ spentUsd: 3, estimatedUsd: 2, estimatedRuns: 1 }))).toBe(
      '$3.00 of $5.00 used, including an estimated $2.00 for 1 run with no reported cost',
    );
  });
});

describe('caps', () => {
  it('reads an amount or no cap, and refuses the rest', () => {
    expect(parseCap(' $7.50 ')).toEqual({ value: 7.5 });
    expect(parseCap('')).toEqual({ value: null });
    for (const bad of ['0', '-5', 'ten', '1e3', '5,000', '.']) {
      expect(parseCap(bad), bad).toHaveProperty('error');
    }
  });

  it('needs one at the Self-running level only', () => {
    expect(parseCaps('', '', 'supervised')).toEqual({ caps: { dailyUsd: null, monthlyUsd: null } });
    expect(parseCaps('', '', 'self_running')).toHaveProperty('error');
    expect(parseCaps('', '60', 'self_running')).toEqual({
      caps: { dailyUsd: null, monthlyUsd: 60 },
    });
  });
});

it('alwaysAskAfter keeps every other kind that is on', () => {
  const kind = (id: string, asks: boolean) => ({ kind: id, label: id, description: '', asks });
  const kinds = [kind('a', true), kind('b', false), kind('later_kind', true)];
  expect(alwaysAskAfter(kinds, 'a', false)).toEqual(['later_kind']);
  expect(alwaysAskAfter(kinds, 'b', true)).toEqual(['a', 'b', 'later_kind']);
});

it('autonomyOwnerLabel tells a missing account from none', () => {
  expect(autonomyOwnerLabel(state())).toBe('ana');
  expect(autonomyOwnerLabel(state({ ownerName: null }))).toContain('no longer exists');
  expect(autonomyOwnerLabel(state({ ownerName: null }, { ownerUserId: null }))).toContain(
    'no sign-in',
  );
});
