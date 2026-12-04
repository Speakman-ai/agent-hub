import {
  SHIP_STATE_VERSION,
  type ShipJob,
  type ShipRun,
  type ShipState,
} from '../../code-mode-editor-protocol.js';
import { memento } from '../test/vscode-mock.js';
import {
  createRunNotifier,
  finalizeStatus,
  jobCounts,
  levelPickItems,
  NOTICE_KEYS,
  prNumber,
} from './finalize-status.js';

function run(overrides: Partial<ShipRun> = {}): ShipRun {
  return {
    id: 'run-1',
    status: 'running',
    phase: 'tasks',
    level: 'push',
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: null,
    active: true,
    outcome: null,
    failureReason: null,
    prUrl: null,
    reviewerVerdict: null,
    pushedLevel: null,
    ...overrides,
  };
}

function job(name: string, status: ShipJob['status']): ShipJob {
  return { name, shard: '', status, durationMs: null, logStepIndex: null };
}

function state(r: ShipRun | null, jobs: ShipJob[] = [], hubReachable = true): ShipState {
  return {
    version: SHIP_STATE_VERSION,
    sessionId: 's1',
    hubReachable,
    run: r,
    jobs,
    failures: [],
    findings: [],
  };
}

const finished = (overrides: Partial<ShipRun>) =>
  run({ active: false, finishedAt: '2026-12-04T10:09:00.000Z', ...overrides });

describe('Finalize status bar text', () => {
  it('is a quiet entry point that starts Finalize before any run', () => {
    for (const s of [null, state(null)]) {
      expect(finalizeStatus(s)).toEqual({
        text: '$(rocket) Finalize',
        tooltip: 'Agent Hub: start Finalize for this session',
        tone: 'idle',
        clickStarts: true,
      });
    }
  });

  it.each([
    [{ status: 'queued', phase: null }, '$(sync~spin) Finalize: queued'],
    [{ status: 'rebasing', phase: 'rebase' }, '$(sync~spin) Finalize: rebase'],
    [{ status: 'reviewing', phase: 'review' }, '$(sync~spin) Finalize: review'],
    [{ status: 'running', phase: 'tasks' }, '$(sync~spin) Finalize: checks'],
    [{ status: 'dispatching', phase: 'dispatching' }, '$(sync~spin) Finalize: fixing'],
    [{ status: 'pushing', phase: 'push' }, '$(sync~spin) Finalize: push'],
    // Parked under Push or Auto Merge: it pushes on its own.
    [{ status: 'ready_to_push', phase: 'tasks', active: false }, '$(sync~spin) Finalize: push'],
  ] as const)('names the phase while working: %o', (overrides, text) => {
    const view = finalizeStatus(state(run(overrides)));
    expect(view.text).toBe(text);
    expect(view.clickStarts).toBe(false);
    expect(view.tooltip).toContain('Build and Push');
  });

  it('shows job counts during checks and turns to error when one fails', () => {
    const jobs = [
      job('lint', 'passed'),
      job('unit', 'failed'),
      job('e2e', 'running'),
      job('docs', 'skipped'),
      job('mobile', 'not_selected'),
      job('types', 'queued'),
    ];
    expect(jobCounts(jobs)).toEqual({ done: 3, total: 5, failed: 1 });
    expect(finalizeStatus(state(run(), jobs))).toMatchObject({
      text: '$(sync~spin) Finalize: checks 3/5, 1 failed',
      tone: 'error',
    });
    expect(
      finalizeStatus(state(run(), [job('lint', 'passed'), job('e2e', 'running')])),
    ).toMatchObject({ text: '$(sync~spin) Finalize: checks 1/2', tone: 'working' });
  });

  it('turns to error when review requests changes', () => {
    expect(
      finalizeStatus(
        state(run({ status: 'reviewing', phase: 'review', reviewerVerdict: 'changes_requested' })),
      ),
    ).toMatchObject({ text: '$(sync~spin) Finalize: review: changes requested', tone: 'error' });
    expect(
      finalizeStatus(
        state(
          run({
            status: 'dispatching',
            phase: 'dispatching',
            reviewerVerdict: 'changes_requested',
          }),
        ),
      ),
    ).toMatchObject({ text: '$(sync~spin) Finalize: fixing review changes', tone: 'error' });
  });

  it.each([
    [
      finished({
        status: 'pushed',
        phase: 'push',
        outcome: 'passed',
        prUrl: 'https://github.com/o/r/pull/12',
      }),
      '$(check) Finalize: PR #12 open',
      'success',
    ],
    [
      finished({
        status: 'pushed',
        phase: 'push',
        outcome: 'passed',
        pushedLevel: 'merge',
        level: 'manual',
        prUrl: 'https://hub.example.com/projects/p/pulls/31',
      }),
      '$(git-merge) Finalize: merge, PR #31',
      'success',
    ],
    [
      finished({ status: 'ready_to_push', level: 'manual', outcome: 'passed' }),
      '$(check) Finalize passed: ready to push',
      'success',
    ],
    [
      finished({
        status: 'failed',
        phase: 'rebase',
        outcome: 'failed',
        failureReason: 'conflict in $(x).ts',
      }),
      '$(error) Finalize failed: rebase',
      'error',
    ],
    [
      finished({ status: 'timed_out', phase: null, outcome: 'failed' }),
      '$(error) Finalize failed: timed out',
      'error',
    ],
    [
      finished({ status: 'disputed', phase: 'review', outcome: 'disputed' }),
      '$(warning) Finalize: review disputed',
      'warning',
    ],
    [
      finished({ status: 'cancelled', phase: null, outcome: 'cancelled' }),
      '$(circle-slash) Finalize cancelled',
      'idle',
    ],
  ] as const)('shows each outcome: %#', (r, text, tone) => {
    const view = finalizeStatus(state(r));
    expect(view).toMatchObject({ text, tone, clickStarts: false });
  });

  it('keeps Hub text from turning into icons in the tooltip', () => {
    const view = finalizeStatus(
      state(
        finished({
          status: 'failed',
          phase: 'rebase',
          outcome: 'failed',
          failureReason: 'bad $(x)',
        }),
      ),
    );
    expect(view.tooltip).toContain('bad $​(x)');
  });

  it('says starting, or handing off, until the new run shows up', () => {
    expect(finalizeStatus(state(null), { status: 'queued' }).text).toBe(
      '$(sync~spin) Finalize: starting',
    );
    expect(finalizeStatus(state(null), { status: 'handing_off' }).text).toBe(
      '$(sync~spin) Finalize: handing off',
    );
  });

  it('notes an unreachable Hub in the tooltip', () => {
    expect(finalizeStatus(state(run(), [], false)).tooltip).toMatch(/^The Hub cannot be reached/);
  });
});

