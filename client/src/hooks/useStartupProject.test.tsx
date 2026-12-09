import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STARTUP_PROJECT_MAX_RETRIES,
  STARTUP_PROJECT_RETRY_MS,
  useStartupProject,
} from './useStartupProject';

function bridge(initial: string | null) {
  let pending = initial;
  let ready = () => {};
  const api = {
    peekStartupProjectId: vi.fn(() => pending),
    acknowledgeStartupProjectId: vi.fn((id: string) => {
      if (id !== pending) return false;
      pending = null;
      return true;
    }),
    onStartupProjectReady: (cb: () => void) => {
      ready = cb;
      return () => {};
    },
  };
  return {
    api: api as unknown as Window['electronAPI'],
    raw: api,
    setPending: (id: string) => (pending = id),
    fireReady: () => ready(),
  };
}

const withAgent = [{ id: 'web', agents: [{ id: 'web-dev' }] }];
const noAgents = [{ id: 'web', agents: [] }];

afterEach(() => vi.useRealTimers());

describe('useStartupProject', () => {
  it('waits while the project has no agents, then applies and acknowledges it', () => {
    vi.useFakeTimers();
    const b = bridge('web');
    const apply = vi.fn();
    const refresh = vi.fn();
    const { rerender, result } = renderHook(
      ({ projects }) => useStartupProject({ projects, apply, refresh, electronAPI: b.api }),
      { initialProps: { projects: noAgents as any[] } },
    );
    expect(apply).not.toHaveBeenCalled();
    expect(b.raw.acknowledgeStartupProjectId).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(STARTUP_PROJECT_RETRY_MS));
    expect(refresh).toHaveBeenCalledTimes(1);

    rerender({ projects: withAgent });
    expect(apply).toHaveBeenCalledWith('web-dev', 'web');
    expect(b.raw.acknowledgeStartupProjectId).toHaveBeenCalledWith('web');
    expect(result.current.current).toBe(true);

    rerender({ projects: [...withAgent] });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('keeps a late project pending when its refresh fails, and applies it on the next project list', () => {
    const b = bridge(null);
    const apply = vi.fn();
    const refresh = vi.fn(); // the failed GET leaves the project list as it was
    const local = [{ id: 'local', agents: [{ id: 'local-dev' }] }];
    const { rerender } = renderHook(
      ({ projects }) => useStartupProject({ projects, apply, refresh, electronAPI: b.api }),
      { initialProps: { projects: local as any[] } },
    );
    b.setPending('web');
    act(() => b.fireReady());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(b.raw.peekStartupProjectId()).toBe('web');

    // A later refresh (projects_updated) brings the project in.
    rerender({ projects: [...local, ...withAgent] });
    expect(apply).toHaveBeenCalledWith('web-dev', 'web');
    expect(b.raw.peekStartupProjectId()).toBeNull();
  });

  it('keeps retrying after rejected refreshes, from an empty list, then opens the project', () => {
    vi.useFakeTimers();
    const b = bridge(null);
    const apply = vi.fn();
    // Every refresh fails: the project list (still empty) never changes.
    const refresh = vi.fn();
    const { rerender } = renderHook(
      ({ projects }) => useStartupProject({ projects, apply, refresh, electronAPI: b.api }),
      { initialProps: { projects: [] as any[] } },
    );
    b.setPending('web');
    act(() => b.fireReady());
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(STARTUP_PROJECT_RETRY_MS * 3));
    expect(refresh).toHaveBeenCalledTimes(4);
    act(() => vi.advanceTimersByTime(STARTUP_PROJECT_RETRY_MS * 20));
    expect(refresh).toHaveBeenCalledTimes(1 + STARTUP_PROJECT_MAX_RETRIES);

    // A later refresh succeeds.
    rerender({ projects: withAgent });
    expect(apply).toHaveBeenCalledWith('web-dev', 'web');
    act(() => vi.advanceTimersByTime(STARTUP_PROJECT_RETRY_MS * 3));
    expect(refresh).toHaveBeenCalledTimes(1 + STARTUP_PROJECT_MAX_RETRIES);
  });

  it('opens a project whose migration finished between the first read and the subscription', () => {
    const b = bridge(null);
    const apply = vi.fn();
    // The notice goes out before the hook listens; only the file is left.
    const subscribe = b.raw.onStartupProjectReady;
    b.raw.onStartupProjectReady = (cb: () => void) => {
      b.setPending('web');
      return subscribe(cb);
    };
    renderHook(() =>
      useStartupProject({ projects: withAgent, apply, refresh: vi.fn(), electronAPI: b.api }),
    );
    expect(apply).toHaveBeenCalledWith('web-dev', 'web');
    expect(b.raw.peekStartupProjectId()).toBeNull();
  });

  it('does nothing without a pending project', () => {
    const apply = vi.fn();
    renderHook(() =>
      useStartupProject({
        projects: withAgent,
        apply,
        refresh: vi.fn(),
        electronAPI: bridge(null).api,
      }),
    );
    expect(apply).not.toHaveBeenCalled();
  });
});
