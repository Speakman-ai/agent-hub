import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  StyleSheet: { create: (s: any) => s },
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const listSessionPollers = vi.fn();
const stopSessionPoller = vi.fn();
const resumeSessionPoller = vi.fn();
vi.mock('../utils/api', () => ({
  api: { listSessionPollers, stopSessionPoller, resumeSessionPoller },
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: SessionPollerBanner } = await import('./SessionPollerBanner');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const active = {
  id: 'p-1',
  sessionId: 's-1',
  pollerId: 'dev-tickets',
  task: 'Check dev for new tickets',
  intervalMinutes: 30,
  durationMinutes: 240,
  notifyEachRun: false,
  notifyOnComplete: true,
  status: 'active',
  runCount: 2,
  startedAt: '2026-11-10T14:20:00.000Z',
  endsAt: '2026-11-10T18:20:00.000Z',
  nextRunAt: '2026-11-10T15:20:00.000Z',
  lastRunAt: null,
  finishedAt: null,
};

const flush = () => act(async () => {});

describe('SessionPollerBanner (mobile)', () => {
  beforeEach(() => {
    listSessionPollers.mockReset();
    stopSessionPoller.mockReset();
    resumeSessionPoller.mockReset();
  });

  it('shows a paused poller with its reason and resumes it', async () => {
    const paused = {
      ...active,
      status: 'paused',
      nextRunAt: null,
      blockedRuns: 2,
      lastBlockedReason: 'The Google connection has been revoked.',
    };
    listSessionPollers.mockResolvedValue({ pollers: [paused] });
    resumeSessionPoller.mockResolvedValue({ poller: { ...active, blockedRuns: 0 } });
    let r: any;
    await act(async () => {
      r = TestRenderer.create(React.createElement(SessionPollerBanner, { sessionId: 's-1' }));
    });
    await flush();
    const texts = () =>
      r.root.findAllByType('Text').map((n: any) => [n.props.children].flat().join(''));
    expect(texts()).toContain(
      'Paused after 2 blocked runs: The Google connection has been revoked.',
    );
    await act(async () => {
      r.root.findByProps({ accessibilityLabel: 'Resume poller' }).props.onPress();
    });
    await flush();
    expect(resumeSessionPoller).toHaveBeenCalledWith('s-1', 'p-1');
    expect(r.root.findAllByProps({ accessibilityLabel: 'Resume poller' })).toHaveLength(0);
    expect(texts().some((t: string) => t.startsWith('Poller running'))).toBe(true);
  });

  it('renders nothing without a running poller', async () => {
    listSessionPollers.mockResolvedValue({ pollers: [{ ...active, status: 'completed' }] });
    let r: any;
    await act(async () => {
      r = TestRenderer.create(React.createElement(SessionPollerBanner, { sessionId: 's-1' }));
    });
    await flush();
    expect(r.toJSON()).toBeNull();
  });

  it('says an unbounded poller runs until stopped', async () => {
    listSessionPollers.mockResolvedValue({
      pollers: [{ ...active, durationMinutes: 0, endsAt: null }],
    });
    let r: any;
    await act(async () => {
      r = TestRenderer.create(React.createElement(SessionPollerBanner, { sessionId: 's-1' }));
    });
    await flush();
    const summary = r.root
      .findAllByType('Text')
      .map((n: any) => [n.props.children].flat().join(''))
      .find((t: string) => t.startsWith('Every 30 min'));
    expect(summary).toMatch(/runs until stopped$/);
    expect(summary).not.toContain('ends');
  });

  it('shows the running poller and cancels it', async () => {
    listSessionPollers.mockResolvedValue({ pollers: [active] });
    stopSessionPoller.mockResolvedValue({ poller: { ...active, status: 'cancelled' } });
    let r: any;
    await act(async () => {
      r = TestRenderer.create(React.createElement(SessionPollerBanner, { sessionId: 's-1' }));
    });
    await flush();
    expect(r.root.findByProps({ testID: 'session-poller-banner' })).toBeTruthy();
    const cancel = r.root.findByProps({ accessibilityLabel: 'Cancel poller' });
    await act(async () => {
      cancel.props.onPress();
    });
    await flush();
    expect(stopSessionPoller).toHaveBeenCalledWith('s-1', 'p-1');
    expect(r.toJSON()).toBeNull();
  });

  it('a refresh in flight during Cancel does not bring the poller back', async () => {
    vi.useFakeTimers();
    try {
      listSessionPollers.mockResolvedValueOnce({ pollers: [active] });
      let r: any;
      await act(async () => {
        r = TestRenderer.create(React.createElement(SessionPollerBanner, { sessionId: 's-1' }));
      });
      await flush();
      expect(r.toJSON()).not.toBeNull();

      let resolveList!: (v: unknown) => void;
      listSessionPollers.mockReturnValue(new Promise((res) => (resolveList = res)));
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      stopSessionPoller.mockResolvedValue({ poller: { ...active, status: 'cancelled' } });
      await act(async () => {
        r.root.findByProps({ accessibilityLabel: 'Cancel poller' }).props.onPress();
      });
      await flush();
      expect(r.toJSON()).toBeNull();

      await act(async () => resolveList({ pollers: [active] }));
      expect(r.toJSON()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries after a failed first read', async () => {
    vi.useFakeTimers();
    try {
      listSessionPollers.mockRejectedValueOnce(new Error('offline'));
      let r: any;
      await act(async () => {
        r = TestRenderer.create(React.createElement(SessionPollerBanner, { sessionId: 's-1' }));
      });
      await flush();
      expect(r.toJSON()).toBeNull();
      listSessionPollers.mockResolvedValue({ pollers: [active] });
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();
      expect(r.toJSON()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
