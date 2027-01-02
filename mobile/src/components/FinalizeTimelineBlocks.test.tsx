import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('./QaRunVideo', () => ({
  useQaRunVideos: () => ({ controls: null, caseLinks: () => null, dialog: null }),
  QaRunVideoButton: () => null,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Linking: { openURL: vi.fn(() => Promise.resolve()) },
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
const navigate = vi.fn();
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate }) }));
vi.mock('./AppIcon', () => ({ default: nativeHost('AppIcon') }));
vi.mock('./SessionArtifactViewerModal', () => ({ default: nativeHost('ArtifactViewer') }));

const chooseStuckReview = vi.fn();
const ruleOnDispute = vi.fn();
const getLandingWaitRuns = vi.fn();
vi.mock('../utils/api', () => ({ api: { chooseStuckReview, ruleOnDispute, getLandingWaitRuns } }));

const { renderTimelineSystemMessage } = await import('./FinalizeTimelineBlocks');
const { FINALIZE_TIMELINE_KINDS } = await import('@shared/utils/finalizeTimeline');

function systemMessage(metadata: Record<string, unknown>, content = '') {
  return {
    id: 1,
    role: 'system',
    content,
    metadata: JSON.stringify(metadata),
    created_at: '2026-10-16T20:00:00Z',
  };
}

function render(element: any) {
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}

function allText(renderer: any): string {
  return renderer.root
    .findAll((n: any) => n.type === 'Text')
    .flatMap((n: any) => n.children)
    .filter((c: any) => typeof c === 'string')
    .join(' ');
}

function byTestId(renderer: any, id: string) {
  return renderer.root.findAll((n: any) => n.props?.testID === id && typeof n.type === 'string');
}

// The server-built markdown body. Before the fix mobile printed this verbatim.
const SUMMARY_MARKDOWN =
  '### Review\n- Round 2: changes requested\n  - `server/a.ts` L95-97: **[6/10]** Gate\n### Manual testing\n- [ ] Create a reminder';

