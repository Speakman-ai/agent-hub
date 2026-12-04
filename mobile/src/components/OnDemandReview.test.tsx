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
}));
const getOnDemandReview = vi.fn(async () => ({ review: null, running: false }));
const startOnDemandReview = vi.fn();
vi.mock('../utils/api', () => ({
  api: { getOnDemandReview, startOnDemandReview, cancelOnDemandReview: vi.fn() },
}));

const { OnDemandReviewAction } = await import('./OnDemandReview');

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
    expect(startOnDemandReview).toHaveBeenCalledWith('s1');
    expect(byTestId(renderer, 'on-demand-review-cancel')).toHaveLength(1);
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

  it('is omitted while the machine is offline or for someone else', () => {
    const offline = render(
      <OnDemandReviewAction session={{ ...session, runner_online: false }} currentUserId="u1" />,
    );
    expect(byTestId(offline, 'on-demand-review-action')).toHaveLength(0);
    const other = render(<OnDemandReviewAction session={session} currentUserId="u2" />);
    expect(byTestId(other, 'on-demand-review-action')).toHaveLength(0);
  });
});