describe('prNumber', () => {
  it('reads GitHub and Hub pull request links', () => {
    expect(prNumber('https://github.com/o/r/pull/12')).toBe('#12');
    expect(prNumber('https://hub.example.com/projects/p/pulls/7?tab=checks')).toBe('#7');
    expect(prNumber('https://example.com/nothing')).toBeNull();
    expect(prNumber(null)).toBeNull();
  });
});

describe('levelPickItems', () => {
  it("lists the Hub's levels with the session's current one first", () => {
    expect(levelPickItems('push').map((i) => [i.label, i.description])).toEqual([
      ['Build and Push', 'current level'],
      ['Build', undefined],
      ['Build and Review', undefined],
      ['Auto Merge', undefined],
    ]);
    expect(levelPickItems(null).map((i) => i.level)).toEqual(['manual', 'review', 'push', 'merge']);
  });
});

describe('completion notification', () => {
  const pushed = finished({
    status: 'pushed',
    phase: 'push',
    outcome: 'passed',
    prUrl: 'https://github.com/o/r/pull/12',
  });

  it('fires once with the PR link for a run seen in progress', () => {
    const n = createRunNotifier(memento());
    expect(n.observe(state(run()))).toBeNull();
    expect(n.observe(state(run({ status: 'pushing', phase: 'push' })))).toBeNull();
    expect(n.observe(state(pushed))).toEqual({
      severity: 'info',
      message: 'Agent Hub: Finalize pushed PR #12.',
      prUrl: 'https://github.com/o/r/pull/12',
    });
    expect(n.observe(state(pushed))).toBeNull();
  });

  it('says the merge follows at Auto Merge, and waits through the auto-push', () => {
    const n = createRunNotifier(memento());
    expect(
      n.observe(state(run({ status: 'ready_to_push', active: false, level: 'merge' }))),
    ).toBeNull();
    expect(n.observe(state({ ...pushed, pushedLevel: 'merge', level: 'manual' }))?.message).toBe(
      'Agent Hub: Finalize pushed PR #12. It merges once its checks pass.',
    );
  });

  it('names the failing phase and the reason on failure', () => {
    const n = createRunNotifier(memento());
    n.observe(state(run()));
    expect(
      n.observe(
        state(
          finished({
            status: 'failed',
            phase: 'tasks',
            outcome: 'failed',
            failureReason: 'unit\nfailed',
          }),
        ),
      ),
    ).toEqual({
      severity: 'error',
      message: 'Agent Hub: Finalize failed in checks: unit failed',
      prUrl: null,
    });
  });

  it('fires after a reload mid-run, once', () => {
    const memory = memento();
    createRunNotifier(memory).observe(state(run()));
    // The window reloads: same workspaceState, new extension host.
    const afterReload = createRunNotifier(memory);
    expect(afterReload.observe(state(pushed))?.prUrl).toBe('https://github.com/o/r/pull/12');
    const secondReload = createRunNotifier(memory);
    expect(secondReload.observe(state(pushed))).toBeNull();
    expect(memory.store.get(NOTICE_KEYS.notified)).toEqual(['run-1']);
  });

  it('stays quiet for a run that finished before the window opened', () => {
    const n = createRunNotifier(memento());
    expect(n.observe(state(pushed))).toBeNull();
    expect(n.observe(state(finished({ status: 'failed', outcome: 'failed' })))).toBeNull();
  });

  it('fires for a run started here even when its first state is already final', () => {
    const n = createRunNotifier(memento());
    n.observe(state(finished({ id: 'old', status: 'pushed', outcome: 'passed' })));
    n.expectNewRun('old');
    expect(
      n.observe(
        state(finished({ id: 'new', status: 'failed', phase: 'rebase', outcome: 'failed' })),
      ),
    ).toMatchObject({ severity: 'error', message: 'Agent Hub: Finalize failed in rebase.' });
  });

  it('says nothing for a cancelled run', () => {
    const n = createRunNotifier(memento());
    n.observe(state(run()));
    expect(
      n.observe(state(finished({ status: 'cancelled', phase: null, outcome: 'cancelled' }))),
    ).toBeNull();
  });
});
