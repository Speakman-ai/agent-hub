import {
  FINALIZE_LEVEL_OPTIONS,
  finalizeLevelLabel,
  SHIP_STATE_VERSION,
  type ShipJob,
  type ShipRun,
  type ShipState,
} from '../../code-mode-editor-protocol.js';
import { FINALIZE_AUTOMATION_LABELS } from '../../../shared/utils/sessionLabels.js';
import { memento } from '../test/vscode-mock.js';
import {
  createRunNotifier,
  engineRetryItems,
  finalizeStatus,
  finishedNotice,
  MERGED_SHOW_MS,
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
    ranOn: null,
    prMerge: null,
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
    [{ status: 'running', phase: 'qa' }, '$(sync~spin) Finalize: QA'],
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
      finished({
        status: 'disputed',
        phase: 'qa',
        outcome: 'disputed',
        failureReason: 'qa_disputed',
      }),
      '$(warning) Finalize: QA disputed',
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

describe('Finalize on the machine', () => {
  it('says where a local review is running', () => {
    const view = finalizeStatus(
      state(run({ phase: 'review', status: 'reviewing', ranOn: 'Ana Mac' })),
    );
    expect(view.text).toBe('$(sync~spin) Finalize: review on Ana Mac');
  });

  it('says the local review waits for its machine', () => {
    const view = finalizeStatus(
      state(
        run({
          phase: 'review',
          status: 'reviewing',
          ranOn: 'Ana Mac',
          phaseDetail: 'Waiting for Ana Mac to reconnect',
        }),
      ),
    );
    expect(view.text).toBe('$(sync~spin) Finalize: review: Waiting for Ana Mac to reconnect');
  });

  it('shows a local approval as approved, unpushed, and offers to continue', () => {
    const view = finalizeStatus(
      state(
        run({
          status: 'ready_to_push',
          phase: null,
          active: false,
          outcome: 'passed',
          reviewerVerdict: 'approved',
          level: 'review',
          ranOn: 'Ana Mac',
        }),
      ),
    );
    expect(view.text).toBe('$(check) Finalize: approved on Ana Mac');
    expect(view.tooltip).toContain('nothing was pushed');
    expect(view.clickStarts).toBe(true);
  });

  it('says the session is being handed off only while the Hub reports a hand-off', () => {
    const view = finalizeStatus(
      state(
        run({
          status: 'ready_to_push',
          phase: null,
          active: false,
          outcome: 'passed',
          level: 'push',
          ranOn: 'Ana Mac',
          handingOff: true,
        }),
      ),
    );
    expect(view.text).toBe('$(sync~spin) Finalize: handing off to the Hub');
  });

  it.each([
    ['a review-only run at Auto Merge', 'merge'],
    ['a failed hand-off at Build and Push', 'push'],
  ])('shows %s as approved and startable, not handing off', (_label, level) => {
    const view = finalizeStatus(
      state(
        run({
          status: 'ready_to_push',
          phase: null,
          active: false,
          outcome: 'passed',
          level,
          ranOn: 'Ana Mac',
          handingOff: false,
        }),
      ),
    );
    expect(view.text).toBe('$(check) Finalize: approved on Ana Mac');
    expect(view.clickStarts).toBe(true);
  });

  it('says it is starting on this machine before the run shows up', () => {
    const view = finalizeStatus(state(null), { status: 'finalizing_local' });
    expect(view.text).toBe('$(sync~spin) Finalize: starting on this machine');
  });
});

describe('Finalize status after an Auto Merge push', () => {
  const pushedAt = Date.UTC(2026, 11, 4, 10, 9, 0);
  const merging = (prMerge: ShipRun['prMerge']) =>
    finished({
      status: 'pushed',
      phase: 'push',
      outcome: 'passed',
      pushedLevel: 'merge',
      prUrl: null,
      prMerge,
    });
  const view = (prMerge: ShipRun['prMerge'], now = pushedAt, seenAt: number | null = null) =>
    finalizeStatus(state(merging(prMerge)), null, now, seenAt);

  it('waits to merge with the PR number, also for a Hub PR without a web link', () => {
    expect(view({ state: 'open', number: 7, at: null, refusal: null })).toMatchObject({
      text: '$(git-merge) Finalize: waiting to merge PR #7',
      tone: 'working',
    });
  });

  it('waits to merge while the Hub is still checking the PR', () => {
    expect(view({ state: 'pending', number: 7, at: null, refusal: null })).toMatchObject({
      text: '$(git-merge) Finalize: waiting to merge PR #7',
      tone: 'working',
    });
  });

  it('shows the merge as success for a while after this editor saw it, then goes back to idle', () => {
    // The merge happened an hour before the editor learned of it.
    const merged = {
      state: 'merged' as const,
      number: 7,
      at: new Date(pushedAt - 60 * 60_000).toISOString(),
      refusal: null,
    };
    expect(view(merged, pushedAt + 1_000, pushedAt)).toMatchObject({
      text: '$(check) Finalize: PR #7 merged',
      tone: 'success',
      clickStarts: false,
    });
    const after = view(merged, pushedAt + MERGED_SHOW_MS + 1, pushedAt);
    expect(after).toMatchObject({ text: '$(rocket) Finalize', tone: 'idle', clickStarts: true });
    expect(after.tooltip).toContain('PR #7 merged');
    // Not yet seen by this editor: idle.
    expect(view(merged, pushedAt, null).text).toBe('$(rocket) Finalize');
  });

  it('turns to error with the reason when the merge is refused', () => {
    const v = view({ state: 'open', number: 7, at: null, refusal: 'merge conflicts with main' });
    expect(v).toMatchObject({ text: '$(error) Finalize: merge refused, PR #7', tone: 'error' });
    expect(v.tooltip).toContain('merge conflicts with main');
  });

  it('turns to error when the PR is closed without merging', () => {
    expect(
      view({ state: 'closed', number: 7, at: new Date(pushedAt).toISOString(), refusal: null }),
    ).toMatchObject({ text: '$(error) Finalize: PR #7 closed', tone: 'error' });
  });

  it('keeps the push-time text when the merge state is unknown or missing', () => {
    for (const prMerge of [
      null,
      { state: 'unknown' as const, number: 7, at: null, refusal: null },
    ]) {
      expect(view(prMerge).text).toMatch(/^\$\(git-merge\) Finalize: merge, /);
      expect(view(prMerge).tone).toBe('success');
    }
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

  describe('for an Auto Merge run', () => {
    const merge = (prMerge: ShipRun['prMerge']) =>
      state({ ...pushed, pushedLevel: 'merge', level: 'manual', prMerge });
    const open = { state: 'open' as const, number: 12, at: null, refusal: null };

    it('fires when the merge lands, not at push time', () => {
      const n = createRunNotifier(memento());
      n.observe(state(run()));
      expect(n.observe(merge(open))).toBeNull();
      expect(n.observe(merge(open))).toBeNull();
      expect(
        n.observe(merge({ ...open, state: 'merged', at: '2026-12-04T10:10:00.000Z' })),
      ).toEqual({
        severity: 'info',
        message: 'Agent Hub: PR #12 merged.',
        prUrl: 'https://github.com/o/r/pull/12',
      });
      expect(n.observe(merge({ ...open, state: 'merged', at: 'x' }))).toBeNull();
    });

    it('fires as an error when the merge is refused or the PR closes', () => {
      const refused = createRunNotifier(memento());
      refused.observe(state(run()));
      expect(refused.observe(merge({ ...open, refusal: 'checks failed' }))).toEqual({
        severity: 'error',
        message: 'Agent Hub: PR #12 did not merge automatically: checks failed',
        prUrl: null,
      });
      const closed = createRunNotifier(memento());
      closed.observe(state(run()));
      expect(closed.observe(merge({ ...open, state: 'closed', at: null }))).toMatchObject({
        severity: 'error',
        message: 'Agent Hub: PR #12 was closed without merging.',
      });
    });

    it('fires once across a reload while waiting to merge', () => {
      const memory = memento();
      const first = createRunNotifier(memory);
      first.observe(state(run()));
      expect(first.observe(merge(open))).toBeNull();
      const reloaded = createRunNotifier(memory);
      expect(reloaded.observe(merge({ ...open, state: 'merged', at: null }))?.message).toBe(
        'Agent Hub: PR #12 merged.',
      );
      expect(
        createRunNotifier(memory).observe(merge({ ...open, state: 'merged', at: null })),
      ).toBeNull();
    });

    it('fires for a merge this window watched wait, but not for one already merged when it opened', () => {
      const late = createRunNotifier(memento());
      expect(late.observe(merge(open))).toBeNull();
      expect(late.observe(merge({ ...open, state: 'merged', at: null }))?.message).toBe(
        'Agent Hub: PR #12 merged.',
      );
      const after = createRunNotifier(memento());
      expect(after.observe(merge({ ...open, state: 'merged', at: null }))).toBeNull();
    });

    it('keeps waiting while the Hub is still checking the PR', () => {
      const n = createRunNotifier(memento());
      n.observe(state(run()));
      expect(n.observe(merge({ ...open, state: 'pending' }))).toBeNull();
      expect(n.observe(merge({ ...open, state: 'merged', at: null }))?.message).toBe(
        'Agent Hub: PR #12 merged.',
      );
    });

    it('stays quiet when the Hub stops following a PR it was waiting on', () => {
      const n = createRunNotifier(memento());
      n.observe(state(run()));
      expect(n.observe(merge(open))).toBeNull();
      expect(n.observe(merge({ ...open, state: 'unknown' }))).toBeNull();
      expect(n.observe(merge({ ...open, state: 'unknown' }))).toBeNull();
    });

    it('still announces the merge after the PR read unknown for a while', () => {
      const n = createRunNotifier(memento());
      n.observe(state(run()));
      expect(n.observe(merge(open))).toBeNull();
      expect(n.observe(merge({ ...open, state: 'unknown' }))).toBeNull();
      expect(n.observe(merge(open))).toBeNull();
      expect(n.observe(merge({ ...open, state: 'merged', at: null }))?.message).toBe(
        'Agent Hub: PR #12 merged.',
      );
      expect(n.observe(merge({ ...open, state: 'merged', at: null }))).toBeNull();
    });

    it('fires the push-time notice once when a first lookup turns out unavailable', () => {
      const n = createRunNotifier(memento());
      n.observe(state(run()));
      expect(n.observe(merge({ ...open, state: 'pending' }))).toBeNull();
      expect(n.observe(merge({ ...open, state: 'unknown' }))?.message).toBe(
        'Agent Hub: Finalize pushed PR #12. It merges once its checks pass.',
      );
      expect(n.observe(merge({ ...open, state: 'unknown' }))).toBeNull();
    });

    it('fires at push time when the merge state is unknown', () => {
      const n = createRunNotifier(memento());
      n.observe(state(run()));
      expect(n.observe(merge({ ...open, state: 'unknown' }))?.message).toBe(
        'Agent Hub: Finalize pushed PR #12. It merges once its checks pass.',
      );
    });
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

describe('a machine review whose engine could not start', () => {
  const offer = {
    machine: 'Ryans-MBP',
    engine: 'codex-cli',
    engineChoices: ['claude-code', 'cursor-agent'],
    message: 'Codex could not start on Ryans-MBP. Its install looks incomplete.',
  };
  const failed = (engineChoices = offer.engineChoices) =>
    finished({
      status: 'failed',
      phase: 'review',
      outcome: 'failed',
      ranOn: 'Ryans-MBP',
      failureReason: 'review_failed',
      reviewEngine: { ...offer, engineChoices },
    });

  it('says so on the status bar and lets a click start Finalize, which offers the engines', () => {
    const view = finalizeStatus(state(failed()));
    expect(view.text).toBe('$(error) Finalize: review engine cannot start');
    expect(view.tooltip).toContain('Codex could not start on Ryans-MBP');
    expect(view.tooltip).toContain('Click to review with another engine.');
    expect(view.clickStarts).toBe(true);
  });

  it('says what to install when no engine can start there', () => {
    expect(finalizeStatus(state(failed([]))).tooltip).toContain(
      'Install or sign in to Claude Code, Codex, Cursor or Grok there',
    );
  });

  it('notifies with the reason and the engine offer', () => {
    const notice = finishedNotice(failed());
    expect(notice).toMatchObject({
      severity: 'error',
      message:
        'Agent Hub: Finalize stopped. Codex could not start on Ryans-MBP. Its install looks incomplete.',
      reviewEngine: { engineChoices: ['claude-code', 'cursor-agent'] },
    });
  });

  it('lists the usable engines, then Finalize as before', () => {
    expect(engineRetryItems(offer).map((i) => [i.label, i.engine])).toEqual([
      ['Review with Claude Code', 'claude-code'],
      ['Review with Cursor', 'cursor-agent'],
      ['Finalize as before', null],
    ]);
  });
});

describe('a diff-only review in the Finalize status', () => {
  const approved = (overrides: Partial<ShipRun> = {}) =>
    state(
      run({
        status: 'ready_to_push',
        phase: null,
        active: false,
        outcome: 'passed',
        reviewerVerdict: 'approved',
        level: 'review',
        ranOn: 'Ana Mac',
        ...overrides,
      }),
    );

  it('marks the status and says why in the tooltip', () => {
    const view = finalizeStatus(approved({ reviewerDiffOnly: 'reads_failed' }));
    expect(view.text).toBe('$(check) Finalize: approved on Ana Mac (diff only)');
    expect(view.tooltip).toContain(
      'Diff-only review: the reviewer sandbox refused every file read, so it did not check the code around the change.',
    );
    expect(view.tooltip).not.toMatch(/[–—]/);
  });

  it('shows no marker when the review read the worktree', () => {
    const view = finalizeStatus(approved());
    expect(view.text).toBe('$(check) Finalize: approved on Ana Mac');
    expect(view.tooltip).not.toContain('Diff-only');
  });
});

describe('level names', () => {
  it('come from the shared session labels', () => {
    for (const [level, label] of Object.entries(FINALIZE_AUTOMATION_LABELS)) {
      expect(finalizeLevelLabel(level)).toBe(label);
      expect(FINALIZE_LEVEL_OPTIONS.find((o) => o.level === level)?.label).toBe(label);
    }
  });
});
