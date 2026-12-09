import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
  TextInput: nativeHost('TextInput'),
  Modal: ({ visible, children }: any) =>
    visible ? React.createElement('Modal', null, children) : null,
  FlatList: ({ data, renderItem, keyExtractor }: any) =>
    React.createElement(
      'FlatList',
      null,
      (data ?? []).map((item: any, index: number) =>
        React.createElement(
          React.Fragment,
          { key: keyExtractor(item) },
          renderItem({ item, index }),
        ),
      ),
    ),
}));
const getOnDemandReview = vi.fn(
  async (): Promise<{ review: unknown; running: boolean; baseChoice?: string | null }> => ({
    review: null,
    running: false,
  }),
);
const startOnDemandReview = vi.fn();
const listOnDemandReviewBranches = vi.fn();
vi.mock('../utils/api', () => ({
  api: {
    getOnDemandReview,
    startOnDemandReview,
    cancelOnDemandReview: vi.fn(),
    listOnDemandReviewBranches,
  },
}));

const { OnDemandReviewAction, OnDemandReviewBlock, onDemandAskAgent } =
  await import('./OnDemandReview');
const { askToFixAllOnDemandPrompt, askToFixOnDemandPrompt } =
  await import('@shared/utils/onDemandReview');
const { desktopRunComposerState } = await import('@shared/utils/desktopRunSession');

const session = {
  id: 's1',
  runner_kind: 'desktop',
  runner_machine_id: 'm1',
  runner_online: true,
  owner_user_id: 'u1',
};

function render(element: any) {
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}

/** The text a rendered node shows, from its Text descendants. */
function shownText(node: any): string {
  const out: string[] = [];
  const walk = (n: any) => {
    if (typeof n === 'string' || typeof n === 'number') out.push(String(n));
    else if (n?.children) n.children.forEach(walk);
  };
  walk(node);
  return out.join('');
}

function byTestId(renderer: any, id: string) {
  return renderer.root.findAll((n: any) => n.props?.testID === id && typeof n.type === 'string');
}