describe('renderTimelineSystemMessage', () => {
  it('renders a run summary as a structured card, not the raw markdown body', () => {
    const msg = systemMessage(
      {
        kind: 'finalize_run_summary',
        runId: 'r1',
        summary: 'Adds calendar sync.',
        commits: ['feat: sync'],
        finalVerdict: 'approved',
        totalFindings: 1,
        reviewRounds: [
          {
            round: 2,
            verdict: 'changes_requested',
            findings: [{ filePath: 'server/a.ts', lineStart: 95, lineEnd: 97, body: 'Gate it.' }],
          },
          { round: 3, verdict: 'approved', findings: [] },
        ],
        manualTesting: ['Create a reminder'],
      },
      SUMMARY_MARKDOWN,
    );
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'finalize-run-summary-block')).toHaveLength(1);
    const text = allText(r);
    expect(text).toContain('Finalize summary');
    expect(text).toContain('Review approved');
    expect(text).toContain('Gate it.');
    expect(text).toContain('L95-97');
    expect(byTestId(r, 'finalize-summary-manual-step')).toHaveLength(1);
    expect(text).not.toContain('###');
    expect(text).not.toContain('**[6/10]**');
  });

  it('opens the card filed for a waived review finding', () => {
    const r = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_run_summary',
          followUpCards: [{ id: 'card-9', projectId: 'p1', title: 'Review follow-up: no retry' }],
        }),
      ),
    );
    const [link] = byTestId(r, 'finalize-summary-follow-up-card');
    act(() => link.props.onPress());
    expect(navigate).toHaveBeenCalledWith('Kanban', { projectId: 'p1', cardId: 'card-9' });
  });

  it('names the checks kept from an earlier commit', () => {
    const r = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_run_summary',
          keptResults: [{ job: 'build', headSha: 'abcdef0123456', instances: 1 }],
        }),
      ),
    );
    expect(byTestId(r, 'finalize-summary-kept-results')).toHaveLength(1);
    expect(allText(r)).toContain('build: passed on abcdef012');
  });

  it('opens the card that owns a part the review deferred', () => {
    const r = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_run_summary',
          deferredParts: [
            { cardId: 'card-7', projectId: 'p1', cardTitle: 'Session gate', body: 'No gate yet.' },
          ],
        }),
      ),
    );
    expect(allText(r)).toContain('No gate yet.');
    const [link] = byTestId(r, 'finalize-summary-deferred-card');
    act(() => link.props.onPress());
    expect(navigate).toHaveBeenCalledWith('Kanban', { projectId: 'p1', cardId: 'card-7' });
  });

  it('groups review-round findings by file with a verdict pill', () => {
    const msg = systemMessage({
      kind: 'finalize_review_round',
      round: 2,
      verdict: 'changes_requested',
      threads: [
        { file_path: 'a.ts', line_start: 3, body: 'one' },
        { file_path: 'a.ts', line_start: 9, line_end: 12, body: 'two' },
        { file_path: 'b.ts', body: 'three' },
      ],
    });
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'finalize-review-file-group')).toHaveLength(2);
    expect(byTestId(r, 'finalize-review-thread')).toHaveLength(3);
    const text = allText(r);
    expect(text).toContain('Review · round 2');
    expect(text).toContain('Changes requested');
    expect(text).toContain('L9-12');
    expect(text).toContain('file-level');
  });

  it('says when a review pass read only the diff', () => {
    const r = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_review_round',
          round: 1,
          verdict: 'approved',
          threads: [],
          diffOnly: 'no_access',
        }),
      ),
    );
    expect(byTestId(r, 'finalize-review-diff-only')).toHaveLength(1);
    expect(allText(r)).toContain('Diff-only review: the reviewer could not read the worktree');
  });

  it('frames the cannot-read-the-worktree notice', () => {
    const r = render(
      renderTimelineSystemMessage(
        systemMessage(
          { kind: 'finalize_review_unreadable', runId: 'r1' },
          'Review did not run: The reviewer could not read the worktree.',
        ),
      ),
    );
    expect(allText(r)).toContain('Finalize paused');
    expect(allText(r)).toContain('Review did not run');
  });

  it('shows the wait for disk space', () => {
    const text = "The Hub's system disk was full.";
    const r = render(
      renderTimelineSystemMessage(systemMessage({ kind: 'finalize_disk_wait', runId: 'r1' }, text)),
    );
    expect(allText(r)).toContain('Waiting for disk space');
    expect(allText(r)).toContain(text);
  });

  it('renders checks rounds through the CI step card', () => {
    const msg = systemMessage({
      kind: 'finalize_checks_round',
      round: 1,
      steps: [
        { index: 0, name: 'lint', state: 'passed' },
        { index: 1, name: 'test', state: 'failed', exitCode: 1 },
      ],
    });
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'finalize-checks-card')).toHaveLength(1);
    expect(allText(r)).toContain('exit');
  });

  it('explains a terminal failure reason in plain English', () => {
    const msg = systemMessage({
      kind: 'finalize_run_terminal',
      status: 'failed',
      failureReason: 'fix_no_progress',
    });
    const r = render(renderTimelineSystemMessage(msg));
    expect(allText(r)).toContain('Failed (fix_no_progress)');
    expect(byTestId(r, 'finalize-terminal-explanation')).toHaveLength(1);
  });

  it('names the engine error that ended a fix turn', () => {
    const msg = systemMessage({
      kind: 'finalize_run_terminal',
      status: 'failed',
      failureReason: 'fix_engine_error',
      failureDetail: 'API Error: 400 You have reached your specified API usage limits.',
    });
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'finalize-terminal-detail')).toHaveLength(1);
    expect(allText(r)).toContain('You have reached your specified API usage limits.');
  });

  it('opens a hub-hosted PR in-app from the terminal block', () => {
    const onOpenPrDetail = vi.fn();
    const msg = systemMessage({
      kind: 'finalize_run_terminal',
      status: 'pushed',
      prUrl: '/projects/agent-hub/pulls/42',
    });
    const r = render(renderTimelineSystemMessage(msg, { hosted: true, onOpenPrDetail }));
    expect(allText(r)).toContain('Pushed to Agent Hub');
    const [link] = byTestId(r, 'finalize-terminal-pr-link');
    act(() => link.props.onPress());
    expect(onOpenPrDetail).toHaveBeenCalledWith('agent-hub', 42);
  });

  it('renders the disputed review notice and terminal status', () => {
    const notice = render(
      renderTimelineSystemMessage(
        systemMessage({ kind: 'finalize_review_disputed' }, 'The agent and the reviewer disagree.'),
      ),
    );
    expect(allText(notice)).toContain('Review disputed: needs your decision');
    expect(allText(notice)).toContain('The agent and the reviewer disagree.');
    const terminal = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_run_terminal',
          runId: 'r1',
          status: 'disputed',
          failureReason: 'review_disputed',
        }),
      ),
    );
    expect(allText(terminal)).toContain('Review disputed: needs your decision');
    const qa = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_run_terminal',
          runId: 'r1',
          status: 'disputed',
          failureReason: 'qa_disputed',
        }),
      ),
    );
    expect(allText(qa)).toContain('QA result disputed: needs your decision');
  });

  it('offers the stuck review choice and sends it', async () => {
    chooseStuckReview.mockResolvedValue({ ok: true });
    const r = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_review_not_converging',
          runId: 'r1',
          decision: { sessionId: 's1', files: ['a.ts'] },
        }),
      ),
    );
    const [ship] = byTestId(r, 'stuck-review-ship');
    expect(byTestId(r, 'stuck-review-keep_fixing')).toHaveLength(1);
    await act(async () => ship.props.onPress());
    expect(chooseStuckReview).toHaveBeenCalledWith('s1', 'r1', 'ship');
    expect(allText(r)).toContain('You chose to ship with follow-up cards.');
    expect(byTestId(r, 'stuck-review-ship')).toHaveLength(0);
  });

  it('offers the two ways on from a disputed review and sends the choice', async () => {
    ruleOnDispute.mockResolvedValue({ ok: true });
    const r = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_review_disputed',
          runId: 'r1',
          decision: { sessionId: 's1' },
        }),
      ),
    );
    expect(byTestId(r, 'review-dispute-reviewer')).toHaveLength(1);
    const [drop] = byTestId(r, 'review-dispute-agent');
    await act(async () => drop.props.onPress());
    expect(ruleOnDispute).toHaveBeenCalledWith('s1', 'r1', 'agent');
    expect(allText(r)).toContain('Decided: dropped.');
    expect(byTestId(r, 'review-dispute-reviewer')).toHaveLength(0);
  });

  it('frames review notices and fix dispatches', () => {
    const notice = render(
      renderTimelineSystemMessage(
        systemMessage({ kind: 'finalize_review_stalled' }, 'Reviewer out of quota.'),
      ),
    );
    expect(allText(notice)).toContain('Finalize paused');
    const fix = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_fix_dispatch',
          failedStepName: 'test',
          reviewerVerdict: 'changes_requested',
          reviewerThreadCount: 2,
        }),
      ),
    );
    expect(allText(fix)).toContain('CI: test failed · Review: 2 findings');
  });

  it('renders the no-CI-config notice with its round', () => {
    const msg = systemMessage(
      { kind: 'finalize_ci_absent', runId: 'r1', round: 2 },
      'No CI config for this project.',
    );
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'finalize-ci-absent-block')).toHaveLength(1);
    const text = allText(r);
    expect(text).toContain('No checks · round 2');
    expect(text).toContain('No CI config for this project.');
  });

  it('renders the turn change summary card', () => {
    const msg = systemMessage({
      kind: 'turn_change_summary',
      summary: 'Fixed it.',
      manualTesting: ['Open the app', 'Tap the card'],
    });
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'turn-change-summary-block')).toHaveLength(1);
    expect(byTestId(r, 'turn-change-summary-manual-step')).toHaveLength(2);
  });

  it('renders the PR-failed card', () => {
    const msg = systemMessage({ kind: 'pr_failed', code: 'push_failed', error: 'rejected' });
    const r = render(renderTimelineSystemMessage(msg));
    expect(byTestId(r, 'system-pr-failed-block')).toHaveLength(1);
    expect(allText(r)).toContain('rejected');
  });

  it('renders a QA round with each case, and not the note that repeats it', () => {
    const cases = [{ caseId: 'c1', number: 1, title: 'Move a card', attempts: [] }];
    const progress = {
      runId: 'r',
      round: 2,
      mode: 'advisory',
      active: false,
      environment: null,
      plan: null,
      cases,
      outcome: {
        status: 'failed',
        reasonCode: 'cases_failed',
        cases: [{ ...cases[0], result: 'failed', reasonCode: null, dispute: null }],
      },
      followUp: { kind: 'exhausted' },
      withheld: false,
    };
    const r = render(
      renderTimelineSystemMessage(systemMessage({ kind: 'finalize_qa_round', progress })),
    );
    const text = allText(r);
    expect(text).toContain('QA · round 2 1 of 1 case failed');
    expect(text).toContain('Failed twice');
    expect(text).toContain('the push was not held back');
    const note = { kind: 'finalize_qa_outcome', coveredByRound: true };
    expect(renderTimelineSystemMessage(systemMessage(note, 'Finalize QA failed.'))).toBe(null);
  });

  it('lists the QA result per case in the run summary, and nothing when QA did not run', () => {
    const summary = { kind: 'finalize_run_summary', runId: 'r' };
    const qa = {
      headline: '1 of 2 cases failed',
      tone: 'bad',
      reason: null,
      cases: [
        { number: 1, title: 'Sign in', tone: 'ok', label: 'Passed' },
        { number: 2, title: 'Move a card', tone: 'bad', label: 'Failed twice' },
      ],
    };
    const r = render(renderTimelineSystemMessage(systemMessage({ ...summary, qa })));
    expect(byTestId(r, 'finalize-summary-qa-case')).toHaveLength(2);
    expect(allText(r)).toContain('1 of 2 cases failed');
    expect(allText(r)).toContain('Move a card Failed twice');
    const without = render(renderTimelineSystemMessage(systemMessage(summary)));
    expect(byTestId(without, 'finalize-summary-qa')).toHaveLength(0);
  });

  it('names the sessions ahead of a run in the landing line and opens one', async () => {
    getLandingWaitRuns.mockResolvedValue({
      runs: [{ name: 'Add limits', session: { id: 's2', agentId: 'dev' } }],
      hidden: 1,
    });
    const onOpenSession = vi.fn();
    const meta = { kind: 'finalize_landing_wait', runId: 'r', aheadRunIds: ['a', 'b'] };
    const r = render(
      renderTimelineSystemMessage({ ...systemMessage(meta), session_id: 's1' }, { onOpenSession }),
    );
    await act(async () => {});
    expect(getLandingWaitRuns).toHaveBeenCalledWith('s1', 1);
    expect(allText(r)).toContain('In line to land after 2 other runs');
    expect(allText(r)).toContain('and 1 you cannot open');
    r.root.findByProps({ testID: 'finalize-landing-wait-session' }).props.onPress();
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's2');
  });

  it('routes every Finalize timeline kind to a block', () => {
    for (const kind of FINALIZE_TIMELINE_KINDS) {
      const routed = renderTimelineSystemMessage(systemMessage({ kind }));
      if (kind === 'finalize_step_output') expect(routed).toBe(null);
      else expect(routed, kind).toBeTruthy();
    }
  });

  it('hides step output and defers unknown system messages to the caller', () => {
    expect(renderTimelineSystemMessage(systemMessage({ kind: 'finalize_step_output' }))).toBe(null);
    expect(renderTimelineSystemMessage(systemMessage({ kind: 'pr_created' }))).toBeUndefined();
    expect(
      renderTimelineSystemMessage({ role: 'system', content: 'x', metadata: null }),
    ).toBeUndefined();
  });
});

