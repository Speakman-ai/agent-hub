import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinalizeQaCaseOutcome } from '@shared/utils/finalizeQa';
import type { FinalizeQaProgress } from '@shared/utils/finalizeQaProgress';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function host(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}
const appState = vi.hoisted(() => ({ listeners: new Set<(next: string) => void>() }));
vi.mock('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'),
  AppState: {
    currentState: 'active',
    addEventListener: (_: string, cb: (next: string) => void) => {
      appState.listeners.add(cb);
      return { remove: () => appState.listeners.delete(cb) };
    },
  },
  Image: host('Image'),
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  ScrollView: host('ScrollView'),
  StyleSheet: { create: (styles: any) => styles },
  Text: host('Text'),
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
}));
vi.mock('./AppIcon', () => ({ default: host('AppIcon') }));
vi.mock('./SessionArtifactViewerModal', () => ({ default: host('ArtifactViewer') }));
vi.mock('../utils/config', () => ({
  getApiBaseUrl: () => 'https://hub.test/api',
  getAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
  getFinalizeQaWatchWsUrl: (id: string) => `wss://hub.test/${id}/watch`,
  serverAssetSource: (uri: string) => ({ uri }),
}));
const api = vi.hoisted(() => ({
  getFinalizeQaRound: vi.fn(),
  getFinalizeQaEnvironmentLog: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const videos = vi.hoisted(() => ({ use: vi.fn() }));
vi.mock('./QaRunVideo', () => ({ useQaRunVideos: videos.use }));

const { default: FinalizeQaRound, FinalizeQaLiveBlock } = await import('./FinalizeQaRound');

const LONG_TITLE = 'Move a card with a very long name between two columns '.repeat(4).trim();
const attempt = (qaRunId: string, verdict: any) => ({ qaRunId, verdict });
const live = (over: Partial<FinalizeQaProgress> = {}): FinalizeQaProgress => ({
  runId: 'r1',
  round: 1,
  headSha: 'a'.repeat(40),
  mode: 'advisory',
  active: true,
  waitingForChecks: false,
  environment: {
    id: 'env-1',
    status: 'ready',
    waitingReason: null,
    detail: null,
    number: 1,
    startedAt: 1000,
    readyAt: 31_000,
  },
  plan: { state: 'ready', source: 'agent', reason: null, omittedCases: 0 },
  qaRunId: 'q1',
  recheckQaRunId: null,
  watchable: false,
  cases: [
    {
      caseId: 'c1',
      number: 1,
      title: LONG_TITLE,
      steps: 'Drag it',
      expected: 'It stays',
      attempts: [attempt('q1', 'pass')],
    },
    {
      caseId: 'c2',
      number: 2,
      title: 'Delete a card',
      steps: '',
      expected: '',
      attempts: [attempt('q1', null)],
    },
  ],
  outcome: null,
  followUp: null,
  withheld: false,
  ...over,
});
function finished(
  status: 'passed' | 'failed' | 'not_verified' | 'skipped',
  result: FinalizeQaCaseOutcome['result'],
  over: Partial<FinalizeQaProgress> & { reason?: string; dispute?: any } = {},
): FinalizeQaProgress {
  const { reason = null, dispute = null, ...rest } = over;
  const base = live();
  return live({
    active: false,
    outcome: {
      status,
      reasonCode: status === 'failed' ? 'cases_failed' : null,
      reason,
      mode: 'advisory',
      headSha: base.headSha,
      cases: [
        {
          ...base.cases[0]!,
          result,
          reasonCode: null,
          attempts: [attempt('q1', 'fail'), attempt('q2', 'fail')],
          dispute,
        },
      ],
    } as any,
    followUp: { kind: 'exhausted' },
    ...rest,
    cases: [{ ...base.cases[0]!, attempts: [attempt('q1', 'fail'), attempt('q2', 'fail')] }],
  });
}

function render(element: any): ReactTestRenderer {
  let r!: ReactTestRenderer;
  act(() => {
    r = TestRenderer.create(element);
  });
  return r;
}
const show = (p: FinalizeQaProgress) =>
  render(<FinalizeQaRound progress={p} sessionId="session-1" />);
const byId = (r: ReactTestRenderer, id: string) =>
  r.root.findAll((n) => n.props?.testID === id && typeof n.type === 'string');
const text = (r: ReactTestRenderer) =>
  r.root
    .findAll((n) => (n.type as any) === 'Text')
    .map((n) => n.children.filter((c) => typeof c === 'string').join(''))
    .join('\n');
const press = (r: ReactTestRenderer, id: string, index = 0) =>
  act(async () => byId(r, id)[index]!.props.onPress());

beforeEach(() => {
  api.getFinalizeQaRound.mockReset();
  api.getFinalizeQaEnvironmentLog.mockReset();
  videos.use.mockReset().mockReturnValue({ controls: null, caseLinks: () => null, dialog: null });
});

describe('FinalizeQaRound states', () => {
  it('running: the app, the cases and the verdicts so far', () => {
    const out = text(show(live()));
    for (const line of [
      'QA · round 1',
      'Testing',
      'App started in 30s',
      '2 cases written for this change',
      'Testing in a browser: 1 of 2 done',
      'Passed',
      'Waiting',
    ]) {
      expect(out).toContain(line);
    }
  });

  it('marks the cases approved before the build and the ones added from the diff', () => {
    const [first, second] = live().cases;
    const out = show(
      live({
        plan: { ...live().plan!, source: 'card_plan', approvedBy: 'user' },
        cases: [
          { ...first!, origin: 'approved' },
          { ...second!, origin: 'diff' },
        ],
      }),
    );
    expect(byId(out, 'finalize-qa-case-origin').map((n) => n.children.length)).toEqual([1, 1]);
    for (const line of [
      'Approved before the build',
      'Added from the diff',
      '1 case approved before the build, 1 added from the diff',
      'Approved by a person.',
    ]) {
      expect(text(out)).toContain(line);
    }
  });

  it('running: the app still starting and the cases still being written', () => {
    const env = { ...live().environment!, status: 'starting' as const, readyAt: null };
    const plan = { ...live().plan!, state: 'drafting' as const };
    const out = text(show(live({ environment: env, plan, qaRunId: null, cases: [] })));
    expect(out).toContain('Getting ready');
    expect(out).toContain('Starting the app');
    expect(out).toContain('Writing the test cases');
  });

  it('passed', () => {
    const out = text(show(finished('passed', 'passed')));
    expect(out).toContain('The only case passed');
  });

  it('failed, and what became of the push', () => {
    const out = text(show(finished('failed', 'failed')));
    expect(out).toContain('1 of 1 case failed');
    expect(out).toContain('Failed twice');
    expect(out).toContain('the push was not held back');
  });

  it('not verified, with the reason', () => {
    const out = text(
      show(
        finished('not_verified', 'not_verified', {
          reason: 'The login page did not load.',
          withheld: true,
        }),
      ),
    );
    expect(out).toContain('QA could not check this change');
    expect(out).toContain('The login page did not load.');
    expect(out).toContain('nothing is pushed or merged automatically');
  });

  it('disputed, with both sides in the case', async () => {
    api.getFinalizeQaRound.mockResolvedValue({ report: null });
    const r = show(
      finished('failed', 'upheld', {
        followUp: { kind: 'disputed' },
        dispute: { finding: 'It jumps back', reason: 'By design', answer: 'Still jumps' },
      }),
    );
    expect(text(r)).toContain('Failed: the agent and QA disagree');
    expect(text(r)).toContain('The push is held back until you decide');
    await press(r, 'finalize-qa-case-toggle');
    for (const line of ['QA reported', 'It jumps back', 'The agent disagreed', 'By design']) {
      expect(text(r)).toContain(line);
    }
  });

  it('skipped is one quiet line', () => {
    const r = show(finished('skipped', 'passed', { reason: 'This project has no QA agent.' }));
    expect(text(r)).toBe('QA skipped. This project has no QA agent.');
  });

  it('never cuts a long case title or a verdict', () => {
    const r = show(live());
    const title = r.root.findAll(
      (n) => (n.type as any) === 'Text' && n.children.join('').includes(LONG_TITLE),
    )[0]!;
    expect(title.props.numberOfLines).toBeUndefined();
  });
});

describe('the videos of a round', () => {
  it('offers both tries in the result line and on each case, once the round is over', () => {
    videos.use.mockReturnValue({
      controls: <span>controls</span>,
      caseLinks: (id: string, title: string) => <span>{`link ${id} ${title}`}</span>,
      dialog: <span>dialog</span>,
    });
    const r = render(
      <FinalizeQaRound
        progress={finished('failed', 'failed', { qaRunId: 'q1', recheckQaRunId: 'q2' })}
        sessionId="session-1"
        projectId="proj"
      />,
    );
    const opts = videos.use.mock.lastCall![0];
    expect(opts).toMatchObject({
      projectId: 'proj',
      tries: [
        { runId: 'q1', label: 'First try' },
        { runId: 'q2', label: 'Second try' },
      ],
    });
    expect(opts.casesOf('q2')).toMatchObject([{ caseId: 'c1', result: 'Failed', tone: 'bad' }]);
    const shown = r.root.findAll((n) => n.type === 'span').map((n) => n.children.join(''));
    expect(shown).toEqual(['controls', `link c1 ${LONG_TITLE}`, 'dialog']);
  });

  it('has none while it runs', () => {
    show(live());
    expect(videos.use.mock.lastCall![0].tries).toEqual([]);
  });
});

describe('opening a case', () => {
  const evidence = (qaRunId: string, over = {}) => ({
    qaRunId,
    verdict: 'fail',
    actual: `Saw it on ${qaRunId}`,
    notes: '',
    evidence: { consoleErrors: ['TypeError: x'], failedRequests: ['GET /api/x 500'] },
    screenshots: [{ id: `shot-${qaRunId}`, filename: 'page.png', contentType: 'image/png' }],
    ...over,
  });

  it('names the test data that is missing', async () => {
    const attempts = [
      evidence('q1', { verdict: 'blocked', missingData: 'An overdue invoice', evidence: null }),
    ];
    api.getFinalizeQaRound.mockResolvedValue({ report: { cases: [{ number: 1, attempts }] } });
    const r = show(finished('failed', 'failed'));
    await press(r, 'finalize-qa-case-toggle');
    expect(text(r)).toContain('Missing test data');
    expect(text(r)).toContain('An overdue invoice');
  });

  it('loads what QA saw only then, with authenticated screenshots of each try', async () => {
    api.getFinalizeQaRound.mockResolvedValue({
      report: { cases: [{ number: 1, attempts: [evidence('q1'), evidence('q2')] }] },
    });
    const r = show(finished('failed', 'failed'));
    expect(api.getFinalizeQaRound).not.toHaveBeenCalled();
    expect(r.root.findAll((n) => (n.type as any) === 'Image')).toHaveLength(0);

    await press(r, 'finalize-qa-case-toggle');
    expect(api.getFinalizeQaRound).toHaveBeenCalledWith('session-1', 'q1');
    const out = text(r);
    for (const line of [
      'Drag it',
      'It stays',
      'First try: failed',
      'Saw it on q1',
      'Second try: failed',
      'Saw it on q2',
      'TypeError: x',
      'GET /api/x 500',
    ]) {
      expect(out).toContain(line);
    }
    const images = r.root.findAll((n) => (n.type as any) === 'Image');
    expect(images.map((n) => n.props.source)).toEqual(
      ['q1', 'q2'].map((q) => ({
        uri: `https://hub.test/api/sessions/session-1/finalize-qa/${q}/screenshots/shot-${q}`,
        headers: { Authorization: 'Bearer tok' },
      })),
    );

    await press(r, 'qa-screenshot-shot-q2');
    const viewer = r.root.findAll((n) => (n.type as any) === 'ArtifactViewer')[0]!;
    expect(viewer.props.artifact.contentPath).toBe(
      '/sessions/session-1/finalize-qa/q2/screenshots/shot-q2',
    );
  });

  it('reads again when another verdict arrives while it is open', async () => {
    api.getFinalizeQaRound.mockResolvedValue({ report: { cases: [] } });
    const p = live();
    const r = show(p);
    await press(r, 'finalize-qa-case-toggle');
    const cases = [
      { ...p.cases[0]!, attempts: [attempt('q1', 'fail'), attempt('q2', 'pass')] },
      p.cases[1]!,
    ];
    await act(async () =>
      r.update(<FinalizeQaRound progress={{ ...p, cases }} sessionId="session-1" />),
    );
    expect(api.getFinalizeQaRound).toHaveBeenCalledTimes(2);
    expect(byId(r, 'finalize-qa-case-body')).toHaveLength(1);
  });

  it('says so when it cannot be loaded, and asks nothing for an unjudged case', async () => {
    api.getFinalizeQaRound.mockRejectedValue(new Error('offline'));
    const r = show(live());
    await press(r, 'finalize-qa-case-toggle', 1);
    expect(api.getFinalizeQaRound).not.toHaveBeenCalled();
    await press(r, 'finalize-qa-case-toggle', 0);
    expect(text(r)).toContain('What QA saw could not be loaded.');
  });
});

describe('start log', () => {
  it.each(['ready', 'failed'] as const)(
    'opens when the app is %s, from the end',
    async (status) => {
      api.getFinalizeQaEnvironmentLog.mockResolvedValue({
        status,
        detail: null,
        lines: Array.from({ length: 500 }, (_, i) => `line ${i + 1}`),
      });
      const r = show(live({ environment: { ...live().environment!, status } }));
      await press(r, 'finalize-qa-open-log');
      expect(api.getFinalizeQaEnvironmentLog).toHaveBeenCalledWith('session-1', 'env-1');
      expect(text(r)).toContain('line 500');
      expect(text(r)).not.toContain('line 420\n');
      expect(byId(r, 'finalize-raw-log-tail')).toHaveLength(1);
      await press(r, 'finalize-qa-open-log');
      expect(byId(r, 'finalize-raw-log-tail')).toHaveLength(0);
    },
  );
});

describe('FinalizeQaLiveBlock', () => {
  const block = (progress: any, run: any, messages: any[] = []) =>
    byId(
      render(
        <FinalizeQaLiveBlock
          sessionId="session-1"
          progress={progress}
          run={run}
          messages={messages}
        />,
      ),
      'finalize-qa-live-block',
    ).length;
  const running = { id: 'r1', status: 'running', phase: 'tasks' };

  it('shows while the round runs, and not without QA or for another run', () => {
    expect(block(live(), running)).toBe(1);
    expect(block(null, running)).toBe(0);
    expect(block(live(), { ...running, id: 'r2' })).toBe(0);
    expect(block(live(), { ...running, status: 'cancelled' })).toBe(0);
  });

  it('gives way to the timeline message of the same round', () => {
    const done = finished('failed', 'failed');
    const message = { metadata: JSON.stringify({ kind: 'finalize_qa_round', progress: done }) };
    expect(block(done, running)).toBe(1);
    expect(block(done, running, [{ metadata: null }, message])).toBe(0);
    // A second test of the same round is live again.
    expect(block(live(), running, [message])).toBe(1);
  });
});

describe('watching the QA browser', () => {
  it('only sends attach, and disconnects while the app is in the background', async () => {
    const sockets: any[] = [];
    class FakeSocket {
      sent: any[] = [];
      closed = false;
      onopen?: () => void;
      onmessage?: (e: any) => void;
      constructor(public url: string) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(JSON.parse(data));
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    try {
      expect(byId(show(live()), 'finalize-qa-watch-toggle')).toHaveLength(0);
      const r = show(live({ watchable: true }));
      await press(r, 'finalize-qa-watch-toggle');
      const [ws] = sockets;
      expect(ws.url).toBe('wss://hub.test/session-1/watch');
      act(() => {
        ws.onopen();
        const frame = { type: 'frame', data: 'AAAA', mime: 'image/jpeg', width: 9, height: 7 };
        ws.onmessage({ data: JSON.stringify({ ...frame, url: '/board' }) });
      });
      expect(ws.sent.map((m: any) => m.type)).toEqual(['attach']);
      expect(byId(r, 'finalize-qa-watch-frame')).toHaveLength(1);
      expect(text(r)).toContain('/board');

      act(() => appState.listeners.forEach((cb) => cb('background')));
      expect(ws.closed).toBe(true);
      act(() => appState.listeners.forEach((cb) => cb('active')));
      expect(sockets).toHaveLength(2);
      act(() => r.unmount());
      expect(sockets[1].closed).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