describe('<OnDemandReviewAction />', () => {
  it('offers Review to the owner while the machine is online and starts it', async () => {
    startOnDemandReview.mockResolvedValue({
      review: { id: 'r1', status: 'running', startedAt: 0, findings: [] },
      alreadyRunning: false,
    });
    const renderer = render(
      <OnDemandReviewAction session={session} currentUserId="u1" now={() => 5_000} />,
    );
    const start = byTestId(renderer, 'on-demand-review-start');
    expect(start).toHaveLength(1);
    await act(async () => {
      start[0].props.onPress();
    });
    expect(startOnDemandReview).toHaveBeenCalledWith('s1', {});
    expect(byTestId(renderer, 'on-demand-review-cancel')).toHaveLength(1);
  });

  it('picks the branch to review against, and goes back to the project default', async () => {
    startOnDemandReview.mockReset();
    startOnDemandReview.mockResolvedValue({
      review: { id: 'r1', status: 'approved', startedAt: 0, findings: [] },
      alreadyRunning: false,
    });
    listOnDemandReviewBranches.mockResolvedValue({
      supported: true,
      message: null,
      defaultBranch: 'main',
      baseChoice: null,
      branches: [
        {
          name: 'release/2.3',
          local: false,
          remote: true,
          remotes: ['origin'],
          isDefault: false,
          remembered: false,
          recent: false,
          committedAt: 2,
        },
        {
          name: 'main',
          local: true,
          remote: true,
          remotes: ['origin'],
          isDefault: true,
          remembered: false,
          recent: false,
          committedAt: 1,
        },
      ],
    });
    const renderer = render(<OnDemandReviewAction session={session} currentUserId="u1" />);
    await act(async () => {
      byTestId(renderer, 'on-demand-review-branch-toggle')[0].props.onPress();
    });
    const rows = byTestId(renderer, 'on-demand-review-branch');
    expect(rows).toHaveLength(2);
    await act(async () => {
      rows[0].props.onPress();
    });
    expect(startOnDemandReview).toHaveBeenLastCalledWith('s1', { baseBranch: 'release/2.3' });
    const label = byTestId(renderer, 'on-demand-review-start')[0];
    expect(shownText(label)).toContain('Review against release/2.3');

    await act(async () => {
      byTestId(renderer, 'on-demand-review-branch-toggle')[0].props.onPress();
    });
    await act(async () => {
      byTestId(renderer, 'on-demand-review-use-default')[0].props.onPress();
    });
    expect(startOnDemandReview).toHaveBeenLastCalledWith('s1', { baseBranch: null });
  });

  it('keeps a started review when the initial read answers after the start', async () => {
    let answer!: (v: { review: null; running: false }) => void;
    getOnDemandReview.mockReturnValueOnce(new Promise((r) => (answer = r)) as never);
    startOnDemandReview.mockResolvedValue({
      review: { id: 'r1', status: 'running', startedAt: 0, findings: [] },
      alreadyRunning: false,
    });
    const renderer = render(
      <OnDemandReviewAction session={session} currentUserId="u1" now={() => 5_000} />,
    );
    await act(async () => {
      byTestId(renderer, 'on-demand-review-start')[0].props.onPress();
    });
    await act(async () => {
      answer({ review: null, running: false });
    });
    expect(byTestId(renderer, 'on-demand-review-cancel')).toHaveLength(1);
  });

  it('shows why a running review waits to retry', async () => {
    const wait =
      'Reviewer model gpt-6-astra (Codex) is at capacity. Waiting to retry (attempt 2 of 2)';
    startOnDemandReview.mockResolvedValue({
      review: { id: 'r1', status: 'running', startedAt: 0, findings: [], message: wait },
      alreadyRunning: false,
    });
    const renderer = render(
      <OnDemandReviewAction session={session} currentUserId="u1" now={() => 5_000} />,
    );
    await act(async () => {
      byTestId(renderer, 'on-demand-review-start')[0].props.onPress();
    });
    const shown = byTestId(renderer, 'on-demand-review-retry-wait');
    expect(shown).toHaveLength(1);
    expect(shownText(shown[0])).toBe(wait);
  });

  it('drops an answer for the session it showed before', async () => {
    let answer!: (v: unknown) => void;
    getOnDemandReview.mockReturnValueOnce(new Promise((r) => (answer = r)) as never);
    const renderer = render(<OnDemandReviewAction session={session} currentUserId="u1" />);
    await act(async () => {
      renderer.update(
        <OnDemandReviewAction session={{ ...session, id: 's2' }} currentUserId="u1" />,
      );
    });
    await act(async () => {
      answer({ review: { id: 'old', status: 'running', startedAt: 0, findings: [] } });
    });
    expect(byTestId(renderer, 'on-demand-review-cancel')).toHaveLength(0);
    expect(byTestId(renderer, 'on-demand-review-start')).toHaveLength(1);
  });

  it('keeps a late start answer for one session out of the next one', async () => {
    let answerStart!: (v: unknown) => void;
    startOnDemandReview.mockReset();
    startOnDemandReview.mockReturnValueOnce(new Promise((r) => (answerStart = r)));
    listOnDemandReviewBranches.mockResolvedValue({
      supported: true,
      message: null,
      defaultBranch: 'main',
      baseChoice: null,
      branches: [
        {
          name: 'release/2.3',
          local: false,
          remote: true,
          remotes: ['origin'],
          isDefault: false,
          remembered: false,
          recent: false,
          committedAt: 1,
        },
      ],
    });
    const renderer = render(<OnDemandReviewAction session={session} currentUserId="u1" />);
    await act(async () => {
      byTestId(renderer, 'on-demand-review-branch-toggle')[0].props.onPress();
    });
    await act(async () => {
      byTestId(renderer, 'on-demand-review-branch')[0].props.onPress();
    });
    await act(async () => {
      renderer.update(
        <OnDemandReviewAction session={{ ...session, id: 's2' }} currentUserId="u1" />,
      );
    });
    await act(async () => {
      answerStart({
        review: { id: 'r1', status: 'running', startedAt: 0, findings: [] },
        alreadyRunning: false,
      });
    });
    const label = byTestId(renderer, 'on-demand-review-start')[0];
    expect(shownText(label)).not.toContain('release/2.3');
    expect(byTestId(renderer, 'on-demand-review-cancel')).toHaveLength(0);
  });

  it('is omitted while the machine is offline or for someone else', () => {
    const offline = render(
      <OnDemandReviewAction session={{ ...session, runner_online: false }} currentUserId="u1" />,
    );
    expect(byTestId(offline, 'on-demand-review-action')).toHaveLength(0);
    const other = render(<OnDemandReviewAction session={session} currentUserId="u2" />);
    expect(byTestId(other, 'on-demand-review-action')).toHaveLength(0);
  });
});

