import { describe, expect, it } from 'vitest';
import { describeFinalizePhaseDetail, parseFinalizePhaseDetail } from './finalizePhaseDetail';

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
