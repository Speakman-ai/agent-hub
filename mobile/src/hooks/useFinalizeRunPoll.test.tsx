import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

const state = vi.hoisted(() => ({
  latest: vi.fn(),
  connected: true,
  appState: 'active',
  listeners: new Set<(next: string) => void>(),
}));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return state.appState;
    },
    addEventListener: (_: string, cb: (next: string) => void) => {
      state.listeners.add(cb);
      return { remove: () => state.listeners.delete(cb) };
    },
  },
}));
vi.mock('../utils/api', () => ({ api: { getLatestFinalizeRunForSession: state.latest } }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({ connected: state.connected }) }));

const { useFinalizeRunPoll } = await import('./useFinalizeRunPoll');
const { finalizeQaEvents } = await import('../utils/finalizeQaEvents');

const progress = (over: Record<string, unknown> = {}): any => ({
  runId: 'r1',
  round: 1,
  mode: 'advisory',
  active: true,
  cases: [],
  ...over,
});
const answer = (qa: any, runId = 'r1') => ({
  run: { id: runId, status: 'running', phase: 'qa' },
  steps: [],
  phases: null,
  qa_progress: qa,
});

let hook: ReturnType<typeof useFinalizeRunPoll>;
function Probe({ sessionId }: { sessionId: string }) {
  hook = useFinalizeRunPoll(sessionId);
  return null;
}
let tree: ReactTestRenderer;
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
async function mount() {
  await act(async () => {
    tree = TestRenderer.create(<Probe sessionId="s1" />);
  });
  await settle();
}
async function emit(p: any, over: Record<string, unknown> = {}) {
  await act(async () => {
    finalizeQaEvents.emit({
      type: 'finalize_qa_progress',
      run_id: p.runId,
      session_id: 's1',
      progress: p,
      ...over,
    });
  });
  await settle();
}
async function setAppState(next: string) {
  state.appState = next;
  await act(async () => state.listeners.forEach((cb) => cb(next)));
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  state.latest.mockReset().mockResolvedValue(answer(progress()));
  state.connected = true;
  state.appState = 'active';
});
afterEach(() => {
  act(() => tree.unmount());
  vi.useRealTimers();
});

describe('useFinalizeRunPoll QA progress', () => {
  it('shows a round already going when the screen opens in the middle of it', async () => {
    await mount();
    expect(hook.qaProgress).toMatchObject({ runId: 'r1', round: 1, active: true });
  });

  it('has none for a project with QA off', async () => {
    state.latest.mockResolvedValue(answer(null));
    await mount();
    expect(hook.run.id).toBe('r1');
    expect(hook.qaProgress).toBeNull();
  });

  it('applies live events without another request', async () => {
    await mount();
    await emit(progress({ watchable: true }));
    expect(hook.qaProgress).toMatchObject({ watchable: true });
    expect(state.latest).toHaveBeenCalledTimes(1);
  });

  it('ignores another session, and asks the server about a run it does not know', async () => {
    await mount();
    await emit(progress({ round: 7 }), { session_id: 's2' });
    expect(hook.qaProgress?.round).toBe(1);
    expect(state.latest).toHaveBeenCalledTimes(1);
    await emit(progress({ runId: 'r0', round: 7 }));
    expect(hook.qaProgress).toMatchObject({ runId: 'r1', round: 1 });
    expect(state.latest).toHaveBeenCalledTimes(2);
  });

  it('does not reopen a finished round on a late event, but follows a second test of it', async () => {
    await mount();
    const finished = progress({ active: false });
    await emit(finished);
    state.latest.mockResolvedValue(answer(finished));
    await emit(progress());
    expect(hook.qaProgress?.active).toBe(false);
    state.latest.mockResolvedValue(answer(progress()));
    await emit(progress());
    expect(hook.qaProgress?.active).toBe(true);
  });

  it('keeps an event newer than the request that was out when it came', async () => {
    await mount();
    let resolve!: (v: unknown) => void;
    state.latest.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    await emit(progress({ active: false }));
    await act(async () => resolve(answer(progress())));
    expect(hook.qaProgress?.active).toBe(false);
  });

  it('reads again on return from the background, even when a request hung there', async () => {
    await mount();
    state.latest.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    await setAppState('background');
    const before = state.latest.mock.calls.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(state.latest).toHaveBeenCalledTimes(before);
    expect(hook.qaProgress?.round).toBe(1);

    state.latest.mockResolvedValue(answer(progress({ round: 2 })));
    await setAppState('active');
    expect(hook.qaProgress?.round).toBe(2);
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    expect(state.latest).toHaveBeenCalledTimes(before + 2);
  });

  it('reads again when the socket reconnects', async () => {
    await mount();
    state.connected = false;
    await act(async () => tree.update(<Probe sessionId="s1" />));
    await settle();
    state.latest.mockResolvedValue(answer(progress({ round: 3 })));
    state.connected = true;
    await act(async () => tree.update(<Probe sessionId="s1" />));
    await settle();
    expect(hook.qaProgress?.round).toBe(3);
  });

  it('drops the previous session at once', async () => {
    await mount();
    state.latest.mockReturnValue(new Promise(() => {}));
    await act(async () => tree.update(<Probe sessionId="s2" />));
    expect(hook.run).toBeNull();
    expect(hook.qaProgress).toBeNull();
  });
});