const finding = {
  id: 'f1',
  path: 'server/foo.ts',
  lineStart: 12,
  lineEnd: null,
  severity: 7,
  body: 'Handle the null case.',
};
const reviewMessage = {
  metadata: {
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
      findings: [finding],
    },
  },
};

describe('<OnDemandReviewBlock /> Ask agent to fix', () => {
  it('sends the shared prompt for the finding, once on a double tap', async () => {
    const onAskAgent = vi.fn(async () => true);
    const renderer = render(
      <OnDemandReviewBlock message={reviewMessage} onAskAgent={onAskAgent} />,
    );
    expect(byTestId(renderer, 'on-demand-review-finding')).toHaveLength(1);
    const button = byTestId(renderer, 'on-demand-review-ask-fix');
    expect(button).toHaveLength(1);
    await act(async () => {
      button[0].props.onPress();
      button[0].props.onPress();
    });
    expect(onAskAgent).toHaveBeenCalledTimes(1);
    expect(onAskAgent).toHaveBeenCalledWith(askToFixOnDemandPrompt(finding));
    const after = byTestId(renderer, 'on-demand-review-ask-fix')[0];
    expect(after.props.disabled).toBe(true);
    await act(async () => after.props.onPress());
    expect(onAskAgent).toHaveBeenCalledTimes(1);
  });

  it('lets the person retry when the send fails', async () => {
    const onAskAgent = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('x'));
    onAskAgent.mockResolvedValueOnce(true);
    const renderer = render(
      <OnDemandReviewBlock message={reviewMessage} onAskAgent={onAskAgent} />,
    );
    const press = async () => {
      const b = byTestId(renderer, 'on-demand-review-ask-fix')[0];
      await act(async () => b.props.onPress());
      return byTestId(renderer, 'on-demand-review-ask-fix')[0];
    };
    expect((await press()).props.disabled).toBe(false);
    expect((await press()).props.disabled).toBe(false);
    expect((await press()).props.disabled).toBe(true);
    expect(onAskAgent).toHaveBeenCalledTimes(3);
  });

  it('offers Fix all for two or more findings and sends them in one message once', async () => {
    const second = { ...finding, id: 'f2', path: 'src/b.ts', severity: 9, body: 'Leak.' };
    const message = {
      metadata: {
        ...reviewMessage.metadata,
        review: { ...reviewMessage.metadata.review, findings: [finding, second] },
      },
    };
    const onAskAgent = vi.fn(async () => true);
    const renderer = render(<OnDemandReviewBlock message={message} onAskAgent={onAskAgent} />);
    const button = byTestId(renderer, 'on-demand-review-fix-all');
    expect(button).toHaveLength(1);
    await act(async () => {
      button[0].props.onPress();
      button[0].props.onPress();
    });
    expect(onAskAgent).toHaveBeenCalledTimes(1);
    expect(onAskAgent).toHaveBeenCalledWith(askToFixAllOnDemandPrompt([finding, second]));
    expect(byTestId(renderer, 'on-demand-review-fix-all')[0].props.disabled).toBe(true);
    // Single findings still have their own button.
    expect(byTestId(renderer, 'on-demand-review-ask-fix')[0].props.disabled).toBe(false);
  });

  it('has no Fix all for a single finding', () => {
    const renderer = render(
      <OnDemandReviewBlock message={reviewMessage} onAskAgent={vi.fn(async () => true)} />,
    );
    expect(byTestId(renderer, 'on-demand-review-fix-all')).toHaveLength(0);
  });

  it('shows findings without the button when no sender is given', () => {
    const renderer = render(<OnDemandReviewBlock message={reviewMessage} />);
    expect(byTestId(renderer, 'on-demand-review-finding')).toHaveLength(1);
    expect(byTestId(renderer, 'on-demand-review-ask-fix')).toHaveLength(0);
  });
});

