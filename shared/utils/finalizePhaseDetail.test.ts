import { describe, expect, it } from 'vitest';
import {
  describeFinalizePhaseDetail,
  finalizeReviewEngineOffer,
  parseFinalizePhaseDetail,
} from './finalizePhaseDetail';
import { noUsableReviewEngineText } from './engineStartFailure';

const waiting = {
  kind: 'waiting_for_machine',
  machine: 'Ryans-MBP',
  since: '2026-12-04T10:00:00.000Z',
  expiresAt: '2026-12-04T14:00:00.000Z',
};

describe('parseFinalizePhaseDetail', () => {
  it('reads the stored JSON text and the parsed object alike', () => {
    expect(parseFinalizePhaseDetail(JSON.stringify(waiting))).toEqual(waiting);
    expect(parseFinalizePhaseDetail(waiting)).toEqual(waiting);
  });

  it('ignores unknown kinds, missing machines and bad JSON', () => {
    expect(parseFinalizePhaseDetail({ kind: 'later_kind', machine: 'x' })).toBeNull();
    expect(parseFinalizePhaseDetail({ kind: 'machine_hold_expired' })).toBeNull();
    expect(parseFinalizePhaseDetail('{nope')).toBeNull();
    expect(parseFinalizePhaseDetail(null)).toBeNull();
  });
});

describe('describeFinalizePhaseDetail', () => {
  it('names the machine while the run waits', () => {
    expect(describeFinalizePhaseDetail(waiting, 'reviewing')).toBe(
      'Waiting for Ryans-MBP to reconnect',
    );
    expect(describeFinalizePhaseDetail(JSON.stringify(waiting), 'rebasing')).toBe(
      'Waiting for Ryans-MBP to reconnect',
    );
  });

  it('drops a wait once the run ended', () => {
    expect(describeFinalizePhaseDetail(waiting, 'failed')).toBeNull();
    expect(describeFinalizePhaseDetail(waiting, 'cancelled')).toBeNull();
  });

  it('says why the run gave up', () => {
    expect(
      describeFinalizePhaseDetail({ kind: 'machine_hold_expired', machine: 'Ryans-MBP' }, 'failed'),
    ).toBe('Ryans-MBP did not reconnect in time');
    expect(
      describeFinalizePhaseDetail(
        { kind: 'machine_automation_off', machine: 'Ryans-MBP' },
        'failed',
      ),
    ).toBe('Automated turns are turned off on Ryans-MBP');
  });

  it('is null without a detail', () => {
    expect(describeFinalizePhaseDetail(null, 'reviewing')).toBeNull();
  });
});

describe('review_engine_unavailable', () => {
  const failed = {
    kind: 'review_engine_unavailable',
    machine: 'Ryans-MBP',
    engine: 'codex-cli',
    failure: 'broken_install',
    usableEngines: ['claude-code', 'codex-cli', 'gemini-cli', 'claude-code'],
    ref: 'ab12cd',
  };

  it('keeps the machine engines that can run, minus the failed one and unknown ids', () => {
    expect(parseFinalizePhaseDetail(JSON.stringify(failed))).toEqual({
      ...failed,
      usableEngines: ['claude-code'],
    });
  });

  it('rejects a bad failure class or engine id', () => {
    expect(parseFinalizePhaseDetail({ ...failed, failure: 'exploded' })).toBeNull();
    expect(parseFinalizePhaseDetail({ ...failed, engine: '/usr/bin/codex' })).toBeNull();
  });

  it('describes it with the readable engine message, also after the run failed', () => {
    const line = describeFinalizePhaseDetail(failed, 'failed');
    expect(line).toContain('Codex could not start on Ryans-MBP');
    expect(line).toContain('ref ab12cd');
  });

  it('offers the engines only on a failed run', () => {
    expect(finalizeReviewEngineOffer(failed, 'failed')).toMatchObject({
      machine: 'Ryans-MBP',
      engine: 'codex-cli',
      engineChoices: ['claude-code'],
    });
    expect(finalizeReviewEngineOffer(failed, 'reviewing')).toBeNull();
    expect(finalizeReviewEngineOffer(waiting, 'failed')).toBeNull();
  });

  it('names what to install when no engine can run', () => {
    expect(noUsableReviewEngineText('Ryans-MBP')).toBe(
      'No other review engine can start on Ryans-MBP either. Install or sign in to Claude Code, Codex, Cursor or Grok there, then run Finalize again.',
    );
  });
});
