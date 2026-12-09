import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { useOpenAfterRefresh } from './useOpenAfterRefresh';
import {
  noteProjectChoice,
  takePendingHubProject,
  writePendingHubProject,
} from '../utils/startupHubProject';

type Project = { id: string; agents: Array<{ id: string }> };

describe('useOpenAfterRefresh', () => {
  it('opens a Hub project listed with no agents only after the list is read again', async () => {
    const opened: Array<{ id: string; agents: number }> = [];
    const { result } = renderHook(() => {
      // A cold launch: the Hub did not answer, so its project has no agents.
      const [projects, setProjects] = useState<Project[]>([{ id: 'billing', agents: [] }]);
      const refresh = async () => setProjects([{ id: 'billing', agents: [{ id: 'dev' }] }]);
      const open = useOpenAfterRefresh(refresh, {
        select: (id) =>
          opened.push({ id, agents: projects.find((p) => p.id === id)?.agents.length ?? 0 }),
      });
      return open;
    });
    await act(async () => {
      await result.current('billing', 'select');
    });
    expect(opened).toEqual([{ id: 'billing', agents: 1 }]);
  });

  it('still opens when the refresh fails', async () => {
    const select = vi.fn();
    const { result } = renderHook(() =>
      useOpenAfterRefresh(() => Promise.reject(new Error('offline')), { select }),
    );
    await act(async () => {
      await result.current('billing', 'select');
    });
    expect(select).toHaveBeenCalledWith('billing');
  });

  it('drops a pending reopen when the person picks a project during the refresh', async () => {
    localStorage.clear();
    writePendingHubProject('billing');
    let finishRefresh: () => void = () => {};
    const navigate = vi.fn();
    const { result } = renderHook(() =>
      useOpenAfterRefresh(
        () =>
          new Promise<void>((resolve) => {
            finishRefresh = resolve;
          }),
        {
          reopen: (id) => {
            if (takePendingHubProject(id)) navigate(id);
          },
        },
      ),
    );
    let opening: Promise<void> = Promise.resolve();
    act(() => {
      opening = result.current('billing', 'reopen');
    });
    // The project switch (or a cancelled sign-in) forgets the pending project.
    writePendingHubProject(null);
    await act(async () => {
      finishRefresh();
      await opening;
    });
    expect(navigate).not.toHaveBeenCalled();

    // Left alone, the same reopen navigates once.
    writePendingHubProject('billing');
    await act(async () => {
      const again = result.current('billing', 'reopen');
      finishRefresh();
      await again;
    });
    expect(navigate).toHaveBeenCalledWith('billing');
  });

  it('drops a post-sign-in open when the person picks another project during the refresh', async () => {
    let finishRefresh: () => void = () => {};
    const select = vi.fn();
    const { result } = renderHook(() =>
      useOpenAfterRefresh(
        () =>
          new Promise<void>((resolve) => {
            finishRefresh = resolve;
          }),
        { select },
      ),
    );
    let opening: Promise<void> = Promise.resolve();
    act(() => {
      opening = result.current('billing', 'select');
    });
    // The person switches to local project 'site' meanwhile.
    act(() => noteProjectChoice());
    await act(async () => {
      finishRefresh();
      await opening;
    });
    expect(select).not.toHaveBeenCalled();
  });

  it('opens only the newest of two requests', async () => {
    const finishers: Array<() => void> = [];
    const select = vi.fn();
    const { result } = renderHook(() =>
      useOpenAfterRefresh(
        () =>
          new Promise<void>((resolve) => {
            finishers.push(resolve);
          }),
        { select },
      ),
    );
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current('billing', 'select');
      second = result.current('infra', 'select');
    });
    await act(async () => {
      finishers[1]();
      finishers[0]();
      await Promise.all([first, second]);
    });
    expect(select.mock.calls).toEqual([['infra']]);
  });
});