describe('where a Finalize step ran', () => {
  it('labels machine steps and a Hub review that reused the machine approval', () => {
    const rebase = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_rebase_result',
          runId: 'r1',
          round: 1,
          ok: true,
          headSha: 'a'.repeat(40),
          ranOn: { machine: 'Ana Mac' },
        }),
      ),
    );
    expect(allText(rebase)).toContain('On Ana Mac');
    const review = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_review_round',
          runId: 'r2',
          round: 1,
          verdict: 'approved',
          threads: [],
          reusedFrom: { machine: 'Ana Mac', runId: 'r1' },
          ranOn: { hub: true },
        }),
      ),
    );
    const text = allText(review);
    expect(text).toContain('On the Hub');
    const checks = render(
      renderTimelineSystemMessage(
        systemMessage({
          kind: 'finalize_checks_round',
          runId: 'r2',
          round: 1,
          steps: [],
          ranOn: { hub: true },
        }),
      ),
    );
    expect(allText(checks)).toContain('On the Hub');
    expect(text).toContain('Approved on');
    expect(text).toContain('so the Hub did not review it');
  });
});

describe('renderTimelineSystemMessage on-demand review', () => {
  it('renders the result and each finding', () => {
    const msg = systemMessage({
      kind: 'on_demand_review',
      review: {
        id: 'r1',
        sessionId: 's1',
        status: 'changes_requested',
        verdict: 'changes_requested',
        startedAt: 0,
        endedAt: 1,
        baseBranch: 'main',
        headSha: null,
        message: null,
        baseNote: null,
        ranOn: null,
        changedFileCount: 1,
        partial: false,
        changesInProgress: false,
        findings: [
          {
            id: 'f1',
            path: 'src/a.ts',
            lineStart: 3,
            lineEnd: 3,
            severity: 6,
            body: 'Off by one.',
          },
        ],
      },
    });
    const renderer = render(renderTimelineSystemMessage(msg));
    const text = allText(renderer);
    expect(text).toContain('1 finding');
    expect(text).toContain('src/a.ts:3');
    expect(text).toContain('Off by one.');
    expect(byTestId(renderer, 'on-demand-review-finding')).toHaveLength(1);
  });
});