describe('<OnDemandReviewBlock /> diff-only marker', () => {
  const texts = (renderer: any): string =>
    renderer.root
      .findAll((n: any) => n.type === 'Text')
      .map((n: any) => [].concat(n.props.children).join(''))
      .join('\n');
  const withDiffOnly = (diffOnly: unknown) => ({
    metadata: {
      ...reviewMessage.metadata,
      review: { ...reviewMessage.metadata.review, diffOnly },
    },
  });

  it.each([
    [
      'no_access',
      'Diff-only review: the reviewer could not read the worktree, so it did not check the code around the change.',
    ],
    [
      'reads_failed',
      'Diff-only review: the reviewer sandbox refused every file read, so it did not check the code around the change.',
    ],
  ])('says the review read only the diff (%s)', (diffOnly, label) => {
    expect(texts(render(<OnDemandReviewBlock message={withDiffOnly(diffOnly)} />))).toContain(
      label,
    );
  });

  it('shows no marker when the reviewer read the worktree', () => {
    expect(texts(render(<OnDemandReviewBlock message={withDiffOnly(null)} />))).not.toMatch(
      /Diff-only/,
    );
  });
});

describe('onDemandAskAgent', () => {
  const send = vi.fn();
  const viewer = (id: string) => ({ clientMachineId: null, viewerUserId: id });

  it('is offered to the owner, including while the machine is offline', () => {
    expect(
      onDemandAskAgent(desktopRunComposerState(session, viewer('u1')).block, false, send),
    ).toBe(send);
    const offline = { ...session, runner_online: false };
    expect(
      onDemandAskAgent(desktopRunComposerState(offline, viewer('u1')).block, false, send),
    ).toBe(send);
  });

  it('is hidden where the composer cannot send', () => {
    expect(
      onDemandAskAgent(desktopRunComposerState(session, viewer('u2')).block, false, send),
    ).toBeUndefined();
    expect(onDemandAskAgent(null, true, send)).toBeUndefined();
  });
});

describe('<OnDemandReviewBlock /> engine failure', () => {
  const failed = {
    metadata: {
      kind: 'on_demand_review',
      review: {
        ...reviewMessage.metadata.review,
        status: 'failed',
        verdict: null,
        partial: true,
        message: 'Codex could not start on Ryans-MBP. Its install looks incomplete.',
        ranOn: 'Ryans-MBP',
        engine: 'codex-cli',
        engineChoices: ['claude-code'],
        findings: [],
      },
    },
  };

  const texts = (renderer: any): string =>
    renderer.root
      .findAll((n: any) => n.type === 'Text')
      .map((n: any) => [].concat(n.props.children).join(''))
      .join('\n');

  it('shows the reason once with no diff notes, and reruns with the picked engine', async () => {
    startOnDemandReview.mockReset();
    startOnDemandReview.mockResolvedValue({ review: {}, alreadyRunning: false });
    const renderer = render(<OnDemandReviewBlock message={failed} />);
    const all = texts(renderer);
    expect(all.split('Codex could not start').length - 1).toBe(1);
    expect(all).not.toMatch(/too large|against main/);
    act(() => byTestId(renderer, 'on-demand-review-remember-engine')[0].props.onPress());
    await act(async () => {
      byTestId(renderer, 'on-demand-review-engine-claude-code')[0].props.onPress();
    });
    expect(startOnDemandReview).toHaveBeenCalledWith('s1', {
      engine: 'claude-code',
      rememberEngine: true,
    });
  });
});
