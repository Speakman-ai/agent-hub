import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  useAutonomySettings,
  useProjectAutonomy,
  type AutonomySource,
} from '@shared/hooks/useProjectAutonomy';

function deferred() {
  let resolve!: (value?: any) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<any>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const A = { id: 'a', autonomy: {} };
const B = { id: 'b', autonomy: {} };
const answer = (projectId: string) =>
  ({ projectId, autonomy: { enabled: true, level: 'supervised' }, canChange: true }) as any;

function source(over: Partial<AutonomySource> = {}) {
  return {
    get: vi.fn(async (id: string) => answer(id)),
    alwaysAsk: vi.fn(async () => ({ alwaysAsk: [] })),
    update: vi.fn(async () => ({})),
    pause: vi.fn(async () => ({})),
    resume: vi.fn(async () => ({})),
    takeOver: vi.fn(async () => ({})),
    ...over,
  };
}

describe('switching projects during a request', () => {
  it.each(['rejects', 'resolves'])(
    "keeps the new project's state when the old one's pause %s",
    async (how) => {
      const pauseA = deferred();
      const src = source({
        pause: vi.fn((id: string) => (id === 'a' ? pauseA.promise : Promise.resolve())),
      });
      const { result, rerender } = renderHook(({ p }) => useProjectAutonomy(src, p, 1), {
        initialProps: { p: A },
      });
      await waitFor(() => expect(result.current.state?.projectId).toBe('a'));
      act(() => void result.current.pause());
      expect(result.current.busy).toBe(true);

      rerender({ p: B });
      await waitFor(() => expect(result.current.state?.projectId).toBe('b'));
      expect(result.current.busy).toBe(false);
      await act(async () => {
        if (how === 'rejects') pauseA.reject(new Error('refused for A'));
        else pauseA.resolve();
      });
      expect(result.current.state?.projectId).toBe('b');
      expect(result.current.problem).toBeNull();

      await act(async () => void (await result.current.pause()));
      expect(src.pause).toHaveBeenLastCalledWith('b');
    },
  );

  it("does not end the new project's save when the old one's settles", async () => {
    const pauses: Record<string, ReturnType<typeof deferred>> = { a: deferred(), b: deferred() };
    const src = source({ pause: vi.fn((id: string) => pauses[id].promise) });
    const { result, rerender } = renderHook(({ p }) => useProjectAutonomy(src, p, 1), {
      initialProps: { p: A },
    });
    await waitFor(() => expect(result.current.state).not.toBeNull());
    act(() => void result.current.pause());
    rerender({ p: B });
    await waitFor(() => expect(result.current.state?.projectId).toBe('b'));
    act(() => void result.current.pause());
    await act(async () => pauses.a.reject(new Error('refused for A')));
    expect(result.current.busy).toBe(true);
    await act(async () => pauses.b.resolve());
    expect(result.current.busy).toBe(false);
  });

  it("drops the old project's answer that arrives after the switch", async () => {
    const getA = deferred();
    const src = source({
      get: vi.fn((id: string) => (id === 'a' ? getA.promise : Promise.resolve(answer(id)))),
    });
    const { result, rerender } = renderHook(({ p }) => useProjectAutonomy(src, p, 1), {
      initialProps: { p: A },
    });
    rerender({ p: B });
    await waitFor(() => expect(result.current.state?.projectId).toBe('b'));
    await act(async () => getA.resolve(answer('a')));
    expect(result.current.state?.projectId).toBe('b');
  });

  it("keeps a reason typed for the new project when the old one's pause succeeds", async () => {
    const pauseA = deferred();
    const src = source({ pause: vi.fn(() => pauseA.promise) });
    const { result, rerender } = renderHook(({ p }) => useAutonomySettings(src, p, 1), {
      initialProps: { p: A },
    });
    await waitFor(() => expect(result.current.state).not.toBeNull());
    act(() => void result.current.pause());
    rerender({ p: B });
    await waitFor(() => expect(result.current.state?.projectId).toBe('b'));
    act(() => result.current.setReason('For B'));
    await act(async () => pauseA.resolve());
    expect(result.current.reason).toBe('For B');
    expect(result.current.state?.projectId).toBe('b');
  });
});
