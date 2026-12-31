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

  it('says which limit a QA environment waits on, while the run works', () => {
    const detail = {
      kind: 'waiting_for_qa_environment',
      reason: 'Waiting for a QA environment slot: this project already has 5 of at most 5',
      since: '2026-12-04T10:00:00.000Z',
    };
    expect(parseFinalizePhaseDetail(JSON.stringify(detail))).toEqual(detail);
    expect(parseFinalizePhaseDetail({ ...detail, reason: '' })).toBeNull();
    expect(describeFinalizePhaseDetail(detail, 'running')).toBe(detail.reason);
    expect(describeFinalizePhaseDetail(detail, 'cancelled')).toBeNull();
  });

  it('says how many runs land first, while the run waits its turn', () => {
    const detail = {
      kind: 'waiting_for_landing_turn',
      runsAhead: 2,
      since: '2026-12-04T10:00:00.000Z',
    };
    expect(parseFinalizePhaseDetail(JSON.stringify(detail))).toEqual(detail);
    expect(parseFinalizePhaseDetail({ ...detail, runsAhead: 0 })).toBeNull();
    expect(describeFinalizePhaseDetail(detail, 'running')).toContain('2 other runs');
    expect(describeFinalizePhaseDetail({ ...detail, runsAhead: 1 }, 'running')).toContain(
      'another run',
    );
    expect(describeFinalizePhaseDetail(detail, 'ready_to_push')).toBeNull();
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

describe('waiting for disk space', () => {
  const wait = {
    kind: 'waiting_for_disk_space',
    disk: 'system disk',
    free: '36.0 MB',
    needed: '2.3 GB',
    since: '2026-12-31T05:00:00.000Z',
  };

  it('reads while the run works, and not once it ended', () => {
    expect(parseFinalizePhaseDetail(JSON.stringify(wait))).toEqual(wait);
    expect(parseFinalizePhaseDetail({ ...wait, free: 36 })).toBeNull();
    expect(describeFinalizePhaseDetail(wait, 'reviewing')).toBe(
      "The Hub's system disk is full. Waiting for space (36.0 MB free, 2.3 GB needed)",
    );
    expect(describeFinalizePhaseDetail(wait, 'infra_error')).toBeNull();
  });
});

describe('reviewer provider details', () => {
  const wait = {
    kind: 'review_retry_wait',
    engine: 'codex-cli',
    model: 'gpt-6-astra',
    cause: 'capacity',
    attempt: 2,
    maxAttempts: 4,
    retryAt: '2026-12-04T21:56:00.000Z',
    nextEngine: null,
    nextModel: null,
  };

  it('parses a retry wait without a machine', () => {
    expect(parseFinalizePhaseDetail(JSON.stringify(wait))).toEqual(wait);
    expect(parseFinalizePhaseDetail({ ...wait, cause: 'later_cause' })).toBeNull();
    expect(parseFinalizePhaseDetail({ ...wait, attempt: 0 })).toBeNull();
  });

  it('says the review waits to retry, and why, while the run works', () => {
    expect(describeFinalizePhaseDetail(wait, 'reviewing')).toBe(
      'Reviewer model gpt-6-astra (Codex) is at capacity. Waiting to retry (attempt 2 of 4)',
    );
    expect(
      describeFinalizePhaseDetail(
        { ...wait, nextEngine: 'claude-code', nextModel: 'claude-opus-4-8' },
        'reviewing',
      ),
    ).toContain('with the fallback model claude-opus-4-8 (Claude Code)');
  });

  it('drops a retry wait once the run ended (a Hub restart settles it as infra_error)', () => {
    expect(describeFinalizePhaseDetail(wait, 'infra_error')).toBeNull();
    expect(describeFinalizePhaseDetail(wait, 'cancelled')).toBeNull();
  });

  it('says the model was unavailable and the change was not rejected', () => {
    const gone = {
      kind: 'review_model_unavailable',
      engine: 'codex-cli',
      model: 'gpt-6-astra',
      cause: 'capacity',
      attempts: 4,
    };
    expect(parseFinalizePhaseDetail(gone)).toEqual(gone);
    const text = describeFinalizePhaseDetail(gone, 'infra_error');
    expect(text).toBe(
      'Reviewer model gpt-6-astra (Codex) was unavailable (at capacity) after 4 attempts. The change was not rejected; Finalize can run again later',
    );
    expect(text).not.toMatch(/[–—]/);
  });
});
